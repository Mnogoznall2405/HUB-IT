"""Acknowledgement ledger for ONLYOFFICE save artifacts.

A ``<document_key>_<N>`` cache entry on the Document Server is the sole surviving copy of user
edits until the portal finishes storing them. Rows in ``my_file_office_artifact_acks`` are
written only after the save transaction commits, so each ``(document_key, content_sha256)``
pair is proof that the exact bytes survived in portal storage. The cache janitor may delete a
save artifact only when both the key prefix and the byte-exact content hash match an acked
row; without a matching row the artifact is preserved forever.

The write path is idempotent and never raises into the save flow: a missing acknowledgement is
repaired by :func:`reconcile_artifact_acks`, which reconstructs the same ``(key, sha)`` pairs
from the committed version rows. Losing an ack is therefore a self-healing event, while a
false ack is impossible by construction (the row can only name bytes that were committed).

Operational invariant: an ack row asserts that its exact bytes live in blob storage *forever*.
The invariant is enforced, not just documented: ``MyFilesService._release_blob_locked`` — the
only blob-row deletion path — deletes the matching ack rows in the same transaction that removes
the blob row, so pruning, purging and retention can never leave a dangling acknowledgement behind.
"""
from __future__ import annotations

import hashlib
import logging
import threading
import time
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError

from backend.appdb.db import app_session
from backend.appdb.models import AppMyFile, AppMyFileBlob, AppMyFileOfficeArtifactAck, AppMyFileVersion

logger = logging.getLogger(__name__)


# Reconciliation rotates through the file population instead of restarting at the first id on
# every pass: with more versioned files than ``max_files``, a restarting scan would reprocess the
# same head of the ordering forever and the tail would starve. The cursor is process-local —
# a restart simply begins a fresh cycle, which is correct because passes are idempotent.
_reconcile_lock = threading.Lock()
_reconcile_cursor = {"file_id": ""}


def reset_reconcile_cursor() -> None:
    """Test hook: restart the rotation cycle. Production never needs this."""
    with _reconcile_lock:
        _reconcile_cursor["file_id"] = ""


# Byte-verification cache for manifest serving. Keyed by blob file identity (path, size,
# mtime_ns): any replacement of the file — even a same-size one — invalidates the entry because
# a rewrite updates the mtime. Positive results are re-used for VERIFY_TTL_SEC, negative ones
# (corruption) are retained per identity as well: re-hashing known-corrupt bytes on every fetch
# is wasted IO, and the identity changing is exactly the event that justifies a fresh look.
VERIFY_TTL_SEC = 12 * 3600
# Per-manifest-call cap on verification IO, in megabytes of blob content read. The consumer is
# the hourly machine fetch, not an interactive client; 256 MB is a few seconds of sequential IO
# on the portal host. Weighting by bytes — not blob count — is the honest storage-load bound:
# one pathological 100 MB blob must not slip through a count-based budget at flat cost. Rows
# past the budget are simply not served yet — fail-closed, never a false proof — and the cache
# (which outlives any single call) covers the settled population after the first passes.
VERIFY_HASH_BUDGET_MB = 256
_verify_lock = threading.Lock()
_verify_cache: dict[tuple[str, int, int], tuple[float, bool]] = {}


def reset_blob_verification_cache() -> None:
    """Test hook: forget every cached verification."""
    with _verify_lock:
        _verify_cache.clear()


def delete_acks_for_orphaned_sha(session, content_sha256: str) -> int:
    """Drop ack rows whose proof bytes no longer exist. Called inside the blob-removal
    transaction so a dangling acknowledgement can never outlive the content it certifies."""
    sha = _normalize(content_sha256).lower()
    if len(sha) != 64:
        return 0
    removed = session.execute(
        AppMyFileOfficeArtifactAck.__table__.delete().where(AppMyFileOfficeArtifactAck.content_sha256 == sha)
    )
    count = int(removed.rowcount or 0)
    if count:
        logger.info("office.artifact_ack_revoked sha=%s rows=%s", sha[:12], count)
    return count


def _normalize(value: Any) -> str:
    return str(value or "").strip()


