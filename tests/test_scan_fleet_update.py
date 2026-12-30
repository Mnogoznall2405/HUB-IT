"""Fleet-wide update scheduler: isolated unit/route coverage, no shared DB or network.

Why boundary-level fakes: the eligibility matrix, dedupe restart-safety and download
revalidation are decision logic that production PostgreSQL rows drive; a live database
cannot produce controlled contradictory states (rejected keys, identity mismatches,
late success) without touching shared data.
"""

from __future__ import annotations

import hashlib
import json
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

import scan_server.agent_package as agent_package
import scan_server.app as scan_app
import scan_server.fleet_update as fleet_update
from scan_server.database import ScanStore
from scan_server.fleet_update import FleetUpdate, binding, payload_for
from scan_server.fleet_observation import pilot_progress

TARGET_VERSION = "1.4.47"
BRIDGE_VERSION = "1.4.26"
NOW = int(time.time())


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _make_release(tmp_path: Path, monkeypatch, bridge=True):
    target_bytes = b"target-msi-" + str(tmp_path).encode() + (b"x" if bridge else b"y")
    bridge_bytes = b"bridge-msi-" + str(tmp_path).encode()
    target_file = tmp_path / "HUB-IT-Agent-Update-1.4.47-win64.msi"
    target_file.write_bytes(target_bytes)
    document = {
        "target": {
            "version": TARGET_VERSION,
            "filename": target_file.name,
            "sha256": _sha(target_bytes),
            "sources": ["1.4.26", "1.4.43"],
        }
    }
    if bridge:
        bridge_file = tmp_path / "HUB-IT Agent-1.4.26-win64.msi"
        bridge_file.write_bytes(bridge_bytes)
        document["bridge"] = {
            "version": BRIDGE_VERSION,
            "filename": bridge_file.name,
            "sha256": _sha(bridge_bytes),
            "sources": ["1.4.11"],
        }

    def fake_version(path):
        data = Path(path).read_bytes()
        if data == target_bytes:
            return TARGET_VERSION
        if data == bridge_bytes:
            return BRIDGE_VERSION
        raise AssertionError("unexpected MSI bytes")

    monkeypatch.setattr(agent_package, "_read_msi_product_version", fake_version)
    manifest = tmp_path / "fleet-manifest.json"
    manifest.write_text(json.dumps(document))
    return manifest, document


class FakeStore:
    """Capturing store with production-equivalent dedupe/idle semantics."""

    is_postgres = True

    def __init__(self):
        self.tasks = {}
        self.seq = 0
        self.lock = threading.Lock()

    def create_task(self, *, agent_id, command, payload, ttl_days, require_idle,
                    computer_guard, dedupe_key):
        with self.lock:
            active = [t for t in self.tasks.values() if t["agent_id"] == agent_id and t["status"] in fleet_update.ACTIVE]
            if require_idle and active:
                return {"blocked": True, "status": "blocked"}
            for t in self.tasks.values():
                if t["agent_id"] == agent_id and t["dedupe_key"] == dedupe_key and t["status"] in fleet_update.ACTIVE:
                    return dict(t)
            self.seq += 1
            task = {"id": self.seq, "agent_id": agent_id, "command": command, "payload": payload,
                    "dedupe_key": dedupe_key, "status": "queued", "created_at": int(time.time())}
            self.tasks[self.seq] = task
            return dict(task)


UID = "abcdef012345" + "4" + "abc" + "9" + "abcdef012345678"
HARDWARE = "ab" * 32


def csharp():
    return {"uid": UID, "hardware": HARDWARE, "reported_uid": UID, "reported_hardware": HARDWARE}


def row(host, version, *, now=NOW, seen_age=60, inventory_version=None, uid=None, hardware=None,
        reported_uid=None, reported_hardware=None, task=None, total_active=0, mac=None,
        key_hash="a" * 64, inv_key_hash="b" * 64, busy=0, updating=0, unique_card=True,
        outbox_depth=0, dead_letter_depth=0, free_gb=42.5, reboot=False, last_seen=None, seen=None, **extra):
    base = {
        "agent_id": host, "host": host, "version": version, "status": "online",
        "last_seen_at": (last_seen if last_seen is not None else now - seen_age),
        "outbox_depth": outbox_depth, "dead_letter_depth": dead_letter_depth,
        "mac": mac or "02" + hashlib.md5(host.encode()).hexdigest()[:10].upper(),
        "pending": None, "seen": (seen if seen is not None else now - 30),
        "full_at": min(now - 40, (seen if seen is not None else now - 30)),
        "inventory_version": inventory_version if inventory_version is not None else version,
        "uid": uid, "hardware": hardware, "reported_uid": reported_uid, "reported_hardware": reported_hardware,
        "pending_inventory": 0, "dead_inventory": 0, "pending_scan": 0, "dead_scan": 0,
        "free_gb": free_gb, "reboot": reboot, "key_hash": key_hash, "inventory_key_hash": inv_key_hash,
        "busy": busy, "updating": updating, "job": False,
        "task_id": None, "created_at": None, "task_status": None, "payload": None,
        "result": None, "dedupe_key": None, "total_active": total_active, "unique_card": unique_card,
        "inventory_mac": None, "dual_unique": False, "hardware_parts": None, "reboot_reasons": None,
        "source_id": None, "source_ok": False, "failed_target": False,
        "dual_issued": 0, "dual_verified": 0, "dual_failed": 0,
    }
    if task:
        base.update(task)
    base.update(extra)
    return base


@pytest.fixture()
def fleet_env(tmp_path, monkeypatch):
    manifest, document = _make_release(tmp_path, monkeypatch)
    state = tmp_path / "state"
    rows = []

    def fake_observe(store, host="", **kwargs):
        if host:
            return [r for r in rows if r["agent_id"] == host]
        return list(rows)

    monkeypatch.setattr(fleet_update, "observe", fake_observe)
    store = FakeStore()
    fleet = FleetUpdate(store, state, manifest=str(manifest))
    digest = hashlib.sha256(manifest.read_bytes()).hexdigest()
    return fleet, store, rows, digest, document


def test_disabled_by_default(tmp_path):
    fleet = FleetUpdate(FakeStore(), tmp_path / "s", manifest="")
    assert fleet.status()["state"] == "disabled"
    with pytest.raises(HTTPException) as exc:
        fleet.control("start", "0" * 64)
    assert exc.value.status_code == 503


