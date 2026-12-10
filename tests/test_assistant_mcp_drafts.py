"""PR-P1 boundary tests: MCP action-draft exposure and confirmation binding.

Covers the draft-action pipeline through the real streamable-HTTP MCP
endpoint with a chat-enabled sqlite runtime:

- tools/list exposes the allowlisted task drafts only when the employee
  holds the tasks permission; non-allowlisted action drafts never appear;
- tools/call on a task draft creates a real pending action bound to the
  employee's canonical assistant conversation — never the synthetic
  mcp-<jti> context id — and publishes the card as a bot message;
- the trusted confirm path executes the draft (the task really appears in
  the Hub service) and enforces initiator-only ownership;
- the MCP surface itself carries no confirmation capability.

No LLM calls, no external network.
"""
from __future__ import annotations

import importlib
import json
import os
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

os.environ.setdefault("APP_ENV", "development")
os.environ.setdefault("ENVIRONMENT", "development")

import conftest  # noqa: E402
import backend.api.deps as deps  # noqa: E402
from backend.assistant_gateway.mcp import router as assistant_mcp_router  # noqa: E402
from backend.assistant_gateway.router import router as assistant_router  # noqa: E402
from backend.services.auth_runtime_store_service import auth_runtime_store_service  # noqa: E402
from backend.services.session_service import session_service  # noqa: E402
from backend.services.trusted_device_service import trusted_device_service  # noqa: E402
from backend.services.user_service import user_service  # noqa: E402
from backend.utils.security import create_access_token  # noqa: E402

hub_service_module = importlib.import_module("backend.services.hub_service")
office_module = importlib.import_module("backend.ai_chat.tools.office")

MCP_PATH = "/api/v1/assistant/mcp"


def _jsonrpc(method: str, params=None, msg_id=1) -> dict:
    message = {"jsonrpc": "2.0", "id": msg_id, "method": method}
    if params is not None:
        message["params"] = params
    return message


def _mcp_headers(grant: str) -> dict[str, str]:
    return {
        "Authorization": f"Bearer {grant}",
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
    }


def _raw_user(user_id: int, username: str, permissions: list[str], role: str = "viewer") -> dict:
    return {
        "id": user_id,
        "username": username,
        "email": None,
        "full_name": username.title(),
        "is_active": True,
        "role": role,
        "permissions": permissions,
        "use_custom_permissions": True,
        "custom_permissions": permissions,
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
    }


def _configure_chat_enabled_runtime(tmp_path: Path, monkeypatch) -> str:
    """Combined app+chat sqlite schema, same pattern as test_ai_chat_runtime."""
    database_url = f"sqlite:///{(tmp_path / 'mcp_drafts.db').as_posix()}"
    monkeypatch.setenv("APP_DATABASE_URL", database_url)
    monkeypatch.setenv("CHAT_DATABASE_URL", database_url)
    monkeypatch.setenv("CHAT_ENABLED", "1")

    backend_config = importlib.import_module("backend.config")
    appdb_db = importlib.import_module("backend.appdb.db")
    chat_db = importlib.import_module("backend.chat.db")

    monkeypatch.setattr(backend_config.config.app_db, "database_url", database_url, raising=False)
    monkeypatch.setattr(backend_config.config.chat, "database_url", database_url, raising=False)
    monkeypatch.setattr(backend_config.config.chat, "enabled", True, raising=False)
    monkeypatch.setattr(appdb_db.config.app_db, "database_url", database_url, raising=False)
    monkeypatch.setattr(chat_db.config.app_db, "database_url", database_url, raising=False)
    monkeypatch.setattr(chat_db.config.chat, "database_url", database_url, raising=False)
    monkeypatch.setattr(chat_db.config.chat, "enabled", True, raising=False)

    appdb_db._engines.clear()
    appdb_db._session_factories.clear()
    appdb_db._initialized_schema_urls.clear()
    chat_db._engines.clear()
    chat_db._session_factories.clear()
    chat_db._read_engines.clear()
    chat_db._read_session_factories.clear()
    chat_db._engine = None
    chat_db._session_factory = None
    chat_db._read_engine = None
    chat_db._read_session_factory = None
    conftest.copy_chat_schema_for_url(database_url)
    return database_url


@pytest.fixture
def mcp_draft_runtime(monkeypatch, tmp_path):
    """Grant-auth MCP runtime with chat enabled and a real sqlite HubService."""
    _configure_chat_enabled_runtime(tmp_path, monkeypatch)
    monkeypatch.setenv("TASK_DISCUSSION_CHAT_ENABLED", "0")
    monkeypatch.setenv("TASK_EMAIL_AUTODISPATCH_ENABLED", "0")
    task_discussion_module = importlib.import_module("backend.chat.task_discussion")
    monkeypatch.setattr(task_discussion_module, "is_task_discussion_chat_enabled", lambda: False)

    grant_user = _raw_user(
        42,
        "mcp-drafter",
        ["chat.ai.sandbox", "chat.ai.use", "tasks.read", "tasks.create", "tasks.write", "tasks.review", "mail.access"],
    )
    admin = _raw_user(5, "mcp-admin", ["chat.ai.sandbox", "tasks.read", "tasks.manage_all", "tasks.review"], role="admin")
    outsider = _raw_user(7, "mcp-outsider", ["chat.ai.sandbox", "chat.ai.use", "tasks.read"])
    raw_users = {42: grant_user, 5: admin, 7: outsider}

    state = {"session_active": True}
    session_id = "mcp-draft-auth-session"
    access_jwt = create_access_token(
        {"sub": grant_user["username"], "user_id": grant_user["id"], "session_id": session_id}
    )

    monkeypatch.setattr(auth_runtime_store_service, "is_jti_revoked", lambda jti, *, use_cache=True: False)
    monkeypatch.setattr(
        user_service,
        "get_by_id",
        lambda user_id: dict(raw_users[int(user_id)]) if int(user_id) in raw_users else None,
    )
    monkeypatch.setattr(
        user_service,
        "get_by_username",
        lambda username: next((dict(u) for u in raw_users.values() if u["username"] == str(username)), None),
    )
    monkeypatch.setattr(user_service, "list_users", lambda: [dict(u) for u in raw_users.values()])
    monkeypatch.setattr(
        session_service,
        "is_session_active_for_user",
        lambda sid, user_id, **kwargs: bool(state["session_active"]) and sid == session_id and int(user_id) == grant_user["id"],
    )
    monkeypatch.setattr(session_service, "is_session_active", lambda sid, **kwargs: bool(state["session_active"]))
    monkeypatch.setattr(session_service, "touch_session_nowait", lambda sid: None)
    monkeypatch.setattr(
        trusted_device_service,
        "is_token_device_valid",
        lambda *, user_id, token_device_id: True,
    )
    monkeypatch.setattr(deps, "with_owner_permissions", lambda permissions, user_id: list(permissions))

    store = SimpleNamespace(
        db_path=str(tmp_path / "mcp_draft_tasks.db"),
        data_dir=str(tmp_path / "data"),
    )
    Path(store.data_dir).mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(hub_service_module, "get_local_store", lambda: store)
    monkeypatch.setattr(hub_service_module, "is_app_database_configured", lambda: False)

    service = hub_service_module.HubService()
    monkeypatch.setattr(hub_service_module, "hub_service", service)
    monkeypatch.setattr(office_module, "hub_service", service)
    # action_cards binds the hub_service singleton at module import time;
    # execution of confirmed drafts resolves it there, not in services.
    action_cards_module = importlib.import_module("backend.ai_chat.action_cards")
    monkeypatch.setattr(action_cards_module, "hub_service", service)
    monkeypatch.setattr(service, "_schedule_task_email_outbox_dispatch", lambda: None)

    project = service.create_task_project(name="Черновой проект", code="DRAFT-T")

    app = FastAPI()
    app.include_router(assistant_router, prefix="/api/v1/assistant")
    app.include_router(assistant_mcp_router, prefix="/api/v1/assistant")

    # Real users must exist in the app DB for bot users / memberships to
    # resolve. The synthetic service layer above is what the tools read; the
    # app DB rows only anchor ids for the chat pipeline.
    from backend.appdb.db import app_session, ensure_app_schema_initialized
    from backend.appdb.models import AppUser

    ensure_app_schema_initialized()
    with app_session() as session:
        for raw in raw_users.values():
            if session.get(AppUser, int(raw["id"])) is None:
                session.add(
                    AppUser(
                        id=int(raw["id"]),
                        username=raw["username"],
                        full_name=raw["full_name"],
                        role=raw["role"],
                        is_active=True,
                        use_custom_permissions=True,
                        custom_permissions_json=json.dumps(raw["custom_permissions"]),
                    )
                )
        session.flush()

    draft_actions_module = importlib.import_module("backend.assistant_gateway.draft_actions")
    draft_actions_module.reset_mcp_draft_conversation_cache()

    return SimpleNamespace(
        app=app,
        client=TestClient(app),
        raw_user=grant_user,
        raw_users=raw_users,
        state=state,
        session_id=session_id,
        access_jwt=access_jwt,
        project_id=str(project["id"]),
        hub_service=service,
    )


