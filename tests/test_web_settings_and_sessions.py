from __future__ import annotations

import importlib
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

PROJECT_ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = PROJECT_ROOT / "WEB-itinvent"

if str(WEB_ROOT) not in sys.path:
    sys.path.insert(0, str(WEB_ROOT))

from backend.api import deps
from backend.api.v1 import auth
from backend.models.auth import User
from backend.services.session_service import SessionService


def _utc_now_iso(offset: timedelta | None = None) -> str:
    return (datetime.now(timezone.utc) + (offset or timedelta())).isoformat()


def _make_user(*, permissions: list[str]) -> User:
    return User(
        id=99,
        username="operator_user",
        email=None,
        full_name="Operator User",
        role="viewer",
        is_active=True,
        permissions=permissions,
        use_custom_permissions=True,
        custom_permissions=permissions,
        auth_source="local",
        telegram_id=None,
        assigned_database=None,
        mailbox_email=None,
        mailbox_login=None,
        mail_profile_mode="manual",
        mail_signature_html=None,
        mail_is_configured=False,
    )


@pytest.fixture
def isolated_session_service(tmp_path, monkeypatch):
    from backend import config as backend_config_module
    session_service_module = importlib.import_module("backend.services.session_service")

    monkeypatch.setattr(backend_config_module.config.session, "idle_timeout_minutes", 30)
    monkeypatch.setattr(backend_config_module.config.session, "idle_timeout_trusted_days", 7)
    monkeypatch.setattr(backend_config_module.config.session, "idle_timeout_internal_days", 7)
    monkeypatch.setattr(backend_config_module.config.session, "history_retention_days", 14)
    monkeypatch.setattr(backend_config_module.config.session, "cleanup_min_interval_seconds", 0)
    monkeypatch.setattr(backend_config_module.config.jwt, "access_token_expire_minutes", 480)
    monkeypatch.setattr(session_service_module.config.session, "idle_timeout_minutes", 30)
    monkeypatch.setattr(session_service_module.config.session, "idle_timeout_trusted_days", 7)
    monkeypatch.setattr(session_service_module.config.session, "idle_timeout_internal_days", 7)
    monkeypatch.setattr(session_service_module.config.session, "history_retention_days", 14)
    monkeypatch.setattr(session_service_module.config.session, "cleanup_min_interval_seconds", 0)
    monkeypatch.setattr(session_service_module.config.jwt, "access_token_expire_minutes", 480)
    monkeypatch.setattr(session_service_module, "is_app_database_configured", lambda: False)
    return SessionService(file_path=tmp_path / "web_sessions.json")


def test_create_session_returns_active_payload_with_idle_expiry(isolated_session_service):
    created = isolated_session_service.create_session(
        session_id="session-create",
        user_id=1,
        username="admin",
        role="admin",
        ip_address="127.0.0.1",
        user_agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/142.0.0.0",
        expires_at=_utc_now_iso(timedelta(hours=8)),
    )

    assert created["status"] == "active"
    assert created["idle_expires_at"]
    assert "Chrome" in created["device_label"]
    assert "Windows" in created["device_label"]


def test_idle_expired_session_becomes_invalid_without_logout(isolated_session_service):
    isolated_session_service.create_session(
        session_id="session-idle",
        user_id=1,
        username="admin",
        role="admin",
        ip_address="127.0.0.1",
        user_agent="Mozilla/5.0",
        expires_at=_utc_now_iso(timedelta(hours=8)),
    )
    sessions = isolated_session_service._load_sessions()
    sessions[0]["last_seen_at"] = _utc_now_iso(timedelta(minutes=-31))
    isolated_session_service._save_sessions(sessions)
    isolated_session_service._cache_invalidate("session-idle")

    assert isolated_session_service.is_session_active("session-idle") is False

    session = next(item for item in isolated_session_service.list_sessions(active_only=False) if item["session_id"] == "session-idle")
    assert session["status"] == "expired_idle"
    assert session["is_active"] is False


