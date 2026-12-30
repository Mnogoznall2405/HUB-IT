from __future__ import annotations

import dataclasses
import threading
import time
from pathlib import Path
import sys

import pytest
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = ROOT / "WEB-itinvent"
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
if str(WEB_ROOT) not in sys.path:
    sys.path.insert(0, str(WEB_ROOT))

from backend import inventory_runtime
from backend.appdb.inventory_store import AppInventoryStore
from backend.appdb.models import AppInventoryHost
from backend.appdb.db import app_session
from inventory_server import app as app_module
from inventory_server.config import InventoryServerConfig
from inventory_server.database import InventoryQueueStore
from inventory_server.worker import InventoryWorker


def test_inventory_server_requires_explicit_api_key_in_production(monkeypatch):
    monkeypatch.setenv("APP_ENV", "production")
    monkeypatch.setenv("INVENTORY_SERVER_API_KEYS", "")
    monkeypatch.setenv("ITINV_AGENT_API_KEYS", "")
    monkeypatch.setenv("INVENTORY_SERVER_API_KEY", "")
    monkeypatch.setenv("ITINV_AGENT_API_KEY", "")

    with pytest.raises(RuntimeError, match="INVENTORY_SERVER_API_KEYS"):
        InventoryServerConfig.from_env()


def _sqlite_url(temp_dir: str) -> str:
    return f"sqlite:///{(Path(temp_dir) / 'inventory_app.db').as_posix()}"


def _payload(*, timestamp: int, monitor_serial: str = "MON-1") -> dict:
    return {
        "hostname": "PC-INV-01",
        "system_serial": "SYS-INV-01",
        "mac_address": "AA-BB-CC-DD-EE-10",
        "current_user": "CORP\\tester",
        "user_login": "CORP\\tester",
        "user_full_name": "Tester T.T.",
        "ip_primary": "10.10.10.10",
        "ip_list": ["10.10.10.10"],
        "cpu_model": "CPU1",
        "ram_gb": 16,
        "monitors": [{"serial_number": monitor_serial}],
        "storage": [{"serial_number": "SSD-1"}],
        "logical_disks": [{"mountpoint": "C:\\"}],
        "report_type": "full_snapshot",
        "timestamp": timestamp,
    }


def _worker_config(temp_dir: str) -> InventoryServerConfig:
    data_dir = Path(temp_dir) / "inventory_server"
    return InventoryServerConfig(
        host="127.0.0.1",
        port=8012,
        api_keys=("test-key",),
        data_dir=data_dir,
        db_path=data_dir / "queue.db",
        worker_interval_sec=1,
        batch_size=10,
        max_attempts=2,
        backoff_cap_sec=1,
    )


def test_inventory_payload_rejects_unbounded_software_items(monkeypatch):
    monkeypatch.setattr(inventory_runtime, "INVENTORY_SOFTWARE_MAX_ITEMS", 100)
    payload = _payload(timestamp=1_710_100_000)
    payload["software_inventory"] = {
        "collected_at": 1_710_100_000,
        "items": [{"display_name": f"Program {idx}"} for idx in range(101)],
    }

    with pytest.raises(inventory_runtime.InventoryPayloadError, match="software_inventory.items"):
        inventory_runtime.process_inventory_payload(payload)


def test_queue_enqueue_is_idempotent(temp_dir):
    store = InventoryQueueStore(db_path=Path(temp_dir) / "queue.db")
    payload = _payload(timestamp=1_710_100_000)
    dedupe_key = inventory_runtime.build_inventory_dedupe_key(payload)

    first = store.enqueue(payload, dedupe_key)
    second = store.enqueue(payload, dedupe_key)
    stats = store.queue_stats()

    assert first["duplicate"] is False
    assert second["duplicate"] is True
    assert stats["queue_depth"] == 1
    assert stats["dead_letter_count"] == 0


