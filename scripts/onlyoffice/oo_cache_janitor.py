#!/usr/bin/env python3
"""Safe cleanup of orphaned ONLYOFFICE Document Server cache entries.

Community Edition keeps its document registry in process memory, so the built-in
garbage collector can never clean entries whose registry records are lost (restarts)
or never existed (one-shot conversions). This janitor removes only the entries that
are reproducible by construction. It never relies on entry age alone: age is the
necessary condition to become a candidate, never the sufficient one.

Safety model (v2, after independent architecture review 2026-12-09):

- ``conv_*`` conversion artifacts (preview/export output) are write-once function
  results of an input document that lives in the portal - they can always be
  re-created by re-running the conversion. These are the ONLY entries deleted
  automatically. Worst-case failure mode is a transient preview re-conversion -
  never user data loss.
- ``conv_*`` entries that never produced output (crashed conversions) are deleted
  under the same protocol once long idle, but only when every byte in them is an
  input-side ``origin.*`` copy of the portal document: user edits cannot exist in
  them because the editor session starts only after conversion completes. Any
  other unusual shape (tmp files, unexpected files, subdirectories, empty dirs)
  remains protected as uncertain.
- ``<hexkey>_<N>`` save artifacts are deleted ONLY in ledger mode (disabled unless a
  manifest file is configured AND ``save_artifact_apply`` is a JSON true AND --apply
  is passed). The portal acknowledges durably persisted exact bytes per document key;
  an artifact becomes a candidate only when its content hash byte-exactly matches a
  live acknowledgement in a FRESH manifest, and is re-verified against a fresh
  manifest again immediately before removal. Anything else is preserved forever.

  Why this is complete proof of no user-data loss - empirically grounded in the
  production cache shape ``{output.xlsx, changes.zip, changesHistory.json}``:

  * ``output.xlsx`` is the consolidated final state of the document at save time;
    the Document Server regenerates it from the full in-memory document, so every
    applied edit is inside it by construction. The acknowledgement certifies these
    exact bytes already live in portal storage, making the cache copy fully
    redundant regardless of any session state.
  * ``changes.zip``/``changesHistory.json`` (KB-scale) are the incremental editing
    operations the final output was consolidated FROM - their information content
    is a subset of what produced output.xlsx. They exist for in-flight session
    recovery inside the Document Server, are never fetched by the portal, and are
    not additional user content. Even hypothetically, recovery after a Document
    Server restart can serve the same bytes from portal storage, because the
    acknowledgement is exactly the statement that those bytes are there.
  * The acknowledgement existing at all proves the save callback COMPLETED
    (the ack row is written post-commit). In-flight callbacks have no ack, so
    the artefact they are writing is never a deletion candidate: no scanner of
    process argv is load-bearing for correctness - the ps-scan is defense in
    depth only. The grace floor (default 24h) sits on top of the proof, and the
    digest/inode re-verification at deletion time catches any rewrite of the
    artifact after vetting.
  * Acknowledgements can be REVOKED: the portal re-verifies blob existence before
    serving the manifest, so retention, version deletion or a database restore
    drops the pair; the manifest itself carries ``generated_at`` and expires
    (default 2h), so a dead fetcher or broken portal fails closed within hours.
- ``view-*`` viewer dirs and editor base dirs (40-hex) are never deleted either.
- ``forgotten`` files are NEVER touched - they are recovery copies by design.

Deletion mechanics (v2.2, final release-gate hardening 2026-12-10):

- **rename-then-delete**: a vetted candidate is first atomically renamed into the
  sibling quarantine directory and only removed there after a settle delay and a
  full re-verification of its content signature. The rename is the synchronization
  point: after it, no process can open the entry at its original path - a new
  conversion for the same key simply creates a fresh directory, which is too young
  to ever become a candidate in the same run. This closes the scan-to-delete TOCTOU
  that a pre-delete signature re-check alone cannot close (rmtree of a large tree
  is not atomic).
- **per-file digest signature**: the signature is a SHA-256 over every file's
  (relative path, size, mtime_ns), not an aggregate - a write to any single file
  invalidates it, even one that changes neither the total byte count nor the
  newest mtime.
- **symlink/special-file/mount rejection**: entries containing symlinks, fifos,
  sockets, devices or files on a different device (nested mount points) are never
  deleted; entries that are themselves symlinks are skipped before any inspection.
  Conversion entries produced by the real converter contain only regular files.
- **quarantine crash recovery with persisted evidence**: the vetting decision
  (digest, shape basis, inode) is written to a '<qname>.vet.json' sidecar BEFORE
  the rename. A leftover orphaned by a crashed run is collected only when the
  evidence exists and every guarantee still holds live: the category is
  auto-deletable, the shape matches the vetted basis, the signature is clean
  (no symlinks, special files or nested mounts), the digest is unchanged and the
  root inode is the same object. Anything else - missing or corrupt evidence,
  mutated content, swapped trees, unknown categories - is preserved permanently
  and reported, never silently deleted.

The command service is intentionally NOT used: ``info`` is an active control-plane
operation, and conversion-artifact safety does not depend on session state.

Usage:
    oo_cache_janitor.py                 # dry-run (default): report only
    oo_cache_janitor.py --apply         # actually delete
    oo_cache_janitor.py --config /path/janitor.json

The script is idempotent, rate-limited, single-instance (flock) and writes a JSON
status file for the monitoring hook after every run.
"""

from __future__ import annotations

import argparse
import hashlib
import json

try:
    import fcntl
except ImportError:  # the janitor runs on the Linux DS host; logic stays testable elsewhere
    fcntl = None
import os
import shutil
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

