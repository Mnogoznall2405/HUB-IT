from __future__ import annotations

import sys
import importlib
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

PROJECT_ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = PROJECT_ROOT / "WEB-itinvent"

if str(WEB_ROOT) not in sys.path:
    sys.path.insert(0, str(WEB_ROOT))

runtime_module = importlib.import_module("backend.services.auth_runtime_store_service")
from backend.services.auth_runtime_store_service import AuthRuntimeStoreService


def _sqlite_url(temp_dir: str, name: str = "auth_runtime.db") -> str:
    return f"sqlite:///{Path(temp_dir) / name}"


def test_db_runtime_store_expires_ttl_items(temp_dir, monkeypatch):
    now = datetime(2026, 4, 24, 10, 0, tzinfo=timezone.utc)
    monkeypatch.setattr(runtime_module, "_utc_now", lambda: now)
    service = AuthRuntimeStoreService(database_url=_sqlite_url(temp_dir))

    service.set_text("ttl", "key", "value", ttl_seconds=30)
    assert service.get_text("ttl", "key") == "value"

    monkeypatch.setattr(runtime_module, "_utc_now", lambda: now + timedelta(seconds=31))

    assert service.get_text("ttl", "key") is None


@pytest.mark.parametrize("memory", [False, True])
def test_get_many_text_returns_only_present_unexpired_keys(temp_dir, monkeypatch, memory):
    now = datetime(2026, 4, 24, 10, 0, tzinfo=timezone.utc)
    monkeypatch.setattr(runtime_module, "_utc_now", lambda: now)
    monkeypatch.setattr(runtime_module, "_utc_ts", lambda: now.timestamp())
    service = AuthRuntimeStoreService(database_url=_sqlite_url(temp_dir))
    if memory:
        monkeypatch.setattr(service, "_use_database_backend", lambda: False)

    service.set_text("batch", "active", "1", ttl_seconds=120)
    service.set_text("batch", "expired", "1", ttl_seconds=10)
    service.set_text("other", "active", "1", ttl_seconds=120)
    later = now + timedelta(seconds=30)
    monkeypatch.setattr(runtime_module, "_utc_now", lambda: later)
    monkeypatch.setattr(runtime_module, "_utc_ts", lambda: later.timestamp())

    assert service.get_many_text("batch", ["active", "expired", "missing", "active"]) == {"active"}


def test_db_runtime_store_consumes_once(temp_dir):
    service = AuthRuntimeStoreService(database_url=_sqlite_url(temp_dir))

    service.set_json("challenge", "abc", {"user_id": 7}, ttl_seconds=300)

    assert service.pop_json("challenge", "abc") == {"user_id": 7}
    assert service.pop_json("challenge", "abc") is None


def test_db_runtime_store_refresh_rotation_is_one_time(temp_dir):
    service = AuthRuntimeStoreService(database_url=_sqlite_url(temp_dir))

    service.save_refresh_token("refresh-jti", {"session_id": "s1", "user_id": 7}, ttl_seconds=300)

    assert service.consume_refresh_token("refresh-jti") == {"session_id": "s1", "user_id": 7}
    assert service.consume_refresh_token("refresh-jti") is None


def test_db_runtime_store_increments_rate_counter_atomically(temp_dir, monkeypatch):
    now = datetime(2026, 4, 24, 10, 0, tzinfo=timezone.utc)
    monkeypatch.setattr(runtime_module, "_utc_now", lambda: now)
    service = AuthRuntimeStoreService(database_url=_sqlite_url(temp_dir))

    first = service.increment_counter("rate", "ip:user", window_seconds=60)
    second = service.increment_counter("rate", "ip:user", window_seconds=60)

    assert first["count"] == 1
    assert second["count"] == 2

    monkeypatch.setattr(runtime_module, "_utc_now", lambda: now + timedelta(seconds=61))
    reset = service.increment_counter("rate", "ip:user", window_seconds=60)

    assert reset["count"] == 1


