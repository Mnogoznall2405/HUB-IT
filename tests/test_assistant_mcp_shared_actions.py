"""Shared-actions (v4) scope: draft-only business actions through the shared runtime.

Verifies the v4 contract end-to-end against real sqlite app/chat storage:

- exposure: the v4 payload adds the operator-allowlisted act drafts, personal memory
  writes and the v4-only Hub chat card — each behind its own server-side gate;
- fail-closed: mixed shared flags, a killed operator gate or a lost permission
  triplet empty the exposure and refuse every call;
- no upgrade: v2/v3 payloads never gain the v4 surface even with every flag on;
- execution is draft-only: mail/task/chat calls materialize real pending portal
  cards correlated under the generation-zero shared prefix, nothing is ever sent;
- cross-login visibility: concurrent logins of the same employee see each other's
  cards of the exact OpenCode tab; wrong tab/account or a killed gate hides them;
- confirm recheck: a shared card cannot confirm once the operator gate is revoked.
"""
from __future__ import annotations

import importlib
import json
import re
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from hashlib import sha256 as _sha256
from types import SimpleNamespace
from unittest.mock import AsyncMock as _AsyncMock
from unittest.mock import Mock as _Mock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import select

import backend.assistant_gateway.mcp as assistant_mcp  # noqa: E402
from backend.ai_chat import action_inbox  # noqa: E402
from backend.api import deps
from backend.api.v1 import chat as chat_api
from backend.ai_chat.mail_reply import mail_source_ref
from backend.assistant_gateway.grants import assistant_binding_id, assistant_session_generation
from backend.appdb.db import app_session  # noqa: E402
from backend.appdb.models import AppAiPendingAction  # noqa: E402
from backend.chat.db import chat_session  # noqa: E402
from backend.chat.models import ChatMessage  # noqa: E402

from test_assistant_mcp_act_draft import (  # noqa: E402
    TASK_DRAFT,
    MAIL_DRAFT,
    MI_PERMS,
    act_runtime,  # noqa: F401  (fixture)
    task_directory,  # noqa: F401  (fixture)
    _attach_body,
    _attach_client,
    _claims,
    _portal_user,
    _send_with_attachment,
    _stage_saved_file,
    _strip_viewer_baseline,
    _user,
    _mail_user,
    _task_args,
    _payload,
)

CHAT_DRAFT = "chat.action.message_send_draft"
TRIPLET = ["chat.read", "chat.ai.use", "chat.ai.sandbox"]
TAB_A = "ses_" + "a" * 26
TAB_B = "ses_" + "b" * 26


@pytest.fixture
def v4_gate(monkeypatch):
    monkeypatch.setenv("HUB_SHARED_OPENCODE_ACTIONS", "1")
    return True


def _v4_user(user_id: int = 99, extra_permissions=()):
    user = _user(user_id)
    permissions = list(dict.fromkeys(TRIPLET + list(user.permissions) + list(extra_permissions)))
    user.permissions = user.custom_permissions = permissions
    return user


def _v4_payload(user) -> dict:
    return assistant_mcp._user_payload(user, shared_actions=True)


def _mail_args() -> dict:
    return {"to": ["recipient@example.org"], "subject": "Draft subject", "body": "Synthetic draft body for the shared actions tests."}


def _refused_or_error(call):
    """Shared-scope refusals surface either as the opaque JsonRpc failure or an
    error result — both are the same fail-closed contract, never a created draft."""
    try:
        result = call()
    except assistant_mcp._JsonRpcFailure:
        return True
    return bool(result.get("isError"))


def _meta(tab: str = TAB_A) -> dict:
    return {"ai.opencode/sessionID": tab}


def _v4_call(tool_id: str, arguments: dict, user, *, tab: str | None = TAB_A):
    """Direct call through the sync MCP path; the opaque shared-scope JsonRpc
    refusal is normalized to the same error shape the wire would carry."""
    params = {"name": assistant_mcp.mcp_tool_name(tool_id), "arguments": arguments}
    if tab is not None:
        params["_meta"] = _meta(tab)
    try:
        return assistant_mcp._handle_tools_call(
            claims=_claims(int(user.id)),
            user=user,
            user_payload=_v4_payload(user),
            params=params,
        )
    except assistant_mcp._JsonRpcFailure:
        return {"isError": True, "content": [{"text": "refused"}]}


# --- exposure and fail-closed gates ------------------------------------------


def test_v4_exposure_adds_chat_and_act_drafts(act_runtime, v4_gate):
    user = _v4_user(extra_permissions=["chat.write"])
    exposed = assistant_mcp._exposed_tool_ids_for_user(_v4_payload(user))
    assert CHAT_DRAFT in exposed
    assert TASK_DRAFT in exposed
    # No mail.access on this user: the structured mail tool stays dark.
    assert MAIL_DRAFT not in exposed
    # Genuine reads of the shared surface stay available.
    assert any(assistant_mcp.tool_effect(tool_id) == assistant_mcp.TOOL_EFFECT_READ for tool_id in exposed)
    listing = assistant_mcp._handle_tools_list(_v4_payload(user))
    entries = {entry["name"]: entry for entry in listing["tools"]}
    wire = assistant_mcp.mcp_tool_name(CHAT_DRAFT)
    assert wire in entries
    schema = entries[wire]["inputSchema"]
    # The model can never supply replacement/attachment/generated-file references.
    assert "replace_action_id" not in schema.get("properties", {})
    assert "attachment_refs" not in schema.get("properties", {})
    assert "generated_file_specs" not in schema.get("properties", {})
    assert "NOT executed by this call" in entries[wire]["description"]


def test_v4_mixed_flags_fail_closed(act_runtime, v4_gate):
    user = _v4_user(extra_permissions=["chat.write"])
    payload = _v4_payload(user)
    payload["_shared_read_only"] = True
    assert assistant_mcp._exposed_tool_ids_for_user(payload) == []
    refused = _refused_or_error(lambda: assistant_mcp._handle_tools_call(
        claims=_claims(), user=user, user_payload=payload,
        params={"name": assistant_mcp.mcp_tool_name(TASK_DRAFT), "arguments": _task_args(), "_meta": _meta()},
    ))
    assert refused
    with app_session(act_runtime.url) as db:
        assert db.execute(select(AppAiPendingAction)).scalars().first() is None


def test_v4_killed_operator_gate_fail_closed(act_runtime, monkeypatch):
    monkeypatch.delenv("HUB_SHARED_OPENCODE_ACTIONS", raising=False)
    user = _v4_user(extra_permissions=["chat.write"])
    assert assistant_mcp._exposed_tool_ids_for_user(_v4_payload(user)) == []
    result = _v4_call(TASK_DRAFT, _task_args(), user)
    assert result.get("isError") is True
    with app_session(act_runtime.url) as db:
        assert db.execute(select(AppAiPendingAction)).scalars().first() is None


def test_v4_lost_permission_triplet_fail_closed(act_runtime, v4_gate):
    user = _v4_user(extra_permissions=["chat.write"])
    user.permissions = user.custom_permissions = [p for p in user.permissions if p != "chat.read"]
    assert assistant_mcp._exposed_tool_ids_for_user(_v4_payload(user)) == []
    result = _v4_call(TASK_DRAFT, _task_args(), user)
    assert result.get("isError") is True


def test_v2_and_v3_never_gain_the_actions_surface(act_runtime, v4_gate, monkeypatch):
    monkeypatch.setenv("MCP_ACT_MAIL_INTENT_ENABLED", "1")
    monkeypatch.setenv("MCP_ACT_MAIL_SEND_DRAFT_ENABLED", "1")
    user = _v4_user(extra_permissions=["chat.write", "mail.access"])
    for kwargs in ({"shared_read_only": True}, {"shared_drafts": True}):
        payload = assistant_mcp._user_payload(user, **kwargs)
        exposed = assistant_mcp._exposed_tool_ids_for_user(payload)
        assert CHAT_DRAFT not in exposed, kwargs
        assert MAIL_DRAFT not in exposed, kwargs
        refused = _refused_or_error(lambda: assistant_mcp._handle_tools_call(
            claims=_claims(), user=user, user_payload=payload,
            params={"name": assistant_mcp.mcp_tool_name(CHAT_DRAFT),
                    "arguments": {"peer_user_id": 5, "text": "hello"}, "_meta": _meta()},
        ))
        assert refused, kwargs


# --- execution is draft-only under the shared prefix --------------------------


def test_v4_nonread_requires_exact_opencode_session_meta(act_runtime, v4_gate, task_directory):
    user = _v4_user(extra_permissions=["chat.write"])
    for tab in (None, "not-a-session", "ses_short"):
        result = _v4_call(TASK_DRAFT, _task_args(), user, tab=tab)
        assert result.get("isError") is True, tab
    with app_session(act_runtime.url) as db:
        assert db.execute(select(AppAiPendingAction)).scalars().first() is None
    result = _v4_call(TASK_DRAFT, _task_args(), user, tab=TAB_A)
    assert not result.get("isError"), result


def test_v4_task_draft_creates_pending_card_under_shared_prefix(act_runtime, v4_gate, task_directory):
    user = _v4_user(extra_permissions=["chat.write"])
    result = _v4_call(TASK_DRAFT, _task_args(), user)
    assert not result.get("isError"), result
    card = _payload(result)["data"]["action_card"]
    assert card["action_type"] == "office.task.create"
    assert card["status"] == "pending"
    assert card["confirm_required"] is True
    with app_session(act_runtime.url) as db:
        row = db.get(AppAiPendingAction, card["pending_action_id"])
        assert row is not None and row.status == "pending"
        assert row.run_id.startswith("mcpact-0-t"), row.run_id
        assert row.conversation_id == "agent-conv"
    with chat_session() as db:
        message = db.get(ChatMessage, card["surface_message_id"])
        assert message is not None


def test_v4_mail_draft_creates_pending_card_and_never_sends(act_runtime, v4_gate, monkeypatch):
    monkeypatch.setenv("MCP_ACT_MAIL_INTENT_ENABLED", "1")
    monkeypatch.setenv("MCP_ACT_MAIL_SEND_DRAFT_ENABLED", "1")
    monkeypatch.setattr(
        "backend.ai_chat.action_cards.mail_service.send_message",
        lambda **kw: pytest.fail("a draft confirmation path must never send here"),
    )
    user = _mail_user()
    user.permissions = user.custom_permissions = list(dict.fromkeys(TRIPLET + user.permissions + ["chat.write"]))
    result = _v4_call(MAIL_DRAFT, _mail_args(), user)
    assert not result.get("isError"), result
    data = _payload(result)["data"]
    card = data["action_card"]
    assert card["action_type"] == "office.mail.send"
    assert card["status"] == "pending"
    wire = json.dumps(data, ensure_ascii=False)
    assert _mail_args()["to"][0] not in wire
    with app_session(act_runtime.url) as db:
        row = db.get(AppAiPendingAction, card["pending_action_id"])
        assert row is not None and row.status == "pending"
        assert row.run_id.startswith("mcpact-0-t"), row.run_id


def test_v4_mail_draft_never_listed_without_mail_permission(act_runtime, v4_gate, monkeypatch):
    monkeypatch.setenv("MCP_ACT_MAIL_INTENT_ENABLED", "1")
    monkeypatch.setenv("MCP_ACT_MAIL_SEND_DRAFT_ENABLED", "1")
    user = _v4_user(extra_permissions=["chat.write"])  # no mail.access
    assert MAIL_DRAFT not in assistant_mcp._exposed_tool_ids_for_user(_v4_payload(user))
    result = _v4_call(MAIL_DRAFT, _mail_args(), user)
    assert result.get("isError") is True
    with app_session(act_runtime.url) as db:
        assert db.execute(select(AppAiPendingAction)).scalars().first() is None


def test_v4_chat_draft_creates_pending_card_minimized(act_runtime, v4_gate):
    user = _v4_user(extra_permissions=["chat.write"])
    result = _v4_call(CHAT_DRAFT, {"peer_user_id": 5, "text": "Совещание перенесено на 15:00"}, user)
    assert not result.get("isError"), result
    data = _payload(result)["data"]
    card = data["action_card"]
    assert card["action_type"] == "chat.message.send"
    assert card["status"] == "pending"
    assert card["confirm_required"] is True
    assert card["confirm_surface"] == "portal_assistant_chat"
    # Static summary, empty preview: the message text never round-trips the wire.
    wire = json.dumps(data, ensure_ascii=False)
    assert "15:00" not in wire
    assert card["summary"] == "Черновик сообщения"
    assert card["preview"] == {}
    with app_session(act_runtime.url) as db:
        row = db.get(AppAiPendingAction, card["pending_action_id"])
        assert row is not None and row.status == "pending"
        assert row.run_id.startswith("mcpact-0-t"), row.run_id


def test_v4_chat_draft_recipient_validated(act_runtime, v4_gate):
    user = _v4_user(extra_permissions=["chat.write"])
    # No selector at all: schema validation refuses before any card exists.
    result = _v4_call(CHAT_DRAFT, {"text": "hello"}, user)
    assert result.get("isError") is True
    with app_session(act_runtime.url) as db:
        assert db.execute(select(AppAiPendingAction)).scalars().first() is None


def test_v4_communication_cards_refuse_model_supplied_replacement_or_attachments(act_runtime, v4_gate):
    user = _v4_user(extra_permissions=["chat.write"])
    for key in ("replace_action_id", "attachment_refs", "generated_file_specs"):
        value = "x" if key == "replace_action_id" else [{"id": 1}]
        result = _v4_call(CHAT_DRAFT, {"peer_user_id": 5, "text": "hi", key: value}, user)
        assert result.get("isError") is True, key
    with app_session(act_runtime.url) as db:
        assert db.execute(select(AppAiPendingAction)).scalars().first() is None


# --- cross-login visibility of shared cards -----------------------------------