DEFAULTS = {
    "cache_data_dir": "/srv/onlyoffice/lib/documentserver/App_Data/cache/files/data",
    "log_file": "/srv/onlyoffice/log/janitor.log",
    "status_file": "/srv/onlyoffice/maintenance/janitor-status.json",
    "lock_file": "/srv/onlyoffice/maintenance/janitor.lock",
    # Candidates must be idle at least this long; age alone never suffices for deletion.
    # Empirically (stand, 2026-12-09) a repeat conversion request rewrites origin.*,
    # refreshing the entry mtime - so hot entries age-reset on use. 48h is cheap
    # insurance on top: the mass is bounded by the janitor regardless of the floor.
    "min_age_hours": 48.0,
    # A conversion entry that never produced output.* and holds only input-side
    # origin.* copies is a crashed conversion - reproducible garbage by construction
    # (editing can never have started: the editor loads only after conversion
    # completes). It becomes deletable once untouched for this long. Conversions
    # finish in minutes, so even a few hours is a vast margin over any in-progress
    # write; the floor exists to make the dead-but-young window impossible, not to
    # protect anything valuable.
    "incomplete_min_age_hours": 24.0,
    # Rate limiting: at most this many deletions per run, with a pause between batches.
    "max_deletions_per_run": 2000,
    "batch_size": 50,
    "batch_pause_sec": 0.5,
    # Minimum seconds a quarantined entry must sit untouched before removal.
    # Renames happen during the scan phase, so most entries far exceed this by the
    # time they are reached; the floor matters for the tail of the batch and for
    # crash-recovered leftovers (which are hours old by construction).
    "quarantine_settle_sec": 30.0,
    # Save-artifact ledger mode. Disabled unless a manifest file exists: the portal
    # acknowledges durable persistence of the exact bytes of each save artifact, and
    # only byte-identical, key-matched, grace-aged artefacts may ever be deleted.
    # ``save_artifact_apply`` is a SECOND gate on top of --apply, so a conv-only
    # cleanup invocation can never touch user-edit artefacts by accident.
    "save_artifact_manifest": "",
    "save_artifact_grace_hours": 24.0,
    "save_artifact_apply": False,
    # An acknowledgement certifies bytes present in portal storage at generation
    # time only; retention, version deletion or a database restore can falsify it
    # afterwards. A manifest older than this is no evidence: every artifact stays
    # preserved until a fresh one lands. The fetcher runs hourly, so 2h is one full
    # missed cycle of margin - loose enough for clock jitter, tight enough that a
    # dead fetcher closes the gate within hours, never days.
    "save_artifact_manifest_max_age_sec": 7200.0,
}

HEX_KEY_LEN = 40

# The only directory shape this janitor may ever delete from. Anything else is a
# misconfiguration and aborts the run before any deletion.
_CACHE_PATH_MARKER = os.path.join("cache", "files", "data")
_QUARANTINE_DIRNAME = ".janitor-quarantine"


def validate_config(cfg: dict) -> list[str]:
    """Refuse nonsensical config instead of crashing mid-run with half the work done."""
    errors: list[str] = []
    if not isinstance(cfg.get("batch_size"), int) or cfg["batch_size"] <= 0:
        errors.append("batch_size must be a positive integer")
    if not isinstance(cfg.get("max_deletions_per_run"), int) or cfg["max_deletions_per_run"] <= 0:
        errors.append("max_deletions_per_run must be a positive integer")
    pause = cfg.get("batch_pause_sec")
    if not isinstance(pause, (int, float)) or pause < 0:
        errors.append("batch_pause_sec must be a non-negative number")
    age = cfg.get("min_age_hours")
    if not isinstance(age, (int, float)) or age < 0:
        errors.append("min_age_hours must be a non-negative number")
    incomplete_age = cfg.get("incomplete_min_age_hours")
    if not isinstance(incomplete_age, (int, float)) or incomplete_age < 0:
        errors.append("incomplete_min_age_hours must be a non-negative number")
    settle = cfg.get("quarantine_settle_sec")
    if not isinstance(settle, (int, float)) or settle < 0:
        errors.append("quarantine_settle_sec must be a non-negative number")
    grace = cfg.get("save_artifact_grace_hours")
    if not isinstance(grace, (int, float)) or grace < 0:
        errors.append("save_artifact_grace_hours must be a non-negative number")
    # Strict bool: a hand-edited "false"/"no" string is truthy in Python and would
    # silently bypass the second deletion gate. Only a real JSON true/false is valid.
    if not isinstance(cfg.get("save_artifact_apply"), bool):
        errors.append("save_artifact_apply must be a JSON boolean")
    if not isinstance(cfg.get("save_artifact_manifest"), str):
        errors.append("save_artifact_manifest must be a string path")
    max_age = cfg.get("save_artifact_manifest_max_age_sec")
    if not isinstance(max_age, (int, float)) or isinstance(max_age, bool) or max_age < 60:
        errors.append("save_artifact_manifest_max_age_sec must be a number >= 60")
    normalized = str(Path(cfg.get("cache_data_dir", "")).as_posix())
    if _CACHE_PATH_MARKER.replace(os.sep, "/") not in normalized:
        errors.append(f"cache_data_dir does not look like a Document Server cache ({_CACHE_PATH_MARKER} missing)")
    return errors


def log_line(log_path: Path, record: dict) -> None:
    record = dict(record)
    record["ts"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
    try:
        log_path.parent.mkdir(parents=True, exist_ok=True)
        with log_path.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(record, ensure_ascii=False) + "\n")
    except OSError:
        pass


def load_config(path: str | None) -> dict:
    config = dict(DEFAULTS)
    if path:
        with open(path, encoding="utf-8") as handle:
            config.update(json.load(handle))
    return config


def scan_converter_paths() -> set[str] | None:
    """Cache entries referenced in running process command lines; None when the scan
    itself failed (fail-closed: the caller must abort the run).

    Defense-in-depth only: x2t receives its parameters via XML files, so cache paths
    almost never appear in argv even mid-conversion. The primary protections are the
    age floor, the rename-then-delete synchronization and the digest re-verification.
    """
    paths: set[str] = set()
    try:
        output = subprocess.run(["ps", "-eo", "args"], capture_output=True, text=True, timeout=15).stdout
    except Exception:
        return None
    for line in output.splitlines():
        for token in line.split():
            if "/cache/files/data/" in token:
                fragment = token.split("/cache/files/data/", 1)[1].split("/")[0]
                paths.add(fragment)
    return paths