def _grant(runtime) -> str:
    auth_runtime_store_service.delete("rate_limit", f"assistant_grant:{int(runtime.raw_user['id'])}")
    auth_runtime_store_service.delete("rate_limit", f"assistant_mcp_tool:{int(runtime.raw_user['id'])}")
    response = runtime.client.post(
        "/api/v1/assistant/grant",
        json={},
        headers={"Authorization": f"Bearer {runtime.access_jwt}"},
    )
    assert response.status_code == 200
    return response.json()["grant"]


def _call(runtime, grant: str, message: dict):
    return runtime.client.post(MCP_PATH, json=message, headers=_mcp_headers(grant))


def _tool_result_payload(response) -> dict:
    assert response.status_code == 200
    result = response.json().get("result") or {}
    content = result.get("content") or []
    assert content, f"tools/call returned no content: {response.text[:400]}"
    text = content[0].get("text") or ""
    if text.startswith("<<UNTRUSTED_tool_result"):
        text = text.split("\n", 1)[1].rsplit("\n<<END_UNTRUSTED_tool_result", 1)[0]
    return json.loads(text)


# ---------------------------------------------------------------------------
# exposure
# ---------------------------------------------------------------------------


def test_tools_list_exposes_allowlisted_task_drafts_for_permissioned_user(mcp_draft_runtime) -> None:
    grant = _grant(mcp_draft_runtime)
    response = _call(mcp_draft_runtime, grant, _jsonrpc("tools/list"))
    names = [tool["name"] for tool in response.json()["result"]["tools"]]
    assert "hub_office_action_task_create_draft" in names
    assert "hub_office_action_task_comment_draft" in names
    assert "hub_office_action_task_status_draft" in names


def test_tools_list_never_exposes_non_allowlisted_action_drafts(mcp_draft_runtime) -> None:
    """Mail/chat/itinvent/ad/network/helpdesk drafts stay unreachable even for
    a fully permissioned employee: exposure is exact-id, not family-wide."""
    grant = _grant(mcp_draft_runtime)
    response = _call(mcp_draft_runtime, grant, _jsonrpc("tools/list"))
    names = [tool["name"] for tool in response.json()["result"]["tools"]]
    forbidden = [name for name in names if "_draft" in name]
    assert sorted(forbidden) == sorted(
        [
            "hub_office_action_task_create_draft",
            "hub_office_action_task_comment_draft",
            "hub_office_action_task_status_draft",
            "hub_office_action_mail_send_draft",
            "hub_office_action_mail_reply_draft",
            "hub_office_action_mail_forward_draft",
            "hub_chat_action_message_send_draft",
            "hub_office_action_task_update_draft",
        ]
    )
    assert not any("itinvent_action" in name for name in names)
    assert not any("ad_action" in name for name in names)
    assert not any("network_action" in name for name in names)


def test_tools_list_draft_visibility_follows_tasks_permission_boundary(mcp_draft_runtime) -> None:
    """RBAC boundary check: tasks.create is viewer-baseline (self-service task
    creation is a capability of every employee), so the create draft stays
    visible; comment/status drafts require tasks.write and must hide."""
    mcp_draft_runtime.raw_users[42]["permissions"] = ["chat.ai.sandbox", "chat.ai.use", "tasks.read"]
    mcp_draft_runtime.raw_users[42]["custom_permissions"] = ["chat.ai.sandbox", "chat.ai.use", "tasks.read"]
    grant = _grant(mcp_draft_runtime)
    response = _call(mcp_draft_runtime, grant, _jsonrpc("tools/list"))
    names = [tool["name"] for tool in response.json()["result"]["tools"]]
    assert "hub_office_action_task_create_draft" in names
    assert "hub_office_action_task_comment_draft" not in names
    assert "hub_office_action_task_status_draft" not in names


# ---------------------------------------------------------------------------
# draft creation + conversation binding + publish
# ---------------------------------------------------------------------------


def _create_task_draft(runtime, grant) -> dict:
    response = _call(
        runtime,
        grant,
        _jsonrpc(
            "tools/call",
            {
                "name": "hub_office_action_task_create_draft",
                "arguments": {
                    "title": "Подготовить отчёт по инвентаризации",
                    "description": "Черновик, созданный через MCP.",
                    "assignee_user_id": 42,
                    "controller_user_id": 5,
                    "project_id": runtime.project_id,
                    "due_at": (datetime.now(timezone.utc) + timedelta(days=3)).isoformat(),
                },
            },
        ),
    )
    return _tool_result_payload(response)


