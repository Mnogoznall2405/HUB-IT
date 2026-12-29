"""Read-only links to pending cards. Execution stays in the original thread."""
from __future__ import annotations

import re
from datetime import timezone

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


def read_pending_mail_attachment(*, current_user, action_id: str, index: int) -> bytes:
    """Return one verified saved copy. Never claim, expire or follow a replaced card."""
    from backend.ai_chat.access import require_conversation_access

    user_id = int(current_user.id)
    action = AppAiPendingAction
    sibling = aliased(action)
    # Match the card displayed by get_action_cards_for_messages, even on a reused message.
    displayed = (select(sibling.id).where(sibling.message_id == action.message_id)
                 .order_by(sibling.created_at.desc(), sibling.id.desc()).limit(1).scalar_subquery())

    def snapshot():
        with app_session() as db:
            row = db.execute(
                select(action.conversation_id, action.message_id, action.run_id, action.action_type,
                       action.payload_json, action.preview_json)
                .where(action.id == action_id, action.requester_user_id == user_id,
                       action.action_type.in_((cards.ACTION_OFFICE_MAIL_SEND, cards.ACTION_OFFICE_MAIL_REPLY, *cards.TASK_DOCUMENT_ACTIONS)),
                       action.status == cards.ACTION_STATUS_PENDING, action.expires_at > cards._utc_now(),
                       action.message_id.is_not(None), action.id == displayed)
            ).one_or_none()
            if row is None:
                raise LookupError("Attachment unavailable")
            require_conversation_access(row.conversation_id, user_id, db=db, require_mapping=True)
        if (row.conversation_id, row.message_id) not in _visible_messages(user_id, [row.message_id]):
            raise LookupError("Attachment unavailable")
        task = row.action_type in cards.TASK_DOCUMENT_ACTIONS
        if row.action_type == cards.ACTION_OFFICE_TASK_CREATE:
            cards._require_permission(current_user, cards.PERM_TASKS_READ)
        if not task:
            cards._require_permission(current_user, cards.PERM_MAIL_ACCESS)
        if "mail_document" not in (cards._json_loads(row.payload_json, {}) or {}):
            cards._require_permission(current_user, cards.PERM_MY_FILES_READ)
        run_id = row.run_id or ""
        if run_id.startswith((cards.DESKTOP_MAIL_RUN_PREFIX, "mcpact-")):
            from backend.assistant_gateway.mcp import _act_draft_enabled, _act_mail_send_draft_enabled

            cards._require_permission(current_user, cards.PERM_CHAT_AI_SANDBOX)
            if not (_act_draft_enabled() if task else _act_mail_send_draft_enabled()):
                raise PermissionError("Assistant mail unavailable")
            if run_id.startswith(("desktopmail-0-t", "mcpact-0-t")) and not shared_actions_enabled(current_user.permissions):
                raise PermissionError("Shared actions unavailable")
        return row

    row = snapshot()
    payload = cards._json_loads(row.payload_json, {})
    preview = cards._json_loads(row.preview_json, {})
    mail = preview.get("task" if row.action_type in cards.TASK_DOCUMENT_ACTIONS else "mail") if isinstance(preview, dict) else None
    if isinstance(payload, dict) and "mail_document" in payload:
        from backend.ai_chat.draft_documents import read_mail_part, visible_document
        pin = payload["mail_document"]
        if index or not isinstance(mail, dict) or mail.get("saved_document") != visible_document(pin):
            raise LookupError("Attachment unavailable")
        data = read_mail_part(current_user, pin)
        if snapshot() != row:
            raise cards.SavedDocumentUnavailableError("Attachment changed")
        return data
    if not isinstance(payload, dict) or not isinstance(mail, dict) or not payload.get("saved_document"):
        raise LookupError("Attachment unavailable")
    extras = payload.get("additional_documents", [])
    shown = mail.get("additional_documents", [])
    if (not isinstance(extras, list) or not isinstance(shown, list)
            or len(extras) != len(shown) or not 0 <= index <= len(extras) <= 4):
        raise LookupError("Attachment unavailable")
    stored = payload["saved_document"] if index == 0 else extras[index - 1]
    visible = mail.get("saved_document") if index == 0 else shown[index - 1]
    try:
        pin = cards._normalize_saved_document_pin(stored)
    except (ValueError, TypeError, OverflowError) as exc:
        raise cards.SavedDocumentUnavailableError("Invalid attachment") from exc
    if not pin["file_name"] or visible != {key: pin[key] for key in ("file_name", "size", "sha256")}:
        raise cards.SavedDocumentUnavailableError("Attachment preview changed")

    # Storage I/O and hashing stay outside both DB sessions. A concurrent cancellation,
    # replacement, expiration or loss of access during this read invalidates the response.
    _, data, _ = cards._load_checked_saved_document(current_user=current_user, ref=pin)
    if snapshot() != row:
        raise cards.SavedDocumentUnavailableError("Attachment changed")
    return data