def test_idle_until_explicit_start_and_no_autostart(fleet_env):
    fleet, store, rows, digest, _ = fleet_env
    rows.append(row("pc-01", "1.4.43", **csharp()))
    assert fleet.status()["state"] == "idle"
    fleet.cycle()
    assert store.tasks == {}, "no issuance before the operator start"
    fleet.control("start", digest)
    assert fleet.status()["state"] == "running"
    fleet.cycle()
    assert len(store.tasks) == 1
    task = next(iter(store.tasks.values()))
    assert task["payload"]["expected_version"] == TARGET_VERSION
    assert task["payload"]["msi_url"] == "fleet-update/package"
    assert task["dedupe_key"].startswith("fleet-")


def test_stale_release_rejected(fleet_env):
    fleet, store, rows, digest, _ = fleet_env
    with pytest.raises(HTTPException) as exc:
        fleet.control("start", "0" * 64)
    assert exc.value.status_code == 409


def test_release_change_stops_assigning(fleet_env, tmp_path):
    fleet, store, rows, digest, document = fleet_env
    rows.append(row("pc-01", "1.4.43", **csharp()))
    fleet.control("start", digest)
    fleet.cycle()
    assert len(store.tasks) == 1
    document["target"]["sources"] = ["1.4.26", "1.4.43", "1.4.44"]
    (tmp_path / "fleet-manifest.json").write_text(json.dumps(document))
    fleet.cycle()
    assert len(store.tasks) == 1, "changed release must stop assigning"
    assert fleet.status()["state"] == "changed"
    store.tasks.clear()
    fleet.cycle()
    assert store.tasks == {}
    fresh = hashlib.sha256((tmp_path / "fleet-manifest.json").read_bytes()).hexdigest()
    fleet.control("start", fresh)
    fleet.cycle()
    assert len(store.tasks) == 1, "explicit fresh start resumes against the new digest"


def test_cap_counts_total_active(fleet_env):
    fleet, store, rows, digest, _ = fleet_env
    for i in range(30):
        rows.append(row(f"pc-{i:02d}", "1.4.43", **csharp(), total_active=24))
    fleet.control("start", digest)
    fleet.cycle()
    assert len(store.tasks) == 1, "24 active fleet-wide leaves exactly one slot"


def test_parallel_cycle_and_restart_never_duplicate(fleet_env):
    fleet, store, rows, digest, _ = fleet_env
    rows.append(row("pc-01", "1.4.43", **csharp()))
    fleet.control("start", digest)
    restarted = FleetUpdate(store, fleet.dir, manifest=fleet.manifest_path)
    barrier = threading.Barrier(3)

    def worker(instance):
        barrier.wait()
        for _ in range(5):
            instance.cycle()

    threads = [threading.Thread(target=worker, args=(fleet,)), threading.Thread(target=worker, args=(restarted,))]
    for t in threads:
        t.start()
    barrier.wait()
    for t in threads:
        t.join()
    hosts = [t["agent_id"] for t in store.tasks.values()]
    assert hosts == ["pc-01"], f"duplicate issuance: {hosts}"


def test_pause_stops_issuance_not_delivery(fleet_env):
    fleet, store, rows, digest, document = fleet_env
    key = hashlib.sha256(b"agent-token").hexdigest()
    host_row = row("pc-01", "1.4.43", **csharp(),
                   key_hash=key)
    rows.append(host_row)
    fleet.control("start", digest)
    fleet.cycle()
    assert len(store.tasks) == 1
    task = next(iter(store.tasks.values()))
    fleet.control("pause", digest)
    assert fleet.status()["state"] == "paused"
    rows.append(row("pc-02", "1.4.43", **csharp()))
    fleet.cycle()
    assert len(store.tasks) == 1, "paused fleet must not issue"
    # delivery still revalidates and serves while paused
    host_row.update({
        "task_id": task["id"], "task_status": "delivered", "created_at": task["created_at"],
        "payload": task["payload"], "dedupe_key": task["dedupe_key"], "result": {},
        "busy": 1, "updating": 1,
    })
    info = fleet.delivery("pc-01", "agent-token")
    assert info.expected_version == TARGET_VERSION


def test_failed_latest_never_requeued(fleet_env):
    fleet, store, rows, digest, _ = fleet_env
    rows.append(row("pc-01", "1.4.43", **csharp(),
                    task={"task_id": 5, "task_status": "failed", "created_at": NOW - 500,
                          "payload": {"expected_version": "1.4.43"}, "result": {"verified": False}}))
    fleet.control("start", digest)
    for _ in range(3):
        fleet.cycle()
    assert store.tasks == {}, "failed latest self_update isolates the host"
    assert fleet.status()["counts"]["failed"] == 1


def test_two_stage_bridge_then_target_verified_only(fleet_env):
    fleet, store, rows, digest, document = fleet_env
    host_row = row("pc-01", "1.4.11")
    rows.append(host_row)
    fleet.control("start", digest)
    fleet.cycle()
    assert len(store.tasks) == 1
    first = next(iter(store.tasks.values()))
    assert first["payload"]["expected_version"] == BRIDGE_VERSION, "legacy python takes the bridge first"
    # completed but NOT yet confirmed by a fresh report: no target issuance
    host_row.update({
        "version": BRIDGE_VERSION, "inventory_version": BRIDGE_VERSION,
        "task_id": first["id"], "task_status": "completed", "created_at": first["created_at"],
        "payload": first["payload"], "dedupe_key": first["dedupe_key"],
        "result": {"verified": True, "msi_exit_code": 0, "current_version": BRIDGE_VERSION,
                   "expected_version": BRIDGE_VERSION, "msi_sha256": first["payload"]["msi_sha256"]},
        "full_at": first["created_at"] - 5,
    })
    store.tasks.clear()
    fleet.cycle()
    assert store.tasks == {}, "unverified/stale report must not advance to the target"
    # fresh report confirming the bridge: target issued (realistic past timeline:
    # seen must stay inside the 720s freshness window, so not in the future)
    host_row["created_at"] = int(time.time()) - 300
    host_row["full_at"] = int(time.time()) - 200
    host_row["seen"] = int(time.time()) - 150
    fleet.cycle()
    assert len(store.tasks) == 1
    second = next(iter(store.tasks.values()))
    assert second["payload"]["expected_version"] == TARGET_VERSION