def test_session_auth_check_does_not_trigger_global_cleanup(isolated_session_service, monkeypatch):
    """A cache miss must validate only its own session, not scan every session."""
    isolated_session_service.create_session(
        session_id="session-hot-auth",
        user_id=1,
        username="admin",
        role="admin",
        ip_address="127.0.0.1",
        user_agent="Mozilla/5.0",
        expires_at=_utc_now_iso(timedelta(hours=8)),
    )
    isolated_session_service._cache_invalidate("session-hot-auth")

    monkeypatch.setattr(
        isolated_session_service,
        "_run_maintenance",
        lambda **_kwargs: pytest.fail("hot auth path must not run global cleanup"),
    )

    assert isolated_session_service.is_session_active("session-hot-auth") is True




def test_fresh_lookup_cannot_recache_positive_after_concurrent_close(isolated_session_service, monkeypatch):
    """Race-only security invariant: close during fresh lookup must win over a pre-close read."""
    import threading
    from concurrent.futures import ThreadPoolExecutor

    isolated_session_service.create_session(
        session_id="session-close-race",
        user_id=1,
        username="admin",
        role="admin",
        ip_address="127.0.0.1",
        user_agent="Mozilla/5.0",
        expires_at=_utc_now_iso(timedelta(hours=8)),
    )
    isolated_session_service._cache_invalidate("session-close-race")
    import copy

    original_load = isolated_session_service._load_sessions
    pre_close_snapshot = copy.deepcopy(original_load())
    started = threading.Event()
    release = threading.Event()
    calls = {"count": 0}

    def controlled_load():
        calls["count"] += 1
        if calls["count"] == 1:
            started.set()
            release.wait(timeout=10)
            return copy.deepcopy(pre_close_snapshot)  # row was read before close, returned after it
        return original_load()

    monkeypatch.setattr(isolated_session_service, "_load_sessions", controlled_load)
    with ThreadPoolExecutor(max_workers=1) as pool:
        fresh = pool.submit(isolated_session_service.is_session_active, "session-close-race", use_cache=False)
        assert started.wait(timeout=5)
        isolated_session_service.close_session("session-close-race")
        release.set()
        assert fresh.result(timeout=5) is True  # the lookup truthfully read the row before close

    assert isolated_session_service.is_session_active("session-close-race") is False


def test_fresh_owner_lookup_survives_unrelated_invalidation_during_read(isolated_session_service, monkeypatch):
    """Fresh assistant-grant owner verification must not depend on a shared-cache write."""
    import copy
    import threading
    from concurrent.futures import ThreadPoolExecutor

    isolated_session_service.create_session(
        session_id="session-owner-race",
        user_id=7,
        username="owner",
        role="viewer",
        ip_address="127.0.0.1",
        user_agent="Mozilla/5.0",
        expires_at=_utc_now_iso(timedelta(hours=8)),
    )
    isolated_session_service._cache_invalidate("session-owner-race")
    original_load = isolated_session_service._load_sessions
    snapshot = copy.deepcopy(original_load())
    started = threading.Event()
    release = threading.Event()
    calls = {"count": 0}

    def controlled_load():
        calls["count"] += 1
        if calls["count"] == 1:
            started.set()
            release.wait(timeout=10)
            return copy.deepcopy(snapshot)
        return original_load()

    monkeypatch.setattr(isolated_session_service, "_load_sessions", controlled_load)
    with ThreadPoolExecutor(max_workers=1) as pool:
        fresh = pool.submit(
            isolated_session_service.is_session_active_for_user,
            "session-owner-race",
            7,
            use_cache=False,
        )
        assert started.wait(timeout=5)
        isolated_session_service._cache_invalidate("unrelated-session")
        release.set()
        assert fresh.result(timeout=5) is True


def test_touch_session_throttles_recent_last_seen_writes(isolated_session_service):
    isolated_session_service.create_session(
        session_id="session-touch-throttle",
        user_id=1,
        username="admin",
        role="admin",
        ip_address="127.0.0.1",
        user_agent="Mozilla/5.0",
        expires_at=_utc_now_iso(timedelta(hours=8)),
    )

    before = isolated_session_service._load_sessions()[0]["last_seen_at"]
    assert isolated_session_service.touch_session("session-touch-throttle") is True
    assert isolated_session_service._load_sessions()[0]["last_seen_at"] == before

    sessions = isolated_session_service._load_sessions()
    sessions[0]["last_seen_at"] = _utc_now_iso(timedelta(seconds=-90))
    isolated_session_service._save_sessions(sessions)
    isolated_session_service._cache_invalidate("session-touch-throttle")

    assert isolated_session_service.touch_session("session-touch-throttle") is True
    assert isolated_session_service._load_sessions()[0]["last_seen_at"] != sessions[0]["last_seen_at"]


