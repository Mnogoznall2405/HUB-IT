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

import importlib
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
from sqlalchemy import select

PROJECT_ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = PROJECT_ROOT / "WEB-itinvent"
if str(WEB_ROOT) not in sys.path:
    sys.path.insert(0, str(WEB_ROOT))

from test_ai_chat_runtime import _configure_local_backend_runtime  # noqa: E402

import backend.assistant_gateway.mcp as assistant_mcp  # noqa: E402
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
    annotations = entries[wire]["annotations"]
    assert annotations["readOnlyHint"] is False
    assert annotations["destructiveHint"] is False
    assert annotations["idempotentHint"] is True
    assert "NOT executed by this call" in entries[wire]["description"]
    monkeypatch_off = dict()
    assert not assistant_mcp._act_draft_exposable(TASK_DRAFT, environ=monkeypatch_off)


def test_act_communication_never_exposable_even_if_listed(act_runtime, monkeypatch):
    monkeypatch.setenv("MCP_ACT_DRAFT_TOOL_IDS", MAIL_DRAFT)
    assert not assistant_mcp._act_draft_exposable(MAIL_DRAFT)
    assert MAIL_DRAFT not in assistant_mcp._exposed_tool_ids_for_user(_user_payload(_user()))
    result = _call(MAIL_DRAFT, {"to": ["a@b.c"], "subject": "x", "body": "y"})
    assert result.get("isError") is True


def test_task_create_draft_end_to_end(act_runtime):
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


def test_draft_retry_is_idempotent_and_posts_no_duplicate(act_runtime):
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


def test_materialization_failure_cancels_orphan_draft(act_runtime, monkeypatch):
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