def dir_signature(entry: Path) -> tuple[str, int, int, int] | None:
    """Content signature of an entry tree, or None when the tree is in any way
    unusual - a partial or uncertain signature is never a basis for deletion.

    Returns (digest, latest_mtime_ns, total_bytes, file_count) where digest is a
    SHA-256 over every regular file's (relative path, size, mtime_ns): a write to
    any single file invalidates the signature even when aggregates would not move.

    None means never delete. It covers: unreadable files, symlinks anywhere in the
    tree, non-regular files (fifo/socket/device), and files on a different device
    than the entry root (a nested mount point, which rmtree would otherwise cross).
    """
    try:
        root_stat = os.lstat(entry)
    except OSError:
        return None
    root_dev = root_stat.st_dev
    items: list[tuple[str, int, int]] = []
    total = 0
    count = 0
    latest = 0
    stack = [str(entry)]
    while stack:
        current = stack.pop()
        try:
            with os.scandir(current) as it:
                for de in it:
                    try:
                        st = de.stat(follow_symlinks=False)
                    except OSError:
                        return None
                    if de.is_symlink():
                        # Real conversion output never contains symlinks.
                        return None
                    if os.name == "posix" and st.st_dev != root_dev:
                        # A nested mount: deleting would cross filesystem boundaries.
                        # (POSIX-only: Windows st_dev values are emulated and
                        # inconsistent, and the janitor never runs there in production.)
                        return None
                    if de.is_dir(follow_symlinks=False):
                        stack.append(de.path)
                    elif de.is_file(follow_symlinks=False):
                        rel = os.path.relpath(de.path, str(entry))
                        items.append((rel, st.st_size, st.st_mtime_ns))
                        total += st.st_size
                        count += 1
                        if st.st_mtime_ns > latest:
                            latest = st.st_mtime_ns
                    else:
                        # fifo/socket/device - never legitimate in conversion output.
                        return None
        except OSError:
            return None
    items.sort()
    digest = hashlib.sha256()
    for rel, size, mtime_ns in items:
        digest.update(rel.encode("utf-8", errors="surrogateescape"))
        digest.update(b"\0")
        digest.update(str(size).encode())
        digest.update(b"\0")
        digest.update(str(mtime_ns).encode())
        digest.update(b"\0\0")
    return digest.hexdigest(), latest, total, count


def output_complete(entry: Path) -> bool:
    """A conversion entry is complete when an output file exists and nothing is mid-write."""
    try:
        names = [p.name for p in entry.iterdir()]
    except OSError:
        return False
    if any(name.endswith((".tmp", ".part")) or name.startswith("tmp") for name in names):
        return False
    return any(name.startswith("output.") for name in names)


def failed_conversion(entry: Path) -> bool:
    """A conversion entry that never produced output is dead garbage - but only when
    every byte in it is an input-side copy.

    The origin.* files are byte copies of the portal document fetched before the
    conversion ran; user edits cannot exist here because the editor session starts
    only after a conversion completes. Production evidence (2026-12-10, ENOSPC
    incident): entries stranded by converter crashes (x2t exit 80) uniformly
    contain exactly one origin.xlsx and nothing else.

    False means the shape is in any way unusual and the entry stays protected:
    mid-write tmp files, unexpected filenames, subdirectories, symlinks, an empty
    directory. Only the exact crashed-conversion shape qualifies.
    """
    try:
        children = list(entry.iterdir())
    except OSError:
        return False
    if not children:
        return False
    for child in children:
        name = child.name
        if name.endswith((".tmp", ".part")) or name.startswith("tmp"):
            return False
        if child.is_symlink() or not child.is_file():
            return False
        if not name.startswith("origin."):
            return False
    return True


def classify(name: str) -> str:
    if name.startswith("conv_"):
        return "conversion"
    if "_" in name:
        base, _, suffix = name.rpartition("_")
        if suffix.isdigit() and len(base) == HEX_KEY_LEN:
            return "save_artifact"
    if name.startswith("view-"):
        return "readonly_view"
    if len(name) == HEX_KEY_LEN and all(c in "0123456789abcdef" for c in name):
        return "editor_base"
    return "unknown"


def load_ack_manifest(path: str, *, max_age_sec: float | None = None, now: float | None = None) -> dict[str, set[str]] | None:
    """document_key -> set of acked content hashes, or None when unusable (fail-closed).

    The manifest is the portal's proof of durable persistence - but only while it is
    FRESH. An acknowledgement certifies bytes present in portal storage at generation
    time; retention, version deletion or a database restore can falsify it afterwards,
    so a stale manifest is no evidence at all. ``generated_at`` must be present,
    parseable, not in the future and not older than ``max_age_sec``; anything else is
    fail-closed. A malformed or unreadable manifest must never result in a
    half-credible evaluation either: with None the caller keeps every save artifact,
    exactly as if the ledger mode were disabled.
    """
    if not path:
        return {}
    try:
        with open(path, encoding="utf-8") as handle:
            payload = json.load(handle)
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(payload, dict):
        return None
    if max_age_sec is not None:
        generated_raw = str(payload.get("generated_at") or "").strip()
        generated_ts: float | None = None
        if generated_raw:
            try:
                generated_ts = datetime.fromisoformat(generated_raw.replace("Z", "+00:00")).timestamp()
            except ValueError:
                generated_ts = None
        if generated_ts is None:
            return None
        current = time.time() if now is None else now
        # A manifest from the future is as illegitimate as a stale one: either the
        # portal clock is broken or the file is not what it claims to be.
        if generated_ts > current + 300 or current - generated_ts > max_age_sec:
            return None
    items = payload.get("items")
    if not isinstance(items, list):
        return None
    acks: dict[str, set[str]] = {}
    for item in items:
        if not isinstance(item, dict):
            return None
        key = str(item.get("document_key") or "").strip()
        sha = str(item.get("content_sha256") or "").strip().lower()
        if not key or len(sha) != 64:
            return None
        acks.setdefault(key, set()).add(sha)
    return acks


