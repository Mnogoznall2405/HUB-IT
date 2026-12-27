from __future__ import annotations

import asyncio
import importlib
import sys
import threading
import time
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient


PROJECT_ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = PROJECT_ROOT / "WEB-itinvent"

if str(WEB_ROOT) not in sys.path:
    sys.path.insert(0, str(WEB_ROOT))

mail_api_module = importlib.import_module("backend.api.v1.mail")
auth_models_module = importlib.import_module("backend.models.auth")


def _build_mail_user():
    return auth_models_module.User(
        id=100,
        username="mail-user",
        email="mail-user@example.com",
        full_name="Mail User",
        role="viewer",
        is_active=True,
        permissions=[],
        use_custom_permissions=False,
        custom_permissions=[],
        auth_source="local",
        telegram_id=None,
        assigned_database=None,
        mailbox_email="mail-user@example.com",
        mailbox_login=None,
        mail_signature_html=None,
        mail_is_configured=True,
    )


def _build_client():
    current_user = _build_mail_user()
    app = FastAPI()
    app.include_router(mail_api_module.router, prefix="/mail")
    app.dependency_overrides[mail_api_module.get_current_mail_user] = lambda: current_user
    return TestClient(app)


def _mock_current_bootstrap_mailbox(monkeypatch, **overrides):
    mailbox = {"id": "mbox-1", "is_active": True, "mail_is_configured": True, **overrides}
    monkeypatch.setattr(
        mail_api_module.mail_service, "reconcile_bootstrap_mailboxes",
        lambda **kw: (mailbox, [mailbox]),
    )


@pytest.mark.parametrize("multipart", [False, True])
def test_it_request_retry_does_not_send_twice(monkeypatch, tmp_path, multipart):
    from conftest import copy_app_schema_for_url
    from backend.services import mail_service as service_module

    service = mail_api_module.mail_service
    database_url = f"sqlite+pysqlite:///{(tmp_path / 'it-request.sqlite').as_posix()}"
    copy_app_schema_for_url(database_url)
    monkeypatch.setattr(service, "_database_url", database_url)
    monkeypatch.setenv("MAIL_SEND_IDEMPOTENCY", "0")
    monkeypatch.setattr(service_module.user_service, "get_by_id", lambda _id: {"username": "fixture"})
    monkeypatch.setattr(service, "get_template", lambda *args, **kwargs: {
        "fields": [], "subject_template": "Synthetic", "body_template_md": "Synthetic",
    })
    sends = []

    def send(**kwargs):
        claim = service._claim_send_idempotency(
            **kwargs, mailbox_id="fixture", cc=[], bcc=[], reply_to_message_id="", forward_message_id="",
            draft_id="", retain_existing_attachments=None, forward_attachment_refs=None,
        )
        replay = service._apply_send_idempotency_claim(claim)
        if replay is not None:
            return replay
        sends.append(kwargs["subject"])
        result = {"ok": True, "message_id": f"sent-{len(sends)}"}
        service._complete_send_idempotency(claim, status="sent", result=result)
        return result

    monkeypatch.setattr(service, "send_message", send)
    client = _build_client()
    headers = {"Idempotency-Key": "fixture-it-send-key"}
    suffix = "-multipart" if multipart else ""
    request = {"files": {"template_id": (None, "fixture")}} if multipart else {"json": {"template_id": "fixture"}}
    first = client.post(f"/mail/messages/send-it-request{suffix}", headers=headers, **request)
    retry = client.post(f"/mail/messages/send-it-request{suffix}", headers=headers, **request)

    assert first.status_code == retry.status_code == 200
    assert retry.json() == first.json() == {"ok": True, "message_id": "sent-1"}
    assert sends == ["Synthetic"]


def test_soft_delete_in_trash_requires_explicit_permanent_action(monkeypatch):
    service = mail_api_module.mail_service
    message_id = service._encode_message_id("trash", "test-trash-id", mailbox_id="mbox")

    def unexpected_exchange_access(**kwargs):
        raise AssertionError("The request must be rejected before it can delete anything")

    monkeypatch.setattr(service, "_resolve_mail_profile", unexpected_exchange_access)
    response = _build_client().post(f"/mail/messages/{message_id}/delete", json={"permanent": False})

    assert response.status_code == 400
    assert "безвозврат" in response.json()["detail"]


