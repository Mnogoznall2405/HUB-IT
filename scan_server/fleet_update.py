"""Synchronous whole-fleet self-update scheduler (opt-in, server-side manifest only).

One operator command updates the fleet: old Python agents go through the
compatible bridge package first, C# agents take the target directly, offline
machines join automatically when they return, and failures are isolated per
host. Disabled unless SCAN_FLEET_MANIFEST names an absolute local JSON path.
"""
import hashlib
import json
import logging
import math
import os
import re
import sys
import tempfile
import threading
import time
from pathlib import Path

if sys.platform == "win32":
    import msvcrt
else:
    import fcntl

from fastapi import HTTPException

from .agent_package import package_payload, resolve_agent_package
from .computer_updates import version as parse_version
from .database import SELF_UPDATE_LIMIT as LIMIT
from .fleet_observation import observe

logger = logging.getLogger(__name__)

ACTIVE = {"queued", "delivered", "acknowledged"}
RESTRICTED_SHA256 = "f26e233377314b8c3de67aed99a7e2667b91851dd8d9eab2d661145c88001f66"
STANDARD = "89b44b382609cc00a0dad16df84363e360e533f6d0a73c177a7c03dcfc4857cd"
PYTHON = "e027e713c837154e4569fccbcd4b6e600ed8ef380b743c71623f05e1fc197ba4"
DUAL_PINS = "e495c0ec43d494682108d3575d6b9a87c2ee68050b3aa27f0f24079487284473"
DUAL_VERSION = "1.4.51"
_UNSAFE_NAME = re.compile(r"\A[A-Za-z0-9][A-Za-z0-9 ._-]{0,120}\.msi\Z")
_MAC = re.compile(r"\A[0-9A-F][02468ACE][0-9A-F]{10}\Z")


def binding(r, info):
    fields = [r["agent_id"], r["mac"], r["version"], r["key_hash"], r["inventory_key_hash"],
              r["uid"], r["hardware"], info.msi_sha256]
    if info.msi_sha256 == RESTRICTED_SHA256:
        fields.append(r.get("inventory_mac"))
    return "fleet-" + hashlib.sha256(json.dumps(fields, separators=(",", ":")).encode()).hexdigest()


def _unsafe_path(path):
    try:
        resolved = path.resolve(strict=True)
    except (OSError, RuntimeError):
        return True
    is_junction = getattr(path, "is_junction", lambda: False)
    return resolved != path or not path.is_file() or path.is_symlink() or is_junction()


def _pin_hash(text):
    return hashlib.sha256(str(text).encode("utf-8")).hexdigest()


def _dual_match(r, release, now):
    """Anchored-dual eligibility evidence for the pinned 1.4.51 migration path."""
    if release.dual is None:
        return False
    host = r["agent_id"]
    pin = release.pins.get(host)
    if not isinstance(pin, dict):
        return False
    if r["version"] != "1.4.26" or r["inventory_version"] != "1.4.26":
        return False
    if str(r.get("source_id") or "") != str(pin.get("receipt") or "") or not pin.get("receipt"):
        return False
    if r.get("source_ok") is not True or r.get("failed_target") is not False:
        return False
    if r.get("dual_unique") is not True:
        return False
    scan_mac, inv_mac = r["mac"] or "", r.get("inventory_mac") or ""
    if not _valid_mac(scan_mac) or not _valid_mac(inv_mac):
        return False
    if type(r["full_at"]) is not int or not 0 <= now - r["full_at"] <= 3600:
        return False
    parts = r.get("hardware_parts")
    if (not isinstance(parts, list) or len(parts) != 5
            or any(not isinstance(part, str) or not part for part in parts)):
        return False
    if pin.get("scan") != _pin_hash(scan_mac) or pin.get("inventory") != _pin_hash(inv_mac):
        return False
    if pin.get("hardware") != _pin_hash(json.dumps(parts)):
        return False
    if pin.get("pair") != _pin_hash(f"hub-it/dual/v1|{host}|{scan_mac}|{inv_mac}"):
        return False
    return True