def test_offline_host_joins_when_online(fleet_env):
    fleet, store, rows, digest, _ = fleet_env
    offline = row("pc-01", "1.4.43", **csharp(),
                  last_seen=NOW - 5000)
    rows.append(offline)
    fleet.control("start", digest)
    fleet.cycle()
    assert store.tasks == {}
    assert fleet.status()["counts"]["offline"] == 1
    offline["last_seen_at"] = NOW - 30
    fleet.cycle()
    assert len(store.tasks) == 1, "offline machine joins automatically when back"


def test_csharp_source_requires_identity(fleet_env):
    fleet, store, rows, digest, _ = fleet_env
    rows.append(row("pc-01", "1.4.43"))
    fleet.control("start", digest)
    fleet.cycle()
    assert store.tasks == {}, "C# source without inventory identity must be isolated"
    assert fleet.status()["counts"]["identity"] == 1


def test_python_migration_rejects_existing_identity(fleet_env):
    fleet, store, rows, digest, _ = fleet_env
    rows.append(row("pc-01", "1.4.26", **csharp()))  # python line must carry no identity at all
    fleet.control("start", digest)
    fleet.cycle()
    assert store.tasks == {}, "python migration with existing identity is refused"
    assert fleet.status()["counts"]["identity"] == 1


def test_health_fail_closed_and_reboot_and_disk(fleet_env):
    fleet, store, rows, digest, _ = fleet_env
    rows.append(row("pc-01", "1.4.43", **csharp(),
                    free_gb=None))
    rows.append(row("pc-02", "1.4.43", **csharp(),
                    free_gb=2.1))
    rows.append(row("pc-03", "1.4.43", **csharp(),
                    reboot=True))
    fleet.control("start", digest)
    fleet.cycle()
    assert store.tasks == {}
    assert fleet.status()["counts"]["health"] == 3


def test_busy_queues_and_pending_block(fleet_env):
    fleet, store, rows, digest, _ = fleet_env
    rows.append(row("pc-01", "1.4.43", **csharp(),
                    outbox_depth=1))
    fleet.control("start", digest)
    fleet.cycle()
    assert store.tasks == {}
    assert fleet.status()["counts"]["busy"] == 1


def _arm_delivery(fleet_env):
    fleet, store, rows, digest, _ = fleet_env
    key = hashlib.sha256(b"agent-token").hexdigest()
    host_row = row("pc-01", "1.4.43", **csharp(),
                   key_hash=key)
    rows.append(host_row)
    fleet.control("start", digest)
    fleet.cycle()
    task = next(iter(store.tasks.values()))
    host_row.update({
        "task_id": task["id"], "task_status": "delivered", "created_at": task["created_at"],
        "payload": task["payload"], "dedupe_key": task["dedupe_key"], "result": {},
        "busy": 1, "updating": 1,
    })
    return fleet, host_row, task


def test_delivery_happy_path(fleet_env):
    fleet, host_row, task = _arm_delivery(fleet_env)
    info = fleet.delivery("pc-01", "agent-token")
    assert info.expected_version == TARGET_VERSION and info.local_path is not None


@pytest.mark.parametrize("mutation,rejected", [
    ({"key_hash": "f" * 64}, 403),                     # key mismatch
    ({"version": "1.4.44", "inventory_version": "1.4.44"}, 409),  # host version changed
    ({"task_status": "completed"}, 409),               # no longer active
    ({"busy": 2}, 409),                                # not unique
    ({"uid": "changed"}, 409),                         # identity changed
])
def test_delivery_rejections(fleet_env, mutation, rejected):
    fleet, host_row, task = _arm_delivery(fleet_env)
    host_row.update(mutation)
    with pytest.raises(HTTPException) as exc:
        fleet.delivery("pc-01", "agent-token")
    assert exc.value.status_code == rejected


def test_delivery_rejects_wrong_token(fleet_env):
    fleet, host_row, task = _arm_delivery(fleet_env)
    with pytest.raises(HTTPException) as exc:
        fleet.delivery("pc-01", "other-token")
    assert exc.value.status_code == 403


def test_delivery_rejects_payload_or_dedupe_change(fleet_env):
    fleet, host_row, task = _arm_delivery(fleet_env)
    host_row["payload"] = dict(task["payload"], msi_sha256="0" * 64)
    with pytest.raises(HTTPException) as exc:
        fleet.delivery("pc-01", "agent-token")
    assert exc.value.status_code == 409
    host_row["payload"] = task["payload"]
    host_row["dedupe_key"] = "fleet-other"
    with pytest.raises(HTTPException) as exc:
        fleet.delivery("pc-01", "agent-token")
    assert exc.value.status_code == 409


def test_delivery_rejected_for_unknown_host(fleet_env):
    fleet, host_row, task = _arm_delivery(fleet_env)
    with pytest.raises(HTTPException) as exc:
        fleet.delivery("pc-99", "agent-token")
    assert exc.value.status_code == 409


def test_pilot_manifest_unavailable(tmp_path, monkeypatch):
    pilot_file = tmp_path / "HUB-IT-Agent-Pilot-1.4.37-win64.msi"
    pilot_file.write_bytes(b"pilot")
    monkeypatch.setattr(agent_package, "_read_msi_product_version", lambda path: "1.4.37")
    document = {"target": {"version": "1.4.47", "filename": pilot_file.name,
                           "sha256": hashlib.sha256(b"pilot").hexdigest(), "sources": ["1.4.26"]}}
    manifest = tmp_path / "fleet-manifest.json"
    manifest.write_text(json.dumps(document))
    fleet = FleetUpdate(FakeStore(), tmp_path / "state", manifest=str(manifest))
    assert fleet.status()["state"] == "unavailable"


def test_restricted_sha_rejected(tmp_path, monkeypatch):
    msi = tmp_path / "HUB-IT-Agent-Update-1.4.51-win64.msi"
    msi.write_bytes(b"restricted")
    monkeypatch.setattr(agent_package, "_read_msi_product_version", lambda path: "1.4.51")
    document = {"target": {"version": "1.4.51", "filename": msi.name,
                           "sha256": fleet_update.RESTRICTED_SHA256, "sources": ["1.4.47"]}}
    manifest = tmp_path / "fleet-manifest.json"
    manifest.write_text(json.dumps(document))
    fleet = FleetUpdate(FakeStore(), tmp_path / "state", manifest=str(manifest))
    assert fleet.status()["state"] == "unavailable"