def test_bootstrap_route_offloads_mail_call_and_logs_metrics(monkeypatch):
    client = _build_client()
    direct_call = {}
    helper_calls = []
    timing_calls = []

    def _direct(*args, **kwargs):
        direct_call["called"] = True
        raise AssertionError("bootstrap should not be called directly")

    async def _fake_run_mail_call_with_metrics(func, /, *args, **kwargs):
        helper_calls.append({"func": func, "args": args, "kwargs": kwargs})
        return {"mailboxes": [], "messages": []}, {"cache_hit": True, "account_reused": False}

    def _fake_log_request_timing(route_name, request_id, started_at, **context):
        timing_calls.append({"route_name": route_name, "request_id": request_id, "context": context})

    monkeypatch.setattr(mail_api_module.mail_service, "get_bootstrap", _direct)
    monkeypatch.setattr(mail_api_module, "_run_mail_call_with_metrics", _fake_run_mail_call_with_metrics)
    monkeypatch.setattr(mail_api_module, "_log_request_timing", _fake_log_request_timing)

    response = client.get("/mail/bootstrap", params={"limit": 25, "mailbox_id": "mbox-1", "refresh": "live"})

    assert response.status_code == 200
    assert response.json() == {
        "mailboxes": [],
        "messages": [],
        "state": "ok",
        "source": "exchange",
        "as_of": None,
        "last_error": "",
    }
    assert direct_call == {}
    assert len(helper_calls) == 1
    assert helper_calls[0]["func"] is _direct
    assert helper_calls[0]["kwargs"]["user_id"] == 100
    assert helper_calls[0]["kwargs"]["mailbox_id"] == "mbox-1"
    assert helper_calls[0]["kwargs"]["limit"] == 25
    assert timing_calls[0]["route_name"] == "bootstrap"
    assert timing_calls[0]["context"]["cache_hit"] is True
    assert timing_calls[0]["context"]["account_reused"] is False


def test_bootstrap_auto_uses_only_fresh_shared_snapshot(monkeypatch):
    client = _build_client()
    monkeypatch.setenv("MAIL_SHARED_SNAPSHOT_READ_ENABLED", "1")
    _mock_current_bootstrap_mailbox(monkeypatch)
    monkeypatch.setattr(
        mail_api_module.mail_runtime_snapshot_service,
        "read",
        lambda **kwargs: {
            "state": "ok",
            "source": "app_snapshot",
            "payload": {"selected_mailbox": {"id": "mbox-1"}, "messages": {"items": [{"id": "snapshot-msg"}]}},
            "as_of": "2026-07-14T16:00:00+00:00",
            "last_error": "",
        },
    )
    monkeypatch.setattr(
        mail_api_module.mail_service,
        "get_bootstrap",
        lambda **kwargs: (_ for _ in ()).throw(AssertionError("Exchange must not be called for a fresh snapshot")),
    )

    response = client.get("/mail/bootstrap", params={"limit": 20, "mailbox_id": "mbox-1"})

    assert response.status_code == 200
    assert response.json()["state"] == "ok"
    assert response.json()["source"] == "app_snapshot"
    assert response.json()["messages"]["items"] == [{"id": "snapshot-msg"}]


def test_bootstrap_serves_stale_shared_snapshot_immediately(monkeypatch):
    """Current runtime (Variant B-like): return snapshot now, refresh in background.

    MAIL-AUDIT-029 D1 is still required: do not treat this as the chosen product contract.
    Variant A would wait for live Exchange before responding.
    """
    client = _build_client()
    monkeypatch.setenv("MAIL_SHARED_SNAPSHOT_READ_ENABLED", "1")
    _mock_current_bootstrap_mailbox(monkeypatch)
    monkeypatch.setattr(
        mail_api_module.mail_runtime_snapshot_service,
        "read",
        lambda **kwargs: {
            "state": "stale",
            "source": "app_snapshot",
            "payload": {"selected_mailbox": {"id": "mbox-1"}, "messages": {"items": [{"id": "old-msg"}]}},
            "as_of": "2026-07-14T08:00:00+00:00",
            "last_error": "",
        },
    )

    monkeypatch.setattr(mail_api_module, "_schedule_mail_bootstrap_refresh", lambda **kw: None)

    async def _fake_run_mail_call_with_metrics(func, /, *args, **kwargs):
        return {
            "mailboxes": [],
            "messages": {"items": [{"id": "fresh-msg"}]},
        }, {"cache_hit": False}

    monkeypatch.setattr(mail_api_module, "_run_mail_call_with_metrics", _fake_run_mail_call_with_metrics)

    response = client.get("/mail/bootstrap", params={"limit": 20, "mailbox_id": "mbox-1"})

    assert response.status_code == 200
    payload = response.json()
    assert payload["state"] == "ok"
    assert payload["source"] == "app_snapshot"
    assert payload["messages"]["items"] == [{"id": "old-msg"}]