def test_worker_flushes_queue_into_app_db(temp_dir, monkeypatch):
    database_url = _sqlite_url(temp_dir)
    store = InventoryQueueStore(db_path=Path(temp_dir) / "queue.db")
    config = _worker_config(temp_dir)

    monkeypatch.setattr(inventory_runtime, "is_app_database_configured", lambda: True)
    monkeypatch.setattr(inventory_runtime, "get_app_database_url", lambda: database_url)
    monkeypatch.setattr(
        inventory_runtime,
        "get_local_store",
        lambda *args, **kwargs: (_ for _ in ()).throw(AssertionError("local_store should not be used")),
    )

    base_ts = int(time.time()) - 120
    payload_v1 = _payload(timestamp=base_ts, monitor_serial="MON-1")
    payload_v2 = _payload(timestamp=base_ts + 120, monitor_serial="MON-2")
    store.enqueue(payload_v1, inventory_runtime.build_inventory_dedupe_key(payload_v1))
    store.enqueue(payload_v2, inventory_runtime.build_inventory_dedupe_key(payload_v2))

    worker = InventoryWorker(store=store, config=config, stop_event=threading.Event())
    for item in store.claim_next_batch(limit=10):
        worker._handle_item(item)

    app_store = AppInventoryStore(database_url=database_url)
    host = app_store.get_host("AA-BB-CC-DD-EE-10")
    changes = app_store.list_change_events()

    assert host is not None
    assert host["timestamp"] == base_ts + 120
    assert host["monitors"][0]["serial_number"] == "MON-2"
    assert len(changes) == 1
    assert changes[0]["change_types"] == ["monitors"]
    assert store.queue_stats()["queue_depth"] == 0


def test_worker_ignores_old_full_snapshot_after_current_report(temp_dir, monkeypatch):
    database_url = _sqlite_url(temp_dir)
    store = InventoryQueueStore(db_path=Path(temp_dir) / "queue.db")
    config = _worker_config(temp_dir)

    monkeypatch.setattr(inventory_runtime, "is_app_database_configured", lambda: True)
    monkeypatch.setattr(inventory_runtime, "get_app_database_url", lambda: database_url)

    current = _payload(timestamp=1_710_100_200, monitor_serial="MON-CURRENT")
    old_backlog = _payload(timestamp=1_710_100_000, monitor_serial="MON-OLD")
    store.enqueue(current, inventory_runtime.build_inventory_dedupe_key(current))
    store.enqueue(old_backlog, inventory_runtime.build_inventory_dedupe_key(old_backlog))

    worker = InventoryWorker(store=store, config=config, stop_event=threading.Event())
    for item in store.claim_next_batch(limit=10):
        worker._handle_item(item)

    app_store = AppInventoryStore(database_url=database_url)
    host = app_store.get_host("AA-BB-CC-DD-EE-10")

    assert host is not None
    assert host["timestamp"] == 1_710_100_200
    assert host["last_seen_at"] == 1_710_100_200
    assert host["report_type"] == "full_snapshot"
    assert host["monitors"][0]["serial_number"] == "MON-CURRENT"
    assert app_store.list_change_events() == []
    assert store.queue_stats()["queue_depth"] == 0


def test_worker_ignores_old_heartbeat_after_current_report(temp_dir, monkeypatch):
    database_url = _sqlite_url(temp_dir)
    store = InventoryQueueStore(db_path=Path(temp_dir) / "queue.db")
    config = _worker_config(temp_dir)

    monkeypatch.setattr(inventory_runtime, "is_app_database_configured", lambda: True)
    monkeypatch.setattr(inventory_runtime, "get_app_database_url", lambda: database_url)

    current = _payload(timestamp=1_710_100_200, monitor_serial="MON-CURRENT")
    old_heartbeat = _payload(timestamp=1_710_100_000, monitor_serial="MON-OLD")
    old_heartbeat["report_type"] = "heartbeat"
    store.enqueue(current, inventory_runtime.build_inventory_dedupe_key(current))
    store.enqueue(old_heartbeat, inventory_runtime.build_inventory_dedupe_key(old_heartbeat))

    worker = InventoryWorker(store=store, config=config, stop_event=threading.Event())
    for item in store.claim_next_batch(limit=10):
        worker._handle_item(item)

    host = AppInventoryStore(database_url=database_url).get_host("AA-BB-CC-DD-EE-10")

    assert host is not None
    assert host["timestamp"] == 1_710_100_200
    assert host["last_seen_at"] == 1_710_100_200
    assert host["report_type"] == "full_snapshot"
    assert host["monitors"][0]["serial_number"] == "MON-CURRENT"
    assert store.queue_stats()["queue_depth"] == 0