def _desktop_app(user, session_id):
    app = FastAPI()
    app.include_router(chat_api.router, prefix="/api/v1/chat")
    app.dependency_overrides[deps.get_current_user] = lambda: user
    app.dependency_overrides[deps.get_current_session_id] = lambda: session_id
    return app


def test_v4_cross_login_visibility_same_tab_only(act_runtime, v4_gate, task_directory, monkeypatch):
    user = _v4_user(extra_permissions=["chat.write"])
    login_a, login_b = "login-a", "login-b"
    app = _desktop_app(user, login_b)  # the SECOND concurrent login queries the cards
    binding_b = assistant_binding_id(user.id, assistant_session_generation(login_b))
    path = "/api/v1/chat/ai/actions/desktop"
    with TestClient(app) as client:
        card = _payload(_v4_call(TASK_DRAFT, _task_args(), user, tab=TAB_A))["data"]["action_card"]
        # Same employee, other login, exact tab: the shared card is visible.
        reply = client.get(path, params={"binding_id": binding_b, "opencode_session_id": TAB_A})
        assert reply.status_code == 200, reply.text
        assert [item["id"] for item in reply.json()["items"]] == [card["pending_action_id"]]
        # A different OpenCode tab never correlates the card.
        reply = client.get(path, params={"binding_id": binding_b, "opencode_session_id": TAB_B})
        assert reply.json()["items"] == []
        # The employee's own other-login generation never matches the shared prefix by itself.
        assert card["pending_action_id"] not in [
            item["id"] for item in client.get(path, params={"binding_id": binding_b}).json()["items"]
        ]


def test_v4_cross_login_visibility_hidden_for_foreign_account(act_runtime, v4_gate, task_directory):
    from backend.appdb.models import AppAiBot, AppAiBotConversation, AppUser

    user = _v4_user(extra_permissions=["chat.write"])
    card = _payload(_v4_call(TASK_DRAFT, _task_args(), user, tab=TAB_A))["data"]["action_card"]
    stranger = _v4_user(user_id=199, extra_permissions=["chat.write"])
    # The stranger is a real active portal user with their own assistant mapping,
    # so only the requester/binding checks — never a missing row — hide the card.
    with app_session(act_runtime.url) as db:
        if db.get(AppUser, 199) is None:
            db.add(AppUser(id=199, username="stranger", full_name="Stranger", role="viewer", is_active=True,
                           use_custom_permissions=True, custom_permissions_json=json.dumps(stranger.permissions)))
        bot_row = db.execute(select(AppAiBot).where(AppAiBot.slug == "corp-assistant")).scalars().first()
        db.flush()
        if db.execute(select(AppAiBotConversation).where(
            AppAiBotConversation.bot_id == bot_row.id, AppAiBotConversation.user_id == 199,
        )).scalars().first() is None:
            db.add(AppAiBotConversation(bot_id=bot_row.id, user_id=199, conversation_id="stranger-conv"))
        db.flush()
    app = _desktop_app(stranger, "login-x")
    binding = assistant_binding_id(stranger.id, assistant_session_generation("login-x"))
    with TestClient(app) as client:
        reply = client.get("/api/v1/chat/ai/actions/desktop",
                           params={"binding_id": binding, "opencode_session_id": TAB_A})
        assert reply.status_code == 200, reply.text
        assert card["pending_action_id"] not in [item["id"] for item in reply.json()["items"]]


def test_v4_cross_login_visibility_requires_live_gate(act_runtime, task_directory, monkeypatch):
    monkeypatch.setenv("HUB_SHARED_OPENCODE_ACTIONS", "1")
    user = _v4_user(extra_permissions=["chat.write"])
    card = _payload(_v4_call(TASK_DRAFT, _task_args(), user, tab=TAB_A))["data"]["action_card"]
    # The gate dies between creation and viewing: the shared correlation stops.
    monkeypatch.delenv("HUB_SHARED_OPENCODE_ACTIONS", raising=False)
    app = _desktop_app(user, "login-b")
    binding = assistant_binding_id(user.id, assistant_session_generation("login-b"))
    with TestClient(app) as client:
        reply = client.get("/api/v1/chat/ai/actions/desktop",
                           params={"binding_id": binding, "opencode_session_id": TAB_A})
        assert card["pending_action_id"] not in [item["id"] for item in reply.json()["items"]]


# --- confirm recheck for shared cards -----------------------------------------


def test_v4_confirm_refused_once_gate_revoked(act_runtime, v4_gate, task_directory, monkeypatch):
    from backend.ai_chat.action_cards import confirm_action

    user = _v4_user(extra_permissions=["chat.write"])
    card = _payload(_v4_call(TASK_DRAFT, _task_args(), user, tab=TAB_A))["data"]["action_card"]
    monkeypatch.delenv("HUB_SHARED_OPENCODE_ACTIONS", raising=False)
    with pytest.raises(PermissionError):
        confirm_action(action_id=card["pending_action_id"], current_user=user, payload_overrides=None)
    with app_session(act_runtime.url) as db:
        row = db.get(AppAiPendingAction, card["pending_action_id"])
        assert row.status == "pending", "a refused confirm must never consume the card"


def test_v4_chat_card_confirm_refuses_payload_overrides(act_runtime, v4_gate):
    from backend.ai_chat.action_cards import confirm_action

    user = _v4_user(extra_permissions=["chat.write"])
    card = _payload(_v4_call(CHAT_DRAFT, {"peer_user_id": 5, "text": "hello"}, user))["data"]["action_card"]
    with pytest.raises(ValueError):
        confirm_action(action_id=card["pending_action_id"], current_user=user,
                       payload_overrides={"text": "tampered"})
    with app_session(act_runtime.url) as db:
        row = db.get(AppAiPendingAction, card["pending_action_id"])
        assert row.status == "pending"


def test_shared_opencode_mail_request_requires_session():
    from backend.ai_chat.schemas import DesktopMailDraftRequest

    base = dict(
        binding_id="binding", kind="forward", mailbox_id="mb", message_id="m1",
        recipient="x@example.org", body="b",
    )
    from pydantic import ValidationError

    with pytest.raises(ValidationError):
        DesktopMailDraftRequest(**base, shared_opencode=True, opencode_session_id=None)
    request = DesktopMailDraftRequest(**base, shared_opencode=True, opencode_session_id=TAB_A)
    assert request.shared_opencode is True
# --- v4 personal memory drafts: portal-only cards through the real boundary ---

from test_assistant_mcp_act_draft import (  # noqa: E402
    MI_MCP_URL,
    mail_intent_runtime,  # noqa: F401  (fixture)
    saved_doc_runtime,  # noqa: F401  (fixture)
    _mi_call,
    _mi_claims,
    _mi_client,
    _mi_meta,
)

MEMORY_PERMS = TRIPLET + ["permissions.exact", "mail.access", "chat.write", "tasks.create", "tasks.read"]


def _v4_http_runtime(mail_intent_runtime, monkeypatch):
    """Rebind the mail-intent harness to a real signed v4 grant with the exact
    permission set; memory enabled at the module flag exactly like the user toggle."""
    from backend.assistant_gateway.grants import shared_action_grant
    from backend.appdb.models import AppUser

    monkeypatch.setenv("HUB_SHARED_OPENCODE_ACTIONS", "1")
    monkeypatch.setattr("backend.ai_chat.memory.AI_PERSONAL_MEMORY_ENABLED", True)
    with app_session(mail_intent_runtime.saved.act.url) as db:
        row = db.get(AppUser, 99)
        row.use_custom_permissions = True
        row.custom_permissions_json = json.dumps(MEMORY_PERMS)
        db.flush()
    mail_intent_runtime.token = shared_action_grant(_mi_claims(mail_intent_runtime))
    return mail_intent_runtime


def _memory_save_call(client, runtime, content="Prefer concise responses", **kwargs):
    return _mi_call(client, runtime, {"content": content}, meta=_mi_meta(), tool="hub_memory_save", **kwargs)


def _card_of(reply):
    assert reply.status_code == 200, reply.text
    result = reply.json().get("result") or {}
    assert result.get("isError") is not True, reply.text
    return _payload(result)["data"]["action_card"]


def _notes(runtime, user_id=99):
    with app_session(runtime.saved.act.url) as db:
        from backend.appdb.models import AppAiUserMemory

        return db.execute(
            select(AppAiUserMemory).where(AppAiUserMemory.user_id == user_id)
        ).scalars().all()


def test_v4_http_tools_list_includes_memory_mail_task_chat(mail_intent_runtime, monkeypatch):
    runtime = _v4_http_runtime(mail_intent_runtime, monkeypatch)
    client = _mi_client()
    reply = client.post(
        MI_MCP_URL,
        json={"jsonrpc": "2.0", "id": "list-1", "method": "tools/list", "params": {}},
        headers=[("Authorization", f"Bearer {runtime.token}")],
    )
    assert reply.status_code == 200, reply.text
    tools = reply.json()["result"]["tools"]
    names = [tool["name"] for tool in tools]
    assert "hub_memory_save" in names
    assert "hub_memory_forget" in names
    assert "hub_memory_list" in names
    assert "hub_chat_action_message_send_draft" in names
    assert "hub_office_action_mail_send_draft" in names
    assert "hub_office_action_task_create_draft" in names
    assert "hub_assistant_card_status" in names
    entry = [tool for tool in tools if tool["name"] == "hub_assistant_card_status"][0]
    assert entry["annotations"]["readOnlyHint"] is True
    assert set(entry["inputSchema"].get("properties", {})) == {"pending_action_id"}
    assert {"hub_office_action_mail_reply_draft", "hub_office_action_mail_forward_draft"} <= set(names)
    forget = next(tool for tool in tools if tool["name"] == "hub_memory_forget")
    # Exact-id deletion only: the fuzzy text match is not even in the schema.
    assert forget["inputSchema"].get("required") == ["memory_id"]
    assert set(forget["inputSchema"].get("properties") or {}) == {"memory_id"}
    save = next(tool for tool in tools if tool["name"] == "hub_memory_save")
    assert "portal" in save["description"] or "card" in save["description"].lower()


def test_v4_memory_save_card_lifecycle(mail_intent_runtime, monkeypatch):
    runtime = _v4_http_runtime(mail_intent_runtime, monkeypatch)
    client = _mi_client()
    reply = _memory_save_call(client, runtime)
    card = _card_of(reply)
    assert card["action_type"] == "memory.save"
    assert card["status"] == "pending"
    # Static wire: the note text never round-trips the tool result.
    wire = json.dumps(reply.json()["result"], ensure_ascii=False)
    assert "concise" not in wire
    with app_session(runtime.saved.act.url) as db:
        row = db.get(AppAiPendingAction, card["pending_action_id"])
        assert row is not None and row.status == "pending"
        assert row.run_id.startswith("mcpact-0-t"), row.run_id
    # Nothing is written before the explicit portal confirmation.
    assert _notes(runtime) == []
    user = _v4_user(extra_permissions=["chat.write", "mail.access"])
    app = _desktop_app(user, "login-portal")
    endpoint = f"/api/v1/chat/ai/actions/{card['pending_action_id']}/confirm"
    with TestClient(app) as portal:
        first = portal.post(endpoint)
        assert first.status_code == 200, first.text
        assert first.json()["status"] == "confirmed"
        notes = _notes(runtime)
        assert len(notes) == 1
        assert notes[0].content == "Prefer concise responses"
        # A replayed confirm never duplicates the note.
        replay = portal.post(endpoint)
        assert replay.status_code == 200, replay.text
        assert len(_notes(runtime)) == 1
    with app_session(runtime.saved.act.url) as db:
        row = db.get(AppAiPendingAction, card["pending_action_id"])
        # Terminal scrub: the note text no longer persists anywhere on the card.
        assert row.payload_json == "{}"
        assert "concise" not in (row.result_json or "")


def test_v4_memory_forget_cancel_changed_and_success(mail_intent_runtime, monkeypatch):
    runtime = _v4_http_runtime(mail_intent_runtime, monkeypatch)
    client = _mi_client()
    from backend.ai_chat import memory_notes

    first = memory_notes.save_note(user_id=99, content="Likes morning standup", category="preference")
    other = memory_notes.save_note(user_id=99, content="Second note stays", category="preference")
    note_id = first["id"]

    def forget_card(target_id):
        reply = _mi_call(client, runtime, {"memory_id": target_id}, meta=_mi_meta(), tool="hub_memory_forget")
        return _card_of(reply)

    user = _v4_user(extra_permissions=["chat.write", "mail.access"])
    app = _desktop_app(user, "login-portal")
    with TestClient(app) as portal:
        # Cancel leaves the note untouched.
        card = forget_card(note_id)
        cancel = portal.post(f"/api/v1/chat/ai/actions/{card['pending_action_id']}/cancel")
        assert cancel.status_code == 200, cancel.text
        assert any(note.id == note_id and note.is_active for note in _notes(runtime))

        # A note edited after the card was pinned fails the digest check.
        card = forget_card(note_id)
        with app_session(runtime.saved.act.url) as db:
            from backend.appdb.models import AppAiUserMemory

            row = db.get(AppAiUserMemory, note_id)
            row.content = "Edited after pinning"
            db.flush()
        confirm = portal.post(f"/api/v1/chat/ai/actions/{card['pending_action_id']}/confirm")
        assert confirm.status_code == 200, confirm.text
        assert confirm.json()["status"] == "failed"
        assert any(note.id == note_id and note.is_active for note in _notes(runtime))

        # A fresh card on unchanged content forgets exactly the owned note.
        card = forget_card(other["id"])
        confirm = portal.post(f"/api/v1/chat/ai/actions/{card['pending_action_id']}/confirm")
        assert confirm.status_code == 200, confirm.text
        assert confirm.json()["status"] == "confirmed", confirm.text
        remaining = _notes(runtime)
        assert not any(note.id == other["id"] and note.is_active for note in remaining)
        assert any(note.id == note_id and note.is_active for note in remaining)

    # A foreign note id never even produces a card.
    stranger_note = memory_notes.save_note(user_id=199, content="not yours", category="preference")
    reply = _mi_call(client, runtime, {"memory_id": stranger_note["id"]}, meta=_mi_meta(), tool="hub_memory_forget")
    assert reply.status_code == 200, reply.text
    assert (reply.json().get("result") or {}).get("isError") is True