_CARD_DRAFTS = {
    cards.ACTION_OFFICE_MAIL_SEND: 'office.action.mail_send_draft',
    cards.ACTION_OFFICE_MAIL_REPLY: 'office.action.mail_reply_draft',
    cards.ACTION_OFFICE_MAIL_FORWARD: 'office.action.mail_forward_draft',
    cards.ACTION_OFFICE_TASK_CREATE: 'office.action.task_create_draft',
    cards.ACTION_OFFICE_TASK_COMMENT: 'office.action.task_comment_draft',
    cards.ACTION_OFFICE_TASK_STATUS: 'office.action.task_status_draft',
    cards.ACTION_OFFICE_TASK_UPDATE: 'office.action.task_update_draft',
    cards.ACTION_CHAT_MESSAGE_SEND: 'chat.action.message_send_draft',
    cards.ACTION_HELPDESK_REQUEST_CREATE: 'helpdesk.request_draft',
    cards.ACTION_MEMORY_SAVE: 'memory.save', cards.ACTION_MEMORY_FORGET: 'memory.forget',
    cards.ACTION_TRANSFER: 'itinvent.action.transfer_draft',
    cards.ACTION_LOCATION_CHANGE: 'itinvent.action.location_change_draft',
    cards.ACTION_STATUS_CHANGE: 'itinvent.action.status_change_draft',
    cards.ACTION_CONSUMABLE_CONSUME: 'itinvent.action.consumable_consume_draft',
    cards.ACTION_CONSUMABLE_QTY: 'itinvent.action.consumable_qty_draft',
    cards.ACTION_WORKS_CARTRIDGE: 'itinvent.action.cartridge_replacement_draft',
    cards.ACTION_WORKS_BATTERY: 'itinvent.action.battery_replacement_draft',
    cards.ACTION_WORKS_COMPONENT: 'itinvent.action.component_replacement_draft',
    cards.ACTION_WORKS_PC_CLEANING: 'itinvent.action.pc_cleaning_draft',
    cards.ACTION_AD_UNLOCK: 'ad.action.unlock_draft', cards.ACTION_NETWORK_WOL: 'network.action.wol_draft',
}


