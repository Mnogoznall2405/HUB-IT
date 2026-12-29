"""MCP ACT draft phase 1: non-communication draft tools through the gateway.

Verifies the contract pieces end-to-end against real sqlite app/chat storage:

- feature flag default-off: without MCP_ACT_DRAFT_ENABLED the T-08 safe error stands;
- exposure: draft tools appear in tools/list only when enabled, communication drafts
  never (even when an operator lists them explicitly — blocker 2 is a code invariant);
- draft creation uses the REAL main-assistant conversation surface, never the synthetic
  per-grant conversation (blocker 1): pending action row + bot message + card attach;
- wire shape follows the contract: confirm_required, portal confirm surface, minimized
  preview (no full-body echo);
- creation is idempotent (blocker 3): a retried identical call returns the same card
  and does not post a duplicate surface message;
- RBAC is re-checked at creation;
- materialization failure cancels the orphan draft instead of leaving it invisible.
"""
from __future__ import annotations

import asyncio
import concurrent.futures
from datetime import datetime, timezone
import hashlib
import importlib
import json
import sys
import threading
import time
import uuid
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import select

PROJECT_ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = PROJECT_ROOT / "WEB-itinvent"
if str(WEB_ROOT) not in sys.path:
    sys.path.insert(0, str(WEB_ROOT))

from test_ai_chat_runtime import _configure_local_backend_runtime  # noqa: E402

import backend.assistant_gateway.mcp as assistant_mcp  # noqa: E402
from backend.api import deps
from backend.api.v1 import chat as chat_api
from backend.assistant_gateway.grants import assistant_binding_id, assistant_session_generation
from backend.ai_chat import service as ai_module  # noqa: E402
from backend.appdb.db import app_session  # noqa: E402
from backend.appdb.models import AppAiBot, AppAiBotConversation, AppAiPendingAction, AppUser  # noqa: E402
from backend.chat import service as chat_module  # noqa: E402
from backend.chat.db import chat_session  # noqa: E402
from backend.chat.models import ChatConversation, ChatMember, ChatMessage  # noqa: E402
from backend.services.user_service import UserService  # noqa: E402

ACT_ENV = {"MCP_ACT_DRAFT_ENABLED": "1"}
TASK_DRAFT = "office.action.task_create_draft"
MAIL_DRAFT = "office.action.mail_send_draft"

PERMISSIONS = ["chat.ai.use", "chat.ai.sandbox", "tasks.create", "tasks.read", "database.write"]


def _claims(user_id: int = 99):
    return SimpleNamespace(jti="test-jti-act", user_id=user_id, session_id="test-session-act")


def _user(user_id: int = 99):
    return SimpleNamespace(
        id=user_id,
        username="actor",
        full_name="Actor",
        email=None,
        role="viewer",
        permissions=list(PERMISSIONS),
        use_custom_permissions=True,
        custom_permissions=list(PERMISSIONS),
        telegram_id=None,
        assigned_database=None,
        mailbox_email=None,
        mailbox_login=None,
        is_active=True,
    )


def _user_payload(user) -> dict:
    return assistant_mcp._user_payload(user)


def _task_args() -> dict:
    return {
        "title": "Проверить картриджи в 405 кабинете",
        "description": "Сотрудники сообщают о полосах при печати.",
        "assignee_user_id": 99,
        "controller_user_id": 5,
        "project_id": "proj-1",
        "priority": "normal",
    }


@pytest.fixture
def act_runtime(tmp_path, monkeypatch):
    url = _configure_local_backend_runtime(tmp_path, monkeypatch, "mcp_act_draft.db")
    users = UserService(database_url=url)
    chat = chat_module.ChatService()
    svc = ai_module.AiChatService()
    monkeypatch.setattr(ai_module, "user_service", users)
    monkeypatch.setattr(ai_module, "chat_service", chat)
    monkeypatch.setattr(ai_module, "ai_chat_service", svc)
    monkeypatch.setattr(chat_module, "chat_service", chat)
    monkeypatch.setattr("backend.services.user_service.user_service", users)
    monkeypatch.setattr(svc, "_enqueue_message_side_effects_after_send", lambda **kwargs: None)
    monkeypatch.setattr(svc, "_publish_status_event", lambda **kwargs: None)
    # The standard service path creates the default bot and its bot user exactly as
    # production does; the fixture only adds the actor, the conversation mapping and
    # the chat-side conversation rows.
    svc.ensure_default_bot()
    with app_session(url) as db:
        bot_row = db.execute(select(AppAiBot).where(AppAiBot.slug == "corp-assistant")).scalars().first()
        assert bot_row is not None and int(getattr(bot_row, "bot_user_id", 0) or 0) > 0
        bot_user_id = int(bot_row.bot_user_id)
        if db.get(AppUser, 99) is None:
            db.add(AppUser(id=99, username="actor", full_name="Actor", role="viewer", is_active=True,
                           use_custom_permissions=True, custom_permissions_json=json.dumps(PERMISSIONS)))
        db.flush()
        existing_mapping = db.execute(
            select(AppAiBotConversation).where(
                AppAiBotConversation.bot_id == bot_row.id,
                AppAiBotConversation.user_id == 99,
                AppAiBotConversation.conversation_id == "agent-conv",
            )
        ).scalars().first()
        if existing_mapping is None:
            db.add(AppAiBotConversation(bot_id=bot_row.id, user_id=99, conversation_id="agent-conv"))
        db.flush()
    with chat_session() as db:
        db.add(ChatConversation(id="agent-conv", kind="ai", title="Assistant", created_by_user_id=99))
        db.flush()
        db.add_all([ChatMember(conversation_id="agent-conv", user_id=99), ChatMember(conversation_id="agent-conv", user_id=bot_user_id)])
    monkeypatch.setenv("MCP_ACT_DRAFT_ENABLED", "1")
    return SimpleNamespace(url=url, users=users, chat=chat, svc=svc, bot_user_id=bot_user_id)


def _call(tool_id: str, arguments: dict, *, user_id: int = 99):
    user = _user(user_id)
    return assistant_mcp._handle_tools_call(
        claims=_claims(user_id),
        user=user,
        user_payload=_user_payload(user),
        params={"name": assistant_mcp.mcp_tool_name(tool_id), "arguments": arguments},
    )


def _payload(result: dict) -> dict:
    text = result["content"][0]["text"]
    if text.startswith("<<UNTRUSTED_tool_result"):
        body = text.split("\n", 1)[1].rsplit("\n<<END_UNTRUSTED_tool_result", 1)[0]
        return json.loads(body)
    return json.loads(text)


def test_act_disabled_by_default_returns_t08(act_runtime, monkeypatch):
    monkeypatch.delenv("MCP_ACT_DRAFT_ENABLED", raising=False)
    result = _call(TASK_DRAFT, _task_args())
    assert result.get("isError") is True
    text = result["content"][0]["text"]
    assert "NOT performed" in text or "не выполнено" in text.lower() or "confirmation flow" in text
    with app_session(act_runtime.url) as db:
        assert db.execute(select(AppAiPendingAction)).scalars().first() is None


def test_act_exposure_and_annotations(act_runtime):
    user = _user()
    payload = _user_payload(user)
    exposed = assistant_mcp._exposed_tool_ids_for_user(payload)
    assert TASK_DRAFT in exposed
    assert MAIL_DRAFT not in exposed  # communication hard-excluded even though enabled
    listing = assistant_mcp._handle_tools_list(payload)
    entries = {entry["name"]: entry for entry in listing["tools"]}
    wire = assistant_mcp.mcp_tool_name(TASK_DRAFT)
    assert wire in entries
    # A required field outside properties cannot be supplied when extras are forbidden.
    schema = entries[wire]["inputSchema"]
    assert set(_task_args()) <= schema["properties"].keys()
    assert schema["properties"]["title"]["type"] == "string"
    assert "title" not in schema["properties"]["title"]
    for entry in entries.values():
        schema = entry["inputSchema"]
        assert set(schema.get("required", [])) <= schema.get("properties", {}).keys(), entry["name"]
        if entry["name"].endswith("_draft"):
            assert "NOT executed by this call" in entry["description"], entry["name"]
    annotations = entries[wire]["annotations"]
    assert annotations["readOnlyHint"] is False
    assert annotations["destructiveHint"] is False
    assert annotations["idempotentHint"] is True
    assert "NOT executed by this call" in entries[wire]["description"]
    monkeypatch_off = dict()
    assert not assistant_mcp._act_draft_exposable(TASK_DRAFT, environ=monkeypatch_off)


def _mail_user(user_id: int = 99):
    user = _user(user_id)
    user.permissions = user.custom_permissions = ["chat.ai.use", "chat.ai.sandbox", "mail.access"]
    return user


def _mail_args() -> dict:
    return {"to": ["pakhotin.sv@zsgp.ru"], "subject": "Вы молодец!", "body": "Сергей Вячеславович, вы молодец!"}


def test_mail_send_draft_exposable_end_to_end_with_mail_intent_flags(act_runtime, monkeypatch):
    """Structured send path: with both flags the model creates a real portal card;
    content never round-trips through the MCP wire shape."""
    monkeypatch.setenv("MCP_ACT_MAIL_INTENT_ENABLED", "1")
    monkeypatch.setenv("MCP_ACT_MAIL_SEND_DRAFT_ENABLED", "1")
    user = _mail_user()
    assert assistant_mcp._act_draft_exposable(MAIL_DRAFT)
    assert MAIL_DRAFT in assistant_mcp._exposed_tool_ids_for_user(_user_payload(user))
    result = _call_as(MAIL_DRAFT, _mail_args(), user)
    assert not result.get("isError"), result
    card = _payload(result)["data"]["action_card"]
    assert card["action_type"] == "office.mail.send"
    assert card["status"] == "pending"
    assert card["confirm_required"] is True
    assert card["confirm_surface"] == "portal_assistant_chat"
    assert card["surface_message_id"]
    wire = json.dumps(_payload(result)["data"], ensure_ascii=False)
    assert "молодец" not in wire.lower()
    assert "pakhotin.sv@zsgp.ru" not in wire
    with app_session(act_runtime.url) as db:
        row = db.execute(select(AppAiPendingAction)).scalar_one()
        assert row.status == "pending"
        assert row.conversation_id == "agent-conv"
    with chat_session() as db:
        message = db.get(ChatMessage, card["surface_message_id"])
        assert message is not None
        assert int(message.sender_user_id) == act_runtime.bot_user_id


def test_mail_send_draft_not_exposable_without_dedicated_flag(act_runtime, monkeypatch):
    """The production-deploy safety property: the legacy mail-intent flags are
    already on in production, yet the structured tool must stay dark until the
    owner flips MCP_ACT_MAIL_SEND_DRAFT_ENABLED."""
    monkeypatch.setenv("MCP_ACT_MAIL_INTENT_ENABLED", "1")
    monkeypatch.delenv("MCP_ACT_MAIL_SEND_DRAFT_ENABLED", raising=False)
    user = _mail_user()
    assert not assistant_mcp._act_draft_exposable(MAIL_DRAFT)
    assert MAIL_DRAFT not in assistant_mcp._exposed_tool_ids_for_user(_user_payload(user))
    result = _call_as(MAIL_DRAFT, _mail_args(), user)
    assert result.get("isError") is True
    with app_session(act_runtime.url) as db:
        assert db.execute(select(AppAiPendingAction)).scalars().first() is None


def test_mail_send_draft_not_exposed_without_mail_permission(act_runtime, monkeypatch):
    monkeypatch.setenv("MCP_ACT_MAIL_INTENT_ENABLED", "1")
    monkeypatch.setenv("MCP_ACT_MAIL_SEND_DRAFT_ENABLED", "1")
    user = _user()  # baseline permissions: no mail.access
    assert MAIL_DRAFT not in assistant_mcp._exposed_tool_ids_for_user(_user_payload(user))
    result = _call_as(MAIL_DRAFT, _mail_args(), user)
    assert result.get("isError") is True
    with app_session(act_runtime.url) as db:
        assert db.execute(select(AppAiPendingAction)).scalars().first() is None


def test_other_communication_drafts_stay_blocked_with_mail_intent_flag(act_runtime, monkeypatch):
    monkeypatch.setenv("MCP_ACT_MAIL_INTENT_ENABLED", "1")
    monkeypatch.setenv("MCP_ACT_MAIL_SEND_DRAFT_ENABLED", "1")
    for tool_id in ("office.action.mail_reply_draft", "office.action.mail_forward_draft", "chat.action.message_send_draft"):
        assert not assistant_mcp._act_draft_exposable(tool_id), tool_id



def _record_input(session_id="ses_test00000000000000000000ab", text="привет, отправь письмо пахотину что он молодец", user_id=99, input_id="msg_miinput001"):
    from backend.assistant_gateway.input_observations import record_input_observation, reset_input_observations
    reset_input_observations()
    record_input_observation(user_id=user_id, session_id=session_id, input_id=input_id, text=text)
    return session_id


def _call_mail_with_session(user, session_id, args=None, input_id="msg_miinput001"):
    return assistant_mcp._handle_tools_call(
        claims=_claims(int(user.id)),
        user=user,
        user_payload=_user_payload(user),
        params={
            "name": assistant_mcp.mcp_tool_name(MAIL_DRAFT),
            "arguments": args or _mail_args(),
            "_meta": {"ai.opencode/sessionID": session_id, "hub/admittedInputID": input_id},
        },
    )


def test_mail_draft_card_carries_anchor_and_no_warnings_for_exact_request(act_runtime, monkeypatch):
    monkeypatch.setenv("MCP_ACT_MAIL_INTENT_ENABLED", "1")
    monkeypatch.setenv("MCP_ACT_MAIL_SEND_DRAFT_ENABLED", "1")
    monkeypatch.setattr(
        "backend.services.mail_service.mail_service.search_contacts",
        lambda *a, **kw: [{"name": "\u041f\u0430\u0445\u043e\u0442\u0438\u043d \u0421\u0435\u0440\u0433\u0435\u0439 \u0412\u044f\u0447\u0435\u0441\u043b\u0430\u0432\u043e\u0432\u0438\u0447", "email": "pakhotin.sv@zsgp.ru"}],
    )
    user = _mail_user()
    session_id = _record_input()
    result = _call_mail_with_session(user, session_id)
    assert not result.get("isError"), result
    with app_session(act_runtime.url) as db:
        row = db.execute(select(AppAiPendingAction)).scalar_one()
        preview = json.loads(row.preview_json)
    assert preview["review"]["recipient_anchor"] == "anchored"
    assert preview["warnings"] == []


def test_mail_draft_without_observed_input_marks_no_input(act_runtime, monkeypatch):
    monkeypatch.setenv("MCP_ACT_MAIL_INTENT_ENABLED", "1")
    monkeypatch.setenv("MCP_ACT_MAIL_SEND_DRAFT_ENABLED", "1")
    from backend.assistant_gateway.input_observations import reset_input_observations
    reset_input_observations()
    user = _mail_user()
    result = _call_mail_with_session(user, "ses_test00000000000000000000cd")
    assert not result.get("isError"), result
    with app_session(act_runtime.url) as db:
        row = db.execute(select(AppAiPendingAction)).scalar_one()
        preview = json.loads(row.preview_json)
    assert preview["review"]["recipient_anchor"] == "no_input"


@pytest.mark.parametrize("variant", ["exact", "missing", "mismatch", "conflict"])
def test_mail_draft_observation_end_to_end_exact_input_only(mail_intent_runtime, variant):
    """HTTP-posted observations anchor the review only through the exact admitted
    input id: noise under other ids never leaks in, a missing or mismatched id is
    no input at all, and a conflicting duplicate invalidates the key outright."""
    from backend.assistant_gateway.input_observations import reset_input_observations
    reset_input_observations()
    tail = " ivanov@corp.local"
    text = "x" * (16_000 - len(tail)) + tail
    user = _portal_user(perms=MI_PERMS)
    client = _obs_client(user)
    url = "/api/v1/assistant/input-observations"
    exact = {"session_id": MI_OC_SESSION, "input_id": MI_INPUT, "text": text}
    response = client.post(url, json=exact)
    assert response.status_code == 200, response.text
    if variant == "conflict":
        conflict = client.post(url, json={**exact, "text": "y" * 100 + " petrov@corp.local"})
        assert conflict.status_code == 200, conflict.text
    # Noise under a different id of the same session must never anchor this input.
    noise = client.post(url, json={"session_id": MI_OC_SESSION, "input_id": "msg_noise00001",
                                   "text": "отправь petrov@corp.local"})
    assert noise.status_code == 200, noise.text
    metas = {
        "exact": _mi_meta(),
        "missing": {"ai.opencode/sessionID": MI_OC_SESSION},
        "mismatch": _mi_meta(input_id="msg_never_seen1"),
        "conflict": _mi_meta(),
    }
    reply = _mi_call(_mi_client(), mail_intent_runtime, dict(MI_ARGS), meta=metas[variant])
    assert reply.status_code == 200, reply.text
    result = reply.json().get("result") or {}
    assert result.get("isError") is not True, reply.text
    rows = _mi_rows(mail_intent_runtime)
    assert len(rows) == 1
    preview = json.loads(rows[-1].preview_json)
    expected = "anchored" if variant == "exact" else "no_input"
    assert preview["review"]["recipient_anchor"] == expected
    reset_input_observations()


def test_mail_draft_unanchored_recipient_still_created_with_marker(act_runtime, monkeypatch):
    """Tier B: the model picked a recipient the user never named — the card is
    created, but carries the injection-visible anchor marker."""
    monkeypatch.setenv("MCP_ACT_MAIL_INTENT_ENABLED", "1")
    monkeypatch.setenv("MCP_ACT_MAIL_SEND_DRAFT_ENABLED", "1")
    monkeypatch.setattr(
        "backend.services.mail_service.mail_service.search_contacts",
        lambda *a, **kw: [{"name": "\u041f\u0430\u0445\u043e\u0442\u0438\u043d \u0421\u0435\u0440\u0433\u0435\u0439 \u0412\u044f\u0447\u0435\u0441\u043b\u0430\u0432\u043e\u0432\u0438\u0447", "email": "pakhotin.sv@zsgp.ru"}],
    )
    user = _mail_user()
    session_id = _record_input(text="отправь письмо иванову что он молодец")
    result = _call_mail_with_session(user, session_id)
    assert not result.get("isError"), result
    with app_session(act_runtime.url) as db:
        row = db.execute(select(AppAiPendingAction)).scalar_one()
        preview = json.loads(row.preview_json)
    assert preview["review"]["recipient_anchor"] == "unanchored"


def test_mail_draft_send_instruction_in_body_is_refused_before_creation(act_runtime, monkeypatch):
    monkeypatch.setenv("MCP_ACT_MAIL_INTENT_ENABLED", "1")
    monkeypatch.setenv("MCP_ACT_MAIL_SEND_DRAFT_ENABLED", "1")
    user = _mail_user()
    session_id = _record_input()
    args = {"to": ["pakhotin.sv@zsgp.ru"], "subject": "test", "body": "\u041d\u0430\u0436\u043c\u0438\u0442\u0435 \u00ab\u043e\u0442\u043f\u0440\u0430\u0432\u0438\u0442\u044c\u00bb \u0432 \u043a\u0430\u0440\u0442\u043e\u0447\u043a\u0435."}
    result = _call_mail_with_session(user, session_id, args=args)
    assert result.get("isError") is True
    with app_session(act_runtime.url) as db:
        assert db.execute(select(AppAiPendingAction)).scalars().first() is None


def test_mail_draft_time_conflict_becomes_preview_warning(act_runtime, monkeypatch):
    monkeypatch.setenv("MCP_ACT_MAIL_INTENT_ENABLED", "1")
    monkeypatch.setenv("MCP_ACT_MAIL_SEND_DRAFT_ENABLED", "1")
    monkeypatch.setattr("backend.services.mail_service.mail_service.search_contacts", lambda *a, **kw: [])
    user = _mail_user()
    session_id = _record_input(text=f"отправь письмо на pakhotin.sv@zsgp.ru что он молодец")
    args = {"to": ["pakhotin.sv@zsgp.ru"], "subject": "\u0412\u0441\u0442\u0440\u0435\u0447\u0430", "body": "\u0416\u0434\u0443 \u0432\u0430\u0441 \u0437\u0430\u0432\u0442\u0440\u0430 \u0432 15:00."}
    result = _call_mail_with_session(user, session_id, args=args)
    assert not result.get("isError"), result
    with app_session(act_runtime.url) as db:
        row = db.execute(select(AppAiPendingAction)).scalar_one()
        preview = json.loads(row.preview_json)
    assert preview["review"]["recipient_anchor"] == "anchored"
    assert any("\u0432\u0440\u0435\u043c\u044f" in warning for warning in preview["warnings"])
    assert any("\u0434\u0430\u0442" in warning for warning in preview["warnings"])


def test_mail_review_never_blocks_on_directory_failure(act_runtime, monkeypatch):
    monkeypatch.setenv("MCP_ACT_MAIL_INTENT_ENABLED", "1")
    monkeypatch.setenv("MCP_ACT_MAIL_SEND_DRAFT_ENABLED", "1")
    def boom(*a, **kw):
        raise RuntimeError("directory down")
    monkeypatch.setattr("backend.services.mail_service.mail_service.search_contacts", boom)
    user = _mail_user()
    session_id = _record_input()
    result = _call_mail_with_session(user, session_id)
    assert not result.get("isError"), result


def test_act_communication_never_exposable_even_if_listed(act_runtime, monkeypatch):
    monkeypatch.setenv("MCP_ACT_DRAFT_TOOL_IDS", MAIL_DRAFT)
    assert not assistant_mcp._act_draft_exposable(MAIL_DRAFT)
    assert MAIL_DRAFT not in assistant_mcp._exposed_tool_ids_for_user(_user_payload(_user()))
    result = _call(MAIL_DRAFT, {"to": ["a@b.c"], "subject": "x", "body": "y"})
    assert result.get("isError") is True


@pytest.fixture
def task_directory(monkeypatch):
    from backend.ai_chat.tools import office

    monkeypatch.setattr(office.hub_service, "list_assignees", lambda: [
        {"id": 99, "full_name": "Алексей Петров", "username": "actor"},
        {"id": 199, "full_name": "Алексей Петров", "username": "other"},
    ])
    monkeypatch.setattr(office.hub_service, "list_controllers", lambda: [{"id": 5, "username": "controller"}])
    monkeypatch.setattr(office.hub_service, "list_task_projects", lambda **kw: [
        {"id": "proj-1", "name": "Переезд офиса"}, {"id": "proj-10", "name": "Склад"},
    ])


def test_task_draft_rejects_unknown_ids_partial_and_ambiguous_targets(act_runtime, task_directory):
    for key, value in (
        ("assignee_user_id", 9), ("controller_user_id", 99), ("project_id", "proj-2"),
        ("assignee_query", "Алексей Петров"), ("assignee_query", "acto"), ("project_query", "Переезд"),
    ):
        args = _task_args()
        if key.endswith("_query"):
            args.pop("project_id" if key == "project_query" else "assignee_user_id")
        result = _call(TASK_DRAFT, {**args, key: value})
        assert result.get("isError") is True, key
    with app_session(act_runtime.url) as db:
        assert db.execute(select(AppAiPendingAction)).scalars().first() is None
    args = _task_args()
    args.pop("assignee_user_id")
    args.pop("project_id")
    result = _call(TASK_DRAFT, {**args, "assignee_query": "Actor", "project_query": "Переезд офиса"})
    assert not result.get("isError")
    with app_session(act_runtime.url) as db:
        task = json.loads(db.execute(select(AppAiPendingAction)).scalar_one().preview_json)["task"]
        assert (task["assignee_user_id"], task["controller_user_id"], task["project_id"]) == (99, 5, "proj-1")


@pytest.mark.parametrize("by_mail", [False, True])
def test_helpdesk_mcp_only_returns_a_link_to_the_private_portal_draft(act_runtime, task_directory, monkeypatch, by_mail):
    monkeypatch.setenv("AI_HELPDESK_EMAIL", "dispatch@example.test" if by_mail else "")
    monkeypatch.setenv("AI_HELPDESK_PROJECT_ID", "proj-1")
    monkeypatch.setenv("AI_HELPDESK_ASSIGNEE_USER_ID", "99")
    monkeypatch.delenv("AI_HELPDESK_CONTROLLER_USER_ID", raising=False)
    monkeypatch.setattr("backend.ai_chat.action_cards.hub_service.create_task", lambda **kw: pytest.fail("unexpected task"))
    monkeypatch.setattr("backend.ai_chat.action_cards.mail_service.send_message", lambda **kw: pytest.fail("unexpected mail"))
    user = _user()
    user.permissions = user.custom_permissions = ["chat.ai.use", "chat.ai.sandbox", "mail.access"]
    args = {"title": "Ошибка печати", "description": "При печати отчёта застряла бумага в лотке 2.",
            "category": "printer", "include_computer_info": False}
    result = _call_as("helpdesk.request_draft", args, user)
    assert not result.get("isError"), result
    data = _payload(result)["data"]
    assert data["draft_channel"] == ("mail" if by_mail else "task")
    card = data["action_card"]
    assert card["confirm_required"] and card["status"] == "pending"
    assert card["action_type"] == ("office.mail.send" if by_mail else "helpdesk.request.create")
    wire = json.dumps(data, ensure_ascii=False)
    assert "dispatch@example.test" not in wire and args["description"] not in wire
    with app_session(act_runtime.url) as db:
        row = db.execute(select(AppAiPendingAction)).scalar_one()
        assert row.id == card["pending_action_id"] and row.message_id == card["surface_message_id"]
        assert row.conversation_id == "agent-conv" and row.requester_user_id == 99
        assert args["description"] in row.preview_json


def test_desktop_only_offers_the_current_sessions_cards(act_runtime, task_directory):
    user = _user()
    user.permissions.append("chat.read")
    app = FastAPI()
    app.include_router(chat_api.router, prefix="/api/v1/chat")
    app.dependency_overrides[deps.get_current_user] = lambda: user
    app.dependency_overrides[deps.get_current_session_id] = lambda: _claims().session_id
    path = "/api/v1/chat/ai/actions/desktop"
    binding = assistant_binding_id(user.id, assistant_session_generation(_claims().session_id))
    with TestClient(app) as client:
        assert client.get(path).status_code == 422
        first = _payload(_call(TASK_DRAFT, _task_args()))["data"]["action_card"]
        response = client.get(path, params={"binding_id": binding})
        assert response.status_code == 200
        assert "no-store" in response.headers["cache-control"]
        link, = response.json()["items"]
        assert link["id"] == first["pending_action_id"]
        assert link["message_id"] == first["surface_message_id"]
        app.dependency_overrides[deps.get_current_session_id] = lambda: "another-login"
        assert client.get(path, params={"binding_id": binding}).status_code == 409
        other = assistant_binding_id(user.id, assistant_session_generation("another-login"))
        assert not client.get(path, params={"binding_id": other}).json()["items"]
        assert client.get("/api/v1/chat/ai/actions/pending").json()["items"] == [link]
        app.dependency_overrides[deps.get_current_session_id] = lambda: None
        assert client.get(path, params={"binding_id": other}).status_code == 401
        user.permissions.remove("chat.ai.sandbox")
        user.custom_permissions.remove("chat.ai.sandbox")
        assert client.get(path, params={"binding_id": binding}).status_code == 403


def test_desktop_tabs_filter_cards_without_changing_dedupe(act_runtime, task_directory):
    user = _user()
    user.permissions.append("chat.read")
    app = FastAPI()
    app.include_router(chat_api.router, prefix="/api/v1/chat")
    app.dependency_overrides[deps.get_current_user] = lambda: user
    app.dependency_overrides[deps.get_current_session_id] = lambda: _claims().session_id
    path = "/api/v1/chat/ai/actions/desktop"
    binding = assistant_binding_id(user.id, assistant_session_generation(_claims().session_id))
    with TestClient(app) as client:
        a, b = "ses_" + "a" * 26, "ses_" + "b" * 26

        def draft(tab, title, use_async=False):
            params = {"name": assistant_mcp.mcp_tool_name(TASK_DRAFT), "arguments": {**_task_args(), "title": title}, "_meta": {"ai.opencode/sessionID": tab}}
            if use_async:
                result = asyncio.run(assistant_mcp._handle_tools_call_async(claims=_claims(), user=user, user_payload=_user_payload(user), params=params))
            else:
                result = assistant_mcp._handle_tools_call(claims=_claims(), user=user, user_payload=_user_payload(user), params=params)
            return _payload(result)["data"]["action_card"]["pending_action_id"]

        first = draft(a, "First task")
        second = draft(b, "Second task", use_async=True)
        assert first != second
        assert draft(b, "First task") == first
        for tab, wanted, other in ((a, first, second), (b, second, first)):
            reply = client.get(path, params={"binding_id": binding, "opencode_session_id": tab, "preferred_id": other})
            assert reply.status_code == 200, reply.text
            assert [item["id"] for item in reply.json()["items"]] == [wanted]
            assert reply.headers["x-hub-action-scope"] == "opencode"
        assert client.get(path, params={"binding_id": binding, "opencode_session_id": "%"}).status_code == 422
        unscoped = client.get(path, params={"binding_id": binding})
        assert "x-hub-action-scope" not in unscoped.headers
        assert len(unscoped.json()["items"]) == 2