def test_binding_includes_identity_and_package():
    info = type("I", (), {"msi_sha256": "s"})()
    base = {"agent_id": "h", "mac": "M", "version": "1", "key_hash": "k",
            "inventory_key_hash": "i", "uid": "u", "hardware": "hw"}
    first = binding(base, info)
    assert first.startswith("fleet-")
    for field in base:
        changed = dict(base, **{field: "x"})
        assert binding(changed, info) != first, field


# ---------- HTTP boundary ----------
@pytest.fixture()
def api(tmp_path, monkeypatch):
    store = ScanStore(db_path=tmp_path / "scan.db", archive_dir=tmp_path / "archive",
                      task_ack_timeout_sec=300, agent_online_timeout_sec=1800)
    monkeypatch.setattr(scan_app, "store", store)
    manifest, document = _make_release(tmp_path, monkeypatch)
    fleet = FleetUpdate(FakeStore(), tmp_path / "state", manifest=str(manifest))
    monkeypatch.setattr(scan_app, "fleet", fleet)
    client = TestClient(scan_app.app)
    return client, fleet, hashlib.sha256(manifest.read_bytes()).hexdigest()


def test_routes_require_auth(api):
    client, fleet, digest = api
    assert client.get("/api/v1/scan/fleet-update").status_code == 401
    assert client.post("/api/v1/scan/fleet-update/start", params={"release": digest}).status_code == 401


def test_package_rejects_ring_key_and_unknown_key(api):
    client, fleet, digest = api
    ring = scan_app.config.api_keys[0]
    response = client.get("/api/v1/scan/fleet-update/package", headers={"X-API-Key": ring})
    assert response.status_code == 403, "ring keys never download the fleet package"
    response = client.get("/api/v1/scan/fleet-update/package", headers={"X-API-Key": "bogus"})
    assert response.status_code == 401


def test_status_shape(fleet_env):
    fleet, store, rows, digest, _ = fleet_env
    summary = fleet.status()
    assert summary["state"] in ("idle", "running", "paused", "changed", "unavailable", "disabled")
    assert summary["limit"] == 25
    assert set(summary["counts"]) == {"ready", "bridge", "current", "offline", "unsupported",
                                      "identity", "busy", "health", "failed", "waiting"}
    serialized = json.dumps(summary)
    assert "key_hash" not in serialized and "inventory_key_hash" not in serialized
def test_stale_inventory_seen_is_offline(fleet_env):
    fleet, store, rows, digest, _ = fleet_env
    rows.append(row("pc-01", "1.4.43", seen=NOW - 5000, **csharp()))
    fleet.control("start", digest)
    fleet.cycle()
    assert store.tasks == {}
    assert fleet.status()["counts"]["offline"] == 1


def test_stale_inventory_full_report_waits(fleet_env):
    fleet, store, rows, digest, _ = fleet_env
    host_row = row("pc-01", "1.4.43", **csharp())
    host_row["full_at"] = 0  # no usable full snapshot at all
    rows.append(host_row)
    fleet.control("start", digest)
    fleet.cycle()
    assert store.tasks == {}
    assert fleet.status()["counts"]["waiting"] == 1


def test_host_mismatch_isolated(fleet_env):
    fleet, store, rows, digest, _ = fleet_env
    host_row = row("pc-01", "1.4.43", **csharp())
    host_row["host"] = "other-name"  # inventory/scan binding disagrees with agent_id
    rows.append(host_row)
    fleet.control("start", digest)
    fleet.cycle()
    assert store.tasks == {}
    assert fleet.status()["counts"]["identity"] == 1


def test_null_queue_counter_and_health_fail_closed(fleet_env):
    fleet, store, rows, digest, _ = fleet_env
    rows.append(row("pc-01", "1.4.43", outbox_depth=None, **csharp()))
    rows.append(row("pc-02", "1.4.43", free_gb=None, **csharp()))
    fleet.control("start", digest)
    fleet.cycle()
    assert store.tasks == {}
    counts = fleet.status()["counts"]
    assert counts["busy"] == 1 and counts["health"] == 1


def test_missing_digest_never_counts_success(fleet_env):
    fleet, store, rows, digest, _ = fleet_env
    rows.append(row("pc-01", TARGET_VERSION, task={
        "task_id": 7, "task_status": "completed", "created_at": NOW - 500,
        "payload": {"expected_version": TARGET_VERSION, "msi_sha256": "c" * 64},
        "result": {"verified": True, "msi_exit_code": 0, "current_version": TARGET_VERSION,
                   "expected_version": TARGET_VERSION},  # msi_sha256 missing
    }, **csharp()))
    fleet.control("start", digest)
    fleet.cycle()
    assert store.tasks == {}
    counts = fleet.status()["counts"]
    assert counts["failed"] == 1 and counts["current"] == 0


def test_current_version_with_active_task_waits(fleet_env):
    fleet, store, rows, digest, _ = fleet_env
    rows.append(row("pc-01", TARGET_VERSION, task={
        "task_id": 7, "task_status": "delivered", "created_at": NOW - 100,
        "payload": {}, "result": {}}, **csharp()))
    fleet.control("start", digest)
    fleet.cycle()
    counts = fleet.status()["counts"]
    assert counts["waiting"] == 1 and counts["current"] == 0


def test_delivery_bridge_stage_and_ambiguous_stage_rejected(fleet_env):
    fleet, store, rows, digest, document = fleet_env
    key = hashlib.sha256(b"agent-token").hexdigest()
    host_row = row("pc-01", "1.4.11", key_hash=key)  # python line: no identity fields
    rows.append(host_row)
    fleet.control("start", digest)
    fleet.cycle()
    task = next(iter(store.tasks.values()))
    assert task["payload"]["expected_version"] == BRIDGE_VERSION
    host_row.update({
        "task_id": task["id"], "task_status": "delivered", "created_at": task["created_at"],
        "payload": task["payload"], "dedupe_key": task["dedupe_key"], "result": {},
        "busy": 1, "updating": 1,
    })
    info = fleet.delivery("pc-01", "agent-token")
    assert info.expected_version == BRIDGE_VERSION, "bridge stage serves the bridge package"
    # same host suddenly routing to a different stage: ambiguous, refuse
    host_row["version"] = BRIDGE_VERSION
    host_row["inventory_version"] = BRIDGE_VERSION
    host_row["dedupe_key"] = task["dedupe_key"]
    with pytest.raises(HTTPException) as exc:
        fleet.delivery("pc-01", "agent-token")
    assert exc.value.status_code == 409