class Release:
    def __init__(self, raw, digest, target, bridge, document):
        self.raw = raw
        self.digest = digest
        self.target = target
        self.bridge = bridge
        self.document = document
        self.target_sources = set(document["target"]["sources"])
        self.bridge_sources = set(document["bridge"]["sources"]) if bridge is not None else set()
        self.bridge_version = str(document["bridge"]["version"]) if bridge is not None else None


def _check_filename(filename):
    name = Path(str(filename or "")).name
    if name != filename or not _UNSAFE_NAME.fullmatch(name) or ":" in name or ".." in name:
        raise ValueError("Unsafe package filename")
    lowered = name.lower()
    if lowered.startswith("hub-it-agent-pilot-") or "migration" in lowered or "upgrade-maintenance" in lowered:
        raise ValueError("Pilot or maintenance package cannot update the fleet")
    return name


def load_release(manifest_path):
    """Strictly validate the local manifest and resolve pinned local packages."""
    path = Path(manifest_path)
    if not path.is_absolute() or _unsafe_path(path):
        raise ValueError("Invalid manifest")
    raw = path.read_bytes()
    document = json.loads(raw.decode("utf-8"))
    if not isinstance(document, dict) or set(document) - {"target", "bridge"} or not isinstance(document.get("target"), dict):
        raise ValueError("Invalid manifest")
    base = path.parent
    resolved = {}
    seen_sources = set()
    for kind in ("target", "bridge"):
        entry = document.get(kind)
        if entry is None:
            continue
        if not isinstance(entry, dict) or set(entry) != {"version", "filename", "sha256", "sources"}:
            raise ValueError("Invalid manifest")
        filename = _check_filename(entry["filename"])
        sha = str(entry["sha256"]).strip().lower()
        if not re.fullmatch(r"[0-9a-f]{64}", sha) or sha == RESTRICTED_SHA256:
            raise ValueError("Restricted or invalid package digest")
        ver = parse_version(str(entry["version"]))
        sources = entry["sources"]
        if (ver is None or not isinstance(sources, list) or not sources
                or any(parse_version(str(s)) is None for s in sources)
                or len(set(sources)) != len(sources) or any(s in seen_sources for s in sources)):
            raise ValueError("Invalid version sources")
        if any(parse_version(str(s)) >= ver for s in sources):
            raise ValueError("Sources must be older than the package")
        seen_sources.update(sources)
        package = base / filename
        if _unsafe_path(package):
            raise ValueError("Unsafe package path")
        info = resolve_agent_package(package_path=str(package), package_sha256=sha, package_version=str(entry["version"]))
        if info.local_path is None or info.msi_sha256 != sha or info.expected_version != str(entry["version"]):
            raise ValueError("Package pin mismatch")
        resolved[kind] = info
    target = resolved.get("target")
    bridge = resolved.get("bridge")
    if target is None or (bridge is not None and str(document["bridge"]["version"]) not in document["target"]["sources"]):
        raise ValueError("Bridge version must be a target source")
    if bridge is not None and parse_version(str(document["bridge"]["version"])) >= parse_version(str(document["target"]["version"])):
        raise ValueError("Bridge must be older than target")
    release = Release(raw, hashlib.sha256(raw).hexdigest(), target, bridge, document)
    release.dual = None
    release.pins = {}
    _try_dual(release, base, document)
    if release.dual is not None:
        # Consent covers the effective package set, including the pinned pilot population.
        release.digest = _pin_hash(json.dumps([
            'fleet-dual-v1', release.digest, DUAL_PINS, release.dual.expected_version, release.dual.msi_sha256,
        ]))
    return release