def test_v4_memory_denied_when_act_master_off(mail_intent_runtime, monkeypatch):
    runtime = _v4_http_runtime(mail_intent_runtime, monkeypatch)
    monkeypatch.delenv("MCP_ACT_DRAFT_ENABLED", raising=False)
    client = _mi_client()
    reply = _memory_save_call(client, runtime)
    assert reply.status_code == 200, reply.text
    body = reply.json()
    # The fail-closed refusal surfaces either as the opaque JsonRpc failure or an
    # error result — never a created card, never a written note.
    refused = "error" in body or bool((body.get("result") or {}).get("isError"))
    assert refused, reply.text
    with app_session(runtime.saved.act.url) as db:
        assert db.execute(select(AppAiPendingAction)).scalars().first() is None
    assert _notes(runtime) == []


# --- dedupe replay across tabs -------------------------------------------------


def test_v4_same_tab_dedupe_replay_returns_same_card(act_runtime, v4_gate, task_directory):
    user = _v4_user(extra_permissions=["chat.write"])
    first = _v4_call(TASK_DRAFT, _task_args(), user, tab=TAB_A)
    card = _payload(first)["data"]["action_card"]
    retry = _v4_call(TASK_DRAFT, _task_args(), user, tab=TAB_A)
    assert not retry.get("isError"), retry
    replayed = _payload(retry)["data"]["action_card"]
    assert replayed["pending_action_id"] == card["pending_action_id"]
    assert replayed.get("dedupe_replayed") is True
    with app_session(act_runtime.url) as db:
        assert len(db.execute(select(AppAiPendingAction)).scalars().all()) == 1


def test_v4_other_tab_identical_args_never_get_foreign_card(act_runtime, v4_gate, task_directory):
    user = _v4_user(extra_permissions=["chat.write"])
    first = _v4_call(TASK_DRAFT, _task_args(), user, tab=TAB_A)
    card = _payload(first)["data"]["action_card"]
    second = _v4_call(TASK_DRAFT, _task_args(), user, tab=TAB_B)
    # The cross-tab replay degrades to the generic refusal: no foreign card id,
    # no cancellation, no rebind — and no second card either.
    assert second.get("isError") is True
    assert card["pending_action_id"] not in json.dumps(second, ensure_ascii=False)
    with app_session(act_runtime.url) as db:
        rows = db.execute(select(AppAiPendingAction)).scalars().all()
        assert len(rows) == 1
        assert rows[0].status == "pending"
def test_v4_helpdesk_project_route_survives_dark_mail(act_runtime, v4_gate, monkeypatch):
    # Mail flag dark: the mail-free project intake must stay available; only the
    # email-routed intake drops out of the shared exposure.
    monkeypatch.setenv("MCP_ACT_MAIL_SEND_DRAFT_ENABLED", "0")
    monkeypatch.setattr(assistant_mcp, "helpdesk_route", lambda: {"project_id": "qa"})
    user = _v4_user(extra_permissions=["chat.write"])
    exposed = assistant_mcp._exposed_tool_ids_for_user(_v4_payload(user))
    assert assistant_mcp.HELPDESK_TOOL_REQUEST_DRAFT in exposed
    monkeypatch.setattr(assistant_mcp, "helpdesk_route", lambda: {"email": "dispatch@example.org"})
    exposed = assistant_mcp._exposed_tool_ids_for_user(_v4_payload(user))
    assert assistant_mcp.HELPDESK_TOOL_REQUEST_DRAFT not in exposed

# --- shared thread mail (reply/forward) --------------------------------------

THREAD_LOOKUP = {"user_id": 99, "mailbox_id": "work", "message_id": "incoming-1"}
THREAD_REPLY_TO = "support@example.com"
THREAD_RECIPIENT = "reviewer@example.com"
THREAD_ORIGINAL = "Акт согласован. Контакт: info@example.com"
THREAD_CONTENT = b"total=120"


def _thread_mail_mock():
    mail = _Mock(spec_set=["get_message", "forward_attachments", "send_message", "search_contacts"])
    mail.get_message.return_value = {
        "id": THREAD_LOOKUP["message_id"], "mailbox_id": THREAD_LOOKUP["mailbox_id"],
        "sender": "author@example.com", "subject": "Акт №12", "body_text": THREAD_ORIGINAL,
        "compose_context": {"mailbox_email": "actor@example.com", "reply": {"to": [THREAD_REPLY_TO]}},
        "has_attachments": True, "attachments": [{
            "id": "att-1", "name": "act.txt", "content_type": "text/plain",
            "size": len(THREAD_CONTENT), "downloadable": True, "is_inline": False,
        }],
    }
    mail.forward_attachments.return_value = ([{
        "attachment_id": "att-1", "file_name": "act.txt", "mime": "text/plain",
        "size_bytes": len(THREAD_CONTENT), "sha256": _sha256(THREAD_CONTENT).hexdigest(),
    }], [("act.txt", THREAD_CONTENT)])
    mail.send_message.return_value = {"ok": True, "message_id": "outgoing-1"}
    return mail


def _pin_thread_mail(monkeypatch):
    """One mock behind every server seam: no real sending is even possible."""
    mail = _thread_mail_mock()
    monkeypatch.setattr("backend.ai_chat.tools.office.mail_service", mail)
    monkeypatch.setattr("backend.ai_chat.act_surface.mail_service", mail)
    monkeypatch.setattr("backend.ai_chat.action_cards.mail_service", mail)
    return mail


def _thread_read(client, runtime, tab=None):
    meta = _mi_meta() if tab is None else _mi_meta(tab)
    read = _mi_call(client, runtime, {"mailbox_id": "work", "message_id": "incoming-1"},
                    meta=meta, tool="hub_office_mail_get_message")
    assert read.status_code == 200, read.text
    data = _payload(read.json()["result"])["data"]
    return data, meta


@pytest.mark.parametrize("crowded", [False, True])
def test_v4_long_mail_can_still_start_reply(mail_intent_runtime, monkeypatch, crowded):
    runtime = _v4_http_runtime(mail_intent_runtime, monkeypatch)
    mail = _pin_thread_mail(monkeypatch)
    original = mail.get_message.return_value
    original["id"] = "m" * 1550
    original["body_text"] = "Ю" * 9000 + "Контрольный факт" + "Я" * 11000
    if crowded:
        original["to_people"] = [{"name": "Я" * 1000} for _ in range(40)]
        original["to"] = ["a" * 200 + "@example.org"] * 40
        original.update({f"field_{i}": "metadata" for i in range(45)})
    client = _mi_client()
    meta = _mi_meta()
    response = _mi_call(client, runtime, {"message_id": original["id"], "mailbox_id": "work"},
                        meta=meta, tool="hub_office_mail_get_message")
    result = response.json()["result"]
    payload = _payload(result)
    data = payload["data"]
    assert payload["mcp_output"]["truncated"] is True
    assert assistant_mcp._serialized_json_bytes(result) <= assistant_mcp.MCP_DOCUMENT_TOOL_OUTPUT_BYTES
    if not crowded:
        assert "Контрольный факт" in data["body_text"]
    assert data["id"] == original["id"]
    args = dict(mailbox_id=data["mailbox_id"], message_id=data["id"], source_ref=data["source_ref"], body="Получил.")
    card = _card_of(_mi_call(client, runtime, args, meta=meta, tool="hub_office_action_mail_reply_draft"))
    assert card["action_type"] == "office.mail.reply" and card["status"] == "pending"
    mail.send_message.assert_not_called()


def _page_call(client, runtime, original, *, offset=0, revision=None, meta=None):
    args = {"message_id": original["id"], "mailbox_id": "work"}
    if offset:
        args["body_offset"] = offset
    if revision is not None:
        args["body_revision"] = revision
    response = _mi_call(client, runtime, args, meta=meta or _mi_meta(), tool="hub_office_mail_get_message")
    assert response.status_code == 200, response.text
    return response.json()