def test_touch_session_nowait_does_not_hold_the_request_while_the_db_commit_stalls(isolated_session_service, monkeypatch):
    # A race/stall case no HTTP boundary test can reproduce: the DB host freezes on fsync and the touch
    # UPDATE commit blocks for 10-30 s. The request must return at once, with one write in flight per session.
    import threading
    import time

    release = threading.Event()
    started = []

    def stalled_touch(session_id):
        started.append(session_id)
        release.wait(10)
        return True

    monkeypatch.setattr(isolated_session_service, "touch_session", stalled_touch)

    begun = time.monotonic()
    isolated_session_service.touch_session_nowait("sess-stall")
    isolated_session_service.touch_session_nowait("sess-stall")
    isolated_session_service.touch_session_nowait("sess-stall")
    assert time.monotonic() - begun < 1.0

    deadline = time.monotonic() + 3
    while not started and time.monotonic() < deadline:
        time.sleep(0.01)
    assert started == ["sess-stall"]

    release.set()
    deadline = time.monotonic() + 3
    while isolated_session_service._touch_inflight and time.monotonic() < deadline:
        time.sleep(0.01)
    assert not isolated_session_service._touch_inflight


def test_absolute_expired_session_becomes_invalid_even_when_recently_active(isolated_session_service):
    isolated_session_service.create_session(
        session_id="session-absolute",
        user_id=1,
        username="admin",
        role="admin",
        ip_address="127.0.0.1",
        user_agent="Mozilla/5.0",
        expires_at=_utc_now_iso(timedelta(minutes=-5)),
    )
    isolated_session_service._cache_invalidate("session-absolute")

    assert isolated_session_service.is_session_active("session-absolute") is False

    session = next(item for item in isolated_session_service.list_sessions(active_only=False) if item["session_id"] == "session-absolute")
    assert session["status"] == "expired_absolute"
    assert session["is_active"] is False


def test_cleanup_removes_old_history_and_keeps_multiple_active_sessions(isolated_session_service):
    isolated_session_service.create_session(
        session_id="session-a",
        user_id=7,
        username="user7",
        role="viewer",
        ip_address="10.0.0.1",
        user_agent="Mozilla/5.0 Chrome/142.0.0.0",
        expires_at=_utc_now_iso(timedelta(hours=8)),
    )
    isolated_session_service.create_session(
        session_id="session-b",
        user_id=7,
        username="user7",
        role="viewer",
        ip_address="10.0.0.2",
        user_agent="Mozilla/5.0 Chrome/142.0.0.0",
        expires_at=_utc_now_iso(timedelta(hours=8)),
    )

    stale_history = {
        "session_id": "stale-history",
        "user_id": 99,
        "username": "old-user",
        "role": "viewer",
        "ip_address": "127.0.0.1",
        "user_agent": "Mozilla/5.0",
        "created_at": _utc_now_iso(timedelta(days=-20)),
        "last_seen_at": _utc_now_iso(timedelta(days=-20)),
        "expires_at": _utc_now_iso(timedelta(days=-19)),
        "is_active": False,
        "closed_at": _utc_now_iso(timedelta(days=-19)),
        "closed_reason": "terminated",
        "mailbox_email": None,
        "mailbox_login": None,
        "mailbox_password_enc": "",
        "mail_auth_source": None,
    }
    sessions = isolated_session_service._load_sessions()
    sessions.append(stale_history)
    isolated_session_service._save_sessions(sessions)

    result = isolated_session_service.cleanup_sessions(force=True)

    assert result["deleted"] == 1
    active_sessions = isolated_session_service.list_sessions(active_only=True)
    assert {item["session_id"] for item in active_sessions} == {"session-a", "session-b"}


