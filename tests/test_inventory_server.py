from __future__ import annotations

import asyncio
import dataclasses
import secrets
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from pathlib import Path
import sys

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.exc import IntegrityError
from starlette.websockets import WebSocketDisconnect

ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = ROOT / "WEB-itinvent"
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
if str(WEB_ROOT) not in sys.path:
    sys.path.insert(0, str(WEB_ROOT))

from backend import inventory_runtime
from backend.appdb.inventory_control import update_control
from backend.appdb.inventory_store import AppInventoryStore
from backend.services import inventory_refresh
from backend.appdb.db import app_session
from backend.appdb.models import AppJsonDocument
from inventory_server import app as app_module
from inventory_server import refresh_socket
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

    payload_v1 = _payload(timestamp=1_710_100_000, monitor_serial="MON-1")
    payload_v2 = _payload(timestamp=1_710_100_120, monitor_serial="MON-2")
    store.enqueue(payload_v1, inventory_runtime.build_inventory_dedupe_key(payload_v1))
    store.enqueue(payload_v2, inventory_runtime.build_inventory_dedupe_key(payload_v2))

    worker = InventoryWorker(store=store, config=config, stop_event=threading.Event())
    for item in store.claim_next_batch(limit=10):
        worker._handle_item(item)

    app_store = AppInventoryStore(database_url=database_url)
    host = app_store.get_host("AA-BB-CC-DD-EE-10")
    changes = app_store.list_change_events()

    assert host is not None
    assert host["timestamp"] == 1_710_100_120
    assert host["monitors"][0]["serial_number"] == "MON-2"
    assert len(changes) == 1
    assert changes[0]["change_types"] == ["monitors"]
    assert store.queue_stats()["queue_depth"] == 0


def test_worker_profile_refresh_persists_and_reindexes_heartbeat(temp_dir, monkeypatch):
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
    worker = InventoryWorker(store=store, config=config, stop_event=threading.Event())
    app_store = AppInventoryStore(database_url=database_url)
    base = 1_710_100_000
    mac = "AA-BB-CC-DD-EE-10"
    mac_key = "AABBCCDDEE10"
    first = dict(_payload(timestamp=base), user_profile_sizes={
        "collected_at": base, "profiles": [{"user_name": "oldfixture", "total_size_bytes": 222}],
    })
    loading = dict(_payload(timestamp=base + 10), agent_runtime={
        "profile_refresh_pending": True, "agent_version": "1.4.29",
    })
    ready = dict(_payload(timestamp=base + 12), report_type="heartbeat",
                 agent_runtime={"agent_version": "1.4.29"}, user_profile_sizes={
                     "collected_at": base + 11,
                     "profiles": [{"user_name": "newfixture", "total_size_bytes": 333}],
                 })

    def process(payload):
        store.enqueue(payload, inventory_runtime.build_inventory_dedupe_key(payload))
        for item in store.claim_next_batch(limit=10):
            worker._handle_item(item)
        assert store.queue_stats()["queue_depth"] == 0

    process(first)
    process(loading)
    host = app_store.get_host(mac)
    assert host["agent_runtime"]["profile_refresh_pending"] is True
    assert host["user_profile_sizes"]["profiles"][0]["total_size_bytes"] == 222
    assert mac_key in app_store.search_host_keys("oldfixture", {"profiles"})

    stale_result = dict(ready, timestamp=base + 11, user_profile_sizes={
        "collected_at": base + 9,
        "profiles": [{"user_name": "staleprofile", "total_size_bytes": 111}],
    })
    process(stale_result)
    host = app_store.get_host(mac)
    assert host["timestamp"] == base + 10
    assert host["agent_runtime"]["profile_refresh_pending"] is True
    assert mac_key not in app_store.search_host_keys("staleprofile", {"profiles"})

    process(ready)
    host = app_store.get_host(mac)
    assert host["user_profile_sizes"]["profiles"][0]["total_size_bytes"] == 333
    assert mac_key in app_store.search_host_keys("newfixture", {"profiles"})
    assert mac_key not in app_store.search_host_keys("oldfixture", {"profiles"})
    assert host["last_full_snapshot_at"] == base + 10
    assert not host["agent_runtime"].get("profile_refresh_pending")
    assert app_store.list_change_events() == []

    ordinary = dict(_payload(timestamp=base + 13), report_type="heartbeat",
                    user_profile_sizes={"collected_at": base + 13, "profiles": [
                        {"user_name": "wrongfixture", "total_size_bytes": 444},
                    ]})
    process(ordinary)
    process(dict(_payload(timestamp=base + 9), report_type="heartbeat"))
    host = app_store.get_host(mac)
    assert host["timestamp"] == base + 12
    assert host["user_profile_sizes"]["profiles"][0]["total_size_bytes"] == 333
    assert mac_key in app_store.search_host_keys("newfixture", {"profiles"})
    assert mac_key not in app_store.search_host_keys("wrongfixture", {"profiles"})
    assert app_store.list_change_events() == []

    process(dict(loading, timestamp=base + 30))
    late_stale = dict(stale_result, timestamp=base + 700, user_profile_sizes={
        "collected_at": base + 29,
        "profiles": [{"user_name": "staleprofile", "total_size_bytes": 111}],
    })
    process(late_stale)
    host = app_store.get_host(mac)
    assert host["timestamp"] == base + 700
    assert host["last_full_snapshot_at"] == base + 30
    assert host["agent_runtime"]["profile_refresh_pending"] is True
    assert host["user_profile_sizes"]["profiles"][0]["user_name"] == "newfixture"
    assert mac_key in app_store.search_host_keys("newfixture", {"profiles"})
    assert mac_key not in app_store.search_host_keys("staleprofile", {"profiles"})

    late_ready = dict(ready, timestamp=base + 701, user_profile_sizes={
        "collected_at": base + 35,
        "profiles": [{"user_name": "lastfixture", "total_size_bytes": 555}],
    })
    process(late_ready)
    host = app_store.get_host(mac)
    assert host["timestamp"] == base + 701
    assert not host["agent_runtime"].get("profile_refresh_pending")
    assert host["user_profile_sizes"]["profiles"][0]["user_name"] == "lastfixture"
    assert mac_key in app_store.search_host_keys("lastfixture", {"profiles"})
    assert mac_key not in app_store.search_host_keys("newfixture", {"profiles"})
    assert app_store.list_change_events() == []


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

    worker._handle_item({"id": queue_id, "payload": payload, "attempt_count": 1})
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

        def claim_next_batch(self, *, limit: int) -> list:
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

    # After a real restart the owner recovers the interrupted row explicitly.
    restarted = InventoryQueueStore(db_path=db_path, recover_interrupted=True)
    assert [row["id"] for row in restarted.claim_next_batch(limit=10)] == [claimed[0]["id"]]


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
    assert retry_result["stale_ignored"] is True
    assert app_store.get_host("AA-BB-CC-DD-EE-10")["monitors"][0]["serial_number"] == "MON-C"
    assert len(app_store.list_change_events()) == 2