@pytest.mark.parametrize("overrides", [
    {"mail_requires_relogin": True},
    {"is_active": False},
    {"id": "different"},
])
def test_bootstrap_does_not_return_cached_messages_without_matching_current_access(monkeypatch, overrides):
    client = _build_client()
    monkeypatch.setenv("MAIL_SHARED_SNAPSHOT_READ_ENABLED", "1")
    _mock_current_bootstrap_mailbox(monkeypatch, **overrides)
    monkeypatch.setattr(
        mail_api_module.mail_runtime_snapshot_service,
        "read",
        lambda **kw: {
            "state": "ok",
            "source": "app_snapshot",
            "payload": {"selected_mailbox": {"id": "mbox-1"}, "messages": {"items": [{"id": "old-msg"}]}},
        },
    )

    async def live_bootstrap(*args, **kw):
        return {"messages": {"items": []}}, {}

    monkeypatch.setattr(mail_api_module, "_run_mail_call_with_metrics", live_bootstrap)
    response = client.get("/mail/bootstrap", params={"mailbox_id": "mbox-1"})
    assert response.status_code == 200
    assert response.json()["messages"]["items"] == []


@pytest.mark.skip(reason="MAIL-AUDIT-029 D1 Variant A: wait for live Exchange before responding")
def test_bootstrap_variant_a_waits_for_live_exchange_before_responding(monkeypatch):
    client = _build_client()
    helper_calls = []
    snapshot_writes = []
    monkeypatch.setenv("MAIL_SHARED_SNAPSHOT_READ_ENABLED", "1")
    monkeypatch.setattr(
        mail_api_module.mail_runtime_snapshot_service,
        "read",
        lambda **kwargs: {
            "state": "stale",
            "source": "app_snapshot",
            "payload": {"mailboxes": [], "messages": {"items": [{"id": "old-msg"}]}},
            "as_of": "2026-07-14T08:00:00+00:00",
            "last_error": "",
        },
    )

    async def _fake_run_mail_call_with_metrics(func, /, *args, **kwargs):
        helper_calls.append({"func": func, "kwargs": kwargs})
        return {
            "mailboxes": [],
            "messages": {"items": [{"id": "fresh-msg"}]},
        }, {"cache_hit": False}

    monkeypatch.setattr(mail_api_module, "_run_mail_call_with_metrics", _fake_run_mail_call_with_metrics)
    monkeypatch.setattr(
        mail_api_module.mail_runtime_snapshot_service,
        "write_success",
        lambda **kwargs: snapshot_writes.append(kwargs),
    )

    response = client.get("/mail/bootstrap", params={"limit": 20, "mailbox_id": "mbox-1"})

    assert response.status_code == 200
    assert response.json()["state"] == "ok"
    assert response.json()["source"] == "exchange"
    assert response.json()["messages"]["items"] == [{"id": "fresh-msg"}]
    assert len(helper_calls) == 1
    assert len(snapshot_writes) == 1
    assert snapshot_writes[0]["payload"]["messages"]["items"] == [{"id": "fresh-msg"}]


def test_get_message_route_offloads_mail_call_and_preserves_metrics(monkeypatch):
    client = _build_client()
    direct_call = {}
    helper_calls = []
    timing_calls = []

    def _direct(*args, **kwargs):
        direct_call["called"] = True
        raise AssertionError("get_message should not be called directly")

    async def _fake_run_mail_call_with_metrics(func, /, *args, **kwargs):
        helper_calls.append({"func": func, "args": args, "kwargs": kwargs})
        return {"id": "msg-1", "subject": "Test"}, {"cache_hit": False, "account_reused": True}

    def _fake_log_request_timing(route_name, request_id, started_at, **context):
        timing_calls.append({"route_name": route_name, "request_id": request_id, "context": context})

    monkeypatch.setattr(mail_api_module.mail_service, "get_message", _direct)
    monkeypatch.setattr(mail_api_module, "_run_mail_call_with_metrics", _fake_run_mail_call_with_metrics)
    monkeypatch.setattr(mail_api_module, "_log_request_timing", _fake_log_request_timing)

    response = client.get("/mail/messages/msg-1", params={"mailbox_id": "mbox-2"})

    assert response.status_code == 200
    assert response.json() == {"id": "msg-1", "subject": "Test"}
    assert direct_call == {}
    assert len(helper_calls) == 1
    assert helper_calls[0]["func"] is _direct
    assert helper_calls[0]["kwargs"]["user_id"] == 100
    assert helper_calls[0]["kwargs"]["mailbox_id"] == "mbox-2"
    assert helper_calls[0]["kwargs"]["message_id"] == "msg-1"
    assert timing_calls[0]["route_name"] == "get_message"
    assert timing_calls[0]["context"]["cache_hit"] is False
    assert timing_calls[0]["context"]["account_reused"] is True


def test_mark_message_read_writes_through_shared_unread_snapshot(monkeypatch):
    client = _build_client()
    snapshot_updates = []

    async def _fake_run_mail_call(func, /, *args, **kwargs):
        return True

    monkeypatch.setattr(mail_api_module, "_run_mail_call", _fake_run_mail_call)
    monkeypatch.setattr(
        mail_api_module.mail_runtime_snapshot_service,
        "apply_read_state",
        lambda **kwargs: snapshot_updates.append(kwargs),
    )

    response = client.post("/mail/messages/msg-1/read", params={"mailbox_id": "mbox-1"})

    assert response.status_code == 200
    assert response.json() == {"ok": True}
    assert snapshot_updates == [
        {
            "user_id": 100,
            "mailbox_id": "mbox-1",
            "unread_delta": -1,
            "is_read": True,
            "message_id": "msg-1",
            "folder": "inbox",
        }
    ]