def shared_card_status(*, user_id: int, session_id: str, action_id: str, enabled_tools: list[str],
                       database_id: str | None, include_resolved_id: bool = False) -> dict | None:
    """Return only a verified outcome. Reading must not reconcile or mutate a card."""
    if not session_id:
        return None
    prefix = shared_action_run_prefix(session_id)
    attached = desktop_run_prefix(cards.DESKTOP_MAIL_RUN_PREFIX.rstrip('-'), SHARED_ACTION_GENERATION, session_id)
    action = AppAiPendingAction
    mapping = AppAiBotConversation
    bot = AppAiBot
    conversation = None
    parent_type = None
    # A portal attachment replaces a waiting card without changing its action type.
    for _ in range(8):
        with app_session() as db:
            row = db.execute(
                select(action.conversation_id, action.message_id, action.action_type, action.status, action.result_json,
                       action.run_id, action.database_id, action.expires_at, bot.slug, bot.surface, bot.required_permission)
                .join(mapping, mapping.conversation_id == action.conversation_id)
                .join(bot, bot.id == mapping.bot_id)
                .where(action.id == action_id, action.requester_user_id == user_id, mapping.user_id == user_id,
                       action.message_id.is_not(None), bot.slug == MAIN_ASSISTANT_BOT_SLUG, bot.is_enabled.is_(True))
            ).one_or_none()
            if row is None or not bot_access_without_grant(db.get(AppUser, user_id), row):
                return None
        if _CARD_DRAFTS.get(row.action_type) not in enabled_tools:
            return None
        if row.action_type in cards.INVENTORY_ACTION_TYPES and (not database_id or row.database_id != database_id):
            return None
        if conversation is None:
            if not row.run_id.startswith(prefix):
                return None
        elif (row.conversation_id != conversation or row.action_type != parent_type
              or not row.run_id.startswith((prefix, attached))
              or (parent_type == cards.ACTION_OFFICE_MAIL_REPLY and not row.run_id.startswith(attached))):
            return None
        if (row.conversation_id, row.message_id) not in _visible_messages(user_id, [row.message_id]):
            return None
        result = cards._json_loads(row.result_json, {})
        if not isinstance(result, dict):
            return None
        status = row.status
        if status == cards.ACTION_STATUS_CANCELLED and result.get('superseded_by'):
            if (row.action_type not in (cards.ACTION_OFFICE_MAIL_SEND, cards.ACTION_OFFICE_MAIL_REPLY, *cards.TASK_DOCUMENT_ACTIONS)
                    or not isinstance(result['superseded_by'], str)
                    or (row.action_type == cards.ACTION_OFFICE_MAIL_REPLY and parent_type is not None)):
                return None
            parent_type = row.action_type
            conversation = row.conversation_id
            action_id = result['superseded_by']
            continue
        if status == cards.ACTION_STATUS_PENDING and row.expires_at is not None:
            expiry = row.expires_at if row.expires_at.tzinfo else row.expires_at.replace(tzinfo=timezone.utc)
            if expiry <= cards._utc_now():
                status = cards.ACTION_STATUS_EXPIRED
        if (result.get('send_outcome') == 'unknown' or result.get('outcome') == 'unknown'
                or status == cards.ACTION_STATUS_CONFIRMED and (result.get('success') is not True
                    or row.action_type in cards.OFFICE_MAIL_ACTIONS and result.get('ok') is not True)):
            status = 'unknown'
        data = {'action_type': row.action_type, 'status': status, 'success': status == cards.ACTION_STATUS_CONFIRMED}
        if include_resolved_id and data['success']:
            data['resolved_id'] = action_id
        if status == cards.ACTION_STATUS_PENDING and row.action_type == cards.ACTION_OFFICE_MAIL_SEND:
            # Per-version correction locator for exactly this pending new letter:
            # the urlsafe entropy suffix of its scoped run id. It correlates one
            # explicit edit with one exact server re-read — never authorization.
            run = str(row.run_id or '')
            suffix = run[-16:]
            if run[:-16] in (prefix, attached) and re.fullmatch(r'[A-Za-z0-9_-]{16}', suffix):
                data['edit_ref'] = suffix
        task_id = result.get('task_id')
        task_result = row.action_type.startswith('office.task.') or row.action_type == cards.ACTION_HELPDESK_REQUEST_CREATE
        if (data['success'] and 'office.tasks.get' in enabled_tools and task_result
                and isinstance(task_id, str) and 0 < len(task_id) <= 80):
            data['task_id'] = task_id
        return data
    return None


def resolve_shared_mail_edit_target(*, user_id: int, conversation_id: str, session_id: str, edit_ref: str) -> dict | None:
    """Server-side re-read of the one pending new-letter card an edit_ref points at.

    Exactly the parameterized ORM shape: same employee, same conversation, run id in
    the two exact tab-correlated prefixes ending at this edit_ref, pending and
    unexpired, already attached to a visible message. Anything else — zero rows,
    ambiguity, a stale or foreign ref — is None, never a guess."""
    if not isinstance(edit_ref, str) or re.fullmatch(r"[A-Za-z0-9_-]{16}", edit_ref) is None:
        return None
    prefix = shared_action_run_prefix(session_id)
    attached = desktop_run_prefix(cards.DESKTOP_MAIL_RUN_PREFIX.rstrip('-'), SHARED_ACTION_GENERATION, session_id)
    action = AppAiPendingAction
    with app_session() as db:
        rows = db.execute(select(action.id, action.run_id, action.message_id, action.payload_json).where(
            action.requester_user_id == user_id, action.conversation_id == conversation_id,
            action.run_id.in_([prefix + edit_ref, attached + edit_ref]),
            action.action_type == cards.ACTION_OFFICE_MAIL_SEND, action.status == cards.ACTION_STATUS_PENDING,
            action.expires_at > cards._utc_now(), action.message_id.is_not(None)).limit(2)).all()
    if len(rows) != 1:
        return None
    row = rows[0]
    if (str(conversation_id), str(row.message_id)) not in _visible_messages(user_id, [row.message_id]):
        return None
    payload = cards._json_loads(row.payload_json, {})
    if not isinstance(payload, dict):
        return None
    return {"id": row.id, "run_id": row.run_id, "message_id": row.message_id, "payload": payload}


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