def test_app_db_merge_builder_receives_persisted_state_read_under_lock(temp_dir):
    app_store = AppInventoryStore(database_url=_sqlite_url(temp_dir))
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
    assert seen_previous[0]["monitors"][0]["serial_number"] == "MON-LOCKED-BEFORE"
    assert app_store.get_host("AA-BB-CC-DD-EE-10")["monitors"][0]["serial_number"] == "MON-LOCKED-AFTER"


def test_identity_reservation_rolls_back_with_failed_snapshot(temp_dir, monkeypatch):
    store = AppInventoryStore(database_url=_sqlite_url(temp_dir))
    report = {**_payload(timestamp=int(time.time())), "agent_runtime": {
        "inventory_agent_id": "0123456789ab4cde8f0123456789abcd",
    }}

    def fail_indexes(*args, **kwargs):
        raise RuntimeError("fixture index failure")

    monkeypatch.setattr(store, "_replace_search_indexes", fail_indexes)
    with pytest.raises(RuntimeError, match="fixture index failure"):
        store.upsert_host(report)
    assert store.get_host(report["mac_address"]) is None
    with app_session(store.database_url) as session:
        assert session.get(AppJsonDocument, "inventory-identity-0123456789ab4cde8f0123456789abcd.json") is None


def test_deferred_claim_checks_staleness_under_lock_before_identity(temp_dir):
    store = AppInventoryStore(database_url=_sqlite_url(temp_dir))
    ts = int(time.time())
    report = {**_payload(timestamp=ts), "agent_runtime": {
        "inventory_agent_id": "0123456789ab4cde8f0123456789abcd",
    }}
    assert store.upsert_host(report)
    stale = {**report, "timestamp": ts - 1, "report_type": "heartbeat",
             "agent_runtime": {"inventory_agent_id": "11111111111141118111111111111111"}}
    assert store.touch_host_presence(mac_address=report["mac_address"], last_seen_at=ts + 1,
                                     report_type="heartbeat", hostname=report["hostname"],
                                     identity_report=stale) is False
    assert store.get_host(report["mac_address"])["inventory_identity"]["id"] == report["agent_runtime"]["inventory_agent_id"]


def test_mixed_case_heartbeat_cannot_enroll_identity_in_store(temp_dir):
    store = AppInventoryStore(database_url=_sqlite_url(temp_dir))
    report = {**_payload(timestamp=int(time.time())), "report_type": "HeArTbEaT", "agent_runtime": {
        "inventory_agent_id": "0123456789ab4cde8f0123456789abcd",
    }}
    with pytest.raises(inventory_runtime.IdentityConflict):
        store.upsert_host(report)
    assert store.get_host(report["mac_address"]) is None