def test_task_create_draft_binds_real_conversation_and_publishes_card(mcp_draft_runtime) -> None:
    grant = _grant(mcp_draft_runtime)
    payload = _create_task_draft(mcp_draft_runtime, grant)

    data = payload.get("data") or {}
    card = data.get("action_card")
    assert isinstance(card, dict), f"no action_card in tool payload data: {list(data)}"
    assert card.get("status") == "pending"

    conversation_id = str(card.get("conversation_id") or "")
    assert conversation_id, "draft card carries no conversation binding"
    assert not conversation_id.startswith("mcp-"), "draft bound to synthetic MCP context id"

    from backend.appdb.db import app_session
    from backend.appdb.models import AppAiPendingAction
    from backend.chat.db import chat_session
    from backend.chat.models import ChatConversation, ChatMessage
    from sqlalchemy import select

    with app_session() as session:
        row = session.get(AppAiPendingAction, str(card.get("id")))
        assert row is not None
        assert row.status == "pending"
        assert int(row.requester_user_id) == 42
        # Published: the card is attached to a real bot message.
        assert row.message_id, "draft card was not attached to any message"

    with chat_session() as chat_db:
        conversation = chat_db.get(ChatConversation, conversation_id)
        assert conversation is not None, "bound conversation does not exist in chat schema"
        message = chat_db.get(ChatMessage, str(row.message_id))
        assert message is not None, "card message missing in chat schema"
        assert str(message.conversation_id) == conversation_id

    delivery = (payload.get("data") or {}).get("portal_delivery") or {}
    assert delivery.get("published") is True


def test_task_draft_confirm_executes_only_for_initiator(mcp_draft_runtime) -> None:
    grant = _grant(mcp_draft_runtime)
    payload = _create_task_draft(mcp_draft_runtime, grant)
    card = (payload.get("data") or {})["action_card"]

    from backend.ai_chat.action_cards import confirm_action

    outsider = SimpleNamespace(**{**mcp_draft_runtime.raw_users[7], "id": 7})
    with pytest.raises(PermissionError):
        confirm_action(action_id=str(card["id"]), current_user=outsider)

    owner = SimpleNamespace(**{**mcp_draft_runtime.raw_users[42], "id": 42})
    confirmed = confirm_action(action_id=str(card["id"]), current_user=owner)
    assert confirmed.get("status") in {"confirmed", "executing"}, f"confirm failed: {confirmed.get('error_text') or confirmed.get('result') or confirmed}"

    result = mcp_draft_runtime.hub_service.list_tasks(user_id=5, scope="all", allow_all_scope=True, q="инвентаризации")
    items = result.get("items") or []
    titles = [str(item.get("title") or "") for item in items]
    assert any("инвентаризации" in title for title in titles), "confirmed draft did not materialize as a real task"


def test_second_confirm_is_rejected_replay_protection(mcp_draft_runtime) -> None:
    grant = _grant(mcp_draft_runtime)
    payload = _create_task_draft(mcp_draft_runtime, grant)
    card = (payload.get("data") or {})["action_card"]

    from backend.ai_chat.action_cards import confirm_action

    owner = SimpleNamespace(**{**mcp_draft_runtime.raw_users[42], "id": 42})
    first = confirm_action(action_id=str(card["id"]), current_user=owner)
    assert first.get("status") in {"confirmed", "executing"}, f"first confirm failed: {first}"
    second = confirm_action(action_id=str(card["id"]), current_user=owner)
    assert second.get("status") != "pending"
    # No double execution: exactly one task with this title exists.
    result = mcp_draft_runtime.hub_service.list_tasks(user_id=5, scope="all", allow_all_scope=True, q="инвентаризации")
    items = result.get("items") or []
    matching = [item for item in items if "инвентаризации" in str(item.get("title") or "")]
    assert len(matching) == 1


def test_mcp_surface_has_no_confirmation_capability(mcp_draft_runtime) -> None:
    """The model can draft but never confirm: no confirm/execute/approve-ish
    tool exists anywhere in the MCP exposure for any permission level."""
    grant = _grant(mcp_draft_runtime)
    response = _call(mcp_draft_runtime, grant, _jsonrpc("tools/list"))
    names = [tool["name"] for tool in response.json()["result"]["tools"]]
    assert not any(
        any(marker in name for marker in ("confirm", "approve", "execute_action", "action_run"))
        for name in names
    )

# ---------------------------------------------------------------------------
# mail drafts (P2)
# ---------------------------------------------------------------------------


def _create_mail_draft(runtime, grant) -> dict:
    response = _call(
        runtime,
        grant,
        _jsonrpc(
            "tools/call",
            {
                "name": "hub_office_action_mail_send_draft",
                "arguments": {
                    "to": ["chief@example.test"],
                    "cc": ["colleague@example.test"],
                    "subject": "Отчёт по инвентаризации",
                    "body": "<p>Подготовлено ассистентом.</p>",
                },
            },
        ),
    )
    return _tool_result_payload(response)


def test_mail_send_draft_binds_conversation_publishes_and_never_sends(mcp_draft_runtime, monkeypatch) -> None:
    import backend.ai_chat.action_cards as action_cards_module

    sent = []
    monkeypatch.setattr(
        action_cards_module.mail_service,
        "send_message",
        lambda **kwargs: sent.append(kwargs) or {"ok": True, "message_id": "sent-1"},
    )

    grant = _grant(mcp_draft_runtime)
    payload = _create_mail_draft(mcp_draft_runtime, grant)
    data = payload.get("data") or {}
    card = data.get("action_card")
    assert isinstance(card, dict), f"no action_card in mail draft payload: {list(data)}"
    assert card.get("status") == "pending"
    # Draft creation alone must never touch the mail transport.
    assert sent == []
    conversation_id = str(card.get("conversation_id") or "")
    assert conversation_id and not conversation_id.startswith("mcp-")
    delivery = data.get("portal_delivery") or {}
    assert delivery.get("published") is True


def test_mail_draft_confirm_sends_exactly_once_with_frozen_content(mcp_draft_runtime, monkeypatch) -> None:
    import backend.ai_chat.action_cards as action_cards_module

    sent = []
    monkeypatch.setattr(
        action_cards_module.mail_service,
        "send_message",
        lambda **kwargs: sent.append(kwargs) or {"ok": True, "message_id": "sent-1"},
    )

    grant = _grant(mcp_draft_runtime)
    payload = _create_mail_draft(mcp_draft_runtime, grant)
    card = (payload.get("data") or {})["action_card"]

    from backend.ai_chat.action_cards import confirm_action

    owner = SimpleNamespace(**{**mcp_draft_runtime.raw_users[42], "id": 42})
    confirmed = confirm_action(action_id=str(card["id"]), current_user=owner)
    assert confirmed.get("status") in {"confirmed", "executing"}, f"mail confirm failed: {confirmed}"
    assert len(sent) == 1
    call = sent[0]
    assert call["to"] == ["chief@example.test"]
    assert call["cc"] == ["colleague@example.test"]
    assert call["subject"] == "Отчёт по инвентаризации"
    assert int(call["user_id"]) == 42
    # Idempotency key binds the send to exactly this pending action.
    assert str(call.get("idempotency_key") or "").startswith("ai-action:")

    # Replay: a second confirm must not send again.
    second = confirm_action(action_id=str(card["id"]), current_user=owner)
    assert second.get("status") != "pending"
    assert len(sent) == 1