def test_delivery_rejects_stale_task_age(fleet_env):
    fleet, host_row, task = _arm_delivery(fleet_env)
    host_row["created_at"] = int(time.time()) - 901
    with pytest.raises(HTTPException) as exc:
        fleet.delivery("pc-01", "agent-token")
    assert exc.value.status_code == 409


def test_delivery_rejects_host_mismatch(fleet_env):
    fleet, host_row, task = _arm_delivery(fleet_env)
    host_row["host"] = "other-name"
    with pytest.raises(HTTPException) as exc:
        fleet.delivery("pc-01", "agent-token")
    assert exc.value.status_code == 409


def test_blocked_first_does_not_starve_ready_next(fleet_env):
    fleet, store, rows, digest, _ = fleet_env
    rows.append(row("pc-01", "1.4.43", total_active=24, **csharp()))
    rows.append(row("pc-02", "1.4.43", total_active=24, **csharp()))

    original = store.create_task

    def blocking(agent_id, **kwargs):
        if agent_id == "pc-01":
            return {"blocked": True, "status": "blocked"}  # lost the idle race, no id
        return original(agent_id=agent_id, **kwargs)

    store.create_task = blocking
    fleet.control("start", digest)
    fleet.cycle()
    assert [t["agent_id"] for t in store.tasks.values()] == ["pc-02"], \
        "single free slot must skip the blocked host and serve the next ready one"


def test_observe_failure_reports_unavailable_but_pausable(fleet_env, monkeypatch):
    fleet, store, rows, digest, _ = fleet_env
    fleet.control("start", digest)
    assert fleet.status()["state"] == "running"

    def broken(store_arg, host=""):
        raise RuntimeError("database gone")

    monkeypatch.setattr(fleet_update, "observe", broken)
    summary = fleet.status()
    assert summary["state"] == "unavailable"
    assert summary["active"] is None and summary["counts"] == {}
    assert summary["can_pause"] is True, "operator must still be able to pause"
    fleet.control("pause", digest)
    assert fleet.status()["can_pause"] is False


def test_http_control_positive_and_rbac_negative(api, monkeypatch):
    client, fleet, digest = api
    allowed = {"id": "op", "is_active": True, "role": "operator",
               "permissions": ["scan.tasks", "scan.read"]}
    monkeypatch.setattr(scan_app, "_fetch_web_user", lambda token, **kwargs: dict(allowed))
    response = client.post("/api/v1/scan/fleet-update/start",
                           params={"release": digest},
                           headers={"Authorization": "Bearer web-token"})
    assert response.status_code == 200, response.text
    assert response.json()["state"] in ("running", "unavailable")
    paused = client.post("/api/v1/scan/fleet-update/pause",
                         params={"release": digest},
                         headers={"Authorization": "Bearer web-token"})
    assert paused.status_code == 200
    denied = {"id": "viewer", "is_active": True, "role": "operator", "permissions": ["scan.read"]}
    monkeypatch.setattr(scan_app, "_fetch_web_user", lambda token, **kwargs: dict(denied))
    forbidden = client.post("/api/v1/scan/fleet-update/start",
                            params={"release": digest},
                            headers={"Authorization": "Bearer web-token"})
    assert forbidden.status_code == 403
    readable = client.get("/api/v1/scan/fleet-update", headers={"Authorization": "Bearer web-token"})
    assert readable.status_code == 200
# ---------- anchored dual 1.4.51 and pending_file_rename relaxation ----------
DUAL_VERSION = "1.4.51"
PARTS = ["cpu-one", "mb-two", "disk-three", "bios-four", "os-five"]
SCAN_MAC = "02AA00000001"
INV_MAC = "02BB00000001"


def _pin(host, scan_mac=SCAN_MAC, inv_mac=INV_MAC, parts=None, receipt="101"):
    parts = parts or PARTS
    digest = lambda text: hashlib.sha256(text.encode("utf-8")).hexdigest()
    return {
        "receipt": receipt,
        "scan": digest(scan_mac), "inventory": digest(inv_mac),
        "hardware": digest(json.dumps(parts)),
        "pair": digest(f"hub-it/dual/v1|{host}|{scan_mac}|{inv_mac}"),
    }


def _pins_dict():
    pins = {}
    for i in range(28):
        host = f"dual-{i:02d}"
        pins[host] = _pin(host)
    return pins


@pytest.fixture()
def dual_env(tmp_path, monkeypatch):
    target_bytes = b"target-msi-" + str(tmp_path).encode()
    bridge_bytes = b"bridge-msi-" + str(tmp_path).encode()
    dual_bytes = b"dual-msi-" + str(tmp_path).encode()
    target_file = tmp_path / "HUB-IT-Agent-Update-1.4.47-win64.msi"
    target_file.write_bytes(target_bytes)
    bridge_file = tmp_path / "HUB-IT Agent-1.4.26-win64.msi"
    bridge_file.write_bytes(bridge_bytes)
    dual_file = tmp_path / "HUB-IT-Agent-Update-1.4.51-win64.msi"
    dual_file.write_bytes(dual_bytes)
    monkeypatch.setattr(fleet_update, "STANDARD", _sha(target_bytes))
    monkeypatch.setattr(fleet_update, "PYTHON", _sha(bridge_bytes))
    monkeypatch.setattr(fleet_update, "RESTRICTED_SHA256", _sha(dual_bytes))
    pins = _pins_dict()
    pins_raw = json.dumps(pins, sort_keys=True).encode()
    (tmp_path / "dual-candidates.json").write_bytes(pins_raw)
    monkeypatch.setattr(fleet_update, "DUAL_PINS", _sha(pins_raw))
    document = {
        "target": {"version": TARGET_VERSION, "filename": target_file.name,
                   "sha256": _sha(target_bytes), "sources": ["1.4.26", "1.4.43"]},
        "bridge": {"version": BRIDGE_VERSION, "filename": bridge_file.name,
                   "sha256": _sha(bridge_bytes), "sources": ["1.4.11"]},
    }

    def fake_version(path):
        data = Path(path).read_bytes()
        if data == target_bytes:
            return TARGET_VERSION
        if data == bridge_bytes:
            return BRIDGE_VERSION
        if data == dual_bytes:
            return DUAL_VERSION
        raise AssertionError("unexpected MSI bytes")

    monkeypatch.setattr(agent_package, "_read_msi_product_version", fake_version)
    manifest = tmp_path / "fleet-manifest.json"
    manifest.write_text(json.dumps(document))
    rows = []

    def fake_observe(store, host="", **kwargs):
        if host:
            return [r for r in rows if r["agent_id"] == host]
        if rows and "dual_issued" not in rows[0]:
            rows[0]["dual_issued"] = 0
        return list(rows)

    monkeypatch.setattr(fleet_update, "observe", fake_observe)
    store = FakeStore()
    fleet = FleetUpdate(store, tmp_path / "state", manifest=str(manifest))
    digest = fleet.status()['release']
    return fleet, store, rows, digest, pins


