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
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import select

import backend.assistant_gateway.mcp as assistant_mcp  # noqa: E402
from backend.api import deps
from backend.api.v1 import chat as chat_api
from backend.assistant_gateway.grants import assistant_binding_id, assistant_session_generation
from backend.appdb.db import app_session  # noqa: E402
from backend.appdb.models import AppAiPendingAction  # noqa: E402
from backend.chat.db import chat_session  # noqa: E402
from backend.chat.models import ChatMessage  # noqa: E402

from test_assistant_mcp_act_draft import (  # noqa: E402
    TASK_DRAFT,
    MAIL_DRAFT,
    act_runtime,  # noqa: F401  (fixture)
    task_directory,  # noqa: F401  (fixture)
    _claims,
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
