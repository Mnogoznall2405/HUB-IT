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

import json
from hashlib import sha256 as _sha256
from types import SimpleNamespace
from unittest.mock import Mock as _Mock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import select

import backend.assistant_gateway.mcp as assistant_mcp  # noqa: E402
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

    assert read() == {"action_type": "office.mail.send", "status": "pending", "success": False}
    content = b"chain-exact-bytes"
    file_id = _stage_saved_file(runtime.saved.files, "report.docx", content)
    portal = _attach_client(_portal_user(perms=MI_PERMS + ["chat.read"]))
    attached = portal.post(f"/api/v1/chat/ai/actions/desktop/{original_id}/attach-document",
                           json=_attach_body(file_id, _sha256(content).hexdigest()))
    assert attached.status_code == 200, attached.text
    # The original id now resolves through the superseded chain to the pending replacement.
    assert read() == {"action_type": "office.mail.send", "status": "pending", "success": False}
    # A foreign tab never reads the chain.
    foreign = _mi_call(client, runtime, {"pending_action_id": original_id}, meta=_mi_meta("ses_" + "z" * 26),
                       tool="hub_assistant_card_status")
    assert foreign.status_code != 200 or foreign.json()["result"].get("isError"), foreign.text
    confirm = portal.post(f"/api/v1/chat/ai/actions/{attached.json()['id']}/confirm")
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
