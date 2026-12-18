from __future__ import annotations

import importlib
import os
import re
import sys
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest


PROJECT_ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = PROJECT_ROOT / "WEB-itinvent"
if str(WEB_ROOT) not in sys.path:
    sys.path.insert(0, str(WEB_ROOT))

from backend.services.session_service import SessionService


session_service_module = importlib.import_module("backend.services.session_service")


def _utc_iso(offset: timedelta = timedelta()) -> str:
    return (datetime.now(timezone.utc) + offset).isoformat()


def _new_service(tmp_path, monkeypatch) -> SessionService:
    monkeypatch.setattr(session_service_module, "is_app_database_configured", lambda: False)
    monkeypatch.setattr(session_service_module.config.session, "max_active_per_user", 3, raising=False)
    monkeypatch.setattr(session_service_module.config.session, "cleanup_min_interval_seconds", 0)
    return SessionService(file_path=tmp_path / "web_sessions.json")


def _new_app_db_service(tmp_path, monkeypatch) -> SessionService:
    monkeypatch.setattr(session_service_module, "is_app_database_configured", lambda: False)
    monkeypatch.setattr(session_service_module.config.session, "max_active_per_user", 3, raising=False)
    monkeypatch.setattr(session_service_module.config.session, "cleanup_min_interval_seconds", 0)
    database_url = f"sqlite:///{(tmp_path / 'sessions.db').as_posix()}"
    return SessionService(
        file_path=tmp_path / "web_sessions.json",
        database_url=database_url,
    )


def _create(service: SessionService, *, session_id: str, device_id: str | None, ip: str) -> dict:
    return service.create_session(
        session_id=session_id,
        user_id=7,
        username="user7",
        role="viewer",
        ip_address=ip,
        user_agent="Mozilla/5.0 Chrome/142.0.0.0",
        expires_at=_utc_iso(timedelta(days=1)),
        client_device_id=device_id,
    )


def test_same_client_device_reuses_session_when_ip_changes(tmp_path, monkeypatch):
    service = _new_service(tmp_path, monkeypatch)

    first = _create(service, session_id="session-first", device_id="browser-a-000000000000", ip="10.0.0.1")
    second = _create(service, session_id="session-second", device_id="browser-a-000000000000", ip="10.0.0.2")

    assert first["_session_reused"] is False
    assert second["_session_reused"] is True
    assert second["session_id"] == first["session_id"]
    active = service.list_sessions(active_only=True)
    assert len(active) == 1
    assert active[0]["ip_address"] == "10.0.0.2"


def test_different_devices_are_limited_per_user(tmp_path, monkeypatch):
    service = _new_service(tmp_path, monkeypatch)

    for index in range(4):
        _create(service, session_id=f"session-{index}", device_id=f"browser-{index}-000000000000", ip=f"10.0.0.{index + 1}")

    active = service.list_sessions(active_only=True)
    assert len(active) == 3
    assert {item["session_id"] for item in active} == {"session-1", "session-2", "session-3"}


def test_legacy_sessions_without_device_id_count_toward_limit(tmp_path, monkeypatch):
    service = _new_service(tmp_path, monkeypatch)

    for index in range(3):
        _create(service, session_id=f"legacy-{index}", device_id=None, ip=f"10.0.0.{index + 1}")
    _create(service, session_id="new-device", device_id="browser-new-000000000000", ip="10.0.0.10")

    active = service.list_sessions(active_only=True)
    assert len(active) == 3
    assert "legacy-0" not in {item["session_id"] for item in active}


def test_normalize_limit_supports_dry_run_and_apply(tmp_path, monkeypatch):
    service = _new_service(tmp_path, monkeypatch)
    sessions = []
    for index in range(5):
        sessions.append(
            {
                "session_id": f"session-{index}",
                "user_id": 7,
                "username": "user7",
                "role": "viewer",
                "ip_address": "10.0.0.1",
                "user_agent": "Mozilla/5.0",
                "created_at": _utc_iso(timedelta(minutes=-index - 1)),
                "last_seen_at": _utc_iso(timedelta(minutes=-index - 1)),
                "expires_at": _utc_iso(timedelta(days=1)),
                "idle_expires_at": None,
                "is_active": True,
                "status": "active",
                "closed_at": None,
                "closed_reason": None,
                "trusted_device_id": None,
                "login_network_zone": "internal",
                "device_label": "Chrome on Windows",
                "client_device_key_hash": None,
            }
        )
    service._save_sessions(sessions)

    preview = service.normalize_active_session_limits(apply=False)
    assert preview["sessions_to_close"] == 2
    assert len(service.list_sessions(active_only=True)) == 5

    applied = service.normalize_active_session_limits(apply=True)
    assert applied["sessions_closed"] == 2
    assert len(service.list_sessions(active_only=True)) == 3