def record_artifact_ack(
    database_url: str,
    *,
    document_key: str,
    file_id: str,
    content_sha256: str,
    artifact_key: str = "",
) -> bool:
    """Journal that the artifact content is durably persisted. Idempotent; never raises.

    Returns True when the row exists after the call (written now or already present).
    """
    document_key = _normalize(document_key)
    file_id = _normalize(file_id)
    content_sha256 = _normalize(content_sha256).lower()
    if not document_key or not file_id or len(content_sha256) != 64:
        logger.warning(
            "office.artifact_ack_rejected key=%s file=%s sha_len=%s",
            document_key[:12], file_id[:12], len(content_sha256),
        )
        return False
    try:
        with app_session(database_url) as session:
            row = AppMyFileOfficeArtifactAck(
                document_key=document_key,
                file_id=file_id,
                content_sha256=content_sha256,
                artifact_key=_normalize(artifact_key)[:96],
                acked_at=datetime.now(timezone.utc),
            )
            session.add(row)
            try:
                session.flush()
            except IntegrityError:
                # Duplicate callback or reconciler overlap: the pair is already proven.
                session.rollback()
        return True
    except Exception:
        # A missing ack is self-healing (reconciler rebuilds it); the save itself already
        # committed and must never be failed by bookkeeping.
        logger.exception("office.artifact_ack_write_failed file_id=%s", file_id[:12])
        return False


def _verify_blob_bytes(path, expected_sha256: str, *, budget: list[int]) -> bool:
    """Byte-level proof that the stored file is exactly the acknowledged content.

    ``exists()`` is not evidence of integrity: a truncated write, a partial restore or
    filesystem damage all leave a present-but-wrong file. Full hashing of every blob on
    every fetch is the other extreme - so verification is cached by file identity
    (path, size, mtime_ns) and bounded per call by ``budget`` (a one-element list used as
    a mutable counter). Uncached entries beyond the budget return False here, which the
    caller treats as unproven - fail-closed, the artifact simply survives longer.
    """
    sha = _normalize(expected_sha256).lower()
    try:
        stat = path.stat()
    except OSError:
        return False
    if not stat.st_size:
        return False
    identity = (str(path), int(stat.st_size), int(stat.st_mtime_ns))
    now = time.monotonic()
    with _verify_lock:
        cached = _verify_cache.get(identity)
    if cached is not None and now - cached[0] < VERIFY_TTL_SEC:
        return cached[1]
    if budget[0] <= 0:
        return False
    # Deduct the real byte cost. A single oversized blob may push the counter negative -
    # the cap is soft for exactly one item per call so that even a blob larger than the
    # whole budget eventually gets verified (and then cached), instead of never.
    budget[0] -= int(stat.st_size)
    digest = hashlib.sha256()
    try:
        with open(path, "rb") as handle:
            for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                digest.update(chunk)
    except OSError:
        ok = False
    else:
        ok = digest.hexdigest() == sha
    with _verify_lock:
        _verify_cache[identity] = (now, ok)
    if not ok:
        logger.warning("office.artifact_ack_blob_hash_mismatch path=%s", str(path)[-60:])
    return ok