def test_expired_lease_reads_do_not_delete_rows_before_conditional_cleanup(temp_dir, monkeypatch):
    now = datetime(2026, 4, 24, 10, 0, tzinfo=timezone.utc)
    monkeypatch.setattr(runtime_module, "_utc_now", lambda: now)
    service = AuthRuntimeStoreService(database_url=_sqlite_url(temp_dir))
    service.set_text("lease", "renewable", "owner", ttl_seconds=10)

    monkeypatch.setattr(runtime_module, "_utc_now", lambda: now + timedelta(seconds=11))
    assert service.get_text("lease", "renewable") is None
    assert service.get_many_text("lease", ["renewable"]) == set()

    from backend.appdb.models import AppAuthRuntimeItem

    with runtime_module.app_session(service._database_url) as session:
        row = session.get(AppAuthRuntimeItem, {"namespace": "lease", "item_key": "renewable"})
        assert row is not None

    assert service.cleanup_expired() == 1
    with runtime_module.app_session(service._database_url) as session:
        row = session.get(AppAuthRuntimeItem, {"namespace": "lease", "item_key": "renewable"})
        assert row is None


def test_db_runtime_store_cleanup_expired_rows(temp_dir, monkeypatch):
    now = datetime(2026, 4, 24, 10, 0, tzinfo=timezone.utc)
    monkeypatch.setattr(runtime_module, "_utc_now", lambda: now)
    service = AuthRuntimeStoreService(database_url=_sqlite_url(temp_dir))

    service.set_text("cleanup", "expired", "1", ttl_seconds=10)
    service.set_text("cleanup", "active", "1", ttl_seconds=120)
    monkeypatch.setattr(runtime_module, "_utc_now", lambda: now + timedelta(seconds=30))

    assert service.cleanup_expired() == 1
    assert service.get_text("cleanup", "expired") is None
    assert service.get_text("cleanup", "active") == "1"


def _replacement(jti="new-jti"):
    return {
        "access_token": "synthetic-access", "refresh_token": "synthetic-refresh",
        "access_ttl_seconds": 900, "refresh_ttl_seconds": 600,
        "user": {"id": 7}, "session_id": "s1", "_refresh_jti": jti,
        "_refresh_state": {"user_id": 7, "session_id": "s1", "device_id": "d1"},
    }


@pytest.mark.parametrize("memory", [False, True])
def test_complete_rotation_has_one_winner_and_bounded_replay(temp_dir, monkeypatch, memory):
    service = AuthRuntimeStoreService(database_url=_sqlite_url(temp_dir))
    if memory:
        monkeypatch.setattr(service, "_use_database_backend", lambda: False)
    old_state = {"session_id": "s1", "user_id": 7, "device_id": "d1"}
    service.save_refresh_token("old-jti", old_state, ttl_seconds=600)
    first = service.complete_refresh_rotation("old-jti", _replacement(), grace_ttl_seconds=15, revoke_ttl_seconds=600)
    second = service.complete_refresh_rotation("old-jti", _replacement("loser-jti"), grace_ttl_seconds=15, revoke_ttl_seconds=600)
    assert second == first
    assert service.get_json("refresh", "old-jti") is None
    assert service.get_json("refresh", "new-jti") == old_state
    assert service.get_json("refresh", "loser-jti") is None
    assert service.is_jti_revoked("old-jti")
    service.delete("refresh_grace", "old-jti")
    assert service.complete_refresh_rotation("old-jti", _replacement("replay-jti"), grace_ttl_seconds=15, revoke_ttl_seconds=600) is None
    assert service.get_json("refresh", "replay-jti") is None


def test_rotation_database_rollback_keeps_old_token(temp_dir, monkeypatch):
    service = AuthRuntimeStoreService(database_url=_sqlite_url(temp_dir))
    old_state = {"session_id": "s1", "user_id": 7}
    service.save_refresh_token("old-jti", old_state, ttl_seconds=600)
    original_session = runtime_module.app_session

    @contextmanager
    def failing_commit(database_url=None):
        with original_session(database_url) as session:
            yield session
            session.flush()
            raise RuntimeError("simulated commit failure after all rotation writes")

    with monkeypatch.context() as patch:
        patch.setattr(runtime_module, "app_session", failing_commit)
        with pytest.raises(RuntimeError, match="simulated commit failure"):
            service.complete_refresh_rotation("old-jti", _replacement(), grace_ttl_seconds=15, revoke_ttl_seconds=600)
    assert service.get_json("refresh", "old-jti") == old_state
    assert service.get_json("refresh", "new-jti") is None
    assert service.get_refresh_rotation_grace("old-jti") is None
    assert not service.is_jti_revoked("old-jti")