def test_app_database_reuses_device_and_enforces_limit(tmp_path, monkeypatch):
    service = _new_app_db_service(tmp_path, monkeypatch)

    first = _create(service, session_id="app-first", device_id="browser-a-000000000000", ip="10.0.0.1")
    reused = _create(service, session_id="app-reused", device_id="browser-a-000000000000", ip="10.0.0.2")
    assert first["_session_reused"] is False
    assert reused["_session_reused"] is True
    assert reused["session_id"] == first["session_id"]

    for index in range(3):
        _create(
            service,
            session_id=f"app-device-{index}",
            device_id=f"browser-{index}-000000000000",
            ip=f"10.0.0.{index + 3}",
        )

    active = service.list_sessions(active_only=True)
    assert len(active) == 3
    assert {item["session_id"] for item in active} == {"app-device-0", "app-device-1", "app-device-2"}


@pytest.mark.parametrize("factory", [_new_service, _new_app_db_service])
def test_session_owner_binding(tmp_path, monkeypatch, factory):
    """is_session_active_for_user is true only for the session's real owner."""
    service = factory(tmp_path, monkeypatch)
    _create(service, session_id="owned-s7", device_id="browser-owned-000000000000", ip="10.0.0.1")

    assert service.is_session_active_for_user("owned-s7", 7) is True
    # Warm the active cache, then a wrong owner must still fail closed.
    assert service.is_session_active("owned-s7") is True
    assert service.is_session_active_for_user("owned-s7", 8) is False
    assert service.is_session_active_for_user("owned-s7", 0) is False
    assert service.is_session_active_for_user("owned-s7", -1) is False
    assert service.is_session_active_for_user("owned-s7", None) is False
    assert service.is_session_active_for_user("owned-s7", "not-an-int") is False
    assert service.is_session_active_for_user("missing-sid", 7) is False
    assert service.is_session_active_for_user("", 7) is False
    assert service.is_session_active_for_user(None, 7) is False

    # A live entry cached without owner falls back to the store instead of
    # failing closed — a touch can populate it before the first owner lookup.
    service._cache_invalidate("owned-s7")
    service._cache_put_active("owned-s7", is_active=True)
    assert service.is_session_active_for_user("owned-s7", 7) is True
    assert service.is_session_active_for_user("owned-s7", 8) is False

    service.close_session("owned-s7")
    assert service.is_session_active_for_user("owned-s7", 7) is False


@pytest.mark.parametrize("action", ["presence", "logout", "repeated_eviction"])
def test_owner_lookup_during_concurrent_cache_invalidation(tmp_path, monkeypatch, action):
    service = _new_app_db_service(tmp_path, monkeypatch)
    sid = "test-presence-refresh"
    _create(service, session_id=sid, device_id=None, ip="192.0.2.5")
    service._cache_invalidate(sid)
    lookup_done = threading.Event()
    resume = threading.Event()
    lookups = 0
    original = service._is_session_active_uncached

    def lookup(key):
        nonlocal lookups
        lookups += 1
        active = original(key)
        if lookups == 1:
            lookup_done.set()
            assert resume.wait(10)
        elif action == "repeated_eviction":
            service._cache_invalidate(key)
        return active

    monkeypatch.setattr(service, "_is_session_active_uncached", lookup)
    with ThreadPoolExecutor(max_workers=1) as pool:
        result = pool.submit(service.is_session_active_for_user, sid, 7)
        try:
            assert lookup_done.wait(10)
            if action == "logout":
                service.close_session(sid)
            else:
                # The presence reader runs maintenance, including device-label normalization.
                with session_service_module.app_session(service._database_url) as db:
                    db.get(session_service_module.AppSessionRecord, sid).device_label = "old label"
                service.list_sessions_by_user_ids([7])
            assert service._cache_get_active_owner(sid) is None
        finally:
            resume.set()
        assert result.result(timeout=10) is (action == "presence")
    assert lookups <= 2
    assert not service.is_session_active_for_user(sid, 8)