def test_purge_inactive_sessions_removes_all_non_active_records(isolated_session_service):
    isolated_session_service.create_session(
        session_id="session-active",
        user_id=3,
        username="user3",
        role="viewer",
        ip_address="10.0.0.3",
        user_agent="Mozilla/5.0 Chrome/142.0.0.0",
        expires_at=_utc_now_iso(timedelta(hours=8)),
    )
    isolated_session_service.create_session(
        session_id="session-expired",
        user_id=4,
        username="user4",
        role="viewer",
        ip_address="10.0.0.4",
        user_agent="Mozilla/5.0 Chrome/142.0.0.0",
        expires_at=_utc_now_iso(timedelta(minutes=-5)),
    )

    result = isolated_session_service.purge_inactive_sessions()

    assert result["deleted"] == 1
    active_sessions = isolated_session_service.list_sessions(active_only=False)
    assert [item["session_id"] for item in active_sessions] == ["session-active"]


def test_non_admin_with_manage_users_permission_can_access_users_endpoint(monkeypatch):
    monkeypatch.setattr(auth.user_service, "list_users", lambda: [{
        "id": 1,
        "username": "demo",
        "email": None,
        "full_name": "Demo User",
        "is_active": True,
        "role": "viewer",
        "permissions": [],
        "use_custom_permissions": False,
        "custom_permissions": [],
        "auth_source": "local",
        "telegram_id": None,
        "assigned_database": None,
        "mailbox_email": None,
        "mailbox_login": None,
        "mail_profile_mode": "manual",
        "mail_signature_html": None,
        "mail_is_configured": False,
        "created_at": None,
        "updated_at": None,
        "mail_updated_at": None,
    }])
    app = FastAPI()
    app.include_router(auth.router, prefix="/auth")
    app.dependency_overrides[deps.get_current_active_user] = lambda: _make_user(permissions=["settings.users.manage"])

    response = TestClient(app).get("/auth/users")

    assert response.status_code == 200
    assert response.json()[0]["username"] == "demo"


def test_users_endpoint_allows_legacy_short_username(monkeypatch):
    monkeypatch.setattr(auth.user_service, "list_users", lambda: [{
        "id": 1,
        "username": "1c",
        "email": None,
        "full_name": "1C Service",
        "is_active": True,
        "role": "viewer",
        "permissions": [],
        "use_custom_permissions": False,
        "custom_permissions": [],
        "auth_source": "ldap",
        "telegram_id": None,
        "assigned_database": None,
        "mailbox_email": None,
        "mailbox_login": None,
        "mail_profile_mode": "manual",
        "mail_signature_html": None,
        "mail_is_configured": False,
        "created_at": None,
        "updated_at": None,
        "mail_updated_at": None,
    }])
    app = FastAPI()
    app.include_router(auth.router, prefix="/auth")
    app.dependency_overrides[deps.get_current_active_user] = lambda: _make_user(permissions=["settings.users.manage"])

    response = TestClient(app).get("/auth/users")

    assert response.status_code == 200
    assert response.json()[0]["username"] == "1c"


def test_users_search_endpoint_forwards_bounded_filters(monkeypatch):
    calls = []

    def _search_users(**kwargs):
        calls.append(kwargs)
        return {
            "items": [{
                "id": 1,
                "username": "ivanov",
                "email": None,
                "full_name": "Иванов Иван",
                "is_active": True,
                "role": "operator",
                "permissions": [],
                "use_custom_permissions": False,
                "custom_permissions": [],
                "auth_source": "local",
                "telegram_id": None,
                "assigned_database": None,
                "mailbox_email": None,
                "mailbox_login": None,
                "mail_signature_html": None,
                "mail_is_configured": False,
            }],
            "total": 1,
            "limit": kwargs["limit"],
            "offset": kwargs["offset"],
            "has_more": False,
        }

    monkeypatch.setattr(auth.user_service, "search_users", _search_users)
    app = FastAPI()
    app.include_router(auth.router, prefix="/auth")
    app.dependency_overrides[deps.get_current_active_user] = lambda: _make_user(permissions=["settings.users.manage"])

    response = TestClient(app).get(
        "/auth/users/search",
        params={
            "q": "иванов",
            "limit": 30,
            "offset": 0,
            "status": "active",
            "role": "operator",
            "exclude_user_id": 99,
            "ids": "1,2",
        },
    )

    assert response.status_code == 200
    assert response.json()["items"][0]["username"] == "ivanov"
    assert calls == [{
        "query": "иванов",
        "limit": 30,
        "offset": 0,
        "status": "active",
        "role": "operator",
        "exclude_user_id": 99,
        "user_ids": [1, 2],
    }]