def test_app_inventory_store_keeps_presence_and_snapshot_monotonic(temp_dir):
    database_url = _sqlite_url(temp_dir)
    app_store = AppInventoryStore(database_url=database_url)
    current = _payload(timestamp=1_710_100_200, monitor_serial="MON-CURRENT")
    old_backlog = _payload(timestamp=1_710_100_000, monitor_serial="MON-OLD")

    app_store.upsert_host(current)
    app_store.upsert_host(old_backlog)
    app_store.touch_host_presence(
        current["mac_address"],
        last_seen_at=1_710_100_000,
        report_type="heartbeat",
    )

    host = app_store.get_host(current["mac_address"])

    assert host is not None
    assert host["timestamp"] == 1_710_100_200
    assert host["last_seen_at"] == 1_710_100_200
    assert host["report_type"] == "full_snapshot"
    assert host["monitors"][0]["serial_number"] == "MON-CURRENT"


def test_worker_moves_repeated_failures_to_dead_letter(temp_dir, monkeypatch):
    store = InventoryQueueStore(db_path=Path(temp_dir) / "queue.db")
    config = _worker_config(temp_dir)
    payload = _payload(timestamp=1_710_100_000)
    queued = store.enqueue(payload, inventory_runtime.build_inventory_dedupe_key(payload))
    queue_id = queued["id"]

    def _boom(_: dict) -> None:
        raise RuntimeError("boom")

    monkeypatch.setattr(inventory_runtime, "process_inventory_payload", _boom)

    worker = InventoryWorker(store=store, config=config, stop_event=threading.Event())
    first_item = store.claim_next_batch(limit=1)[0]
    worker._handle_item(first_item)
    stats_after_retry = store.queue_stats()

    time.sleep(1.1)
    second_item = store.claim_next_batch(limit=1, owner_id=worker.owner_id)[0]
    assert second_item["id"] == queue_id
    assert second_item["attempt_count"] == 1
    worker._handle_item(second_item)
    stats_after_dead = store.queue_stats()

    assert stats_after_retry["queue_depth"] == 1
    assert stats_after_retry["dead_letter_count"] == 0
    assert stats_after_dead["queue_depth"] == 0
    assert stats_after_dead["dead_letter_count"] == 1


def test_report_without_mac_goes_straight_to_dead_letter(temp_dir):
    # E2E through the real worker + real process_inventory_payload: a report that can never be stored
    # must not be retried max_attempts times (it used to loop for hours with backoff).
    store = InventoryQueueStore(db_path=Path(temp_dir) / "queue.db")
    config = dataclasses.replace(_worker_config(temp_dir), max_attempts=20)
    payload = _payload(timestamp=1_710_100_000)
    payload["mac_address"] = ""
    store.enqueue(payload, "no-mac-key")

    worker = InventoryWorker(store=store, config=config, stop_event=threading.Event())
    worker._handle_item(store.claim_next_batch(limit=1)[0])

    stats = store.queue_stats()
    assert stats["queue_depth"] == 0
    assert stats["dead_letter_count"] == 1


def test_worker_survives_claim_batch_exception(temp_dir):
    class FlakyStore:
        def __init__(self) -> None:
            self.claim_calls = 0
            self.error_seen = threading.Event()

        def cleanup_retention(self, *, done_retention_days: int, dead_retention_days: int) -> dict:
            return {"done_removed": 0, "dead_removed": 0}

        def claim_next_batch(self, *, limit: int, owner_id: str = "") -> list:
            self.claim_calls += 1
            if self.claim_calls == 1:
                self.error_seen.set()
                raise RuntimeError("claim failed")
            return []

    store = FlakyStore()
    config = _worker_config(temp_dir)
    stop_event = threading.Event()
    worker = InventoryWorker(store=store, config=config, stop_event=stop_event)

    worker.start()
    assert store.error_seen.wait(timeout=2)
    assert worker.is_alive()

    stop_event.set()
    worker.join(timeout=3)
    assert not worker.is_alive()