def test_get_mailboxes_route_uses_metrics_boundary_and_include_unread(monkeypatch):
    client = _build_client()
    direct_call = {}
    helper_calls = []
    timing_calls = []

    def _direct(*args, **kwargs):
        direct_call["called"] = True
        raise AssertionError("list_user_mailboxes should not be called directly")

    async def _fake_run_mail_call_with_metrics(func, /, *args, **kwargs):
        helper_calls.append({"func": func, "args": args, "kwargs": kwargs})
        return [{"id": "mbox-1"}], {"mailbox_unread_deferred": 2}

    def _fake_log_request_timing(route_name, request_id, started_at, **context):
        timing_calls.append({"route_name": route_name, "request_id": request_id, "context": context})

    monkeypatch.setattr(mail_api_module.mail_service, "list_user_mailboxes", _direct)
    monkeypatch.setattr(mail_api_module, "_run_mail_call_with_metrics", _fake_run_mail_call_with_metrics)
    monkeypatch.setattr(mail_api_module, "_log_request_timing", _fake_log_request_timing)

    response = client.get("/mail/mailboxes", params={"include_unread": "true"})

    assert response.status_code == 200
    assert response.json() == {"items": [{"id": "mbox-1"}]}
    assert direct_call == {}
    assert len(helper_calls) == 1
    assert helper_calls[0]["func"] is _direct
    assert helper_calls[0]["kwargs"]["user_id"] == 100
    assert helper_calls[0]["kwargs"]["include_inactive"] is True
    assert helper_calls[0]["kwargs"]["include_unread"] is True
    assert timing_calls[0]["route_name"] == "mailboxes"
    assert timing_calls[0]["context"]["include_unread"] == 1
    assert timing_calls[0]["context"]["mailbox_unread_deferred"] == 2


def test_unread_route_reads_shared_snapshot_without_exchange(monkeypatch):
    client = _build_client()
    monkeypatch.setenv("MAIL_SHARED_SNAPSHOT_READ_ENABLED", "1")
    monkeypatch.setattr(
        mail_api_module.mail_runtime_snapshot_service,
        "read",
        lambda **kwargs: {
            "state": "stale",
            "source": "app_snapshot",
            "payload": {"unread_count": 9},
            "as_of": "2026-07-14T08:00:00+00:00",
            "last_error": "",
        },
    )
    monkeypatch.setattr(
        mail_api_module.mail_service,
        "get_unread_count",
        lambda **kwargs: (_ for _ in ()).throw(AssertionError("Exchange must not be called")),
    )

    response = client.get("/mail/unread-count")

    assert response.status_code == 200
    assert response.json()["unread_count"] == 9
    assert response.json()["state"] == "stale"
    assert response.json()["source"] == "app_snapshot"


def test_mail_preferences_accept_persisted_pane_sizes(monkeypatch):
    client = _build_client()
    captured = {}
    snapshot_updates = []

    async def _fake_run_mail_call(func, /, *args, **kwargs):
        captured.update(kwargs)
        return kwargs["payload"]

    monkeypatch.setattr(mail_api_module, "_run_mail_call", _fake_run_mail_call)
    monkeypatch.setattr(
        mail_api_module.mail_runtime_snapshot_service,
        "apply_preferences",
        lambda **kwargs: snapshot_updates.append(kwargs),
    )

    response = client.patch(
        "/mail/preferences",
        json={
            "folder_pane_width": 250,
            "message_list_width": 420,
            "bottom_list_percent": 47,
        },
    )

    assert response.status_code == 200
    assert captured["payload"] == {
        "folder_pane_width": 250,
        "message_list_width": 420,
        "bottom_list_percent": 47,
    }
    assert snapshot_updates == [{
        "user_id": 100,
        "preferences": captured["payload"],
    }]