def load_open_session_keys(path: str, *, max_age_sec: float | None = None, now: float | None = None) -> set[str]:
    """Currently open editing-session keys from the same manifest, or an empty set.

    The portal excludes open-session rows from the ack items already; this list is the
    janitor's own defence in depth, re-read together with every freshness re-check, so an
    artefact whose session REOPENED after the acknowledgement was served is still never
    collected. An absent list (older portal) degrades to the row-level exclusion only —
    never to a false deletion, because unlisted keys simply impose no extra skip. A
    manifest that fails the freshness validation yields no keys either: a stale list
    could freeze cleanup forever, and the ack layer already fails closed on its own.
    """
    if not path:
        return set()
    try:
        with open(path, encoding="utf-8") as handle:
            payload = json.load(handle)
    except (OSError, json.JSONDecodeError):
        return set()
    if not isinstance(payload, dict):
        return set()
    if max_age_sec is not None:
        generated_raw = str(payload.get("generated_at") or "").strip()
        generated_ts: float | None = None
        if generated_raw:
            try:
                generated_ts = datetime.fromisoformat(generated_raw.replace("Z", "+00:00")).timestamp()
            except ValueError:
                generated_ts = None
        if generated_ts is None:
            return set()
        current = time.time() if now is None else now
        if generated_ts > current + 300 or current - generated_ts > max_age_sec:
            return set()
    keys = payload.get("open_session_keys")
    if not isinstance(keys, list):
        return set()
    return {str(key).strip() for key in keys if str(key or "").strip()}


def artifact_output_sha(entry: Path) -> str | None:
    """SHA-256 of the artifact's document payload, or None when ambiguous/unreadable.

    A save artifact holds exactly one ``output.<ext>`` document (plus editing-history
    sidecars). Anything else - zero or several outputs, unreadable files - is not a
    basis for deletion.
    """
    try:
        outputs = [p for p in entry.iterdir() if p.is_file() and not p.is_symlink() and p.name.startswith("output.")]
    except OSError:
        return None
    if len(outputs) != 1:
        return None
    digest = hashlib.sha256()
    try:
        with outputs[0].open("rb") as handle:
            for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                digest.update(chunk)
    except OSError:
        return None
    return digest.hexdigest()


def resolve_journal(primary: Path) -> tuple[Path, bool]:
    """The journal must be writable before the first deletion - unaudited mass
    deletion is not acceptable. When the primary path is unwritable (e.g. the cache
    filesystem is full - exactly the incident this janitor exists for), fall back to
    /tmp so cleanup can proceed and stay audited."""
    try:
        primary.parent.mkdir(parents=True, exist_ok=True)
        with primary.open("a", encoding="utf-8") as handle:
            handle.write("")
        return primary, True
    except OSError:
        fallback = Path("/tmp/oo-janitor-fallback.log")
        try:
            with fallback.open("a", encoding="utf-8") as handle:
                handle.write("")
            return fallback, False
        except OSError:
            return primary, False


def write_status(status_path: Path, summary: dict, started: float) -> None:
    summary = dict(summary)
    summary["duration_sec"] = round(time.time() - started, 2)
    summary["finished"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
    try:
        status_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = status_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, status_path)
    except OSError:
        pass


def parse_quarantine_name(qname: str) -> tuple[str, float] | None:
    """'<original>.q<epoch_ms>.<pid>' -> (original name, rename epoch) or None."""
    parts = qname.rsplit(".q", 1)
    if len(parts) != 2:
        return None
    original = parts[0]
    stamp = parts[1].split(".")[0]
    try:
        return original, int(stamp) / 1000.0
    except ValueError:
        return None


# Persisted vetting evidence: a '<qname>.vet.json' sidecar written atomically BEFORE
# the rename that quarantines an entry. Crash recovery never deletes a tree whose
# evidence is missing, corrupt, mismatched or contradicted by the current content -
# the pre-fix behavior of trusting leftovers blindly is exactly the bypass this
# protocol exists to close.
_VET_SUFFIX = ".vet.json"
_VET_REQUIRED_KEYS = ("version", "qname", "original", "kind", "basis", "digest", "total_bytes", "root_ino", "vetted_ts")