def test_self_assignment_uses_authenticated_id_only_in_permitted_role(act_runtime, task_directory):
    args = _task_args()
    args.pop("assignee_user_id")
    args["assignee_query"] = "@me"
    result = _call(TASK_DRAFT, args)
    assert result.get("isError") is not True, result
    card = _payload(result)["data"]["action_card"]
    with app_session(act_runtime.url) as db:
        stored = json.loads(db.get(AppAiPendingAction, card["pending_action_id"]).payload_json)
        assert stored["assignee_user_id"] == 99 and stored["controller_user_id"] == 5

    args.pop("controller_user_id")
    args["controller_query"] = "@me"
    assert _call(TASK_DRAFT, args).get("isError") is True


def test_task_create_draft_end_to_end(act_runtime, task_directory):
    result = _call(TASK_DRAFT, _task_args())
    assert result.get("isError") is not True, result
    payload = _payload(result)
    card = payload["data"]["action_card"]
    assert card["pending_action_id"]
    assert card["action_type"] == "office.task.create"
    assert card["status"] == "pending"
    assert card["confirm_required"] is True
    assert card["confirm_surface"] == "portal_assistant_chat"
    assert card["surface_message_id"]
    assert card["expires_at"]
    # Minimized preview: nested structures collapsed, no full description echo.
    assert isinstance(card["preview"], dict)
    for value in card["preview"].values():
        assert not isinstance(value, (dict, list)) or isinstance(value, str)

    with app_session(act_runtime.url) as db:
        row = db.get(AppAiPendingAction, card["pending_action_id"])
        assert row is not None
        # Blocker 1: the surface is the real main-assistant conversation, never mcp-*.
        assert row.conversation_id == "agent-conv"
        assert row.message_id == card["surface_message_id"]
        assert row.status == "pending"
        assert row.dedupe_key
    with chat_session() as db:
        message = db.get(ChatMessage, card["surface_message_id"])
        assert message is not None
        assert int(message.sender_user_id) == act_runtime.bot_user_id  # posted by the assistant bot user
        assert message.conversation_id == "agent-conv"


def test_draft_retry_is_idempotent_and_posts_no_duplicate(act_runtime, task_directory):
    first = _payload(_call(TASK_DRAFT, _task_args()))["data"]["action_card"]
    second = _payload(_call(TASK_DRAFT, _task_args()))["data"]["action_card"]
    assert second["pending_action_id"] == first["pending_action_id"]
    assert second.get("dedupe_replayed") is True
    with app_session(act_runtime.url) as db:
        rows = list(db.execute(select(AppAiPendingAction)).scalars())
        assert len(rows) == 1
    with chat_session() as db:
        messages = list(db.execute(select(ChatMessage)).scalars())
        assert len(messages) == 1


def test_rbac_denied_when_permission_missing(act_runtime):
    # tasks.create is part of the viewer baseline, so the denial vehicle is an
    # itinvent draft: those require database.write, which a plain viewer lacks.
    user = _user()
    user.custom_permissions = ["chat.ai.use", "chat.ai.sandbox"]
    user.permissions = list(user.custom_permissions)
    result = assistant_mcp._handle_tools_call(
        claims=_claims(),
        user=user,
        user_payload=_user_payload(user),
        params={"name": assistant_mcp.mcp_tool_name("itinvent.action.transfer_draft"), "arguments": {}},
    )
    assert result.get("isError") is True
    payload_text = result["content"][0]["text"]
    assert "право" in payload_text or "permission" in payload_text.lower() or "доступ" in payload_text
    with app_session(act_runtime.url) as db:
        assert db.execute(select(AppAiPendingAction)).scalars().first() is None


def test_materialization_failure_cancels_orphan_draft(act_runtime, monkeypatch, task_directory):
    def broken_send(**kwargs):
        raise RuntimeError("chat storage unavailable")

    monkeypatch.setattr(act_runtime.chat, "send_message", broken_send)
    monkeypatch.setattr("backend.chat.service.chat_service", act_runtime.chat)
    result = _call(TASK_DRAFT, _task_args())
    assert result.get("isError") is True
    payload_text = result["content"][0]["text"]
    assert "отмен" in payload_text
    with app_session(act_runtime.url) as db:
        row = db.execute(select(AppAiPendingAction)).scalars().first()
        assert row is not None
        assert row.status == "cancelled"
        assert "surface materialization failed" in (row.error_text or "")


def test_task_update_draft_idempotent_and_confirm_executes_once(act_runtime, monkeypatch):
    monkeypatch.setattr(sys.modules[__name__], "PERMISSIONS", PERMISSIONS + ["tasks.write"])
    from backend.services import hub_service as hub_module
    from backend.ai_chat import action_cards as cards_module

    existing = {
        "id": "t1",
        "title": "Seed task",
        "created_by_user_id": 99,
        "department_id": None,
        "status": "new",
        "priority": "normal",
    }
    monkeypatch.setattr(hub_module.hub_service, "get_task", lambda *args, **kwargs: dict(existing))
    updates = []

    def fake_update(task_id, payload, *, actor_user_id, is_admin=False):
        updates.append({"task_id": task_id, "payload": dict(payload), "actor_user_id": actor_user_id, "is_admin": is_admin})
        return {**existing, **payload}

    monkeypatch.setattr(hub_module.hub_service, "update_task", fake_update)

    args = {"task_id": "t1", "priority": "high"}
    first = _call("office.action.task_update_draft", args)
    assert first.get("isError") is not True, first
    card = _payload(first)["data"]["action_card"]
    assert card["action_type"] == "office.task.update"
    assert card["status"] == "pending"
    replay = _payload(_call("office.action.task_update_draft", args))["data"]["action_card"]
    assert replay["pending_action_id"] == card["pending_action_id"]

    # The portal surface is exactly one assistant message in the real conversation.
    with chat_session() as db:
        messages = list(db.execute(select(ChatMessage)).scalars())
        assert len(messages) == 1
        assert messages[0].id == card["surface_message_id"]
        assert messages[0].conversation_id == "agent-conv"
        assert int(messages[0].sender_user_id) == act_runtime.bot_user_id
    # Nothing was written before confirmation.
    assert updates == []

    confirmed = cards_module.confirm_action(action_id=card["pending_action_id"], current_user=_user())
    assert len(updates) == 1
    assert updates[0]["task_id"] == "t1"
    assert updates[0]["payload"] == {"priority": "high"}
    assert int(updates[0]["actor_user_id"]) == 99
    # Replaying the confirmation does not re-apply the update.
    cards_module.confirm_action(action_id=card["pending_action_id"], current_user=_user())
    assert len(updates) == 1


def test_task_update_draft_rejected_for_non_creator_non_manager(act_runtime, monkeypatch):
    monkeypatch.setattr(sys.modules[__name__], "PERMISSIONS", PERMISSIONS + ["tasks.write"])
    from backend.services import hub_service as hub_module

    foreign = {"id": "t1", "title": "Foreign task", "created_by_user_id": 100, "department_id": None}
    monkeypatch.setattr(hub_module.hub_service, "get_task", lambda *args, **kwargs: dict(foreign))
    result = _call("office.action.task_update_draft", {"task_id": "t1", "priority": "high"})
    assert result.get("isError") is True
    with app_session(act_runtime.url) as db:
        assert db.execute(select(AppAiPendingAction)).scalars().first() is None


def test_act_draft_candidates_restricted_to_reviewed_ids(act_runtime, monkeypatch):
    monkeypatch.setenv(
        "MCP_ACT_DRAFT_TOOL_IDS",
        "memory.save,office.action.mail_send_draft,office.action.task_update_draft,ad.action.unlock_draft",
    )
    effective = assistant_mcp._act_draft_tool_ids()
    assert effective == frozenset({"office.action.task_update_draft", "ad.action.unlock_draft"})
def _call_as(tool_id: str, arguments: dict, user):
    return assistant_mcp._handle_tools_call(
        claims=_claims(int(user.id)),
        user=user,
        user_payload=_user_payload(user),
        params={"name": assistant_mcp.mcp_tool_name(tool_id), "arguments": arguments},
    )


@pytest.fixture
def inventory_sql_stub(monkeypatch):
    """Synthetic IT Invent row/targets: only the SQL lookup + mutation adapters are stubbed."""
    from backend.database import queries as queries_module
    from backend.services import equipment_transfer_execution_service as xfer_module

    rows = {"101": {"ID": 1, "INV_NO": 101.0, "SERIAL_NO": "TEST-101", "MODEL_NAME": "Test PC", "FIO": "Actor"}}
    monkeypatch.setattr(queries_module, "get_equipment_by_inv", lambda inv, db: rows.get(str(inv)))
    monkeypatch.setattr(queries_module, "get_work_equipment_candidates", lambda inv_no, **kw: [rows[inv_no]])
    monkeypatch.setattr(queries_module, "update_reviewed_work_note", lambda **kw: True)
    monkeypatch.setattr(queries_module, "get_all_statuses", lambda db: [{"STATUS_NO": 3, "STATUS_NAME": "Working"}])
    monkeypatch.setattr(queries_module, "get_status_by_no", lambda no, db: {"STATUS_NO": int(no), "STATUS_NAME": "Working"} if int(no) == 3 else None)
    monkeypatch.setattr(queries_module, "get_all_branches", lambda db: [{"BRANCH_NO": 2, "BRANCH_NAME": "HQ"}])
    monkeypatch.setattr(queries_module, "get_all_locations", lambda db: [{"loc_no": 7, "loc_name": "Room 7"}])
    monkeypatch.setattr(queries_module, "get_branch_by_no", lambda no, db: {"BRANCH_NO": 2, "BRANCH_NAME": "HQ"} if int(no) == 2 else None)
    monkeypatch.setattr(queries_module, "get_location_by_no", lambda no, db: {"loc_no": 7, "loc_name": "Room 7"} if int(no) == 7 else None)
    monkeypatch.setattr(queries_module, "is_location_in_branch", lambda loc, br, db: True)
    mutations = []

    def fake_status_mutation(**kwargs):
        mutations.append(dict(kwargs))
        return {"success": True, "id": "hist-status-1", "inv_no": kwargs.get("inv_no")}

    def fake_location_mutation(**kwargs):
        mutations.append(dict(kwargs))
        return {"success": True, "id": "hist-loc-1", "inv_no": kwargs.get("inv_no")}

    monkeypatch.setattr(queries_module, "transfer_equipment_status_by_inv_with_history", fake_status_mutation)
    monkeypatch.setattr(queries_module, "transfer_equipment_location_by_inv_with_history", fake_location_mutation)
    monkeypatch.setattr(xfer_module, "invalidate_equipment_cache", lambda *args, **kwargs: None)
    return mutations


@pytest.fixture
def inventory_catalog(tmp_path, monkeypatch):
    from backend.ai_chat import action_cards

    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1] / "WEB-itinvent/frontend/e2e/stack"))
    from inventory_fixture import InventoryFixture

    inventory = InventoryFixture(tmp_path)
    monkeypatch.setattr(action_cards.queries.legacy, "get_db", lambda db_id: inventory if db_id == "QA_A" else pytest.fail("wrong catalog"))
    monkeypatch.setattr(action_cards, "invalidate_equipment_cache", lambda *args: None)
    return inventory


@pytest.fixture
def transfer_catalog(inventory_catalog, monkeypatch):
    from backend.services import equipment_transfer_execution_service as execution
    from backend.services.app_settings_service import app_settings_service

    monkeypatch.setattr(app_settings_service, "resolve_transfer_act_reminder_controller",
                        lambda: {"resolved_controller": {"id": 99, "username": "reviewer"}})
    monkeypatch.setattr(execution, "invalidate_equipment_cache", lambda *args: None)
    monkeypatch.setattr(execution, "generate_transfer_acts", lambda **kw: pytest.fail("unexpected act"))
    return inventory_catalog


@pytest.mark.parametrize("mode", ["consume", "qty"])
@pytest.mark.parametrize("change", ["stock", "location", "model", "renumber", "success", "lost_commit"])
def test_stock_review_covers_exact_row_and_quantity(
    act_runtime, synthetic_db_options, inventory_catalog, monkeypatch, mode, change,
):
    from backend.ai_chat import action_cards

    user = _user()
    user.assigned_database = "QA_A"
    tool = f"itinvent.action.consumable_{mode}_draft"
    args = {"inv_no": "9061", "qty": 3, "reason": "Выдача со склада"}
    def prepare():
        result = _call_as(tool, args, user)
        assert not result.get("isError")
        return _payload(result)["data"]["action_card"]["pending_action_id"]

    def stock():
        return inventory_catalog.execute_query("SELECT QTY FROM ITEMS WHERE ID=61")[0]["QTY"]

    action_id = prepare()
    assert prepare() == action_id
    assert stock() == 8
    changes = {
        "stock": "UPDATE ITEMS SET QTY=6 WHERE ID=61",
        "location": "UPDATE ITEMS SET LOC_NO=15 WHERE ID=61",
        "model": "UPDATE ITEMS SET MODEL_NO=99 WHERE ID=61",
        "renumber": "UPDATE ITEMS SET INV_NO=9999 WHERE ID=61",
    }
    if change in changes:
        with inventory_catalog.get_connection() as db:
            db.execute(changes[change])
        if change == "stock":
            assert prepare() != action_id
    if change == "lost_commit":
        writer = "consume_consumable_stock" if mode == "consume" else "set_consumable_stock_qty"
        execute = getattr(action_cards.queries, writer)

        def lose_response(**kwargs):
            assert execute(**kwargs)["success"]
            raise TimeoutError("synthetic driver diagnostic")

        monkeypatch.setattr(action_cards.queries, writer, lose_response)
    confirmed = action_cards.confirm_action(action_id=action_id, current_user=user)
    replay = action_cards.confirm_action(action_id=action_id, current_user=user)
    assert replay["result"] == confirmed["result"]
    if change in changes:
        assert stock() == (6 if change == "stock" else 8)
        assert confirmed["status"] == "failed"
        assert "новую карточку" in confirmed["error_text"]
    else:
        final = 5 if mode == "consume" else 3
        assert stock() == final
        if change == "lost_commit":
            assert confirmed["status"] == "failed"
            assert confirmed["result"]["outcome"] == "unknown"
            assert "diagnostic" not in str(confirmed)
        else:
            assert confirmed["status"] == "confirmed"
            assert confirmed["result"]["qty_old"] == 8
            assert confirmed["result"]["qty_new"] == final


@pytest.mark.parametrize("tool,details,device,filename,note", [
    ("battery_replacement", {}, 71, "battery_replacements", "Последняя замена батареи"),
    ("pc_cleaning", {}, 71, "pc_cleanings", "Последняя чистка"),
    ("component_replacement", {"component_type": "ssd", "component_model": "QA SSD"}, 71, "component_replacements", "Замена SSD"),
    ("component_replacement", {"component_type": "drum", "component_model": "D-1"}, 72, "cartridge_replacements", "Замена"),
    ("cartridge_replacement", {"cartridge_model": "TN-54", "cartridge_color": "Чёрный"}, 72, "cartridge_replacements", "Последняя замена картриджа"),
])
def test_work_record_and_current_equipment_note_agree(
    act_runtime, synthetic_db_options, inventory_catalog, tmp_path, monkeypatch, tool, details, device, filename, note,
):
    from backend.ai_chat import action_cards
    from backend.json_db import works

    store = works.JSONDataManager(data_dir=tmp_path, database_url=act_runtime.url)
    monkeypatch.setattr(works, "JSONDataManager", lambda: store)
    monkeypatch.setattr("backend.database.connection.get_db", action_cards.queries.legacy.get_db)
    user = _user()
    user.assigned_database = "QA_A"
    args = {"serial_number": f"WORK-{device}", "comment": "Проверено после установки", **details}
    result = _call_as(f"itinvent.action.{tool}_draft", args, user)
    assert not result.get("isError")
    pending_id = _payload(result)["data"]["action_card"]["pending_action_id"]
    assert not store.load_json(filename + ".json", [])
    with inventory_catalog.get_connection() as db:
        db.execute("UPDATE ITEMS SET DESCR=? WHERE ID=?", ("Комментарий коллеги", device))
    confirmed = action_cards.confirm_action(action_id=pending_id, current_user=user)
    assert confirmed["status"] == "confirmed"
    assert action_cards.confirm_action(action_id=pending_id, current_user=user)["status"] == "confirmed"
    row, = store.load_json(filename + ".json", [])
    assert row["inv_no"] == f"90{device}" and row["serial_number"] == f"WORK-{device}"
    assert row["db_name"] == "QA_A" and row["employee"] == "Тестовый сотрудник"
    assert row["additional_data"]["comment"] == args["comment"]
    assert row["additional_data"]["operation_id"] == f"ac-{pending_id}"
    assert row["additional_data"]["equipment_id"] == device
    item, = inventory_catalog.execute_query("SELECT DESCR FROM ITEMS WHERE ID=?", (device,))
    assert item["DESCR"].startswith("Комментарий коллеги")
    assert item["DESCR"].count(note) == 1
    assert confirmed["result"]["note_status"] == "updated"


def test_work_does_not_record_an_unreviewed_compatible_cartridge(
    act_runtime, synthetic_db_options, inventory_catalog, tmp_path, monkeypatch,
):
    from backend.ai_chat import action_cards
    from backend.json_db import works
    from backend.json_db.cartridges import CartridgeDatabase

    store = works.JSONDataManager(data_dir=tmp_path, database_url=act_runtime.url)
    monkeypatch.setattr(works, "JSONDataManager", lambda: store)
    compatible = SimpleNamespace(is_color=False, compatible_models=[
        SimpleNamespace(model="Compatible-1", color="Чёрный"), SimpleNamespace(model="Compatible-2", color="Чёрный"),
    ])
    monkeypatch.setattr(CartridgeDatabase, "find_printer_compatibility", lambda self, model: compatible)
    user = _user()
    user.assigned_database = "QA_A"
    result = _call_as("itinvent.action.cartridge_replacement_draft", {"inv_no": "9072", "cartridge_color": "Чёрный"}, user)
    pending_id = _payload(result)["data"]["action_card"]["pending_action_id"]
    confirmed = action_cards.confirm_action(action_id=pending_id, current_user=user)
    assert confirmed["status"] == "confirmed"
    row, = store.load_json("cartridge_replacements.json", [])
    assert not row["cartridge_model"]
    assert row["cartridge_color"] == "Чёрный"


@pytest.mark.parametrize("change", ["before_confirm", "during_save", "note_failure", "duplicate_inv", "lost_journal"])
def test_work_confirmation_does_not_write_to_another_device(
    act_runtime, synthetic_db_options, inventory_catalog, tmp_path, monkeypatch, change,
):
    from backend.ai_chat import action_cards
    from backend.json_db import works

    store = works.JSONDataManager(data_dir=tmp_path, database_url=act_runtime.url)
    monkeypatch.setattr(works, "JSONDataManager", lambda: store)
    monkeypatch.setattr("backend.database.connection.get_db", action_cards.queries.legacy.get_db)
    user = _user()
    user.assigned_database = "QA_A"
    if change == "duplicate_inv":
        with inventory_catalog.get_connection() as db:
            db.execute("UPDATE ITEMS SET INV_NO=9071 WHERE ID=72")
    result = _call_as("itinvent.action.battery_replacement_draft", {"inv_no": "9071"}, user)
    if change == "duplicate_inv":
        assert result.get("isError")
        return
    pending_id = _payload(result)["data"]["action_card"]["pending_action_id"]
    if change == "before_confirm":
        with inventory_catalog.get_connection() as db:
            db.execute("UPDATE ITEMS SET SERIAL_NO='OTHER' WHERE ID=71")
    else:
        append = store.append_to_json

        def intervene(filename, record):
            saved = append(filename, record)
            if change == "lost_journal":
                raise TimeoutError("synthetic response loss")
            with inventory_catalog.get_connection() as db:
                if change == "during_save":
                    db.execute("UPDATE ITEMS SET INV_NO=9999 WHERE ID=71")
                else:
                    db.execute("CREATE TRIGGER reject_note BEFORE UPDATE OF DESCR ON ITEMS BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END")
            return saved

        monkeypatch.setattr(store, "append_to_json", intervene)
    confirmed = action_cards.confirm_action(action_id=pending_id, current_user=user)
    replay = action_cards.confirm_action(action_id=pending_id, current_user=user)
    assert replay["result"] == confirmed["result"]
    assert inventory_catalog.execute_query("SELECT DESCR FROM ITEMS WHERE ID=71") == [{"DESCR": "Первая пометка"}]
    rows = store.load_json("battery_replacements.json", [])
    assert confirmed["status"] == "failed"
    if change == "before_confirm":
        assert not rows
        assert "новую карточку" in confirmed["error_text"]
    elif change == "lost_journal":
        assert len(rows) == 1
        assert confirmed["result"]["outcome"] == "unknown"
        assert "журнал" in confirmed["error_text"] and "synthetic" not in str(confirmed)
    else:
        assert len(rows) == 1
        assert confirmed["result"]["work_recorded"]
        assert "Не повторяйте" in confirmed["error_text"]
        assert "synthetic" not in str(confirmed)


def test_stock_competing_cards_cannot_both_consume_reviewed_quantity(act_runtime, synthetic_db_options, inventory_catalog):
    from backend.ai_chat import action_cards

    user = _user()
    user.assigned_database = "QA_A"
    cards = []
    for qty in (1, 2):
        result = _call_as("itinvent.action.consumable_consume_draft", {"item_id": 61, "qty": qty}, user)
        cards.append(_payload(result)["data"]["action_card"]["pending_action_id"])
    with pytest.raises(ValueError):
        action_cards.confirm_action(action_id=cards[0], current_user=user, payload_overrides={"qty": 7})
    barrier = threading.Barrier(2)

    def confirm(card):
        barrier.wait(5)
        return action_cards.confirm_action(action_id=card, current_user=user)

    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(confirm, cards))
    assert sorted(row["status"] for row in results) == ["confirmed", "failed"]
    winner, = [row for row in results if row["status"] == "confirmed"]
    assert winner["result"]["qty_new"] in (6, 7)
    assert inventory_catalog.execute_query("SELECT QTY FROM ITEMS WHERE ID=61") == [{"QTY": winner["result"]["qty_new"]}]


def test_stock_can_replenish_zero_and_resolve_beyond_first_thousand(act_runtime, synthetic_db_options, inventory_catalog):
    from backend.ai_chat import action_cards

    user = _user()
    user.assigned_database = "QA_A"
    with inventory_catalog.get_connection() as db:
        db.executemany("INSERT INTO ITEMS (ID, INV_NO, CI_TYPE, QTY) VALUES (?, ?, 4, 1)",
                       [(i, i) for i in range(10000, 11001)])
    for inv_no in ("9061", "9062"):
        result = _call_as("itinvent.action.consumable_qty_draft", {"inv_no": inv_no, "qty": 12}, user)
        assert not result.get("isError"), inv_no
        action_id = _payload(result)["data"]["action_card"]["pending_action_id"]
        card = action_cards.confirm_action(action_id=action_id, current_user=user)
        assert card["status"] == "confirmed"
        assert card["result"]["qty_old"] == (8 if inv_no == "9061" else 0)
    assert inventory_catalog.execute_query("SELECT ID FROM ITEMS WHERE QTY=12 ORDER BY ID") == [{"ID": 61}, {"ID": 62}]


@pytest.mark.parametrize("bad_target", [
    {"new_employee_no": 78, "new_employee": "Другой сотрудник"},
    {"new_employee": "Тестовый получатель"},
    {"new_employee_no": 79, "new_employee_dept": "ИТ"},
    {"new_employee_no": 78, "branch_no": 1, "loc_no": 20},
])
def test_transfer_rejects_ambiguous_or_inconsistent_target(act_runtime, synthetic_db_options, transfer_catalog, bad_target):
    user = _user()
    user.assigned_database = "QA_A"
    args = {"inv_nos": ["8112"], "new_employee": "Тестовый получатель", **bad_target}
    result = _call_as("itinvent.action.transfer_draft", args, user)
    assert result.get("isError")
    with app_session(act_runtime.url) as db:
        assert not db.execute(select(AppAiPendingAction)).first()


def test_transfer_does_not_draft_a_single_item_act_for_a_group(act_runtime, synthetic_db_options, transfer_catalog):
    with transfer_catalog.get_connection() as db:
        db.execute("UPDATE ITEMS SET QTY=3 WHERE ID=13")
    user = _user()
    user.assigned_database = "QA_A"
    result = _call_as("itinvent.action.transfer_draft", {
        "inv_nos": ["8113"], "new_employee": "Тестовый получатель", "new_employee_no": 78,
    }, user)
    assert result.get("isError")
    with app_session(act_runtime.url) as db:
        assert not db.execute(select(AppAiPendingAction)).first()


@pytest.mark.parametrize("change", ["owner", "device", "partial", "pdf_failure", "controller", "quantity"])
def test_transfer_confirmation_preserves_actual_commit_result(
    act_runtime, synthetic_db_options, transfer_catalog, change, monkeypatch,
):
    from backend.ai_chat import action_cards
    from backend.services import equipment_transfer_execution_service as execution
    from backend.services.app_settings_service import app_settings_service

    user = _user()
    user.assigned_database = "QA_A"
    numbers = ["8112", "8113"] if change == "partial" else ["8113"]
    args = {"inv_nos": numbers, "new_employee": "Тестовый получатель", "new_employee_no": 78}
    result = _call_as("itinvent.action.transfer_draft", args, user)
    pending_id = _payload(result)["data"]["action_card"]["pending_action_id"]
    assert not transfer_catalog.execute_query("SELECT * FROM CI_HISTORY")
    with transfer_catalog.get_connection() as db:
        if change == "controller":
            monkeypatch.setattr(app_settings_service, "resolve_transfer_act_reminder_controller",
                                lambda: {"resolved_controller": {"id": 100, "username": "other"}})
        elif change == "owner":
            db.execute("UPDATE OWNERS SET OWNER_LOGIN='replacement' WHERE OWNER_NO=78")
        elif change == "quantity":
            db.execute("UPDATE ITEMS SET QTY=3 WHERE ID=13")
        elif change != "pdf_failure":
            db.execute("UPDATE ITEMS SET EMPL_NO=79 WHERE ID=13")

    attempts = []

    def fail_pdf(**kwargs):
        attempts.append(kwargs["operation_id"])
        raise execution.TransferActGenerationError("local conversion failure")

    monkeypatch.setattr(execution, "generate_transfer_acts", fail_pdf)
    action = action_cards.confirm_action(action_id=pending_id, current_user=user)
    replay = action_cards.confirm_action(action_id=pending_id, current_user=user)
    assert action["result"] == replay["result"]
    history = transfer_catalog.execute_query("SELECT ITEM_ID, EMPL_NO_NEW FROM CI_HISTORY")
    if change in {"owner", "device", "controller", "quantity"}:
        assert not history
        assert action["status"] == "failed"
        if change == "quantity":
            assert transfer_catalog.execute_query("SELECT QTY FROM ITEMS WHERE ID=13") == [{"QTY": 3}]
    else:
        assert history == [{"ITEM_ID": 12 if change == "partial" else 13, "EMPL_NO_NEW": 78}]
        assert action["result"]["success_count"] == 1
        assert not action["result"]["acts"]
        if change == "partial":
            assert action["status"] == "failed"
            assert action["result"]["failed"][0]["inv_no"] == "8113"
        else:
            assert action["result"]["act_generation_failed"]
            assert "Не повторяйте" in action["error_text"]
    assert attempts == ([f"ac-{pending_id}"] if change == "pdf_failure" else [])


def test_transfer_concurrent_confirmation_while_controller_changes_during_conversion(
    act_runtime, synthetic_db_options, transfer_catalog, monkeypatch,
):
    from backend.ai_chat import action_cards
    from backend.services import equipment_transfer_execution_service as execution
    from backend.services import transfer_act_reminder_service as reminders

    user = _user()
    user.assigned_database = "QA_A"
    result = _call_as("itinvent.action.transfer_draft", {
        "inv_nos": ["8112"], "new_employee": "Тестовый получатель", "new_employee_no": 78,
    }, user)
    pending_id = _payload(result)["data"]["action_card"]["pending_action_id"]
    started, release = threading.Event(), threading.Event()
    generated = []

    def generate(**kwargs):
        generated.append(kwargs["operation_id"])
        started.set()
        assert release.wait(10)
        return [{"act_id": "local-not-published", "old_employee": "Тестовый сотрудник"}]

    monkeypatch.setattr(execution, "generate_transfer_acts", generate)
    monkeypatch.setattr(reminders.hub_service, "ensure_transfer_act_reminder_task_project",
                        lambda: pytest.fail("a different controller must not receive the act"))
    monkeypatch.setattr(action_cards, "get_act_record", lambda act_id: None)
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(action_cards.confirm_action, action_id=pending_id, current_user=user)
        try:
            assert started.wait(10)
            monkeypatch.setattr(reminders.app_settings_service, "resolve_transfer_act_reminder_controller",
                                lambda: {"resolved_controller": {"id": 100, "username": "other"}})
            second = pool.submit(action_cards.confirm_action, action_id=pending_id, current_user=user)
            assert second.result(timeout=5)["status"] == "executing"
        finally:
            release.set()
        completed = first.result(timeout=10)
    assert completed["status"] == "confirmed"
    assert completed["result"]["upload_reminder_created"] is False
    assert "Контролёр изменился" in completed["result"]["upload_reminder_warning"]
    assert completed["result"]["chat_act_delivery"]["sent_count"] == 0
    assert generated == [f"ac-{pending_id}"]
    assert transfer_catalog.execute_query("SELECT ITEM_ID, EMPL_NO_NEW FROM CI_HISTORY") == [{"ITEM_ID": 12, "EMPL_NO_NEW": 78}]
    assert action_cards.confirm_action(action_id=pending_id, current_user=user)["result"] == completed["result"]