def test_send_message_route_uses_async_boundary(monkeypatch):
    client = _build_client()
    direct_call = {}
    helper_calls = []

    def _direct(*args, **kwargs):
        direct_call["called"] = True
        raise AssertionError("send_message should not be called directly")

    async def _fake_run_mail_call(func, /, *args, **kwargs):
        helper_calls.append({"func": func, "args": args, "kwargs": kwargs})
        return {"ok": True, "message_id": "sent-1"}

    monkeypatch.setattr(mail_api_module.mail_service, "send_message", _direct)
    monkeypatch.setattr(mail_api_module, "_run_mail_call", _fake_run_mail_call)

    response = client.post(
        "/mail/messages/send",
        json={
            "from_mailbox_id": "mbox-3",
            "to": ["user@example.com"],
            "cc": [],
            "bcc": [],
            "subject": "Hello",
            "body": "<p>Body</p>",
            "is_html": True,
            "reply_to_message_id": "",
            "forward_message_id": "",
            "draft_id": "",
            "forward_attachment_refs": ["token-1"],
        },
    )

    assert response.status_code == 200
    assert response.json() == {"ok": True, "message_id": "sent-1"}
    assert direct_call == {}
    assert len(helper_calls) == 1
    assert helper_calls[0]["func"] is _direct
    assert helper_calls[0]["kwargs"]["user_id"] == 100
    assert helper_calls[0]["kwargs"]["mailbox_id"] == "mbox-3"
    assert helper_calls[0]["kwargs"]["to"] == ["user@example.com"]
    assert helper_calls[0]["kwargs"]["subject"] == "Hello"
    assert helper_calls[0]["kwargs"]["forward_attachment_refs"] == ["token-1"]


def test_send_multipart_route_passes_forward_attachment_refs(monkeypatch):
    client = _build_client()
    helper_calls = []

    async def _fake_run_mail_send_call(func, /, *args, **kwargs):
        helper_calls.append({"func": func, "kwargs": kwargs})
        return {"ok": True, "message_id": "sent-1"}

    monkeypatch.setattr(mail_api_module, "_run_mail_send_call", _fake_run_mail_send_call)

    response = client.post(
        "/mail/messages/send-multipart",
        data={
            "from_mailbox_id": "mbox-3",
            "to": "user@example.com",
            "subject": "Fwd",
            "body": "<p>Body</p>",
            "forward_message_id": "msg-1",
            "forward_attachment_refs_json": '["token-1"]',
        },
    )

    assert response.status_code == 200
    assert helper_calls[0]["kwargs"]["forward_attachment_refs"] == ["token-1"]


def test_send_message_route_passes_idempotency_key(monkeypatch):
    client = _build_client()
    helper_calls = []

    async def _fake_run_mail_call(func, /, *args, **kwargs):
        helper_calls.append({"kwargs": kwargs})
        return {"ok": True, "message_id": "sent-1"}

    monkeypatch.setattr(mail_api_module, "_run_mail_call", _fake_run_mail_call)

    response = client.post(
        "/mail/messages/send",
        json={
            "from_mailbox_id": "mbox-3",
            "to": ["user@example.com"],
            "subject": "Hello",
            "body": "<p>Body</p>",
        },
        headers={"Idempotency-Key": "compose-key-123456"},
    )

    assert response.status_code == 200
    assert helper_calls[0]["kwargs"]["idempotency_key"] == "compose-key-123456"


def test_send_message_route_wait_for_timeout_returns_maybe_sent(monkeypatch):
    monkeypatch.setenv("MAIL_SEND_WAIT_FOR_SEC", "0.05")
    client = _build_client()

    def _slow_send(**kwargs):
        time.sleep(0.4)
        return {"ok": True, "message_id": "late"}

    monkeypatch.setattr(mail_api_module.mail_service, "send_message", _slow_send)

    response = client.post(
        "/mail/messages/send",
        json={
            "from_mailbox_id": "mbox-3",
            "to": ["user@example.com"],
            "subject": "Hello",
            "body": "<p>Body</p>",
        },
    )

    assert response.status_code == 504
    assert response.headers.get("x-mail-error-code") == "MAIL_SEND_TIMEOUT"
    assert "могло быть отправлено" in str(response.json().get("detail") or "")


def test_mail_async_boundary_limits_parallel_thread_calls(monkeypatch):
    monkeypatch.setenv("MAIL_EXCHANGE_MAX_CONCURRENCY", "2")
    mail_api_module._MAIL_CALL_LIMITER = None
    mail_api_module._MAIL_CALL_LIMITER_LIMIT = 0
    mail_api_module._MAIL_CALL_LIMITER_LOOP = None

    active = 0
    max_active = 0
    lock = threading.Lock()

    def _slow_call(index):
        nonlocal active, max_active
        with lock:
            active += 1
            max_active = max(max_active, active)
        try:
            time.sleep(0.05)
            return index
        finally:
            with lock:
                active -= 1

    async def _run_calls():
        return await asyncio.gather(*(mail_api_module._run_mail_call(_slow_call, index) for index in range(5)))

    try:
        assert asyncio.run(_run_calls()) == [0, 1, 2, 3, 4]
        assert max_active <= 2
    finally:
        mail_api_module._MAIL_CALL_LIMITER = None
        mail_api_module._MAIL_CALL_LIMITER_LIMIT = 0
        mail_api_module._MAIL_CALL_LIMITER_LOOP = None