def test_claimed_card_with_missing_owner_map_cannot_recreate_it(temp_dir):
    store = AppInventoryStore(database_url=_sqlite_url(temp_dir))
    uid = "0123456789ab4cde8f0123456789abcd"
    report = {**_payload(timestamp=int(time.time())), "agent_runtime": {"inventory_agent_id": uid}}
    assert store.upsert_host(report)
    name = f"inventory-identity-{uid}.json"
    with app_session(store.database_url) as session:
        session.delete(session.get(AppJsonDocument, name))
    with pytest.raises(inventory_runtime.IdentityConflict):
        store.upsert_host({**report, "timestamp": report["timestamp"] + 1})
    with app_session(store.database_url) as session:
        assert session.get(AppJsonDocument, name) is None
    assert store.get_host(report["mac_address"])["inventory_identity"]["id"] == uid


def test_legacy_json_precheck_rejects_registered_anchor_without_live_data(monkeypatch):
    report = _payload(timestamp=int(time.time()))
    registered = {**report, "inventory_identity": {"id": "0123456789ab4cde8f0123456789abcd"}}
    monkeypatch.setattr(inventory_runtime, "_get_inventory_app_store", lambda: None)
    monkeypatch.setattr(inventory_runtime, "_load_inventory_snapshot", lambda: {"AABBCCDDEE10": registered})
    with pytest.raises(inventory_runtime.IdentityConflict):
        inventory_runtime.check_inventory_identity(report)
    assert inventory_runtime.check_inventory_identity({**report, "mac_address": "AA-BB-CC-DD-EE-11"}) is True


@pytest.mark.parametrize("value", ["invalid", "not specified", "OEM", "123456789", "0123456789", "To be filled by O.E.M."])
def test_serial_placeholders_are_not_identity_evidence(value):
    assert inventory_runtime.inventory_identity.serial(value) is None


def test_unrelated_integrity_error_is_not_a_permanent_identity_conflict(temp_dir, monkeypatch):
    store = AppInventoryStore(database_url=_sqlite_url(temp_dir))
    report = {**_payload(timestamp=int(time.time())), "agent_runtime": {
        "inventory_agent_id": "0123456789ab4cde8f0123456789abcd",
    }}
    calls = []

    def fail_indexes(*args, **kwargs):
        calls.append(1)
        raise IntegrityError("fixture constraint", {}, RuntimeError("fixture failure"))

    monkeypatch.setattr(store, "_replace_search_indexes", fail_indexes)
    with pytest.raises(IntegrityError):
        store.upsert_host(report)
    assert len(calls) == 1 and store.get_host(report["mac_address"]) is None
    with pytest.raises(IntegrityError):
        store.upsert_host_merged(report, lambda _: (report, []))
    assert len(calls) == 3 and store.get_host(report["mac_address"]) is None


def test_concurrent_distinct_identities_cannot_claim_same_new_mac(temp_dir):
    store = AppInventoryStore(database_url=_sqlite_url(temp_dir))
    barrier = threading.Barrier(2)
    ids = ["0123456789ab4cde8f0123456789abcd", "11111111111141118111111111111111"]

    def claim(uid):
        payload = {**_payload(timestamp=int(time.time())), "agent_runtime": {"inventory_agent_id": uid}}

        def build(previous):
            if previous is None:
                barrier.wait(timeout=10)
            return payload, []

        try:
            store.upsert_host_merged(payload, build)
            return "accepted"
        except inventory_runtime.IdentityConflict:
            return "conflict"

    with ThreadPoolExecutor(max_workers=2) as pool:
        outcomes = list(pool.map(claim, ids))
    assert sorted(outcomes) == ["accepted", "conflict"]
    host = store.get_host("AA-BB-CC-DD-EE-10")
    winner = host["inventory_identity"]["id"]
    with app_session(store.database_url) as session:
        assert session.get(AppJsonDocument, f"inventory-identity-{winner}.json") is not None
        assert session.get(AppJsonDocument, f"inventory-identity-{next(uid for uid in ids if uid != winner)}.json") is None