def test_inventory_queue_cleanup_removes_old_done_and_dead_rows(temp_dir):
    store = InventoryQueueStore(db_path=Path(temp_dir) / "queue.db")
    now_ts = int(time.time())
    done_payload = _payload(timestamp=1_710_100_001)
    dead_payload = _payload(timestamp=1_710_100_002)
    fresh_payload = _payload(timestamp=1_710_100_003)
    done_id = store.enqueue(done_payload, inventory_runtime.build_inventory_dedupe_key(done_payload))["id"]
    dead_id = store.enqueue(dead_payload, inventory_runtime.build_inventory_dedupe_key(dead_payload))["id"]
    fresh_id = store.enqueue(fresh_payload, inventory_runtime.build_inventory_dedupe_key(fresh_payload))["id"]

    store.mark_done(done_id, processed_at=now_ts - 8 * 24 * 60 * 60)
    store.mark_dead(dead_id, error_text="boom", processed_at=now_ts - 31 * 24 * 60 * 60, attempt_count=2)
    store.mark_done(fresh_id, processed_at=now_ts)

    result = store.cleanup_retention(done_retention_days=7, dead_retention_days=30)

    assert result == {"done_removed": 1, "dead_removed": 1}
    with store._lock, store._connect() as conn:
        rows = conn.execute("SELECT status FROM inventory_ingest_queue").fetchall()
    assert [row["status"] for row in rows] == ["done"]


def test_inventory_worker_defers_cleanup_after_start(temp_dir):
    class CleanupStore:
        def __init__(self) -> None:
            self.cleanup_calls = 0

        def cleanup_retention(self, *, done_retention_days: int, dead_retention_days: int) -> dict:
            self.cleanup_calls += 1
            return {"done_removed": 0, "dead_removed": 0}

    store = CleanupStore()
    config = _worker_config(temp_dir)
    worker = InventoryWorker(store=store, config=config, stop_event=threading.Event())

    worker._cleanup_if_due()
    assert store.cleanup_calls == 0

    worker._last_cleanup_at = int(time.time()) - int(config.cleanup_interval_sec) - 1
    worker._cleanup_if_due()
    assert store.cleanup_calls == 1


def test_inventory_queue_vacuum_reports_size_result(temp_dir):
    store = InventoryQueueStore(db_path=Path(temp_dir) / "queue.db")
    payload = _payload(timestamp=1_710_100_004)
    queue_id = store.enqueue(payload, inventory_runtime.build_inventory_dedupe_key(payload))["id"]
    store.mark_done(queue_id, processed_at=int(time.time()) - 8 * 24 * 60 * 60)
    store.cleanup_retention(done_retention_days=7, dead_retention_days=30)

    result = store.vacuum()

    assert set(result) == {"before_bytes", "after_bytes", "saved_bytes"}
    assert result["before_bytes"] >= result["after_bytes"]


def test_user_profile_sizes_are_stored_without_hardware_change_noise(temp_dir, monkeypatch):
    database_url = _sqlite_url(temp_dir)
    monkeypatch.setattr(inventory_runtime, "is_app_database_configured", lambda: True)
    monkeypatch.setattr(inventory_runtime, "get_app_database_url", lambda: database_url)

    first = _payload(timestamp=1_710_100_010)
    first["user_profile_sizes"] = {
        "cache_version": 2,
        "collected_at": 1_710_100_010,
        "limits": {
            "profile_budget_sec": 45,
            "total_budget_sec": 180,
            "max_entries_per_profile": 500000,
            "max_profiles": 50,
        },
        "profiles": [
            {
                "user_name": "tester",
                "profile_path": r"C:\Users\tester",
                "total_size_bytes": 100,
                "top_level_folders": [
                    {
                        "name": "Documents",
                        "path": r"C:\Users\tester\Documents",
                        "size_bytes": 100,
                        "partial": True,
                        "partial_reasons": ["entry_limit"],
                    }
                ],
                "files_count": 1,
                "dirs_count": 1,
                "errors_count": 0,
                "duration_ms": 5,
                "partial": True,
                "partial_reasons": ["entry_limit"],
            }
        ],
        "partial": True,
        "partial_reasons": ["entry_limit"],
    }
    second = _payload(timestamp=1_710_100_020)
    second["user_profile_sizes"] = {
        **first["user_profile_sizes"],
        "collected_at": 1_710_100_020,
        "profiles": [{**first["user_profile_sizes"]["profiles"][0], "total_size_bytes": 200}],
    }

    inventory_runtime.process_inventory_payload(first)
    inventory_runtime.process_inventory_payload(second)

    app_store = AppInventoryStore(database_url=database_url)
    host = app_store.get_host("AA-BB-CC-DD-EE-10")
    changes = app_store.list_change_events()
    assert host["user_profile_sizes"]["total_size_bytes"] == 200
    assert host["user_profile_sizes_total_bytes"] == 200
    assert host["user_profile_sizes"]["partial_reasons"] == ["entry_limit"]
    assert host["user_profile_sizes"]["limits"]["max_entries_per_profile"] == 500000
    assert changes == []