def dual_host_row(host="dual-00", **kw):
    base = dict(mac=SCAN_MAC, inventory_mac=INV_MAC, dual_unique=True,
                hardware_parts=list(PARTS), source_ok=True, source_id="101", failed_target=False)
    base.update(kw)
    return row(host, "1.4.26", **base)


def test_dual_alternate_positive_enqueue_and_binding(dual_env):
    fleet, store, rows, digest, pins = dual_env
    rows.append(dual_host_row())
    fleet.control("start", digest)
    fleet.cycle()
    assert len(store.tasks) == 1
    task = next(iter(store.tasks.values()))
    assert task["payload"]["expected_version"] == DUAL_VERSION
    assert task["payload"]["msi_sha256"] == fleet_update.RESTRICTED_SHA256
    counts = fleet.status()["counts"]
    assert counts["ready"] == 1 and counts["bridge"] == 0, "dual is a ready route, never bridge"
    info = type("I", (), {"msi_sha256": fleet_update.RESTRICTED_SHA256})()
    host_row = rows[0]
    assert binding(host_row, info) != binding(dict(host_row, inventory_mac="02BB00000099"), info), \
        "dual binding must pin the inventory MAC"
    standard_info = type("I", (), {"msi_sha256": "x" * 64})()
    assert binding(host_row, standard_info) == binding(dict(host_row, inventory_mac="02BB00000099"), standard_info), \
        "standard binding must not include inventory_mac"


@pytest.mark.parametrize("mutation", [
    {"inventory_mac": SCAN_MAC},                 # MAC no longer alternate: no standard fallback
    {"inventory_mac": None},                     # missing alternate evidence
    {"mac": "02AA00000099"},                     # scan MAC does not match the pin
    {"inventory_mac": "02BB00000099"},           # inventory MAC does not match the pin
    {"hardware_parts": ["x"] * 5},               # disk/hardware evidence mismatch
    {"hardware_parts": ["cpu-one", "", "disk-three", "bios-four", "os-five"]},
    {"source_id": "999"},                        # wrong python receipt
    {"source_ok": False},
    {"failed_target": True},
    {"dual_unique": False},                      # duplicate adapters / no IP agreement
    {"key_hash": "not-hex"},                     # broken key binding
])
def test_dual_evidence_mutations_isolated(dual_env, mutation):
    fleet, store, rows, digest, pins = dual_env
    rows.append(dual_host_row(**mutation))
    fleet.control("start", digest)
    fleet.cycle()
    assert store.tasks == {}
    assert fleet.status()["counts"]["identity"] == 1


def test_dual_stale_full_report_isolated(dual_env):
    fleet, store, rows, digest, pins = dual_env
    host_row = dual_host_row()
    host_row["full_at"] = NOW - 4000  # anchored evidence must be fresh
    host_row["seen"] = NOW - 60
    rows.append(host_row)
    fleet.control("start", digest)
    fleet.cycle()
    assert store.tasks == {}
    assert fleet.status()["counts"]["identity"] == 1


def test_dual_host_not_in_pins_isolated(dual_env):
    fleet, store, rows, digest, pins = dual_env
    rows.append(row("rogue-01", "1.4.26", mac="02AA00000055", inventory_mac="02BB00000055",
                    dual_unique=True, hardware_parts=list(PARTS), source_ok=True, source_id="101"))
    fleet.control("start", digest)
    fleet.cycle()
    assert store.tasks == {}
    assert fleet.status()["counts"]["identity"] == 1


def test_missing_pins_file_disables_dual_only(dual_env, tmp_path):
    fleet, store, rows, digest, pins = dual_env
    (tmp_path / "dual-candidates.json").unlink()
    release = fleet._release()
    assert release.dual is None and release.pins == {}
    # losing the pinned pilot population changes the effective package set:
    # the dual-inclusive consent no longer matches and the operator reconfirms
    assert release.digest != digest
    rows.append(row("pc-01", "1.4.43", **csharp()))
    fleet.control('start', release.digest)
    fleet.cycle()
    assert len(store.tasks) == 1


def test_invalid_pins_shape_disables_dual_only(dual_env, tmp_path, monkeypatch):
    fleet, store, rows, digest, pins = dual_env
    bad = json.dumps({"only": "one"}).encode()
    (tmp_path / "dual-candidates.json").write_bytes(bad)
    monkeypatch.setattr(fleet_update, "DUAL_PINS", _sha(bad))
    release = fleet._release()
    assert release.dual is None and release.pins == {}
    assert release.digest != digest


def test_dual_cap_two_across_restart_then_promote(dual_env):
    fleet, store, rows, digest, pins = dual_env
    for i in range(3):
        rows.append(dual_host_row(host=f"dual-{i:02d}"))
    fleet.control("start", digest)
    fleet.cycle()
    assert len(store.tasks) == 2, "pilot issues at most two dual tasks before confirmation"
    # restart: observation now reports the two issued fleet-wide
    for r in rows:
        r["dual_issued"] = 2
    restarted = FleetUpdate(store, fleet.dir, manifest=fleet.manifest_path)
    store.tasks.clear()
    restarted.cycle()
    assert store.tasks == {}, "budget is fleet-wide and survives restart"
    # two verified successful 51 hosts: pilot promotes to general rollout
    for r in rows:
        r["dual_verified"] = 2
    restarted.cycle()
    assert len(store.tasks) == 3, "after dual_verified>=2 the cap is only the global slot limit"