@pytest.mark.parametrize("memory", [False, True])
def test_atomic_lease_primitives_enforce_single_owner_and_fencing(temp_dir, monkeypatch, memory):
    service = AuthRuntimeStoreService(database_url=_sqlite_url(temp_dir))
    if memory:
        monkeypatch.setattr(service, "_use_database_backend", lambda: False)

    assert service.acquire_text_if_vacant("lease", "slot", "owner-1", ttl_seconds=60)
    assert not service.acquire_text_if_vacant("lease", "slot", "owner-2", ttl_seconds=60)
    assert not service.compare_and_update_text("lease", "slot", "owner-2", "stolen", ttl_seconds=60)
    assert service.get_text("lease", "slot") == "owner-1"

    assert service.compare_and_update_text("lease", "slot", "owner-1", "owner-1-renewed", ttl_seconds=60)
    assert service.get_text("lease", "slot") == "owner-1-renewed"
    assert not service.compare_and_delete_text("lease", "slot", "owner-1")
    assert service.get_text("lease", "slot") == "owner-1-renewed"
    assert service.compare_and_delete_text("lease", "slot", "owner-1-renewed")
    assert service.get_text("lease", "slot") is None
    assert service.acquire_text_if_vacant("lease", "slot", "owner-2", ttl_seconds=60)


@pytest.mark.parametrize("memory", [False, True])
def test_atomic_lease_can_be_reclaimed_only_after_expiry(temp_dir, monkeypatch, memory):
    now = datetime(2026, 4, 24, 10, 0, tzinfo=timezone.utc)
    monkeypatch.setattr(runtime_module, "_utc_now", lambda: now)
    monkeypatch.setattr(runtime_module, "_utc_ts", lambda: now.timestamp())
    service = AuthRuntimeStoreService(database_url=_sqlite_url(temp_dir))
    if memory:
        monkeypatch.setattr(service, "_use_database_backend", lambda: False)

    assert service.acquire_text_if_vacant("lease", "crash-slot", "crashed-owner", ttl_seconds=30)
    assert not service.acquire_text_if_vacant("lease", "crash-slot", "next-owner", ttl_seconds=30)

    now = now + timedelta(seconds=31)
    assert service.acquire_text_if_vacant("lease", "crash-slot", "next-owner", ttl_seconds=30)
    assert service.get_text("lease", "crash-slot") == "next-owner"
    # The crashed owner's fencing token must not delete or refresh the reclaimed lease.
    assert not service.compare_and_delete_text("lease", "crash-slot", "crashed-owner")
    assert not service.compare_and_update_text("lease", "crash-slot", "crashed-owner", "zombie", ttl_seconds=30)
    assert service.get_text("lease", "crash-slot") == "next-owner"


def test_atomic_lease_refresh_fails_after_expiry(temp_dir, monkeypatch):
    now = datetime(2026, 4, 24, 10, 0, tzinfo=timezone.utc)
    monkeypatch.setattr(runtime_module, "_utc_now", lambda: now)
    service = AuthRuntimeStoreService(database_url=_sqlite_url(temp_dir))
    assert service.acquire_text_if_vacant("lease", "refresh-slot", "owner", ttl_seconds=10)

    now = now + timedelta(seconds=11)
    assert not service.compare_and_update_text("lease", "refresh-slot", "owner", "owner-renewed", ttl_seconds=10)

def test_db_runtime_store_cleanup_expired_honors_batch_size(temp_dir, monkeypatch):
    database_url = f"sqlite:///{(Path(temp_dir) / 'runtime-cleanup-batch.db').as_posix()}"
    monkeypatch.setenv("APP_DATABASE_URL", database_url)
    service = AuthRuntimeStoreService(database_url=database_url)
    for index in range(4):
        service.set_text("cleanup", f"expired-{index}", "1", ttl_seconds=10)
    service.set_text("cleanup", "active", "1", ttl_seconds=120)
    # DB rows are aged directly because the service deliberately does not expose
    # a test-only clock hook.
    from backend.appdb.db import app_session
    from backend.appdb.models import AppAuthRuntimeItem
    from datetime import timedelta

    with app_session(database_url) as session:
        rows = session.query(AppAuthRuntimeItem).filter(AppAuthRuntimeItem.namespace == "cleanup").all()
        for row in rows:
            if row.item_key.startswith("expired-"):
                row.expires_at = row.expires_at - timedelta(seconds=60)

    assert service.cleanup_expired(batch_size=2) == 2
    assert service.cleanup_expired(batch_size=2) == 2
    assert service.cleanup_expired(batch_size=2) == 0
    assert service.get_text("cleanup", "active") == "1"