def test_same_second_distinct_hardware_events_do_not_overwrite_each_other(temp_dir, monkeypatch):
    database_url = _sqlite_url(temp_dir)
    monkeypatch.setattr(inventory_runtime, "is_app_database_configured", lambda: True)
    monkeypatch.setattr(inventory_runtime, "get_app_database_url", lambda: database_url)
    ts = int(time.time())

    inventory_runtime.process_inventory_payload(_payload(timestamp=ts, monitor_serial="MON-A"))
    inventory_runtime.process_inventory_payload(_payload(timestamp=ts, monitor_serial="MON-B"))
    inventory_runtime.process_inventory_payload(_payload(timestamp=ts, monitor_serial="MON-B"))  # exact retry: no duplicate
    inventory_runtime.process_inventory_payload(_payload(timestamp=ts, monitor_serial="MON-C"))

    changes = AppInventoryStore(database_url=database_url).list_change_events()

    assert len(changes) == 2
    assert len({row["event_id"] for row in changes}) == 2
    assert {row["after_signature"]["monitors"][0].split("|", 1)[0] for row in changes} == {"mon-c", "mon-b"}


def test_delayed_same_second_retry_does_not_roll_back_newer_report(temp_dir, monkeypatch):
    database_url = _sqlite_url(temp_dir)
    monkeypatch.setattr(inventory_runtime, "is_app_database_configured", lambda: True)
    monkeypatch.setattr(inventory_runtime, "get_app_database_url", lambda: database_url)
    ts = int(time.time())
    report_b = _payload(timestamp=ts, monitor_serial="MON-B")

    inventory_runtime.process_inventory_payload(_payload(timestamp=ts, monitor_serial="MON-A"))
    inventory_runtime.process_inventory_payload(report_b)
    inventory_runtime.process_inventory_payload(_payload(timestamp=ts, monitor_serial="MON-C"))
    retry_result = inventory_runtime.process_inventory_payload(report_b)

    app_store = AppInventoryStore(database_url=database_url)
    host = app_store.get_host("AA-BB-CC-DD-EE-10")
    changes = app_store.list_change_events()
    assert retry_result["stale_ignored"] is True
    assert host["monitors"][0]["serial_number"] == "MON-C"
    assert len(changes) == 2


def test_retention_prune_failure_does_not_reject_accepted_inventory_write(temp_dir, monkeypatch):
    database_url = _sqlite_url(temp_dir)
    monkeypatch.setattr(inventory_runtime, "is_app_database_configured", lambda: True)
    monkeypatch.setattr(inventory_runtime, "get_app_database_url", lambda: database_url)

    def fail_prune(*args, **kwargs):
        raise RuntimeError("simulated prune lock failure")

    monkeypatch.setattr(AppInventoryStore, "prune_change_events", fail_prune)
    result = inventory_runtime.process_inventory_payload(_payload(timestamp=int(time.time()), monitor_serial="MON-A"))

    assert result["success"] is True
    assert AppInventoryStore(database_url=database_url).get_host("AA-BB-CC-DD-EE-10") is not None


def test_nullable_profile_projection_keys_do_not_break_ingest(temp_dir):
    app_store = AppInventoryStore(database_url=_sqlite_url(temp_dir))
    payload = _payload(timestamp=int(time.time()))
    payload["user_profile_sizes"] = {
        "collected_at": int(time.time()),
        "profiles": [
            {"user_name": "user-only", "total_size_bytes": 1},
            {"profile_path": "C:\\Users\\path-only", "total_size_bytes": 2},
        ],
    }

    assert app_store.upsert_host(payload) is True
    assert app_store.upsert_host(payload) is True
    assert app_store.get_host("AA-BB-CC-DD-EE-10") is not None