def test_mail_draft_confirm_denied_for_non_initiator(mcp_draft_runtime, monkeypatch) -> None:
    import backend.ai_chat.action_cards as action_cards_module

    sent = []
    monkeypatch.setattr(
        action_cards_module.mail_service,
        "send_message",
        lambda **kwargs: sent.append(kwargs) or {"ok": True, "message_id": "sent-1"},
    )

    grant = _grant(mcp_draft_runtime)
    payload = _create_mail_draft(mcp_draft_runtime, grant)
    card = (payload.get("data") or {})["action_card"]

    from backend.ai_chat.action_cards import confirm_action

    outsider = SimpleNamespace(**{**mcp_draft_runtime.raw_users[7], "id": 7})
    with pytest.raises(PermissionError):
        confirm_action(action_id=str(card["id"]), current_user=outsider)
    assert sent == []


def test_mail_draft_visibility_matches_mail_permission_gate(mcp_draft_runtime) -> None:
    """Mail drafts must be visible exactly when the mail read tools are: both
    are gated on the same mail.access permission. Discovery consistency is the
    invariant — execution re-checks the permission regardless."""
    grant = _grant(mcp_draft_runtime)
    response = _call(mcp_draft_runtime, grant, _jsonrpc("tools/list"))
    names = [tool["name"] for tool in response.json()["result"]["tools"]]
    mail_read_visible = "hub_office_mail_search" in names
    assert ("hub_office_action_mail_send_draft" in names) is mail_read_visible
    assert ("hub_office_action_mail_reply_draft" in names) is mail_read_visible
    assert ("hub_office_action_mail_forward_draft" in names) is mail_read_visible

# ---------------------------------------------------------------------------
# mail forward drafts (P2b)
# ---------------------------------------------------------------------------


def _create_forward_draft(runtime, grant, **extra_args) -> dict:
    arguments = {
        "to": ["partner@example.test"],
        "subject": "Fwd: Тонер",
        "body": "<p>Пересылаю для информации.</p>",
        "forward_message_id": "inbox:msg-1",
        **extra_args,
    }
    response = _call(
        runtime,
        grant,
        _jsonrpc("tools/call", {"name": "hub_office_action_mail_forward_draft", "arguments": arguments}),
    )
    return _tool_result_payload(response)


def test_forward_draft_validates_source_message_and_never_sends(mcp_draft_runtime, monkeypatch) -> None:
    import backend.ai_chat.action_cards as action_cards_module
    from backend.services.mail_service import mail_service

    lookups = []
    monkeypatch.setattr(
        mail_service,
        "get_message",
        lambda **kwargs: lookups.append(kwargs) or {"id": kwargs.get("message_id"), "subject": "src"},
    )
    sent = []
    monkeypatch.setattr(
        action_cards_module.mail_service,
        "send_message",
        lambda **kwargs: sent.append(kwargs) or {"ok": True, "message_id": "sent-1"},
    )

    grant = _grant(mcp_draft_runtime)
    payload = _create_forward_draft(mcp_draft_runtime, grant)
    data = payload.get("data") or {}
    card = data.get("action_card")
    assert isinstance(card, dict), f"no action_card in forward payload: {list(data)}"
    # The source message must have been validated through the mail service.
    assert len(lookups) == 1
    assert lookups[0]["message_id"] == "inbox:msg-1"
    assert int(lookups[0]["user_id"]) == 42
    # Draft creation alone must never touch the mail transport.
    assert sent == []
    preview = card.get("preview") or {}
    assert preview.get("title") == "Пересылка письма"


def test_forward_draft_unknown_source_message_fails_closed(mcp_draft_runtime, monkeypatch) -> None:
    from backend.services.mail_service import mail_service

    def _missing(**kwargs):
        raise LookupError("message not found")

    monkeypatch.setattr(mail_service, "get_message", _missing)
    grant = _grant(mcp_draft_runtime)
    response = _call(
        mcp_draft_runtime,
        grant,
        _jsonrpc(
            "tools/call",
            {
                "name": "hub_office_action_mail_forward_draft",
                "arguments": {
                    "to": ["partner@example.test"],
                    "subject": "Fwd",
                    "body": "x",
                    "forward_message_id": "inbox:does-not-exist",
                },
            },
        ),
    )
    payload = _tool_result_payload(response)
    # A forward draft for a message the user cannot read must not produce a card.
    assert not (payload.get("data") or {}).get("action_card")


def test_forward_draft_confirm_passes_forward_linkage_and_refs(mcp_draft_runtime, monkeypatch) -> None:
    import backend.ai_chat.action_cards as action_cards_module
    from backend.services.mail_service import mail_service

    monkeypatch.setattr(mail_service, "get_message", lambda **kwargs: {"id": kwargs.get("message_id")})
    sent = []
    monkeypatch.setattr(
        action_cards_module.mail_service,
        "send_message",
        lambda **kwargs: sent.append(kwargs) or {"ok": True, "message_id": "sent-1"},
    )

    grant = _grant(mcp_draft_runtime)
    payload = _create_forward_draft(
        mcp_draft_runtime, grant, forward_attachment_refs=["tok-a", "tok-b"]
    )
    card = (payload.get("data") or {})["action_card"]
    # Frozen payload keeps the forward linkage: read the persisted row, the
    # card projection deliberately never exposes the payload to clients.
    from backend.appdb.db import app_session
    from backend.appdb.models import AppAiPendingAction
    from sqlalchemy import select as sa_select

    with app_session() as session:
        row = session.execute(
            sa_select(AppAiPendingAction).where(AppAiPendingAction.id == str(card["id"]))
        ).scalar_one()
        frozen = json.loads(row.payload_json or "{}")
    assert frozen.get("forward_message_id") == "inbox:msg-1"
    assert frozen.get("forward_attachment_refs") == ["tok-a", "tok-b"]

    from backend.ai_chat.action_cards import confirm_action

    owner = SimpleNamespace(**{**mcp_draft_runtime.raw_users[42], "id": 42})
    confirmed = confirm_action(action_id=str(card["id"]), current_user=owner)
    assert confirmed.get("status") in {"confirmed", "executing"}, f"forward confirm failed: {confirmed}"
    assert len(sent) == 1
    call = sent[0]
    assert call["forward_message_id"] == "inbox:msg-1"
    assert call["forward_attachment_refs"] == ["tok-a", "tok-b"]
    # Forward is not a reply: threading of a reply must stay empty.
    assert not call.get("reply_to_message_id")
    assert str(call.get("idempotency_key") or "").startswith("ai-action:")