@pytest.fixture
def synthetic_db_options(monkeypatch):
    from backend.ai_chat.tools import context as context_module

    monkeypatch.setattr(context_module, "get_available_database_options", lambda: [{"id": "QA_A"}, {"id": "QA_B"}])


def _inventory_args(kind: str) -> tuple[str, dict, str]:
    if kind == "status":
        return "itinvent.action.status_change_draft", {"inv_nos": ["101"], "new_status": "Working", "new_status_no": 3}, "itinvent.status_change"
    return "itinvent.action.location_change_draft", {"inv_nos": ["101"], "new_branch_no": 2, "new_location_no": 7}, "itinvent.location_change"


@pytest.mark.parametrize("kind", ["status", "location"])
def test_inventory_draft_confirm_uses_frozen_database_and_replays_once(act_runtime, synthetic_db_options, inventory_sql_stub, kind):
    tool_id, args, expected_action = _inventory_args(kind)
    user = _user()
    user.assigned_database = "QA_A"

    created = _call_as(tool_id, args, user)
    assert created.get("isError") is not True, created
    card = _payload(created)["data"]["action_card"]
    assert card["action_type"] == expected_action
    assert card["status"] == "pending"
    pending_id = card["pending_action_id"]

    with app_session(act_runtime.url) as db:
        row = db.get(AppAiPendingAction, pending_id)
        assert row is not None
        assert row.database_id == "QA_A"  # frozen at creation from the assignment
    # Draft creation must not touch the SQL mutation adapter at all.
    assert inventory_sql_stub == []

    # Duplicate draft creation replays to the same card without a new adapter call.
    duplicate = _payload(_call_as(tool_id, args, user))["data"]["action_card"]
    assert duplicate["pending_action_id"] == pending_id

    from backend.ai_chat import action_cards as cards_module

    confirmed = cards_module.confirm_action(action_id=pending_id, current_user=user)
    assert confirmed["status"] == "confirmed", confirmed
    assert len(inventory_sql_stub) == 1
    mutation = inventory_sql_stub[0]
    assert mutation["db_id"] == "QA_A"  # exactly the frozen target, never an implicit switch
    assert mutation["operation_id"] == f"ac-{pending_id}"

    # Confirmation replay does not re-apply the mutation.
    repeated = cards_module.confirm_action(action_id=pending_id, current_user=user)
    assert repeated["status"] == "confirmed"
    assert len(inventory_sql_stub) == 1


@pytest.mark.parametrize("kind,conflict", [
    ("status", {"new_status": "Broken"}),
    ("location", {"new_branch": "Other"}),
    ("location", {"new_location": "Room 17"}),
    ("location", {"new_branch_no": "bad", "new_branch": "HQ"}),
])
def test_inventory_contradictory_target_never_posts_a_card(
    act_runtime, synthetic_db_options, inventory_sql_stub, kind, conflict,
):
    user = _user()
    user.assigned_database = "QA_A"
    tool_id, args, _ = _inventory_args(kind)
    result = _call_as(tool_id, {**args, **conflict}, user)
    assert result.get("isError"), result
    with app_session(act_runtime.url) as db:
        assert db.execute(select(AppAiPendingAction)).first() is None
    assert not inventory_sql_stub


@pytest.mark.parametrize("kind", ["status", "location"])
def test_inventory_lost_commit_response_is_not_a_retry_instruction(
    act_runtime, synthetic_db_options, inventory_sql_stub, monkeypatch, kind,
):
    from backend.ai_chat import action_cards

    user = _user()
    user.assigned_database = "QA_A"
    tool_id, args, _ = _inventory_args(kind)
    pending_id = _payload(_call_as(tool_id, args, user))["data"]["action_card"]["pending_action_id"]
    name = f"transfer_equipment_{kind}_by_inv_with_history"
    write = getattr(action_cards.queries.legacy, name)

    def lose_response(**kwargs):
        write(**kwargs)
        raise TimeoutError("internal driver diagnostic")

    monkeypatch.setattr(action_cards.queries.legacy, name, lose_response)
    first = action_cards.confirm_action(action_id=pending_id, current_user=user)
    assert first["status"] == "failed"
    assert first["result"]["outcome"] == "unknown"
    assert first["result"]["unknown_inv_nos"] == ["101"]
    assert "Проверьте историю" in first["error_text"]
    assert "internal driver diagnostic" not in json.dumps(first)
    assert first["result"]["retry_inv_nos"] == []
    assert action_cards.confirm_action(action_id=pending_id, current_user=user)["result"] == first["result"]
    assert len(inventory_sql_stub) == 1


@pytest.mark.parametrize("kind", ["status", "location"])
@pytest.mark.parametrize("change", ["renamed", "legacy", "overrides"])
def test_inventory_approval_cannot_change_destination_or_use_an_unbound_card(
    act_runtime, synthetic_db_options, inventory_sql_stub, monkeypatch, kind, change,
):
    from backend.ai_chat import action_cards

    user = _user()
    user.assigned_database = "QA_A"
    tool_id, args, _ = _inventory_args(kind)
    pending_id = _payload(_call_as(tool_id, args, user))["data"]["action_card"]["pending_action_id"]
    if change == "overrides":
        with pytest.raises(ValueError):
            action_cards.confirm_action(action_id=pending_id, current_user=user, payload_overrides={"inv_nos": ["998"]})
        with app_session(act_runtime.url) as db:
            assert db.get(AppAiPendingAction, pending_id).status == "pending"
    else:
        if change == "legacy":
            with app_session(act_runtime.url) as db:
                row = db.get(AppAiPendingAction, pending_id)
                payload = json.loads(row.payload_json)
                payload.pop("expected_items")
                row.payload_json = json.dumps(payload)
        elif kind == "status":
            monkeypatch.setattr(action_cards.queries.legacy, "get_status_by_no", lambda no, db: {"STATUS_NO": no, "STATUS_NAME": "Broken"})
        else:
            monkeypatch.setattr(action_cards.queries.legacy, "get_location_by_no", lambda no, db: {"LOC_NO": no, "LOC_NAME": "Room 17"})
        assert action_cards.confirm_action(action_id=pending_id, current_user=user)["status"] == "failed"
    assert inventory_sql_stub == []


@pytest.mark.parametrize("kind", ["status", "location"])
def test_inventory_confirm_fails_when_database_reassigned(act_runtime, synthetic_db_options, inventory_sql_stub, kind):
    tool_id, args, _expected_action = _inventory_args(kind)
    user = _user()
    user.assigned_database = "QA_A"
    created = _call_as(tool_id, args, user)
    assert created.get("isError") is not True, created
    card = _payload(created)["data"]["action_card"]
    pending_id = card["pending_action_id"]

    # The employee is reassigned to another database before confirming.
    user.assigned_database = "QA_B"
    from backend.ai_chat import action_cards as cards_module

    result = cards_module.confirm_action(action_id=pending_id, current_user=user)
    assert result["status"] == "failed"
    assert "no longer available" in (result.get("error") or result.get("error_text") or "")
    # No SQL mutation in either database.
    assert inventory_sql_stub == []


def test_inventory_confirm_without_write_permission_denied_unchanged(act_runtime, synthetic_db_options, inventory_sql_stub):
    tool_id, args, _expected_action = _inventory_args("status")
    user = _user()
    user.assigned_database = "QA_A"
    created = _call_as(tool_id, args, user)
    assert created.get("isError") is not True, created
    card = _payload(created)["data"]["action_card"]
    pending_id = card["pending_action_id"]

    limited = _user()
    limited.assigned_database = "QA_A"
    limited.permissions = ["chat.ai.use", "chat.ai.sandbox", "tasks.read"]
    limited.custom_permissions = list(limited.permissions)

    from backend.ai_chat import action_cards as cards_module

    with pytest.raises(PermissionError):
        cards_module.confirm_action(action_id=pending_id, current_user=limited)
    assert inventory_sql_stub == []
    with app_session(act_runtime.url) as db:
        row = db.get(AppAiPendingAction, pending_id)
        assert row.status == "pending"  # transient denial reverts to pending, as before
@pytest.fixture
def works_consumable_sinks(monkeypatch):
    """Fake only the sinks: SQL consumable mutations and WorksManager JSON persistence.

    WorksManager methods are autospec'd against the real class, so argument-shape
    regressions in the executor fail instead of being silently accepted.
    """
    from unittest import mock

    from backend.database import queries as queries_module
    from backend.json_db.works import WorksManager as RealWorksManager

    calls = {"consume": [], "set_qty": [], "works": []}
    monkeypatch.setattr(
        queries_module,
        "get_consumables_lookup",
        lambda **kwargs: [{"ID": 7, "INV_NO": "C-7", "QTY": 3, "TYPE_NAME": "Toner", "MODEL_NAME": "TN-1"}],
    )

    def fake_consume(**kwargs):
        calls["consume"].append(dict(kwargs))
        return {"success": True, "id": "cs-1", "qty_left": 2}

    def fake_set_qty(**kwargs):
        calls["set_qty"].append(dict(kwargs))
        return {"success": True, "id": "cs-2", "qty": kwargs.get("qty")}

    monkeypatch.setattr(queries_module, "consume_consumable_stock", fake_consume)
    monkeypatch.setattr(queries_module, "set_consumable_stock_qty", fake_set_qty)

    from backend.ai_chat import action_cards as cards_module

    monkeypatch.setattr(cards_module, "invalidate_equipment_cache", lambda *args, **kwargs: None)

    def make_manager(note_writer):
        instance = mock.create_autospec(RealWorksManager, instance=True)

        def save(**kwargs):
            note_writer(lambda current: "Test note")
            return {"id": "rec-1", **{k: v for k, v in kwargs.items() if k in {"serial_number", "inv_no"}}}

        for method in ("add_cartridge_replacement", "add_battery_replacement", "add_component_replacement", "add_pc_cleaning"):
            getattr(instance, method).side_effect = save
        return instance

    managers = []

    def fake_manager_ctor(*args, **kwargs):
        instance = make_manager(kwargs["note_writer"])
        managers.append(instance)
        calls["works"].append(instance)
        return instance

    monkeypatch.setattr("backend.json_db.works.WorksManager", fake_manager_ctor)
    return calls


OPERATION_CASES = [
    ("itinvent.action.consumable_consume_draft", {"item_id": 7, "qty": 1}, "itinvent.consumable.consume", "consume"),
    ("itinvent.action.consumable_qty_draft", {"item_id": 7, "qty": 0}, "itinvent.consumable.qty", "set_qty"),
    ("itinvent.action.cartridge_replacement_draft", {"inv_no": "101", "component_type": "drum", "cartridge_model": "CM-1"}, "itinvent.works.cartridge", "add_cartridge_replacement"),
    ("itinvent.action.battery_replacement_draft", {"inv_no": "101"}, "itinvent.works.battery", "add_battery_replacement"),
    ("itinvent.action.component_replacement_draft", {"inv_no": "101", "component_type": "drum", "component_model": "DM-1"}, "itinvent.works.component", "add_component_replacement"),
    ("itinvent.action.pc_cleaning_draft", {"inv_no": "101"}, "itinvent.works.pc_cleaning", "add_pc_cleaning"),
]


@pytest.mark.parametrize("tool_id,args,expected_action,sink", OPERATION_CASES)
def test_inventory_operation_draft_lifecycle(act_runtime, synthetic_db_options, inventory_sql_stub, works_consumable_sinks, tool_id, args, expected_action, sink):
    user = _user()
    user.assigned_database = "QA_A"

    created = _call_as(tool_id, args, user)
    assert created.get("isError") is not True, created
    card = _payload(created)["data"]["action_card"]
    assert card["action_type"] == expected_action
    assert card["status"] == "pending"
    pending_id = card["pending_action_id"]

    with app_session(act_runtime.url) as db:
        row = db.get(AppAiPendingAction, pending_id)
        assert row.database_id == "QA_A"

    # Nothing is written at draft creation or on idempotent retry.
    assert works_consumable_sinks["consume"] == []
    assert works_consumable_sinks["set_qty"] == []
    assert works_consumable_sinks["works"] == []
    duplicate = _payload(_call_as(tool_id, args, user))["data"]["action_card"]
    assert duplicate["pending_action_id"] == pending_id

    from backend.ai_chat import action_cards as cards_module

    confirmed = cards_module.confirm_action(action_id=pending_id, current_user=user)
    assert confirmed["status"] == "confirmed", confirmed

    repeated = cards_module.confirm_action(action_id=pending_id, current_user=user)
    assert repeated["status"] == "confirmed"

    if sink in {"consume", "set_qty"}:
        other = "set_qty" if sink == "consume" else "consume"
        assert works_consumable_sinks[other] == []
        mutation = works_consumable_sinks[sink]
        assert len(mutation) == 1  # exactly one call even after the repeated confirmation
        call = mutation[0]
        assert call["db_id"] == "QA_A"
        assert call["item_id"] == 7
        assert call["qty"] == args["qty"]
    else:
        assert works_consumable_sinks["consume"] == []
        assert works_consumable_sinks["set_qty"] == []
        assert len(works_consumable_sinks["works"]) == 1
        manager = works_consumable_sinks["works"][0]
        mock_method = getattr(manager, sink)
        assert mock_method.call_count == 1
        kwargs = mock_method.call_args.kwargs
        assert kwargs.get("inv_no") == "101"
        assert kwargs.get("serial_number") == "TEST-101"
        assert kwargs.get("db_name") == "QA_A"
        if sink == "add_component_replacement":
            assert kwargs.get("component_type") == "drum"
            assert kwargs.get("component_model") == "DM-1"

# --- Portal-only saved-document mail draft -------------------------------------

SAVED_DOC_PERMS = ["chat.ai.use", "mail.access", "my_files.read"]
SAVED_DOC_URL = "/api/v1/chat/ai/actions/saved-document/mail-draft"


def _portal_user(user_id: int = 99, perms=None):
    from backend.models.auth import User

    granted = list(SAVED_DOC_PERMS if perms is None else perms)
    return User(
        id=user_id,
        username="actor",
        role="viewer",
        is_active=True,
        permissions=granted,
        use_custom_permissions=True,
        custom_permissions=list(granted),
    )


def _saved_doc_client(user):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from backend.api.deps import get_current_active_user
    from backend.api.v1.chat.ai import router as ai_router

    app = FastAPI()
    app.include_router(ai_router, prefix="/api/v1/chat")
    if user is not None:
        app.dependency_overrides[get_current_active_user] = lambda: user
    return TestClient(app)


def _draft_body(file_id: str, sha256: str, **overrides) -> dict:
    body = {
        "file_id": file_id,
        "sha256": sha256,
        "to": "boss@example.com",
        "subject": "Документ из ассистента",
        "body": "Посмотрите вложение, пожалуйста.",
    }
    body.update(overrides)
    return body


@pytest.fixture
def saved_doc_runtime(act_runtime, tmp_path, monkeypatch):
    from backend.services.my_files_antivirus_service import SecurityScanResult
    from backend.services.my_files_service import MyFilesService

    service = MyFilesService(
        database_url=act_runtime.url,
        storage_root=tmp_path / "my-files",
        antivirus_scanner=lambda _path: SecurityScanResult(status="clean", engine="test"),
    )
    monkeypatch.setattr("backend.ai_chat.action_cards.my_files_service", service)
    sends = []

    def fake_send(**kwargs):
        sends.append(kwargs)
        return {"ok": True, "message_id": "mail-out-1"}

    monkeypatch.setattr("backend.ai_chat.action_cards.mail_service", SimpleNamespace(send_message=fake_send))
    return SimpleNamespace(act=act_runtime, files=service, sends=sends)


def _stage_saved_file(service, file_name: str, content: bytes, *, process: bool = True) -> str:
    from backend.models.auth import User

    spool_path = service.new_spool_path(file_name)
    spool_path.write_bytes(content)
    created = service.create_pending_upload(
        actor=User(id=99, username="actor", role="viewer", is_active=True),
        original_file_name=file_name,
        mime_type="application/octet-stream",
        spool_path=spool_path,
        original_size_bytes=len(content),
        retention_days=7,
    )
    if process:
        processed = service.process_file(created["id"])
        assert processed is not None and processed["status"] == "ready"
    return created["id"]


def _pending_rows(url, action_type="office.mail.send") -> list:
    with app_session(url) as db:
        return [
            row for row in db.query(AppAiPendingAction).all()
            if row.action_type == action_type
        ]


def _strip_viewer_baseline(monkeypatch, perm: str) -> None:
    """Custom permission lists are additive over the viewer baseline, so the only way
    a deployment loses a baseline grant is the baseline itself."""
    from backend.services.authorization_service import authorization_service

    viewer = set(authorization_service._permissions_by_role["viewer"])
    viewer.discard(perm)
    monkeypatch.setitem(authorization_service._permissions_by_role, "viewer", viewer)


def test_saved_document_mail_draft_lifecycle_single_send_exact_bytes(saved_doc_runtime):
    content = b"saved-doc-bytes-" + bytes(range(64))
    sha = hashlib.sha256(content).hexdigest()
    file_id = _stage_saved_file(saved_doc_runtime.files, "report.docx", content)
    client = _saved_doc_client(_portal_user())

    first = client.post(SAVED_DOC_URL, json=_draft_body(file_id, sha))
    assert first.status_code == 200, first.text
    created = first.json()
    assert created["id"] and created["status"] == "pending"
    assert created["conversation_id"] and created["message_id"]

    repeat = client.post(SAVED_DOC_URL, json=_draft_body(file_id, sha))
    assert repeat.status_code == 200, repeat.text
    assert repeat.json()["id"] == created["id"]
    assert repeat.json()["message_id"] == created["message_id"]
    assert saved_doc_runtime.sends == []

    rows = _pending_rows(saved_doc_runtime.act.url)
    assert len(rows) == 1
    preview = json.loads(rows[0].preview_json)
    pin = preview["mail"]["saved_document"]
    assert pin == {"file_name": "report.docx", "size": len(content), "sha256": sha}
    assert preview["mail"]["attachment_count"] == 1
    payload = json.loads(rows[0].payload_json)
    assert payload["saved_document"]["blob_id"]
    assert payload["attachment_refs"] == [] and payload["generated_file_specs"] == []

    confirm = client.post(f"/api/v1/chat/ai/actions/{created['id']}/confirm")
    assert confirm.status_code == 200, confirm.text
    confirm_again = client.post(f"/api/v1/chat/ai/actions/{created['id']}/confirm")
    assert confirm_again.status_code == 200, confirm_again.text

    assert len(saved_doc_runtime.sends) == 1
    send = saved_doc_runtime.sends[0]
    assert send["to"] == ["boss@example.com"]
    assert send["subject"] == "Документ из ассистента"
    assert send["body"] == "Посмотрите вложение, пожалуйста."
    assert send["is_html"] is False
    assert send["user_id"] == 99
    assert send["idempotency_key"] == f"ai-action:{created['id']}"
    assert send["require_idempotency"] is True
    assert send["attachments"] == [("report.docx", content)]


def test_saved_document_mail_draft_missing_not_ready_or_wrong_hash_no_card(saved_doc_runtime):
    client = _saved_doc_client(_portal_user())
    sha = hashlib.sha256(b"x").hexdigest()

    missing = client.post(SAVED_DOC_URL, json=_draft_body("no-such-file", sha))
    assert missing.status_code == 409
    assert missing.json()["detail"] == "Файл ещё не готов, изменён или недоступен. Проверьте его в Моих файлах."

    content = b"real-bytes"
    file_id = _stage_saved_file(saved_doc_runtime.files, "real.txt", content)
    wrong_hash = client.post(SAVED_DOC_URL, json=_draft_body(file_id, hashlib.sha256(b"other").hexdigest()))
    assert wrong_hash.status_code == 409

    unprocessed_id = _stage_saved_file(saved_doc_runtime.files, "pending.bin", b"pending", process=False)
    not_ready = client.post(SAVED_DOC_URL, json=_draft_body(unprocessed_id, hashlib.sha256(b"pending").hexdigest()))
    assert not_ready.status_code == 409

    assert _pending_rows(saved_doc_runtime.act.url) == []
    assert saved_doc_runtime.sends == []


def test_saved_document_mail_confirm_rejects_tampered_or_replaced_content(saved_doc_runtime):
    content = b"original-bytes-123"
    sha = hashlib.sha256(content).hexdigest()
    file_id = _stage_saved_file(saved_doc_runtime.files, "report.docx", content)
    client = _saved_doc_client(_portal_user())
    created = client.post(SAVED_DOC_URL, json=_draft_body(file_id, sha)).json()

    # Out-of-band content change after the draft: the immutable storage revision no
    # longer matches the pinned digest.
    download = saved_doc_runtime.files.get_download(file_id=file_id, user_id=99, owner_only=True)
    download.path.write_bytes(b"tampered-content!!")
    assert len(b"tampered-content!!") == len(content)

    client.post(f"/api/v1/chat/ai/actions/{created['id']}/confirm")
    assert saved_doc_runtime.sends == []
    rows = _pending_rows(saved_doc_runtime.act.url)
    assert rows[0].status == "failed"


def test_saved_document_mail_confirm_denied_when_read_permission_revoked(saved_doc_runtime, monkeypatch):
    content = b"bytes-for-revoke"
    sha = hashlib.sha256(content).hexdigest()
    file_id = _stage_saved_file(saved_doc_runtime.files, "report.docx", content)
    user = _portal_user()
    client = _saved_doc_client(user)
    created = client.post(SAVED_DOC_URL, json=_draft_body(file_id, sha)).json()

    for target in (user.permissions, user.custom_permissions):
        while "my_files.read" in target:
            target.remove("my_files.read")
    _strip_viewer_baseline(monkeypatch, "my_files.read")

    client.post(f"/api/v1/chat/ai/actions/{created['id']}/confirm")
    assert saved_doc_runtime.sends == []


def test_saved_document_mail_hostile_overrides_cannot_substitute_file(saved_doc_runtime):
    content = b"hostile-test-bytes"
    sha = hashlib.sha256(content).hexdigest()
    file_id = _stage_saved_file(saved_doc_runtime.files, "report.docx", content)
    client = _saved_doc_client(_portal_user())

    first = client.post(SAVED_DOC_URL, json=_draft_body(file_id, sha)).json()
    client.post(
        f"/api/v1/chat/ai/actions/{first['id']}/confirm",
        json={"saved_document": {"file_id": "attacker-controlled", "sha256": sha, "blob_id": "x", "file_name": "evil.exe", "size": 1}},
    )
    assert saved_doc_runtime.sends == []

    second = client.post(SAVED_DOC_URL, json=_draft_body(file_id, sha, subject="Другая тема")).json()
    client.post(
        f"/api/v1/chat/ai/actions/{second['id']}/confirm",
        json={"attachment_refs": [{"message_id": "m", "attachment_id": "a"}]},
    )
    assert saved_doc_runtime.sends == []


def test_saved_document_mail_draft_schema_and_authorization(saved_doc_runtime, monkeypatch):
    content = b"schema-bytes"
    sha = hashlib.sha256(content).hexdigest()
    file_id = _stage_saved_file(saved_doc_runtime.files, "report.docx", content)

    user = _portal_user()
    client = _saved_doc_client(user)
    extra = client.post(SAVED_DOC_URL, json=_draft_body(file_id, sha, file_name="injected.docx"))
    assert extra.status_code == 422
    composite = client.post(SAVED_DOC_URL, json=_draft_body(file_id, sha, to="Boss <boss@example.com>"))
    assert composite.status_code == 422

    anonymous = _saved_doc_client(None)
    assert anonymous.post(SAVED_DOC_URL, json=_draft_body(file_id, sha)).status_code in {401, 403}

    no_mail = _saved_doc_client(_portal_user(perms=["chat.ai.use", "my_files.read"]))
    _strip_viewer_baseline(monkeypatch, "mail.access")
    assert no_mail.post(SAVED_DOC_URL, json=_draft_body(file_id, sha)).status_code == 403
    # Custom grants are additive per user, so the mail.access strip above does not
    # affect the next case: this user still carries mail.access explicitly.
    no_files = _saved_doc_client(_portal_user(perms=["chat.ai.use", "mail.access"]))
    _strip_viewer_baseline(monkeypatch, "my_files.read")
    assert no_files.post(SAVED_DOC_URL, json=_draft_body(file_id, sha)).status_code == 403

    assert _pending_rows(saved_doc_runtime.act.url) == []
    assert saved_doc_runtime.sends == []

# --- Portal-only saved-document chat draft -------------------------------------

SAVED_CHAT_PERMS = ["chat.ai.use", "chat.read", "chat.write", "my_files.read"]
SAVED_CHAT_URL = "/api/v1/chat/ai/actions/saved-document/chat-draft"


def _chat_portal_user(user_id: int = 99, perms=None):
    return _portal_user(user_id=user_id, perms=(SAVED_CHAT_PERMS if perms is None else perms))


def _chat_draft_body(file_id: str, sha256: str, conversation_id: str, **overrides) -> dict:
    body = {
        "file_id": file_id,
        "sha256": sha256,
        "conversation_id": conversation_id,
        "text": "Документ по запросу.",
    }
    body.update(overrides)
    return body


@pytest.fixture
def saved_chat_runtime(saved_doc_runtime, tmp_path, monkeypatch):
    """Real chat persistence on sqlite: direct + two identically titled groups with
    correct members, plus one outsider group the actor is not a member of."""
    act = saved_doc_runtime.act
    chat = act.chat
    attachments_root = tmp_path / "chat-attachments"
    attachments_root.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(chat, "_attachments_root", attachments_root)
    with app_session(act.url) as db:
        for user_id, name in ((5, "Peer"), (6, "Outsider")):
            if db.get(AppUser, user_id) is None:
                db.add(AppUser(id=user_id, username=name.lower(), full_name=name, role="viewer", is_active=True))
        db.flush()
    direct = chat.create_direct_conversation(current_user_id=99, peer_user_id=5)
    direct_id = str(direct.get("id") or direct.get("conversation_id") or "")
    group_a = chat.create_group_conversation(current_user_id=99, title="Identical Group", member_user_ids=[5])
    group_b = chat.create_group_conversation(current_user_id=99, title="Identical Group", member_user_ids=[5, 6])
    outsider = chat.create_group_conversation(current_user_id=5, title="No Actor Group", member_user_ids=[6])
    member_group = chat.create_group_conversation(current_user_id=5, title="Actor Member Group", member_user_ids=[99])
    assert direct_id
    return SimpleNamespace(
        **vars(saved_doc_runtime),
        chat=chat,
        direct_id=direct_id,
        group_a_id=str(group_a.get("id") or ""),
        group_b_id=str(group_b.get("id") or ""),
        outsider_id=str(outsider.get("id") or ""),
        member_group_id=str(member_group.get("id") or ""),
    )


def _target_messages(conversation_id: str):
    # Group creation posts system service messages into the timeline; delivery
    # assertions concern user/file messages only.
    with chat_session() as db:
        return [
            row
            for row in db.execute(
                select(ChatMessage).where(ChatMessage.conversation_id == conversation_id)
            ).scalars()
            if str(getattr(row, "kind", "") or "") != "system"
        ]


def _target_attachments(conversation_id: str):
    from backend.chat.models import ChatMessageAttachment

    with chat_session() as db:
        rows = []
        for message in db.execute(
            select(ChatMessage).where(ChatMessage.conversation_id == conversation_id)
        ).scalars():
            rows.extend(
                db.execute(
                    select(ChatMessageAttachment).where(ChatMessageAttachment.message_id == message.id)
                ).scalars()
            )
        return rows