def _try_dual(release, base, document):
    """Optional anchored dual-candidate 1.4.51 path: only ever attached to the exact
    standard 1.4.47 / python-bridge 1.4.26 release. Invalid optional config disables
    dual only, never the standard release."""
    try:
        if document["target"]["version"] != "1.4.47" or release.target.msi_sha256 != STANDARD:
            return
        if release.bridge is None or str(document["bridge"]["version"]) != "1.4.26" or release.bridge.msi_sha256 != PYTHON:
            return
        candidates = base / "dual-candidates.json"
        if not candidates.exists():
            return
        if _unsafe_path(candidates):
            raise ValueError("unsafe pins")
        raw = candidates.read_bytes()
        if hashlib.sha256(raw).hexdigest() != DUAL_PINS:
            raise ValueError("pins digest")
        pins = json.loads(raw.decode("utf-8"))
        if not isinstance(pins, dict) or len(pins) != 28 or any(not isinstance(v, dict) for v in pins.values()):
            raise ValueError("pins shape")
        package = base / "HUB-IT-Agent-Update-1.4.51-win64.msi"
        if _unsafe_path(package):
            raise ValueError("unsafe dual package")
        info = resolve_agent_package(package_path=str(package), package_sha256=RESTRICTED_SHA256,
                                     package_version=DUAL_VERSION)
        if info.local_path is None or info.msi_sha256 != RESTRICTED_SHA256 or info.expected_version != DUAL_VERSION:
            raise ValueError("dual pin mismatch")
        release.dual = info
        release.pins = pins
    except (OSError, ValueError, RuntimeError) as exc:
        logger.warning("Fleet dual path disabled: %s", type(exc).__name__)
        release.dual = None
        release.pins = {}


def payload_for(info):
    return {**package_payload(info), "msi_url": "fleet-update/package"}


class _FileLock:
    """Cross-process one-byte exclusive lock plus the in-process thread lock."""

    def __init__(self, path):
        self._path = path
        self._thread = threading.Lock()

    def __enter__(self):
        self._thread.acquire()
        self._handle = open(self._path, "a+b")
        try:
            self._handle.seek(0)
            if sys.platform == "win32":
                msvcrt.locking(self._handle.fileno(), msvcrt.LK_LOCK, 1)
            else:
                fcntl.flock(self._handle.fileno(), fcntl.LOCK_EX)
        except Exception:
            self._handle.close()
            self._thread.release()
            raise
        return self

    def __exit__(self, *exc):
        try:
            self._handle.seek(0)
            if sys.platform == "win32":
                msvcrt.locking(self._handle.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(self._handle.fileno(), fcntl.LOCK_UN)
        finally:
            self._handle.close()
            self._thread.release()
        return False


def _write_atomic(path, data):
    handle, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=path.name + ".")
    try:
        with os.fdopen(handle, "wb") as stream:
            stream.write(json.dumps(data, separators=(",", ":")).encode())
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _valid_mac(mac):
    return isinstance(mac, str) and bool(_MAC.fullmatch(mac)) and mac != "000000000000"