def test_hidden_exact_hostname_key_does_not_fallback_to_colliding_mac(temp_dir):
    app_store = AppInventoryStore(database_url=_sqlite_url(temp_dir))
    assert app_store.upsert_host({"hostname": "PC-REAL-MAC", "mac_address": "AA-BB-CC-DD-EE-FF", "timestamp": int(time.time())})
    assert app_store.upsert_host({"hostname": "aabbccddeeff", "mac_address": "", "timestamp": int(time.time())})
    with app_session(app_store._database_url) as session:
        session.get(AppInventoryHost, "aabbccddeeff").hidden_at = int(time.time())

    assert app_store.list_hosts({"aabbccddeeff"}) == []


def test_extreme_negative_timestamp_is_bounded_before_event_id_creation(temp_dir, monkeypatch):
    database_url = _sqlite_url(temp_dir)
    monkeypatch.setattr(inventory_runtime, "is_app_database_configured", lambda: True)
    monkeypatch.setattr(inventory_runtime, "get_app_database_url", lambda: database_url)

    monkeypatch.setattr(AppInventoryStore, "prune_change_events", lambda *args, **kwargs: 0)
    first = _payload(timestamp=-(10 ** 40), monitor_serial="MON-A")
    second = _payload(timestamp=-(10 ** 40), monitor_serial="MON-B")
    assert inventory_runtime.process_inventory_payload(first)["success"] is True
    assert inventory_runtime.process_inventory_payload(second)["success"] is True
    changes = AppInventoryStore(database_url=database_url).list_change_events()
    assert len(changes) == 1
    assert len(changes[0]["event_id"]) <= 160


def test_retention_prune_runs_on_accepted_write_even_without_new_change_events(temp_dir, monkeypatch):
    database_url = _sqlite_url(temp_dir)
    monkeypatch.setattr(inventory_runtime, "is_app_database_configured", lambda: True)
    monkeypatch.setattr(inventory_runtime, "get_app_database_url", lambda: database_url)
    app_store = AppInventoryStore(database_url=database_url)
    now_ts = int(time.time())
    old_ts = now_ts - (inventory_runtime.HISTORY_RETENTION_DAYS + 1) * 24 * 60 * 60
    app_store.append_change_event({
        "event_id": "mac:AABBCCDDEE10:old",
        "detected_at": old_ts,
        "mac_address": "AA-BB-CC-DD-EE-10",
        "hostname": "PC-INV-01",
        "change_types": ["monitors"],
        "diff": {},
        "before_signature": {},
        "after_signature": {},
        "report_type": "full_snapshot",
    })
    payload = _payload(timestamp=now_ts, monitor_serial="MON-STABLE")
    inventory_runtime.process_inventory_payload(payload)
    app_store.append_change_event({
        "event_id": "mac:AABBCCDDEE10:old",
        "detected_at": old_ts,
        "mac_address": "AA-BB-CC-DD-EE-10",
        "hostname": "PC-INV-01",
        "change_types": ["monitors"],
        "diff": {},
        "before_signature": {},
        "after_signature": {},
        "report_type": "full_snapshot",
    })
    assert len(app_store.list_change_events()) == 1

    # A fresh same-content snapshot is accepted but creates no hardware diff;
    # retention must still run. A byte-identical retry is intentionally idempotent.
    retry_payload = dict(payload)
    retry_payload['timestamp'] = now_ts + 1
    inventory_runtime.process_inventory_payload(retry_payload)

    assert app_store.list_change_events() == []