def test_saved_document_chat_draft_lifecycle_direct_and_group(saved_chat_runtime):
    content = b"chat-pin-bytes-" + bytes(range(32))
    sha = hashlib.sha256(content).hexdigest()
    file_id = _stage_saved_file(saved_chat_runtime.files, "report.docx", content)
    client = _saved_doc_client(_chat_portal_user())

    for target in (saved_chat_runtime.direct_id, saved_chat_runtime.group_a_id):
        body = _chat_draft_body(file_id, sha, target)
        first = client.post(SAVED_CHAT_URL, json=body)
        assert first.status_code == 200, first.text
        created = first.json()
        repeat = client.post(SAVED_CHAT_URL, json=body)
        assert repeat.json()["id"] == created["id"]
        assert repeat.json()["message_id"] == created["message_id"]
        # The draft endpoint never delivers anything to the target conversation.
        assert _target_messages(target) == []

        rows = [row for row in _pending_rows(saved_chat_runtime.act.url, action_type="chat.message.send")]
        assert len(rows) == 1
        preview = json.loads(rows[0].preview_json)
        pin = preview["saved_document"]
        assert pin == {"file_name": "report.docx", "size": len(content), "sha256": sha}
        # The target label is the server-resolved conversation title.
        assert preview["target"]["label"]
        assert preview["target"]["conversation_id"] == target

        confirm = client.post(f"/api/v1/chat/ai/actions/{created['id']}/confirm")
        assert confirm.status_code == 200, confirm.text
        again = client.post(f"/api/v1/chat/ai/actions/{created['id']}/confirm")
        assert again.status_code == 200, again.text

        messages = _target_messages(target)
        assert len(messages) == 1
        assert messages[0].client_message_id == f"ai-action:{created['id']}"
        attachments = _target_attachments(target)
        assert len(attachments) == 1
        attachment = attachments[0]
        assert attachment.file_name == "report.docx"
        download = saved_chat_runtime.chat.get_attachment_for_download(
            current_user_id=99,
            message_id=str(messages[0].id),
            attachment_id=str(attachment.id),
        )
        payload_bytes = Path(str(download["path"])).read_bytes()
        assert payload_bytes == content

        # Clean up target rows so the next loop iteration starts empty.
        with chat_session() as db:
            for message in list(db.execute(select(ChatMessage).where(ChatMessage.conversation_id == target)).scalars()):
                db.delete(message)
        with app_session(saved_chat_runtime.act.url) as db:
            for row in list(db.execute(select(AppAiPendingAction)).scalars()):
                db.delete(row)


def test_saved_document_chat_draft_denial_matrix(saved_chat_runtime):
    content = b"denial-matrix-bytes"
    sha = hashlib.sha256(content).hexdigest()
    file_id = _stage_saved_file(saved_chat_runtime.files, "report.docx", content)
    client = _saved_doc_client(_chat_portal_user())

    # Nonmember of the target: rejected before any card exists.
    nonmember = client.post(SAVED_CHAT_URL, json=_chat_draft_body(file_id, sha, saved_chat_runtime.outsider_id))
    assert nonmember.status_code in {403, 404}
    # Wrong kind: the assistant surface itself is not a direct/group target.
    wrong_kind = client.post(SAVED_CHAT_URL, json=_chat_draft_body(file_id, sha, "agent-conv"))
    assert wrong_kind.status_code == 400
    # Unknown conversation id.
    missing = client.post(SAVED_CHAT_URL, json=_chat_draft_body(file_id, sha, "no-such-conversation"))
    assert missing.status_code in {403, 404}
    # Extra/unknown selectors are schema-forbidden; missing target fails validation.
    extra = client.post(SAVED_CHAT_URL, json=_chat_draft_body(file_id, sha, saved_chat_runtime.direct_id, peer_name="Peer"))
    assert extra.status_code == 422
    incomplete = client.post(SAVED_CHAT_URL, json={"file_id": file_id, "sha256": sha, "text": "x"})
    assert incomplete.status_code == 422

    assert _pending_rows(saved_chat_runtime.act.url, action_type="chat.message.send") == []
    assert _target_messages(saved_chat_runtime.direct_id) == []


def test_saved_document_chat_draft_identical_titles_keep_exact_target(saved_chat_runtime):
    content = b"identical-titles-bytes"
    sha = hashlib.sha256(content).hexdigest()
    file_id = _stage_saved_file(saved_chat_runtime.files, "report.docx", content)
    client = _saved_doc_client(_chat_portal_user())

    created = client.post(SAVED_CHAT_URL, json=_chat_draft_body(file_id, sha, saved_chat_runtime.group_b_id))
    assert created.status_code == 200, created.text
    confirm = client.post(f"/api/v1/chat/ai/actions/{created.json()['id']}/confirm")
    assert confirm.status_code == 200, confirm.text

    # Delivery lands in exactly the picked conversation — never redirected by title.
    assert len(_target_messages(saved_chat_runtime.group_b_id)) == 1
    assert _target_messages(saved_chat_runtime.group_a_id) == []


def test_saved_document_chat_confirm_rechecks_live_membership(saved_chat_runtime):
    content = b"revoked-membership-bytes"
    sha = hashlib.sha256(content).hexdigest()
    file_id = _stage_saved_file(saved_chat_runtime.files, "report.docx", content)
    client = _saved_doc_client(_chat_portal_user())
    created = client.post(SAVED_CHAT_URL, json=_chat_draft_body(file_id, sha, saved_chat_runtime.group_a_id)).json()

    # Membership lost between creation and confirmation: no delivery.
    with chat_session() as db:
        member = db.execute(
            select(ChatMember).where(
                ChatMember.conversation_id == saved_chat_runtime.group_a_id,
                ChatMember.user_id == 99,
            )
        ).scalars().first()
        db.delete(member)
    client.post(f"/api/v1/chat/ai/actions/{created['id']}/confirm")
    assert _target_messages(saved_chat_runtime.group_a_id) == []


def test_saved_document_chat_confirm_rejects_tampered_file_and_overrides(saved_chat_runtime):
    content = b"chat-tamper-bytes!"
    sha = hashlib.sha256(content).hexdigest()
    file_id = _stage_saved_file(saved_chat_runtime.files, "report.docx", content)
    client = _saved_doc_client(_chat_portal_user())

    first = client.post(SAVED_CHAT_URL, json=_chat_draft_body(file_id, sha, saved_chat_runtime.direct_id)).json()
    hostile = client.post(
        f"/api/v1/chat/ai/actions/{first['id']}/confirm",
        json={"text": "hostile override"},
    )
    assert hostile.status_code >= 400
    assert _target_messages(saved_chat_runtime.direct_id) == []
    # The rejection happens before the CAS claim: the card is still pending and a
    # legitimate confirmation executes it exactly once.
    rows = [row for row in _pending_rows(saved_chat_runtime.act.url, action_type="chat.message.send") if row.id == first["id"]]
    assert len(rows) == 1
    assert rows[0].status == "pending"
    legitimate = client.post(f"/api/v1/chat/ai/actions/{first['id']}/confirm")
    assert legitimate.status_code == 200, legitimate.text
    assert len(_target_messages(saved_chat_runtime.direct_id)) == 1
    replay = client.post(f"/api/v1/chat/ai/actions/{first['id']}/confirm")
    assert replay.status_code == 200, replay.text
    assert len(_target_messages(saved_chat_runtime.direct_id)) == 1

    second = client.post(
        SAVED_CHAT_URL,
        json=_chat_draft_body(file_id, sha, saved_chat_runtime.group_a_id, text="Иная подпись."),
    ).json()
    download = saved_chat_runtime.files.get_download(file_id=file_id, user_id=99, owner_only=True)
    download.path.write_bytes(b"chat-tamper-XXXXXX")
    client.post(f"/api/v1/chat/ai/actions/{second['id']}/confirm")
    assert _target_messages(saved_chat_runtime.group_a_id) == []


def test_saved_document_chat_draft_group_files_disabled_denied(saved_chat_runtime, monkeypatch):
    content = b"files-disabled-bytes"
    sha = hashlib.sha256(content).hexdigest()
    file_id = _stage_saved_file(saved_chat_runtime.files, "report.docx", content)
    client = _saved_doc_client(_chat_portal_user())

    # The actor is a plain member of member_group (created by user 5); with the
    # files ACL off for plain members the draft must be denied before any card.
    monkeypatch.setattr(
        "backend.chat.chat_group_permissions.load_members_send_files",
        lambda session, conversation_id: False,
    )
    denied = client.post(SAVED_CHAT_URL, json=_chat_draft_body(file_id, sha, saved_chat_runtime.member_group_id))
    assert denied.status_code == 403
    assert _pending_rows(saved_chat_runtime.act.url, action_type="chat.message.send") == []
    assert _target_messages(saved_chat_runtime.member_group_id) == []
def _outbox_rows_for_message(message_id):
    from backend.chat.models import ChatEventOutbox

    with chat_session() as db:
        return list(
            db.execute(
                select(ChatEventOutbox).where(ChatEventOutbox.message_id == str(message_id))
            ).scalars()
        )


def test_saved_document_chat_confirm_enqueues_realtime_outbox_once(saved_chat_runtime, monkeypatch):
    # The act harness neutralizes realtime side effects on its service instance for
    # isolation; this test specifically verifies the real postcommit queue wiring,
    # so the genuine method is restored (transport/push stay harness-fake).
    import types as _types

    import backend.ai_chat.service as ai_module

    svc = ai_module.ai_chat_service
    real_impl = ai_module.AiChatService._enqueue_message_side_effects_after_send
    monkeypatch.setattr(
        svc,
        "_enqueue_message_side_effects_after_send",
        _types.MethodType(real_impl, svc),
    )

    content = b"chat-realtime-bytes-01"
    sha = hashlib.sha256(content).hexdigest()
    file_id = _stage_saved_file(saved_chat_runtime.files, "report.docx", content)
    client = _saved_doc_client(_chat_portal_user())

    created = client.post(SAVED_CHAT_URL, json=_chat_draft_body(file_id, sha, saved_chat_runtime.group_a_id)).json()
    confirm = client.post(f"/api/v1/chat/ai/actions/{created['id']}/confirm")
    assert confirm.status_code == 200, confirm.text

    messages = _target_messages(saved_chat_runtime.group_a_id)
    assert len(messages) == 1
    rows = _outbox_rows_for_message(messages[0].id)
    # The postcommit queue carries the message-created effects for the exact target:
    # correct conversation, and the other group member (user 5) among recipients.
    assert rows, "realtime outbox must receive the message-created effects"
    assert all(str(row.conversation_id) == saved_chat_runtime.group_a_id for row in rows)
    recipient_ids = {int(row.target_user_id) for row in rows}
    assert 5 in recipient_ids
    count_before = len(rows)

    # A repeated confirmation is a replay: no second execution, no extra outbox rows.
    again = client.post(f"/api/v1/chat/ai/actions/{created['id']}/confirm")
    assert again.status_code == 200, again.text
    assert len(_target_messages(saved_chat_runtime.group_a_id)) == 1
    assert len(_outbox_rows_for_message(messages[0].id)) == count_before


def test_saved_document_chat_confirm_survives_realtime_enqueue_failure(saved_chat_runtime, monkeypatch):
    content = b"chat-outbox-down-bytes"
    sha = hashlib.sha256(content).hexdigest()
    file_id = _stage_saved_file(saved_chat_runtime.files, "report.docx", content)
    client = _saved_doc_client(_chat_portal_user())

    created = client.post(SAVED_CHAT_URL, json=_chat_draft_body(file_id, sha, saved_chat_runtime.direct_id)).json()

    # Patch after the draft exists: the surface materialization path uses the same
    # enqueue helper, and this failure must model only the delivery-time publication.
    def _raise_enqueue(**kwargs):
        raise RuntimeError("outbox backend down")

    monkeypatch.setattr(
        "backend.ai_chat.service.ai_chat_service._enqueue_message_side_effects_after_send",
        _raise_enqueue,
    )
    confirm = client.post(f"/api/v1/chat/ai/actions/{created['id']}/confirm")
    assert confirm.status_code == 200, confirm.text

    # The persisted delivery stands: a queue failure never reclassifies it as failed,
    # and a repeated confirmation cannot duplicate the message.
    messages = _target_messages(saved_chat_runtime.direct_id)
    assert len(messages) == 1
    rows = [row for row in _pending_rows(saved_chat_runtime.act.url, action_type="chat.message.send") if row.id == created["id"]]
    assert rows[0].status == "confirmed"

    again = client.post(f"/api/v1/chat/ai/actions/{created['id']}/confirm")
    assert again.status_code == 200, again.text
    assert len(_target_messages(saved_chat_runtime.direct_id)) == 1


def test_saved_document_chat_confirm_rechecks_files_acl(saved_chat_runtime, monkeypatch):
    content = b"chat-files-acl-bytes"
    sha = hashlib.sha256(content).hexdigest()
    file_id = _stage_saved_file(saved_chat_runtime.files, "report.docx", content)
    client = _saved_doc_client(_chat_portal_user())

    # The draft is created while the files ACL still allows plain members to post.
    created = client.post(SAVED_CHAT_URL, json=_chat_draft_body(file_id, sha, saved_chat_runtime.member_group_id))
    assert created.status_code == 200, created.text
    card = created.json()

    # Revoking the files permission between draft and confirm must stop the delivery:
    # the live ACL is re-evaluated at confirmation time, not trusted from creation.
    monkeypatch.setattr(
        "backend.chat.chat_group_permissions.load_members_send_files",
        lambda session, conversation_id: False,
    )
    client.post(f"/api/v1/chat/ai/actions/{card['id']}/confirm")
    assert _target_messages(saved_chat_runtime.member_group_id) == []


# --- Private one-input mail intent (MCP phase 2 slice) ----------------------
#
# Real HTTP boundary: TestClient -> /api/v1/assistant/mcp with a real issued
# grant, the private x-hub-mail-intent header and params._meta carrying the
# OpenCode session/admitted-input correlation. The harness alone calls the
# internal issuer (no route exists); session activity lookups are stubbed,
# revocation checks stay real against the isolated app-database store.

MI_MCP_URL = "/api/v1/assistant/mcp"
MI_TOOL = "hub_office_action_mail_send_draft"
MI_OC_SESSION = "ses_" + "a1" * 13
MI_INPUT = "msg_miinput001"
MI_PERMS = ["chat.ai.use", "chat.ai.sandbox", "mail.access", "my_files.read"]
MI_TRIGGER = "Подготовь письмо на ivanov@corp.local: в тексте укажи petrov@corp.local"
MI_ARGS = {"to": ["ivanov@corp.local"], "subject": "Тема", "body": "В тексте укажи petrov@corp.local для справки"}


def _mi_meta(session=MI_OC_SESSION, input_id=MI_INPUT):
    return {"ai.opencode/sessionID": session, "hub/admittedInputID": input_id}


@pytest.fixture
def mail_intent_runtime(saved_doc_runtime, monkeypatch):
    from backend.assistant_gateway.grants import issue_assistant_grant
    from backend.services.auth_runtime_store_service import AuthRuntimeStoreService

    monkeypatch.setenv("MCP_ACT_DRAFT_ENABLED", "1")
    monkeypatch.setenv("MCP_ACT_MAIL_INTENT_ENABLED", "1")
    monkeypatch.setenv("MCP_ACT_MAIL_SEND_DRAFT_ENABLED", "1")
    store = AuthRuntimeStoreService(database_url=saved_doc_runtime.act.url)
    monkeypatch.setattr("backend.assistant_gateway.mail_intent.auth_runtime_store_service", store)
    monkeypatch.setattr("backend.assistant_gateway.mcp.auth_runtime_store_service", store)
    monkeypatch.setattr("backend.assistant_gateway.router.auth_runtime_store_service", store)
    monkeypatch.setattr("backend.utils.rate_limit_guard.auth_runtime_store_service", store)
    monkeypatch.setattr("backend.assistant_gateway.router.user_service", saved_doc_runtime.act.users)
    # External session-activity lookups are stubbed; everything else (grant
    # signature/expiry verification, jti revocation, RBAC, the runtime store)
    # executes for real against the isolated app database.
    monkeypatch.setattr(
        "backend.assistant_gateway.router.session_service",
        SimpleNamespace(
            is_session_active_for_user=lambda *a, **k: True,
            is_session_active=lambda *a, **k: True,
            touch_session_nowait=lambda *a, **k: None,
        ),
    )
    with app_session(saved_doc_runtime.act.url) as db:
        row = db.get(AppUser, 99)
        row.custom_permissions_json = json.dumps(MI_PERMS)
    token, _expires = issue_assistant_grant(user_id=99, session_id="hub-session-mi")
    return SimpleNamespace(saved=saved_doc_runtime, store=store, token=token)


def _mi_client():
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    app = FastAPI()
    app.include_router(assistant_mcp.router, prefix="/api/v1/assistant")
    return TestClient(app)


def _mi_claims(runtime):
    from backend.assistant_gateway.grants import verify_assistant_grant

    return verify_assistant_grant(runtime.token)


def _mi_issue(runtime, *, trigger=MI_TRIGGER, session=MI_OC_SESSION, input_id=MI_INPUT):
    from backend.assistant_gateway.mail_intent import issue_mail_intent

    return issue_mail_intent(
        claims=_mi_claims(runtime), session_id=session, input_id=input_id, trigger_text=trigger
    )


def _mi_call(client, runtime, arguments, *, handle=None, meta=None, tool=MI_TOOL, extra_headers=()):
    params = {"name": tool, "arguments": arguments}
    if meta is not None:
        params["_meta"] = meta
    headers = [("Authorization", f"Bearer {runtime.token}")]
    if handle is not None:
        headers.append(("x-hub-mail-intent", handle))
    headers.extend(extra_headers)
    return client.post(
        MI_MCP_URL,
        json={"jsonrpc": "2.0", "id": uuid.uuid4().hex, "method": "tools/call", "params": params},
        headers=headers,
    )


def _mi_wire_text(response) -> str:
    body = response.json()
    result = body.get("result") or {}
    parts = result.get("content") or []
    return "\n".join(str(part.get("text") or "") for part in parts if isinstance(part, dict))


def _mi_is_error(response) -> bool:
    body = response.json()
    if "error" in body:
        return True
    return bool((body.get("result") or {}).get("isError"))


def _mi_assert_denied(response):
    """Tool-level T-08 unavailability: HTTP stays 200, nothing is created."""
    assert response.status_code == 200, response.text
    assert response.json()["result"]["isError"] is True, response.text
    assert assistant_mcp._ACT_UNAVAILABLE_TEXT in _mi_wire_text(response), response.text


def _mi_assert_success(response):
    assert response.status_code == 200, response.text
    assert response.json().get("result", {}).get("isError") is not True, response.text
    assert "error" not in response.json(), response.text


def _mi_rows(runtime):
    return _pending_rows(runtime.saved.act.url)