def test_dual_failure_stops_only_dual(dual_env):
    fleet, store, rows, digest, pins = dual_env
    rows.append(dual_host_row(dual_failed=1))
    rows.append(row("pc-01", "1.4.43", dual_failed=1, **csharp()))
    fleet.control("start", digest)
    fleet.cycle()
    assert [t["agent_id"] for t in store.tasks.values()] == ["pc-01"], \
        "dual pilot failure must not stop the standard rollout"


def _dual_delivery(dual_env):
    fleet, store, rows, digest, pins = dual_env
    key = hashlib.sha256(b"agent-token").hexdigest()
    host_row = dual_host_row(key_hash=key)
    rows.append(host_row)
    fleet.control("start", digest)
    fleet.cycle()
    task = next(iter(store.tasks.values()))
    host_row.update({
        "task_id": task["id"], "task_status": "delivered", "created_at": task["created_at"],
        "payload": task["payload"], "dedupe_key": task["dedupe_key"], "result": {},
        "busy": 1, "updating": 1,
    })
    return fleet, host_row, task


def test_dual_delivery_positive(dual_env):
    fleet, host_row, task = _dual_delivery(dual_env)
    info = fleet.delivery("dual-00", "agent-token")
    assert info.expected_version == DUAL_VERSION


@pytest.mark.parametrize("mutation", [
    {"inventory_mac": "02BB00000099"},   # adapter evidence changed after issuance
    {"mac": "02AA00000099"},
    {"hardware_parts": ["x"] * 5},
    {"source_ok": False},
    {"dual_unique": False},
])
def test_dual_delivery_changed_evidence_rejected(dual_env, mutation):
    fleet, host_row, task = _dual_delivery(dual_env)
    host_row.update(mutation)
    with pytest.raises(HTTPException) as exc:
        fleet.delivery("dual-00", "agent-token")
    assert exc.value.status_code == 409


def test_dual_current_51_counts_current_when_verified(dual_env):
    fleet, store, rows, digest, pins = dual_env
    host_row = dual_host_row()
    host_row.update({
        "version": DUAL_VERSION, "inventory_version": DUAL_VERSION,
        "uid": UID, "hardware": HARDWARE, "reported_uid": UID, "reported_hardware": HARDWARE,
        "mac": INV_MAC,  # after the anchored migration scan and inventory agree on the MAC
    })
    host_row.update({
        "task_id": 42, "task_status": "completed", "created_at": NOW - 300,
        "payload": {"msi_sha256": fleet_update.RESTRICTED_SHA256, "expected_version": DUAL_VERSION},
        "result": {"verified": True, "msi_exit_code": 0, "current_version": DUAL_VERSION,
                   "expected_version": DUAL_VERSION, "msi_sha256": fleet_update.RESTRICTED_SHA256},
    })
    rows.append(host_row)
    fleet.control("start", digest)
    fleet.cycle()
    assert store.tasks == {}, "a completed 1.4.51 host is never downgraded to 1.4.47"
    assert fleet.status()["counts"]["current"] == 1
    host_row["inventory_mac"] = "02BB00000099"  # pin evidence lost
    assert fleet.status()["counts"]["identity"] == 1


def test_rename_only_positive_enqueue_and_delivery(dual_env):
    fleet, store, rows, digest, pins = dual_env
    key = hashlib.sha256(b"agent-token").hexdigest()
    host_row = row("pc-01", "1.4.26", key_hash=key, reboot=True,
                   reboot_reasons=["pending_file_rename"], source_ok=True, failed_target=False)
    rows.append(host_row)
    fleet.control("start", digest)
    fleet.cycle()
    assert len(store.tasks) == 1, "proven python migration may pass with rename-only reboot"
    task = next(iter(store.tasks.values()))
    assert task["payload"]["expected_version"] == TARGET_VERSION
    host_row.update({
        "task_id": task["id"], "task_status": "delivered", "created_at": task["created_at"],
        "payload": task["payload"], "dedupe_key": task["dedupe_key"], "result": {},
        "busy": 1, "updating": 1,
    })
    info = fleet.delivery("pc-01", "agent-token")
    assert info.expected_version == TARGET_VERSION, "delivery revalidation honors the same relaxation"


@pytest.mark.parametrize("mutation,version", [
    ({"reboot_reasons": ["cbs"]}, "1.4.26"),                              # wrong reason
    ({"reboot_reasons": ["pending_file_rename", "cbs"]}, "1.4.26"),       # additional CBS reboot
    ({"reboot_reasons": ["pending_file_rename"]}, "1.4.11"),              # bridge stage never relaxed
    ({"reboot_reasons": ["pending_file_rename"], "source_ok": False}, "1.4.26"),
    ({"reboot_reasons": ["pending_file_rename"]}, "1.4.43"),              # other MSI path
    ({}, "1.4.26"),                                                       # reboot without proven reason
])
def test_rename_relaxation_rejected(dual_env, mutation, version):
    fleet, store, rows, digest, pins = dual_env
    kwargs = dict(reboot=True, source_ok=True, failed_target=False)
    kwargs.update(mutation)
    if version == "1.4.43":
        kwargs.update(csharp())
    host_row = row("pc-01", version, **kwargs)
    rows.append(host_row)
    fleet.control("start", digest)
    fleet.cycle()
    assert store.tasks == {}
    assert fleet.status()["counts"]["health"] == 1


def test_rename_relaxation_stale_full_rejected(dual_env):
    fleet, store, rows, digest, pins = dual_env
    host_row = row("pc-01", "1.4.26", reboot=True, reboot_reasons=["pending_file_rename"],
                   source_ok=True, failed_target=False)
    host_row["full_at"] = NOW - 3700  # proof must be fresh
    host_row["seen"] = NOW - 60
    rows.append(host_row)
    fleet.control("start", digest)
    fleet.cycle()
    assert store.tasks == {}
    assert fleet.status()["counts"]["health"] == 1


def test_direct_126_failed_target_is_failed_not_retried(dual_env):
    fleet, store, rows, digest, pins = dual_env
    rows.append(row("pc-01", "1.4.26", failed_target=True, source_ok=True))
    fleet.control("start", digest)
    fleet.cycle()
    assert store.tasks == {}
    assert fleet.status()["counts"]["failed"] == 1