def test_non_admin_with_manage_sessions_permission_can_access_sessions_endpoint(monkeypatch):
    monkeypatch.setattr(auth.session_service, "list_sessions", lambda active_only=True: [{
        "session_id": "active-session",
        "user_id": 10,
        "username": "demo",
        "role": "viewer",
        "ip_address": "127.0.0.1",
        "user_agent": "Mozilla/5.0",
        "created_at": _utc_now_iso(timedelta(minutes=-10)),
        "last_seen_at": _utc_now_iso(timedelta(minutes=-1)),
        "expires_at": _utc_now_iso(timedelta(hours=7)),
        "idle_expires_at": _utc_now_iso(timedelta(minutes=29)),
        "is_active": True,
        "status": "active",
        "closed_at": None,
        "closed_reason": None,
        "device_label": "Chrome on Windows",
    }])
    app = FastAPI()
    app.include_router(auth.router, prefix="/auth")
    app.dependency_overrides[deps.get_current_active_user] = lambda: _make_user(permissions=["settings.sessions.manage"])

    response = TestClient(app).get("/auth/sessions")

    assert response.status_code == 200
    assert response.json()[0]["session_id"] == "active-session"


def test_non_admin_with_manage_sessions_permission_can_purge_inactive_sessions(monkeypatch):
    monkeypatch.setattr(auth.session_service, "purge_inactive_sessions", lambda: {
        "deactivated": 1,
        "deleted": 4,
    })
    app = FastAPI()
    app.include_router(auth.router, prefix="/auth")
    app.dependency_overrides[deps.get_current_active_user] = lambda: _make_user(permissions=["settings.sessions.manage"])

    response = TestClient(app).post("/auth/sessions/purge-inactive")

    assert response.status_code == 200
    assert response.json() == {"deactivated": 1, "deleted": 4}


def test_session_limit_normalization_defaults_to_dry_run_and_applies_explicitly(monkeypatch):
    calls = []

    def normalize_active_session_limits(*, apply=False):
        calls.append(bool(apply))
        return {
            "limit": 3,
            "users_affected": 1,
            "sessions_to_close": 2,
            "sessions_closed": 2 if apply else 0,
            "_closed_session_ids": ["closed-session"] if apply else [],
        }

    monkeypatch.setattr(auth.session_service, "normalize_active_session_limits", normalize_active_session_limits)
    deleted_contexts = []
    monkeypatch.setattr(
        auth.session_auth_context_service,
        "delete_session_context",
        lambda session_id: deleted_contexts.append(session_id),
    )
    app = FastAPI()
    app.include_router(auth.router, prefix="/auth")
    app.dependency_overrides[deps.get_current_active_user] = lambda: _make_user(permissions=["settings.sessions.manage"])

    client = TestClient(app)
    preview = client.post("/auth/sessions/normalize-limit")
    applied = client.post("/auth/sessions/normalize-limit", json={"apply": True})

    assert preview.status_code == 200
    assert preview.json()["sessions_closed"] == 0
    assert applied.status_code == 200
    assert applied.json()["sessions_closed"] == 2
    assert calls == [False, True]
    assert deleted_contexts == ["closed-session"]


def test_ldap_login_requires_2fa_setup_before_final_session(monkeypatch):
    authenticated_user = {
        "id": 15,
        "username": "ivanov",
        "email": "ivanov@zsgp.ru",
        "full_name": "Ivan Ivanov",
        "is_active": True,
        "role": "viewer",
        "permissions": [],
        "use_custom_permissions": False,
        "custom_permissions": [],
        "auth_source": "ldap",
        "telegram_id": None,
        "assigned_database": None,
        "mailbox_email": "ivanov.exchange@zsgp.ru",
        "mailbox_login": None,
        "mail_signature_html": None,
        "mail_is_configured": True,
        "is_2fa_enabled": False,
        "created_at": None,
        "updated_at": None,
        "mail_updated_at": None,
    }

    monkeypatch.setattr(auth.user_service, "authenticate", lambda username, password: authenticated_user)
    monkeypatch.setattr(auth.user_service, "get_by_id", lambda user_id: dict(authenticated_user))

    app = FastAPI()
    app.include_router(auth.router, prefix="/auth")

    response = TestClient(app).post("/auth/login", json={"username": "CORP\\ivanov", "password": "secret-pass"})

    assert response.status_code == 200
    payload = response.json()
    assert payload["status"] == "2fa_setup_required"
    assert payload["user"] is None
    assert payload["login_challenge_id"]