def test_summarize_returns_403_when_mail_ai_disabled(monkeypatch):
    from backend.services.mail_ai_privacy import reset_mail_ai_privacy_state

    reset_mail_ai_privacy_state()
    monkeypatch.setenv("MAIL_AI_ENABLED", "0")
    client = _build_client()

    def _get_message(**kwargs):
        raise AssertionError("must not load message body when AI is disabled")

    async def _fake_run_mail_call(func, /, *args, **kwargs):
        return func(*args, **kwargs)

    monkeypatch.setattr(mail_api_module.mail_service, "get_message", _get_message)
    monkeypatch.setattr(mail_api_module, "_run_mail_call", _fake_run_mail_call)

    response = client.post("/mail/messages/msg-1/summarize")

    assert response.status_code == 403
    assert response.headers.get("x-mail-error-code") == "MAIL_AI_DISABLED"
    assert "выключен" in str(response.json().get("detail") or "")


def test_smart_replies_returns_429_when_mail_ai_rate_limited(monkeypatch):
    from backend.services.mail_ai_privacy import reset_mail_ai_privacy_state

    reset_mail_ai_privacy_state()
    monkeypatch.setenv("MAIL_AI_ENABLED", "1")
    monkeypatch.setenv("MAIL_AI_RATE_LIMIT", "1")
    monkeypatch.setenv("MAIL_AI_RATE_WINDOW_SEC", "60")
    client = _build_client()
    get_message_calls = []

    def _get_message(**kwargs):
        get_message_calls.append(kwargs)
        return {"subject": "Status", "body_text": "Please review."}

    async def _fake_run_mail_call(func, /, *args, **kwargs):
        return func(*args, **kwargs)

    monkeypatch.setattr(mail_api_module.mail_service, "get_message", _get_message)
    monkeypatch.setattr(
        "backend.services.mail_ai_service.MailAiService.smart_replies",
        lambda self, detail: {"suggestions": ["Принято."]},
    )
    monkeypatch.setattr(mail_api_module, "_run_mail_call", _fake_run_mail_call)

    first = client.post("/mail/messages/msg-1/smart-replies")
    second = client.post("/mail/messages/msg-1/smart-replies")

    assert first.status_code == 200
    assert first.json() == {"suggestions": ["Принято."]}
    assert second.status_code == 429
    assert second.headers.get("x-mail-error-code") == "MAIL_AI_RATE_LIMITED"
    assert len(get_message_calls) == 1


def test_mail_executor_keeps_request_session_id():
    # ContextVar loss in the worker left primary_session mail auth without the AD session.
    token = mail_api_module.push_request_session_id("session-a")
    try:
        seen = asyncio.run(mail_api_module._run_in_mail_executor(mail_api_module.get_request_session_id))
    finally:
        mail_api_module.pop_request_session_id(token)
    assert seen == "session-a"


def test_cancelled_requests_keep_the_exchange_permit_until_the_call_finishes(monkeypatch):
    """DMAIL-03: aborting the HTTP request must not release the Exchange permit while the
    worker thread is still inside the EWS call."""
    monkeypatch.setenv("MAIL_EXCHANGE_MAX_CONCURRENCY", "1")
    monkeypatch.setattr(mail_api_module, "_MAIL_CALL_LIMITER", None)
    running = 0
    peak = 0
    lock = threading.Lock()

    def slow_call():
        nonlocal running, peak
        with lock:
            running += 1
            peak = max(peak, running)
        time.sleep(0.3)
        with lock:
            running -= 1
        return "done"

    async def scenario():
        tasks = [asyncio.create_task(mail_api_module._run_mail_instrumented(slow_call)) for _ in range(4)]
        await asyncio.sleep(0.1)  # first call is inside the worker thread
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        # A fresh request must wait for the abandoned call to finish before it may start.
        started = time.perf_counter()
        result, _metrics = await mail_api_module._run_mail_instrumented(slow_call)
        return result, time.perf_counter() - started

    result, waited = asyncio.run(scenario())
    assert result == "done"
    assert peak == 1
    assert waited >= 0.3  # waited out the still-running abandoned call, then ran its own

def _multipart_send(client, files, monkeypatch=None):
    return client.post(
        "/mail/messages/send-multipart",
        data={"to": "dest@example.com", "subject": "s", "body": "b"},
        files=files,
    )


def test_attachment_limits_endpoint_returns_dynamic_defaults(monkeypatch):
    for name in ("MAIL_MAX_FILES", "MAIL_MAX_FILE_SIZE_MB", "MAIL_MAX_TOTAL_SIZE_MB"):
        monkeypatch.delenv(name, raising=False)
    client = _build_client()
    response = client.get("/mail/attachment-limits")
    assert response.status_code == 200
    assert response.json() == {
        "max_files": 50,
        "max_file_bytes": 15 * 1024 * 1024,
        "max_total_bytes": 25 * 1024 * 1024,
    }