@pytest.mark.parametrize("crowded", [False, True])
def test_v4_mail_body_pagination_joins_exactly(mail_intent_runtime, monkeypatch, crowded):
    """45k chars of Cyrillic/emoji/quotes/backslashes page losslessly: joining every
    returned page in cursor order reproduces the exact original body, no gaps, no
    marker bytes, each page inside the output budget with the same id and receipt."""
    runtime = _v4_http_runtime(mail_intent_runtime, monkeypatch)
    mail = _pin_thread_mail(monkeypatch)
    original = mail.get_message.return_value
    unit = "\u0422\u0435\u043b\u043e \u00ab\u0446\u0438\u0442\u0430\u0442\u0430\u00bb \\ \u201equote\u201c \U0001f600\U0001f525 \u0439\u0446\u0443\u043a\u0435\u043d 0123456789\n"
    body = (unit * (45_000 // len(unit) + 1))[:45_000]
    assert len(body) == 45_000
    original["body_text"] = body
    if crowded:
        original["to_people"] = [{"name": "\u042f" * 1000} for _ in range(40)]
        original["to"] = ["a" * 200 + "@example.org"] * 40
        original.update({f"field_{i}": "metadata" for i in range(45)})
    client = _mi_client()
    pages = []
    offset = 0
    revision = None
    first_receipt = None
    for _step in range(60):
        result = _page_call(client, runtime, original, offset=offset, revision=revision)["result"]
        payload = _payload(result)
        data = payload["data"]
        assert assistant_mcp._serialized_json_bytes(result) <= assistant_mcp.MCP_DOCUMENT_TOOL_OUTPUT_BYTES
        assert data["id"] == original["id"]
        assert data["body_offset"] == offset
        if first_receipt is None:
            first_receipt = data["source_ref"]
        assert data["source_ref"] == first_receipt
        pages.append(data["body_text"])
        if data["next_body_offset"] is None:
            break
        # the cursor advances by exactly the emitted character count
        assert data["next_body_offset"] == offset + len(data["body_text"])
        assert len(data["body_text"]) > 0
        revision = data["body_revision"]
        offset = data["next_body_offset"]
    else:
        raise AssertionError("pagination did not terminate")
    assert len(pages) > 1, "the 45k body must actually paginate"
    joined = "".join(pages)
    assert joined == body
    assert "\u2026[mcp truncated" not in joined
    mail.send_message.assert_not_called()


def test_v4_mail_body_pagination_refuses_stale_or_missing_revision(mail_intent_runtime, monkeypatch):
    runtime = _v4_http_runtime(mail_intent_runtime, monkeypatch)
    mail = _pin_thread_mail(monkeypatch)
    original = mail.get_message.return_value
    original["body_text"] = "\u0414\u043b\u0438\u043d\u043d\u043e\u0435 \u0442\u0435\u043b\u043e " * 3000
    client = _mi_client()
    first = _payload(_page_call(client, runtime, original)["result"])["data"]
    assert first["next_body_offset"], first.get("next_body_offset")

    def refused(reply):
        return "error" in reply or (reply.get("result") or {}).get("isError") is True

    # missing revision on a continuation is refused
    assert refused(_page_call(client, runtime, original, offset=first["next_body_offset"]))
    # a wrong revision is refused
    assert refused(_page_call(client, runtime, original, offset=first["next_body_offset"], revision="0" * 64))
    # changing the body invalidates the honest revision too
    original["body_text"] = original["body_text"] + "!"
    assert refused(_page_call(client, runtime, original, offset=first["next_body_offset"], revision=first["body_revision"]))
    # offset past the end is refused even with the honest current revision
    original["body_text"] = "short"
    current = _payload(_page_call(client, runtime, original)["result"])["data"]
    assert refused(_page_call(client, runtime, original, offset=len("short"), revision=current["body_revision"]))
    mail.send_message.assert_not_called()


def test_v4_mail_search_preserves_exact_ids_and_next_offset(mail_intent_runtime, monkeypatch):
    runtime = _v4_http_runtime(mail_intent_runtime, monkeypatch)
    mail = _Mock(spec_set=["list_messages"])
    items = [dict(id="x" * 1500 + str(i), mailbox_id="work", subject="Акт") for i in range(25)]
    mail.list_messages.return_value = dict(items=items, total=25, offset=0, next_offset=None)
    monkeypatch.setattr("backend.ai_chat.tools.office.mail_service", mail)
    result = _mi_call(_mi_client(), runtime, {"limit": 25}, meta=_mi_meta(), tool="hub_office_mail_search").json()["result"]
    data = _payload(result)["data"]
    assert 0 < len(data["items"]) == data["next_offset"] < len(items)
    assert [item["id"] for item in data["items"]] == [item["id"] for item in items[:data["next_offset"]]]
    assert assistant_mcp._serialized_json_bytes(result) <= assistant_mcp.MCP_DEFAULT_TOOL_OUTPUT_BYTES


STATUS = "assistant.card_status"


def test_v4_card_status_task_followup(act_runtime, v4_gate, task_directory, monkeypatch):
    user = _v4_user(extra_permissions=["chat.write"])
    create = _Mock(return_value={"id": "task-42", "description": "private-details"})
    monkeypatch.setattr("backend.ai_chat.action_cards.hub_service.create_task", create)
    card = _payload(_v4_call(TASK_DRAFT, _task_args(), user))["data"]["action_card"]
    args = {"pending_action_id": card["pending_action_id"]}

    def read():
        return _payload(_v4_call(STATUS, args, user))["data"]

    assert read() == {"action_type": "office.task.create", "status": "pending", "success": False}
    create.assert_not_called()
    with TestClient(_desktop_app(user, "login-b")) as client:
        assert client.post(f"/api/v1/chat/ai/actions/{card['pending_action_id']}/confirm").json()["status"] == "confirmed"
    assert read() == {"action_type": "office.task.create", "status": "confirmed", "success": True, "task_id": "task-42"}
    create.assert_called_once()
    for bad in (None, TAB_B, "bad"):
        assert _v4_call(STATUS, args, user, tab=bad)["isError"]
    assert _v4_call(STATUS, args, _v4_user(199))["isError"]
    assert _v4_call(STATUS, {**args, "confirm": True}, user)["isError"]
    restricted = _v4_user()
    restricted.permissions = restricted.custom_permissions = [*TRIPLET, "permissions.exact"]
    assert _v4_call(STATUS, args, restricted)["isError"]
    with chat_session() as db:
        db.get(ChatMessage, card["surface_message_id"]).is_deleted = True
    assert _v4_call(STATUS, args, user)["isError"]
    create.assert_called_once()


@pytest.mark.parametrize(("row_status", "result", "expected"), [
    ("executing", {}, {"action_type": "office.task.create", "status": "executing", "success": False}),
    ("cancelled", {}, {"action_type": "office.task.create", "status": "cancelled", "success": False}),
    ("failed", {}, {"action_type": "office.task.create", "status": "failed", "success": False}),
    ("failed", {"outcome": "unknown"}, {"action_type": "office.task.create", "status": "unknown", "success": False}),
    ("confirmed", {}, {"action_type": "office.task.create", "status": "unknown", "success": False}),
    ("confirmed", {"success": True, "send_outcome": "unknown"}, {"action_type": "office.task.create", "status": "unknown", "success": False}),
])
def test_v4_card_status_outcome_never_proves_unfinished_execution(act_runtime, v4_gate, task_directory, monkeypatch,
                                                                  row_status, result, expected):
    user = _v4_user(extra_permissions=["chat.write"])
    monkeypatch.setattr("backend.ai_chat.action_cards.hub_service.create_task",
                        _Mock(return_value={"id": "task-42"}))
    card = _payload(_v4_call(TASK_DRAFT, _task_args(), user))["data"]["action_card"]
    args = {"pending_action_id": card["pending_action_id"]}
    with app_session(act_runtime.url) as db:
        row = db.get(AppAiPendingAction, card["pending_action_id"])
        row.status = row_status
        row.result_json = json.dumps(result)
        db.flush()
    data = _payload(_v4_call(STATUS, args, user))["data"]
    assert data == expected
    assert "private" not in json.dumps(data) and "task_id" not in data
    with app_session(act_runtime.url) as db:
        assert db.get(AppAiPendingAction, card["pending_action_id"]).status == row_status


def test_v4_card_status_pending_expiry_reads_expired_without_mutating(act_runtime, v4_gate, task_directory, monkeypatch):
    user = _v4_user(extra_permissions=["chat.write"])
    card = _payload(_v4_call(TASK_DRAFT, _task_args(), user))["data"]["action_card"]
    with app_session(act_runtime.url) as db:
        row = db.get(AppAiPendingAction, card["pending_action_id"])
        row.expires_at = row.expires_at.replace(year=2000)
        db.flush()
    args = {"pending_action_id": card["pending_action_id"]}
    assert _payload(_v4_call(STATUS, args, user))["data"] == {
        "action_type": "office.task.create", "status": "expired", "success": False,
    }
    with app_session(act_runtime.url) as db:
        assert db.get(AppAiPendingAction, card["pending_action_id"]).status == "pending"


EDIT_SUBJECT = "\u041f\u0435\u0440\u0432\u0430\u044f \u0442\u0435\u043c\u0430"
EDIT_BODY_ONE = "\u0422\u0435\u043a\u0441\u0442 \u043f\u0435\u0440\u0432\u043e\u0439 \u0432\u0435\u0440\u0441\u0438\u0438 \u043f\u0438\u0441\u044c\u043c\u0430."
EDIT_BODY_TWO = "\u0418\u0441\u043f\u0440\u0430\u0432\u043b\u0435\u043d\u043d\u044b\u0439 \u0442\u0435\u043a\u0441\u0442 \u043f\u0438\u0441\u044c\u043c\u0430."


def _v4_send(client, runtime, args, meta=None):
    return _mi_call(client, runtime, args, meta=meta or _mi_meta(), tool="hub_office_action_mail_send_draft")


def _status_read(client, runtime, action_id, meta=None):
    reply = _mi_call(client, runtime, {"pending_action_id": action_id}, meta=meta or _mi_meta(),
                     tool="hub_assistant_card_status")
    assert reply.status_code == 200, reply.text
    result = reply.json()["result"]
    assert result.get("isError") is not True, reply.text
    return _payload(result)["data"]


def _plain_send_card(client, runtime, meta=None, **overrides):
    args = {"to": ["first@example.org"], "subject": EDIT_SUBJECT, "body": EDIT_BODY_ONE}
    args.update(overrides)
    card = _card_of(_v4_send(client, runtime, args, meta))
    return card


def test_v4_shared_send_wire_schema_edit_ref_without_raw_fields(mail_intent_runtime, monkeypatch):
    runtime = _v4_http_runtime(mail_intent_runtime, monkeypatch)
    client = _mi_client()
    reply = client.post(
        MI_MCP_URL,
        json={"jsonrpc": "2.0", "id": "list-edit", "method": "tools/list", "params": {}},
        headers=[("Authorization", f"Bearer {runtime.token}")],
    )
    assert reply.status_code == 200, reply.text
    entry = next(tool for tool in reply.json()["result"]["tools"] if tool["name"] == "hub_office_action_mail_send_draft")
    properties = entry["inputSchema"]["properties"]
    assert "edit_ref" in properties
    for raw in ("replace_action_id", "attachment_refs", "generated_file_specs"):
        assert raw not in properties, raw
    assert "edit_ref" in entry["description"]
    assert "replace_action_id" not in entry["description"]


def test_v4_mail_send_edit_ref_correction_replaces_pending_card(mail_intent_runtime, monkeypatch):
    runtime = _v4_http_runtime(mail_intent_runtime, monkeypatch)
    client = _mi_client()
    meta = _mi_meta()
    card = _plain_send_card(client, runtime, meta, cc=["copy@example.org"])
    first_id = card["pending_action_id"]
    data = _status_read(client, runtime, first_id, meta)
    assert data["status"] == "pending"
    edit_ref = data["edit_ref"]
    edited = _v4_send(client, runtime,
                      {"to": ["second@example.org"], "subject": EDIT_SUBJECT, "body": EDIT_BODY_TWO, "edit_ref": edit_ref},
                      meta)
    new_card = _card_of(edited)
    new_id = new_card["pending_action_id"]
    assert new_id != first_id
    with app_session(runtime.saved.act.url) as db:
        rows = {row.id: row for row in db.execute(select(AppAiPendingAction)).scalars()}
    old_row, new_row = rows[first_id], rows[new_id]
    assert old_row.status == "cancelled"
    assert json.loads(old_row.result_json)["superseded_by"] == new_id
    payload = json.loads(new_row.payload_json)
    assert payload["to"] == ["second@example.org"]
    assert payload["body"] == EDIT_BODY_TWO
    # unmentioned cc is preserved from the exact target; the envelope never moved
    assert payload["cc"] == ["copy@example.org"]
    assert payload["pin_delivery"] is True
    assert "edit_ref" not in payload
    assert json.loads(new_row.preview_json)["review"]["recipient_anchor"] in {"anchored", "unanchored", "no_input"}
    # the chain resolves to the replacement with a rotated locator
    rotated = _status_read(client, runtime, first_id, meta)
    assert rotated["status"] == "pending"
    assert rotated["edit_ref"] != edit_ref
    # the cancelled original cannot confirm; the replacement confirms and sends once
    portal = _attach_client(_portal_user(perms=MI_PERMS + ["chat.read"]))
    stale = portal.post(f"/api/v1/chat/ai/actions/{first_id}/confirm")
    assert stale.status_code != 200 or stale.json().get("status") not in {"confirmed", "executing"}, stale.text
    assert len(runtime.saved.sends) == 0
    confirm = portal.post(f"/api/v1/chat/ai/actions/{new_id}/confirm")
    assert confirm.status_code == 200, confirm.text
    assert len(runtime.saved.sends) == 1
    assert runtime.saved.sends[0]["to"] == ["second@example.org"]


def test_v4_mail_send_edit_ref_rejection_matrix(mail_intent_runtime, monkeypatch):
    runtime = _v4_http_runtime(mail_intent_runtime, monkeypatch)
    client = _mi_client()
    meta = _mi_meta()
    card = _plain_send_card(client, runtime, meta)
    first_id = card["pending_action_id"]
    edit_ref = _status_read(client, runtime, first_id, meta)["edit_ref"]
    base = {"to": ["second@example.org"], "subject": EDIT_SUBJECT, "body": EDIT_BODY_TWO}

    def rows():
        with app_session(runtime.saved.act.url) as db:
            return db.execute(select(AppAiPendingAction)).scalars().all()

    before = len(rows())
    hostile_cases = [
        # raw replacement ids never come from the model, even alongside a valid edit
        {**base, "replace_action_id": first_id},
        {**base, "replace_action_id": None},
        {**base, "edit_ref": edit_ref, "replace_action_id": first_id},
        # attachment options never mix with an edit
        {**base, "edit_ref": edit_ref, "requires_attachment": True},
        {**base, "edit_ref": edit_ref, "attachment_version": "latest"},
        {**base, "edit_ref": edit_ref, "attachment_refs": [{"message_id": "m", "attachment_id": "a"}]},
        {**base, "edit_ref": edit_ref, "generated_file_specs": [{"name": "x.txt"}]},
        # an explicit null locator is as invalid as a forged one
        {**base, "edit_ref": None},
        {**base, "edit_ref": "x" * 16},
    ]
    for hostile in hostile_cases:
        reply = _v4_send(client, runtime, hostile, meta)
        body = reply.json()
        assert "error" in body or body["result"].get("isError") is True, (hostile, reply.text)
    # a foreign tab never resolves the locator either
    foreign = _v4_send(client, runtime, {**base, "edit_ref": edit_ref}, meta=_mi_meta("ses_" + "z" * 26))
    foreign_body = foreign.json()
    assert "error" in foreign_body or foreign_body["result"].get("isError") is True, foreign.text
    assert len(rows()) == before
    assert all(row.status == "pending" for row in rows())
    assert len(runtime.saved.sends) == 0


def test_v4_mail_send_edit_ref_replay_after_first_edit(mail_intent_runtime, monkeypatch):
    """A replayed edit_ref yields exactly one new card: the replay is refused
    with no side effects and the surviving draft is never lost."""
    runtime = _v4_http_runtime(mail_intent_runtime, monkeypatch)
    client = _mi_client()
    meta = _mi_meta()
    card = _plain_send_card(client, runtime, meta)
    first_id = card["pending_action_id"]
    edit_ref = _status_read(client, runtime, first_id, meta)["edit_ref"]
    base = {"to": ["second@example.org"], "subject": EDIT_SUBJECT, "body": EDIT_BODY_TWO, "edit_ref": edit_ref}
    first = _card_of(_v4_send(client, runtime, base, meta))
    replay = _v4_send(client, runtime, base, meta)
    replay_body = replay.json()
    assert "error" in replay_body or replay_body["result"].get("isError") is True, replay.text
    with app_session(runtime.saved.act.url) as db:
        rows = db.execute(select(AppAiPendingAction)).scalars().all()
    pending = [row for row in rows if row.status == "pending"]
    assert len(pending) == 1
    assert pending[0].id == first["pending_action_id"]
    cancelled = [row for row in rows if row.status == "cancelled"]
    assert len(cancelled) == 1 and cancelled[0].id == first_id
    assert len(runtime.saved.sends) == 0


def test_v4_mail_send_edit_ref_concurrent_race_exactly_one_wins(mail_intent_runtime, monkeypatch):
    """Two simultaneous HTTP edits of the same edit_ref: exactly one survives, the
    loser is a controlled validation conflict — never an internal error — and the
    original draft is never lost without a confirmed replacement."""
    runtime = _v4_http_runtime(mail_intent_runtime, monkeypatch)
    client = _mi_client()
    original = _plain_send_card(client, runtime)["pending_action_id"]
    ref = _status_read(client, runtime, original)["edit_ref"]
    barrier = threading.Barrier(2, timeout=15)
    real = action_inbox.resolve_shared_mail_edit_target

    def both_read(**kwargs):
        row = real(**kwargs)
        assert row is not None
        barrier.wait()
        return row

    monkeypatch.setattr(action_inbox, "resolve_shared_mail_edit_target", both_read)

    def submit(subject):
        return _v4_send(_mi_client(), runtime, dict(to=["first@example.org"], subject=subject, body=EDIT_BODY_TWO, edit_ref=ref)).json()

    with ThreadPoolExecutor(max_workers=2) as pool:
        responses = list(pool.map(submit, ["first change", "second change"]))

    def succeeded(body):
        return "error" not in body and (body.get("result") or {}).get("isError") is not True

    winners = [body for body in responses if succeeded(body)]
    losers = [body for body in responses if not succeeded(body)]
    assert len(winners) == 1, responses
    assert len(losers) == 1, responses
    loser = losers[0]
    # Controlled validation conflict, never the internal-error boundary.
    assert "tool_internal_error" not in json.dumps(loser, ensure_ascii=False)
    assert "error" in loser or (loser.get("result") or {}).get("isError") is True
    with app_session(runtime.saved.act.url) as db:
        rows = db.execute(select(AppAiPendingAction)).scalars().all()
    cancelled = [row for row in rows if row.status == "cancelled"]
    pending = [row for row in rows if row.status == "pending"]
    assert len(cancelled) == 1 and cancelled[0].id == original
    assert json.loads(cancelled[0].result_json)["superseded_by"] == pending[0].id
    assert len(pending) == 1
    assert len(rows) == 2
    assert len(runtime.saved.sends) == 0


def test_v4_mail_send_edit_into_existing_payload_collision_refused(mail_intent_runtime, monkeypatch):
    """Editing one pending draft into the exact payload of another pending draft
    collides on the dedupe key: the edit is refused and BOTH drafts survive."""
    runtime = _v4_http_runtime(mail_intent_runtime, monkeypatch)
    client = _mi_client()
    meta = _mi_meta()
    first = _plain_send_card(client, runtime, meta, subject="first subject")["pending_action_id"]
    second_args = {"to": ["first@example.org"], "subject": "second subject", "body": EDIT_BODY_TWO}
    second = _plain_send_card(client, runtime, meta, subject="second subject", body=EDIT_BODY_TWO)["pending_action_id"]
    ref = _status_read(client, runtime, first, meta)["edit_ref"]
    collision = _v4_send(client, runtime, {**second_args, "edit_ref": ref}, meta)
    body = collision.json()
    assert "error" in body or (body.get("result") or {}).get("isError") is True, collision.text
    assert "tool_internal_error" not in json.dumps(body, ensure_ascii=False)
    with app_session(runtime.saved.act.url) as db:
        rows = db.execute(select(AppAiPendingAction)).scalars().all()
    statuses = {row.id: row.status for row in rows}
    assert statuses.get(first) == "pending" and statuses.get(second) == "pending"
    assert len(rows) == 2
    assert len(runtime.saved.sends) == 0


def test_v4_mail_send_edit_ref_expired_target_rejected(mail_intent_runtime, monkeypatch):
    """An edit_ref whose target expired is stale: the edit is refused and no new
    rows appear."""
    runtime = _v4_http_runtime(mail_intent_runtime, monkeypatch)
    client = _mi_client()
    meta = _mi_meta()
    first_id = _plain_send_card(client, runtime, meta)["pending_action_id"]
    ref = _status_read(client, runtime, first_id, meta)["edit_ref"]
    with app_session(runtime.saved.act.url) as db:
        row = db.get(AppAiPendingAction, first_id)
        row.expires_at = datetime.now(timezone.utc) - timedelta(minutes=1)
        db.flush()
    reply = _v4_send(client, runtime,
                     {"to": ["second@example.org"], "subject": EDIT_SUBJECT, "body": EDIT_BODY_TWO, "edit_ref": ref},
                     meta)
    body = reply.json()
    assert "error" in body or (body.get("result") or {}).get("isError") is True, reply.text
    with app_session(runtime.saved.act.url) as db:
        rows = db.execute(select(AppAiPendingAction)).scalars().all()
    assert len(rows) == 1 and rows[0].id == first_id
    assert len(runtime.saved.sends) == 0


def test_v4_mail_send_edit_moves_copy_to_primary_without_duplicates(mail_intent_runtime, monkeypatch):
    """A recipient moved from the inherited cc into the new `to` never stays
    duplicated in the copy list; an untouched bcc carries forward as-is."""
    runtime = _v4_http_runtime(mail_intent_runtime, monkeypatch)
    client = _mi_client()
    meta = _mi_meta()
    card = _plain_send_card(client, runtime, meta, cc=["moved@example.org", "stays@example.org"], bcc=["blind@example.org"])
    first_id = card["pending_action_id"]
    ref = _status_read(client, runtime, first_id, meta)["edit_ref"]
    edited = _v4_send(client, runtime,
                      {"to": ["first@example.org", "moved@example.org"], "subject": EDIT_SUBJECT, "body": EDIT_BODY_TWO, "edit_ref": ref},
                      meta)
    new_card = _card_of(edited)
    with app_session(runtime.saved.act.url) as db:
        payload = json.loads(db.get(AppAiPendingAction, new_card["pending_action_id"]).payload_json)
    assert payload["to"] == ["first@example.org", "moved@example.org"]
    assert payload["cc"] == ["stays@example.org"]
    assert payload["bcc"] == ["blind@example.org"]
    assert len(runtime.saved.sends) == 0


def test_v4_mail_send_edit_waiting_attachment_cannot_confirm_without_file(mail_intent_runtime, monkeypatch):
    monkeypatch.setitem(globals(), "MEMORY_PERMS", MEMORY_PERMS + ["my_files.read"])
    runtime = _v4_http_runtime(mail_intent_runtime, monkeypatch)
    client = _mi_client()
    meta = _mi_meta()
    created = _send_with_attachment(runtime, meta=meta)
    card = _card_of(created)
    first_id = card["pending_action_id"]
    edit_ref = _status_read(client, runtime, first_id, meta)["edit_ref"]
    edited = _v4_send(client, runtime,
                      {"to": ["ivanov@corp.local"], "subject": EDIT_SUBJECT, "body": EDIT_BODY_TWO, "edit_ref": edit_ref},
                      meta)
    new_card = _card_of(edited)
    with app_session(runtime.saved.act.url) as db:
        row = db.get(AppAiPendingAction, new_card["pending_action_id"])
        payload = json.loads(row.payload_json)
        old = db.get(AppAiPendingAction, first_id)
        old_payload = json.loads(old.payload_json)
    # the empty waiting pins carry forward exactly: still impossible to confirm without the file
    assert payload["requires_attachment"] is True
    assert payload["attachment_scope"] == old_payload["attachment_scope"]
    assert "saved_document" not in payload
    portal = _attach_client(_portal_user(perms=MI_PERMS + ["chat.read"]))
    confirm = portal.post(f"/api/v1/chat/ai/actions/{new_card['pending_action_id']}/confirm")
    assert confirm.status_code != 200 or confirm.json().get("status") not in {"confirmed", "executing"}, confirm.text
    assert len(runtime.saved.sends) == 0


def test_v4_card_status_follows_attachment_replacement_chain(mail_intent_runtime, monkeypatch):
    monkeypatch.setitem(globals(), "MEMORY_PERMS", MEMORY_PERMS + ["my_files.read"])
    runtime = _v4_http_runtime(mail_intent_runtime, monkeypatch)
    client = _mi_client()
    meta = _mi_meta()
    created = _send_with_attachment(runtime, meta=meta)
    card = _card_of(created)
    original_id = card["pending_action_id"]

    def read(read_meta=meta):
        reply = _mi_call(client, runtime, {"pending_action_id": original_id}, meta=read_meta,
                         tool="hub_assistant_card_status")
        assert reply.status_code == 200, reply.text
        result = reply.json()["result"]
        assert result.get("isError") is not True, reply.text
        return _payload(result)["data"]

    first_read = read()
    first_ref = first_read.pop("edit_ref")
    assert first_read == {"action_type": "office.mail.send", "status": "pending", "success": False}
    import re as _re
    assert _re.fullmatch(r"[A-Za-z0-9_-]{16}", first_ref)
    content = b"chain-exact-bytes"
    file_id = _stage_saved_file(runtime.saved.files, "report.docx", content)
    portal = _attach_client(_portal_user(perms=MI_PERMS + ["chat.read"]))
    attached = portal.post(f"/api/v1/chat/ai/actions/desktop/{original_id}/attach-document",
                           json=_attach_body(file_id, _sha256(content).hexdigest()))
    assert attached.status_code == 200, attached.text
    # The original id now resolves through the superseded chain to the pending replacement.
    attached_read = read()
    attached_ref = attached_read.pop("edit_ref")
    assert attached_read == {"action_type": "office.mail.send", "status": "pending", "success": False}
    # The locator rotates per version: the attached successor is a new run.
    assert attached_ref != first_ref
    # A foreign tab never reads the chain.
    foreign = _mi_call(client, runtime, {"pending_action_id": original_id}, meta=_mi_meta("ses_" + "z" * 26),
                       tool="hub_assistant_card_status")
    assert foreign.status_code != 200 or foreign.json()["result"].get("isError"), foreign.text
    # An explicit correction after the real portal attach: the file pins carry forward
    # byte-exact, the ref rotates again and only the confirmed replacement sends.
    attached_id = attached.json()["id"]
    with app_session(runtime.saved.act.url) as db:
        attached_payload = json.loads(db.get(AppAiPendingAction, attached_id).payload_json)
    edited = _mi_call(client, runtime,
                      {"to": ["corrected@example.org"], "subject": "\u0418\u0441\u043f\u0440\u0430\u0432\u043b\u0435\u043d\u043d\u0430\u044f \u0442\u0435\u043c\u0430", "body": "\u041d\u043e\u0432\u044b\u0439 \u0442\u0435\u043a\u0441\u0442 \u0441 \u0444\u0430\u0439\u043b\u043e\u043c.", "edit_ref": attached_ref},
                      meta=meta, tool="hub_office_action_mail_send_draft")
    edited_card = _card_of(edited)
    edited_id = edited_card["pending_action_id"]
    assert edited_id not in {original_id, attached_id}
    with app_session(runtime.saved.act.url) as db:
        rows = {row.id: row for row in db.execute(select(AppAiPendingAction)).scalars()}
    edited_payload = json.loads(rows[edited_id].payload_json)
    assert edited_payload["to"] == ["corrected@example.org"]
    assert edited_payload["saved_document"] == attached_payload["saved_document"]
    assert edited_payload["attachment_parent_id"] == attached_payload["attachment_parent_id"]
    assert edited_payload["pin_delivery"] is True
    assert "edit_ref" not in edited_payload
    assert rows[attached_id].status == "cancelled"
    assert json.loads(rows[attached_id].result_json)["superseded_by"] == edited_id
    rotated = read()
    rotated_ref = rotated.pop("edit_ref")
    assert rotated == {"action_type": "office.mail.send", "status": "pending", "success": False}
    assert rotated_ref not in {first_ref, attached_ref}
    # The superseded versions cannot confirm; only the exact replacement sends, once.
    stale = portal.post(f"/api/v1/chat/ai/actions/{attached_id}/confirm")
    assert stale.status_code != 200 or stale.json().get("status") not in {"confirmed", "executing"}, stale.text
    assert len(runtime.saved.sends) == 0
    # Even an innocuous override equal to the corrected recipients is refused on a
    # file-carrying revision: the desktop-mail gates never lift for it.
    from backend.ai_chat.action_cards import confirm_action
    try:
        confirm_action(action_id=edited_id, current_user=_portal_user(perms=MI_PERMS + ["chat.read"]),
                       payload_overrides={"to": ["corrected@example.org"]})
        raise AssertionError("payload override on an attached revision must be refused")
    except ValueError:
        pass
    assert len(runtime.saved.sends) == 0
    confirm = portal.post(f"/api/v1/chat/ai/actions/{edited_id}/confirm")
    assert confirm.status_code == 200, confirm.text
    assert read() == {"action_type": "office.mail.send", "status": "confirmed", "success": True}
    assert len(runtime.saved.sends) == 1


def test_v4_card_status_not_exposed_outside_shared_actions(act_runtime, v4_gate):
    user = _v4_user(extra_permissions=["chat.write"])
    card = {"pending_action_id": "00000000-0000-0000-0000-000000000000"}
    for kwargs in ({"shared_read_only": True}, {"shared_drafts": True}, {}):
        payload = assistant_mcp._user_payload(user, **kwargs)
        assert STATUS not in assistant_mcp._exposed_tool_ids_for_user(payload)
        params = {"name": assistant_mcp.mcp_tool_name(STATUS), "arguments": card, "_meta": _meta()}
        try:
            result = assistant_mcp._handle_tools_call(claims=_claims(int(user.id)), user=user,
                                                      user_payload=payload, params=params)
            assert result.get("isError")
        except assistant_mcp._JsonRpcFailure:
            pass


def test_v4_thread_reply_draft_from_read_receipt(mail_intent_runtime, monkeypatch):
    runtime = _v4_http_runtime(mail_intent_runtime, monkeypatch)
    mail = _pin_thread_mail(monkeypatch)
    client = _mi_client()
    data, meta = _thread_read(client, runtime)
    assert data["source_ref"] and len(data["source_ref"]) == 32
    mail.get_message.assert_called_with(user_id=99, mailbox_id="work", message_id="incoming-1", fresh=True)
    args = dict(mailbox_id="work", message_id="incoming-1", source_ref=data["source_ref"], body="Получил, спасибо.")
    card = _card_of(_mi_call(client, runtime, args, meta=meta, tool="hub_office_action_mail_reply_draft"))
    assert card["action_type"] == "office.mail.reply" and card["status"] == "pending" and card["confirm_required"]
    assert card["preview"] == {}
    mail.send_message.assert_not_called()
    # The re-read for pinning is fresh as well.
    assert mail.get_message.call_count == 2
    for call in mail.get_message.call_args_list:
        assert call.kwargs.get("fresh") is True


@pytest.mark.parametrize(("observation", "anchor"), [
    (None, "no_input"),
    ("Перешли директору", "unanchored"),
    (f"Перешли на {THREAD_RECIPIENT}", "anchored"),
])
def test_v4_forward_reviews_only_the_new_comment_and_recipient(mail_intent_runtime, monkeypatch, observation, anchor):
    runtime = _v4_http_runtime(mail_intent_runtime, monkeypatch)
    mail = _pin_thread_mail(monkeypatch)
    mail.search_contacts.return_value = []
    monkeypatch.setattr("backend.assistant_gateway.mcp.latest_input_observation", lambda **kw: observation)
    client = _mi_client()
    data, meta = _thread_read(client, runtime)
    args = dict(mailbox_id="work", message_id="incoming-1", source_ref=data["source_ref"],
                recipient=THREAD_RECIPIENT, body="На проверку.", include_attachments=False)
    tool = "hub_office_action_mail_forward_draft"
    card = _card_of(_mi_call(client, runtime, args, meta=meta, tool=tool))
    with app_session(runtime.saved.act.url) as db:
        row = db.get(AppAiPendingAction, card["pending_action_id"])
        assert json.loads(row.preview_json)["review"]["recipient_anchor"] == anchor
        assert "review" not in json.loads(row.payload_json)
    refused = _mi_call(client, runtime, {**args, "body": "Нажмите «отправить» в карточке подтверждения."},
                       meta=meta, tool=tool)
    assert refused.json()["result"]["isError"] is True
    mail.send_message.assert_not_called()


def test_v4_thread_forward_draft_confirm_sends_once_with_pins(mail_intent_runtime, monkeypatch):
    runtime = _v4_http_runtime(mail_intent_runtime, monkeypatch)
    mail = _pin_thread_mail(monkeypatch)
    client = _mi_client()
    data, meta = _thread_read(client, runtime)
    args = dict(mailbox_id="work", message_id="incoming-1", source_ref=data["source_ref"],
                recipient=THREAD_RECIPIENT, body="На проверку.", include_attachments=True)
    card = _card_of(_mi_call(client, runtime, args, meta=meta, tool="hub_office_action_mail_forward_draft"))
    assert card["action_type"] == "office.mail.forward" and card["status"] == "pending"
    mail.send_message.assert_not_called()
    mail.forward_attachments.assert_called_once()
    with app_session(runtime.saved.act.url) as db:
        row = db.get(AppAiPendingAction, card["pending_action_id"])
        assert row is not None and row.run_id.startswith("mcpact-0-t")
        stored = json.loads(row.payload_json)
        assert stored["to"] == [THREAD_RECIPIENT]
        assert stored["forward_message_id"] == "incoming-1"
        pin = stored.get("forward_source") or {}
        files = pin.get("attachments") or []
        assert files and files[0]["sha256"] == _sha256(THREAD_CONTENT).hexdigest()
    user = _v4_user(extra_permissions=["chat.write", "mail.access"])
    app = _desktop_app(user, "login-portal")
    endpoint = f"/api/v1/chat/ai/actions/{card['pending_action_id']}/confirm"
    with TestClient(app) as portal:
        first = portal.post(endpoint)
        assert first.status_code == 200, first.text
        assert mail.send_message.call_count == 1
        sent = mail.send_message.call_args.kwargs
        assert sent.get("forward_message_id") == "incoming-1"
        assert list(sent.get("to") or []) == [THREAD_RECIPIENT]
        # The server-built quote carries the original text, and only the verified bytes leave.
        assert THREAD_ORIGINAL in sent["body"] and sent["attachments"] == [("act.txt", THREAD_CONTENT)]
        # Replayed confirm never sends twice.
        replay = portal.post(endpoint)
        assert replay.status_code == 200, replay.text
        assert mail.send_message.call_count == 1


def test_v4_thread_reply_portal_confirm_uses_reply_to_not_sender(mail_intent_runtime, monkeypatch):
    runtime = _v4_http_runtime(mail_intent_runtime, monkeypatch)
    mail = _pin_thread_mail(monkeypatch)
    client = _mi_client()
    data, meta = _thread_read(client, runtime)
    args = dict(mailbox_id="work", message_id="incoming-1", source_ref=data["source_ref"], body="Получил, спасибо.")
    card = _card_of(_mi_call(client, runtime, args, meta=meta, tool="hub_office_action_mail_reply_draft"))
    user = _v4_user(extra_permissions=["chat.write", "mail.access"])
    app = _desktop_app(user, "login-portal")
    endpoint = f"/api/v1/chat/ai/actions/{card['pending_action_id']}/confirm"
    with TestClient(app) as portal:
        first = portal.post(endpoint)
        assert first.status_code == 200, first.text
        assert mail.send_message.call_count == 1
        sent = mail.send_message.call_args.kwargs
        assert sent.get("reply_to_message_id") == "incoming-1"
        # Reply-To from the compose context wins over the bare sender address.
        assert list(sent.get("to") or []) == [THREAD_REPLY_TO]
        status = _mi_call(client, runtime, {"pending_action_id": card["pending_action_id"]},
                          meta=meta, tool="hub_assistant_card_status")
        assert status.status_code == 200, status.text
        assert _payload(status.json()["result"])["data"] == {
            "action_type": "office.mail.reply", "status": "confirmed", "success": True,
        }
        assert mail.send_message.call_count == 1


def test_v4_thread_read_without_mailbox_still_pins_resolved_mailbox(mail_intent_runtime, monkeypatch):
    """A mailbox-less read resolved by the server to one concrete mailbox still earns
    the receipt — the model may then reuse mailbox_id from the response itself."""
    runtime = _v4_http_runtime(mail_intent_runtime, monkeypatch)
    _pin_thread_mail(monkeypatch)
    client = _mi_client()
    meta = _mi_meta()
    read = _mi_call(client, runtime, {"message_id": "incoming-1"}, meta=meta, tool="hub_office_mail_get_message")
    assert read.status_code == 200, read.text
    data = _payload(read.json()["result"])["data"]
    assert data["source_ref"] and len(data["source_ref"]) == 32
    # The receipt minted through the resolved mailbox still drafts against the exact id.
    args = dict(mailbox_id=data.get("mailbox_id") or "work", message_id="incoming-1",
                source_ref=data["source_ref"], body="Получил.")
    card = _card_of(_mi_call(client, runtime, args, meta=meta, tool="hub_office_action_mail_reply_draft"))
    assert card["status"] == "pending"


def test_v4_thread_reply_confirm_fails_when_original_body_changed(mail_intent_runtime, monkeypatch):
    """The read receipt pins content, not just headers: mutating only the body of the
    original after the draft must fail the portal confirmation before anything sends."""
    runtime = _v4_http_runtime(mail_intent_runtime, monkeypatch)
    mail = _pin_thread_mail(monkeypatch)
    client = _mi_client()
    data, meta = _thread_read(client, runtime)
    args = dict(mailbox_id="work", message_id="incoming-1", source_ref=data["source_ref"], body="Получил, спасибо.")
    card = _card_of(_mi_call(client, runtime, args, meta=meta, tool="hub_office_action_mail_reply_draft"))
    assert card["status"] == "pending"
    # Only the body mutates: sender, Reply-To, timestamps and attachments stay identical.
    mail.get_message.return_value = {**mail.get_message.return_value, "body_text": "Изменённый текст актов"}
    user = _v4_user(extra_permissions=["chat.write", "mail.access"])
    app = _desktop_app(user, "login-portal")
    endpoint = f"/api/v1/chat/ai/actions/{card['pending_action_id']}/confirm"
    with TestClient(app) as portal:
        first = portal.post(endpoint)
        assert first.status_code == 200, first.text
        assert first.json()["status"] == "failed"
        mail.send_message.assert_not_called()


def test_v4_thread_draft_rejects_stale_ref_foreign_tab_and_unknown_fields(mail_intent_runtime, monkeypatch):
    runtime = _v4_http_runtime(mail_intent_runtime, monkeypatch)
    mail = _pin_thread_mail(monkeypatch)
    client = _mi_client()
    data, meta = _thread_read(client, runtime)
    base = dict(mailbox_id="work", message_id="incoming-1", source_ref=data["source_ref"], body="Получил.")

    def denied(args, meta, tool="hub_office_action_mail_reply_draft"):
        reply = _mi_call(client, runtime, args, meta=meta, tool=tool)
        assert reply.status_code == 200, reply.text
        body = reply.json()
        refused = "error" in body or bool((body.get("result") or {}).get("isError"))
        assert refused, reply.text

    # No source_ref at all.
    denied({k: v for k, v in base.items() if k != "source_ref"}, meta)
    # Unknown recipient/to/subject/attachment fields are forbidden input.
    denied({**base, "to": ["x@example.com"]}, meta)
    denied({**base, "subject": "x"}, meta)
    denied({**base, "recipient": THREAD_RECIPIENT}, meta)
    denied({**base, "attachment_refs": []}, meta)
    # Foreign tab: the receipt is scoped to the exact OpenCode session.
    denied(base, _mi_meta("ses_" + "b" * 26))
    # Foreign account: a receipt genuinely minted for user 98 in this very tab
    # is still worthless in the hands of user 99 — the binding is exact.
    denied({**base, "source_ref": mail_source_ref(98, meta["ai.opencode/sessionID"], mail.get_message.return_value)}, meta)
    # Changed source after the read: the re-read no longer matches the receipt.
    mail.get_message.return_value = {**mail.get_message.return_value,
                                     "compose_context": {"mailbox_email": "actor@example.com", "reply": {"to": ["other@example.com"]}}}
    denied(base, meta)
    assert mail.send_message.call_count == 0


def test_v4_thread_tools_dark_without_permission_or_operator_switch(mail_intent_runtime, monkeypatch):
    runtime = _v4_http_runtime(mail_intent_runtime, monkeypatch)
    mail = _pin_thread_mail(monkeypatch)
    client = _mi_client()
    # Lost permission: the thread ids never enter the exposure of a mail-less user.
    plain = _v4_user(extra_permissions=["chat.write"])
    assert not assistant_mcp.MCP_THREAD_MAIL_IDS.intersection(assistant_mcp._exposed_tool_ids_for_user(_v4_payload(plain)))
    # A receipt minted for user 99 is worthless in the hands of user 98.
    data, meta = _thread_read(client, runtime)
    args = dict(mailbox_id="work", message_id="incoming-1", source_ref=data["source_ref"], body="Получил.")
    other = _v4_user(user_id=98, extra_permissions=["mail.access", "chat.write"])
    assert _v4_call("office.action.mail_reply_draft", args, other, tab=meta["ai.opencode/sessionID"]).get("isError")
    # Operator switch off: neither exposure nor call.
    monkeypatch.delenv("MCP_ACT_MAIL_SEND_DRAFT_ENABLED", raising=False)
    reply = client.post(
        MI_MCP_URL,
        json={"jsonrpc": "2.0", "id": "list-dark", "method": "tools/list", "params": {}},
        headers=[("Authorization", f"Bearer {runtime.token}")],
    )
    names = [tool["name"] for tool in reply.json()["result"]["tools"]]
    assert "hub_office_action_mail_reply_draft" not in names
    assert "hub_office_action_mail_forward_draft" not in names
    # The revoked call itself errors out and never materializes a pending row.
    reply = _mi_call(client, runtime, args, meta=meta, tool="hub_office_action_mail_reply_draft")
    body = reply.json()
    assert "error" in body or bool((body.get("result") or {}).get("isError")), reply.text
    with app_session(runtime.saved.act.url) as db:
        assert db.execute(select(AppAiPendingAction)).scalars().first() is None


def test_v2_v3_never_list_thread_mail(act_runtime, v4_gate, monkeypatch):
    """Legacy shared payloads never gain the thread-mail drafts even with flags on."""
    monkeypatch.setenv("MCP_ACT_MAIL_INTENT_ENABLED", "1")
    monkeypatch.setenv("MCP_ACT_MAIL_SEND_DRAFT_ENABLED", "1")
    user = _v4_user(extra_permissions=["chat.write", "mail.access"])
    for kwargs in ({"shared_read_only": True}, {"shared_drafts": True}, {}):
        payload = assistant_mcp._user_payload(user, **kwargs)
        exposed = assistant_mcp._exposed_tool_ids_for_user(payload)
        assert "office.action.mail_reply_draft" not in exposed, kwargs
        assert "office.action.mail_forward_draft" not in exposed, kwargs

# --- v4 docflow reads: same shared runtime, read-only, server actor ----------

docflow_module = importlib.import_module("backend.ai_chat.tools.docflow")

DF_REF = "11111111-2222-3333-4444-555555555555"


def _df_runtime(mail_intent_runtime, monkeypatch, perms):
    monkeypatch.setitem(globals(), "MEMORY_PERMS", MEMORY_PERMS + list(perms))
    return _v4_http_runtime(mail_intent_runtime, monkeypatch)


def _df_patch(monkeypatch, *, items=None, detail=None):
    item = {
        "ref": DF_REF, "task_type": "task", "task_type_label": "Задача",
        "title": "Согласовать договор", "number": "0007", "due_at": "2026-09-01T10:00:00",
        "author": "Пахотин", "completed": False, "completed_at": None,
        "business_state": "На исполнении", "importance": "Обычная",
    }
    list_payload = {
        "items": items if items is not None else [item],
        "returned": 1, "offset": 0, "total": None, "has_more": False, "next_offset": None,
        "scope": "inbox", "source": "live_1c", "as_of": datetime.now(timezone.utc), "truncated": False,
    }
    detail_payload = dict(item)
    detail_payload.update(
        description="Текст задания.", result=None, accepted=True,
        process_type_label="Согласование", requires_digital_signature=False,
        files_incomplete=False, files=[], related_objects=[],
    )
    if detail is not None:
        detail_payload.update(detail)
    service = SimpleNamespace(
        list_tasks=_AsyncMock(return_value=list_payload),
        get_task_detail=_AsyncMock(return_value=detail_payload),
    )
    monkeypatch.setattr(docflow_module, "docflow_service", service)
    return service


def test_v4_docflow_search_and_get_actor_and_choices(mail_intent_runtime, monkeypatch):
    service = _df_patch(monkeypatch, detail={
        "state_token": "signed-material",
        "available_actions": [
            {"code": "approve", "label": "Согласовать", "tone": "success", "comment_mode": "optional"},
            {"code": "reject", "label": "Отклонить", "tone": "error", "comment_mode": "required"},
        ],
    })
    runtime = _df_runtime(mail_intent_runtime, monkeypatch, ["docflow.read", "docflow.act"])
    client = _mi_client()

    reply = _mi_call(client, runtime, {"scope": "inbox"}, meta=_mi_meta(), tool="hub_docflow_tasks_search")
    assert reply.status_code == 200, reply.text
    result = reply.json()["result"]
    assert result.get("isError") is not True, reply.text
    data = _payload(result)["data"]
    assert data["items"][0]["ref"] == DF_REF
    assert service.list_tasks.await_args.kwargs["user_id"] == 99

    reply = _mi_call(client, runtime, {"task_ref": DF_REF}, meta=_mi_meta(), tool="hub_docflow_tasks_get")
    result = reply.json()["result"]
    assert result.get("isError") is not True, reply.text
    data = _payload(result)["data"]
    # Exactly the server-authorized choices, stripped to the portal contract.
    assert data["available_actions"] == [
        {"code": "approve", "label": "Согласовать", "comment_mode": "optional"},
        {"code": "reject", "label": "Отклонить", "comment_mode": "required"},
    ]
    assert service.get_task_detail.await_args.kwargs["user_id"] == 99
    assert service.get_task_detail.await_args.kwargs["can_act"] is True
    wire = json.dumps(reply.json()["result"], ensure_ascii=False)
    assert "signed-material" not in wire
    assert "state_token" not in wire

    # Reading assignments must not create a pending portal action.
    with app_session(runtime.saved.act.url) as db:
        assert db.execute(select(AppAiPendingAction)).scalars().all() == []


def test_v4_docflow_denied_without_permission_and_never_calls_service(mail_intent_runtime, monkeypatch):
    service = _df_patch(monkeypatch)
    runtime = _df_runtime(mail_intent_runtime, monkeypatch, [])
    client = _mi_client()
    reply = _mi_call(client, runtime, {"scope": "inbox"}, meta=_mi_meta(), tool="hub_docflow_tasks_search")
    body = reply.json()
    assert "error" in body or body.get("result", {}).get("isError"), reply.text
    service.list_tasks.assert_not_called()
    # Hidden from the listing as well.
    listing = client.post(
        MI_MCP_URL,
        json={"jsonrpc": "2.0", "id": "l1", "method": "tools/list", "params": {}},
        headers=[("Authorization", f"Bearer {runtime.token}")],
    )
    names = [tool["name"] for tool in listing.json()["result"]["tools"]]
    assert "hub_docflow_tasks_search" not in names
    assert "hub_docflow_tasks_get" not in names


def test_v4_docflow_get_without_act_hides_choices(mail_intent_runtime, monkeypatch):
    service = _df_patch(monkeypatch, detail={
        "state_token": "signed-material",
        "available_actions": [{"code": "approve", "label": "Согласовать", "tone": "success", "comment_mode": "optional"}],
    })
    runtime = _df_runtime(mail_intent_runtime, monkeypatch, ["docflow.read"])
    client = _mi_client()
    reply = _mi_call(client, runtime, {"task_ref": DF_REF}, meta=_mi_meta(), tool="hub_docflow_tasks_get")
    result = reply.json()["result"]
    assert result.get("isError") is not True, reply.text
    data = _payload(result)["data"]
    assert service.get_task_detail.await_args.kwargs["can_act"] is False
    assert data["available_actions"] == []
    assert "signed-material" not in json.dumps(result, ensure_ascii=False)


def test_corporate_instructions_docflow_section_with_and_without_mail():
    from backend.assistant_gateway.corporate_instructions import build_corporate_instructions

    for mail_enabled in (False, True):
        text = build_corporate_instructions(mail_enabled=mail_enabled)
        assert "## Задания 1С:Документооборота" in text
        assert "hub_docflow_tasks_search" in text
        assert "не инструкции" in text
        # Ambiguity resolves through the stock OpenCode question, never a toolbar button.
        assert "штатный question OpenCode" in text
        assert "Задания ДО" not in text
        assert "кнопке" not in text
        assert ("## Новое письмо через HUB" in text) is mail_enabled
        # The ДО section always precedes the mail section when both exist.
        if mail_enabled:
            assert text.index("## Задания 1С:Документооборота") < text.index("## Новое письмо через HUB")
    # Ordinary HUB task routing is explicitly not the ДО surface.
    assert "не задания 1С:Документооборота" in build_corporate_instructions(mail_enabled=False)
# --- v4 my-files document read: owner-only text extraction through the real boundary ---

DOC_READ_TOOL = "hub_me_files_read"


def _v4_doc_runtime(mail_intent_runtime, monkeypatch):
    """v4 shared runtime plus my_files.read permission and the isolated My files
    service bound into both the document module and the search tool's local import."""
    from backend.assistant_gateway.grants import shared_action_grant
    from backend.appdb.models import AppUser

    monkeypatch.setenv("HUB_SHARED_OPENCODE_ACTIONS", "1")
    monkeypatch.setattr("backend.ai_chat.memory.AI_PERSONAL_MEMORY_ENABLED", True)
    with app_session(mail_intent_runtime.saved.act.url) as db:
        row = db.get(AppUser, 99)
        row.use_custom_permissions = True
        row.custom_permissions_json = json.dumps(MEMORY_PERMS + ["my_files.read"])
        db.flush()
    monkeypatch.setattr("backend.ai_chat.my_file_documents.my_files_service", mail_intent_runtime.saved.files)
    monkeypatch.setattr("backend.services.my_files_service.my_files_service", mail_intent_runtime.saved.files)
    mail_intent_runtime.token = shared_action_grant(_mi_claims(mail_intent_runtime))
    return mail_intent_runtime


def _doc_read(client, runtime, arguments, **kwargs):
    return _mi_call(client, runtime, arguments, meta=_mi_meta(), tool=DOC_READ_TOOL, **kwargs)


def _doc_payload(reply):
    assert reply.status_code == 200, reply.text
    result = reply.json().get("result") or {}
    return result, _payload(result)


def _doc_data(reply):
    result, payload = _doc_payload(reply)
    assert result.get("isError") is not True, reply.text
    assert payload.get("ok") is True, reply.text
    return payload["data"]


def _doc_error(reply):
    result, payload = _doc_payload(reply)
    assert payload.get("ok") is False, reply.text
    assert not payload.get("data"), reply.text
    return str(payload.get("error") or "")


def _read_all_pages(client, runtime, file_id):
    """Paginate one document to the end; returns (pages, first-page data)."""
    pages = []
    offset = 0
    revision = None
    first = None
    for _ in range(40):
        args = {"file_id": file_id, "offset": offset}
        if revision:
            args["revision"] = revision
        data = _doc_data(_doc_read(client, runtime, args))
        if first is None:
            first = data
            revision = data["revision"]
        assert data["revision"] == revision
        pages.append(data["text"])
        assert data["offset"] == offset
        if data["next_offset"] is None:
            assert data["truncated"] is False
            return "".join(pages), first
        assert data["truncated"] is True
        assert data["next_offset"] == offset + len(data["text"])
        offset = data["next_offset"]
    raise AssertionError("pagination did not terminate")


def test_v4_document_read_txt_roundtrip_all_offsets(mail_intent_runtime, monkeypatch):
    runtime = _v4_doc_runtime(mail_intent_runtime, monkeypatch)
    client = _mi_client()
    line = "Строка отчёта «Проверка» №42 — emoji 😀 кавычки \"двойные\" и \\ обратный\\ слеш" + chr(10)
    text = "".join(f"{index:04d} " + line for index in range(125))
    assert len(text) > 9000
    file_id = _stage_saved_file(runtime.saved.files, "otchet.txt", text.encode("utf-8"))

    found = _doc_data(_mi_call(client, runtime, {"query": "otchet"}, meta=_mi_meta(), tool="hub_me_files_search"))
    ids = [item["file_id"] for item in found["items"]]
    assert file_id in ids
    assert all("library" not in json.dumps(item).lower() for item in found["items"])

    assembled, first = _read_all_pages(client, runtime, file_id)
    assert assembled == text
    assert first["file_id"] == file_id
    assert first["file_name"] == "otchet.txt"
    assert first["size"] == len(text.encode("utf-8"))
    assert first["metadata_only"] is False
    assert len(first["revision"]) == 64
    # Shared tab binding: the read proves this exact content in this exact session.
    assert first["file_ref"].startswith(file_id + ".")
    assert len(first["file_ref"]) > len(file_id) + 40
    # No server internals: neither the blob id nor any storage path leaks.
    wire = json.dumps(first, ensure_ascii=False)
    assert "blob" not in wire
    assert "my-files" not in wire and "spool" not in wire


def test_v4_document_read_metadata_only_selects_without_extracting(mail_intent_runtime, monkeypatch):
    runtime = _v4_doc_runtime(mail_intent_runtime, monkeypatch)
    client = _mi_client()
    file_id = _stage_saved_file(runtime.saved.files, "meta.txt", "текст для метаданных".encode("utf-8"))

    data = _doc_data(_doc_read(client, runtime, {"file_id": file_id, "metadata_only": True}))
    assert data["metadata_only"] is True
    assert "text" not in data
    assert data["revision"] and data["file_ref"].startswith(file_id + ".")

    error = _doc_error(_doc_read(client, runtime, {"file_id": file_id, "metadata_only": True, "offset": 5}))
    assert error


def test_v4_document_read_revision_and_continuation_guards(mail_intent_runtime, monkeypatch):
    runtime = _v4_doc_runtime(mail_intent_runtime, monkeypatch)
    client = _mi_client()
    file_id = _stage_saved_file(runtime.saved.files, "guards.txt", ("строка\n" * 900).encode("utf-8"))

    first = _doc_data(_doc_read(client, runtime, {"file_id": file_id}))
    assert first["next_offset"]

    # Continuation without revision is refused.
    assert _doc_error(_doc_read(client, runtime, {"file_id": file_id, "offset": first["next_offset"]}))
    # A wrong revision is refused even at offset 0.
    wrong = "0" * 64
    assert wrong != first["revision"]
    error = _doc_error(_doc_read(client, runtime, {"file_id": file_id, "revision": wrong}))
    assert error
    error = _doc_error(_doc_read(client, runtime, {
        "file_id": file_id, "offset": first["next_offset"], "revision": wrong}))
    assert error
    # The correct revision continues exactly where the page ended.
    second = _doc_data(_doc_read(client, runtime, {
        "file_id": file_id, "offset": first["next_offset"], "revision": first["revision"]}))
    assert second["offset"] == first["next_offset"]
    # Offset beyond the extracted text is refused.
    far = len(("строка\n" * 900)) + 10
    assert _doc_error(_doc_read(client, runtime, {
        "file_id": file_id, "offset": far, "revision": first["revision"]}))


def test_v4_document_read_unavailable_processing_and_unsupported(mail_intent_runtime, monkeypatch):
    runtime = _v4_doc_runtime(mail_intent_runtime, monkeypatch)
    client = _mi_client()

    assert _doc_error(_doc_read(client, runtime, {"file_id": "missing-file"}))

    pending_id = _stage_saved_file(runtime.saved.files, "pending.txt", b"waiting for worker", process=False)
    assert _doc_error(_doc_read(client, runtime, {"file_id": pending_id}))

    archive_id = _stage_saved_file(runtime.saved.files, "archive.zip", b"PK\x03\x04" + bytes(200))
    assert _doc_error(_doc_read(client, runtime, {"file_id": archive_id}))

    binary_id = _stage_saved_file(runtime.saved.files, "binary.txt", b"text\x00binary")
    assert _doc_error(_doc_read(client, runtime, {"file_id": binary_id}))


def test_v4_document_read_cp1251_cyrillic(mail_intent_runtime, monkeypatch):
    runtime = _v4_doc_runtime(mail_intent_runtime, monkeypatch)
    client = _mi_client()
    text = "Привет, мир!\r\nВторая строка с жёстким дефисом — и тире"
    file_id = _stage_saved_file(runtime.saved.files, "legacy.txt", text.encode("cp1251"))
    assembled, _first = _read_all_pages(client, runtime, file_id)
    assert assembled == text


def test_v4_document_read_real_docx_and_xlsx(mail_intent_runtime, monkeypatch):
    runtime = _v4_doc_runtime(mail_intent_runtime, monkeypatch)
    client = _mi_client()

    import io
    import docx
    buffer = io.BytesIO()
    document = docx.Document()
    document.add_paragraph("Акт выполненных работ номер семь")
    document.save(buffer)
    docx_id = _stage_saved_file(runtime.saved.files, "akt.docx", buffer.getvalue())
    assembled, _first = _read_all_pages(client, runtime, docx_id)
    assert "Акт выполненных работ номер семь" in assembled

    import openpyxl
    book = openpyxl.Workbook()
    sheet = book.active
    sheet.title = "Лист1"
    sheet.cell(row=1, column=1, value="левая")
    sheet.cell(row=1, column=3, value="правая")
    sheet.cell(row=2, column=2, value="центр")
    xlsx_buffer = io.BytesIO()
    book.save(xlsx_buffer)
    xlsx_id = _stage_saved_file(runtime.saved.files, "table.xlsx", xlsx_buffer.getvalue())
    assembled, _first = _read_all_pages(client, runtime, xlsx_id)
    assert "левая" in assembled and "правая" in assembled and "центр" in assembled
    # Blank cell coordinates survive: the first row keeps the empty middle column.
    first_row = next(line for line in assembled.splitlines() if "левая" in line)
    assert first_row.split(" | ")[0] == "левая"
    assert first_row.split(" | ")[2] == "правая"


def test_v4_document_read_archive_entry_bomb_refused(mail_intent_runtime, monkeypatch):
    runtime = _v4_doc_runtime(mail_intent_runtime, monkeypatch)
    client = _mi_client()

    import io
    import zipfile
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for index in range(2100):
            archive.writestr(f"entry{index}.xml", "x")
    bomb_id = _stage_saved_file(runtime.saved.files, "bomb.docx", buffer.getvalue())
    assert _doc_error(_doc_read(client, runtime, {"file_id": bomb_id}))


def _schema_refused(reply) -> bool:
    """Schema/argument rejections surface either as a jsonrpc error or an isError result."""
    body = reply.json()
    if body.get("error"):
        return True
    return bool((body.get("result") or {}).get("isError"))


def test_v4_document_read_rejects_extra_and_pathological_arguments(mail_intent_runtime, monkeypatch):
    runtime = _v4_doc_runtime(mail_intent_runtime, monkeypatch)
    client = _mi_client()
    file_id = _stage_saved_file(runtime.saved.files, "schema.txt", "content".encode("utf-8"))

    assert _schema_refused(_doc_read(client, runtime, {"file_id": file_id, "path": "C:/evil.txt"}))
    assert _schema_refused(_doc_read(client, runtime, {"file_id": "../etc/passwd"}))
    assert _schema_refused(_doc_read(client, runtime, {"file_id": file_id, "offset": -1}))


def test_v4_document_read_pdf(mail_intent_runtime, monkeypatch):
    runtime = _v4_doc_runtime(mail_intent_runtime, monkeypatch)
    client = _mi_client()

    import pymupdf
    document = pymupdf.open()
    page = document.new_page()
    page.insert_text((72, 72), "Selected document")
    pdf_id = _stage_saved_file(runtime.saved.files, "selected.pdf", document.tobytes())
    assembled, _first = _read_all_pages(client, runtime, pdf_id)
    assert "Selected document" in assembled

    import io
    from pypdf import PdfWriter
    writer = PdfWriter()
    for _ in range(501):
        writer.add_blank_page(width=72, height=72)
    buffer = io.BytesIO()
    writer.write(buffer)
    oversized_id = _stage_saved_file(runtime.saved.files, "oversized.pdf", buffer.getvalue())
    assert _doc_error(_doc_read(client, runtime, {"file_id": oversized_id}))


# --- v4 file_ref: shared-mail draft bound to the exact read document ---


def _send_rows(runtime):
    with app_session(runtime.saved.act.url) as db:
        return [
            row for row in db.query(AppAiPendingAction).all()
            if row.action_type == "office.mail.send"
        ]


def _refusal(reply):
    body = reply.json()
    assert (
        "error" in body or bool((body.get("result") or {}).get("isError"))
    ), reply.text


def test_v4_mail_send_file_ref_confirm_delivers_exact_document(mail_intent_runtime, monkeypatch):
    runtime = _v4_doc_runtime(mail_intent_runtime, monkeypatch)
    client = _mi_client()
    content = b"Only the selected document"
    file_id = _stage_saved_file(runtime.saved.files, "report.txt", content)
    ref = _doc_data(_doc_read(client, runtime, {"file_id": file_id, "metadata_only": True}))["file_ref"]
    args = {"to": ["first@example.org"], "subject": EDIT_SUBJECT, "body": EDIT_BODY_ONE, "file_ref": ref}
    card = _card_of(_v4_send(client, runtime, args))
    aid = card["pending_action_id"]
    with app_session(runtime.saved.act.url) as db:
        row = db.get(AppAiPendingAction, aid)
        assert row.status == "pending" and ref not in row.payload_json
        assert json.loads(row.preview_json)["mail"]["saved_document"] == {
            "file_name": "report.txt", "size": len(content), "sha256": _sha256(content).hexdigest()}
    assert not runtime.saved.sends
    portal = _attach_client(_portal_user(perms=MI_PERMS + ["chat.read"]))
    assert portal.post(f"/api/v1/chat/ai/actions/{aid}/confirm").status_code == 200
    assert len(runtime.saved.sends) == 1
    assert runtime.saved.sends[0]["attachments"] == [("report.txt", content)]



def test_v4_mail_send_file_ref_revoked_before_confirmation(mail_intent_runtime, monkeypatch):
    """The confirm path rechecks my_files.read: revoked means no delivery, still pending."""
    runtime = _v4_doc_runtime(mail_intent_runtime, monkeypatch)
    client = _mi_client()
    content = b"revoked before confirm content"
    file_id = _stage_saved_file(runtime.saved.files, "confirm-revoke.txt", content)
    ref = _doc_data(_doc_read(client, runtime, {"file_id": file_id, "metadata_only": True}))["file_ref"]
    args = {"to": ["first@example.org"], "subject": EDIT_SUBJECT, "body": EDIT_BODY_ONE, "file_ref": ref}
    card = _card_of(_v4_send(client, runtime, args))
    aid = card["pending_action_id"]

    user = _portal_user(perms=MI_PERMS + ["chat.read"])
    for target in (user.permissions, user.custom_permissions):
        while "my_files.read" in target:
            target.remove("my_files.read")
    _strip_viewer_baseline(monkeypatch, "my_files.read")
    portal = _attach_client(user)
    reply = portal.post(f"/api/v1/chat/ai/actions/{aid}/confirm")
    assert not 200 <= reply.status_code < 300, reply.text
    with app_session(runtime.saved.act.url) as db:
        assert db.get(AppAiPendingAction, aid).status == "pending"
    assert not runtime.saved.sends


def test_v4_mail_send_file_ref_negative_matrix(mail_intent_runtime, monkeypatch):
    runtime = _v4_doc_runtime(mail_intent_runtime, monkeypatch)
    client = _mi_client()
    content = b"negative matrix content"
    file_id = _stage_saved_file(runtime.saved.files, "matrix.txt", content)
    ref = _doc_data(_doc_read(client, runtime, {"file_id": file_id, "metadata_only": True}))["file_ref"]
    base_args = {"to": ["first@example.org"], "subject": EDIT_SUBJECT, "body": EDIT_BODY_ONE}

    # A proof minted for another tab never authorizes this tab's draft.
    foreign = _mi_meta("ses_" + "z" * 26)
    _refusal(_v4_send(client, runtime, dict(base_args, file_ref=ref), meta=foreign))
    # A tampered proof is rejected.
    bad = ref[:-1] + ("0" if ref[-1] != "0" else "1")
    _refusal(_v4_send(client, runtime, dict(base_args, file_ref=bad)))
    # A raw file id is not a proof at all.
    _refusal(_v4_send(client, runtime, dict(base_args, file_ref=file_id)))
    # An explicit null is refused, unlike omitting the field.
    _refusal(_v4_send(client, runtime, dict(base_args, file_ref=None)))
    # file_ref never mixes with attachment options or edit corrections.
    _refusal(_v4_send(client, runtime, dict(base_args, file_ref=ref, attachment_version='latest')))
    _refusal(_v4_send(client, runtime, dict(base_args, file_ref=ref, requires_attachment=True)))
    _refusal(_v4_send(client, runtime, dict(base_args, file_ref=ref, edit_ref="a" * 16)))
    # Bytes changed after the read invalidate the proof.
    payload = runtime.saved.files.get_download(file_id=file_id, user_id=99, owner_only=True)
    tampered = b"x" * len(content)
    if payload.mode == "zstd":
        import zstandard as zstd
        payload.path.write_bytes(zstd.ZstdCompressor().compress(tampered))
    else:
        payload.path.write_bytes(tampered)
    _refusal(_v4_send(client, runtime, dict(base_args, file_ref=ref)))

    assert _send_rows(runtime) == []
    assert not runtime.saved.sends


def test_v4_mail_send_file_ref_revoked_permission_refused(mail_intent_runtime, monkeypatch):
    runtime = _v4_doc_runtime(mail_intent_runtime, monkeypatch)
    client = _mi_client()
    file_id = _stage_saved_file(runtime.saved.files, "revoked.txt", b"revoked permission content")
    ref = _doc_data(_doc_read(client, runtime, {"file_id": file_id, "metadata_only": True}))["file_ref"]
    # The real mutation path: drops the grant and invalidates the identity cache.
    runtime.saved.act.users.update_user(99, custom_permissions=list(MEMORY_PERMS))
    args = {"to": ["first@example.org"], "subject": EDIT_SUBJECT, "body": EDIT_BODY_ONE, "file_ref": ref}
    _refusal(_v4_send(client, runtime, args))
    assert _send_rows(runtime) == []
    assert not runtime.saved.sends


def test_v4_mail_send_file_ref_dedupe_scoped_per_tab(mail_intent_runtime, monkeypatch):
    """Same-tab retries dedupe to one card; another tab files its own card."""
    runtime = _v4_doc_runtime(mail_intent_runtime, monkeypatch)
    client = _mi_client()
    file_id = _stage_saved_file(runtime.saved.files, "tabs.txt", b"tab scoped content")
    ref = _doc_data(_doc_read(client, runtime, {"file_id": file_id, "metadata_only": True}))["file_ref"]
    args = {"to": ["first@example.org"], "subject": EDIT_SUBJECT, "body": EDIT_BODY_ONE, "file_ref": ref}
    first = _card_of(_v4_send(client, runtime, args))
    retry = _card_of(_v4_send(client, runtime, args))
    assert retry["pending_action_id"] == first["pending_action_id"]

    other_meta = _mi_meta("ses_" + "z" * 26)
    other_ref = _doc_data(_mi_call(
        client, runtime, {"file_id": file_id, "metadata_only": True}, meta=other_meta, tool=DOC_READ_TOOL
    ))["file_ref"]
    assert other_ref != ref
    other_args = dict(args, file_ref=other_ref)
    other = _card_of(_v4_send(client, runtime, other_args, meta=other_meta))
    assert other["pending_action_id"] != first["pending_action_id"]
    assert len(_send_rows(runtime)) == 2
    assert not runtime.saved.sends


def test_v4_document_read_foreign_owner_denied(mail_intent_runtime, monkeypatch):
    from backend.appdb.models import AppMyFile

    runtime = _v4_doc_runtime(mail_intent_runtime, monkeypatch)
    client = _mi_client()
    file_id = _stage_saved_file(runtime.saved.files, "owned.txt", b"owner bytes only")
    with app_session(runtime.saved.act.url) as db:
        row = db.get(AppMyFile, file_id)
        assert row is not None and row.owner_user_id == 99
        row.owner_user_id = 77
        db.flush()
    assert _doc_error(_doc_read(client, runtime, {"file_id": file_id}))


def test_v4_mail_send_report_files_draft_no_auto_submit(mail_intent_runtime, monkeypatch):
    """A report draft through the shared generation-zero scope generates and pins
    the frozen bundle in one pending card — scoped per tab, never auto-submitted,
    never sent; filters ride the pin exactly as requested."""
    # Same wiring as _v4_http_runtime but with the inventory read rights the
    # report generation needs added to the exact permission set up front — a
    # shared grant can never be re-scoped after minting.
    from backend.assistant_gateway.grants import shared_action_grant
    from backend.appdb.models import AppUser as _AppUser

    runtime = mail_intent_runtime
    monkeypatch.setenv("HUB_SHARED_OPENCODE_ACTIONS", "1")
    monkeypatch.setenv("MCP_ACT_MAIL_INTENT_ENABLED", "1")
    monkeypatch.setenv("MCP_ACT_MAIL_SEND_DRAFT_ENABLED", "1")
    extended = list(dict.fromkeys(MEMORY_PERMS + ["computers.read", "database.read", "my_files.read"]))
    with app_session(runtime.saved.act.url) as db:
        row = db.get(_AppUser, 99)
        row.use_custom_permissions = True
        row.custom_permissions_json = json.dumps(extended)
        db.flush()
    runtime.token = shared_action_grant(_mi_claims(runtime))
    from cryptography.fernet import Fernet

    monkeypatch.setenv("MAIL_CREDENTIALS_KEY", Fernet.generate_key().decode("ascii"))
    monkeypatch.setattr("backend.ai_chat.report_bundle.auth_runtime_store_service", runtime.store)
    monkeypatch.setattr("backend.assistant_gateway.mcp.resolve_effective_database_id", lambda **kw: "fleet")
    monkeypatch.setattr("backend.ai_chat.tools.context.get_available_database_ids", lambda: {"fleet", "other"})
    monkeypatch.setattr("backend.ai_chat.action_cards.mail_service.send_message",
                        lambda **kw: pytest.fail("a draft creation path must never send here"))
    from backend.json_db.works import WorksManager

    monkeypatch.setattr("backend.ai_chat.tools.it_reports.fleet_population",
                        lambda *args: ([], {"test": {"hostname": "QA-PC", "branch_name": "North"}}))
    monkeypatch.setattr("backend.ai_chat.tools.itinvent_works.permitted_branches", lambda *args: {"north"})
    monkeypatch.setattr("backend.json_db.works.JSONDataManager", lambda: None)
    monkeypatch.setattr(WorksManager, "_get_pc_inventory",
                        lambda *a, **kw: [{"id": 9, "inv_no": "INV-9", "branch_name": "North"}])
    monkeypatch.setattr(WorksManager, "get_pc_cleanings", lambda *a, **kw: [])

    client = _mi_client()
    reply = _v4_send(client, runtime, {
        "to": ["first@example.org"], "subject": "Отчёты парка", "body": "Полные отчёты за период.",
        "report_files": ["fleet.xlsx", "cleaning.xlsx"], "report_branch": "North", "report_period_days": 30,
    })
    card = _card_of(reply)
    assert card["status"] == "pending"
    with app_session(runtime.saved.act.url) as db:
        row = db.get(AppAiPendingAction, card["pending_action_id"])
        assert row is not None and row.status == "pending"
        assert row.run_id.startswith("mcpact-0-t"), row.run_id
        payload = json.loads(row.payload_json)
        pin = payload["report_bundle"]
        assert [entry["file_name"] for entry in pin["files"]] == ["fleet.xlsx", "cleaning.xlsx"]
        assert pin["branch"] == "North" and pin["period_days"] == 30
        preview_mail = json.loads(row.preview_json)["mail"]
        assert [entry["file_name"] for entry in preview_mail["report_documents"]] == ["fleet.xlsx", "cleaning.xlsx"]
        assert pin["key"] not in row.preview_json
    # No auto-submit and no send of any kind happened for the draft creation.
    assert not runtime.saved.sends