def test_postgres_concurrent_logins_do_not_exceed_limit(monkeypatch):
    raw_database_url = str(os.getenv("TEST_DATABASE_URL") or "").strip()
    if not raw_database_url:
        pytest.skip("TEST_DATABASE_URL is not configured")

    from sqlalchemy import delete
    from sqlalchemy.engine import make_url

    from backend.appdb.db import app_session
    from backend.appdb.models import AppSessionRecord, AppUser

    parsed_url = make_url(raw_database_url)
    database_name = str(parsed_url.database or "").strip().lower()
    if parsed_url.get_backend_name() != "postgresql":
        pytest.skip("PostgreSQL TEST_DATABASE_URL is required")
    if not re.search(r"(?:^|[_-])test(?:[_-]|$)", database_name):
        pytest.fail(f"REFUSED non-test database: {database_name!r}")

    user_id = 1_000_000_000 + uuid.uuid4().int % 1_000_000_000
    username = f"session_limit_test_{uuid.uuid4().hex[:12]}"
    service = SessionService(database_url=raw_database_url)
    monkeypatch.setattr(session_service_module.config.session, "max_active_per_user", 3, raising=False)
    monkeypatch.setattr(session_service_module.config.session, "cleanup_min_interval_seconds", 0)

    with app_session(raw_database_url) as session:
        session.add(AppUser(id=user_id, username=username, role="viewer"))

    worker_count = 8
    barrier = threading.Barrier(worker_count)

    def _login(index: int) -> dict:
        barrier.wait(timeout=10)
        return service.create_session(
            session_id=f"pg-session-{uuid.uuid4().hex}",
            user_id=user_id,
            username=username,
            role="viewer",
            ip_address=f"10.20.30.{index + 1}",
            user_agent="pytest-postgres-concurrency",
            expires_at=_utc_iso(timedelta(days=1)),
            client_device_id=f"pg-device-{index:02d}-000000000000",
        )

    try:
        with ThreadPoolExecutor(max_workers=worker_count) as executor:
            results = list(executor.map(_login, range(worker_count)))

        assert len(results) == worker_count
        active = [
            item
            for item in service.list_sessions(active_only=True)
            if int(item.get("user_id", 0) or 0) == user_id
        ]
        assert len(active) == 3
    finally:
        with app_session(raw_database_url) as session:
            session.execute(delete(AppSessionRecord).where(AppSessionRecord.user_id == user_id))
            session.execute(delete(AppUser).where(AppUser.id == user_id))


def test_touch_never_resurrects_closed_session_and_close_user_skips_closed(tmp_path, monkeypatch):
    """A logout that commits between touch's read and write must stay terminated."""
    service = _new_app_db_service(tmp_path, monkeypatch)

    def _make(session_id: str, device_id: str) -> None:
        _create(service, session_id=session_id, device_id=device_id, ip="10.0.0.1")
        # Make last_seen old enough to bypass the touch write throttle.
        sessions = service._load_sessions()
        for item in sessions:
            if item["session_id"] == session_id:
                item["last_seen_at"] = _utc_iso(timedelta(minutes=-10))
        service._save_sessions(sessions)
        service._cache_invalidate(session_id)

    def _state(session_id: str) -> dict:
        return next(item for item in service._load_sessions() if item["session_id"] == session_id)

    # Normal touch still extends activity.
    _make("session-live", "browser-live-000000000000")
    before = _state("session-live")["last_seen_at"]
    assert service.touch_session("session-live") is True
    assert _state("session-live")["last_seen_at"] > before
    assert _state("session-live")["status"] == "active"

    # Logout commits in the window between touch's read and its write.
    _make("session-race", "browser-race-000000000000")
    original_should_write = service._should_write_touch

    def _should_write_after_parallel_logout(*args, **kwargs):
        # Called by touch_session after it read the row as active.
        service.close_session("session-race")
        return original_should_write(*args, **kwargs)

    monkeypatch.setattr(service, "_should_write_touch", _should_write_after_parallel_logout)
    assert service.touch_session("session-race") is False
    monkeypatch.setattr(service, "_should_write_touch", original_should_write)

    state = _state("session-race")
    assert state["status"] == "terminated"
    assert state["is_active"] is False
    assert state["closed_reason"] == "terminated"
    assert service._cache_get_active("session-race") is not True
    assert service.is_session_active("session-race") is False

    # close_user_sessions neither rewrites nor counts already-closed sessions.
    closed_at_before = _state("session-race")["closed_at"]
    expired = _state("session-live")
    expired_sessions = service._load_sessions()
    for item in expired_sessions:
        if item["session_id"] == "session-live":
            item.update({"is_active": False, "status": "expired_idle", "closed_reason": "expired_idle"})
    service._save_sessions(expired_sessions)
    service._cache_invalidate()
    assert expired["user_id"] == 7

    assert service.close_user_sessions(7) == 0
    assert _state("session-race")["closed_at"] == closed_at_before
    assert _state("session-live")["status"] == "expired_idle"
    assert _state("session-live")["closed_reason"] == "expired_idle"

    _make("session-open", "browser-open-000000000000")
    assert service.close_user_sessions(7) == 1
    assert _state("session-open")["status"] == "terminated"
    assert _state("session-live")["closed_reason"] == "expired_idle"