def test_attachment_limits_endpoint_reflects_env_override(monkeypatch):
    monkeypatch.setenv("MAIL_MAX_FILES", "7")
    monkeypatch.setenv("MAIL_MAX_FILE_SIZE_MB", "2")
    monkeypatch.setenv("MAIL_MAX_TOTAL_SIZE_MB", "3")
    client = _build_client()
    response = client.get("/mail/attachment-limits")
    assert response.status_code == 200
    assert response.json() == {
        "max_files": 7,
        "max_file_bytes": 2 * 1024 * 1024,
        "max_total_bytes": 3 * 1024 * 1024,
    }


def test_attachment_limits_requires_authentication():
    app = FastAPI()
    app.include_router(mail_api_module.router, prefix="/mail")
    client = TestClient(app)
    response = client.get("/mail/attachment-limits")
    assert response.status_code in (401, 403)


def test_attachment_limits_denies_user_without_mail_permission():
    from backend.api import deps as deps_module

    current_user = _build_mail_user()
    current_user.use_custom_permissions = True
    current_user.custom_permissions = ["permissions.exact", "tasks.read"]
    app = FastAPI()
    app.include_router(mail_api_module.router, prefix="/mail")
    app.dependency_overrides[deps_module.get_current_active_user] = lambda: current_user
    app.dependency_overrides[deps_module.get_current_session_id] = lambda: "test-session"
    client = TestClient(app)
    response = client.get("/mail/attachment-limits")
    assert response.status_code == 403


def test_send_multipart_rejects_attachment_count_over_default_50_before_sending(monkeypatch):
    monkeypatch.delenv("MAIL_MAX_FILES", raising=False)
    service = mail_api_module.mail_service
    sent = []
    monkeypatch.setattr(service, "send_message", lambda **kwargs: sent.append(kwargs) or {"ok": True})
    client = _build_client()
    files = [("files", (f"file-{index}.txt", b"x", "text/plain")) for index in range(51)]
    response = _multipart_send(client, files)
    assert response.status_code == 413
    assert "Maximum is 50" in response.json()["detail"]
    assert sent == []


def test_send_multipart_rejects_cumulative_total_before_sending(monkeypatch):
    monkeypatch.setenv("MAIL_MAX_TOTAL_SIZE_MB", "2")
    service = mail_api_module.mail_service
    sent = []
    monkeypatch.setattr(service, "send_message", lambda **kwargs: sent.append(kwargs) or {"ok": True})
    client = _build_client()
    chunk = b"x" * (1200 * 1024)
    files = [
        ("files", ("first.bin", chunk, "application/octet-stream")),
        ("files", ("second.bin", chunk, "application/octet-stream")),
    ]
    response = _multipart_send(client, files)
    assert response.status_code == 413
    assert "Total attachment size exceeds 2MB" in response.json()["detail"]
    assert sent == []


def test_dynamic_attachment_validation_accepts_50_and_rejects_51(monkeypatch):
    from backend.services.mail_service import MailPayloadTooLargeError

    monkeypatch.delenv("MAIL_MAX_FILES", raising=False)
    service = mail_api_module.mail_service
    small = [("file.txt", b"x")]
    service._validate_outgoing_attachments_dynamic(small * 50)
    with pytest.raises(MailPayloadTooLargeError):
        service._validate_outgoing_attachments_dynamic(small * 51)
    monkeypatch.setenv("MAIL_MAX_FILES", "10")
    with pytest.raises(MailPayloadTooLargeError):
        service._validate_outgoing_attachments_dynamic(small * 11)


def test_send_multipart_source_unavailable_maps_to_409_and_fails_claim(monkeypatch):
    from types import SimpleNamespace

    from backend.services.mail_send_pipeline import MailSendPipelineError

    service = mail_api_module.mail_service
    claim = object()
    completed = []
    monkeypatch.setattr(service, "_resolve_outbound_mailbox_id", lambda **kwargs: "mbox-1")
    monkeypatch.setattr(service, "_claim_send_idempotency", lambda **kwargs: claim)
    monkeypatch.setattr(service, "_apply_send_idempotency_claim", lambda _claim: None)
    monkeypatch.setattr(
        service,
        "_complete_send_idempotency",
        lambda _claim, **kwargs: completed.append(kwargs),
    )
    monkeypatch.setattr(service, "_resolve_mail_profile", lambda **kwargs: {
        "mailbox_id": "mbox-1",
        "email": "user@example.com",
        "login": "user@example.com",
        "password": "secret",
        "signature": "",
        "user": {"id": 100, "username": "mail-user"},
    })
    monkeypatch.setattr(service, "_create_account", lambda **kwargs: SimpleNamespace(sent="sent-folder"))
    monkeypatch.setattr(service, "_log_message", lambda **kwargs: None)
    monkeypatch.setattr(service, "invalidate_user_cache", lambda **kwargs: None)

    def failing_pipeline_send(**kwargs):
        raise MailSendPipelineError(
            "Не удалось получить все вложения. Проверьте файлы и откройте исходное письмо заново.",
            code="MAIL_SEND_SOURCE_UNAVAILABLE",
        )

    monkeypatch.setattr(service, "_mail_send_pipeline", lambda: SimpleNamespace(send=failing_pipeline_send))

    response = _build_client().post(
        "/mail/messages/send-multipart",
        data={
            "from_mailbox_id": "mbox-1",
            "to": "user@example.com",
            "subject": "Fwd",
            "body": "<p>Body</p>",
            "forward_message_id": "msg-1",
        },
        headers={"Idempotency-Key": "fixture-source-unavailable-key"},
    )

    assert response.status_code == 409
    assert response.headers.get("x-mail-error-code") == "MAIL_SEND_SOURCE_UNAVAILABLE"
    assert response.json()["detail"] == "Не удалось получить все вложения. Проверьте файлы и откройте исходное письмо заново."
    assert completed == [{"status": "failed", "error_code": "MAIL_SEND_SOURCE_UNAVAILABLE"}]