class FleetUpdate:
    def __init__(self, store, state_dir, manifest=None):
        self.store = store
        self.dir = Path(state_dir)
        self.manifest_path = manifest if manifest is not None else os.getenv("SCAN_FLEET_MANIFEST", "").strip()
        self._state_file = self.dir / "state.json"
        self._lock_file = self.dir / "fleet.lock"

    # ----- state -----
    def _read_state(self):
        try:
            data = json.loads(self._state_file.read_bytes().decode("utf-8"))
        except FileNotFoundError:
            return {"release": None, "started": False, "paused": False}
        except (OSError, ValueError):
            raise RuntimeError("Corrupt fleet state")
        if (not isinstance(data, dict) or set(data) - {"release", "started", "paused"}
                or type(data.get("started")) is not bool or type(data.get("paused")) is not bool
                or (data.get("release") is not None and not re.fullmatch(r"[0-9a-f]{64}", str(data["release"])))):
            raise RuntimeError("Corrupt fleet state")
        return {"release": data.get("release"), "started": data["started"], "paused": data["paused"]}

    def _write_state(self, state):
        _write_atomic(self._state_file, state)

    def _release(self):
        if not self.manifest_path:
            return None
        return load_release(self.manifest_path)

    # ----- control -----
    def control(self, action, release):
        if action not in ("start", "pause"):
            raise HTTPException(400, "Unsupported action")
        if not self.manifest_path:
            raise HTTPException(503, "Fleet update is disabled")
        if not self.store.is_postgres:
            raise HTTPException(503, "Fleet update requires PostgreSQL")
        if not self.dir.is_dir():
            self.dir.mkdir(parents=True, exist_ok=True)
        with _FileLock(self._lock_file):
            try:
                current = self._release()
            except (OSError, ValueError, RuntimeError):
                raise HTTPException(503, "Fleet release unavailable") from None
            try:
                state = self._read_state()
            except RuntimeError:
                raise HTTPException(503, "Fleet state unavailable") from None
            if str(release).lower() != current.digest:
                raise HTTPException(409, "Stale release")
            if action == "start":
                state = {"release": current.digest, "started": True, "paused": False}
            else:
                if state["release"] == current.digest and state["started"]:
                    state["paused"] = True
            self._write_state(state)
        return self.status()

    # ----- eligibility -----
    def _classify(self, rows, now, release):
        counts = {k: 0 for k in ("ready", "bridge", "current", "offline", "unsupported", "identity",
                                 "busy", "health", "failed", "waiting")}
        ready = []
        for r in rows:
            outcome = self._classify_one(r, now, release)
            counts[outcome[0]] += 1
            if outcome[0] in ("ready", "bridge"):
                ready.append((r, outcome[1]))
        return counts, ready

    def _classify_one(self, r, now, release):
        host = r["agent_id"]
        scan_v = r["version"]
        target_v = release.target.expected_version
        # fail-closed freshness and binding evidence before any version routing
        if (r["status"] != "online"
                or any(type(r[k]) is not int or not 0 <= now - r[k] <= 720 for k in ("last_seen_at", "seen"))):
            return ("offline", None)
        if type(r["full_at"]) is not int or not 0 < r["full_at"] <= r["seen"]:
            return ("waiting", None)
        if (host != r["host"] or not re.fullmatch(r"[a-z0-9_.-]{1,255}", host)
                or r["key_hash"] == r["inventory_key_hash"]
                or any(not isinstance(r[k], str) or not re.fullmatch("[0-9a-f]{64}", r[k])
                       for k in ("key_hash", "inventory_key_hash"))):
            return ("identity", None)
        if release.dual is not None and release.target.msi_sha256 == STANDARD \
                and (scan_v == DUAL_VERSION or r["inventory_version"] == DUAL_VERSION):
            # exact current 1.4.51 with signed pin inventory MAC and valid claims:
            # count current only when verified; anything else is isolated, never downgraded
            uid51, hw51 = r["uid"], r["hardware"]
            claims51 = bool(uid51 and hw51 and uid51 == r["reported_uid"] and hw51 == r["reported_hardware"]
                            and isinstance(uid51, str)
                            and re.fullmatch("[a-f0-9]{12}4[a-f0-9]{3}[89ab][a-f0-9]{15}", uid51)
                            and isinstance(hw51, str) and re.fullmatch("[a-f0-9]{64}", hw51))
            inv_mac51 = r.get("inventory_mac") or ""
            pin51 = release.pins.get(host)
            signed51 = bool(isinstance(pin51, dict) and _valid_mac(inv_mac51)
                            and pin51.get("inventory") == _pin_hash(inv_mac51))
            payload51 = r["payload"] if isinstance(r.get("payload"), dict) else {}
            if (scan_v == r["inventory_version"] == DUAL_VERSION and signed51 and claims51
                    and r["unique_card"] and r["mac"] == inv_mac51 and r["task_id"] is not None
                    and payload51.get("msi_sha256") == RESTRICTED_SHA256):
                outcome = self._latest_outcome(r, now, release.dual)
                return outcome if outcome is not None else ("current", None)
            if scan_v == r["inventory_version"] == DUAL_VERSION:
                return ("identity", None)
            return ("unsupported", None)
        alternate = bool(r.get("inventory_mac") and r["inventory_mac"] != r["mac"])
        # never let an alternate route use standard MSI, nor a pinned python host fallback when MAC changes
        if alternate or (scan_v == "1.4.26" and host in release.pins):
            if not alternate or not _dual_match(r, release, now):
                return ("identity", None)
        elif not r["unique_card"] or not _valid_mac(r["mac"] or ""):
            return ("identity", None)
        if scan_v == target_v and r["inventory_version"] == target_v:
            outcome = self._latest_outcome(r, now, release.target) if r["task_id"] is not None else None
            return outcome if outcome is not None else ("current", None)
        if scan_v != r["inventory_version"] or not parse_version(scan_v or ""):
            return ("unsupported", None)
        if alternate:
            stage = release.dual  # pinned dual rows never reuse the target MSI
        elif scan_v in release.bridge_sources:
            stage = release.bridge
        elif scan_v in release.target_sources and scan_v != release.bridge_version:
            stage = release.target
        elif release.bridge is not None and scan_v == release.bridge_version:
            stage = release.target
        else:
            return ("unsupported", None)
        if scan_v == "1.4.26" and stage is release.target and r.get("failed_target") is True:
            return ("failed", None)
        # identity claims: python-line migration allows no identity at all;
        # C#-line sources require a valid equal reported pair.
        if parse_version(scan_v) <= parse_version("1.4.26"):
            if any(r[k] is not None for k in ("uid", "hardware", "reported_uid", "reported_hardware")):
                return ("identity", None)
        else:
            uid, hardware = r["uid"], r["hardware"]
            if not (uid and hardware and uid == r["reported_uid"] and hardware == r["reported_hardware"]):
                return ("identity", None)
            if not (isinstance(uid, str) and re.fullmatch("[a-f0-9]{12}4[a-f0-9]{3}[89ab][a-f0-9]{15}", uid)
                    and isinstance(hardware, str) and re.fullmatch("[a-f0-9]{64}", hardware)):
                return ("identity", None)
        if r["task_status"] in ACTIVE:
            return ("waiting", None)
        # every queue counter must be exactly zero; only the pending marker may be absent
        if r["job"] is not False or type(r["busy"]) is not int or r["busy"] != 0 \
                or type(r["updating"]) is not int or r["updating"] != 0:
            return ("busy", None)
        if any(type(r[k]) is not int or r[k] != 0
               for k in ("outbox_depth", "dead_letter_depth", "pending_inventory",
                         "dead_inventory", "pending_scan", "dead_scan")):
            return ("busy", None)
        if r["pending"] not in (None, False) and r["pending"] != {} and r["pending"] != []:
            return ("busy", None)
        free = r["free_gb"]
        rename_only = (scan_v == "1.4.26" and stage.msi_sha256 in (STANDARD, RESTRICTED_SHA256)
                       and r["reboot"] is True and r.get("reboot_reasons") == ["pending_file_rename"]
                       and r.get("source_ok") is True and r.get("failed_target") is False
                       and type(r["full_at"]) is int and 0 <= now - r["full_at"] <= 3600)
        if (isinstance(free, bool) or not isinstance(free, (int, float)) or not math.isfinite(free)
                or free < 5 or (r["reboot"] is not False and not rename_only)):
            return ("health", None)
        if r["task_id"] is not None:
            outcome = self._latest_outcome(r, now, stage)
            if outcome is not None:
                return outcome
        return ("ready" if stage is release.target or stage is release.dual else "bridge", stage)

    def _latest_outcome(self, r, now, stage):
        if r["task_status"] in ACTIVE:
            return ("waiting", None)
        if r["task_status"] in ("failed", "expired"):
            return ("failed", None)
        if r["task_status"] != "completed":
            return ("failed", None)
        result = r["result"] if isinstance(r["result"], dict) else {}
        payload = r["payload"] if isinstance(r["payload"], dict) else {}
        digest = result.get("msi_sha256")
        fresh = (type(r["full_at"]) is int and type(r["created_at"]) is int
                 and r["full_at"] >= r["created_at"])
        if (result.get("verified") is True
                and type(result.get("msi_exit_code")) is int and result["msi_exit_code"] == 0
                and result.get("current_version") == r["version"]
                and result.get("expected_version") == payload.get("expected_version") == r["version"]
                and isinstance(digest, str) and re.fullmatch("[0-9a-f]{64}", digest)
                and digest == payload.get("msi_sha256") and fresh):
            return None
        if not fresh:
            return ("waiting", None)  # completed but the fresh full report is still pending
        return ("failed", None)

    # ----- cycle -----
    def cycle(self, stop_event=None):
        if not self.manifest_path or not self.store.is_postgres:
            return
        if not self.dir.is_dir():
            self.dir.mkdir(parents=True, exist_ok=True)
        with _FileLock(self._lock_file):
            state = self._read_state()
            try:
                release = self._release()
            except (OSError, ValueError, RuntimeError):
                return
            if not state["started"] or state["paused"] or state["release"] != release.digest:
                return
            now = int(time.time())
            rows = observe(self.store, pins=release.pins)
            _, ready = self._classify(rows, now, release)
            total_active = max((int(r["total_active"] or 0) for r in rows), default=0)
            slots = max(0, LIMIT - total_active)
            first = rows[0] if rows else {}
            dual_failed = int(first.get("dual_failed") or 0)
            dual_verified = int(first.get("dual_verified") or 0)
            dual_issued = int(first.get("dual_issued") or 0)
            dual_budget = (0 if dual_failed or "dual_issued" not in first
                           else (slots if dual_verified >= 2 else max(0, 2 - dual_issued)))
            payloads = {}
            for r, info in ready:
                if slots <= 0 or (stop_event is not None and stop_event.is_set()):
                    break
                if release.dual is not None and info is release.dual:
                    if dual_budget <= 0:
                        continue  # pilot budget exhausted: dual waits, other hosts proceed
                    dual_budget -= 1
                if info.msi_sha256 not in payloads:
                    payloads[info.msi_sha256] = payload_for(info)
                try:
                    task = self.store.create_task(
                        agent_id=r["agent_id"], command="self_update", payload=payloads[info.msi_sha256],
                        ttl_days=1, require_idle=True,
                        computer_guard=(r["agent_id"], r["mac"], r["version"]),
                        dedupe_key=binding(r, info))
                except Exception:
                    slots -= 1  # ambiguous write: reserve the slot, never retry blindly
                    continue
                if task.get("reason") == "self_update_limit":
                    break
                if task.get("blocked") and not task.get("id"):
                    continue  # blocked hosts do not consume slots; try the next ready host
                slots -= 1

    # ----- status -----
    def status(self):
        empty = {"target": None, "release": None, "active": None, "limit": LIMIT,
                 "counts": {}, "can_pause": False}
        if not self.manifest_path:
            return {"state": "disabled", **empty}
        try:
            release = self._release()
        except (OSError, ValueError, RuntimeError):
            return {"state": "unavailable", **empty}
        pinned = {"target": release.target.expected_version, "release": release.digest}
        if release.dual is not None:
            pinned['dual_target'] = release.dual.expected_version
        try:
            state = self._read_state()
        except RuntimeError:
            return {"state": "unavailable", **empty, **pinned}
        if not self.store.is_postgres:
            return {"state": "unavailable", **empty, **pinned}
        name = "idle"
        if state["started"]:
            if state["release"] != release.digest:
                name = "changed"
            elif state["paused"]:
                name = "paused"
            else:
                name = "running"
        can_pause = bool(state["started"] and not state["paused"] and state["release"] == release.digest)
        try:
            now = int(time.time())
            rows = observe(self.store, pins=release.pins)
            counts, _ = self._classify(rows, now, release)
            active = max((int(r["total_active"] or 0) for r in rows), default=0)
        except Exception as exc:
            logger.warning("Fleet observation failed: %s", type(exc).__name__)
            return {"state": "unavailable", **empty, **pinned, "can_pause": can_pause}
        return {"state": name, **empty, **pinned, "can_pause": can_pause,
                "counts": counts, "active": active}

    # ----- delivery -----
    def delivery(self, host, token):
        info, _ = self._authorize_delivery(host, token)
        return info

    def preflight(self, host, token, task_id):
        """Read-only check of the acknowledged task, never an install authorization."""
        info, row = self._authorize_delivery(host, token)
        if (row["task_id"] != task_id or row["task_status"] != "acknowledged"
                or not _valid_mac(row.get("inventory_mac"))):
            raise HTTPException(409, "Fleet preflight mismatch")
        return {"agent_id": host, "task_id": task_id, "expected_version": info.expected_version,
                "msi_sha256": info.msi_sha256, "scan_mac": row["mac"], "inventory_mac": row["inventory_mac"]}

    def _authorize_delivery(self, host, token):
        if not self.manifest_path:
            raise HTTPException(503, "Fleet update is disabled")
        try:
            release = self._release()
        except (OSError, ValueError, RuntimeError):
            raise HTTPException(503, "Fleet release unavailable") from None
        state = self._read_state()
        if not state["started"] or state["release"] != release.digest:
            raise HTTPException(409, "No current fleet release")
        rows = observe(self.store, host)
        if len(rows) != 1:
            raise HTTPException(409, "Ambiguous fleet host")
        r = rows[0]
        if r["agent_id"] != host or hashlib.sha256(token.encode()).hexdigest() != (r["key_hash"] or ""):
            raise HTTPException(403, "Unbound fleet host")
        task_id = r["task_id"]
        if (task_id is None or r["task_status"] not in {"delivered", "acknowledged"}
                or int(r["busy"] or 0) != 1 or int(r["updating"] or 0) != 1):
            raise HTTPException(409, "No unique active fleet update")
        now = int(time.time())
        if type(r["created_at"]) is not int or not 0 <= now - r["created_at"] <= 900:
            raise HTTPException(409, "Fleet update task stale")
        payload = r["payload"] if isinstance(r["payload"], dict) else {}
        info = release.target
        if release.bridge is not None and payload.get("msi_sha256") == release.bridge.msi_sha256:
            info = release.bridge
        if release.dual is not None and payload.get("msi_sha256") == RESTRICTED_SHA256:
            info = release.dual
        expect = payload_for(info)
        if payload != expect or r["dedupe_key"] != binding(r, info):
            raise HTTPException(409, "Fleet update payload changed")
        # same eligibility as issuance, except the host's own active task
        row = dict(r)
        row.update(busy=0, updating=0, task_id=None, task_status=None)
        outcome = self._classify_one(row, now, release)
        if outcome[0] not in ("ready", "bridge") or outcome[1] is not info:
            raise HTTPException(409, "Fleet host no longer eligible")
        return info, r

    # ----- runner -----
    def run(self, stop_event):
        while not stop_event.is_set():
            try:
                self.cycle(stop_event)
            except Exception as exc:
                logger.warning("Fleet update cycle failed: %s", type(exc).__name__)
            stop_event.wait(10)