def test_forward_draft_without_refs_carries_all_attachments(mcp_draft_runtime, monkeypatch) -> None:
    """Omitting forward_attachment_refs means None at the service layer —
    the pipeline then carries every non-inline attachment of the source."""
    import backend.ai_chat.action_cards as action_cards_module
    from backend.services.mail_service import mail_service

    monkeypatch.setattr(mail_service, "get_message", lambda **kwargs: {"id": kwargs.get("message_id")})
    sent = []
    monkeypatch.setattr(
        action_cards_module.mail_service,
        "send_message",
        lambda **kwargs: sent.append(kwargs) or {"ok": True, "message_id": "sent-1"},
    )

    grant = _grant(mcp_draft_runtime)
    payload = _create_forward_draft(mcp_draft_runtime, grant)
    card = (payload.get("data") or {})["action_card"]

    from backend.ai_chat.action_cards import confirm_action

    owner = SimpleNamespace(**{**mcp_draft_runtime.raw_users[42], "id": 42})
    confirm_action(action_id=str(card["id"]), current_user=owner)
    assert len(sent) == 1
    assert sent[0]["forward_attachment_refs"] is None

# ---------------------------------------------------------------------------
# chat drafts + message reads (P3)
# ---------------------------------------------------------------------------


def _grant_chat_permissions(runtime) -> None:
    for key in ("permissions", "custom_permissions"):
        runtime.raw_users[42][key] = sorted(
            set(runtime.raw_users[42][key]) | {"chat.read", "chat.write"}
        )


_chat_draft_id_seq = iter(range(100, 1000))


def _create_chat_draft(runtime, grant, **extra_args) -> dict:
    arguments = {"text": "Коллега, посмотри отчёт, пожалуйста.", **extra_args}
    response = _call(
        runtime,
        grant,
        _jsonrpc(
            "tools/call",
            {"name": "hub_chat_action_message_send_draft", "arguments": arguments},
            msg_id=next(_chat_draft_id_seq),
        ),
    )
    return _tool_result_payload(response)


def test_chat_draft_visibility_matches_chat_permission_gate(mcp_draft_runtime) -> None:
    grant = _grant(mcp_draft_runtime)
    response = _call(mcp_draft_runtime, grant, _jsonrpc("tools/list"))
    names = [tool["name"] for tool in response.json()["result"]["tools"]]
    chat_read_visible = "hub_chat_users_search" in names
    assert ("hub_chat_action_message_send_draft" in names) is chat_read_visible
    assert ("hub_chat_messages_search" in names) is chat_read_visible
    assert ("hub_chat_messages_list" in names) is chat_read_visible
    assert ("hub_chat_unread_summary" in names) is chat_read_visible


def test_chat_draft_binds_conversation_publishes_and_never_sends(mcp_draft_runtime) -> None:
    _grant_chat_permissions(mcp_draft_runtime)
    grant = _grant(mcp_draft_runtime)
    payload = _create_chat_draft(mcp_draft_runtime, grant, conversation_title="assistant")
    # Resolution of an unknown title must fail closed without a card.
    if (payload.get("data") or {}).get("action_card"):
        raise AssertionError("unexpected card for unknown conversation title")

    # Direct-peer draft: resolution goes through the (fixture-backed) user service.
    payload = _create_chat_draft(mcp_draft_runtime, grant, peer_user_id=7)
    data = payload.get("data") or {}
    card = data.get("action_card")
    assert isinstance(card, dict), f"no action_card in chat draft payload: {list(data)}"
    assert card.get("status") == "pending"
    conversation_id = str(card.get("conversation_id") or "")
    assert conversation_id and not conversation_id.startswith("mcp-")
    delivery = data.get("portal_delivery") or {}
    assert delivery.get("published") is True


def test_chat_draft_confirm_really_sends_message_with_reply_linkage(mcp_draft_runtime) -> None:
    """No transport mock: the chat service is internal, so confirmation must
    persist a real message in the sqlite chat schema."""
    _grant_chat_permissions(mcp_draft_runtime)
    grant = _grant(mcp_draft_runtime)
    payload = _create_chat_draft(mcp_draft_runtime, grant, peer_user_id=7)
    card = (payload.get("data") or {})["action_card"]

    from backend.ai_chat.action_cards import confirm_action

    owner = SimpleNamespace(**{**mcp_draft_runtime.raw_users[42], "id": 42})
    confirmed = confirm_action(action_id=str(card["id"]), current_user=owner)
    assert confirmed.get("status") in {"confirmed", "executing"}, f"chat confirm failed: {confirmed}"
    result = confirmed.get("result") or {}
    assert result.get("success") is True, f"send failed: {confirmed}"
    message = result.get("message") or {}
    target_conversation = message.get("conversation_id")
    assert target_conversation, f"no conversation in result: {result}"

    # The message is really readable back through the membership-checked read path.
    from backend.chat.service import chat_service

    history = chat_service.get_messages(
        current_user_id=42, conversation_id=str(target_conversation), limit=5
    )
    bodies = [str(item.get("body") or "") for item in (history.get("items") or [])]
    assert any("посмотри отчёт" in body for body in bodies), f"message missing: {bodies}"

    # Replay protection: a second confirm must not produce a second message.
    again = confirm_action(action_id=str(card["id"]), current_user=owner)
    assert again.get("status") != "pending"
    history2 = chat_service.get_messages(
        current_user_id=42, conversation_id=str(target_conversation), limit=50
    )
    count = sum(1 for item in (history2.get("items") or []) if "посмотри отчёт" in str(item.get("body") or ""))
    assert count == 1


def test_chat_messages_read_enforces_membership(mcp_draft_runtime) -> None:
    _grant_chat_permissions(mcp_draft_runtime)
    grant = _grant(mcp_draft_runtime)
    response = _call(
        mcp_draft_runtime,
        grant,
        _jsonrpc(
            "tools/call",
            {"name": "hub_chat_messages_list", "arguments": {"conversation_id": "conv-does-not-exist"}},
        ),
    )
    payload = _tool_result_payload(response)
    # A conversation the user cannot belong to must not yield messages.
    items = (payload.get("data") or {}).get("items")
    assert not items, f"membership leak: {items}"