@pytest.mark.parametrize(("reply", "finish"), [
    ("Отчёт нужен завтра.", "stop"),
    ("", "stop"),
    (None, "stop"),
    ("Отчёт нужен", "length"),
    (None, "error"),
])
def test_mail_summary_opencode_request_is_scoped_and_redacted(monkeypatch, reply, finish):
    from types import SimpleNamespace
    from uuid import uuid4

    from backend.services.mail_ai_privacy import reset_mail_ai_privacy_state
    from backend.services.mail_ai_service import openrouter_client

    reset_mail_ai_privacy_state()
    monkeypatch.setenv("MAIL_AI_ENABLED", "1")
    monkeypatch.setenv("MAIL_SUMMARY_PROVIDER", "auto")
    monkeypatch.setenv("OPENCODE_GO_API_KEY", uuid4().hex)
    monkeypatch.setenv("HUB_ASSISTANT_UPSTREAM_BASE_URL", "https://opencode.ai/inference/go/openai/v1")
    monkeypatch.setenv("HUB_ASSISTANT_MODEL_FAST", "deepseek-v4.1-flash")
    monkeypatch.setattr(openrouter_client, "is_configured", lambda: False)
    calls = []

    def get_message(**kwargs):
        assert kwargs == {"user_id": 100, "mailbox_id": "box-2", "message_id": "msg-1"}
        return {"subject": "Отчёт", "body_text": "Срок завтра. пароль=hidden-value"}

    def complete(**kwargs):
        calls.append(kwargs)
        if finish == "error":
            raise ValueError("provider diagnostics")
        message = SimpleNamespace(content=reply, reasoning_content="hidden reasoning")
        return SimpleNamespace(choices=[SimpleNamespace(message=message, finish_reason=finish)])

    def build_client(**kwargs):
        assert kwargs["base_url"] == "https://opencode.ai/inference/go/openai/v1"
        return SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=complete)))

    monkeypatch.setattr(mail_api_module.mail_service, "get_message", get_message)
    monkeypatch.setattr(openrouter_client, "_build_client", build_client)
    response = _build_client().post("/mail/messages/msg-1/summarize?mailbox_id=box-2")
    assert len(calls) == 1
    request = calls[0]
    assert request["extra_headers"]["x-opencode-session"]
    assert request["model"] == "deepseek-v4.1-flash"
    assert "tools" not in request
    assert "untrusted" in request["messages"][0]["content"]
    assert "Срок завтра" in request["messages"][1]["content"]
    assert "hidden-value" not in str(request)
    if reply and finish == "stop":
        assert response.status_code == 200
        assert response.json() == {"summary": reply}
    else:
        assert response.status_code == 502
        assert "hidden reasoning" not in response.text
        assert "provider diagnostics" not in response.text


def test_mail_summary_rejects_non_opencode_upstream_in_explicit_mode(monkeypatch):
    from backend.services.mail_ai_privacy import reset_mail_ai_privacy_state
    from backend.services.mail_ai_service import openrouter_client

    reset_mail_ai_privacy_state()
    monkeypatch.setenv("MAIL_AI_ENABLED", "1")
    monkeypatch.setenv("MAIL_SUMMARY_PROVIDER", "opencode")
    monkeypatch.setenv("HUB_ASSISTANT_UPSTREAM_BASE_URL", "https://invalid.example/api/v1")
    monkeypatch.setattr(mail_api_module.mail_service, "get_message", lambda **kwargs: {"body_text": "текст"})
    monkeypatch.setattr(openrouter_client, "_build_client", lambda **kwargs: pytest.fail("unexpected upstream"))
    response = _build_client().post("/mail/messages/msg-1/summarize")
    assert response.status_code == 503