def write_vet_record(quarantine_dir: Path, record: dict) -> bool:
    """Persist vetting evidence atomically (tmp + replace). False on any I/O error -
    the caller must then abort the quarantine of this entry, because a tree without
    durable evidence can never be collected later."""
    target = quarantine_dir / (record["qname"] + _VET_SUFFIX)
    tmp = quarantine_dir / (record["qname"] + ".vet.tmp")
    try:
        tmp.write_text(json.dumps(record, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, target)
        return True
    except OSError:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        return False


def read_vet_record(quarantine_dir: Path, qname: str) -> dict | None:
    """Load and validate the vetting evidence for a quarantined entry. None means
    missing, unreadable, corrupt or structurally invalid - all equally unverified."""
    path = quarantine_dir / (qname + _VET_SUFFIX)
    try:
        record = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(record, dict):
        return None
    if any(key not in record for key in _VET_REQUIRED_KEYS):
        return None
    if record.get("qname") != qname:
        return None
    return record


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--apply", action="store_true", help="actually delete (default is dry-run)")
    parser.add_argument("--config", default=None, help="JSON config override file")
    args = parser.parse_args()
    cfg = load_config(args.config)

    config_errors = validate_config(cfg)
    if config_errors:
        for error in config_errors:
            print(f"invalid config: {error}", file=sys.stderr)
        return 2

    data_dir = Path(cfg["cache_data_dir"]).resolve()
    quarantine_dir = data_dir.parent / _QUARANTINE_DIRNAME
    status_path = Path(cfg["status_file"])
    lock_path = Path(cfg["lock_file"])
    dry_run = not args.apply

    log_path, journal_ok = resolve_journal(Path(cfg["log_file"]))
    if not journal_ok and log_path == Path(cfg["log_file"]):
        # Neither the primary journal nor the /tmp fallback is writable: mass deletion
        # without any audit trail is never acceptable, even when the disk is full.
        print("journal unwritable (primary and fallback); aborting", file=sys.stderr)
        return 2
    if log_path != Path(cfg["log_file"]):
        print(f"journal falling back to {log_path} (primary unwritable)", file=sys.stderr)

    lock_path.parent.mkdir(parents=True, exist_ok=True)
    lock_handle = lock_path.open("w")
    if fcntl is None:
        print("fcntl unavailable - the janitor must run on the Linux DS host", file=sys.stderr)
        return 2
    try:
        fcntl.flock(lock_handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        print("another janitor instance is running; aborting", file=sys.stderr)
        return 2

    started = time.time()
    summary = {
        "started": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "dry_run": dry_run,
        "candidates": 0,
        "deleted": 0,
        "bytes_freed": 0,
        "would_delete": 0,
        "would_free_bytes": 0,
        "skipped_active": 0,
        "skipped_uncertain": 0,
        "skipped_unstable": 0,
        "incomplete_conversions": 0,
        "quarantined_pending": 0,
        "quarantined_unverified": 0,
        "quarantined_mutated": 0,
        "save_artifacts_reported": 0,
        "save_artifacts_bytes": 0,
        "save_artifacts_candidates": 0,
        "save_artifacts_would_delete": 0,
        "save_artifacts_would_free_bytes": 0,
        "save_artifacts_no_ack": 0,
        "save_artifacts_too_young": 0,
        "save_artifacts_active": 0,
        "save_artifacts_uncertain": 0,
        "save_artifacts_sha_mismatch": 0,
        "readonly_reported": 0,
        "editor_base_reported": 0,
        "errors": 0,
        "aborted": False,
    }
    log_line(log_path, {"event": "run_start", "dry_run": dry_run})

    if not data_dir.is_dir():
        print(f"cache data dir missing: {data_dir}", file=sys.stderr)
        return 2

    if not dry_run:
        # The quarantine must live on the same filesystem as the data dir, or the
        # atomic rename that anchors the deletion protocol silently becomes a copy.
        try:
            quarantine_dir.mkdir(parents=True, exist_ok=True)
            if os.stat(data_dir).st_dev != os.stat(quarantine_dir).st_dev:
                print("quarantine dir is on a different filesystem; aborting", file=sys.stderr)
                return 2
        except OSError as exc:
            print(f"cannot prepare quarantine dir: {exc}", file=sys.stderr)
            return 2

    busy_conversion_entries = scan_converter_paths()
    if busy_conversion_entries is None:
        # Fail-closed: without the process scan one of the defense layers is blind.
        log_line(log_path, {"event": "abort", "reason": "process scan unavailable"})
        write_status(status_path, {**summary, "aborted": True}, started)
        print("process scan failed; aborting before any deletion", file=sys.stderr)
        return 2

    floor_ns = (time.time() - cfg["min_age_hours"] * 3600) * 1e9
    incomplete_floor_ns = (time.time() - cfg["incomplete_min_age_hours"] * 3600) * 1e9
    settle_sec = cfg["quarantine_settle_sec"]
    deletions = 0

    # Save-artifact ledger mode: the manifest is the portal's proof of durable
    # persistence. Missing/disabled manifest means every artifact is preserved,
    # exactly as before; an unreadable or STALE one aborts artifact evaluation but
    # never the conv pass (its safety does not depend on the ledger). The loader is
    # re-invoked before every final deletion decision, so an acknowledgement that
    # expired or vanished mid-run revokes the deletion instead of riding the scan.
    ack_manifest_path = str(cfg.get("save_artifact_manifest") or "")
    acks_configured = bool(ack_manifest_path)
    manifest_max_age = float(cfg.get("save_artifact_manifest_max_age_sec") or 7200.0)

    def fresh_acks() -> dict[str, set[str]] | None:
        """Acks from a manifest that is readable AND fresh right now; None fail-closed."""
        if not acks_configured:
            return None
        return load_ack_manifest(ack_manifest_path, max_age_sec=manifest_max_age)

    def fresh_open_keys() -> set[str]:
        """Currently open editing-session keys, re-read live with every freshness check.

        The process scan cannot see editing sessions at all: a document open in ten
        browsers shows nothing in converter argv. The portal is the only source of
        truth, and this list is its defence-in-depth channel alongside the row-level
        exclusion in the manifest itself.
        """
        if not acks_configured:
            return set()
        return load_open_session_keys(ack_manifest_path, max_age_sec=manifest_max_age)

    acks: dict[str, set[str]] = {}
    open_keys: set[str] = set()
    acks_enabled = acks_configured
    if acks_configured:
        loaded = fresh_acks()
        if loaded is None:
            log_line(log_path, {"event": "save_artifact_manifest_unusable"})
            print("save-artifact manifest unreadable/malformed/stale; artifacts preserved this run", file=sys.stderr)
            acks_enabled = False
        else:
            acks = loaded
            open_keys = fresh_open_keys()
    sa_grace_ns = float(cfg.get("save_artifact_grace_hours") or 24.0) * 3600 * 1e9
    sa_floor_ns = (time.time() * 1e9) - sa_grace_ns
    # Second gate: even in --apply runs save artifacts are only touched when the
    # config explicitly opts in. Dry-run evaluation is always safe and always reported.
    sa_apply = bool(cfg.get("save_artifact_apply"))

    def budget_left() -> bool:
        return deletions < cfg["max_deletions_per_run"]

    def remove_tree(qpath: Path, label: str, nbytes: int) -> bool:
        """Delete a quarantined tree. Nothing outside the janitor references
        quarantine paths, so rmtree here cannot race the converter."""
        nonlocal deletions
        try:
            shutil.rmtree(qpath)
            log_line(log_path, {"event": "deleted", "entry": label, "bytes": nbytes})
            summary["deleted"] += 1
            summary["bytes_freed"] += nbytes
            deletions += 1
            if deletions % cfg["batch_size"] == 0:
                time.sleep(cfg["batch_pause_sec"])
            return True
        except FileNotFoundError:
            return True  # already gone - idempotent by construction
        except OSError as exc:
            summary["errors"] += 1
            log_line(log_path, {"event": "delete_error", "entry": label, "error": str(exc)})
            return False

    def revet_save_artifact(qpath: Path, original: str, vet: dict) -> str | None:
        """Live re-verification of a save artifact immediately before its final
        deletion - same-run or crash-recovered alike. Returns None when every proof
        holds right now, otherwise the refusal reason.

        The vetting evidence is only ever a claim about the past: the gate may have
        been switched off since, the manifest may have expired, the acknowledgement
        may have been revoked by retention or a database restore. Deletion requires
        every one of them re-established at the moment of deletion.
        """
        if not sa_apply:
            return "save-artifact gate disabled"
        key = str(vet.get("document_key") or "")
        sha = str(vet.get("content_sha256") or "")
        if len(key) != HEX_KEY_LEN or len(sha) != 64:
            return "vetting evidence lacks the acknowledgement pair"
        # The tree's bytes must still be the bytes that were vetted: recomputing the
        # content hash binds the evidence to the live payload, not to a pathname.
        current_sha = artifact_output_sha(qpath)
        if current_sha is None or current_sha != sha:
            return "artifact payload contradicts vetting evidence"
        live_acks = fresh_acks()
        if live_acks is None:
            return "ack manifest unreadable or stale at deletion time"
        if sha not in live_acks.get(key, set()):
            # The acknowledgement itself is gone: retention purged the blob, the
            # version was deleted, or the database was restored. Without a live
            # proof of persistence this artifact may be the sole copy again.
            return "acknowledgement no longer present in a fresh manifest"
        base = original.rpartition("_")[0]
        if base in fresh_open_keys():
            # The session REOPENED after the scan: the artefact is live editing state
            # again, and the process scan would never show it.
            return "editing session open at deletion time"
        if original in busy_conversion_entries or base in busy_conversion_entries:
            return "entry active in a running process"
        return None

    # Phase 0 (apply only): finish leftovers from previous runs first. A leftover is
    # collected ONLY when every guarantee of the original vetting is re-established
    # against persisted evidence and the live tree - "it was vetted once" is never
    # itself evidence. Anything unverifiable stays in quarantine permanently and is
    # reported; mass is bounded by the rate budget, not by blind trust.
    if not dry_run:
        try:
            qnames = sorted(os.listdir(quarantine_dir))
        except OSError:
            qnames = []
        qname_set = set(qnames)
        for qname in qnames:
            if qname.endswith(_VET_SUFFIX) or qname.endswith(".vet.tmp"):
                # Orphaned evidence (its tree is already gone, or the rename never
                # landed in a crashed run): janitor metadata, never user content.
                tree_qname = qname[: -len(_VET_SUFFIX)] if qname.endswith(_VET_SUFFIX) else qname[: -len(".vet.tmp")]
                if tree_qname not in qname_set:
                    try:
                        (quarantine_dir / qname).unlink()
                        log_line(log_path, {"event": "vet_orphan_collected", "entry": tree_qname})
                    except OSError:
                        summary["errors"] += 1
                continue
            parsed = parse_quarantine_name(qname)
            qpath = quarantine_dir / qname
            if parsed is None or not qpath.is_dir() or qpath.is_symlink():
                # Not ours or not a plain directory: never touch unknown content.
                log_line(log_path, {"event": "skip", "entry": qname, "reason": "unrecognized quarantine content"})
                continue
            original, rename_ts = parsed
            if time.time() - rename_ts < settle_sec:
                summary["quarantined_pending"] += 1
                continue
            if not budget_left():
                summary["quarantined_pending"] += 1
                continue

            # Re-verification, in order. Every failure means permanent preservation.
            original_kind = classify(original)
            if original_kind not in ("conversion", "save_artifact"):
                # Only these two categories may ever leave quarantine through this path.
                summary["quarantined_unverified"] += 1
                log_line(log_path, {"event": "skip", "entry": original, "reason": "quarantine category not auto-deletable"})
                continue
            vet = read_vet_record(quarantine_dir, qname)
            if vet is None or vet.get("original") != original or vet.get("kind") != original_kind:
                summary["quarantined_unverified"] += 1
                log_line(log_path, {"event": "skip", "entry": original, "reason": "quarantine vetting evidence missing or invalid"})
                continue
            if original_kind == "conversion":
                if vet.get("basis") == "incomplete":
                    shape_ok = failed_conversion(qpath) and not output_complete(qpath)
                else:
                    shape_ok = output_complete(qpath) and not failed_conversion(qpath)
            else:
                # A save artifact's shape is its single document payload; anything
                # else (zero or several outputs) is not the tree that was vetted.
                shape_ok = vet.get("basis") == "save_artifact" and artifact_output_sha(qpath) is not None
            if not shape_ok:
                # The tree no longer matches the shape class it was vetted under.
                summary["quarantined_unverified"] += 1
                log_line(log_path, {"event": "skip", "entry": original, "reason": "quarantine shape contradicts vetting basis"})
                continue
            sig = dir_signature(qpath)
            if sig is None:
                # A None signature is ALWAYS a refusal: symlink, special file,
                # nested mount or unreadable content is never deleted, whatever the
                # evidence says about the past.
                summary["quarantined_unverified"] += 1
                log_line(log_path, {"event": "skip", "entry": original, "reason": "quarantine tree unusual or unreadable"})
                continue
            if sig[0] != vet.get("digest"):
                # Content mutated after vetting: never automatically safe again.
                summary["quarantined_mutated"] += 1
                log_line(log_path, {"event": "skip", "entry": original, "reason": "quarantine content mutated since vetting"})
                continue
            try:
                if os.lstat(qpath).st_ino != vet.get("root_ino"):
                    # Same bytes, different object: the tree was swapped out and
                    # recreated. Whatever the intent, this is not the vetted entry.
                    summary["quarantined_mutated"] += 1
                    log_line(log_path, {"event": "skip", "entry": original, "reason": "quarantine inode changed since vetting"})
                    continue
            except OSError:
                summary["quarantined_unverified"] += 1
                continue
            if original_kind == "save_artifact":
                # The local evidence is intact; now everything that can have changed
                # since vetting must be re-established live: gate, fresh manifest,
                # acknowledgement still present, no active session.
                refusal = revet_save_artifact(qpath, original, vet)
                if refusal is not None:
                    summary["quarantined_unverified"] += 1
                    log_line(log_path, {"event": "skip", "entry": original, "reason": "save-artifact re-verification failed: " + refusal})
                    continue
            if remove_tree(qpath, original, sig[2]):
                try:
                    (quarantine_dir / (qname + _VET_SUFFIX)).unlink()
                except OSError:
                    pass
                log_line(log_path, {"event": "leftover_collected", "entry": original})

    # Phase 1: scan and classify. Dry-run stops here; apply renames vetted
    # candidates into quarantine (the synchronization point of the protocol).
    try:
        names = sorted(os.listdir(data_dir))
    except OSError as exc:
        print(f"cannot list cache dir: {exc}", file=sys.stderr)
        return 2

    pending: list[tuple[Path, str, str, int, float]] = []  # (qpath, original, digest, bytes, rename_ts)

    for name in names:
        entry = data_dir / name
        if entry.is_symlink():
            # A symlink at the top level of the cache is never converter output.
            log_line(log_path, {"event": "skip", "entry": name, "reason": "symlink entry"})
            continue
        if not entry.is_dir():
            continue
        kind = classify(name)

        if kind == "save_artifact":
            # Default posture unchanged: preserved forever. Ledger mode may delete
            # only when EVERY proof holds: key-matched ack, byte-exact content hash,
            # grace-aged, not busy, complete tree - through the same quarantine protocol.
            sig = dir_signature(entry)
            summary["save_artifacts_reported"] += 1
            summary["save_artifacts_bytes"] += sig[2] if sig else 0
            if not acks_enabled or sig is None:
                continue
            base = name.rpartition("_")[0]
            if base in open_keys:
                # The editing session is OPEN right now: these artefacts are live
                # session state regardless of any mid-session forcesave acknowledgement.
                summary["save_artifacts_active"] += 1
                log_line(log_path, {"event": "skip", "entry": name, "kind": kind, "reason": "editing session open"})
                continue
            acked_shas = acks.get(base)
            if not acked_shas:
                summary["save_artifacts_no_ack"] += 1
                continue
            digest, latest_ns, total_bytes, _count = sig
            if latest_ns > sa_floor_ns:
                summary["save_artifacts_too_young"] += 1
                continue
            if name in busy_conversion_entries or base in busy_conversion_entries:
                summary["save_artifacts_active"] += 1
                log_line(log_path, {"event": "skip", "entry": name, "kind": kind, "reason": "active"})
                continue
            content_sha = artifact_output_sha(entry)
            if content_sha is None:
                summary["save_artifacts_uncertain"] += 1
                log_line(log_path, {"event": "skip", "entry": name, "kind": kind, "reason": "ambiguous or unreadable output"})
                continue
            if content_sha not in acked_shas:
                # The exact bytes are NOT proven persisted anywhere: sole-copy risk.
                summary["save_artifacts_sha_mismatch"] += 1
                log_line(log_path, {"event": "skip", "entry": name, "kind": kind, "reason": "content hash not acknowledged"})
                continue
            summary["save_artifacts_candidates"] += 1
            if dry_run or not sa_apply:
                log_line(log_path, {"event": "would_delete", "entry": name, "kind": kind, "bytes": total_bytes})
                summary["save_artifacts_would_delete"] += 1
                summary["save_artifacts_would_free_bytes"] += total_bytes
                continue
            if not budget_left():
                break
            qname = f"{name}.q{int(time.time() * 1000)}.{os.getpid()}"
            qpath = quarantine_dir / qname
            # Same evidence protocol as conversions, extended with the exact
            # acknowledgement pair: recovery re-verifies the live manifest before
            # anything is collected, and this record is what it is checked against.
            try:
                sa_root_ino = os.lstat(entry).st_ino
            except OSError:
                summary["errors"] += 1
                continue
            vet = {
                "version": 1,
                "qname": qname,
                "original": name,
                "kind": kind,
                "basis": "save_artifact",
                "digest": digest,
                "total_bytes": total_bytes,
                "root_ino": sa_root_ino,
                "vetted_ts": time.time(),
                "document_key": base,
                "content_sha256": content_sha,
            }
            if not write_vet_record(quarantine_dir, vet):
                summary["errors"] += 1
                log_line(log_path, {"event": "skip", "entry": name, "reason": "cannot persist vetting evidence"})
                continue
            try:
                os.rename(entry, qpath)
            except OSError as exc:
                summary["errors"] += 1
                log_line(log_path, {"event": "rename_error", "entry": name, "error": str(exc)})
                try:
                    (quarantine_dir / (qname + _VET_SUFFIX)).unlink()
                except OSError:
                    pass
                continue
            rename_ts = time.time()
            log_line(log_path, {"event": "quarantined", "entry": name, "kind": kind})
            pending.append((qpath, name, digest, total_bytes, rename_ts))
            continue
        if kind == "readonly_view":
            summary["readonly_reported"] += 1
            continue
        if kind == "editor_base":
            summary["editor_base_reported"] += 1
            continue
        if kind != "conversion":
            continue

        sig = dir_signature(entry)
        if sig is None:
            summary["candidates"] += 1
            summary["skipped_uncertain"] += 1
            log_line(log_path, {"event": "skip", "entry": name, "kind": kind, "reason": "unusual or unreadable tree"})
            continue
        digest, latest_ns, total_bytes, _count = sig
        if latest_ns > floor_ns:
            continue  # too young to be a candidate at all
        summary["candidates"] += 1

        if name in busy_conversion_entries:
            summary["skipped_active"] += 1
            log_line(log_path, {"event": "skip", "entry": name, "kind": kind, "reason": "active"})
            continue
        incomplete = False
        if not output_complete(entry):
            # A crashed conversion (input copies only, nothing mid-write, long idle)
            # is the same class of reproducible garbage as a completed one; anything
            # else stays uncertain and is preserved.
            if failed_conversion(entry) and latest_ns <= incomplete_floor_ns:
                incomplete = True
                summary["incomplete_conversions"] += 1
            else:
                summary["skipped_uncertain"] += 1
                log_line(log_path, {"event": "skip", "entry": name, "kind": kind, "reason": "uncertain"})
                continue

        if dry_run:
            log_line(log_path, {"event": "would_delete", "entry": name, "kind": kind, "bytes": total_bytes,
                                **({"incomplete": True} if incomplete else {})})
            summary["would_delete"] += 1
            summary["would_free_bytes"] += total_bytes
            continue

        if not budget_left():
            break

        # The synchronization point: after this atomic rename no process can newly
        # open the entry at its original path. A conversion starting now creates a
        # fresh directory - which is then far too young to ever be a candidate.
        qname = f"{name}.q{int(time.time() * 1000)}.{os.getpid()}"
        qpath = quarantine_dir / qname
        # Vet evidence first: a tree quarantined without durable evidence could
        # never be collected after a crash, so the rename must not happen at all.
        try:
            root_ino = os.lstat(entry).st_ino
        except OSError:
            summary["errors"] += 1
            continue
        vet = {
            "version": 1,
            "qname": qname,
            "original": name,
            "kind": kind,
            "basis": "incomplete" if incomplete else "complete",
            "digest": digest,
            "total_bytes": total_bytes,
            "root_ino": root_ino,
            "vetted_ts": time.time(),
        }
        if not write_vet_record(quarantine_dir, vet):
            summary["errors"] += 1
            log_line(log_path, {"event": "skip", "entry": name, "reason": "cannot persist vetting evidence"})
            continue
        try:
            os.rename(entry, qpath)
        except OSError as exc:
            summary["errors"] += 1
            log_line(log_path, {"event": "rename_error", "entry": name, "error": str(exc)})
            try:
                (quarantine_dir / (qname + _VET_SUFFIX)).unlink()
            except OSError:
                pass
            continue
        rename_ts = time.time()
        log_line(log_path, {"event": "quarantined", "entry": name,
                            **({"incomplete": True} if incomplete else {})})
        pending.append((qpath, name, digest, total_bytes, rename_ts))

    # Phase 2 (apply only): settle, re-verify the per-file digest, remove.
    # One bounded wait covers the tail of the batch: entries renamed early in the
    # scan are already long past the settle delay, so at most settle_sec is added.
    if not dry_run and pending:
        youngest = max(rename_ts for _q, _o, _d, _b, rename_ts in pending)
        wait = settle_sec - (time.time() - youngest)
        if wait > 0:
            time.sleep(wait)
    if not dry_run:
        for qpath, original, digest, total_bytes, rename_ts in pending:
            if not budget_left():
                summary["quarantined_pending"] += 1
                continue
            elapsed = time.time() - rename_ts
            if elapsed < settle_sec:
                # Deferred to the next run: it will be collected as a leftover,
                # fully vetted and long past the settle delay by then.
                summary["quarantined_pending"] += 1
                log_line(log_path, {"event": "defer", "entry": original, "reason": "settle delay not elapsed"})
                continue
            sig_now = dir_signature(qpath)
            if sig_now is None or sig_now[0] != digest:
                # Content changed while quarantined: a writer raced the rename.
                # The entry stays in quarantine (never back in service). It is NOT
                # silently collected next run: the persisted vetting evidence no
                # longer matches its content, so recovery preserves it permanently
                # and reports it for manual inspection.
                summary["skipped_unstable"] += 1
                log_line(log_path, {"event": "skip", "entry": original, "reason": "digest changed in quarantine"})
                continue
            if classify(original) == "save_artifact":
                # Save artifacts (and nothing else) are re-verified live even inside
                # the same run: the settle delay is exactly long enough for the gate
                # to flip or the manifest to expire underneath a batch.
                vet_now = read_vet_record(quarantine_dir, qpath.name)
                if vet_now is None or vet_now.get("kind") != "save_artifact":
                    summary["skipped_unstable"] += 1
                    log_line(log_path, {"event": "skip", "entry": original, "reason": "save-artifact vetting evidence unreadable at deletion time"})
                    continue
                refusal = revet_save_artifact(qpath, original, vet_now)
                if refusal is not None:
                    log_line(log_path, {"event": "skip", "entry": original, "reason": "save-artifact re-verification failed: " + refusal})
                    continue
            if remove_tree(qpath, original, total_bytes):
                try:
                    (quarantine_dir / (qpath.name + _VET_SUFFIX)).unlink()
                except OSError:
                    pass

    log_line(log_path, {"event": "run_end", **{k: summary[k] for k in ("deleted", "bytes_freed", "would_delete", "errors")}})
    write_status(status_path, summary, started)
    mode = "DRY-RUN" if dry_run else "APPLY"
    print(
        f"{mode}: candidates={summary['candidates']} "
        f"would_delete={summary['would_delete']} deleted={summary['deleted']} "
        f"freed={summary['bytes_freed'] / 1e6:.0f}MB active={summary['skipped_active']} "
        f"uncertain={summary['skipped_uncertain']} unstable={summary['skipped_unstable']} "
        f"incomplete={summary['incomplete_conversions']} "
        f"quarantined_pending={summary['quarantined_pending']} "
        f"quarantined_unverified={summary['quarantined_unverified']} "
        f"quarantined_mutated={summary['quarantined_mutated']} "
        f"save_artifacts_kept={summary['save_artifacts_reported']} "
        f"sa_candidates={summary['save_artifacts_candidates']} "
        f"sa_would_delete={summary['save_artifacts_would_delete']} "
        f"sa_no_ack={summary['save_artifacts_no_ack']} "
        f"sa_sha_mismatch={summary['save_artifacts_sha_mismatch']} "
        f"editor_base_reported={summary['editor_base_reported']} errors={summary['errors']}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