def test_chat_forward_draft_confirm_branches_to_forward_message(mcp_draft_runtime) -> None:
    """A draft carrying forward_message_id must execute through the chat
    forward path — the forwarded copy lands in the target conversation."""
    _grant_chat_permissions(mcp_draft_runtime)
    grant = _grant(mcp_draft_runtime)

    # Seed a real message from 42 to 7 through the confirmed-draft path.
    payload = _create_chat_draft(mcp_draft_runtime, grant, peer_user_id=7)
    card = (payload.get("data") or {})["action_card"]
    from backend.ai_chat.action_cards import confirm_action

    owner = SimpleNamespace(**{**mcp_draft_runtime.raw_users[42], "id": 42})
    confirmed = confirm_action(action_id=str(card["id"]), current_user=owner)
    source_message = (confirmed.get("result") or {}).get("message") or {}
    source_message_id = str(source_message.get("id") or "")
    assert source_message_id, f"no source message id: {confirmed}"

    # Forward it into the direct conversation with the admin (user 5).
    fwd_payload = _create_chat_draft(
        mcp_draft_runtime, grant, peer_user_id=5, forward_message_id=source_message_id
    )
    fwd_card = (fwd_payload.get("data") or {}).get("action_card")
    assert isinstance(fwd_card, dict), f"no forward card: {list((fwd_payload.get('data') or {}))}"
    assert (fwd_card.get("preview") or {}).get("title") == "Пересылка сообщения"

    fwd_confirmed = confirm_action(action_id=str(fwd_card["id"]), current_user=owner)
    assert fwd_confirmed.get("status") in {"confirmed", "executing"}, f"forward confirm failed: {fwd_confirmed}"
    fwd_result = fwd_confirmed.get("result") or {}
    assert fwd_result.get("success") is True, f"forward failed: {fwd_confirmed}"

    # The forwarded copy is readable in the target conversation and marked as a forward.
    target_conversation = str((fwd_result.get("message") or {}).get("conversation_id") or "")
    assert target_conversation
    from backend.chat.service import chat_service

    history = chat_service.get_messages(current_user_id=42, conversation_id=target_conversation, limit=10)
    forwarded = [
        item for item in (history.get("items") or [])
        if str((item.get("forward_preview") or {}).get("id") or "") == source_message_id
    ]
    assert forwarded, f"no forwarded copy in target: {history.get('items')}"

# ---------------------------------------------------------------------------
# task update drafts (P4)
# ---------------------------------------------------------------------------


def test_task_update_draft_confirm_applies_changes_once(mcp_draft_runtime) -> None:
    grant = _grant(mcp_draft_runtime)

    # Seed through the real confirmed create-draft pipeline, then locate the task.
    seed_payload = _create_task_draft(mcp_draft_runtime, grant)
    seed_card = (seed_payload.get("data") or {})["action_card"]
    from backend.ai_chat.action_cards import confirm_action

    owner = SimpleNamespace(**{**mcp_draft_runtime.raw_users[42], "id": 42})
    seeded = confirm_action(action_id=str(seed_card["id"]), current_user=owner)
    assert seeded.get("status") in {"confirmed", "executing"}, f"seed confirm failed: {seeded}"
    found = mcp_draft_runtime.hub_service.list_tasks(user_id=5, scope="all", allow_all_scope=True, q="инвентаризации")
    seed_items = [item for item in (found.get("items") or []) if "инвентаризации" in str(item.get("title") or "")]
    assert len(seed_items) == 1, f"seed task missing: {found.get('items')}"
    task_id = str(seed_items[0].get("id"))
    real_hub_service = mcp_draft_runtime.hub_service

    response = _call(
        mcp_draft_runtime,
        grant,
        _jsonrpc(
            "tools/call",
            {
                "name": "hub_office_action_task_update_draft",
                "arguments": {"task_id": task_id, "due_at": "2026-12-31", "priority": "high"},
            },
            msg_id=next(_chat_draft_id_seq),
        ),
    )
    payload = _tool_result_payload(response)
    card = (payload.get("data") or {}).get("action_card")
    assert isinstance(card, dict), f"no update card: {list((payload.get('data') or {}))}"
    assert card.get("status") == "pending"
    # Nothing applied before confirmation.
    before = real_hub_service.get_task(task_id, user_id=42, is_admin=False)
    assert str(before.get("priority") or "normal") == "normal"

    from backend.ai_chat.action_cards import confirm_action

    owner = SimpleNamespace(**{**mcp_draft_runtime.raw_users[42], "id": 42})
    confirmed = confirm_action(action_id=str(card["id"]), current_user=owner)
    assert confirmed.get("status") in {"confirmed", "executing"}, f"update confirm failed: {confirmed}"
    result = confirmed.get("result") or {}
    assert result.get("success") is True, f"update failed: {confirmed}"
    assert sorted(result.get("updated_fields") or []) == ["due_at", "priority"]

    after = real_hub_service.get_task(task_id, user_id=42, is_admin=False)
    assert "2026-12-31" in str(after.get("due_at") or "")
    assert str(after.get("priority")) == "high"

    # Replay: second confirm does not re-apply.
    again = confirm_action(action_id=str(card["id"]), current_user=owner)
    assert again.get("status") != "pending"


def test_task_update_draft_requires_real_change_and_real_task(mcp_draft_runtime) -> None:
    grant = _grant(mcp_draft_runtime)
    # No editable field at all -> schema-level rejection, no card.
    response = _call(
        mcp_draft_runtime,
        grant,
        _jsonrpc(
            "tools/call",
            {"name": "hub_office_action_task_update_draft", "arguments": {"task_id": "1"}},
            msg_id=next(_chat_draft_id_seq),
        ),
    )
    # Schema-level rejection is a protocol error — either way no card can exist.
    body = response.json()
    if "error" not in body:
        payload = _tool_result_payload(response)
        assert not (payload.get("data") or {}).get("action_card")

    # Unknown task -> fail closed.
    response = _call(
        mcp_draft_runtime,
        grant,
        _jsonrpc(
            "tools/call",
            {
                "name": "hub_office_action_task_update_draft",
                "arguments": {"task_id": "task-does-not-exist", "priority": "high"},
            },
            msg_id=next(_chat_draft_id_seq),
        ),
    )
    payload = _tool_result_payload(response)
    assert not (payload.get("data") or {}).get("action_card")

# ---------------------------------------------------------------------------
# artifact references in drafts (P5)
# ---------------------------------------------------------------------------


def _upload_file_to_conversation(*, user_id: int, conversation_id: str, file_name: str, content: bytes) -> dict:
    """Drop a real file message into a conversation through the chat service."""
    import io as _io

    from fastapi import UploadFile
    from backend.chat.service import chat_service

    upload = UploadFile(filename=file_name, file=_io.BytesIO(content), headers={"content-type": "application/octet-stream"})
    try:
        return chat_service.send_files(
            current_user_id=int(user_id),
            conversation_id=conversation_id,
            body="",
            uploads=[upload],
        )
    finally:
        try:
            upload.file.close()
        except Exception:
            pass


def _assistant_conversation_id(runtime, card: dict) -> str:
    return str(card.get("conversation_id") or "")