def test_logout_deletes_session_auth_context(monkeypatch):
    deleted_session_ids: list[str] = []

    monkeypatch.setattr(auth.session_service, "close_session", lambda session_id: True)
    monkeypatch.setattr(
        auth.session_service,
        "is_session_active_for_user",
        lambda session_id, user_id: True,
    )
    monkeypatch.setattr(
        auth.session_auth_context_service,
        "delete_session_context",
        lambda session_id: deleted_session_ids.append(session_id),
    )
    monkeypatch.setattr(
        auth,
        "decode_access_token",
        lambda _token, **_kwargs: SimpleNamespace(
            session_id="logout-session", jti=None, user_id=99
        ),
    )

    app = FastAPI()
    app.include_router(auth.router, prefix="/auth")
    app.dependency_overrides[deps.get_current_user_optional] = lambda: _make_user(permissions=[])

    response = TestClient(app).post(
        "/auth/logout",
        headers={"Authorization": "Bearer fake-token"},
    )

    assert response.status_code == 200
    assert deleted_session_ids == ["logout-session"]


def test_trusted_session_idle_expires_in_seven_days(isolated_session_service, monkeypatch):
    session_service_module = importlib.import_module("backend.services.session_service")

    monkeypatch.setattr(
        session_service_module.trusted_device_service,
        "get_device",
        lambda device_id: {
            "id": device_id,
            "is_active": True,
            "is_expired": False,
        },
    )

    created = isolated_session_service.create_session(
        session_id="session-trusted",
        user_id=1,
        username="admin",
        role="admin",
        ip_address="127.0.0.1",
        user_agent="Mozilla/5.0",
        expires_at=_utc_now_iso(timedelta(days=7)),
        trusted_device_id="trusted-device-1",
    )

    idle_expires_at = datetime.fromisoformat(created["idle_expires_at"])
    expected = datetime.now(timezone.utc) + timedelta(days=7)
    assert abs((idle_expires_at - expected).total_seconds()) < 5


def test_password_session_idle_expires_in_thirty_minutes(isolated_session_service):
    created = isolated_session_service.create_session(
        session_id="session-password",
        user_id=1,
        username="admin",
        role="admin",
        ip_address="127.0.0.1",
        user_agent="Mozilla/5.0",
        expires_at=_utc_now_iso(timedelta(days=7)),
        login_network_zone="external",
    )

    idle_expires_at = datetime.fromisoformat(created["idle_expires_at"])
    expected = datetime.now(timezone.utc) + timedelta(minutes=30)
    assert abs((idle_expires_at - expected).total_seconds()) < 5
    assert created.get("login_network_zone") == "external"


def test_internal_session_idle_expires_in_seven_days(isolated_session_service):
    created = isolated_session_service.create_session(
        session_id="session-internal",
        user_id=1,
        username="admin",
        role="admin",
        ip_address="10.12.34.56",
        user_agent="Mozilla/5.0",
        expires_at=_utc_now_iso(timedelta(days=7)),
        login_network_zone="internal",
    )

    idle_expires_at = datetime.fromisoformat(created["idle_expires_at"])
    expected = datetime.now(timezone.utc) + timedelta(days=7)
    assert abs((idle_expires_at - expected).total_seconds()) < 5
    assert created.get("login_network_zone") == "internal"


