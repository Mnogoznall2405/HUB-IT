"""Read-only links to pending cards. Execution stays in the original thread."""
from __future__ import annotations

import re

from sqlalchemy import and_, case, select, tuple_
from sqlalchemy.orm import aliased

from backend.ai_chat import action_cards as cards
from backend.ai_chat.access import MAIN_ASSISTANT_BOT_SLUG, bot_access_without_grant
from backend.ai_chat.desktop_scope import SHARED_ACTION_GENERATION, desktop_run_prefix, shared_action_run_prefix
from backend.assistant_gateway.grants import shared_actions_enabled
from backend.appdb.db import app_session
from backend.appdb.models import AppAiBot, AppAiBotAccess, AppAiBotConversation, AppAiPendingAction, AppUser
from backend.assistant_gateway.mail_intent import mail_intent_enabled
from backend.chat.db import chat_read_session
from backend.chat.models import ChatConversation, ChatMember, ChatMessage


# Labels come from the action type, never a model-provided title or summary.
_TITLES = {
    cards.ACTION_OFFICE_MAIL_SEND: "Отправка письма",
    cards.ACTION_OFFICE_MAIL_REPLY: "Ответ на письмо",
    cards.ACTION_OFFICE_MAIL_FORWARD: "Пересылка письма",
    cards.ACTION_CHAT_MESSAGE_SEND: "Отправка сообщения",
    cards.ACTION_MEMORY_SAVE: "Сохранение в памяти",
    cards.ACTION_MEMORY_FORGET: "Удаление из памяти",
    cards.ACTION_OFFICE_TASK_CREATE: "Создание задачи",
    cards.ACTION_OFFICE_TASK_COMMENT: "Комментарий к задаче",
    cards.ACTION_OFFICE_TASK_UPDATE: "Изменение задачи",
    cards.ACTION_OFFICE_TASK_STATUS: "Изменение статуса задачи",
    cards.ACTION_HELPDESK_REQUEST_CREATE: "Заявка в ИТ",
    cards.ACTION_TRANSFER: "Передача оборудования",
    **dict.fromkeys(cards.ACTION_STATUS_CHANGE_TYPES, "Изменение статуса оборудования"),
    **dict.fromkeys(cards.ACTION_LOCATION_CHANGE_TYPES, "Перемещение оборудования"),
    cards.ACTION_WORKS_BATTERY: "Замена батареи",
    cards.ACTION_WORKS_CARTRIDGE: "Замена картриджа",
    cards.ACTION_WORKS_COMPONENT: "Замена комплектующего",
    cards.ACTION_WORKS_PC_CLEANING: "Чистка компьютера",
    cards.ACTION_CONSUMABLE_CONSUME: "Списание расходных материалов",
    cards.ACTION_CONSUMABLE_QTY: "Изменение количества расходных материалов",
    cards.ACTION_SANDBOX_PERMISSION: "Запрос разрешения",
    cards.ACTION_REPORT_FORMAT_CHOICE: "Выбор формата отчёта",
    cards.ACTION_DOC_CONVERT_FORMAT_CHOICE: "Выбор формата документа",
    cards.ACTION_AD_UNLOCK: "Разблокировка учётной записи",
    cards.ACTION_NETWORK_WOL: "Включение компьютера",
}


def _link_title(row) -> str:
    title = _TITLES.get(row.action_type, "Действие HUB")
    if not row.mail_preview:
        return title
    preview = cards._json_loads(row.mail_preview)
    mail = preview.get("mail") if isinstance(preview, dict) else None
    subject = mail.get("subject") if isinstance(mail, dict) else None
    if not isinstance(subject, str):
        return title
    # Older previews may only have a summary containing addresses. Never use it.
    subject = " ".join(subject.split())
    subject = re.sub(r"\S*@\S*", "[адрес]", subject)
    if len(subject) > 80:
        subject = subject[:79] + "…"
    return f"{title}: {subject}" if subject else title


def _visible_messages(user_id: int, message_ids: list[str]) -> set[tuple[str, str]]:
    # App and chat can use different databases. A personal archive does not
    # revoke membership; a globally closed conversation does.
    with chat_read_session() as db:
        return set(db.execute(
            select(ChatMessage.conversation_id, ChatMessage.id)
            .join(ChatConversation, ChatConversation.id == ChatMessage.conversation_id)
            .join(ChatMember, ChatMember.conversation_id == ChatConversation.id)
            .where(
                ChatMessage.id.in_(message_ids), ChatMessage.is_deleted.is_(False),
                ChatConversation.kind == "ai", ChatConversation.is_archived.is_(False),
                ChatMember.user_id == user_id, ChatMember.left_at.is_(None),
            )
        ).tuples())