def test_inventory_worker_flushes_300_items_without_backlog(temp_dir, monkeypatch):
    store = InventoryQueueStore(db_path=Path(temp_dir) / "queue.db")
    config = _worker_config(temp_dir)
    handled = []

    monkeypatch.setattr(inventory_runtime, "process_inventory_payload", lambda payload: handled.append(payload))

    for idx in range(300):
        payload = _payload(timestamp=1_710_200_000 + idx)
        payload["hostname"] = f"PC-LOAD-{idx:03d}"
        payload["mac_address"] = f"AA-BB-CC-DD-EE-{idx % 100:02d}"
        store.enqueue(payload, inventory_runtime.build_inventory_dedupe_key(payload))

    worker = InventoryWorker(store=store, config=config, stop_event=threading.Event())
    while True:
        batch = store.claim_next_batch(limit=50)
        if not batch:
            break
        for item in batch:
            worker._handle_item(item)

    stats = store.queue_stats()
    assert len(handled) == 300
    assert stats["queue_depth"] == 0
    assert stats["dead_letter_count"] == 0


def test_inventory_app_enqueues_and_reports_health(temp_dir, monkeypatch):
    class FakeWorker:
        def __init__(self) -> None:
            self._alive = False
            self.last_successful_flush_at = 123

        def is_alive(self) -> bool:
            return self._alive

        def start(self) -> None:
            self._alive = True

        def join(self, timeout: float | None = None) -> None:
            self._alive = False

    fake_store = InventoryQueueStore(db_path=Path(temp_dir) / "queue.db")
    fake_worker = FakeWorker()

    monkeypatch.setattr(app_module, "store", fake_store)
    monkeypatch.setattr(app_module, "worker", fake_worker)
    monkeypatch.setattr(app_module, "stop_event", threading.Event())
    monkeypatch.setattr(app_module, "_check_agent_key", lambda _: None)

    with TestClient(app_module.app) as client:
        post_response = client.post("/api/v1/inventory", json=_payload(timestamp=1_710_100_000))
        health_response = client.get("/health")
        ready_response = client.get("/health/ready")

    assert post_response.status_code == 200
    assert post_response.json()["queued"] is True
    assert post_response.json()["duplicate"] is False
    assert health_response.status_code == 200
    assert health_response.json()["worker_alive"] is True
    assert ready_response.status_code == 200
    assert ready_response.json()["queue_depth"] == 1
    assert ready_response.json()["worker_alive"] is True


def test_inventory_post_starts_dead_worker_without_lifespan(temp_dir, monkeypatch):
    class FakeWorker:
        def __init__(self) -> None:
            self._alive = False
            self.start_count = 0
            self.last_successful_flush_at = None

        def is_alive(self) -> bool:
            return self._alive

        def start(self) -> None:
            self.start_count += 1
            self._alive = True

        def join(self, timeout: float | None = None) -> None:
            self._alive = False

    fake_store = InventoryQueueStore(db_path=Path(temp_dir) / "queue.db")
    fake_worker = FakeWorker()

    monkeypatch.setattr(app_module, "store", fake_store)
    monkeypatch.setattr(app_module, "worker", fake_worker)
    monkeypatch.setattr(app_module, "stop_event", threading.Event())
    monkeypatch.setattr(app_module, "_check_agent_key", lambda _: None)

    client = TestClient(app_module.app)
    try:
        response = client.post("/api/v1/inventory", json=_payload(timestamp=1_710_100_000))
    finally:
        client.close()

    assert response.status_code == 200
    assert response.json()["queued"] is True
    assert fake_worker.start_count == 1
    assert fake_worker.is_alive() is True


def test_opening_a_second_store_does_not_requeue_rows_a_worker_is_processing(temp_dir):
    # Cleanup/vacuum open their own store next to the live worker: a claimed row must stay claimed.
    db_path = Path(temp_dir) / "queue.db"
    worker_store = InventoryQueueStore(db_path=db_path)
    worker_store.enqueue({"host": "a"}, "dedupe-a")
    claimed = worker_store.claim_next_batch(limit=10)
    assert len(claimed) == 1

    InventoryQueueStore(db_path=db_path)  # maintenance open

    assert worker_store.claim_next_batch(limit=10) == []

    # Completion is fenced by owner: another worker/process cannot mark the row done.
    assert worker_store.mark_done(claimed[0]["id"], claim_owner="other-worker") is False
    assert worker_store.mark_dead(
        claimed[0]["id"],
        error_text="stale owner",
        processed_at=None,
        attempt_count=1,
        claim_owner="other-worker",
    ) is False
    assert worker_store.claim_next_batch(limit=10) == []

    # After a real crash the row becomes recoverable only when its lease expires.
    with worker_store._lock, worker_store._conn as conn:
        conn.execute("UPDATE inventory_ingest_queue SET claim_expires_at = 0 WHERE id = ?", (claimed[0]["id"],))
        conn.commit()
    restarted = InventoryQueueStore(db_path=db_path, recover_interrupted=True)
    assert [row["id"] for row in restarted.claim_next_batch(limit=10)] == [claimed[0]["id"]]