def list_artifact_acks(
    database_url: str,
    *,
    limit: int = 50000,
    verify_storage: bool = True,
    hash_budget_bytes: int = VERIFY_HASH_BUDGET_MB * 1024 * 1024,
) -> list[dict[str, Any]]:
    """Manifest of acked artefacts for the janitor: key prefix + byte-exact content hash.

    An acknowledgement is only as good as the bytes behind it. Every emitted row is
    verified against CURRENT storage: a blob row with the acked hash must exist, its
    physical file must be present, and the file's bytes must hash to the acknowledged
    SHA-256 (cached per file identity, bounded per call — see ``_verify_blob_bytes``).
    Version deletion, blob garbage collection, database restores and storage corruption
    therefore revoke acknowledgements automatically - the manifest stops certifying them
    instead of letting a cache artifact die on stale proof.

    Rows whose session is still OPEN are never emitted: a mid-session forcesave writes
    acknowledgements long before the artifact stops being live editing state, and the
    process scan on the janitor host cannot see editor sessions at all. The artifact
    becomes eligible only after the session's final save clears the key.
    """
    with app_session(database_url) as session:
        rows = session.scalars(
            select(AppMyFileOfficeArtifactAck).order_by(AppMyFileOfficeArtifactAck.id.desc()).limit(limit)
        ).all()
        if not rows:
            return []
        open_keys = {
            _normalize(key)
            for key in session.scalars(
                select(AppMyFile.office_session_key).where(AppMyFile.office_session_key != "")
            ).all()
        }
        open_keys.discard("")
        live_shas: set[str] | None = None
        if verify_storage:
            shas = {_normalize(row.content_sha256).lower() for row in rows}
            shas.discard("")
            blob_rows = session.scalars(
                select(AppMyFileBlob).where(AppMyFileBlob.original_sha256.in_(sorted(shas)))
            ).all() if shas else []
            # The physical file is the final arbiter: the row can be a moment away
            # from post-commit deletion, and a restored backup can reference paths
            # the storage root no longer holds.
            from backend.services.my_files_service import my_files_service

            live_shas = set()
            budget = [max(0, int(hash_budget_bytes))]
            for blob in blob_rows:
                try:
                    path = my_files_service._resolve_stored_path(blob.storage_path)
                    if _verify_blob_bytes(path, blob.original_sha256, budget=budget):
                        live_shas.add(_normalize(blob.original_sha256).lower())
                except Exception:
                    continue
        result = []
        for row in rows:
            sha = _normalize(row.content_sha256).lower()
            if live_shas is not None and sha not in live_shas:
                continue
            if _normalize(row.document_key) in open_keys:
                continue
            result.append(
                {
                    "document_key": _normalize(row.document_key),
                    "content_sha256": _normalize(row.content_sha256),
                    "artifact_key": _normalize(row.artifact_key),
                    "file_id": _normalize(row.file_id),
                    "acked_at": row.acked_at.isoformat() if row.acked_at else "",
                }
            )
        return result


def open_office_session_keys(database_url: str, *, limit: int = 5000) -> list[str]:
    """Currently open editing-session keys, for the janitor's defence in depth.

    The manifest's ack rows already exclude these keys; shipping the raw list lets the
    janitor additionally refuse deletion for artifacts whose acknowledgement predates a
    manifest-generation race (session reopened between manifest build and deletion time).
    """
    with app_session(database_url) as session:
        keys = session.scalars(
            select(AppMyFile.office_session_key)
            .where(AppMyFile.office_session_key != "")
            .limit(limit)
        ).all()
        return sorted({_normalize(key) for key in keys if _normalize(key)})