def test_legacy_session_internal_ip_fallback_idle_seven_days(isolated_session_service):
    created = isolated_session_service.create_session(
        session_id="session-legacy-internal-ip",
        user_id=1,
        username="admin",
        role="admin",
        ip_address="10.1.2.3",
        user_agent="Mozilla/5.0",
        expires_at=_utc_now_iso(timedelta(days=7)),
        login_network_zone="external",
    )
    # Simulate pre-migration row: no zone stored, only office IP.
    sessions = isolated_session_service._load_sessions()
    sessions[0]["login_network_zone"] = None
    sessions[0]["idle_expires_at"] = None
    isolated_session_service._save_sessions(sessions)

    assert isolated_session_service.is_session_active("session-legacy-internal-ip") is True
    session = next(
        item
        for item in isolated_session_service.list_sessions(active_only=False)
        if item["session_id"] == "session-legacy-internal-ip"
    )
    idle_expires_at = datetime.fromisoformat(session["idle_expires_at"])
    expected = datetime.fromisoformat(session["last_seen_at"]) + timedelta(days=7)
    assert abs((idle_expires_at - expected).total_seconds()) < 5
    assert created.get("ip_address") == "10.1.2.3"


def test_revoked_trusted_device_recalculates_idle_to_thirty_minutes(isolated_session_service, monkeypatch):
    session_service_module = importlib.import_module("backend.services.session_service")
    active_device = {
        "id": "trusted-device-1",
        "is_active": True,
        "is_expired": False,
    }

    def get_device(device_id):
        if device_id != "trusted-device-1":
            return None
        return active_device

    monkeypatch.setattr(session_service_module.trusted_device_service, "get_device", get_device)

    isolated_session_service.create_session(
        session_id="session-revoked-trusted",
        user_id=1,
        username="admin",
        role="admin",
        ip_address="127.0.0.1",
        user_agent="Mozilla/5.0",
        expires_at=_utc_now_iso(timedelta(days=7)),
        trusted_device_id="trusted-device-1",
    )

    sessions = isolated_session_service._load_sessions()
    sessions[0]["last_seen_at"] = _utc_now_iso(timedelta(minutes=-45))
    isolated_session_service._save_sessions(sessions)
    # Direct JSON mutation bypasses cache writers; force re-evaluation after revoke.
    isolated_session_service._cache_invalidate("session-revoked-trusted")

    active_device["is_active"] = False
    assert isolated_session_service.is_session_active("session-revoked-trusted") is False

    session = next(
        item
        for item in isolated_session_service.list_sessions(active_only=False)
        if item["session_id"] == "session-revoked-trusted"
    )
    assert session.get("trusted_device_id") is None
    assert session["status"] == "expired_idle"


def test_mobile_biometric_session_idle_expires_in_seven_days(isolated_session_service, monkeypatch):
    session_service_module = importlib.import_module("backend.services.session_service")
    active = {"value": True}

    monkeypatch.setattr(
        session_service_module.SessionService,
        "_has_active_mobile_biometric_trust",
        lambda self, session, db_session=None: bool(active["value"]) and bool(session.get("client_device_key_hash")),
    )

    created = isolated_session_service.create_session(
        session_id="session-mobile-biometric",
        user_id=1,
        username="admin",
        role="admin",
        ip_address="203.0.113.10",
        user_agent="HUB-IT-Mobile/1.0",
        expires_at=_utc_now_iso(timedelta(days=7)),
        login_network_zone="external",
        client_device_id="mobile-test-device-1234567890",
    )

    idle_expires_at = datetime.fromisoformat(created["idle_expires_at"])
    expected = datetime.now(timezone.utc) + timedelta(days=7)
    assert abs((idle_expires_at - expected).total_seconds()) < 5
    assert created.get("client_device_key_hash")

    sessions = isolated_session_service._load_sessions()
    sessions[0]["last_seen_at"] = _utc_now_iso(timedelta(minutes=-45))
    isolated_session_service._save_sessions(sessions)
    isolated_session_service._cache_invalidate("session-mobile-biometric")

    assert isolated_session_service.is_session_active("session-mobile-biometric") is True

    active["value"] = False
    isolated_session_service._cache_invalidate("session-mobile-biometric")
    assert isolated_session_service.is_session_active("session-mobile-biometric") is False

    session = next(
        item
        for item in isolated_session_service.list_sessions(active_only=False)
        if item["session_id"] == "session-mobile-biometric"
    )
    assert session["status"] == "expired_idle"