def test_dead_worker_owner_rows_are_recovered_for_replacement_thread(temp_dir):
    db_path = Path(temp_dir) / "queue.db"
    store = InventoryQueueStore(db_path=db_path)
    store.enqueue({"host": "a"}, "dedupe-owner-recovery")
    claimed = store.claim_next_batch(limit=1, owner_id="dead-worker")
    assert len(claimed) == 1

    assert store.recover_owner("dead-worker") == 1
    reclaimed = store.claim_next_batch(limit=1, owner_id="replacement-worker")

    assert [row["id"] for row in reclaimed] == [claimed[0]["id"]]
    assert reclaimed[0]["claim_owner"] == "replacement-worker"


def test_app_db_merge_builder_receives_persisted_state_read_under_lock(temp_dir):
    database_url = _sqlite_url(temp_dir)
    app_store = AppInventoryStore(database_url=database_url)
    first = _payload(timestamp=1_710_100_000, monitor_serial="MON-LOCKED-BEFORE")
    assert app_store.upsert_host(first) is True

    incoming = _payload(timestamp=1_710_100_100, monitor_serial="MON-LOCKED-AFTER")
    seen_previous = []

    def merge_builder(previous_record):
        seen_previous.append(dict(previous_record or {}))
        merged = dict(previous_record or {})
        merged["timestamp"] = incoming["timestamp"]
        merged["report_type"] = incoming["report_type"]
        merged["monitors"] = incoming["monitors"]
        return merged, []

    assert app_store.upsert_host_merged(incoming, merge_builder) is True
    host = app_store.get_host("AA-BB-CC-DD-EE-10")

    assert seen_previous and seen_previous[0]["monitors"][0]["serial_number"] == "MON-LOCKED-BEFORE"
    assert host is not None
    assert host["monitors"][0]["serial_number"] == "MON-LOCKED-AFTER"


def test_inventory_readiness_checks_live_binding_without_ingest(temp_dir, monkeypatch):
    db = AppInventoryStore(database_url=_sqlite_url(temp_dir))
    report = _payload(timestamp=1_710_100_100, monitor_serial="MON-READY")
    assert db.upsert_host(report)
    owner = report["hostname"].lower()
    monkeypatch.setattr(inventory_runtime, "_get_inventory_app_store", lambda: db)
    monkeypatch.setattr(app_module, "get_app_engine", lambda: None)
    bindings = {"individual": owner}
    monkeypatch.setattr(app_module.agent_api_keys, "inventory_socket_owner", lambda _, key: bindings.get(key))
    monkeypatch.setattr(app_module.worker, "is_alive", lambda: True)
    client = TestClient(app_module.app)
    path = "/api/v1/inventory"
    headers = {"X-API-Key": "individual", "X-Inventory-Host": owner,
               "X-Inventory-Mac": report["mac_address"], "X-Migration-Task": "a" * 32}
    response = client.get(path, headers=headers)
    assert response.status_code == 200
    assert response.json() == {"agent_id": owner, "inventory_mac": report["mac_address"], "task_id": "a" * 32}
    assert "no-store" in response.headers["cache-control"]
    scan_mac = report["mac_address"].replace("-", "")
    assert client.get(path, headers={**headers, "X-Inventory-Mac": scan_mac}).json() == response.json()
    for field, value in (("X-Inventory-Host", "other"), ("X-Inventory-Mac", "02-00-00-00-00-02"),
                         ("X-Inventory-Mac", "01-00-00-00-00-01"), ("X-Migration-Task", "wrong")):
        assert client.get(path, headers={**headers, field: value}).status_code == 409
    monkeypatch.setattr(app_module.worker, "is_alive", lambda: False)
    assert client.get(path, headers=headers).status_code == 503
    bindings.clear()
    assert client.get(path, headers=headers).status_code == 401
    assert client.get(path).status_code == 401