def reconcile_artifact_acks(
    database_url: str,
    *,
    file_batch_size: int = 200,
    max_files: int = 2000,
) -> dict[str, int]:
    """Rebuild ack rows lost to a crash between the save commit and the ack write.

    Exact-linkage reconstruction - no Cartesian pairing. A version row documents that
    the save of session ``session_key`` RETIRED the row's content; it never holds the
    content of its own session. The final content of session K is exactly what was
    current when the next version-creating save retired it, or the file's current blob
    when no later save exists. Walking each file's ordered version chain therefore
    yields the only provable pairs:

        row[i].session_key  ->  row[i+1].original_sha256   (or the current blob hash)

    In-place merges inside one session create no rows, so nothing can interleave
    between two chain entries. Rows with an empty ``session_key`` stay in the chain as
    restore boundary markers: they prove nothing themselves, but removing them would
    fabricate or hide numbering gaps. A pair is reconstructed only for adjacent version
    numbers - pruning leaves holes, and attributing content across a hole would certify
    bytes the chain cannot prove. Anything else the chain cannot prove - pruned versions,
    unchanged-content saves, sessions that never produced one - is simply not
    reconstructed: the janitor preserves those artifacts, which is the documented
    fail-safe posture for unprovable history.

    Bounded and batched: keyset-pagination over file ids, one IN-query per batch for
    versions, files and existing acks, one transaction per batch for the inserts.
    ``max_files`` caps a single pass and the cursor PERSISTS across passes: the next
    invocation resumes where this one ended, so a population larger than ``max_files``
    is fully covered after ceil(population / max_files) passes instead of the same head
    being reprocessed forever while the tail starves. When the cursor runs past the end
    the cycle wraps to the beginning.
    """
    ensured = 0
    scanned = 0
    files_scanned = 0
    with _reconcile_lock:
        last_file_id = _reconcile_cursor["file_id"]
    while files_scanned < max_files:
        with app_session(database_url) as session:
            file_ids = list(
                session.scalars(
                    select(AppMyFileVersion.file_id)
                    .where(AppMyFileVersion.session_key != "", AppMyFileVersion.file_id > last_file_id)
                    .group_by(AppMyFileVersion.file_id)
                    .order_by(AppMyFileVersion.file_id)
                    .limit(file_batch_size)
                ).all()
            )
            if not file_ids:
                if last_file_id and files_scanned == 0:
                    # Cursor persisted past the end of the ordering (population shrank or
                    # a previous pass ended exactly at the tail): wrap and restart this
                    # pass from the head instead of wasting a whole invocation.
                    last_file_id = ""
                    continue
                # End of the ordering after real work — or an empty population. Either way
                # the cycle is complete: the next pass starts from the head again.
                last_file_id = ""
                break
            files_scanned += len(file_ids)
            last_file_id = file_ids[-1]
            versions = session.scalars(
                select(AppMyFileVersion)
                .where(AppMyFileVersion.file_id.in_(file_ids))
                .order_by(AppMyFileVersion.file_id, AppMyFileVersion.version_no)
            ).all()
            file_rows = {
                row.id: row
                for row in session.scalars(select(AppMyFile).where(AppMyFile.id.in_(file_ids))).all()
            }

            # Chain-walk per file: exact (session key, persisted content) pairs.
            candidates: dict[tuple[str, str], str] = {}  # (key, sha) -> file_id
            by_file: dict[str, list[AppMyFileVersion]] = {}
            for version in versions:
                by_file.setdefault(version.file_id, []).append(version)
            for file_id, rows in by_file.items():
                file_row = file_rows.get(file_id)
                current_sha = _normalize(getattr(file_row, "original_sha256", "")).lower() if file_row else ""
                for index, row in enumerate(rows):
                    key = _normalize(row.session_key)
                    if not key:
                        continue
                    if index + 1 < len(rows):
                        if rows[index + 1].version_no != row.version_no + 1:
                            continue
                        sha = _normalize(rows[index + 1].original_sha256).lower()
                    else:
                        sha = current_sha
                    if len(sha) != 64:
                        continue  # content unprovable -> never reconstructed
                    scanned += 1
                    candidates[(key, sha)] = file_id
            if not candidates:
                continue

            # One query for what already exists instead of per-pair transactions.
            keys = sorted({key for key, _sha in candidates})
            existing = set()
            existing_rows = session.scalars(
                select(AppMyFileOfficeArtifactAck).where(AppMyFileOfficeArtifactAck.document_key.in_(keys))
            ).all()
            for ack in existing_rows:
                existing.add((_normalize(ack.document_key), _normalize(ack.content_sha256).lower()))
            missing = [
                (key, sha, file_id)
                for (key, sha), file_id in sorted(candidates.items())
                if (key, sha) not in existing
            ]
            if not missing:
                continue
            try:
                now = datetime.now(timezone.utc)
                # Bulk executemany insert: ORM add() would emit one round trip per row
                # to fetch autoincrement ids the reconciler never needs.
                session.execute(
                    AppMyFileOfficeArtifactAck.__table__.insert(),
                    [
                        {
                            "document_key": key,
                            "file_id": file_id,
                            "content_sha256": sha,
                            "artifact_key": "",
                            "acked_at": now,
                        }
                        for key, sha, file_id in missing
                    ],
                )
                session.flush()
                ensured += len(missing)
            except IntegrityError:
                # A concurrent writer (live callback or another reconcile) inserted some
                # of the pairs first. Everything is idempotent: the next pass heals it.
                session.rollback()
    with _reconcile_lock:
        # Concurrent passes may interleave their cursor writes; the worst outcome is a
        # repeated scan of a range, which is idempotent — progress is never lost because
        # every pass resumes from the latest persisted position.
        _reconcile_cursor["file_id"] = last_file_id
    return {"scanned": scanned, "ensured": ensured, "files_scanned": files_scanned}