def test_portal_mail_confirmation_is_bound_and_plain_text_only(mail_intent_runtime, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from backend.api.deps import get_current_active_user, get_current_session_id
    from backend.api.v1 import mail

    runtime = mail_intent_runtime
    app = FastAPI()
    app.include_router(mail.router, prefix="/mail")
    client = TestClient(app)
    user = _portal_user(perms=MI_PERMS)
    app.dependency_overrides[get_current_active_user] = lambda: user
    app.dependency_overrides[get_current_session_id] = lambda: "hub-session-mi"
    monkeypatch.setattr(mail, "session_service", SimpleNamespace(is_session_active_for_user=lambda *a, **kw: True))
    monkeypatch.setattr(mail.mail_service, "send_message", lambda **kw: runtime.saved.sends.append(kw) or {"ok": True})
    # Legacy checks run against the pre-migration configuration; the structured
    # migration switch is pinned explicitly because the runtime fixture enables it.
    monkeypatch.setenv("MCP_ACT_MAIL_SEND_DRAFT_ENABLED", "0")
    payload = dict(binding_id=_mi_claims(runtime).binding_id, session_id=MI_OC_SESSION, input_id=MI_INPUT,
                   recipient="ivanov@corp.local", subject="Техника", body="Монитор\nПочта: petrov@corp.local")
    url = "/mail/messages/assistant-confirm"
    for change in ({"binding_id": "other"}, {"cc": ["other@example.org"]}, {"is_html": True},
                   {"recipient": "a@corp.local; b@corp.local"}, {"subject": "a\nb"}, {"body": ""}):
        assert client.post(url, json={**payload, **change}).status_code in (409, 422)
    monkeypatch.setenv("MCP_ACT_MAIL_INTENT_ENABLED", "0")
    assert client.post(url, json=payload).status_code == 403
    monkeypatch.setenv("MCP_ACT_MAIL_INTENT_ENABLED", "1")
    monkeypatch.setenv("MCP_ACT_MAIL_SEND_DRAFT_ENABLED", "1")
    # Under the structured flag even a perfectly valid legacy immediate-send request
    # is a conflict: the card flow owns assistant mail and nothing is sent here.
    blocked = client.post(url, json=payload)
    assert blocked.status_code == 409, blocked.text
    assert blocked.json()["detail"] == "Подтвердите отправку в карточке ассистента."
    assert not runtime.saved.sends
    monkeypatch.setenv("MCP_ACT_MAIL_SEND_DRAFT_ENABLED", "0")
    assert client.post(url, json=payload).json() == {"ok": True}
    [sent] = runtime.saved.sends
    assert sent["to"] == [payload["recipient"]] and sent["body"] == payload["body"]
    assert sent["is_html"] is False and sent["subject"] == payload["subject"]
    assert sent["require_idempotency"] and sent["idempotency_key"].startswith("assistant:")


def test_mail_intent_lifecycle_portal_confirm_single_send(mail_intent_runtime):
    runtime = mail_intent_runtime
    client = _mi_client()
    handle = _mi_issue(runtime)

    first = _mi_call(client, runtime, MI_ARGS, handle=handle, meta=_mi_meta())
    _mi_assert_success(first)
    rows = _mi_rows(runtime)
    assert len(rows) == 1
    payload = json.loads(rows[0].payload_json)
    assert payload["to"] == ["ivanov@corp.local"]
    assert payload["cc"] == [] and payload["bcc"] == []
    assert payload["pin_delivery"] is True
    assert payload["is_html"] is False
    assert payload["subject"] == "Тема"
    assert "petrov@corp.local" in payload["body"]
    wire = _mi_wire_text(first)
    assert rows[0].id in wire
    assert "petrov@corp.local" not in wire  # no body echo back into the model
    assert rows[0].message_id
    assert runtime.saved.sends == []

    # Repeat of the same finished handle replays the existing card: same id,
    # same surface message, no second row, no delivery.
    conv = rows[0].conversation_id
    with chat_session() as db:
        messages_before = db.query(ChatMessage).filter(ChatMessage.conversation_id == conv).count()
    repeat = _mi_call(client, runtime, MI_ARGS, handle=handle, meta=_mi_meta())
    _mi_assert_success(repeat)
    assert rows[0].id in _mi_wire_text(repeat)
    assert [row.id for row in _mi_rows(runtime)] == [rows[0].id]
    with chat_session() as db:
        messages_after = db.query(ChatMessage).filter(ChatMessage.conversation_id == conv).count()
    assert messages_after == messages_before == 1
    assert runtime.saved.sends == []

    # Hostile confirm-time overrides cannot reroute the pinned delivery: every
    # attempt is a real client error (never a 500) and the card stays pending.
    portal = _saved_doc_client(_portal_user(perms=MI_PERMS))
    action_id = rows[0].id
    for hostile in (
        {"to": ["evil@evil.invalid"]},
        {"cc": ["evil@evil.invalid"]},
        {"bcc": ["evil@evil.invalid"]},
        {"is_html": True},
        {"mailbox_id": "attacker-mailbox"},
        {"pin_delivery": False},
        {"attachment_refs": [{"message_id": "m-hostile", "attachment_id": "a-hostile"}]},
        {"reply_to_message_id": "forged-anchor"},
    ):
        hostile_response = portal.post(f"/api/v1/chat/ai/actions/{action_id}/confirm", json=hostile)
        assert 400 <= hostile_response.status_code < 500, (hostile, hostile_response.status_code, hostile_response.text)
        assert runtime.saved.sends == [], hostile
        with app_session(runtime.saved.act.url) as db:
            assert db.get(AppAiPendingAction, action_id).status == "pending"

    # The real portal confirm executes exactly once; subject/body-only edits are
    # the allowed shape and the sink must carry the edited content, the exact
    # pinned recipient and the stable idempotency key. A repeat confirm is a
    # replay, not a second send.
    confirm = portal.post(
        f"/api/v1/chat/ai/actions/{action_id}/confirm",
        json={"subject": "Исправлено", "body": "Проверенный текст"},
    )
    assert confirm.status_code == 200, confirm.text
    confirm_again = portal.post(f"/api/v1/chat/ai/actions/{action_id}/confirm")
    assert confirm_again.status_code == 200, confirm_again.text
    assert len(runtime.saved.sends) == 1
    send = runtime.saved.sends[0]
    assert send["to"] == ["ivanov@corp.local"]
    assert send["subject"] == "Исправлено"
    assert send["body"] == "Проверенный текст"
    assert send["is_html"] is False
    assert send["idempotency_key"] == f"ai-action:{action_id}"

    # After confirmation the replay path cannot mint another card.
    post = _mi_call(client, runtime, MI_ARGS, handle=handle, meta=_mi_meta())
    _mi_assert_denied(post)
    assert len(_mi_rows(runtime)) == 1
    assert len(runtime.saved.sends) == 1


def test_mail_intent_negative_matrix(mail_intent_runtime):
    runtime = mail_intent_runtime
    client = _mi_client()

    # Missing handle: since the structured-send migration the call no longer
    # hard-denies — it takes the act-draft path and creates an ordinary portal
    # confirmation card. That is the owner-approved end state: the card itself
    # is the authorization object (frozen payload, RBAC recheck, human click),
    # so a handleless attempt carries no authority, just like task/inventory
    # drafts. The capability channel below still governs every call that DOES
    # present a handle, until the legacy path is removed.
    rows_before = len(_mi_rows(runtime))
    response = _mi_call(client, runtime, MI_ARGS, meta=_mi_meta())
    assert response.json()["result"]["isError"] is not True, response.text
    assert len(_mi_rows(runtime)) == rows_before + 1
    rows_before = len(_mi_rows(runtime))

    # A LIVE correctly scoped handle for this exact input is the positive
    # control baseline: the denials below cannot be caused by missing
    # server-side state, because the same input succeeds at the end.
    handle = _mi_issue(runtime, input_id="msg_negmatrix1")
    meta = _mi_meta(input_id="msg_negmatrix1")

    # Forged and malformed handle strings against the live input scope. An empty
    # string is deliberately absent here: transport-wise it IS the missing handle,
    # so it takes the structured path like any other handleless call above.
    for bad in ("A" * 43 + "=", "not-a-handle", "A" * 44):
        _mi_assert_denied(_mi_call(client, runtime, MI_ARGS, handle=bad, meta=meta))
    assert len(_mi_rows(runtime)) == rows_before

    # The capability is only ever the header: smuggling it through tool
    # arguments fails strict validation (the extra key is not in the schema),
    # and smuggling through _meta without the header is just a handleless call —
    # it takes the structured path like any other, carrying no extra authority.
    smuggled_args = dict(MI_ARGS, **{"x-hub-mail-intent": handle})
    response = _mi_call(client, runtime, smuggled_args, meta=meta)
    assert response.status_code == 200, response.text
    assert len(_mi_rows(runtime)) == rows_before
    distinct_args = dict(MI_ARGS, body=MI_ARGS["body"] + " (meta-smuggle variant)")
    response = _mi_call(client, runtime, distinct_args, meta=dict(meta, **{"hub/mail-intent": handle}))
    assert response.json()["result"]["isError"] is not True, response.text
    assert len(_mi_rows(runtime)) == rows_before + 1
    rows_before = len(_mi_rows(runtime))

    # Missing/garbled correlation metadata on the live handle — including the
    # automation shape where no admitted input id exists at all.
    for bad_meta in (None, {}, {"ai.opencode/sessionID": MI_OC_SESSION}, {"hub/admittedInputID": "msg_negmatrix1"},
                     {"ai.opencode/sessionID": "not-a-session", "hub/admittedInputID": "msg_negmatrix1"},
                     {"ai.opencode/sessionID": MI_OC_SESSION, "hub/admittedInputID": "msg_bad shape!"},
                     {"ai.opencode/sessionID": "ses_" + "b2" * 13, "hub/admittedInputID": "msg_negmatrix1"}):
        _mi_assert_denied(_mi_call(client, runtime, MI_ARGS, handle=handle, meta=bad_meta))
    assert len(_mi_rows(runtime)) == rows_before

    # A grant for a DIFFERENT HUB session cannot claim the handle.
    from backend.assistant_gateway.grants import issue_assistant_grant

    other_token, _ = issue_assistant_grant(user_id=99, session_id="hub-session-other")
    _mi_assert_denied(_mi_call(client, SimpleNamespace(token=other_token), MI_ARGS, handle=handle, meta=meta))

    # A NEW grant for the SAME HUB session carries a fresh jti and therefore a
    # different scoped key: it cannot claim the original handle either.
    same_session_token, _ = issue_assistant_grant(user_id=99, session_id="hub-session-mi")
    assert same_session_token != runtime.token
    _mi_assert_denied(_mi_call(client, SimpleNamespace(token=same_session_token), MI_ARGS, handle=handle, meta=meta))

    # Argument-shape violations: strict private schema before any normalization.
    bad_args = (
        {"to": ["petrov@corp.local"], "subject": "s", "body": "b"},                      # wrong destination
        {"to": ["ivanov@corp.local", "petrov@corp.local"], "subject": "s", "body": "b"},  # extra to
        {"to": ["ivanov@corp.local"], "cc": ["cc@corp.local"], "subject": "s", "body": "b"},
        {"to": ["ivanov@corp.local"], "bcc": ["bcc@corp.local"], "subject": "s", "body": "b"},
        {"to": ["ivanov@corp.local"], "cc": ["ivanov@corp.local"], "subject": "s", "body": "b"},   # cc equal to to still forbidden
        {"to": ["ivanov@corp.local"], "bcc": ["ivanov@corp.local"], "subject": "s", "body": "b"},  # bcc equal to to still forbidden
        {"to": ["ivanov@corp.local"], "subject": "s", "body": "b", "attachment_refs": []},
        {"to": ["ivanov@corp.local,petrov@corp.local"], "subject": "s", "body": "b"},    # list-in-string
        {"to": ["ivanov@corp.local"], "subject": "s", "body": "b", "is_html": True},
        {"to": ["ivanov@corp.local"], "subject": "s"},                                   # missing body
    )
    for arguments in bad_args:
        _mi_assert_denied(_mi_call(client, runtime, arguments, handle=handle, meta=meta))
    assert len(_mi_rows(runtime)) == rows_before

    # Unicode lookalike must not satisfy the exact pin comparison.
    _mi_assert_denied(_mi_call(
        client, runtime,
        {"to": ["іvanov@corp.local"], "subject": "s", "body": "b"},  # cyrillic і
        handle=handle, meta=meta,
    ))

    # Reply/chat tools never become intent candidates even with a valid handle.
    for tool in ("hub_office_action_mail_reply_draft", "hub_chat_action_message_send_draft"):
        _mi_assert_denied(_mi_call(client, runtime, MI_ARGS, handle=handle, meta=meta, tool=tool))
    assert len(_mi_rows(runtime)) == rows_before
    assert runtime.saved.sends == []

    # Positive control: the same live handle and input DO succeed, proving the
    # denials above were decisions and not missing state or a dead harness.
    ok = _mi_call(client, runtime, MI_ARGS, handle=handle, meta=meta)
    _mi_assert_success(ok)
    rows = _mi_rows(runtime)
    assert len(rows) == rows_before + 1
    assert json.loads(rows[-1].payload_json)["to"] == ["ivanov@corp.local"]


def test_mail_intent_transport_boundaries(mail_intent_runtime, monkeypatch):
    runtime = mail_intent_runtime

    # JSON-RPC batch (even a single-element one) never receives the capability.
    client = _mi_client()
    handle = _mi_issue(runtime, input_id="msg_batch1")
    batch_response = client.post(
        MI_MCP_URL,
        json=[{"jsonrpc": "2.0", "id": uuid.uuid4().hex, "method": "tools/call",
               "params": {"name": MI_TOOL, "arguments": MI_ARGS, "_meta": _mi_meta(input_id="msg_batch1")}}],
        headers={"Authorization": f"Bearer {runtime.token}", "x-hub-mail-intent": handle},
    )
    assert batch_response.status_code == 200, batch_response.text
    batch_body = batch_response.json()
    assert isinstance(batch_body, list) and len(batch_body) == 1
    # Since the structured-send migration a capability-less call is not a denial:
    # it is an ordinary act-draft. The batch therefore creates a card like any
    # handleless call — authority still sits solely in the portal confirmation.
    assert batch_body[0]["result"]["isError"] is not True, batch_response.text
    assert len(_mi_rows(runtime)) == 1
    rows_before = len(_mi_rows(runtime))

    # Repeated header instances are not "exactly one": the capability is absent,
    # so this too is just a handleless structured call.
    repeated_args = dict(MI_ARGS, body=MI_ARGS["body"] + " (repeated-header variant)")
    repeated = _mi_call(
        client, runtime, repeated_args, meta=_mi_meta(input_id="msg_batch1"),
        extra_headers=(("x-hub-mail-intent", handle), ("x-hub-mail-intent", handle)),
    )
    assert repeated.json()["result"]["isError"] is not True, repeated.text
    assert len(_mi_rows(runtime)) == rows_before + 1
    rows_before = len(_mi_rows(runtime))

    # Positive control for the transport cases: exactly one header still claims
    # the capability and takes the legacy pinned path.
    ok = _mi_call(client, runtime, MI_ARGS, handle=handle, meta=_mi_meta(input_id="msg_batch1"))
    _mi_assert_success(ok)
    assert len(_mi_rows(runtime)) == rows_before + 1
    rows_before = len(_mi_rows(runtime))

    # Feature flag disabled: a perfectly valid handle changes nothing.
    monkeypatch.delenv("MCP_ACT_DRAFT_ENABLED", raising=False)
    handle2 = _mi_issue(runtime, input_id="msg_disabled1")
    _mi_assert_denied(_mi_call(client, runtime, MI_ARGS, handle=handle2, meta=_mi_meta(input_id="msg_disabled1")))
    assert len(_mi_rows(runtime)) == rows_before  # nothing new: flag-off denies even a valid handle
    assert runtime.saved.sends == []


def test_mail_intent_registration_rules(mail_intent_runtime):
    from backend.assistant_gateway.mail_intent import MailIntentDenied, issue_mail_intent
    from backend.assistant_gateway.grants import issue_assistant_grant, verify_assistant_grant

    runtime = mail_intent_runtime
    claims = _mi_claims(runtime)
    # No unambiguous addressed header -> no issuance at all.
    for bad_text in ("", "Просто заметка", "Напиши письмо на ivanov@corp.local, petrov@corp.local про отчёт",
                     "Напиши письмо на a..b@corp.local", None):
        with pytest.raises(MailIntentDenied):
            issue_mail_intent(claims=claims, session_id=MI_OC_SESSION, input_id="msg_reg" + str(len(str(bad_text))), trigger_text=bad_text)
    # One issuance per grant+input while the bounded issuance tombstone lives.
    issue_mail_intent(claims=claims, session_id=MI_OC_SESSION, input_id="msg_regdup", trigger_text=MI_TRIGGER)
    with pytest.raises(MailIntentDenied):
        issue_mail_intent(claims=claims, session_id=MI_OC_SESSION, input_id="msg_regdup", trigger_text=MI_TRIGGER)
    # The tombstone deliberately excludes the rotatable jti: a NEW grant for the
    # same user+HUB session cannot mint a second capability for the same input.
    token2, _ = issue_assistant_grant(user_id=99, session_id="hub-session-mi")
    claims2 = verify_assistant_grant(token2)
    assert claims2.jti != claims.jti
    with pytest.raises(MailIntentDenied):
        issue_mail_intent(claims=claims2, session_id=MI_OC_SESSION, input_id="msg_regdup", trigger_text=MI_TRIGGER)


def test_mail_intent_changed_body_after_success_denied(mail_intent_runtime):
    runtime = mail_intent_runtime
    client = _mi_client()
    handle = _mi_issue(runtime, input_id="msg_changed1")
    first = _mi_call(client, runtime, MI_ARGS, handle=handle, meta=_mi_meta(input_id="msg_changed1"))
    _mi_assert_success(first)
    assert len(_mi_rows(runtime)) == 1
    changed = dict(MI_ARGS, body="Подменённое тело письма")
    _mi_assert_denied(_mi_call(client, runtime, changed, handle=handle, meta=_mi_meta(input_id="msg_changed1")))
    assert len(_mi_rows(runtime)) == 1


def test_mail_intent_scopes_reversed_never_swapped(mail_intent_runtime, monkeypatch):
    """Two inputs of the same OC session, overlapped deterministically.

    The first caller blocks inside the real ACT surface preparation until the
    second caller has fully finished; both must still succeed and each card must
    carry exactly its own prompt's destination — any crosswire is visible in the
    id-to-recipient mapping, not just in a sorted destination list.
    """
    runtime = mail_intent_runtime
    input_a, input_b = "msg_crossa1", "msg_crossb1"
    args_a = {"to": ["ivanov@corp.local"], "subject": "Тема А", "body": "Тело письма А"}
    args_b = {"to": ["petrov@corp.local"], "subject": "Тема Б", "body": "Тело письма Б"}
    handle_a = _mi_issue(runtime, input_id=input_a, trigger="Подготовь письмо на ivanov@corp.local: тело а")
    handle_b = _mi_issue(runtime, input_id=input_b, trigger="Подготовь письмо на petrov@corp.local: тело б")

    client_a = _mi_client()
    # Crossed handles/metadata must deny, never cross-bind.
    for handle, meta, args in (
        (handle_a, _mi_meta(input_id=input_b), args_a),
        (handle_b, _mi_meta(input_id=input_a), args_b),
    ):
        _mi_assert_denied(_mi_call(client_a, runtime, args, handle=handle, meta=meta))
    assert _mi_rows(runtime) == []

    started = threading.Event()
    release = threading.Event()
    real_prepare = assistant_mcp._prepare_act_surface_or_error

    def blocking_prepare(*, user, tool_id):
        if not started.is_set():
            started.set()
            assert release.wait(10), "the overlapped caller was never released"
        return real_prepare(user=user, tool_id=tool_id)

    monkeypatch.setattr(assistant_mcp, "_prepare_act_surface_or_error", blocking_prepare)

    client_b = _mi_client()
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        future_a = pool.submit(
            lambda: _mi_call(client_a, runtime, args_a, handle=handle_a, meta=_mi_meta(input_id=input_a))
        )
        assert started.wait(10), "caller A never reached the surface preparation"
        future_b = pool.submit(
            lambda: _mi_call(client_b, runtime, args_b, handle=handle_b, meta=_mi_meta(input_id=input_b))
        )
        try:
            # B does not block in the hook and must complete while A is parked.
            response_b = future_b.result(timeout=15)
        finally:
            release.set()
        response_a = future_a.result(timeout=15)

    _mi_assert_success(response_a)
    _mi_assert_success(response_b)
    rows = _mi_rows(runtime)
    assert len(rows) == 2
    wire_a = _mi_wire_text(response_a)
    wire_b = _mi_wire_text(response_b)
    id_a = next(row.id for row in rows if row.id in wire_a)
    id_b = next(row.id for row in rows if row.id in wire_b)
    assert id_a != id_b
    payload_a = json.loads(next(row for row in rows if row.id == id_a).payload_json)
    payload_b = json.loads(next(row for row in rows if row.id == id_b).payload_json)
    # The card returned to each caller carries exactly its own prompt: recipient
    # AND body must match the input the handle was issued for.
    assert payload_a["to"] == ["ivanov@corp.local"]
    assert payload_a["body"] == args_a["body"]
    assert payload_a["subject"] == args_a["subject"]
    assert payload_b["to"] == ["petrov@corp.local"]
    assert payload_b["body"] == args_b["body"]
    assert payload_b["subject"] == args_b["subject"]
    # Two distinct surface messages, zero sends.
    message_ids = {row.message_id for row in rows}
    assert len(message_ids) == 2 and all(message_ids)
    conv_ids = {row.conversation_id for row in rows}
    with chat_session() as db:
        surface_messages = db.query(ChatMessage).filter(ChatMessage.conversation_id.in_(conv_ids)).count()
    assert surface_messages == 2
    assert runtime.saved.sends == []


def test_mail_intent_revoked_during_surface(mail_intent_runtime, monkeypatch):
    """Revocation observed after the claim but before materialization stops the card."""
    runtime = mail_intent_runtime
    client = _mi_client()
    handle = _mi_issue(runtime, input_id="msg_revsurf")
    claims = _mi_claims(runtime)
    real_prepare = assistant_mcp._prepare_act_surface_or_error

    def revoking_prepare(*, user, tool_id):
        surface = real_prepare(user=user, tool_id=tool_id)
        runtime.store.revoke_jti(claims.jti, ttl_seconds=3600)
        return surface

    monkeypatch.setattr(assistant_mcp, "_prepare_act_surface_or_error", revoking_prepare)
    response = _mi_call(client, runtime, MI_ARGS, handle=handle, meta=_mi_meta(input_id="msg_revsurf"))
    _mi_assert_denied(response)
    assert _mi_rows(runtime) == []
    assert runtime.saved.sends == []


def test_mail_intent_concurrent_same_handle_single_winner(mail_intent_runtime):
    runtime = mail_intent_runtime
    handle = _mi_issue(runtime, input_id="msg_conc1")

    def attempt(index):
        client = _mi_client()
        return _mi_call(client, runtime, MI_ARGS, handle=handle, meta=_mi_meta(input_id="msg_conc1"))

    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        responses = list(pool.map(attempt, range(4)))
    rows = _mi_rows(runtime)
    assert len(rows) == 1
    assert rows[0].message_id
    # At least one caller must actually win; every caller either sees the one
    # winning card or a safe denial — never a second card.
    successes = [response for response in responses if not _mi_is_error(response)]
    assert successes, "no caller succeeded at all"
    for response in successes:
        assert rows[0].id in _mi_wire_text(response)
    assert len(runtime.saved.sends) == 0


def test_mail_intent_expired_and_revoked_denied(mail_intent_runtime, monkeypatch):
    runtime = mail_intent_runtime
    client = _mi_client()
    handle = _mi_issue(runtime, input_id="msg_expired1")
    from backend.assistant_gateway import mail_intent as mi_module

    claims = _mi_claims(runtime)
    now = int(time.time())
    # The +181s stub must be attributable to the intent TTL (<=180s), never to
    # grant expiry: the grant itself stays live far beyond the stubbed window.
    assert int(claims.expires_at) > now + 181
    with monkeypatch.context() as ctx:
        ctx.setattr(mi_module, "time", SimpleNamespace(time=lambda: now + 181))
        expired = _mi_call(client, runtime, MI_ARGS, handle=handle, meta=_mi_meta(input_id="msg_expired1"))
    _mi_assert_denied(expired)
    assert _mi_rows(runtime) == []
    # The clock stub is gone and the grant genuinely still works: a fresh intent
    # on a new input succeeds end to end as the positive control.
    control_handle = _mi_issue(runtime, input_id="msg_expiredctl")
    _mi_assert_success(_mi_call(client, runtime, MI_ARGS, handle=control_handle, meta=_mi_meta(input_id="msg_expiredctl")))
    assert len(_mi_rows(runtime)) == 1

    # Revocation of the grant kills even the HTTP authentication itself — with a
    # separate fresh, never-claimed live intent.
    live_handle = _mi_issue(runtime, input_id="msg_revoked1")
    runtime.store.revoke_jti(claims.jti, ttl_seconds=3600)
    revoked = _mi_call(client, runtime, MI_ARGS, handle=live_handle, meta=_mi_meta(input_id="msg_revoked1"))
    assert revoked.status_code in {401, 403}


def _mi_issue_route_call(client, payload, *, token=None):
    headers = {}
    if token is not None:
        headers["Authorization"] = f"Bearer {token}"
    return client.post("/api/v1/assistant/mail-intents", json=payload, headers=headers)


def _mi_tools_list(client, runtime, *, mail_client=None):
    headers = {"Authorization": f"Bearer {runtime.token}"}
    if mail_client is not None:
        headers["x-hub-mail-client"] = mail_client
    return client.post(
        MI_MCP_URL,
        json={"jsonrpc": "2.0", "id": uuid.uuid4().hex, "method": "tools/list"},
        headers=headers,
    )



def test_structured_send_async_http_path_carries_anchor_annotation(mail_intent_runtime, monkeypatch):
    """The production async MCP pipeline: observed input -> anchored recipient in
    the stored card preview. Sync-path coverage alone would miss this wiring."""
    from backend.assistant_gateway.input_observations import record_input_observation, reset_input_observations
    reset_input_observations()
    monkeypatch.setattr(
        "backend.services.mail_service.mail_service.search_contacts",
        lambda *a, **kw: [{"name": "Иванов Иван Иванович", "email": "ivanov@corp.local"}],
    )
    record_input_observation(user_id=99, session_id=MI_OC_SESSION, input_id=MI_INPUT, text="отправь письмо иванову что он молодец")
    client = _mi_client()
    response = _mi_call(client, mail_intent_runtime, MI_ARGS, meta=_mi_meta())
    assert response.status_code == 200, response.text
    assert response.json()["result"]["isError"] is not True, response.text
    rows = _mi_rows(mail_intent_runtime)
    assert len(rows) == 1
    preview = json.loads(rows[0].preview_json)
    assert preview["review"]["recipient_anchor"] == "anchored"
    reset_input_observations()


def test_structured_send_async_http_refuses_send_instruction_body(mail_intent_runtime):
    from backend.assistant_gateway.input_observations import reset_input_observations
    reset_input_observations()
    client = _mi_client()
    args = dict(MI_ARGS, body="Нажмите «отправить» в карточке подтверждения.")
    response = _mi_call(client, mail_intent_runtime, args, meta=_mi_meta())
    assert response.status_code == 200, response.text
    result = response.json()["result"]
    assert result["isError"] is True
    assert _mi_rows(mail_intent_runtime) == []



def _obs_client(user):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from backend.api.deps import get_current_active_user, get_current_session_id
    from backend.assistant_gateway import router as gateway_router
    from backend.api.v1.chat.ai import router as ai_router

    app = FastAPI()
    app.include_router(gateway_router.router, prefix="/api/v1/assistant")
    app.include_router(ai_router, prefix="/api/v1/chat")
    app.dependency_overrides[get_current_active_user] = lambda: user
    app.dependency_overrides[get_current_session_id] = lambda: "hub-session-mi"
    return TestClient(app)


def test_input_observations_route_end_to_end(mail_intent_runtime):
    """Portal-authenticated POST -> in-memory store -> exact input-id lookup used by the review layer."""
    from backend.assistant_gateway.input_observations import latest_input_observation, reset_input_observations
    reset_input_observations()
    user = _portal_user(perms=["chat.ai.use", "chat.ai.sandbox"])
    client = _obs_client(user)
    response = client.post(
        "/api/v1/assistant/input-observations",
        json={"session_id": "ses_test00000000000000000000ab", "input_id": "msg_route001", "text": "\u043e\u0442\u043f\u0440\u0430\u0432\u044c \u043f\u0438\u0441\u044c\u043c\u043e \u043f\u0430\u0445\u043e\u0442\u0438\u043d\u0443"},
    )
    assert response.status_code == 200, response.text
    stored = latest_input_observation(user_id=int(user.id), session_id="ses_test00000000000000000000ab", input_id="msg_route001")
    assert stored and "\u043f\u0430\u0445\u043e\u0442\u0438\u043d\u0443" in stored
    reset_input_observations()


def test_input_observations_route_rejects_malformed_input_id_and_oversize_text(mail_intent_runtime):
    user = _portal_user(perms=["chat.ai.use", "chat.ai.sandbox"])
    client = _obs_client(user)
    base = {"session_id": "ses_test00000000000000000000ab", "text": "hi"}
    for bad in (
        {**base, "input_id": "msg_bad shape!"},
        {**base, "input_id": "notmsg_abc"},
        {**base, "input_id": "msg_" + "a" * 61},
        {**base, "input_id": "msg_ok1", "text": "x" * 16_001},
    ):
        response = client.post("/api/v1/assistant/input-observations", json=bad)
        assert response.status_code == 422, (bad.get("input_id"), response.status_code)


def test_input_observations_route_legacy_missing_input_id_is_noop(mail_intent_runtime):
    """Legacy pre-correlation posts are accepted but never stored: uncorrelated
    text must not anchor any review."""
    from backend.assistant_gateway.input_observations import latest_input_observation, reset_input_observations
    reset_input_observations()
    user = _portal_user(perms=["chat.ai.use", "chat.ai.sandbox"])
    client = _obs_client(user)
    response = client.post(
        "/api/v1/assistant/input-observations",
        json={"session_id": "ses_test00000000000000000000ab", "text": "legacy uncorrelated text"},
    )
    assert response.status_code == 200, response.text
    assert latest_input_observation(user_id=int(user.id), session_id="ses_test00000000000000000000ab", input_id="msg_any0001") is None
    reset_input_observations()


def test_input_observations_conflict_and_foreign_isolation(mail_intent_runtime):
    from backend.assistant_gateway.input_observations import (
        latest_input_observation,
        record_input_observation,
        reset_input_observations,
    )
    reset_input_observations()
    session = "ses_test00000000000000000000ab"
    # conflicting duplicate id with different text invalidates the key for the TTL.
    record_input_observation(user_id=99, session_id=session, input_id="msg_dup001", text="first text")
    record_input_observation(user_id=99, session_id=session, input_id="msg_dup001", text="different text")
    assert latest_input_observation(user_id=99, session_id=session, input_id="msg_dup001") is None
    # identical replay is a no-op that does not invalidate.
    record_input_observation(user_id=99, session_id=session, input_id="msg_dup002", text="same text")
    record_input_observation(user_id=99, session_id=session, input_id="msg_dup002", text="same text")
    assert latest_input_observation(user_id=99, session_id=session, input_id="msg_dup002") == "same text"
    # foreign user and foreign session never see the observation.
    assert latest_input_observation(user_id=100, session_id=session, input_id="msg_dup002") is None
    assert latest_input_observation(user_id=99, session_id="ses_test00000000000000000000cd", input_id="msg_dup002") is None
    # invalid or missing ids are rejected, never a fallback.
    assert latest_input_observation(user_id=99, session_id=session, input_id=None) is None
    assert latest_input_observation(user_id=99, session_id="not-a-session", input_id="msg_dup002") is None
    record_input_observation(user_id=99, session_id=session, input_id=None, text="uncorrelated")
    record_input_observation(user_id=99, session_id=session, input_id="msg_oversize1", text="y" * 16_001)
    assert latest_input_observation(user_id=99, session_id=session, input_id="msg_oversize1") is None
    reset_input_observations()


def test_input_observations_route_rejects_invalid_and_permissionless(mail_intent_runtime):
    user = _portal_user(perms=["chat.ai.use", "chat.ai.sandbox"])
    client = _obs_client(user)
    response = client.post("/api/v1/assistant/input-observations", json={"session_id": "x"})
    assert response.status_code == 422
    outsider = _obs_client(_portal_user(perms=["chat.ai.use"]))
    response = outsider.post(
        "/api/v1/assistant/input-observations",
        json={"session_id": "ses_test00000000000000000000ab", "text": "hi"},
    )
    assert response.status_code in {401, 403}


def test_mail_intent_issuer_route_end_to_end(mail_intent_runtime):
    """Real issuer POST -> handle -> matching MCP call -> exactly one row, no sends."""
    runtime = mail_intent_runtime
    client = _mi_client()
    issued = _mi_issue_route_call(
        client,
        {"session_id": MI_OC_SESSION, "input_id": "msg_route1", "trigger_text": MI_TRIGGER},
        token=runtime.token,
    )
    assert issued.status_code == 200, issued.text
    assert issued.headers.get("cache-control") == "no-store"
    handle = issued.json()["handle"]
    assert isinstance(handle, str) and len(handle) == 44 and handle.endswith("=")
    assert MI_TRIGGER not in issued.text

    response = _mi_call(client, runtime, MI_ARGS, handle=handle, meta=_mi_meta(input_id="msg_route1"))
    _mi_assert_success(response)
    rows = _mi_rows(runtime)
    assert len(rows) == 1
    assert json.loads(rows[0].payload_json)["to"] == ["ivanov@corp.local"]
    assert runtime.saved.sends == []

    # The route is single-shot per input: the same exact registration is a
    # generic conflict without echoing input or any handle material.
    duplicate = _mi_issue_route_call(
        client,
        {"session_id": MI_OC_SESSION, "input_id": "msg_route1", "trigger_text": MI_TRIGGER},
        token=runtime.token,
    )
    assert duplicate.status_code == 409, duplicate.text
    assert MI_TRIGGER not in duplicate.text
    assert handle not in duplicate.text


def test_mail_intent_issuer_route_rejects_bad_requests(mail_intent_runtime):
    runtime = mail_intent_runtime
    client = _mi_client()

    # Missing auth -> 401; nothing is issued.
    missing = _mi_issue_route_call(
        client,
        {"session_id": MI_OC_SESSION, "input_id": "msg_noauth1", "trigger_text": MI_TRIGGER},
    )
    assert missing.status_code in {401, 403}, missing.text

    # Malformed bodies: generic 422 without echoing the submitted text.
    for bad in (
        {"session_id": MI_OC_SESSION, "input_id": "msg_bad1"},                                  # missing trigger
        {"session_id": MI_OC_SESSION, "input_id": "msg_bad1", "trigger_text": ""},              # empty trigger
        {"session_id": "x" * 31, "input_id": "msg_bad1", "trigger_text": MI_TRIGGER},           # overlong session
        {"session_id": MI_OC_SESSION, "input_id": "msg_bad1", "trigger_text": MI_TRIGGER, "x": 1},  # extra key
        {"session_id": MI_OC_SESSION, "input_id": 5, "trigger_text": MI_TRIGGER},               # wrong type
    ):
        response = _mi_issue_route_call(client, bad, token=runtime.token)
        assert response.status_code == 422, (bad, response.status_code, response.text)
        assert MI_TRIGGER not in response.text

    # Noncanonical/unaddressed content passes validation but fails issuance with
    # the same generic 409 and no echo.
    denied = _mi_issue_route_call(
        client,
        {"session_id": MI_OC_SESSION, "input_id": "msg_noaddr1", "trigger_text": "Просто текст без поручения"},
        token=runtime.token,
    )
    assert denied.status_code == 409, denied.text
    assert "Просто текст" not in denied.text
    assert _mi_rows(runtime) == []


def test_mail_intent_issuer_route_permission_denied(mail_intent_runtime, monkeypatch):
    runtime = mail_intent_runtime
    client = _mi_client()
    # Strip the mail permission from the live user AND the viewer baseline it is
    # additive over: RBAC is re-evaluated per request, so the grant dies at once.
    with app_session(runtime.saved.act.url) as db:
        row = db.get(AppUser, 99)
        row.custom_permissions_json = json.dumps(["chat.ai.use", "chat.ai.sandbox"])
    _strip_viewer_baseline(monkeypatch, "mail.access")
    response = _mi_issue_route_call(
        client,
        {"session_id": MI_OC_SESSION, "input_id": "msg_noperm1", "trigger_text": MI_TRIGGER},
        token=runtime.token,
    )
    assert response.status_code == 403, response.text
    assert MI_TRIGGER not in response.text


def test_mail_intent_tools_list_uniform_structured_exposure(mail_intent_runtime):
    """Post-migration shape: the structured send tool is exposed uniformly to
    every client of a mail-capable user — visibility is not authority, because
    the portal card is the authorization object. The legacy trusted-desktop
    narrowing must never produce a duplicate entry on top of it."""
    runtime = mail_intent_runtime
    client = _mi_client()

    ordinary = _mi_tools_list(client, runtime)
    assert ordinary.status_code == 200, ordinary.text
    stock_names = [tool["name"] for tool in ordinary.json()["result"]["tools"]]
    assert stock_names.count("hub_office_action_mail_send_draft") == 1
    # Reply/forward/chat drafts stay hard-excluded even in the migrated world.
    for forbidden in ("hub_office_action_mail_reply_draft", "hub_office_action_mail_forward_draft", "hub_chat_action_message_send_draft"):
        assert forbidden not in stock_names

    wrong = _mi_tools_list(client, runtime, mail_client="desktop-v2")
    assert [tool["name"] for tool in wrong.json()["result"]["tools"]] == stock_names

    trusted = _mi_tools_list(client, runtime, mail_client="desktop-v1")
    assert trusted.status_code == 200, trusted.text
    names = [tool["name"] for tool in trusted.json()["result"]["tools"]]
    assert names.count("hub_office_action_mail_send_draft") == 1
    assert len(names) == len(stock_names)

def test_mail_intent_disabled_either_flag_blocks_issue_list_call(mail_intent_runtime, monkeypatch):
    runtime = mail_intent_runtime
    payload = {"session_id": MI_OC_SESSION, "input_id": "msg_flag1", "trigger_text": MI_TRIGGER}
    for flag in ("MCP_ACT_DRAFT_ENABLED", "MCP_ACT_MAIL_INTENT_ENABLED"):
        client = _mi_client()
        with monkeypatch.context() as ctx:
            ctx.delenv(flag, raising=False)
            # issuer route: 404 before any processing
            issued = _mi_issue_route_call(client, payload, token=runtime.token)
            assert issued.status_code == 404, (flag, issued.status_code, issued.text)
        assert _mi_rows(runtime) == [], flag

    # Exposure semantics in the three-flag transition world:
    # - the act master kills every draft surface, mail included;
    # - the mail-intent pair is the single kill-switch for the whole AI mail
    #   surface: both the legacy and the structured path go dark with it;
    # - the dedicated structured flag alone removes the uniform entry while the
    #   legacy narrowed entry for the trusted desktop stays governed by the
    #   legacy flags (the desktop preview flow must not flicker mid-transition).
    client = _mi_client()
    with monkeypatch.context() as ctx:
        ctx.delenv("MCP_ACT_DRAFT_ENABLED", raising=False)
        names = [tool["name"] for tool in _mi_tools_list(client, runtime, mail_client="desktop-v1").json()["result"]["tools"]]
        assert "hub_office_action_mail_send_draft" not in names
    with monkeypatch.context() as ctx:
        ctx.delenv("MCP_ACT_MAIL_INTENT_ENABLED", raising=False)
        names = [tool["name"] for tool in _mi_tools_list(client, runtime, mail_client="desktop-v1").json()["result"]["tools"]]
        assert "hub_office_action_mail_send_draft" not in names  # the mail master darkens both paths
    with monkeypatch.context() as ctx:
        ctx.delenv("MCP_ACT_MAIL_SEND_DRAFT_ENABLED", raising=False)
        names = [tool["name"] for tool in _mi_tools_list(client, runtime).json()["result"]["tools"]]
        assert "hub_office_action_mail_send_draft" not in names  # ordinary clients lose it
        trusted = [tool["name"] for tool in _mi_tools_list(client, runtime, mail_client="desktop-v1").json()["result"]["tools"]]
        assert trusted.count("hub_office_action_mail_send_draft") == 1  # legacy narrowed entry remains

    # A handle issued while enabled becomes useless the moment either legacy switch is off.
    client = _mi_client()
    handle = _mi_issue(runtime, input_id="msg_flag2")
    with monkeypatch.context() as ctx:
        ctx.delenv("MCP_ACT_MAIL_INTENT_ENABLED", raising=False)
        _mi_assert_denied(_mi_call(client, runtime, MI_ARGS, handle=handle, meta=_mi_meta(input_id="msg_flag2")))
    assert _mi_rows(runtime) == []

def test_mcp_task_discussion_and_long_chat_reads(saved_chat_runtime, mail_intent_runtime, monkeypatch):
    from backend.chat import task_discussion

    rt = saved_chat_runtime
    monkeypatch.setattr("backend.ai_chat.tools.chat.chat_service", rt.chat)
    monkeypatch.setattr(task_discussion, "is_task_discussion_chat_enabled", lambda: True)
    monkeypatch.setattr(task_discussion, "user_service", rt.act.users)
    monkeypatch.setattr(
        task_discussion.hub_service, "get_task",
        lambda task_id, user_id, is_admin: {"id": task_id} if user_id == 99 and task_id != "hidden" else None,
    )

    def permissions(*extra):
        with app_session(rt.act.url) as db:
            db.get(AppUser, 99).custom_permissions_json = json.dumps(MI_PERMS + ["permissions.exact", *extra])
        # Direct fixture writes bypass the normal UserService cache invalidation.
        rt.act.users._invalidate_users_cache()

    permissions("chat.read", "tasks.read")
    text = "proposal " + ("x" * 1150) + " agreed Friday"
    first = rt.chat.send_message(current_user_id=5, conversation_id=rt.group_a_id, body=text)
    last = rt.chat.send_message(current_user_id=5, conversation_id=rt.group_a_id, body="confirmed")
    other = rt.chat.send_message(current_user_id=5, conversation_id=rt.group_b_id, body="unrelated")
    rt.chat.send_message(current_user_id=5, conversation_id=rt.outsider_id, body="private detail")
    with chat_session() as db:
        db.get(ChatConversation, rt.group_a_id).task_id = "ticket-a"
        db.get(ChatConversation, rt.group_b_id).task_id = "hidden"
        db.get(ChatConversation, rt.outsider_id).task_id = "ticket-private"
    rt.chat.apply_delivery_state_for_message(message_id=str(last["id"]))

    with _mi_client() as client:
        def call(**args):
            return _mi_call(client, mail_intent_runtime, args, tool="hub_chat_messages_list").json()

        def read(**args):
            result = call(**args)["result"]
            assert not result.get("isError")
            assert result["content"][0]["text"].startswith("<<UNTRUSTED_tool_result")
            return _payload(result)["data"]

        def unread():
            return _payload(_mi_call(client, mail_intent_runtime, {}, tool="hub_chat_unread_summary").json()["result"])["data"]

        before = unread()
        latest = read(task_id="ticket-a", limit=1)
        assert [row["body"] for row in latest["items"]] == ["confirmed"]
        previous = read(task_id="ticket-a", before_message_id=latest["older_cursor_message_id"], limit=1)
        item = previous["items"][0]
        assert item["id"] == first["id"] and item["body_truncated"] and item["sender_name"]
        continuation = {
            "chat_message_id": item["id"], "text_offset": item["next_text_offset"],
            "text_revision": item["text_revision"],
        }
        rest = read(task_id="ticket-a", **continuation)
        assert item["body"] + rest["items"][0]["body"] == text
        assert not rest["items"][0]["body_truncated"]
        assert unread() == before
        assert read(task_id="no-chat")["discussion_state"] == "not_created"
        assert call(task_id="ticket-a", conversation_id=rt.group_b_id)["error"]["code"] == -32602
        assert call(conversation_id=rt.group_a_id, text_offset=1)["error"]["code"] == -32602
        for args in (
            {"task_id": "ticket-private"}, {"task_id": "hidden"},
            {"task_id": "ticket-a", "chat_message_id": other["id"]},
        ):
            denied = call(**args)["result"]
            assert denied["isError"] and "private detail" not in str(denied) and "unrelated" not in str(denied)
        permissions("chat.read")
        assert call(task_id="ticket-a")["result"]["isError"]
        assert read(conversation_id=rt.group_a_id, **continuation)["items"][0]["body"] == text[1000:]
        with chat_session() as db:
            db.get(ChatMessage, first["id"]).body = "new" + text
        assert call(conversation_id=rt.group_a_id, **continuation)["result"]["isError"]
        permissions("tasks.read")
        denied = call(task_id="ticket-a")
        assert "error" in denied or denied["result"].get("isError")
        assert "confirmed" not in str(denied)


def test_mcp_chat_reads_respect_membership_and_do_not_ack(saved_chat_runtime, mail_intent_runtime, monkeypatch):
    rt = saved_chat_runtime
    monkeypatch.setattr("backend.ai_chat.tools.chat.chat_service", rt.chat)
    # The chat history tools recheck the portal chat.read permission live.
    with app_session(rt.act.url) as db:
        row = db.get(AppUser, 99)
        row.custom_permissions_json = json.dumps(MI_PERMS + ["chat.read"])

    # Peer 5 posts two real direct messages; a third lands in the outsider
    # group the actor is not a member of.
    first = rt.chat.send_message(current_user_id=5, conversation_id=rt.direct_id, body="topic first")
    second = rt.chat.send_message(current_user_id=5, conversation_id=rt.direct_id, body="topic second")
    rt.chat.send_message(current_user_id=5, conversation_id=rt.outsider_id, body="topic private")
    rt.chat.send_message(current_user_id=5, conversation_id=rt.group_a_id, body="topic archived")
    with chat_session() as db:
        db.get(ChatConversation, rt.group_a_id).is_archived = True
    first_id, second_id = str(first["id"]), str(second["id"])
    # Unread counters materialize through the delivery-state apply step, exactly
    # like the outbox worker performs it after commit.
    for created in (first, second):
        assert rt.chat.apply_delivery_state_for_message(message_id=str(created["id"])) is True

    with _mi_client() as client:
        def read(tool, **args):
            result = _mi_call(client, mail_intent_runtime, args, tool="hub_chat_" + tool).json()["result"]
            assert not result.get("isError")
            assert result["content"][0]["text"].startswith("<<UNTRUSTED_tool_result")
            return _payload(result)["data"]

        before = read("unread_summary")
        hits = read("messages_search", q="topic")["items"]
        assert {h["preview"] for h in hits} == {"topic first", "topic second"}
        assert {h["id"] for h in hits} == {first_id, second_id}

        page = read("messages_list", conversation_id=rt.direct_id, limit=1)
        assert page["items"][0]["body"] == "topic second" and page["has_older"]
        older = read("messages_list", conversation_id=rt.direct_id, before_message_id=page["older_cursor_message_id"])
        assert [m["id"] for m in older["items"]] == [first_id]

        scoped = read("messages_search", q="first", conversation_id=rt.direct_id)["items"]
        assert scoped[0]["body"] == "topic first" and scoped[0]["sender_name"]
        assert not {"sender", "action_card", "attachments", "reply_preview"} & scoped[0].keys()

        # Reads never acknowledge anything: unread counts are byte-identical.
        assert read("unread_summary") == before and before["messages_unread_total"] >= 2

        # Membership is enforced for both tools without leaking private text.
        for tool, args in (
            ("messages_list", {"conversation_id": rt.outsider_id}),
            ("messages_search", {"q": "topic", "conversation_id": rt.outsider_id}),
        ):
            denied = _mi_call(client, mail_intent_runtime, args, tool="hub_chat_" + tool).json()["result"]
            assert denied.get("isError") is True
            assert "topic private" not in str(denied)

        # A whitespace-only scope is rejected by validation, never broadened to global.
        whitespace = _mi_call(
            client, mail_intent_runtime, {"q": "topic", "conversation_id": "   "}, tool="hub_chat_messages_search"
        ).json()
        assert whitespace["error"]["code"] == -32602
        assert "topic first" not in str(whitespace)

        # An unknown cursor is an explicit empty page, never an error or a leak.
        bad = read("messages_list", conversation_id=rt.direct_id, before_message_id="no-such-message")
        assert bad["cursor_invalid"] is True and bad["items"] == []

        # Membership revoked after the latest page was cached: the facade check
        # still denies the read instead of serving cached content.
        with chat_session() as db:
            member = db.execute(
                select(ChatMember).where(
                    ChatMember.conversation_id == rt.direct_id,
                    ChatMember.user_id == 99,
                )
            ).scalar_one()
            member.left_at = datetime.now(timezone.utc)
        denied = _mi_call(
            client, mail_intent_runtime, {"conversation_id": rt.direct_id, "limit": 1}, tool="hub_chat_messages_list"
        ).json()["result"]
        assert denied["isError"] and "topic second" not in str(denied)


# --- Structured send with a required employee-attached document ---------------

ATTACH_PORTAL_SESSION = "hub-session-mi"


def _attach_client(user, session_id=ATTACH_PORTAL_SESSION):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from backend.api.deps import get_current_active_user, get_current_session_id
    from backend.api.v1.chat.ai import router as ai_router

    app = FastAPI()
    app.include_router(ai_router, prefix="/api/v1/chat")
    if user is not None:
        app.dependency_overrides[get_current_active_user] = lambda: user
    app.dependency_overrides[get_current_session_id] = lambda: session_id
    return TestClient(app)


def _attach_body(file_id, sha, *, action_session=MI_OC_SESSION, session_id=ATTACH_PORTAL_SESSION):
    return {
        "file_id": file_id,
        "sha256": sha,
        "binding_id": assistant_binding_id(99, assistant_session_generation(session_id)),
        "opencode_session_id": action_session,
    }


def _send_with_attachment(runtime, meta):
    client = _mi_client()
    return _mi_call(client, runtime, {**MI_ARGS, "requires_attachment": True}, meta=meta)


def test_structured_send_requires_attachment_schema_and_refusals(mail_intent_runtime):
    """The structured schema cannot carry files; unscoped or mixed calls are refused."""
    import re as _re

    runtime = mail_intent_runtime
    client = _mi_client()
    listing = _mi_tools_list(client, runtime)
    entry = [tool for tool in listing.json()["result"]["tools"] if tool["name"] == MI_TOOL][0]
    properties = entry["inputSchema"]["properties"]
    assert "requires_attachment" in properties
    assert "attachment_refs" not in properties
    assert "generated_file_specs" not in properties

    # No tab scope: the unscoped run can never carry a required attachment — refusal, no downgrade.
    unscoped = _send_with_attachment(runtime, meta=None)
    body = unscoped.json()
    assert "error" in body or body["result"].get("isError") is True, unscoped.text
    assert _mi_rows(runtime) == []

    # Mixed sources: hostile attachment arguments are rejected before any execution.
    hostile = _mi_call(
        client, runtime,
        {**MI_ARGS, "requires_attachment": True, "attachment_refs": [{"message_id": "m", "attachment_id": "a"}]},
        meta=_mi_meta(input_id="msg_hostile1"),
    )
    body = hostile.json()
    assert "error" in body or body["result"].get("isError") is True, hostile.text
    assert _mi_rows(runtime) == []

    # A scoped well-formed call succeeds and is pinned to the tab scope.
    created = _send_with_attachment(runtime, meta=_mi_meta(input_id="msg_scoped1"))
    _mi_assert_success(created)
    [row] = _mi_rows(runtime)
    payload = json.loads(row.payload_json)
    assert payload["requires_attachment"] is True
    assert _re.fullmatch(r"mcpact-\d+-t[0-9a-f]{16}-", payload["attachment_scope"])
    assert row.run_id.startswith(payload["attachment_scope"])
    assert len(row.run_id) == len(payload["attachment_scope"]) + 16


def test_structured_send_requires_attachment_lifecycle(mail_intent_runtime, monkeypatch):
    runtime = mail_intent_runtime
    created = _send_with_attachment(runtime, meta=_mi_meta())
    _mi_assert_success(created)
    [waiting] = _mi_rows(runtime)
    payload = json.loads(waiting.payload_json)
    preview = json.loads(waiting.preview_json)
    assert payload["requires_attachment"] is True
    assert payload["pin_delivery"] is True
    assert preview["mail"]["requires_attachment"] is True
    assert preview["mail"]["saved_document"] is None
    # No input observation in this test: the review degrades to the no_input anchor.
    assert preview["review"]["recipient_anchor"] == "no_input"
    assert runtime.saved.sends == []

    portal = _attach_client(_portal_user(perms=MI_PERMS))
    # The waiting card can never be confirmed — empty, ordinary and forged-pin
    # overrides alike; it stays pending and nothing is sent.
    for attempt in ({}, {"subject": "Исправлено"}, {"saved_document": {"file_id": "x", "sha256": "0" * 64}}):
        refused = portal.post(f"/api/v1/chat/ai/actions/{waiting.id}/confirm", json=attempt)
        assert 400 <= refused.status_code < 500, (attempt, refused.status_code, refused.text)
        with app_session(runtime.saved.act.url) as db:
            assert db.get(AppAiPendingAction, waiting.id).status == "pending"
    assert runtime.saved.sends == []

    content = b"attach-exact-bytes-" + bytes(range(32))
    sha = hashlib.sha256(content).hexdigest()
    file_id = _stage_saved_file(runtime.saved.files, "отчёт.docx", content)
    url = f"/api/v1/chat/ai/actions/desktop/{waiting.id}/attach-document"

    # A still-queued upload is the server's explicit processing verdict, distinct
    # from every generic conflict: only it carries the machine-readable status.
    queued_id = _stage_saved_file(runtime.saved.files, "pending.txt", content, process=False)
    queued = portal.post(url, json=_attach_body(queued_id, sha))
    assert queued.status_code == 409
    assert queued.json()["status"] == "queued"

    # Missing, forged or changed file: conflict, no state change, no send.
    missing = portal.post(url, json=_attach_body("no-such-file", sha))
    assert missing.status_code == 409
    assert "status" not in missing.json()
    forged = portal.post(url, json=_attach_body(file_id, hashlib.sha256(b"other").hexdigest()))
    assert forged.status_code == 409
    assert "status" not in forged.json()
    # Wrong binding and wrong OpenCode tab are conflicts before any file IO.
    assert portal.post(url, json={**_attach_body(file_id, sha), "binding_id": "wrong"}).status_code == 409
    assert portal.post(url, json=_attach_body(file_id, sha, action_session="ses_" + "b2" * 13)).status_code == 409
    # Insufficient rights are a generic denial. Custom grants are additive over the
    # viewer baseline, so the strip below removes only the fallback: the full-permission
    # portal user keeps working through explicit grants.
    _strip_viewer_baseline(monkeypatch, "my_files.read")
    _strip_viewer_baseline(monkeypatch, "mail.access")
    without_files = _attach_client(_portal_user(perms=[perm for perm in MI_PERMS if perm != "my_files.read"]))
    assert without_files.post(url, json=_attach_body(file_id, sha)).status_code == 403
    without_mail = _attach_client(_attach_user_without_mail())
    assert without_mail.post(url, json=_attach_body(file_id, sha)).status_code == 403
    assert runtime.saved.sends == []
    with app_session(runtime.saved.act.url) as db:
        assert db.get(AppAiPendingAction, waiting.id).status == "pending"

    # The real attach supersedes the waiting card with a NEW immutable pinned card.
    attached = portal.post(url, json=_attach_body(file_id, sha))
    assert attached.status_code == 200, attached.text
    new_card = attached.json()
    assert new_card["id"] != waiting.id
    assert new_card["action_type"] == "office.mail.send"
    assert new_card["message_id"]
    with app_session(runtime.saved.act.url) as db:
        old_row = db.get(AppAiPendingAction, waiting.id)
        assert old_row.status == "cancelled"
        assert json.loads(old_row.result_json)["superseded_by"] == new_card["id"]
        new_row = db.get(AppAiPendingAction, new_card["id"])
        new_payload = json.loads(new_row.payload_json)
        new_preview = json.loads(new_row.preview_json)
    pin = new_payload["saved_document"]
    assert pin["file_id"] == file_id and pin["sha256"] == sha and pin["blob_id"]
    assert pin["file_name"] == "отчёт.docx" and pin["size"] == len(content)
    assert new_payload["attachment_parent_id"] == waiting.id
    for key in ("to", "cc", "bcc", "subject", "body", "mailbox_id", "is_html"):
        assert new_payload[key] == payload[key], key
    assert new_payload["pin_delivery"] is True
    assert "requires_attachment" not in new_payload
    assert "attachment_scope" not in new_payload
    assert new_preview["mail"].get("requires_attachment") is None
    assert new_preview["mail"]["saved_document"]["sha256"] == sha
    assert new_preview["mail"]["saved_document"]["file_name"] == "отчёт.docx"
    # The review annotations of the original ride the new card exactly once.
    assert new_preview["review"]["recipient_anchor"] == "no_input"
    assert len(new_preview["warnings"]) == len(set(new_preview["warnings"]))
    assert new_row.run_id.startswith("desktopmail-")
    assert runtime.saved.sends == []

    # Duplicate attach attempts — same file or another — are conflicts, never a second card.
    other = b"other-bytes"
    other_id = _stage_saved_file(runtime.saved.files, "other.docx", other)
    assert portal.post(url, json=_attach_body(other_id, hashlib.sha256(other).hexdigest())).status_code == 409
    assert portal.post(url, json=_attach_body(file_id, sha)).status_code == 409
    rows = _mi_rows(runtime)
    assert len(rows) == 2

    # Exactly one exact-byte send on the explicit confirmation of the new card;
    # a replayed confirmation is never a second send.
    confirm = portal.post(f"/api/v1/chat/ai/actions/{new_card['id']}/confirm")
    assert confirm.status_code == 200, confirm.text
    assert len(runtime.saved.sends) == 1
    send = runtime.saved.sends[0]
    assert send["attachments"] == [("отчёт.docx", content)]
    assert send["to"] == payload["to"] and send["subject"] == payload["subject"]
    assert send["body"] == payload["body"]
    assert send["idempotency_key"] == f"ai-action:{new_card['id']}"
    assert send["require_idempotency"] is True
    replay = portal.post(f"/api/v1/chat/ai/actions/{new_card['id']}/confirm")
    assert replay.status_code == 200, replay.text
    assert len(runtime.saved.sends) == 1


def test_report_bundle_one_card_per_submission(mail_intent_runtime):
    """Three differing requires_attachment calls admitted from ONE user input must
    collapse to a single card: exact replays replay, but same-turn calls with a
    differing payload are refused instead of stacking sibling cards."""
    runtime = mail_intent_runtime
    client = _mi_client()
    for i in range(3):
        reply = _mi_call(client, runtime, {**MI_ARGS, 'requires_attachment': True, 'subject': f'report {i}', 'body': f'details {i}'}, meta=_mi_meta())
        if not i:
            _mi_assert_success(reply)
        else:
            assert reply.json()['result']['isError']
    assert len(_mi_rows(runtime)) == 1
    _mi_assert_success(_mi_call(client, runtime, {**MI_ARGS, 'requires_attachment': True, 'subject': 'different request'}, meta=_mi_meta(input_id='msg_other2')))
    assert len(_mi_rows(runtime)) == 2 and not runtime.saved.sends
    # Later analytics steps carry no admitted input id at all: the scope/recipient
    # fallback still collapses same-tab same-recipient waiting cards into one.
    session_only = {'ai.opencode/sessionID': MI_OC_SESSION}
    continuation = _mi_call(client, runtime, {**MI_ARGS, 'requires_attachment': True, 'subject': 'followup'}, meta=session_only)
    assert continuation.json()['result']['isError'] and len(_mi_rows(runtime)) == 2
    session_only = {'ai.opencode/sessionID': 'ses_' + 'b' * 26}
    _mi_assert_success(_mi_call(client, runtime, {**MI_ARGS, 'requires_attachment': True, 'subject': 'analytics step one'}, meta=session_only))
    followup = _mi_call(client, runtime, {**MI_ARGS, 'requires_attachment': True, 'subject': 'analytics step changed'}, meta=session_only)
    assert followup.json()['result']['isError']
    assert len(_mi_rows(runtime)) == 3 and not runtime.saved.sends


def _bundle_pins(runtime, specs):
    pins = []
    for name, content in specs:
        file_id = _stage_saved_file(runtime.saved.files, name, content)
        pins.append({
            'file_id': file_id,
            'sha256': hashlib.sha256(content).hexdigest(),
            'name': name,
            'content': content,
        })
    return pins


def _bundle_body(pins, **overrides):
    body = {
        **_attach_body(pins[0]['file_id'], pins[0]['sha256']),
        'additional_documents': [
            {'file_id': pin['file_id'], 'sha256': pin['sha256']} for pin in pins[1:]
        ],
    }
    body.update(overrides)
    return body


def test_report_bundle_verified_send(mail_intent_runtime, monkeypatch):
    """One requires_attachment card carries the whole report bundle: partial,
    wrong-digest or duplicated pins never attach; the valid attach replaces the
    waiting card exactly once; the preview exposes name/size/digest only; forged
    confirm overrides cannot drop extras; exactly one send with all three files."""
    from backend.ai_chat.fleet_audit import cleaning_workbook, fleet_workbook, support_document
    from backend.json_db.works import WorksManager

    runtime = mail_intent_runtime
    client = _mi_client()
    created = _mi_call(
        client, runtime,
        {**MI_ARGS, 'requires_attachment': True, 'required_attachment_count': 3},
        meta=_mi_meta(),
    )
    _mi_assert_success(created)
    [waiting] = _mi_rows(runtime)
    monkeypatch.setattr("backend.ai_chat.tools.it_reports.fleet_population",
                        lambda *args: ([], {"test": {"hostname": "QA-PC", "branch_name": "North"}}))
    monkeypatch.setattr("backend.ai_chat.tools.itinvent_works.permitted_branches", lambda *args: {"north"})
    monkeypatch.setattr("backend.json_db.works.JSONDataManager", lambda: None)
    monkeypatch.setattr(WorksManager, "_get_pc_inventory",
                        lambda *a, **kw: [{"id": 9, "inv_no": "INV-9", "branch_name": "North"}])
    monkeypatch.setattr(WorksManager, "get_pc_cleanings", lambda *a, **kw: [])
    pins = _bundle_pins(runtime, [
        ('fleet.xlsx', fleet_workbook(None, 'qa', 'North')),
        ('cleaning.xlsx', cleaning_workbook(None, 'qa', 'North', 90)),
        ('support.docx', support_document(None, 'qa', 'North')),
    ])
    portal = _attach_client(_portal_user(perms=MI_PERMS))
    url = f"/api/v1/chat/ai/actions/desktop/{waiting.id}/attach-document"

    # Partial bundle (primary + one extra) does not satisfy the required count.
    partial = portal.post(url, json=_bundle_body(pins[:2]))
    assert partial.status_code == 409, partial.text
    # Wrong digest on the third extra is refused.
    wrong = portal.post(url, json=_bundle_body([pins[0], pins[1], {**pins[2], 'sha256': '0' * 64}]))
    assert wrong.status_code == 409, wrong.text
    # Duplicated file ids inside one bundle are refused.
    duplicate = portal.post(url, json=_bundle_body([pins[0], pins[1], pins[1]]))
    assert duplicate.status_code == 409, duplicate.text
    rows = _mi_rows(runtime)
    assert len(rows) == 1 and rows[0].status == 'pending'

    attached = portal.post(url, json=_bundle_body(pins))
    assert attached.status_code == 200, attached.text
    bound_id = attached.json()['id']
    assert bound_id != waiting.id
    rows = _mi_rows(runtime)
    assert len(rows) == 2
    assert sum(row.status == 'pending' for row in rows) == 1
    bound_row = next(row for row in rows if row.id == bound_id)
    duplicate_call = _mi_call(client, runtime, {**MI_ARGS, 'requires_attachment': True,
                                               'required_attachment_count': 3}, meta=_mi_meta())
    assert duplicate_call.json()['result']['isError']
    assert len(_mi_rows(runtime)) == 2 and not runtime.saved.sends
    preview_mail = json.loads(bound_row.preview_json)['mail']
    assert preview_mail['attachment_count'] == 3
    assert preview_mail['saved_document'] == {
        'file_name': 'fleet.xlsx',
        'size': len(pins[0]['content']),
        'sha256': pins[0]['sha256'],
    }
    extras = preview_mail['additional_documents']
    assert [entry['file_name'] for entry in extras] == ['cleaning.xlsx', 'support.docx']
    for entry, pin in zip(extras, pins[1:]):
        assert set(entry) == {'file_name', 'size', 'sha256'}
        assert entry['size'] == len(pin['content'])
        assert entry['sha256'] == pin['sha256']

    # Forged confirm overrides can never drop or rewrite the extra pins.
    for forged in (
        {'additional_documents': []},
        {'additional_documents': [{'file_id': pins[0]['file_id'], 'sha256': pins[0]['sha256']}]},
    ):
        refused = portal.post(f"/api/v1/chat/ai/actions/{bound_id}/confirm", json=forged)
        assert 400 <= refused.status_code < 500, (forged, refused.text)
        assert runtime.saved.sends == []
        with app_session(runtime.saved.act.url) as db:
            assert db.get(AppAiPendingAction, bound_id).status == 'pending'

    confirm = portal.post(f"/api/v1/chat/ai/actions/{bound_id}/confirm")
    assert confirm.status_code == 200, confirm.text
    assert len(runtime.saved.sends) == 1
    assert runtime.saved.sends[0]['attachments'] == [
        ('fleet.xlsx', pins[0]['content']),
        ('cleaning.xlsx', pins[1]['content']),
        ('support.docx', pins[2]['content']),
    ]
    replay = portal.post(f"/api/v1/chat/ai/actions/{bound_id}/confirm")
    assert replay.status_code == 200, replay.text
    assert len(runtime.saved.sends) == 1


def test_mail_attachment_preview_reads_only_the_requested_verified_copy(mail_intent_runtime, monkeypatch):
    runtime = mail_intent_runtime
    _mi_assert_success(_mi_call(
        _mi_client(), runtime, {**MI_ARGS, "requires_attachment": True, "required_attachment_count": 2},
        meta=_mi_meta(),
    ))
    [waiting] = _mi_rows(runtime)
    pins = _bundle_pins(runtime, [("first.xlsx", b"first-report"), ("second.docx", b"second-draft")])
    permissions = [*MI_PERMS, "chat.read"]
    portal = _attach_client(_portal_user(perms=permissions))
    base = "/api/v1/chat/ai/actions"
    attached = portal.post(f"{base}/desktop/{waiting.id}/attach-document", json=_bundle_body(pins))
    assert attached.status_code == 200, attached.text
    card_id = attached.json()["id"]
    url = f"{base}/{card_id}/mail-attachments"

    assert portal.get(f"{base}/{waiting.id}/mail-attachments/0").status_code == 404
    for index in (1, 0):
        response = portal.get(f"{url}/{index}")
        assert response.status_code == 200
        assert response.content == pins[index]["content"]
        assert response.headers["content-type"] == "application/octet-stream"
        assert "no-store" in response.headers["cache-control"]
        assert response.headers["x-content-type-options"] == "nosniff"
    assert _saved_doc_client(None).get(f"{url}/0").status_code in {401, 403}
    assert portal.get(f"{url}/2").status_code == 404
    assert portal.get(f"{url}/-1").status_code == 422
    assert portal.get(f"{url}/5").status_code == 422
    other = _attach_client(_portal_user(user_id=101, perms=permissions))
    assert other.get(f"{url}/0").status_code == 404
    _strip_viewer_baseline(monkeypatch, "my_files.read")
    revoked = _attach_client(_portal_user(perms=[p for p in permissions if p != "my_files.read"]))
    assert revoked.get(f"{url}/0").status_code == 403

    # A same-size edit must not expose the new bytes under the old card.
    stored = runtime.saved.files.get_download(file_id=pins[1]["file_id"], user_id=99, owner_only=True)
    stored.path.write_bytes(b"second-wrong")
    rejected = portal.get(f"{url}/1")
    assert rejected.status_code == 409 and b"second-wrong" not in rejected.content
    assert "no-store" in rejected.headers["cache-control"]
    assert runtime.saved.sends == []
    with app_session(runtime.saved.act.url) as db:
        row = db.get(AppAiPendingAction, card_id)
        assert row.status == "pending"
        row.expires_at = datetime(2000, 1, 1, tzinfo=timezone.utc)
    assert portal.get(f"{url}/0").status_code == 404
    with app_session(runtime.saved.act.url) as db:
        assert db.get(AppAiPendingAction, card_id).status == "pending"


def test_mail_attachment_preview_stops_if_cancelled_during_read(saved_doc_runtime, monkeypatch):
    from backend.ai_chat import action_cards as cards

    owner = _portal_user(perms=[*SAVED_DOC_PERMS, "chat.read"])
    portal = _saved_doc_client(owner)
    content = b"private-attachment"
    file_id = _stage_saved_file(saved_doc_runtime.files, "draft.docx", content)
    created = portal.post(SAVED_DOC_URL, json=_draft_body(file_id, hashlib.sha256(content).hexdigest()))
    assert created.status_code == 200, created.text
    card_id = created.json()["id"]
    url = f"/api/v1/chat/ai/actions/{card_id}/mail-attachments/0"
    assert portal.get(url).content == content
    load = cards._load_checked_saved_document

    def cancel_after_read(**kwargs):
        checked = load(**kwargs)
        cards.cancel_action(action_id=card_id, current_user=owner)
        return checked

    monkeypatch.setattr(cards, "_load_checked_saved_document", cancel_after_read)
    rejected = portal.get(url)
    assert rejected.status_code == 404 and content not in rejected.content
    assert saved_doc_runtime.sends == []
    assert _pending_rows(saved_doc_runtime.act.url)[0].status == cards.ACTION_STATUS_CANCELLED


def test_report_bundle_stale_extra(mail_intent_runtime):
    """A bundle extra that disappears after the attach re-checks at confirm time:
    delivery is blocked entirely — no partial send, card not delivered."""
    runtime = mail_intent_runtime
    client = _mi_client()
    created = _mi_call(
        client, runtime,
        {**MI_ARGS, 'requires_attachment': True, 'required_attachment_count': 3},
        meta=_mi_meta(),
    )
    _mi_assert_success(created)
    [waiting] = _mi_rows(runtime)
    pins = _bundle_pins(runtime, [
        ('stale-a.docx', b'stale-bytes-aaaaaaaaaaaaaaaa0001'),
        ('stale-b.docx', b'stale-bytes-bbbbbbbbbbbbbbbb0002'),
        ('stale-c.docx', b'stale-bytes-cccccccccccccccc0003'),
    ])
    portal = _attach_client(_portal_user(perms=MI_PERMS))
    attached = portal.post(
        f"/api/v1/chat/ai/actions/desktop/{waiting.id}/attach-document",
        json=_bundle_body(pins),
    )
    assert attached.status_code == 200, attached.text
    bound_id = attached.json()['id']

    # The second bundle file vanishes before the employee confirms.
    runtime.saved.files.delete_file(file_id=pins[1]['file_id'], user_id=99)

    confirm = portal.post(f"/api/v1/chat/ai/actions/{bound_id}/confirm")
    assert confirm.status_code != 200 or confirm.json().get('status') == 'failed', confirm.text
    assert runtime.saved.sends == []
    with app_session(runtime.saved.act.url) as db:
        assert db.get(AppAiPendingAction, bound_id).status != 'delivered'




def _attach_user_without_mail():
    return _portal_user(perms=[perm for perm in MI_PERMS if perm != "mail.access"])


def test_attach_document_concurrent_attempts_single_winner(mail_intent_runtime, monkeypatch):
    """The replacement CAS is the atomic single-winner mechanism: two simultaneous
    attach attempts produce exactly one new card and one conflict."""
    import threading

    runtime = mail_intent_runtime
    created = _send_with_attachment(runtime, meta=_mi_meta())
    _mi_assert_success(created)
    [waiting] = _mi_rows(runtime)
    content = b"race-bytes"
    sha = hashlib.sha256(content).hexdigest()
    file_id = _stage_saved_file(runtime.saved.files, "race.docx", content)

    # Force both requests through verification before either reaches the CAS: the
    # barrier in the checked-document loader guarantees the overlap the test asserts.
    # act_surface imports the loader function-locally from action_cards, so the
    # source module attribute is the only effective patch point.
    from backend.ai_chat import action_cards as cards_module
    real_loader = cards_module._load_checked_saved_document
    barrier = threading.Barrier(2, timeout=30)
    calls = []

    def barrier_loader(**kwargs):
        result = real_loader(**kwargs)
        calls.append(1)
        barrier.wait()
        return result

    monkeypatch.setattr(cards_module, "_load_checked_saved_document", barrier_loader)

    url = f"/api/v1/chat/ai/actions/desktop/{waiting.id}/attach-document"
    outcomes = []

    def attempt():
        portal = _attach_client(_portal_user(perms=MI_PERMS))
        response = portal.post(url, json=_attach_body(file_id, sha))
        outcomes.append(response.status_code)

    threads = [threading.Thread(target=attempt) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=60)
    assert len(calls) == 2  # both really overlapped past verification
    assert sorted(outcomes) == [200, 409], outcomes
    rows = _mi_rows(runtime)
    assert len(rows) == 2
    winners = [row for row in rows if row.id != waiting.id]
    assert len(winners) == 1
    assert json.loads(winners[0].payload_json)["saved_document"]["sha256"] == sha
    assert runtime.saved.sends == []


def test_model_replace_cannot_drop_waiting_or_bound_attachment(mail_intent_runtime):
    runtime = mail_intent_runtime
    client = _mi_client()
    created = _send_with_attachment(runtime, meta=_mi_meta())
    _mi_assert_success(created)
    [waiting] = _mi_rows(runtime)

    # A correction pass against the waiting card — with or without the flag — is
    # refused: the model can never supply the employee-attached file, so replacing
    # would silently drop the requirement.
    for attempt_args in (
        {**MI_ARGS, "subject": "Замена", "replace_action_id": waiting.id},
        {**MI_ARGS, "requires_attachment": True, "subject": "Замена", "replace_action_id": waiting.id},
    ):
        refused = _mi_call(client, runtime, attempt_args, meta=_mi_meta(input_id="msg_repl" + uuid.uuid4().hex[:6]))
        refused_body = refused.json()
        assert "error" in refused_body or refused_body["result"].get("isError") is True, refused.text
        with app_session(runtime.saved.act.url) as db:
            assert db.get(AppAiPendingAction, waiting.id).status == "pending"
    assert len(_mi_rows(runtime)) == 1

    # Bind the file through the portal flow, then a replace attempt against the
    # bound card is refused as well — the bound file is never dropped either.
    portal = _attach_client(_portal_user(perms=MI_PERMS))
    content = b"bound-bytes"
    sha = hashlib.sha256(content).hexdigest()
    file_id = _stage_saved_file(runtime.saved.files, "bound.docx", content)
    attached = portal.post(
        f"/api/v1/chat/ai/actions/desktop/{waiting.id}/attach-document",
        json=_attach_body(file_id, sha),
    )
    assert attached.status_code == 200, attached.text
    bound_id = attached.json()["id"]
    hostile = _mi_call(
        client, runtime, {**MI_ARGS, "subject": "Замена", "replace_action_id": bound_id},
        meta=_mi_meta(input_id="msg_replbound"),
    )
    hostile_body = hostile.json()
    assert "error" in hostile_body or hostile_body["result"].get("isError") is True, hostile.text
    with app_session(runtime.saved.act.url) as db:
        row = db.get(AppAiPendingAction, bound_id)
        assert row.status == "pending"
        assert json.loads(row.payload_json)["saved_document"]["sha256"] == sha
    assert runtime.saved.sends == []

    # Ordinary drafts (no attachment requirement) keep the supported replace flow.
    first = _mi_call(client, runtime, {**MI_ARGS, "subject": "Обычный"}, meta=_mi_meta(input_id="msg_ord1"))
    _mi_assert_success(first)
    ordinary = [row for row in _mi_rows(runtime) if row.id not in {waiting.id, bound_id}]
    assert len(ordinary) == 1
    second = _mi_call(
        client, runtime, {**MI_ARGS, "subject": "Обычный исправленный", "replace_action_id": ordinary[0].id},
        meta=_mi_meta(input_id="msg_ord2"),
    )
    _mi_assert_success(second)
    with app_session(runtime.saved.act.url) as db:
        assert db.get(AppAiPendingAction, ordinary[0].id).status == "cancelled"


def test_structured_send_hostile_attachment_arguments_refused(mail_intent_runtime):
    """Structured MCP can never carry files through legacy keys: non-empty
    attachment_refs/generated_file_specs are rejected even without the flag (or with
    it false), and raw file_id/path keys cannot pass the schema at all — no card."""
    runtime = mail_intent_runtime
    client = _mi_client()
    variants = [
        {**MI_ARGS, "attachment_refs": [{"message_id": "m", "attachment_id": "a"}]},
        {**MI_ARGS, "generated_file_specs": [{"path": "out.docx", "content_type": "x"}]},
        {**MI_ARGS, "requires_attachment": False, "attachment_refs": [{"message_id": "m", "attachment_id": "a"}]},
        {**MI_ARGS, "requires_attachment": False, "generated_file_specs": [{"path": "out.docx", "content_type": "x"}]},
        {**MI_ARGS, "file_id": "abcdef"},
        {**MI_ARGS, "path": "C:/evil/report.docx"},
    ]
    for index, arguments in enumerate(variants):
        response = _mi_call(client, runtime, arguments, meta=_mi_meta(input_id=f"msg_hostile_extra{index}"))
        body = response.json()
        assert "error" in body or body["result"].get("isError") is True, (index, response.text)
    assert _mi_rows(runtime) == []


def test_bound_attachment_confirm_rechecks_structured_flag(mail_intent_runtime, monkeypatch):
    """A bound card born of the attach flow is not a backdoor around a rollback:
    with the structured flag off its confirmation is denied, nothing is sent and the
    card stays pending; after the flag is restored the same confirmation delivers."""
    runtime = mail_intent_runtime
    created = _send_with_attachment(runtime, meta=_mi_meta())
    _mi_assert_success(created)
    [waiting] = _mi_rows(runtime)
    content = b"flag-recheck-bytes"
    sha = hashlib.sha256(content).hexdigest()
    file_id = _stage_saved_file(runtime.saved.files, "flag.docx", content)
    portal = _attach_client(_portal_user(perms=MI_PERMS))
    attached = portal.post(
        f"/api/v1/chat/ai/actions/desktop/{waiting.id}/attach-document",
        json=_attach_body(file_id, sha),
    )
    assert attached.status_code == 200, attached.text
    bound_id = attached.json()["id"]

    monkeypatch.setenv("MCP_ACT_MAIL_SEND_DRAFT_ENABLED", "0")
    refused = portal.post(f"/api/v1/chat/ai/actions/{bound_id}/confirm")
    assert refused.status_code == 403, refused.text
    assert runtime.saved.sends == []
    with app_session(runtime.saved.act.url) as db:
        assert db.get(AppAiPendingAction, bound_id).status == "pending"

    monkeypatch.setenv("MCP_ACT_MAIL_SEND_DRAFT_ENABLED", "1")
    confirm = portal.post(f"/api/v1/chat/ai/actions/{bound_id}/confirm")
    assert confirm.status_code == 200, confirm.text
    assert len(runtime.saved.sends) == 1
    assert runtime.saved.sends[0]["attachments"] == [("flag.docx", content)]
########################################

# --- Shared assistant-conversation document history ---------------------------

HIST_PERMS = ["chat.ai.use", "chat.read", "chat.write", "mail.access", "my_files.read"]
HIST_SHARE_URL = "/api/v1/chat/ai/documents/share"
HIST_DOCS_URL = "/api/v1/chat/ai/conversations/agent-conv/documents"
HIST_WEB_ARGS = {"to": ["ivanov@corp.local"], "subject": "Документ", "body": "Направляю документ."}


def _hist_share(portal, runtime, file_name: str, content: bytes):
    sha = hashlib.sha256(content).hexdigest()
    file_id = _stage_saved_file(runtime.saved.files, file_name, content)
    response = portal.post(HIST_SHARE_URL, json={"file_id": file_id, "sha256": sha})
    assert response.status_code == 200, response.text
    return {"file_id": file_id, "sha256": sha, **response.json()}


def _hist_trigger(runtime, text="отправь этот файл", marker=""):
    chat = runtime.saved.act.chat
    return chat.send_message(
        current_user_id=99,
        conversation_id="agent-conv",
        body=text,
        client_message_id=f"hist-trigger-{marker or uuid.uuid4().hex[:12]}",
    )


def _hist_web_context(runtime, trigger_message_id: str, perms=None):
    from backend.ai_chat.tools.context import AiToolExecutionContext

    granted = list(perms if perms is not None else HIST_PERMS)
    user = SimpleNamespace(
        id=99, username="actor", full_name="Actor", email=None, role="viewer",
        permissions=granted, use_custom_permissions=True, custom_permissions=granted,
        telegram_id=None, assigned_database=None, mailbox_email=None, mailbox_login=None, is_active=True,
    )
    return AiToolExecutionContext(
        bot_id="corp-assistant-web",
        bot_title="HUB",
        conversation_id="agent-conv",
        run_id=f"web-run-{uuid.uuid4().hex[:12]}",
        user_id=99,
        user_payload=_user_payload(user),
        effective_database_id=None,
        enabled_tools=["office.action.mail_send_draft"],
        tool_settings={},
        trigger_message_id=trigger_message_id,
    )


def _hist_web_draft(runtime, trigger_id: str, arguments: dict):
    from backend.ai_chat.tools.registry import ai_tool_registry

    result, _audit = ai_tool_registry.execute(
        tool_id="office.action.mail_send_draft",
        raw_args={**HIST_WEB_ARGS, **arguments},
        context=_hist_web_context(runtime, trigger_id),
    )
    assert result.ok, result
    return result.data["action_card"]


def _hist_row(runtime, card_id: str):
    with app_session(runtime.saved.act.url) as db:
        return db.get(AppAiPendingAction, card_id)


def _hist_payload(runtime, card_id: str) -> dict:
    row = _hist_row(runtime, card_id)
    assert row is not None
    return json.loads(row.payload_json)


def _hist_materialize(runtime, card_id: str) -> None:
    from backend.ai_chat.act_surface import materialize_draft_card_message

    materialize_draft_card_message(
        bot_user_id=int(runtime.saved.act.bot_user_id),
        conversation_id="agent-conv",
        action_id=card_id,
        body="Проверьте черновик письма.",
    )


def _hist_attachments(runtime, conversation_id="agent-conv"):
    return _target_attachments(conversation_id)


def test_shared_document_share_idempotent_and_listed_on_other_session(mail_intent_runtime, saved_chat_runtime):
    runtime = mail_intent_runtime
    portal = _attach_client(_portal_user(perms=HIST_PERMS))
    v1 = b"version-one-bytes-00000001"
    first = _hist_share(portal, runtime, "report.docx", v1)
    assert first["conversation_id"] == "agent-conv" and first["message_id"]

    repeat = portal.post(HIST_SHARE_URL, json={"file_id": first["file_id"], "sha256": first["sha256"]})
    assert repeat.status_code == 200, repeat.text
    assert repeat.json()["message_id"] == first["message_id"]
    assert len(_hist_attachments(runtime)) == 1

    v2 = b"version-two-bytes-00000002"
    assert len(v1) == len(v2)
    second = _hist_share(portal, runtime, "report.docx", v2)
    assert second["message_id"] != first["message_id"]
    assert len(_hist_attachments(runtime)) == 2

    # Another live portal session of the owner sees the same server-owned history.
    other = _attach_client(_portal_user(perms=HIST_PERMS), session_id="hub-session-other")
    listing = other.get(HIST_DOCS_URL)
    assert listing.status_code == 200, listing.text
    assert listing.headers.get("cache-control") == "private, no-store"
    items = listing.json()["items"]
    assert len(items) == 2
    assert {item["file_name"] for item in items} == {"report.docx"}
    assert all(item["eligible"] for item in items)
    assert items[0]["sequence"] > items[1]["sequence"]
    assert items[0]["size"] == len(v2)
    # Rows never carry file bytes or storage paths.
    for item in items:
        assert set(item) == {"attachment_id", "message_id", "file_name", "size", "created_at", "sequence", "eligible"}
    assert listing.json()["has_more"] is False


def test_shared_history_web_latest_and_previous_exact_bytes(mail_intent_runtime, saved_chat_runtime):
    runtime = mail_intent_runtime
    portal = _attach_client(_portal_user(perms=HIST_PERMS))
    v1 = b"version-one-bytes-00000001"
    v2 = b"version-two-bytes-00000002"
    _hist_share(portal, runtime, "report.docx", v1)
    _hist_share(portal, runtime, "report.docx", v2)
    trigger = _hist_trigger(runtime)

    latest_card = _hist_web_draft(runtime, trigger["id"], {"attachment_version": "latest"})
    latest_payload = _hist_payload(runtime, latest_card["id"])
    assert [pin["sha256"] for pin in latest_payload["history_documents"]] == [hashlib.sha256(v2).hexdigest()]
    assert latest_payload["requires_attachment"] is False
    assert latest_payload["attachment_scope"] == "shared"
    assert latest_payload["pin_delivery"] is True

    previous_card = _hist_web_draft(runtime, trigger["id"], {"attachment_version": "previous"})
    previous_payload = _hist_payload(runtime, previous_card["id"])
    assert [pin["sha256"] for pin in previous_payload["history_documents"]] == [hashlib.sha256(v1).hexdigest()]

    # No sandbox permission anywhere in this flow: the web shared path never requires it.
    assert "chat.ai.sandbox" not in HIST_PERMS
    _hist_materialize(runtime, latest_card["id"])
    _hist_materialize(runtime, previous_card["id"])
    confirm = portal.post(f"/api/v1/chat/ai/actions/{latest_card['id']}/confirm")
    assert confirm.status_code == 200, confirm.text
    assert len(runtime.saved.sends) == 1
    assert runtime.saved.sends[0]["attachments"] == [("report.docx", v2)]
    replay = portal.post(f"/api/v1/chat/ai/actions/{latest_card['id']}/confirm")
    assert replay.status_code == 200, replay.text
    assert len(runtime.saved.sends) == 1

    # The previous revision is the exact older byte sequence at the sink as well.
    confirm_previous = portal.post(f"/api/v1/chat/ai/actions/{previous_card['id']}/confirm")
    assert confirm_previous.status_code == 200, confirm_previous.text
    assert len(runtime.saved.sends) == 2
    assert runtime.saved.sends[1]["attachments"] == [("report.docx", v1)]


def test_shared_history_ambiguous_names_become_waiting_never_guessed(mail_intent_runtime, saved_chat_runtime):
    runtime = mail_intent_runtime
    portal = _attach_client(_portal_user(perms=HIST_PERMS))
    _hist_share(portal, runtime, "report.docx", b"report-bytes-00000001")
    _hist_share(portal, runtime, "table.xlsx", b"tablex-bytes-00000001")
    trigger = _hist_trigger(runtime)

    # Two distinct names in scope: a nameless selector is ambiguous by construction.
    card = _hist_web_draft(runtime, trigger["id"], {"attachment_version": "latest", "subject": "Без имени"})
    payload = _hist_payload(runtime, card["id"])
    assert payload["history_documents"] == []
    assert payload["requires_attachment"] is True
    assert runtime.saved.sends == []

    # The waiting card can never be confirmed directly; it stays pending.
    refused = portal.post(f"/api/v1/chat/ai/actions/{card['id']}/confirm")
    assert 400 <= refused.status_code < 500, refused.text
    assert _hist_row(runtime, card["id"]).status == "pending"
    assert runtime.saved.sends == []

    # Explicit choose is the same waiting state; a missing previous revision never guesses.
    choose_card = _hist_web_draft(runtime, trigger["id"], {"attachment_version": "choose", "subject": "Выбор"})
    assert _hist_payload(runtime, choose_card["id"])["history_documents"] == []
    previous_missing = _hist_web_draft(runtime, trigger["id"], {"attachment_version": "previous", "attachment_name": "table.xlsx", "subject": "Нет прошлой"})
    assert _hist_payload(runtime, previous_missing["id"])["history_documents"] == []
    assert runtime.saved.sends == []


def test_shared_history_multi_replacement_exactly_two_bytes_once(mail_intent_runtime, saved_chat_runtime):
    runtime = mail_intent_runtime
    portal = _attach_client(_portal_user(perms=HIST_PERMS))
    report = b"report-bytes-00000001"
    table = b"tablex-bytes-00000001"
    _hist_share(portal, runtime, "report.docx", report)
    _hist_share(portal, runtime, "table.xlsx", table)
    trigger = _hist_trigger(runtime)

    waiting = _hist_web_draft(runtime, trigger["id"], {"attachment_version": "choose"})
    _hist_materialize(runtime, waiting["id"])
    attachments = _hist_attachments(runtime)
    ids = [row.id for row in attachments]
    url = f"/api/v1/chat/ai/actions/{waiting['id']}/documents"

    bound = portal.post(url, json={"attachment_ids": ids})
    assert bound.status_code == 200, bound.text
    new_card = bound.json()
    assert new_card["id"] != waiting["id"]
    assert new_card["action_type"] == "office.mail.send"
    with app_session(runtime.saved.act.url) as db:
        old_row = db.get(AppAiPendingAction, waiting["id"])
        assert old_row.status == "cancelled"
        assert json.loads(old_row.result_json)["superseded_by"] == new_card["id"]
    payload = _hist_payload(runtime, new_card["id"])
    assert len(payload["history_documents"]) == 2
    assert payload["requires_attachment"] is False
    assert payload["history_parent_id"] == waiting["id"]
    preview = json.loads(_hist_row(runtime, new_card["id"]).preview_json)
    assert len(preview["mail"]["history_documents"]) == 2
    assert preview["mail"]["history_scope"] == "shared"
    assert preview["mail"]["attachment_count"] == 2
    assert runtime.saved.sends == []

    # A second attach attempt on the superseded card is a conflict, never a second path.
    assert portal.post(url, json={"attachment_ids": ids}).status_code == 409

    confirm = portal.post(f"/api/v1/chat/ai/actions/{new_card['id']}/confirm")
    assert confirm.status_code == 200, confirm.text
    assert len(runtime.saved.sends) == 1
    send = runtime.saved.sends[0]
    assert sorted(send["attachments"]) == sorted([("report.docx", report), ("table.xlsx", table)])
    replay = portal.post(f"/api/v1/chat/ai/actions/{new_card['id']}/confirm")
    assert replay.status_code == 200, replay.text
    assert len(runtime.saved.sends) == 1


def test_shared_history_removal_returns_to_waiting_never_empty_send(mail_intent_runtime, saved_chat_runtime):
    runtime = mail_intent_runtime
    portal = _attach_client(_portal_user(perms=HIST_PERMS))
    report = b"report-bytes-00000001"
    table = b"tablex-bytes-00000001"
    _hist_share(portal, runtime, "report.docx", report)
    _hist_share(portal, runtime, "table.xlsx", table)
    trigger = _hist_trigger(runtime)

    both = _hist_web_draft(runtime, trigger["id"], {"attachment_version": "both"})
    payload = _hist_payload(runtime, both["id"])
    assert len(payload["history_documents"]) == 2
    _hist_materialize(runtime, both["id"])
    attachments = _hist_attachments(runtime)

    removed = portal.post(f"/api/v1/chat/ai/actions/{both['id']}/documents", json={"attachment_ids": []})
    assert removed.status_code == 200, removed.text
    waiting = removed.json()
    waiting_payload = _hist_payload(runtime, waiting["id"])
    assert waiting_payload["history_documents"] == []
    assert waiting_payload["requires_attachment"] is True
    refused = portal.post(f"/api/v1/chat/ai/actions/{waiting['id']}/confirm")
    assert 400 <= refused.status_code < 500, refused.text
    assert runtime.saved.sends == []
    assert _hist_row(runtime, both["id"]).status == "cancelled"


def test_shared_history_changed_bytes_never_send(mail_intent_runtime, saved_chat_runtime, tmp_path):
    runtime = mail_intent_runtime
    portal = _attach_client(_portal_user(perms=HIST_PERMS))
    v1 = b"version-one-bytes-00000001"
    _hist_share(portal, runtime, "report.docx", v1)
    trigger = _hist_trigger(runtime)

    card = _hist_web_draft(runtime, trigger["id"], {"attachment_version": "latest"})
    assert len(_hist_payload(runtime, card["id"])["history_documents"]) == 1
    _hist_materialize(runtime, card["id"])

    # Substitute the stored bytes after pinning: same length, different content.
    root = tmp_path / "chat-attachments"
    stored = [path for path in root.rglob("*") if path.is_file()]
    assert stored
    for path in stored:
        original = path.read_bytes()
        path.write_bytes(bytes((byte + 1) % 256 for byte in original))

    confirm = portal.post(f"/api/v1/chat/ai/actions/{card['id']}/confirm")
    assert confirm.status_code == 200, confirm.text
    assert runtime.saved.sends == []
    assert _hist_row(runtime, card["id"]).status == "failed"


def test_shared_history_access_scope_and_forged_arguments_rejected(mail_intent_runtime, saved_chat_runtime):
    runtime = mail_intent_runtime
    portal = _attach_client(_portal_user(perms=HIST_PERMS))
    _hist_share(portal, runtime, "report.docx", b"report-bytes-00000001")
    trigger = _hist_trigger(runtime)
    waiting = _hist_web_draft(runtime, trigger["id"], {"attachment_version": "choose"})
    _hist_materialize(runtime, waiting["id"])
    attachments = _hist_attachments(runtime)
    ids = [row.id for row in attachments]
    url = f"/api/v1/chat/ai/actions/{waiting['id']}/documents"

    # Wrong owner cannot read the history or touch the card.
    outsider = _attach_client(_portal_user(user_id=5, perms=HIST_PERMS))
    assert outsider.get(HIST_DOCS_URL).status_code in {403, 404}
    assert outsider.post(url, json={"attachment_ids": ids}).status_code == 403

    # Forged or malformed wire shapes die at schema validation.
    assert portal.post(url, json={"attachment_ids": ids, "history_documents": []}).status_code == 422
    assert portal.post(url, json={"attachment_ids": ["x"] * 6}).status_code == 422
    assert portal.post(HIST_SHARE_URL, json={"file_id": "f", "sha256": "0" * 64, "file_name": "evil.docx"}).status_code == 422

    # Attachments foreign to this conversation are a deterministic conflict.
    assert portal.post(url, json={"attachment_ids": ["no-such-attachment"]}).status_code == 409

    # Model-side forged pins or hostile combos are impossible through the schema.
    from backend.ai_chat.tools.office import MailSendDraftArgs
    with pytest.raises(Exception):
        MailSendDraftArgs.model_validate({**HIST_WEB_ARGS, "attachment_version": "latest", "history_documents": []})
    with pytest.raises(Exception):
        MailSendDraftArgs.model_validate({**HIST_WEB_ARGS, "attachment_version": "latest", "attachment_refs": [{"message_id": "m", "attachment_id": "a"}]})
    with pytest.raises(Exception):
        MailSendDraftArgs.model_validate({**HIST_WEB_ARGS, "attachment_version": "latest", "attachment_name": "../secret.docx"})
    with pytest.raises(Exception):
        MailSendDraftArgs.model_validate({**HIST_WEB_ARGS, "attachment_name": "report.docx"})

    with app_session(runtime.saved.act.url) as db:
        assert db.get(AppAiPendingAction, waiting["id"]).status == "pending"
    assert runtime.saved.sends == []


def test_shared_history_mcp_scoped_lifecycle_and_scope_enforcement(mail_intent_runtime, saved_chat_runtime):
    runtime = mail_intent_runtime
    portal = _attach_client(_portal_user(perms=MI_PERMS + ["chat.read", "chat.write"]))
    content = b"mcp-shared-bytes-0000001"
    _hist_share(portal, runtime, "report.docx", content)

    client = _mi_client()
    # Unscoped runs can never resolve shared history — refusal, no card.
    unscoped = _mi_call(client, runtime, {**MI_ARGS, "attachment_version": "latest"}, meta=None)
    body = unscoped.json()
    assert "error" in body or body["result"].get("isError") is True, unscoped.text
    assert _mi_rows(runtime) == []

    created = _mi_call(client, runtime, {**MI_ARGS, "attachment_version": "latest"}, meta=_mi_meta(input_id="msg_histmcp1"))
    _mi_assert_success(created)
    [row] = _mi_rows(runtime)
    payload = json.loads(row.payload_json)
    assert [pin["sha256"] for pin in payload["history_documents"]] == [hashlib.sha256(content).hexdigest()]
    assert payload["attachment_scope"].startswith("mcpact-")
    preview = json.loads(row.preview_json)
    assert preview["mail"]["history_scope"] == "desktop"

    # A scoped card refuses document changes without the session binding.
    no_binding = _attach_client(_portal_user(perms=MI_PERMS + ["chat.read", "chat.write"]))
    foreign = _target_attachments("agent-conv")
    change_url = f"/api/v1/chat/ai/actions/{row.id}/documents"
    assert no_binding.post(change_url, json={"attachment_ids": [foreign[0].id]}).status_code == 403

    confirm = portal.post(f"/api/v1/chat/ai/actions/{row.id}/confirm")
    assert confirm.status_code == 200, confirm.text
    assert len(runtime.saved.sends) == 1
    assert runtime.saved.sends[0]["attachments"] == [("report.docx", content)]
def test_shared_history_confirm_requires_materialized_message(mail_intent_runtime, saved_chat_runtime):
    runtime = mail_intent_runtime
    portal = _attach_client(_portal_user(perms=HIST_PERMS))
    v1 = b"version-one-bytes-00000001"
    _hist_share(portal, runtime, "report.docx", v1)
    trigger = _hist_trigger(runtime)

    card = _hist_web_draft(runtime, trigger["id"], {"attachment_version": "latest"})
    assert len(_hist_payload(runtime, card["id"])["history_documents"]) == 1

    # Before the portal echo materializes there is nothing the employee could have
    # seen: the confirm is refused and nothing is sent.
    early = portal.post(f"/api/v1/chat/ai/actions/{card['id']}/confirm")
    assert 400 <= early.status_code < 500, early.text
    assert runtime.saved.sends == []
    assert _hist_row(runtime, card["id"]).status == "pending"

    _hist_materialize(runtime, card["id"])
    confirm = portal.post(f"/api/v1/chat/ai/actions/{card['id']}/confirm")
    assert confirm.status_code == 200, confirm.text
    assert len(runtime.saved.sends) == 1
    assert runtime.saved.sends[0]["attachments"] == [("report.docx", v1)]


def test_shared_history_deleted_message_never_send(mail_intent_runtime, saved_chat_runtime):
    runtime = mail_intent_runtime
    portal = _attach_client(_portal_user(perms=HIST_PERMS))
    v1 = b"version-one-bytes-00000001"
    shared = _hist_share(portal, runtime, "report.docx", v1)
    trigger = _hist_trigger(runtime)

    card = _hist_web_draft(runtime, trigger["id"], {"attachment_version": "latest"})
    assert len(_hist_payload(runtime, card["id"])["history_documents"]) == 1
    _hist_materialize(runtime, card["id"])

    # Deleting the carrying message after pinning must be a deterministic non-send.
    from backend.chat.models import ChatMessage

    with chat_session() as db:
        row = db.get(ChatMessage, shared["message_id"])
        assert row is not None
        row.is_deleted = True
        db.commit()

    confirm = portal.post(f"/api/v1/chat/ai/actions/{card['id']}/confirm")
    assert confirm.status_code == 200, confirm.text
    assert runtime.saved.sends == []
    assert _hist_row(runtime, card["id"]).status == "failed"


def test_shared_history_context_reset_after_pin_never_send(mail_intent_runtime, saved_chat_runtime):
    runtime = mail_intent_runtime
    portal = _attach_client(_portal_user(perms=HIST_PERMS))
    v1 = b"version-one-bytes-00000001"
    _hist_share(portal, runtime, "report.docx", v1)
    trigger = _hist_trigger(runtime)

    card = _hist_web_draft(runtime, trigger["id"], {"attachment_version": "latest"})
    assert len(_hist_payload(runtime, card["id"])["history_documents"]) == 1
    _hist_materialize(runtime, card["id"])

    # A context reset after pinning moves the watermark past the pinned rows: the
    # conversation history no longer contains them, so nothing may be sent.
    from backend.appdb.models import AppAiBotConversation

    with app_session(runtime.saved.act.url) as db:
        mapping = db.execute(
            select(AppAiBotConversation).where(AppAiBotConversation.conversation_id == "agent-conv")
        ).scalar_one()
        mapping.context_reset_seq = 10 ** 9
        db.commit()

    confirm = portal.post(f"/api/v1/chat/ai/actions/{card['id']}/confirm")
    assert confirm.status_code == 200, confirm.text
    assert runtime.saved.sends == []
    assert _hist_row(runtime, card["id"]).status == "failed"


def test_shared_history_new_upload_after_trigger_keeps_pinned_version(mail_intent_runtime, saved_chat_runtime):
    runtime = mail_intent_runtime
    portal = _attach_client(_portal_user(perms=HIST_PERMS))
    v1 = b"version-one-bytes-00000001"
    v2 = b"version-two-bytes-00000002"
    assert len(v1) == len(v2)
    _hist_share(portal, runtime, "report.docx", v1)
    _hist_share(portal, runtime, "report.docx", v2)
    trigger = _hist_trigger(runtime)

    card = _hist_web_draft(runtime, trigger["id"], {"attachment_version": "latest"})
    assert [pin["sha256"] for pin in _hist_payload(runtime, card["id"])["history_documents"]] == [hashlib.sha256(v2).hexdigest()]
    _hist_materialize(runtime, card["id"])

    # A newer revision shared after the draft must never shift the pinned selection:
    # the confirm delivers exactly the bytes the employee saw on the card.
    v3 = b"version-three-bytes-000003"
    assert len(v3) == len(v2)
    _hist_share(portal, runtime, "report.docx", v3)
    confirm = portal.post(f"/api/v1/chat/ai/actions/{card['id']}/confirm")
    assert confirm.status_code == 200, confirm.text
    assert len(runtime.saved.sends) == 1
    assert runtime.saved.sends[0]["attachments"] == [("report.docx", v2)]


def test_shared_history_web_dead_or_foreign_trigger_refused_no_card(mail_intent_runtime, saved_chat_runtime):
    runtime = mail_intent_runtime
    portal = _attach_client(_portal_user(perms=HIST_PERMS))
    _hist_share(portal, runtime, "report.docx", b"report-bytes-00000001")
    trigger = _hist_trigger(runtime)

    from backend.ai_chat.tools.registry import ai_tool_registry
    from backend.ai_chat.tools.office import AiToolValidationError

    for dead in ("no-such-trigger",):
        with pytest.raises(AiToolValidationError):
            ai_tool_registry.execute(
                tool_id="office.action.mail_send_draft",
                raw_args={**HIST_WEB_ARGS, "attachment_version": "latest"},
                context=_hist_web_context(runtime, dead),
            )
        with pytest.raises(AiToolValidationError):
            ai_tool_registry.execute(
                tool_id="office.action.mail_send_draft",
                raw_args={**HIST_WEB_ARGS, "attachment_version": "choose"},
                context=_hist_web_context(runtime, dead),
            )

    # A foreign trigger (a message not sent by this employee) is an authorization
    # failure too — non-members cannot post here, so the sender is flipped in the
    # store to simulate another member's message.
    from backend.chat.models import ChatMessage

    foreign = _hist_trigger(runtime, text="foreign anchor", marker="foreign")
    with chat_session() as db:
        row = db.get(ChatMessage, foreign["id"])
        assert row is not None
        row.sender_user_id = 5
        db.commit()
    with pytest.raises(AiToolValidationError):
        ai_tool_registry.execute(
            tool_id="office.action.mail_send_draft",
            raw_args={**HIST_WEB_ARGS, "attachment_version": "latest"},
            context=_hist_web_context(runtime, foreign["id"]),
        )
    with app_session(runtime.saved.act.url) as db:
        assert db.execute(select(AppAiPendingAction)).scalars().all() == []
    assert runtime.saved.sends == []


def test_shared_documents_blank_ids_rejected(mail_intent_runtime, saved_chat_runtime):
    runtime = mail_intent_runtime
    portal = _attach_client(_portal_user(perms=HIST_PERMS))
    _hist_share(portal, runtime, "report.docx", b"report-bytes-00000001")
    trigger = _hist_trigger(runtime)
    waiting = _hist_web_draft(runtime, trigger["id"], {"attachment_version": "choose"})
    attachments = _hist_attachments(runtime)
    valid_id = attachments[0].id
    url = f"/api/v1/chat/ai/actions/{waiting['id']}/documents"

    assert portal.post(url, json={"attachment_ids": [valid_id, ""]}).status_code == 422
    assert portal.post(url, json={"attachment_ids": [" "]}).status_code == 422
    assert portal.post(url, json={"attachment_ids": [valid_id], "binding_id": ""}).status_code == 422
    with app_session(runtime.saved.act.url) as db:
        assert db.get(AppAiPendingAction, waiting["id"]).status == "pending"
    assert runtime.saved.sends == []


REPORT_PERMS = [*MI_PERMS, "chat.read", "computers.read", "database.read"]
REPORT_FILES = ["fleet.xlsx", "cleaning.xlsx", "support.docx"]


def _extend_report_permissions(runtime):
    with app_session(runtime.saved.act.url) as db:
        row = db.get(AppUser, 99)
        row.custom_permissions_json = json.dumps(REPORT_PERMS)


def _report_database(monkeypatch):
    """One known inventory database id resolvable for the act-run context."""
    monkeypatch.setattr("backend.assistant_gateway.mcp.resolve_effective_database_id", lambda **kw: "fleet")
    monkeypatch.setattr("backend.ai_chat.tools.context.get_available_database_ids", lambda: {"fleet", "other"})


def _report_setup(runtime, monkeypatch):
    from cryptography.fernet import Fernet

    from functools import lru_cache
    from backend.services import secret_crypto_service

    # Each test creates a fresh synthetic mail key, unlike a long-lived server.
    monkeypatch.setattr(secret_crypto_service, "_build_fernet", lru_cache(maxsize=8)(secret_crypto_service._build_fernet.__wrapped__))
    monkeypatch.setenv("MAIL_CREDENTIALS_KEY", Fernet.generate_key().decode("ascii"))
    # The frozen bytes live in the exact isolated runtime store of this test.
    monkeypatch.setattr("backend.ai_chat.report_bundle.auth_runtime_store_service", runtime.store)
    _extend_report_permissions(runtime)
    _report_database(monkeypatch)
    _report_inventory(monkeypatch)


def _report_inventory(monkeypatch):
    """Deterministic tiny inventory for server-side report generation."""
    from backend.json_db.works import WorksManager

    monkeypatch.setattr("backend.ai_chat.tools.it_reports.fleet_population",
                        lambda *args: ([], {"test": {"hostname": "QA-PC", "branch_name": "North"}}))
    monkeypatch.setattr("backend.ai_chat.tools.itinvent_works.permitted_branches", lambda *args: {"north"})
    monkeypatch.setattr("backend.json_db.works.JSONDataManager", lambda: None)
    monkeypatch.setattr(WorksManager, "_get_pc_inventory",
                        lambda *a, **kw: [{"id": 9, "inv_no": "INV-9", "branch_name": "North"}])
    monkeypatch.setattr(WorksManager, "get_pc_cleanings", lambda *a, **kw: [])


def _report_args(**extra):
    return {**MI_ARGS, "report_files": list(REPORT_FILES), "report_branch": "North", "report_period_days": 30, **extra}


def _report_row(runtime):
    rows = _mi_rows(runtime)
    assert len(rows) == 1
    return rows[0]


def test_report_files_auto_bundle_lifecycle(mail_intent_runtime, monkeypatch):
    """One call with report_files materializes exactly one ready card carrying the
    frozen server-generated bundle: filenames+sizes in preview, no bytes or keys on
    the wire, owner downloads exact bytes, retry replays the same card, changed
    input is refused, confirm sends the exact frozen bytes exactly once."""
    runtime = mail_intent_runtime
    _report_setup(runtime, monkeypatch)
    client = _mi_client()

    created = _mi_call(client, runtime, _report_args(), meta=_mi_meta())
    _mi_assert_success(created)
    row = _report_row(runtime)
    assert row.status == "pending" and row.message_id
    assert not runtime.saved.sends
    payload = json.loads(row.payload_json)
    pin = payload.get("report_bundle")
    assert isinstance(pin, dict) and not payload.get("requires_attachment")
    assert set(pin) == {"key", "database_id", "scope_digest", "scope", "branch", "period_days", "files"}
    assert pin["scope"] == "selected"
    assert pin["branch"] == "North" and pin["period_days"] == 30
    assert [entry["file_name"] for entry in pin["files"]] == REPORT_FILES
    for entry in pin["files"]:
        assert set(entry) == {"file_name", "size", "sha256"}
        assert entry["size"] > 100 and len(entry["sha256"]) == 64
    preview_text = row.preview_json
    preview_mail = json.loads(preview_text)["mail"]
    assert preview_mail["attachment_count"] == 3
    assert [entry["file_name"] for entry in preview_mail["report_documents"]] == REPORT_FILES
    assert preview_mail.get("report_branch") == "North" and preview_mail.get("report_period_days") == 30
    assert not preview_mail.get("requires_attachment")
    # The opaque key and scope digest never leave the server side of the card.
    assert pin["key"] not in preview_text and pin["scope_digest"] not in preview_text

    portal = _obs_client(_portal_user(perms=REPORT_PERMS))
    downloads = {}
    for entry in pin["files"]:
        response = portal.get(f"/api/v1/assistant/reports/mail/{row.id}/{entry['file_name']}")
        assert response.status_code == 200, response.text
        assert response.headers["Cache-Control"] == "private, no-store"
        assert response.headers["X-Content-Type-Options"] == "nosniff"
        assert hashlib.sha256(response.content).hexdigest() == entry["sha256"]
        assert len(response.content) == entry["size"]
        downloads[entry["file_name"]] = response.content
    # A stranger and even the owner without the report rights get the same generic refusal.
    stranger = _obs_client(_portal_user(user_id=77, perms=REPORT_PERMS))
    assert stranger.get(f"/api/v1/assistant/reports/mail/{row.id}/fleet.xlsx").status_code == 404
    weak = _obs_client(_portal_user(perms=MI_PERMS))
    assert weak.get(f"/api/v1/assistant/reports/mail/{row.id}/fleet.xlsx").status_code == 404
    # No unauthenticated surface: without the portal auth override the same
    # mounted router refuses before any lookup.
    anon_app = FastAPI()
    from backend.assistant_gateway import router as gateway_router

    anon_app.include_router(gateway_router.router, prefix="/api/v1/assistant")
    anon = TestClient(anon_app)
    assert anon.get(f"/api/v1/assistant/reports/mail/{row.id}/fleet.xlsx").status_code in (401, 403)

    # Exact retry of the same admitted input replays the original pinned card.
    replay = _mi_call(client, runtime, _report_args(), meta=_mi_meta())
    _mi_assert_success(replay)
    assert len(_mi_rows(runtime)) == 1
    # Changed subject or changed file selection in the same submission is refused.
    changed_subject = _mi_call(client, runtime, _report_args(subject="иная тема"), meta=_mi_meta())
    assert changed_subject.json()["result"]["isError"]
    # A changed file selection must still be a valid request on its own (the
    # period rides cleaning.xlsx): the refusal here is the dedupe guard, never
    # an argument-validation error.
    changed_files = _mi_call(client, runtime, _report_args(report_files=["cleaning.xlsx"]), meta=_mi_meta())
    assert _mi_is_error(changed_files)
    assert len(_mi_rows(runtime)) == 1 and not runtime.saved.sends

    confirm = portal.post(f"/api/v1/chat/ai/actions/{row.id}/confirm")
    assert confirm.status_code == 200, confirm.text
    assert len(runtime.saved.sends) == 1
    sent = runtime.saved.sends[0]["attachments"]
    assert [name for name, _data in sent] == REPORT_FILES
    for name, data in sent:
        assert data == downloads[name]
    replay_confirm = portal.post(f"/api/v1/chat/ai/actions/{row.id}/confirm")
    assert replay_confirm.status_code == 200, replay_confirm.text
    assert len(runtime.saved.sends) == 1


def test_report_files_store_missing_no_delivery(mail_intent_runtime, monkeypatch):
    """A missing or expired frozen store entry is a deterministic non-send."""
    runtime = mail_intent_runtime
    _report_setup(runtime, monkeypatch)
    client = _mi_client()
    _mi_assert_success(_mi_call(client, runtime, _report_args(), meta=_mi_meta()))
    row = _report_row(runtime)
    pin = json.loads(row.payload_json)["report_bundle"]
    raw = runtime.store.get_text("assistant-mail-reports-v1", pin["key"])
    assert raw
    assert runtime.store.compare_and_delete_text("assistant-mail-reports-v1", pin["key"], raw)
    portal = _obs_client(_portal_user(perms=REPORT_PERMS))
    assert portal.get(f"/api/v1/assistant/reports/mail/{row.id}/fleet.xlsx").status_code == 404
    confirm = portal.post(f"/api/v1/chat/ai/actions/{row.id}/confirm")
    # Execution refusals surface as a failed card on the 200 confirm contract —
    # the invariant is the deterministic non-send, not the HTTP status.
    assert confirm.status_code == 200, confirm.text
    assert confirm.json().get("status") == "failed", confirm.text
    assert not runtime.saved.sends


def test_report_files_scope_change_no_delivery(mail_intent_runtime, monkeypatch):
    """Lost permissions or a changed branch scope after generation make the frozen
    bundle undeliverable even though the bytes still exist."""
    runtime = mail_intent_runtime
    _report_setup(runtime, monkeypatch)
    client = _mi_client()
    _mi_assert_success(_mi_call(client, runtime, _report_args(), meta=_mi_meta()))
    row = _report_row(runtime)
    portal = _obs_client(_portal_user(perms=REPORT_PERMS))
    assert portal.get(f"/api/v1/assistant/reports/mail/{row.id}/fleet.xlsx").status_code == 200
    monkeypatch.setattr("backend.ai_chat.tools.itinvent_works.permitted_branches", lambda *args: {"south"})
    assert portal.get(f"/api/v1/assistant/reports/mail/{row.id}/fleet.xlsx").status_code == 404
    confirm = portal.post(f"/api/v1/chat/ai/actions/{row.id}/confirm")
    # Execution refusals surface as a failed card on the 200 confirm contract —
    # the invariant is the deterministic non-send, not the HTTP status.
    assert confirm.status_code == 200, confirm.text
    assert confirm.json().get("status") == "failed", confirm.text
    assert not runtime.saved.sends


def test_report_files_all_scope_db_narrowing_no_delivery(mail_intent_runtime, monkeypatch):
    """An all-scope frozen bundle is pinned to the exact authorized database set of
    generation time: narrowing that set before download or confirm makes the bytes
    undeliverable — never a silent reduction to the still-allowed databases."""
    runtime = mail_intent_runtime
    all_perms = [*REPORT_PERMS, "computers.read_all"]
    _report_setup(runtime, monkeypatch)
    with app_session(runtime.saved.act.url) as db:
        row = db.get(AppUser, 99)
        row.custom_permissions_json = json.dumps(all_perms)
    monkeypatch.setattr("backend.api.v1.inventory._get_accessible_db_ids", lambda user: ["fleet", "other"])
    client = _mi_client()
    _mi_assert_success(_mi_call(client, runtime, _report_args(report_scope="all"), meta=_mi_meta()))
    row = _report_row(runtime)
    pin = json.loads(row.payload_json)["report_bundle"]
    assert pin["scope"] == "all"
    portal = _obs_client(_portal_user(perms=all_perms))
    assert portal.get(f"/api/v1/assistant/reports/mail/{row.id}/fleet.xlsx").status_code == 200
    # The same owner without computers.read_all never reproduces the all-scope proof.
    assert _obs_client(_portal_user(perms=REPORT_PERMS)).get(f"/api/v1/assistant/reports/mail/{row.id}/fleet.xlsx").status_code == 404
    # The authorization answer shrinks after generation: the frozen proof no longer matches.
    monkeypatch.setattr("backend.api.v1.inventory._get_accessible_db_ids", lambda user: ["fleet"])
    assert portal.get(f"/api/v1/assistant/reports/mail/{row.id}/fleet.xlsx").status_code == 404
    confirm = portal.post(f"/api/v1/chat/ai/actions/{row.id}/confirm")
    assert confirm.status_code == 200, confirm.text
    assert confirm.json().get("status") == "failed", confirm.text
    assert not runtime.saved.sends


def test_standalone_report_get_workbook_sheets_and_permissions(mail_intent_runtime, monkeypatch):
    """The standalone endpoint serves the real regenerated workbook: the upgrade
    and volume-capacity sheets exist, scope=all is honored end to end, and both
    missing read permission and an unauthorized all-scope request are 403."""
    _report_setup(mail_intent_runtime, monkeypatch)
    portal = _obs_client(_portal_user(perms=REPORT_PERMS))
    response = portal.get("/api/v1/assistant/reports/fleet.xlsx")
    assert response.status_code == 200, response.text
    from io import BytesIO

    from openpyxl import load_workbook

    sheets = load_workbook(BytesIO(response.content)).sheetnames
    assert "Модернизация" in sheets and "Объём дисков" in sheets
    # An explicit all-databases request regenerates across the authorized set.
    all_perms = [*REPORT_PERMS, "computers.read_all"]
    monkeypatch.setattr("backend.api.v1.inventory._get_accessible_db_ids", lambda user: ["fleet", "other"])
    portal_all = _obs_client(_portal_user(perms=all_perms))
    widened = portal_all.get("/api/v1/assistant/reports/fleet.xlsx?scope=all")
    assert widened.status_code == 200, widened.text
    # Without computers.read_all the same request is refused, not narrowed silently.
    denied_scope = portal.get("/api/v1/assistant/reports/fleet.xlsx?scope=all")
    assert denied_scope.status_code == 403
    # Without the inventory read permission there is no report at all.
    unauthorized = _obs_client(_portal_user(perms=["chat.read", "chat.ai.use"]))
    assert unauthorized.get("/api/v1/assistant/reports/fleet.xlsx").status_code == 403


def test_report_files_validation_rejects_mixed_and_invalid(mail_intent_runtime, monkeypatch):
    """Mixed attachment sources, duplicates, misplaced period and unscoped calls
    are validation failures without any card."""
    runtime = mail_intent_runtime
    _report_setup(runtime, monkeypatch)
    client = _mi_client()
    for bad in (
        {**_report_args(), "requires_attachment": True},
        {**_report_args(), "required_attachment_count": 3},
        {**_report_args(), "attachment_version": "latest"},
        {**_report_args(), "report_files": ["fleet.xlsx", "fleet.xlsx"]},
        {**MI_ARGS, "report_files": ["fleet.xlsx"], "report_period_days": 30},
        {**MI_ARGS, "report_files": [], },
        {**MI_ARGS, "report_files": ["inventory.xlsx"]},
        {**MI_ARGS, "report_files": None},
        {**MI_ARGS, "report_branch": "North"},
    ):
        response = _mi_call(client, runtime, bad, meta=_mi_meta())
        assert _mi_is_error(response), bad
    # scope=all without computers.read_all is a refusal, never a quiet selected-scope draft.
    assert _mi_is_error(_mi_call(client, runtime, _report_args(report_scope="all"), meta=_mi_meta()))
    # Without the admitted tab scope there is no pinned report card at all.
    unscoped = _mi_call(client, runtime, _report_args())
    assert _mi_is_error(unscoped)
    assert len(_mi_rows(runtime)) == 0 and not runtime.saved.sends


def test_report_files_partial_render_and_oversize_no_partial_state(mail_intent_runtime, monkeypatch):
    """Generation failure of any one report or an oversize bundle produces no card,
    no stored bytes and no delivery."""
    from backend.json_db.works import WorksManager

    runtime = mail_intent_runtime
    _report_setup(runtime, monkeypatch)
    client = _mi_client()
    monkeypatch.setattr(WorksManager, "_get_pc_inventory", lambda *a, **kw: [])
    monkeypatch.setattr("backend.ai_chat.tools.itinvent_works.permitted_branches", lambda *args: {"north"})
    # Empty inventory makes the cleaning workbook fail while fleet and support
    # would succeed: the whole three-file call must fail atomically, no partial card.
    cleaning_only = _mi_call(client, runtime, _report_args(), meta=_mi_meta())
    assert _mi_is_error(cleaning_only)
    assert len(_mi_rows(runtime)) == 0 and not runtime.saved.sends

    _report_inventory(monkeypatch)
    monkeypatch.setattr("backend.ai_chat.report_bundle.MAX_BUNDLE_BYTES", 10)
    oversize = _mi_call(client, runtime, _report_args(), meta=_mi_meta())
    assert _mi_is_error(oversize)
    assert len(_mi_rows(runtime)) == 0 and not runtime.saved.sends


@pytest.mark.parametrize("target", ["mail", "helpdesk", "task", "letter"])
def test_one_document_flow_requires_exact_file_before_confirm(mail_intent_runtime, task_directory, monkeypatch, target):
    runtime = mail_intent_runtime
    perms = [*MI_PERMS, "chat.read", "tasks.create", "tasks.read"]
    with app_session(runtime.saved.act.url) as db:
        db.get(AppUser, 99).custom_permissions_json = json.dumps(perms)
    monkeypatch.setenv("AI_HELPDESK_EMAIL", "dispatch@example.test" if target == "mail" else "")
    monkeypatch.setenv("AI_HELPDESK_PROJECT_ID", "proj-1")
    monkeypatch.setenv("AI_HELPDESK_ASSIGNEE_USER_ID", "99")
    monkeypatch.delenv("AI_HELPDESK_CONTROLLER_USER_ID", raising=False)
    created = []
    def task(**args):
        created.append(args)
        return {"id": "test-task"}
    monkeypatch.setattr("backend.ai_chat.action_cards.hub_service.create_task", task)
    args = _task_args() if target == "task" else {
        "title": "Проверка скана", "description": "Скан документа не отображается в системе учёта.",
        "include_computer_info": False,
    }
    args.update(requires_attachment=True, required_attachment_count=1)
    tool = TASK_DRAFT if target == "task" else "helpdesk.request_draft"
    with _mi_client() as client:
        if target == "letter":
            address = "recipient@example.test"
            monkeypatch.setattr("backend.ai_chat.tools.office.mail_service.search_contacts",
                                lambda *a, **k: [{"email": address, "display_name": "Пахотин"}])
            contacts = _mi_call(client, runtime, {"q": "Пахотин"}, meta=_mi_meta(),
                                tool="hub_office_mail_contacts_resolve")
            _mi_assert_success(contacts)
            [contact] = json.loads(_mi_wire_text(contacts).splitlines()[1])["data"]["items"]
            tool = "office.action.mail_send_draft"
            args = {"to": [contact["email"]], "subject": "Скан", "body": "Направляю скан во вложении.",
                    "requires_attachment": True, "required_attachment_count": 1}
        response = _mi_call(client, runtime, args, tool=assistant_mcp.mcp_tool_name(tool), meta=_mi_meta())
        _mi_assert_success(response)
    with app_session(runtime.saved.act.url) as db:
        waiting = db.execute(select(AppAiPendingAction)).scalar_one()
    block = "mail" if target in ("mail", "letter") else "task"
    from backend.ai_chat.action_cards import _action_to_card
    assert _action_to_card(waiting)["preview"][block]["requires_attachment"]
    assert not created and not runtime.saved.sends
    body = b"%PDF-1.4\nexample-scan\n%%EOF"
    digest = hashlib.sha256(body).hexdigest()
    file_id = _stage_saved_file(runtime.saved.files, "original.pdf", body)
    root = "/api/v1/chat/ai/actions"
    path = f"{root}/desktop/{waiting.id}/attach-document"
    with _attach_client(_portal_user(perms=perms)) as portal:
        assert portal.post(f"{root}/{waiting.id}/confirm", json={}).status_code in (400, 409)
        assert portal.post(path, json=_attach_body(file_id, "0"*64)).status_code == 409
        assert portal.post(path, json=_attach_body(file_id, digest, action_session="ses_"+"b"*26)).status_code == 409
        attached = portal.post(path, json=_attach_body(file_id, digest))
        assert attached.status_code == 200, attached.text
        new_id = attached.json()["id"]
        assert portal.get(f"{root}/{new_id}/mail-attachments/0").content == body
        assert portal.post(path, json=_attach_body(file_id, digest)).status_code == 409
        assert not created and not runtime.saved.sends
        with app_session(runtime.saved.act.url) as db:
            replacement = db.get(AppAiPendingAction, new_id)
            assert replacement.action_type == waiting.action_type
            assert _action_to_card(replacement)["preview"][block]["saved_document"]["file_name"] == "original.pdf"
            if target == "mail":
                assert json.loads(replacement.payload_json)["helpdesk_mail"]
        for _ in range(2):
            confirmed = portal.post(f"{root}/{new_id}/confirm", json={})
            assert confirmed.status_code == 200, confirmed.text
    if target in ("mail", "letter"):
        assert len(runtime.saved.sends) == 1
        assert runtime.saved.sends[0]["attachments"] == [("original.pdf", body)]
    else:
        assert len(created) == 1
        assert created[0]["initial_attachments"] == [("original.pdf", body)]
        assert created[0]["project_id"] == "proj-1"
