"""Portal-visible conversation surface for MCP-initiated action drafts (ACT phase 1).

The MCP ACT contract blocker 1: ``AppAiPendingAction`` requires a real
``conversation_id``/``run_id``; a synthetic MCP conversation would produce orphan cards
the user can never see or confirm. This module materializes every MCP-initiated draft in
the user's real main-assistant conversation: the same surface service creates (or
reuses) the conversation, posts the bot message carrying the draft summary and attaches
the pending-action card to that message, so the portal confirmation flow works
unchanged — portal-only confirm, no MCP confirm.

Ordering contract: the caller verifies the surface (conversation + bot user) *before*
creating the draft; materialization happens after creation. If materialization fails,
the caller cancels the orphaned draft best-effort — the card expiry backstop bounds the
residual risk. Retried materialization is idempotent: dedupe returns the same card with
the same run_id, and the chat layer dedupes the stable ``client_message_id``.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import logging
import mimetypes
from typing import Any
from uuid import uuid4

from backend.ai_chat.action_cards import (
    ACTION_OFFICE_MAIL_FORWARD, ACTION_OFFICE_MAIL_REPLY, ACTION_OFFICE_MAIL_SEND, DESKTOP_MAIL_RUN_PREFIX,
    _build_upload_file, _load_checked_saved_document, _require_permission, _set_expired_if_needed,
    attach_run_actions_to_message, build_office_mail_draft,
)
from backend.ai_chat.document_history import document_scope, pin_documents
from backend.ai_chat.desktop_scope import SHARED_ACTION_GENERATION, desktop_run_id, desktop_run_prefix
from backend.assistant_gateway.grants import shared_actions_enabled
from backend.ai_chat.mail_forward import forward_identity, pin_forward_files
from backend.ai_chat.mail_reply import mail_content_digest, mail_source_ref, reply_source, reply_targets
from backend.ai_chat.schemas import DesktopMailDraftRequest
from backend.ai_chat.tools.office import coerce_mail_recipients
from backend.appdb.db import app_session
from backend.appdb.models import AppAiBot, AppAiPendingAction
from backend.services.mail_service import mail_service

logger = logging.getLogger(__name__)


def _normalize_text(value: Any) -> str:
    return str(value or "").strip()


def ensure_act_surface(*, user_id: int) -> dict[str, Any]:
    """Find-or-create the user's main-assistant conversation and ensure the bot user.

    Returns {"conversation_id", "bot_user_id", "bot_id"}. Raises LookupError/
    PermissionError when the user cannot use the assistant — in that case no draft
    may be created because no visible surface would exist for it.
    """
    from backend.ai_chat.service import ai_chat_service

    bot = ai_chat_service.ensure_default_bot()
    bot_id = _normalize_text(bot.get("id"))
    if not bot_id:
        raise LookupError("AI assistant surface is unavailable")
    summary = ai_chat_service.open_bot_conversation(bot_id=bot_id, current_user_id=int(user_id))
    conversation_id = _normalize_text(summary.get("id"))
    if not conversation_id:
        raise LookupError("AI assistant surface is unavailable")
    with app_session() as session:
        bot_row = session.get(AppAiBot, bot_id)
        if bot_row is None:
            raise LookupError("AI assistant surface is unavailable")
        bot_user_id = int(ai_chat_service._ensure_bot_user(session=session, bot=bot_row) or 0)
        if bot_user_id <= 0:
            raise LookupError("AI assistant surface is unavailable")
    return {"conversation_id": conversation_id, "bot_user_id": bot_user_id, "bot_id": bot_id}


def materialize_draft_card_message(
    *,
    bot_user_id: int,
    conversation_id: str,
    action_id: str,
    body: str,
) -> str:
    """Post the bot message for a freshly created draft and attach the card to it.

    Idempotent across retries: the pending action row carries the run_id the card was
    created with, and the stable ``client_message_id`` dedupes a repeated send in the
    chat layer. Returns the message id.
    """
    from backend.ai_chat.service import ai_chat_service
    from backend.chat.service import chat_service

    with app_session() as session:
        row = session.get(AppAiPendingAction, _normalize_text(action_id))
        if row is None:
            raise LookupError("Pending action not found")
        run_id = _normalize_text(row.run_id)
        existing_message_id = _normalize_text(row.message_id)
    if existing_message_id:
        return existing_message_id
    message = chat_service.send_message(
        current_user_id=int(bot_user_id),
        conversation_id=_normalize_text(conversation_id),
        body=_normalize_text(body) or "Подготовлен черновик действия. Проверьте карточку и подтвердите выполнение.",
        client_message_id=f"mcp-act:{run_id}",
        defer_push_notifications=True,
    )
    message_id = _normalize_text(message.get("id"))
    if not message_id:
        raise LookupError("Surface message was not created")
    attach_run_actions_to_message(run_id=run_id, message_id=message_id)
    ai_chat_service._enqueue_message_side_effects_after_send(
        conversation_id=_normalize_text(conversation_id),
        message_id=message_id,
    )
    return message_id


def shared_replayed_card_matches(*, action_id: str, expected_prefix: str) -> bool:
    """Cross-tab dedupe-replay guard for shared-actions (v4) cards.

    The dedupe scope is the employee's single main-assistant conversation, so a
    repeated call from another tab — or a native login — can collide with a card
    this tab must never echo. Only a still-pending, already-materialized row of
    the exact same tab's shared run prefix may be replayed to the caller.
    """
    with app_session() as session:
        row = session.get(AppAiPendingAction, _normalize_text(action_id))
        if row is None:
            return False
        return (
            _normalize_text(row.run_id).startswith(_normalize_text(expected_prefix))
            and _normalize_text(row.status) == "pending"
            and bool(_normalize_text(row.message_id))
        )


def cancel_orphaned_draft(*, action_id: str, reason: str) -> None:
    """Best-effort cancellation when materialization failed after creation.

    A card that cannot be shown must not remain confirmable-invisible; cancelling keeps
    the audit trail (the row stays, with the reason in error_text) and the expiry
    backstop covers any failure of even this compensating write.
    """
    from datetime import datetime, timezone

    try:
        with app_session() as session:
            row = session.get(AppAiPendingAction, _normalize_text(action_id))
            if row is None or row.status != "pending" or row.message_id:
                return
            row.status = "cancelled"
            row.error_text = f"surface materialization failed: {_normalize_text(reason)[:300]}"
            row.updated_at = datetime.now(timezone.utc)
    except Exception:
        logger.exception("act_surface_cancel_orphan_failed action_id=%s", _normalize_text(action_id)[:64])


class DesktopMailSourceUnavailable(Exception):
    """The selected mailbox, original message or pending draft cannot be used."""


def prepare_source_mail(*, user_id: int, request: DesktopMailDraftRequest, expected_ref: str | None = None) -> dict:
    """Open and pin the original for a server-owned reply/forward draft.

    Shared preparation of the desktop host and the shared-actions tool path: same
    fresh read, same validation, same payload. Never sends anything.
    """
    lookup = dict(user_id=user_id, mailbox_id=request.mailbox_id, message_id=request.message_id)
    try:
        message = mail_service.get_message(**lookup, fresh=True)
    except Exception as exc:
        raise DesktopMailSourceUnavailable("Не удалось открыть письмо. Выберите его заново.") from exc
    if (not isinstance(message, dict) or message.get("id") != request.message_id
            or message.get("mailbox_id") != request.mailbox_id):
        raise DesktopMailSourceUnavailable("Исходное письмо или почтовый ящик изменились.")

    if expected_ref is not None:
        if not hmac.compare_digest(expected_ref, mail_source_ref(user_id, request.opencode_session_id, message)):
            raise DesktopMailSourceUnavailable("Исходное письмо изменилось. Откройте его заново.")

    reply = request.kind == "reply"
    action_type = ACTION_OFFICE_MAIL_REPLY if reply else ACTION_OFFICE_MAIL_FORWARD
    context = (message.get("compose_context") or {}).get(request.kind) or {}
    if not isinstance(context, dict):
        raise DesktopMailSourceUnavailable("Не удалось прочитать сведения об исходном письме.")
    subject = _normalize_text(context.get("subject"))
    if not subject:
        subject = f"{'Re' if reply else 'Fwd'}: {_normalize_text(message.get('subject')) or 'Без темы'}"
    if len(subject) > 500 or "\r" in subject or "\n" in subject:
        raise DesktopMailSourceUnavailable("Проверьте тему исходного письма в почте.")
    payload = dict(mailbox_id=request.mailbox_id, body=request.body, is_html=False, subject=subject)
    if reply:
        if not isinstance(context.get("to"), list) or not 1 <= len(context["to"]) <= 50:
            raise DesktopMailSourceUnavailable("У исходного письма нет проверенного адреса для ответа.")
        source = reply_source(message)
        if expected_ref is not None:
            source["content_sha256"] = mail_content_digest(message)
        recipients = reply_targets(source)
        try:
            # The normalizer can split composite addresses or strip surrounding prose.
            # A server-selected reply must not acquire or lose recipients that way.
            if coerce_mail_recipients(recipients) != recipients:
                raise ValueError
        except ValueError as exc:
            raise DesktopMailSourceUnavailable("Проверьте адрес для ответа в почте.") from exc
        payload.update(to=recipients, reply_to_message_id=request.message_id)
    else:
        try:
            source = pin_forward_files(
                mail=mail_service, lookup=lookup, message=message, source=forward_identity(message),
                comment=request.body, include_files=request.include_attachments, require_files=request.include_attachments,
            )
        except ValueError as exc:
            raise DesktopMailSourceUnavailable(str(exc)) from exc
        payload.update(to=[str(request.recipient)], forward_message_id=request.message_id)


    return dict(action_type=action_type, payload=payload, pin_delivery=True,
                reply_source_pin=source if reply else None, forward_source_pin=None if reply else source)


def prepare_desktop_mail_draft(*, user_id: int, generation: int, request: DesktopMailDraftRequest) -> dict:
    """Prepare, but never send, the reply or forward selected in the HUB host."""
    prepared = prepare_source_mail(user_id=user_id, request=request)
    reply = request.kind == "reply"
    action_type = prepared["action_type"]
    surface = ensure_act_surface(user_id=user_id)
    kind = DESKTOP_MAIL_RUN_PREFIX.rstrip("-")
    prefix = desktop_run_prefix(kind, generation, request.opencode_session_id)
    card = build_office_mail_draft(
        conversation_id=surface["conversation_id"], run_id=desktop_run_id(kind, generation, request.opencode_session_id),
        requester_user_id=user_id, **prepared,
    )
    if card.get("dedupe_replayed"):
        # Dedupe spans the conversation. Never rebind or cancel a card from a different login.
        with app_session() as session:
            row = session.get(AppAiPendingAction, card["id"])
            if not row or not _normalize_text(row.run_id).startswith(prefix) or row.status != "pending" or not row.message_id:
                raise DesktopMailSourceUnavailable("Такой черновик уже подготовлен. Проверьте чат ассистента.")
            message_id = row.message_id
    else:
        try:
            message_id = materialize_draft_card_message(
                bot_user_id=surface["bot_user_id"], conversation_id=surface["conversation_id"], action_id=card["id"],
                body="Проверьте ответ на письмо." if reply else "Проверьте пересылку письма.",
            )
        except Exception:
            cancel_orphaned_draft(action_id=card["id"], reason="desktop_mail_materialization_failed")
            raise
    return {"id": card["id"], "status": card["status"], "conversation_id": surface["conversation_id"],
            "message_id": message_id, "action_type": action_type}


def _prepare_pinned_saved_document_draft(
    *,
    current_user: Any,
    file_id: str,
    sha256: str,
    permissions: tuple[str, ...],
    run_id_prefix: str,
    build_card: Any,
    surface_body: str,
) -> dict[str, Any]:
    """Shared preparation pipeline for the portal-only saved-document draft flows.

    Order is contractual: permission gate first, then the server-owned file
    verification under the owner (raises SavedDocumentUnavailableError before any
    row exists when the file is not ready, was replaced or is unreadable), then the
    assistant surface, then the draft creation via the caller-supplied builder and
    the card materialization with the orphan-cancellation backstop. Nothing is ever
    delivered here: delivery requires the explicit portal confirmation.
    """
    from backend.ai_chat.action_cards import _load_checked_saved_document, _require_permission

    user_id = int(getattr(current_user, "id", 0) or 0)
    for permission in permissions:
        _require_permission(current_user, permission)
    # Server-owned verification: the trusted name, storage revision, size and exact
    # bytes come from the owner-scoped download pipeline; the client supplied only
    # an identity and a digest.
    _trusted_name, _checked_bytes, ref = _load_checked_saved_document(
        current_user=current_user,
        ref={"file_id": file_id, "sha256": sha256},
    )
    surface = ensure_act_surface(user_id=user_id)
    card = build_card(surface=surface, ref=ref, run_id=f"{run_id_prefix}-{uuid4().hex}")
    try:
        message_id = materialize_draft_card_message(
            bot_user_id=int(surface["bot_user_id"]),
            conversation_id=surface["conversation_id"],
            action_id=card["id"],
            body=surface_body,
        )
    except Exception as exc:
        cancel_orphaned_draft(action_id=str(card.get("id") or ""), reason=str(exc))
        raise
    return {
        "id": str(card.get("id") or ""),
        "status": str(card.get("status") or "pending"),
        "conversation_id": str(surface["conversation_id"]),
        "message_id": str(message_id),
    }


def prepare_saved_document_mail_draft(*, current_user: Any, request: Any) -> dict[str, Any]:
    """Portal-only draft of a mail carrying a verified saved-document copy."""
    from backend.ai_chat.action_cards import ACTION_OFFICE_MAIL_SEND
    from backend.services.authorization_service import PERM_MAIL_ACCESS, PERM_MY_FILES_READ

    user_id = int(getattr(current_user, "id", 0) or 0)

    def build(*, surface: dict, ref: dict, run_id: str) -> dict:
        return build_office_mail_draft(
            action_type=ACTION_OFFICE_MAIL_SEND,
            conversation_id=surface["conversation_id"],
            run_id=run_id,
            requester_user_id=user_id,
            payload={
                "to": [str(request.to)],
                "subject": request.subject,
                "body": request.body,
                "is_html": False,
            },
            saved_document=ref,
        )

    return _prepare_pinned_saved_document_draft(
        current_user=current_user,
        file_id=request.file_id,
        sha256=request.sha256,
        permissions=(PERM_MAIL_ACCESS, PERM_MY_FILES_READ),
        run_id_prefix="docmail",
        build_card=build,
        surface_body="Подготовлен черновик письма с сохранённым документом. Проверьте карточку и подтвердите отправку.",
    )


def prepare_saved_document_chat_draft(*, current_user: Any, request: Any) -> dict[str, Any]:
    """Portal-only draft of a Hub chat message carrying a verified saved-document copy.

    The target is validated server-side before anything is created: exact id match,
    direct/group kind only, live membership plus the group posting/files ACL. The
    conversation title in the card comes from the server, never from the client.
    """
    from backend.ai_chat.action_cards import build_chat_message_draft
    from backend.chat.service import chat_service
    from backend.services.authorization_service import PERM_CHAT_READ, PERM_CHAT_WRITE, PERM_MY_FILES_READ

    user_id = int(getattr(current_user, "id", 0) or 0)
    target_id = str(request.conversation_id or "").strip()
    # Raises PermissionError/LookupError for a missing conversation or a nonmember —
    # before any draft row exists.
    summary = chat_service.get_conversation_summary(
        current_user_id=user_id,
        conversation_id=target_id,
    )
    if str(summary.get("id") or "").strip() != target_id:
        raise LookupError("Conversation is not resolved")
    kind = str(summary.get("kind") or "").strip().lower()
    if kind not in {"direct", "group"}:
        raise ValueError("Saved-document chat drafts support direct and group conversations only")
    chat_service.enforce_file_posting_allowed(
        current_user_id=user_id,
        conversation_id=target_id,
    )
    server_title = str(summary.get("title") or "").strip() or target_id

    def build(*, surface: dict, ref: dict, run_id: str) -> dict:
        return build_chat_message_draft(
            conversation_id=surface["conversation_id"],
            run_id=run_id,
            requester_user_id=user_id,
            payload={
                "text": request.text,
                "conversation_id": target_id,
                "target_label": server_title,
            },
            saved_document=ref,
        )

    return _prepare_pinned_saved_document_draft(
        current_user=current_user,
        file_id=request.file_id,
        sha256=request.sha256,
        permissions=(PERM_CHAT_READ, PERM_CHAT_WRITE, PERM_MY_FILES_READ),
        run_id_prefix="docchat",
        build_card=build,
        surface_body="Подготовлен черновик сообщения с сохранённым документом. Проверьте карточку и подтвердите отправку.",
    )


def prepare_shared_document_message(*, current_user: Any, request: Any) -> dict[str, Any]:
    """Explicit employee publishing of one verified My Files document into the
    assistant conversation history — the only way a document enters the shared
    scope besides an ordinary chat upload. Visible consent: the file becomes a
    permanent chat copy posted as the current user; no AI run is scheduled.
    """
    from backend.chat.service import chat_service
    from backend.services.authorization_service import PERM_CHAT_WRITE, PERM_MY_FILES_READ

    user_id = int(getattr(current_user, "id", 0) or 0)
    _require_permission(current_user, PERM_CHAT_WRITE)
    _require_permission(current_user, PERM_MY_FILES_READ)
    surface = ensure_act_surface(user_id=user_id)
    conversation_id = _normalize_text(surface["conversation_id"])
    # The share target is contractual: exactly the user's own corp-assistant
    # conversation, validated through the same server-owned scope the selectors use.
    document_scope(user_id, conversation_id, upload=True)
    chat_service.enforce_file_posting_allowed(current_user_id=user_id, conversation_id=conversation_id)
    trusted_name, checked, _ref = _load_checked_saved_document(
        current_user=current_user,
        ref={"file_id": request.file_id, "sha256": request.sha256},
    )
    upload = _build_upload_file(
        file_name=trusted_name,
        content_type=mimetypes.guess_type(trusted_name)[0] or "application/octet-stream",
        payload=checked,
    )
    client_key = hashlib.sha256(f"{request.file_id}:{request.sha256.lower()}".encode("utf-8")).hexdigest()
    try:
        message = chat_service.send_files(
            current_user_id=user_id,
            conversation_id=conversation_id,
            body="",
            uploads=[upload],
            client_message_id=f"shared-doc:{client_key}",
            defer_push_notifications=True,
        )
    finally:
        upload.file.close()
    message_id = _normalize_text(message.get("id"))
    if not message_id:
        raise LookupError("Shared document message was not created")
    try:
        from backend.ai_chat.service import ai_chat_service

        ai_chat_service._enqueue_message_side_effects_after_send(
            conversation_id=conversation_id,
            message_id=message_id,
            message=message,
        )
    except Exception:
        logger.error("shared_document_side_effects_enqueue_failed conversation_id=%s", conversation_id)
    return {"conversation_id": conversation_id, "message_id": message_id}


def prepare_history_documents_update(*, current_user: Any, generation: int | None, action_id: str, request: Any) -> dict[str, Any]:
    """Portal-only attach/remove of shared-history documents on a waiting or bound
    history draft. Mirrors the desktop attach contract: never edits in place — a NEW
    immutable card supersedes the target through the transactional replacement CAS,
    so no stale preview can ever be confirmed into a send. An explicit empty id list
    returns the card to waiting; it never makes an empty send possible.
    """
    from backend.ai_chat.access import require_conversation_access
    from backend.services.authorization_service import PERM_CHAT_AI_SANDBOX, PERM_CHAT_READ

    user_id = int(getattr(current_user, "id", 0) or 0)
    normalized_action_id = _normalize_text(action_id)
    if not normalized_action_id:
        raise DesktopMailSourceUnavailable("Черновик недоступен. Обновите карточку.")

    with app_session() as session:
        row = session.get(AppAiPendingAction, normalized_action_id)
        if row is None:
            raise LookupError("Action was not found")
        if int(row.requester_user_id or 0) != user_id:
            raise PermissionError("Only the action initiator can change the documents")
        if _set_expired_if_needed(row):
            session.flush()
        payload = json.loads(row.payload_json or "{}") if row.payload_json else {}
        if not isinstance(payload, dict):
            payload = {}
        scope = _normalize_text(payload.get("attachment_scope"))
        invalid = (
            row.action_type != ACTION_OFFICE_MAIL_SEND
            or not _normalize_text(row.message_id)
            or row.status != "pending"
            or not isinstance(payload.get("history_documents"), list)
            or payload.get("pin_delivery") is not True
            or scope not in {"shared"} and not scope.startswith("mcpact-")
        )
        if invalid:
            raise DesktopMailSourceUnavailable("Черновик уже отправлен, заменён, истёк или недоступен. Обновите карточку.")
        mcp_scoped = scope != "shared"
        if mcp_scoped:
            # A scoped MCP card may only change inside its exact OpenCode tab scope:
            # the binding proves the current HUB session owns that tab, and the
            # structured-mail flag plus sandbox capability must still be in effect.
            if generation is None or not _normalize_text(getattr(request, "opencode_session_id", None)):
                raise PermissionError("Действие недоступно.")
            from backend.assistant_gateway.mcp import _act_mail_send_draft_enabled

            if not _act_mail_send_draft_enabled():
                raise PermissionError("Подготовка писем в Desktop отключена.")
            _require_permission(current_user, PERM_CHAT_AI_SANDBOX)
            _require_permission(current_user, PERM_CHAT_READ)
            prefix = desktop_run_prefix("mcpact", generation, request.opencode_session_id)
            shared_prefix = desktop_run_prefix("mcpact", SHARED_ACTION_GENERATION, request.opencode_session_id)
            run_id_text = _normalize_text(row.run_id)
            # The shared-actions correlation tag is a valid alternative only while the
            # operator gate and the permission triplet are still effective; generation
            # zero is retained on the replacement card below exactly in that case.
            shared_scoped = (
                run_id_text.startswith(shared_prefix)
                and payload.get("attachment_scope") == shared_prefix
                and shared_actions_enabled(getattr(current_user, "permissions", None))
            )
            if not shared_scoped and (not run_id_text.startswith(prefix) or payload.get("attachment_scope") != prefix):
                raise DesktopMailSourceUnavailable("Черновик уже отправлен, заменён, истёк или недоступен. Обновите карточку.")
        conversation_id = _normalize_text(row.conversation_id)
        require_conversation_access(conversation_id, user_id, db=session, lock=True, require_mapping=True)
        original_preview = json.loads(row.preview_json or "{}") if row.preview_json else {}

    # Resolution and byte verification run outside any app transaction: every id
    # must still live in this exact conversation, and the pins freeze the verified
    # content. Failure here is a deterministic conflict, never a partial selection.
    attachment_ids = list(getattr(request, "attachment_ids", []) or [])
    try:
        if attachment_ids:
            pins, _files = pin_documents(user_id, conversation_id, attachment_ids)
        else:
            pins = []
    except (ValueError, LookupError, PermissionError) as exc:
        raise DesktopMailSourceUnavailable("Документы недоступны или изменились. Обновите карточку.") from exc

    surface = ensure_act_surface(user_id=user_id)
    if _normalize_text(surface["conversation_id"]) != conversation_id:
        raise DesktopMailSourceUnavailable("Черновик недоступен в текущем чате ассистента.")

    new_payload = {key: payload[key] for key in ("to", "cc", "bcc", "subject", "body", "mailbox_id", "is_html") if key in payload}
    new_payload["replace_action_id"] = normalized_action_id
    original_review: dict[str, Any] = {}
    if isinstance(original_preview, dict):
        warnings = [str(item) for item in list(original_preview.get("warnings") or []) if str(item or "").strip()]
        if warnings:
            original_review["warnings"] = warnings
        review_part = original_preview.get("review") if isinstance(original_preview.get("review"), dict) else {}
        anchor = _normalize_text((review_part or {}).get("recipient_anchor"))
        if anchor:
            original_review["recipient_anchor"] = anchor
    if mcp_scoped:
        run_id = desktop_run_id(
            "mcpact",
            SHARED_ACTION_GENERATION if shared_scoped else generation,
            request.opencode_session_id,
        )
    else:
        run_id = f"dochist-{uuid4().hex}"
    try:
        card = build_office_mail_draft(
            action_type=ACTION_OFFICE_MAIL_SEND,
            conversation_id=conversation_id,
            run_id=run_id,
            requester_user_id=user_id,
            payload=new_payload,
            pin_delivery=True,
            review=original_review or None,
            history_documents=pins,
            history_parent_id=normalized_action_id,
        )
    except ValueError as exc:
        raise DesktopMailSourceUnavailable("Черновик уже отправлен, заменён, истёк или недоступен. Обновите карточку.") from exc
    try:
        message_id = materialize_draft_card_message(
            bot_user_id=int(surface["bot_user_id"]),
            conversation_id=conversation_id,
            action_id=card["id"],
            body="Проверьте черновик письма с вложением." if pins else "Выберите документы из истории чата для письма.",
        )
    except Exception:
        cancel_orphaned_draft(action_id=card["id"], reason="history_documents_materialization_failed")
        raise
    return {"id": card["id"], "status": card["status"], "conversation_id": conversation_id,
            "message_id": message_id, "action_type": ACTION_OFFICE_MAIL_SEND}


def prepare_desktop_mail_attachment(*, current_user: Any, generation: int, action_id: str, request: Any) -> dict[str, Any]:
    """Portal-only attach of one verified saved document to a waiting structured mail draft.

    Never edits the waiting card in place: a NEW immutable card carrying the checked
    file pin supersedes it through the transactional replacement CAS, so no stale
    preview can ever be confirmed into a send. Nothing is delivered here — delivery
    still requires the explicit portal confirmation of the new card.
    """
    from backend.ai_chat.access import require_conversation_access
    from backend.ai_chat import action_cards as cards
    from backend.ai_chat.draft_documents import task_document_preview
    from backend.assistant_gateway.mcp import _act_draft_enabled, _act_mail_send_draft_enabled
    from backend.ai_chat.action_cards import SAVED_DOCUMENT_MAX_BYTES, _load_checked_saved_document, _set_expired_if_needed

    user_id = int(getattr(current_user, "id", 0) or 0)
    normalized_action_id = _normalize_text(action_id)
    if not normalized_action_id:
        raise DesktopMailSourceUnavailable("Черновик недоступен. Обновите карточку.")
    prefix = desktop_run_prefix("mcpact", generation, request.opencode_session_id)
    shared_prefix = desktop_run_prefix("mcpact", SHARED_ACTION_GENERATION, request.opencode_session_id)

    with app_session() as session:
        row = session.get(AppAiPendingAction, normalized_action_id)
        if row is None:
            raise LookupError("Action was not found")
        if int(row.requester_user_id or 0) != user_id:
            raise PermissionError("Only the action initiator can attach the document")
        if _set_expired_if_needed(row):
            session.flush()
        payload = json.loads(row.payload_json or "{}") if row.payload_json else {}
        if not isinstance(payload, dict):
            payload = {}
        run_id_text = _normalize_text(row.run_id)
        # Same shared-actions alternative as the history lookup: generation zero is a
        # correlation tag valid only while the operator gate and the permission
        # triplet are effective, and the replacement retains it below.
        shared_scoped = (
            run_id_text.startswith(shared_prefix)
            and payload.get("attachment_scope") == shared_prefix
            and shared_actions_enabled(getattr(current_user, "permissions", None))
        )
        login_scoped = run_id_text.startswith(prefix) and payload.get("attachment_scope") == prefix
        action_type = row.action_type
        task = action_type in cards.TASK_DOCUMENT_ACTIONS
        if task:
            if not _act_draft_enabled():
                raise PermissionError("Action unavailable")
            if action_type == cards.ACTION_OFFICE_TASK_CREATE:
                cards._require_permission(current_user, cards.PERM_TASKS_READ)
                cards._require_any_permission(current_user, (cards.PERM_TASKS_CREATE, cards.PERM_TASKS_WRITE))
        else:
            cards._require_permission(current_user, cards.PERM_MAIL_ACCESS)
            if not _act_mail_send_draft_enabled():
                raise PermissionError("Mail unavailable")
        reply = action_type == ACTION_OFFICE_MAIL_REPLY
        invalid = (
            (not task and action_type != ACTION_OFFICE_MAIL_SEND and not (reply and shared_scoped))
            or not _normalize_text(row.message_id)
            or row.status != "pending"
            or not (shared_scoped or login_scoped)
            or (not task and payload.get("pin_delivery") is not True)
            or "mail_document" in payload
            or payload.get("requires_attachment") is not True
            or isinstance(payload.get("history_documents"), list)
            or isinstance(payload.get("saved_document"), dict) and _normalize_text((payload.get("saved_document") or {}).get("file_id"))
            or list(payload.get("attachment_refs") or [])
            or list(payload.get("generated_file_specs") or [])
        )
        if invalid:
            raise DesktopMailSourceUnavailable("Черновик уже отправлен, заменён, истёк или недоступен. Обновите карточку.")
        conversation_id = _normalize_text(row.conversation_id)
        # Portal visibility is part of the contract: the card must sit in the
        # requester's mapped assistant conversation, exactly like its confirmation.
        require_conversation_access(conversation_id, user_id, db=session, lock=True, require_mapping=True)
        original_preview = json.loads(row.preview_json or "{}") if row.preview_json else {}

    pins = [
        request.model_dump(include={"file_id", "sha256"}),
        *(item.model_dump() for item in request.additional_documents),
    ]
    required_count = payload.get("required_attachment_count")
    if required_count not in (None, len(pins)) or len({item["file_id"] for item in pins}) != len(pins):
        raise DesktopMailSourceUnavailable("Прикрепите все запрошенные файлы одним набором. Обновите карточку.")

    # Owner/hash/blob verification is file IO: it runs outside any app transaction.
    refs = [
        _load_checked_saved_document(current_user=current_user, ref=item)[2]
        for item in pins
    ]
    if len({item["file_name"].casefold() for item in refs}) != len(refs):
        raise DesktopMailSourceUnavailable("Выберите файлы с разными именами.")
    if sum(item["size"] for item in refs) > SAVED_DOCUMENT_MAX_BYTES:
        raise DesktopMailSourceUnavailable("Суммарный размер вложений превышает ограничение.")

    surface = ensure_act_surface(user_id=user_id)
    if _normalize_text(surface["conversation_id"]) != conversation_id:
        raise DesktopMailSourceUnavailable("Черновик недоступен в текущем чате ассистента.")

    # Allowlist copy: exactly the employee-visible letter fields travel onto the new
    # card — every server-owned key (pins, review, scopes, replace bookkeeping) is
    # re-established by the builder or dropped, never inherited from the old payload.
    new_payload = {key: payload[key] for key in ("to", "cc", "bcc", "subject", "body", "mailbox_id", "is_html") if key in payload}
    new_payload["replace_action_id"] = normalized_action_id
    source = None
    if reply:
        # Retain exactly the original pinned by the initial read, never rebase
        # against a changed email during attachment. Confirmation reads it fresh.
        source = payload.get("reply_source")
        if not isinstance(source, dict):
            raise DesktopMailSourceUnavailable("Откройте исходное письмо заново.")
        new_payload["reply_to_message_id"] = payload.get("reply_to_message_id")
    original_review: dict[str, Any] = {}
    if isinstance(original_preview, dict):
        warnings = [str(item) for item in list(original_preview.get("warnings") or []) if str(item or "").strip()]
        if warnings:
            original_review["warnings"] = warnings
        review_part = original_preview.get("review") if isinstance(original_preview.get("review"), dict) else {}
        anchor = _normalize_text((review_part or {}).get("recipient_anchor"))
        if anchor:
            original_review["recipient_anchor"] = anchor
    try:
        if task:
            # All action fields and the destination stay server-owned. Only the
            # verified documents change, on a fresh card with a single-winner CAS.
            bound = dict(payload)
            bound.pop("requires_attachment")
            bound.pop("required_attachment_count", None)
            bound.update(attachment_parent_id=normalized_action_id, saved_document=refs[0])
            if len(refs) > 1:
                bound["additional_documents"] = refs[1:]
            visible = original_preview["task"]
            visible.pop("requires_attachment", None)
            visible.pop("required_attachment_count", None)
            visible.update(task_document_preview(bound))
            card = cards.create_pending_action(
                action_type=action_type, conversation_id=conversation_id,
                run_id=desktop_run_id("mcpact", SHARED_ACTION_GENERATION if shared_scoped else generation,
                                      request.opencode_session_id),
                requester_user_id=user_id, database_id=None, payload=bound,
                preview=original_preview, replace_action_id=normalized_action_id,
            )
        else:
            card = build_office_mail_draft(
                action_type=action_type,
                reply_source_pin=source,
                attachment_turn=payload.get("attachment_turn") if reply else None,
                conversation_id=conversation_id,
                run_id=desktop_run_id(
                    DESKTOP_MAIL_RUN_PREFIX.rstrip("-"),
                    SHARED_ACTION_GENERATION if shared_scoped else generation,
                    request.opencode_session_id,
                ),
                requester_user_id=user_id,
                payload=new_payload,
                pin_delivery=True,
                helpdesk_mail=payload.get("helpdesk_mail") is True,
                saved_document=refs[0],
                additional_documents=refs[1:] or None,
                review=original_review or None,
                attachment_parent_id=normalized_action_id,
            )
    except ValueError as exc:
        # The replacement CAS is the single-winner mechanism for concurrent attach
        # attempts: the loser gets a conflict, never a second delivery path.
        raise DesktopMailSourceUnavailable("Черновик уже отправлен, заменён, истёк или недоступен. Обновите карточку.") from exc
    try:
        message_id = materialize_draft_card_message(
            bot_user_id=int(surface["bot_user_id"]),
            conversation_id=conversation_id,
            action_id=card["id"],
            body="Проверьте карточку с вложением." if task else "Проверьте черновик письма с вложением.",
        )
    except Exception:
        cancel_orphaned_draft(action_id=card["id"], reason="desktop_mail_attachment_materialization_failed")
        raise
    return {"id": card["id"], "status": card["status"], "conversation_id": conversation_id,
            "message_id": message_id, "action_type": action_type}