def test_chat_draft_with_chat_attachment_confirm_delivers_file(mcp_draft_runtime) -> None:
    """End-to-end: a file dropped into the assistant conversation is attached
    to an outbound chat message by opaque reference, never by bytes."""
    _grant_chat_permissions(mcp_draft_runtime)
    grant = _grant(mcp_draft_runtime)

    # Establish the assistant conversation by creating any draft first.
    seed = _create_chat_draft(mcp_draft_runtime, grant, peer_user_id=7)
    seed_card = (seed.get("data") or {})["action_card"]
    assistant_conv = _assistant_conversation_id(mcp_draft_runtime, seed_card)
    assert assistant_conv

    # The employee drops a file into that same conversation.
    upload_message = _upload_file_to_conversation(
        user_id=42, conversation_id=assistant_conv, file_name="inventar.xlsx", content=b"XLSX-BYTES-1"
    )
    attachments = upload_message.get("attachments") or []
    assert attachments, f"upload produced no attachments: {list(upload_message)}"
    ref = {
        "source": "chat_attachment",
        "message_id": str(upload_message.get("id")),
        "attachment_id": str(attachments[0].get("attachment_id") or attachments[0].get("id")),
    }

    # Draft the outbound message carrying the opaque reference.
    payload = _create_chat_draft(mcp_draft_runtime, grant, peer_user_id=5, attachment_refs=[ref])
    card = (payload.get("data") or {}).get("action_card")
    assert isinstance(card, dict), f"no card with attachment ref: {list((payload.get('data') or {}))}"
    preview = card.get("preview") or {}
    assert int(preview.get("attachment_count") or 0) == 1

    from backend.ai_chat.action_cards import confirm_action

    owner = SimpleNamespace(**{**mcp_draft_runtime.raw_users[42], "id": 42})
    confirmed = confirm_action(action_id=str(card["id"]), current_user=owner)
    assert confirmed.get("status") in {"confirmed", "executing"}, f"confirm failed: {confirmed}"
    result = confirmed.get("result") or {}
    assert result.get("success") is True, f"send with attachment failed: {confirmed}"

    # The target conversation carries the file attachment.
    target_conversation = str((result.get("message") or {}).get("conversation_id") or "")
    from backend.chat.service import chat_service

    history = chat_service.get_messages(current_user_id=42, conversation_id=target_conversation, limit=5)
    file_messages = [
        item for item in (history.get("items") or [])
        if (item.get("attachments") or [])
    ]
    assert file_messages, f"no file message in target: {history.get('items')}"
    names = [
        str(att.get("file_name") or att.get("name") or "")
        for att in (file_messages[0].get("attachments") or [])
    ]
    assert any("inventar" in name for name in names), f"file name lost: {names}"


def test_chat_draft_attachment_from_foreign_conversation_fails_closed(mcp_draft_runtime) -> None:
    """An attachment reference pointing at another conversation's file must
    not resolve at confirm time — the binding is conversation-scoped."""
    _grant_chat_permissions(mcp_draft_runtime)
    grant = _grant(mcp_draft_runtime)

    # A file lands in the direct conversation with user 7 (NOT the assistant conv).
    seed = _create_chat_draft(mcp_draft_runtime, grant, peer_user_id=7)
    seed_card = (seed.get("data") or {})["action_card"]
    from backend.ai_chat.action_cards import confirm_action

    owner = SimpleNamespace(**{**mcp_draft_runtime.raw_users[42], "id": 42})
    seeded = confirm_action(action_id=str(seed_card["id"]), current_user=owner)
    direct_conv = str((seeded.get("result") or {}).get("message", {}).get("conversation_id") or "")
    assert direct_conv
    foreign_upload = _upload_file_to_conversation(
        user_id=42, conversation_id=direct_conv, file_name="secret.docx", content=b"SECRET"
    )
    foreign_atts = foreign_upload.get("attachments") or []
    ref = {
        "source": "chat_attachment",
        "message_id": str(foreign_upload.get("id")),
        "attachment_id": str(foreign_atts[0].get("attachment_id") or foreign_atts[0].get("id")),
    }

    payload = _create_chat_draft(mcp_draft_runtime, grant, peer_user_id=5, attachment_refs=[ref])
    card = (payload.get("data") or {}).get("action_card")
    assert isinstance(card, dict), f"no card: {list((payload.get('data') or {}))}"
    confirmed = confirm_action(action_id=str(card["id"]), current_user=owner)
    result = confirmed.get("result") or {}
    # Execution must fail rather than silently send without the file or leak it.
    assert result.get("success") is not True or not (result.get("message") or {}).get("attachments"),         f"foreign attachment leak: {confirmed}"


def test_chat_draft_with_generated_file_spec_materializes_at_confirm(mcp_draft_runtime) -> None:
    _grant_chat_permissions(mcp_draft_runtime)
    grant = _grant(mcp_draft_runtime)
    spec = {
        "format": "csv",
        "file_name": "otchet.csv",
        "rows": [["name", "serial"], ["printer", "SN-1"]],
    }
    payload = _create_chat_draft(mcp_draft_runtime, grant, peer_user_id=5, generated_file_specs=[spec])
    card = (payload.get("data") or {}).get("action_card")
    assert isinstance(card, dict), f"no card: {list((payload.get('data') or {}))}"
    assert int((card.get("preview") or {}).get("attachment_count") or 0) == 1

    from backend.ai_chat.action_cards import confirm_action

    owner = SimpleNamespace(**{**mcp_draft_runtime.raw_users[42], "id": 42})
    confirmed = confirm_action(action_id=str(card["id"]), current_user=owner)
    result = confirmed.get("result") or {}
    assert result.get("success") is True, f"generated-file send failed: {confirmed}"
    target_conversation = str((result.get("message") or {}).get("conversation_id") or "")
    from backend.chat.service import chat_service

    history = chat_service.get_messages(current_user_id=42, conversation_id=target_conversation, limit=5)
    names = [
        str(att.get("file_name") or att.get("name") or "")
        for item in (history.get("items") or [])
        for att in (item.get("attachments") or [])
    ]
    assert any("otchet" in name for name in names), f"generated file missing: {names}"