@pytest.fixture
def pilot_socket(temp_dir, monkeypatch):
    url = _sqlite_url(temp_dir)
    monkeypatch.setattr(inventory_runtime, "is_app_database_configured", lambda: True)
    monkeypatch.setattr(inventory_runtime, "get_app_database_url", lambda: url)
    uid = "0123456789ab4cde8f0123456789abcd"
    key, shared = secrets.token_hex(20), secrets.token_hex(20)
    monkeypatch.setenv("ITINV_INVENTORY_WS_PILOT_ID", uid)
    payload = _payload(timestamp=int(time.time()) - 20)
    payload["agent_runtime"] = {
        "inventory_agent_id": uid,
        "inventory_hardware_hash": "a" * 64,
        "inventory_refresh_supported": True,
    }
    assert inventory_runtime.process_inventory_payload(payload)["success"]
    store = AppInventoryStore(database_url=url)
    host = store.get_host(payload["mac_address"])
    monkeypatch.setattr(
        app_module,
        "config",
        dataclasses.replace(
            app_module.config,
            api_keys=(shared,),
            agent_api_keys={payload["hostname"]: key},
        ),
    )
    headers = {
        "X-API-Key": key,
        "X-Inventory-Id": uid,
        "X-Inventory-Hardware": "a" * 64,
        "X-Inventory-Host": payload["hostname"],
        "X-Inventory-Mac": payload["mac_address"],
    }
    ticks = threading.Event()
    timeouts = threading.Event()

    @asynccontextmanager
    async def subscribe(_):
        async def wait():
            for _ in range(500):
                if ticks.is_set():
                    ticks.clear()
                    return True
                if timeouts.is_set():
                    timeouts.clear()
                    return False
                await asyncio.sleep(0.01)
            raise TimeoutError

        yield wait

    monkeypatch.setattr(refresh_socket, "_subscribe", subscribe)
    client = TestClient(app_module.app)
    try:
        yield client, headers, shared, store, host, ticks, timeouts
    finally:
        client.close()


def test_refresh_socket_rejects_wrong_scope_and_disabled(pilot_socket, monkeypatch):
    client, headers, shared, store, host, ticks, timeouts = pilot_socket
    for change in (
        {"X-API-Key": shared},
        {"X-Inventory-Hardware": "b" * 64},
        {"X-Inventory-Id": "1" * 32},
        {"X-Inventory-Mac": "AA-BB-CC-AA-AA-AA"},
        {"X-Inventory-Host": "OTHER"},
        {"Origin": "https://example.invalid"},
    ):
        with pytest.raises(WebSocketDisconnect):
            with client.websocket_connect("/api/v1/inventory", headers={**headers, **change}):
                pytest.fail("unauthorized")
    monkeypatch.delenv("ITINV_INVENTORY_WS_PILOT_ID")
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/api/v1/inventory", headers=headers):
            pytest.fail("disabled")


def test_refresh_socket_wakes_then_rechecks_on_reconnect(pilot_socket, monkeypatch):
    client, headers, shared, store, host, ticks, timeouts = pilot_socket
    path = "/api/v1/inventory"
    with client.websocket_connect(path, headers=headers) as ws:
        timeouts.set()
        assert ws.receive_text() == "inventory.keepalive"
        request = inventory_refresh.request_refresh(store, host, 1, int(time.time()))
        ticks.set()
        assert ws.receive_text() == "inventory.refresh"
        assert inventory_refresh.pending_token(store, host) == request["id"]
        with pytest.raises(WebSocketDisconnect):
            with client.websocket_connect(path, headers=headers):
                pytest.fail("duplicate socket")
        ticks.set()
        timeouts.set()
        assert ws.receive_text() == "inventory.keepalive"

    with client.websocket_connect(path, headers=headers) as ws:
        assert ws.receive_text() == "inventory.refresh"
        ticks.set()
        timeouts.set()
        assert ws.receive_text() == "inventory.keepalive"
        monkeypatch.delenv("ITINV_INVENTORY_WS_PILOT_ID")
        ticks.set()
        message = ws.receive()
        assert message["type"] == "websocket.close"
        assert message.get("code") == 1008


def test_refresh_socket_expired_control_receives_keepalive_not_refresh(pilot_socket):
    client, headers, shared, store, host, ticks, timeouts = pilot_socket
    inventory_refresh.request_refresh(store, host, 1, int(time.time()))
    update_control(
        store.database_url,
        host["mac_address"],
        lambda state: state["refresh"].update(expires_at=1),
    )
    with client.websocket_connect("/api/v1/inventory", headers=headers) as ws:
        timeouts.set()
        assert ws.receive_text() == "inventory.keepalive"

def test_refresh_socket_slow_consumer_releases_slot(pilot_socket, monkeypatch):
    client, headers, _, store, host, _, _ = pilot_socket
    inventory_refresh.request_refresh(store, host, 1, int(time.time()))

    async def blocked(*args):
        await asyncio.sleep(60)

    with monkeypatch.context() as patch:
        patch.setattr(refresh_socket.WebSocket, "send_text", blocked)
        with client.websocket_connect("/api/v1/inventory", headers=headers) as ws:
            assert ws.receive()["code"] == 1011
    with client.websocket_connect("/api/v1/inventory", headers=headers) as ws:
        assert ws.receive_text() == "inventory.refresh"