def list_pending_action_links(*, current_user, limit: int, cursor: str | None,
                              desktop_generation: int | None = None, preferred_id: str | None = None,
                              opencode_session_id: str | None = None) -> dict:
    user_id = int(current_user.id)
    action = AppAiPendingAction
    mapping = AppAiBotConversation
    grant = AppAiBotAccess
    bot = AppAiBot
    # Match get_action_cards_for_messages: only the newest card attached to
    # a message can be opened, even when another card is still pending.
    sibling = aliased(action)
    displayed_id = (
        select(sibling.id).where(sibling.message_id == action.message_id)
        .order_by(sibling.created_at.desc(), sibling.id.desc()).limit(1).scalar_subquery()
    )
    mail_preview = case(
        (and_(cards._has_permission(current_user, cards.PERM_MAIL_ACCESS),
              action.action_type.in_(cards.OFFICE_MAIL_ACTIONS)),
         action.preview_json),
    ).label("mail_preview")
    query = (
        select(action.id, action.conversation_id, action.message_id, action.action_type,
               action.created_at, action.expires_at, bot.slug, bot.surface, bot.required_permission,
               bot.is_enabled, grant.allowed, mail_preview)
        .join(mapping, mapping.conversation_id == action.conversation_id)
        .outerjoin(bot, bot.id == mapping.bot_id)
        .outerjoin(grant, and_(grant.bot_id == bot.id, grant.user_id == user_id))
        .where(
            action.requester_user_id == user_id, mapping.user_id == user_id,
            action.status == cards.ACTION_STATUS_PENDING, action.expires_at > cards._utc_now(),
            action.message_id.is_not(None), action.action_type != cards.ACTION_AI_CHOICE,
            action.id == displayed_id,
        )
    )
    if desktop_generation is not None:
        def from_desktop(kind: str):
            return action.run_id.startswith(desktop_run_prefix(kind, desktop_generation, opencode_session_id))

        session_cards = from_desktop("mcpact")
        if cards._has_permission(current_user, cards.PERM_MAIL_ACCESS) and mail_intent_enabled():
            session_cards |= from_desktop("mcpmail")
            session_cards |= from_desktop(cards.DESKTOP_MAIL_RUN_PREFIX.rstrip("-"))
        if opencode_session_id and shared_actions_enabled(getattr(current_user, "permissions", None)):
            # Shared-actions (v4) presentation correlation: the same employee's
            # concurrent logins see each other's pending cards of this exact tab.
            # Generation zero is only a tag — requester mapping, membership and the
            # visibility checks below are unchanged, and no real login generation
            # (strictly positive) is widened by this.
            session_cards |= action.run_id.startswith(shared_action_run_prefix(opencode_session_id))
            if cards._has_permission(current_user, cards.PERM_MAIL_ACCESS) and mail_intent_enabled():
                session_cards |= action.run_id.startswith(desktop_run_prefix(cards.DESKTOP_MAIL_RUN_PREFIX.rstrip("-"), SHARED_ACTION_GENERATION, opencode_session_id))
        query = query.where(bot.slug == MAIN_ASSISTANT_BOT_SLUG, bot.is_enabled.is_(True), session_cards)
        if preferred_id:
            # Prioritize the just-created card without skipping session, rights or visibility checks.
            query = query.order_by((action.id == preferred_id).desc())
    query = query.order_by(action.expires_at, action.id)
    items = []
    anchor = None
    batch_size = max(32, limit + 1)
    while True:
        # Release the app connection before borrowing from the chat read pool.
        with app_session() as db:
            user = db.execute(select(AppUser.role, AppUser.is_active, AppUser.use_custom_permissions,
                                     AppUser.custom_permissions_json).where(AppUser.id == user_id)).one_or_none()
            if not user or not user.is_active:
                raise PermissionError("Inactive user")
            if cursor is not None and anchor is None:
                # A previous page may already have been confirmed or cancelled.
                anchor = db.execute(select(action.expires_at, action.id).where(
                    action.id == cursor, action.requester_user_id == user_id,
                )).one_or_none()
                if anchor is None:
                    raise ValueError("Invalid pending action cursor")
            page = query if anchor is None else query.where(tuple_(action.expires_at, action.id) > tuple(anchor))
            if desktop_generation is not None and preferred_id and anchor is not None:
                page = page.where(action.id != preferred_id)
            rows = db.execute(page.limit(batch_size)).all()
        if not rows:
            break
        visible = _visible_messages(user_id, [row.message_id for row in rows])
        for row in rows:
            if (row.conversation_id, row.message_id) not in visible:
                continue
            # Same owner semantics as require_conversation_access: retired
            # corporate threads are retained, disabled sandboxes are read-only.
            if row.is_enabled:
                access = bot_access_without_grant(user, row)
                if not (row.allowed if access is None else access):
                    continue
            elif str(row.surface).strip().lower() == "sandbox":
                continue
            if len(items) == limit:
                return {"items": items, "next_cursor": items[-1]["id"]}
            items.append({
                "id": row.id, "conversation_id": row.conversation_id, "message_id": row.message_id,
                "action_type": row.action_type, "title": _link_title(row),
                "created_at": cards._action_timestamp(row.created_at),
                "expires_at": cards._action_timestamp(row.expires_at),
            })
        if len(rows) < batch_size:
            break
        anchor = (rows[-1].expires_at, rows[-1].id)
    return {"items": items, "next_cursor": None}