def test_mail_draft_with_my_file_ref_resolves_through_owner_checks(mcp_draft_runtime, monkeypatch) -> None:
    """my_file refs in mail drafts resolve through the same owner/antivirus/
    expiry loader the chat delivery path uses — verified here at the wiring
    boundary with the loader's contract enforced by its own tests."""
    import backend.ai_chat.action_cards as action_cards_module
    from backend.services.my_files_service import MyFilesService

    class _Payload:
        file_name = "spravka.pdf"
        media_type = "application/pdf"
        download_size_bytes = 5

    monkeypatch.setattr(
        "backend.ai_chat.tools.self_service.load_my_file_for_delivery",
        lambda *, file_id, user_id: _Payload() if file_id == "mf-1" and int(user_id) == 42 else (_ for _ in ()).throw(PermissionError("not owner")),
    )
    monkeypatch.setattr(MyFilesService, "_read_payload_bytes", staticmethod(lambda payload: b"PDF-BYTES"))
    sent = []
    monkeypatch.setattr(
        action_cards_module.mail_service,
        "send_message",
        lambda **kwargs: sent.append(kwargs) or {"ok": True, "message_id": "sent-1"},
    )

    grant = _grant(mcp_draft_runtime)
    response = _call(
        mcp_draft_runtime,
        grant,
        _jsonrpc(
            "tools/call",
            {
                "name": "hub_office_action_mail_send_draft",
                "arguments": {
                    "to": ["chief@example.test"],
                    "subject": "Справка",
                    "body": "<p>Во вложении.</p>",
                    "attachment_refs": [{"source": "my_file", "file_id": "mf-1"}],
                },
            },
            msg_id=next(_chat_draft_id_seq),
        ),
    )
    payload = _tool_result_payload(response)
    card = (payload.get("data") or {}).get("action_card")
    assert isinstance(card, dict), f"no card: {list((payload.get('data') or {}))}"

    from backend.ai_chat.action_cards import confirm_action

    owner = SimpleNamespace(**{**mcp_draft_runtime.raw_users[42], "id": 42})
    confirmed = confirm_action(action_id=str(card["id"]), current_user=owner)
    assert confirmed.get("status") in {"confirmed", "executing"}, f"confirm failed: {confirmed}"
    assert len(sent) == 1
    attachments = sent[0].get("attachments") or []
    assert len(attachments) == 1
    assert attachments[0][0] == "spravka.pdf"
    assert attachments[0][1] == b"PDF-BYTES"

# ---------------------------------------------------------------------------
# IT Invent draft exposure (P6)
# ---------------------------------------------------------------------------

_ITINVENT_WRITE_PERMS = ("database.write", "chat.write", "tasks.read", "tasks.create")


def _grant_itinvent_write_permissions(runtime) -> None:
    runtime.raw_user["custom_permissions"] = sorted(
        set(runtime.raw_user.get("custom_permissions") or []) | set(_ITINVENT_WRITE_PERMS)
    )
    runtime.raw_user["use_custom_permissions"] = True


def _tools_list_names(runtime, grant) -> list[str]:
    response = _call(runtime, grant, _jsonrpc("tools/list", msg_id=next(_chat_draft_id_seq)))
    return [tool["name"] for tool in response.json()["result"]["tools"]]


def test_itinvent_drafts_hidden_without_database_write(mcp_draft_runtime) -> None:
    """Exposure allowlisting never widens permissions: without database.write
    the inventory draft tools must not even appear on the wire."""
    grant = _grant(mcp_draft_runtime)
    names = _tools_list_names(mcp_draft_runtime, grant)
    assert not any("itinvent_action" in name for name in names), [n for n in names if "itinvent_action" in n]


def test_itinvent_drafts_visible_with_database_write(mcp_draft_runtime) -> None:
    _grant_itinvent_write_permissions(mcp_draft_runtime)
    grant = _grant(mcp_draft_runtime)
    names = _tools_list_names(mcp_draft_runtime, grant)
    assert "hub_itinvent_action_transfer_draft" in names
    assert "hub_itinvent_action_status_change_draft" in names


def test_itinvent_transfer_draft_binds_canonical_conversation(mcp_draft_runtime, monkeypatch) -> None:
    """A transfer draft created through MCP persists a card in the employee's
    canonical assistant conversation — never in the synthetic mcp-<jti> context —
    and nothing touches the inventory database."""
    _grant_itinvent_write_permissions(mcp_draft_runtime)
    grant = _grant(mcp_draft_runtime)

    captured: dict = {}

    def fake_build_transfer_draft(*, conversation_id, run_id, requester_user_id, database_id, payload):
        captured.update(
            conversation_id=conversation_id,
            requester_user_id=int(requester_user_id),
            database_id=database_id,
            payload=dict(payload or {}),
        )
        return {"id": "pa-transfer-1", "action_type": "itinvent.transfer", "conversation_id": conversation_id}

    monkeypatch.setattr("backend.ai_chat.action_cards.build_transfer_draft", fake_build_transfer_draft)

    response = _call(
        mcp_draft_runtime,
        grant,
        _jsonrpc(
            "tools/call",
            {
                "name": "hub_itinvent_action_transfer_draft",
                "arguments": {"inv_nos": ["000123"], "new_employee": "Иванов Иван"},
            },
            msg_id=next(_chat_draft_id_seq),
        ),
    )
    payload = _tool_result_payload(response)
    data = payload.get("data") or {}
    card = data.get("action_card")
    assert isinstance(card, dict), f"no card in result: {list(data)}"
    assert captured.get("requester_user_id") == 42
    conversation_id = str(captured.get("conversation_id") or "")
    assert conversation_id, "draft creation did not receive a conversation id"
    assert not conversation_id.startswith("mcp-"), f"draft bound to synthetic context: {conversation_id}"


def test_itinvent_transfer_draft_denied_without_permission_even_when_called(mcp_draft_runtime) -> None:
    """Direct tools/call without database.write is refused at the per-call
    permission gate — exposure never bypasses user_can_use_tool."""
    grant = _grant(mcp_draft_runtime)
    response = _call(
        mcp_draft_runtime,
        grant,
        _jsonrpc(
            "tools/call",
            {
                "name": "hub_itinvent_action_transfer_draft",
                "arguments": {"inv_nos": ["000123"], "new_employee": "Иванов Иван"},
            },
            msg_id=next(_chat_draft_id_seq),
        ),
    )
    payload = _tool_result_payload(response)
    error_text = json.dumps(payload, ensure_ascii=False)
    assert "action_card" not in error_text
    assert payload.get("isError") is True or "error" in {k.lower() for k in payload}, payload


def test_itinvent_transfer_draft_schema_rejects_empty_inv_nos(mcp_draft_runtime) -> None:
    """Fail-closed schema validation: a transfer without equipment selectors
    is a JSON-RPC params error, never a draft."""
    _grant_itinvent_write_permissions(mcp_draft_runtime)
    grant = _grant(mcp_draft_runtime)
    response = _call(
        mcp_draft_runtime,
        grant,
        _jsonrpc(
            "tools/call",
            {"name": "hub_itinvent_action_transfer_draft", "arguments": {"inv_nos": [], "new_employee": "Иванов Иван"}},
            msg_id=next(_chat_draft_id_seq),
        ),
    )
    body = response.json()
    if "error" in body:
        assert body["error"]["code"] == -32602, body["error"]
    else:
        payload = _tool_result_payload(body)
        assert payload.get("isError") is True or "action_card" not in json.dumps(payload)