def test_pilot_progress_verification():
    pins = _pins_dict()
    real_sha = "f26e233377314b8c3de67aed99a7e2667b91851dd8d9eab2d661145c88001f66"
    tasks = [dict(id=i, agent_id=f"dual-{i:02d}", status="completed" if i != 4 else "failed")
             for i in range(5)]
    rows = []
    for i, task in enumerate(tasks):
        rows.append(row(
            f"dual-{i:02d}", DUAL_VERSION, inventory_version=DUAL_VERSION, mac=INV_MAC,
            unique_card=True, delivery_outcome="ack", uid=UID, hardware=HARDWARE,
            reported_uid=UID, reported_hardware=HARDWARE, seen=NOW, last_seen=NOW,
            task={
                "task_id": task["id"], "task_status": task["status"], "created_at": NOW - 100,
                "payload": {"msi_sha256": real_sha, "expected_version": DUAL_VERSION},
                "result": {"verified": True, "msi_exit_code": 0, "previous_version": "1.4.26",
                           "expected_version": DUAL_VERSION, "current_version": DUAL_VERSION,
                           "msi_sha256": real_sha},
            }))
        rows[-1]["full_at"] = NOW - 10
    rows[2]["mac"] = "02AA00000077"   # scan MAC no longer the anchored inventory MAC
    rows[3]["full_at"] = NOW - 200    # report predates the task: not fresh, neither verified nor failed
    progress = pilot_progress(rows, tasks, pins, NOW)
    assert progress["dual_verified"] == 2
    assert progress["dual_failed"] == 2
    assert progress["dual_issued"] == 5
    for changed in ({"seen": NOW - 20}, {"last_seen_at": NOW - 150},
                    {"inventory_key_hash": rows[0]["key_hash"]}, {"result": ["invalid"]},
                    {"payload": None}, {"task_status": "failed"}):
        altered = [dict(rows[0], **changed), *rows[1:]]
        assert pilot_progress(altered, tasks, pins, NOW)["dual_verified"] == 1
    assert pilot_progress([*rows, rows[0]], tasks, pins, NOW)["dual_verified"] == 1
    rows[0]['host'] = 'renamed'
    progress = pilot_progress(rows, tasks, pins, NOW)
    assert progress['dual_verified'] == 1
    assert progress['dual_failed'] == 3


@pytest.mark.parametrize('filename', ['dual-candidates.json', 'HUB-IT-Agent-Update-1.4.51-win64.msi'])
def test_late_dual_files_require_new_consent(dual_env, tmp_path, filename):
    fleet, store, rows, digest, _ = dual_env
    path = tmp_path / filename
    original = path.read_bytes()
    path.unlink()
    rows.append(dual_host_row())
    standard = fleet.status()['release']
    assert standard != digest
    fleet.control('start', standard)
    path.write_bytes(original)
    assert fleet.status()['state'] == 'changed'
    assert fleet.status()['dual_target'] == DUAL_VERSION
    fleet.cycle()
    assert not store.tasks
    with pytest.raises(HTTPException) as stale:
        fleet.control('start', standard)
    assert stale.value.status_code == 409
    fleet.control('start', digest)
    fleet.cycle()
    assert len(store.tasks) == 1


def test_concurrent_manual_and_fleet_updates_share_last_slot(tmp_path):
    def make_store():
        return ScanStore(db_path=tmp_path / 'scan.db', archive_dir=tmp_path / 'archive',
                         task_ack_timeout_sec=300, agent_online_timeout_sec=1800)

    stores = [make_store(), make_store()]
    for i in range(24):
        assert stores[0].create_task(agent_id=f'pc-{i}', command='self_update')['status'] == 'queued'
    barrier = threading.Barrier(2, timeout=10)

    def submit(index):
        barrier.wait()
        return stores[index].create_task(agent_id=f'last-{index}', command='self_update',
                                         dedupe_key='fleet-last' if index else None, require_idle=bool(index))

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(submit, [0, 1]))
    assert sorted(r['status'] for r in results) == ['blocked', 'queued']
    assert next(r for r in results if r.get('blocked'))['reason'] == 'self_update_limit'
    with stores[0]._connect() as conn:
        assert conn.execute("SELECT count(*) AS n FROM scan_tasks WHERE command='self_update'").fetchone()['n'] == 25


def test_preflight_is_bound_to_one_acknowledged_task(fleet_env, monkeypatch):
    fleet, record, task = _arm_delivery(fleet_env)
    monkeypatch.setattr(scan_app, "fleet", fleet)
    monkeypatch.setitem(scan_app.config.agent_api_keys, "pc-01", "agent-token")
    monkeypatch.setitem(scan_app.config.agent_api_keys, "other", "other-token")
    client = TestClient(scan_app.app)
    record.update(task_id="a" * 32, inventory_mac=record["mac"])
    path = "/api/v1/scan/fleet-update/preflight/"
    url = path + record["task_id"]
    headers = {"X-API-Key": "agent-token"}
    assert client.get(url, headers=headers).status_code == 409
    record["task_status"] = "acknowledged"
    assert client.get(url).status_code == 401
    assert client.get(url, headers={"X-API-Key": scan_app.config.api_keys[0]}).status_code == 403
    assert client.get(url, headers={"X-API-Key": "other-token"}).status_code in (403, 409)
    assert client.get(path + "b" * 32, headers=headers).status_code == 409
    response = client.get(url, headers=headers)
    assert response.status_code == 200
    assert "no-store" in response.headers["cache-control"]
    assert response.json() == {
        "agent_id": "pc-01", "task_id": record["task_id"], "expected_version": TARGET_VERSION,
        "msi_sha256": task["payload"]["msi_sha256"], "scan_mac": record["mac"], "inventory_mac": record["mac"],
    }
    assert len(fleet.store.tasks) == 1
    record["created_at"] = int(time.time()) - 901
    assert client.get(url, headers=headers).status_code == 409


def test_shared_channel_key_cannot_start_migration(fleet_env):
    fleet, store, rows, digest, _ = fleet_env
    rows.append(row("pc-01", "1.4.26", key_hash="a" * 64, inv_key_hash="a" * 64))
    fleet.control("start", digest)
    fleet.cycle()
    assert store.tasks == {}
    assert fleet.status()["counts"]["identity"] == 1
