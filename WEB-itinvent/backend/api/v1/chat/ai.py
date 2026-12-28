"""AI chat endpoints."""
from __future__ import annotations

import asyncio

from backend.api.v1.chat._shim import chat_api
from typing import Any

from fastapi import APIRouter, Body, Depends, HTTPException, Path, Query, Response
from fastapi.responses import JSONResponse

from backend.api.deps import ensure_user_permission, get_current_session_id, require_permission
from backend.ai_chat import desktop_templates
from backend.ai_chat.desktop_scope import OPENCODE_SESSION, SHARED_ACTION_GENERATION
from backend.assistant_gateway.grants import assistant_binding_id, assistant_session_generation, shared_actions_enabled
from backend.ai_chat.schemas import (
    ActionDocumentsRequest,
    AiBotListResponse,
    AiConversationStatusResponse,
    AiConversationUpdateRequest,
    AiMemoryItemResponse,
    AiMemoryListResponse,
    AiMemorySettingsRequest,
    AiMemoryUpdateRequest,
    DesktopMailAttachmentRequest,
    DesktopMailDraftRequest,
    PendingActionPage,
    SavedDocumentChatDraftRequest,
    SavedDocumentMailDraftRequest,
    SavedDocumentPinRequest,
)
from backend.chat.schemas import ChatConversationSummary
from backend.models.auth import User
from backend.services.authorization_service import PERM_CHAT_AI_SANDBOX, PERM_CHAT_AI_USE, PERM_CHAT_READ, PERM_CHAT_WRITE, PERM_KB_READ, PERM_MAIL_ACCESS, PERM_MY_FILES_READ

router = APIRouter()


@router.get('/ai/conversations/{conversation_id}/access')
async def get_ai_conversation_access(conversation_id: str,
                                     current_user: User = Depends(require_permission(PERM_CHAT_READ))):
    from backend.ai_chat.access import conversation_access
    try:
        return await chat_api()._run_chat_call(conversation_access,
            conversation_id=conversation_id, user_id=int(current_user.id))
    except Exception as exc:
        chat_api()._raise_chat_http_error(exc)


@router.post("/ai/conversations", response_model=ChatConversationSummary)
async def create_general_ai_conversation(
    current_user: User = Depends(require_permission(PERM_CHAT_AI_USE)),
):
    from backend.ai_chat.service import ai_chat_service

    try:
        conversation = await chat_api()._run_chat_call(
            ai_chat_service.create_general_conversation,
            current_user_id=int(current_user.id),
        )
        await chat_api()._publish_conversation_updated(
            conversation_id=conversation["id"],
            user_id=int(current_user.id),
            reason="ai_created",
        )
        return conversation
    except Exception as exc:
        chat_api()._raise_chat_http_error(exc)


@router.get("/ai/memory", response_model=AiMemoryListResponse)
async def get_ai_personal_memory(
    current_user: User = Depends(require_permission(PERM_CHAT_AI_USE)),
):
    from backend.ai_chat.service import ai_chat_service

    return await chat_api()._run_chat_call(
        ai_chat_service.list_personal_memory,
        current_user_id=int(current_user.id),
    )


@router.patch("/ai/memory/settings", response_model=AiMemoryListResponse)
async def update_ai_personal_memory_settings(
    payload: AiMemorySettingsRequest,
    current_user: User = Depends(require_permission(PERM_CHAT_AI_USE)),
):
    from backend.ai_chat.service import ai_chat_service

    return await chat_api()._run_chat_call(
        ai_chat_service.set_personal_memory_enabled,
        current_user_id=int(current_user.id),
        enabled=payload.enabled,
    )


@router.patch("/ai/memory/{memory_id}", response_model=AiMemoryItemResponse)
async def update_ai_personal_memory_item(
    memory_id: str,
    payload: AiMemoryUpdateRequest,
    current_user: User = Depends(require_permission(PERM_CHAT_AI_USE)),
):
    from backend.ai_chat.service import ai_chat_service

    try:
        return await chat_api()._run_chat_call(
            ai_chat_service.update_personal_memory,
            memory_id=memory_id,
            current_user_id=int(current_user.id),
            content=payload.content,
        )
    except Exception as exc:
        chat_api()._raise_chat_http_error(exc)


@router.delete("/ai/memory/{memory_id}")
async def delete_ai_personal_memory_item(
    memory_id: str,
    current_user: User = Depends(require_permission(PERM_CHAT_AI_USE)),
):
    from backend.ai_chat.service import ai_chat_service

    try:
        return await chat_api()._run_chat_call(
            ai_chat_service.delete_personal_memory,
            memory_id=memory_id,
            current_user_id=int(current_user.id),
        )
    except Exception as exc:
        chat_api()._raise_chat_http_error(exc)


@router.delete("/ai/memory")
async def clear_ai_personal_memory(
    current_user: User = Depends(require_permission(PERM_CHAT_AI_USE)),
):
    from backend.ai_chat.service import ai_chat_service

    return await chat_api()._run_chat_call(
        ai_chat_service.clear_personal_memory,
        current_user_id=int(current_user.id),
    )

@router.get("/ai/bots", response_model=AiBotListResponse)
async def list_ai_bots(
    current_user: User = Depends(require_permission(PERM_CHAT_AI_USE)),
):
    from backend.ai_chat.service import ai_chat_service

    return await chat_api()._run_chat_call(
        ai_chat_service.list_bots,
        current_user_id=int(current_user.id),
    )


@router.post("/ai/bots/{bot_id}/open", response_model=ChatConversationSummary)
async def open_ai_bot_conversation(
    bot_id: str,
    current_user: User = Depends(require_permission(PERM_CHAT_AI_USE)),
):
    from backend.ai_chat.service import ai_chat_service

    try:
        return await chat_api()._run_chat_call(
            ai_chat_service.open_bot_conversation,
            bot_id=bot_id,
            current_user_id=int(current_user.id),
        )
    except Exception as exc:
        chat_api()._raise_chat_http_error(exc)


@router.post("/ai/bots/{bot_id}/conversations", response_model=ChatConversationSummary)
async def create_ai_bot_conversation(
    bot_id: str,
    current_user: User = Depends(require_permission(PERM_CHAT_AI_USE)),
):
    from backend.ai_chat.service import ai_chat_service

    try:
        conversation = await chat_api()._run_chat_call(
            ai_chat_service.create_bot_conversation,
            bot_id=bot_id,
            current_user_id=int(current_user.id),
        )
        await chat_api()._publish_conversation_updated(
            conversation_id=conversation["id"],
            user_id=int(current_user.id),
            reason="ai_created",
        )
        return conversation
    except Exception as exc:
        chat_api()._raise_chat_http_error(exc)


@router.patch("/ai/conversations/{conversation_id}", response_model=ChatConversationSummary)
async def update_ai_conversation(
    conversation_id: str,
    payload: AiConversationUpdateRequest,
    current_user: User = Depends(require_permission(PERM_CHAT_AI_USE)),
):
    from backend.ai_chat.service import ai_chat_service

    try:
        conversation = await chat_api()._run_chat_call(
            ai_chat_service.rename_conversation,
            conversation_id=conversation_id,
            current_user_id=int(current_user.id),
            title=payload.title,
        )
        await chat_api()._publish_conversation_updated(
            conversation_id=conversation["id"],
            user_id=int(current_user.id),
            reason="ai_renamed",
        )
        return conversation
    except Exception as exc:
        chat_api()._raise_chat_http_error(exc)


@router.delete("/ai/conversations/{conversation_id}")
async def delete_ai_conversation(
    conversation_id: str,
    current_user: User = Depends(require_permission(PERM_CHAT_AI_USE)),
):
    from backend.ai_chat.service import ai_chat_service

    try:
        deleted = await chat_api()._run_chat_call(
            ai_chat_service.delete_conversation,
            conversation_id=conversation_id,
            current_user_id=int(current_user.id),
        )
        await chat_api()._publish_deleted_conversation(
            conversation_id=deleted["conversation_id"],
            member_user_ids=deleted["member_user_ids"],
            reason="ai_deleted",
        )
        return {"ok": True, "conversation_id": deleted["conversation_id"]}
    except Exception as exc:
        chat_api()._raise_chat_http_error(exc)


@router.post("/ai/conversations/{conversation_id}/stop", response_model=AiConversationStatusResponse)
async def stop_ai_conversation_run(
    conversation_id: str,
    current_user: User = Depends(require_permission(PERM_CHAT_AI_USE)),
):
    from backend.ai_chat.service import ai_chat_service

    try:
        return await chat_api()._run_chat_call(
            ai_chat_service.cancel_active_run,
            conversation_id=conversation_id,
            current_user_id=int(current_user.id),
        )
    except Exception as exc:
        chat_api()._raise_chat_http_error(exc)


@router.post("/ai/conversations/{conversation_id}/retry", response_model=AiConversationStatusResponse)
async def retry_ai_conversation_run(
    conversation_id: str,
    current_user: User = Depends(require_permission(PERM_CHAT_AI_USE)),
):
    from backend.ai_chat.service import ai_chat_service

    try:
        return await chat_api()._run_chat_call(
            ai_chat_service.retry_conversation_run,
            conversation_id=conversation_id,
            current_user_id=int(current_user.id),
        )
    except Exception as exc:
        chat_api()._raise_chat_http_error(exc)


@router.post("/ai/conversations/{conversation_id}/reset-context")
async def reset_ai_conversation_context(
    conversation_id: str,
    current_user: User = Depends(require_permission(PERM_CHAT_AI_USE)),
):
    from backend.ai_chat.service import ai_chat_service

    try:
        return await chat_api()._run_chat_call(
            ai_chat_service.reset_conversation_context,
            conversation_id=conversation_id,
            current_user_id=int(current_user.id),
        )
    except Exception as exc:
        chat_api()._raise_chat_http_error(exc)


@router.get("/conversations/{conversation_id}/ai-status", response_model=AiConversationStatusResponse)
async def get_conversation_ai_status(
    conversation_id: str,
    current_user: User = Depends(require_permission(PERM_CHAT_READ)),
):
    ensure_user_permission(current_user, PERM_CHAT_AI_USE)
    from backend.ai_chat.service import ai_chat_service

    try:
        return await chat_api()._run_chat_call(
            ai_chat_service.get_conversation_status,
            conversation_id=conversation_id,
            current_user_id=int(current_user.id),
        )
    except Exception as exc:
        chat_api()._raise_chat_http_error(exc)


def _after_choice_reply(card: dict[str, Any], current_user: User) -> None:
    """A pressed choice button posted the employee's reply: publish it and start the assistant run.

    Both steps are repeat-safe (the realtime client de-duplicates by message id, a run is queued per trigger
    message), so a double click does no harm.
    """
    if not isinstance(card, dict) or card.get("action_type") != "ai.choice.reply" or card.get("status") != "confirmed":
        return
    result = card.get("result") or {}
    message_id = str(result.get("message_id") or "").strip()
    conversation_id = str(result.get("conversation_id") or card.get("conversation_id") or "").strip()
    if not message_id or not conversation_id:
        return
    chat_api()._schedule_chat_background_task(
        chat_api()._publish_message_created_after_send(conversation_id=conversation_id, message_id=message_id),
        label="publish_choice_reply",
    )
    chat_api()._schedule_ai_run_for_message(
        current_user_id=int(current_user.id),
        conversation_id=conversation_id,
        message_id=message_id,
        conversation_kind="ai",
    )


def _publish_mail_card_update(card: dict[str, Any], current_user: User) -> None:
    from backend.ai_chat.action_cards import OFFICE_MAIL_ACTIONS

    if (not isinstance(card, dict) or card.get('action_type') not in OFFICE_MAIL_ACTIONS
            or not card.get('conversation_id') or not card.get('message_id')
            or not {PERM_CHAT_READ, PERM_MAIL_ACCESS}.issubset(current_user.permissions or ())):
        return
    # Only the initiator's other sessions need this update. The existing publisher
    # rechecks membership and serializes the persisted message, not the HTTP body.
    chat_api()._schedule_chat_background_task(
        chat_api()._publish_message_updated(
            conversation_id=card['conversation_id'], message_id=card['message_id'],
            member_user_ids=[int(current_user.id)], refresh_unread=False,
        ),
        label='publish_mail_card_update',
    )


@router.get("/ai/conversations/{conversation_id}/documents")
async def list_ai_conversation_documents(
    conversation_id: str,
    response: Response,
    before: str | None = Query(None, min_length=1, max_length=64),
    current_user: User = Depends(require_permission(PERM_CHAT_AI_USE)),
):
    """Paged shared-document history of the employee's own assistant conversation.

    Portal-only surface: the response carries row metadata for display and picking,
    never file bytes, and the scope is validated server-side on every call.
    """
    ensure_user_permission(current_user, PERM_CHAT_READ)
    from backend.ai_chat.document_history import document_rows

    response.headers["Cache-Control"] = "private, no-store"
    try:
        return await chat_api()._run_chat_read_call(
            document_rows, int(current_user.id), conversation_id, before=before or None,
        )
    except Exception as exc:
        chat_api()._raise_chat_http_error(exc)


@router.post("/ai/documents/share")
async def share_ai_document(
    request: SavedDocumentPinRequest,
    response: Response,
    current_user: User = Depends(require_permission(PERM_CHAT_AI_USE)),
):
    """Explicit employee publishing of one verified My Files document into the
    assistant conversation history. Not part of any model surface: visible consent,
    a permanent chat copy posted as the current user, and no AI run is scheduled.
    """
    ensure_user_permission(current_user, PERM_CHAT_READ)
    ensure_user_permission(current_user, PERM_CHAT_WRITE)
    ensure_user_permission(current_user, PERM_MY_FILES_READ)
    from backend.ai_chat.act_surface import prepare_shared_document_message
    from backend.ai_chat.action_cards import SavedDocumentUnavailableError

    response.headers["Cache-Control"] = "private, no-store"
    try:
        return await chat_api()._run_chat_call(
            prepare_shared_document_message,
            current_user=current_user,
            request=request,
        )
    except SavedDocumentUnavailableError as exc:
        raise HTTPException(
            status_code=409,
            detail="Файл ещё не готов, изменён или недоступен. Проверьте его в Моих файлах.",
        ) from exc
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail="Действие недоступно.") from exc
    except Exception as exc:
        chat_api()._raise_chat_http_error(exc)


@router.get("/ai/actions/{action_id}/mail-attachments/{index}", response_class=Response)
async def read_ai_mail_attachment(
    action_id: str = Path(..., min_length=1, max_length=64),
    index: int = Path(..., ge=0, le=4),
    current_user: User = Depends(require_permission(PERM_CHAT_AI_USE)),
):
    """Owner-only read of a pending mail card's primary file (0) or additional file (1–4)."""
    from backend.ai_chat.action_cards import SavedDocumentUnavailableError
    from backend.ai_chat.action_inbox import read_pending_mail_attachment

    ensure_user_permission(current_user, PERM_CHAT_READ)
    ensure_user_permission(current_user, PERM_MAIL_ACCESS)
    ensure_user_permission(current_user, PERM_MY_FILES_READ)
    headers = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}
    try:
        data = await chat_api()._run_chat_read_call(
            read_pending_mail_attachment, current_user=current_user, action_id=action_id, index=index,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail="Вложение недоступно.", headers=headers) from exc
    except SavedDocumentUnavailableError as exc:
        raise HTTPException(status_code=409, detail="Файл изменён или недоступен.", headers=headers) from exc
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail="Действие недоступно.", headers=headers) from exc
    return Response(data, media_type="application/octet-stream", headers={**headers, "Content-Disposition": "attachment"})


@router.post("/ai/actions/{action_id}/documents")
async def update_ai_action_documents(
    action_id: str,
    request: ActionDocumentsRequest,
    response: Response,
    current_user: User = Depends(require_permission(PERM_CHAT_AI_USE)),
    session_id: str | None = Depends(get_current_session_id),
):
    """Portal-only attach/remove of shared-history documents on a history draft.

    Nonempty ids pin the exact verified selection through a new superseding card;
    an explicit empty list returns the card to waiting — never an empty send. The
    original desktop attach-document route is neither reused nor altered.
    """
    ensure_user_permission(current_user, PERM_CHAT_READ)
    ensure_user_permission(current_user, PERM_MAIL_ACCESS)
    from backend.ai_chat.act_surface import DesktopMailSourceUnavailable, prepare_history_documents_update

    generation = None
    if request.binding_id:
        generation = _desktop_generation(current_user, session_id, request.binding_id)
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return await chat_api()._run_chat_call(
            prepare_history_documents_update,
            current_user=current_user, generation=generation, action_id=action_id, request=request,
        )
    except DesktopMailSourceUnavailable as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail="Действие недоступно.") from exc
    except Exception as exc:
        chat_api()._raise_chat_http_error(exc)


@router.post("/ai/actions/saved-document/mail-draft")
async def create_saved_document_mail_draft(
    request: SavedDocumentMailDraftRequest,
    current_user: User = Depends(require_permission(PERM_CHAT_AI_USE)),
):
    """Portal-only entry point: draft a mail carrying a verified saved-document copy.

    Not part of any MCP/tool surface — the model cannot invoke it, and the wire
    contract carries no filename, path or owner: the server re-reads everything
    under the requesting owner.
    """
    ensure_user_permission(current_user, PERM_MAIL_ACCESS)
    ensure_user_permission(current_user, PERM_MY_FILES_READ)
    from backend.ai_chat.act_surface import prepare_saved_document_mail_draft
    from backend.ai_chat.action_cards import SavedDocumentUnavailableError

    try:
        result = await chat_api()._run_chat_call(
            prepare_saved_document_mail_draft,
            current_user=current_user,
            request=request,
        )
        return {
            "id": result["id"],
            "status": result["status"],
            "conversation_id": result["conversation_id"],
            "message_id": result["message_id"],
        }
    except SavedDocumentUnavailableError:
        raise HTTPException(
            status_code=409,
            detail="Файл ещё не готов, изменён или недоступен. Проверьте его в Моих файлах.",
        )
    except Exception as exc:
        chat_api()._raise_chat_http_error(exc)


@router.post("/ai/actions/saved-document/chat-draft")
async def create_saved_document_chat_draft(
    request: SavedDocumentChatDraftRequest,
    current_user: User = Depends(require_permission(PERM_CHAT_AI_USE)),
):
    """Portal-only entry point: draft a Hub chat message carrying a verified
    saved-document copy. Same contract as the mail sibling — the model cannot
    invoke it, no filename/path/owner on the wire, and nothing is sent here:
    delivery requires the explicit portal confirmation of the card.
    """
    ensure_user_permission(current_user, PERM_CHAT_READ)
    ensure_user_permission(current_user, PERM_CHAT_WRITE)
    ensure_user_permission(current_user, PERM_MY_FILES_READ)
    from backend.ai_chat.act_surface import prepare_saved_document_chat_draft
    from backend.ai_chat.action_cards import SavedDocumentUnavailableError

    try:
        result = await chat_api()._run_chat_call(
            prepare_saved_document_chat_draft,
            current_user=current_user,
            request=request,
        )
        return {
            "id": result["id"],
            "status": result["status"],
            "conversation_id": result["conversation_id"],
            "message_id": result["message_id"],
        }
    except SavedDocumentUnavailableError:
        raise HTTPException(
            status_code=409,
            detail="Файл ещё не готов, изменён или недоступен. Проверьте его в Моих файлах.",
        )
    except Exception as exc:
        chat_api()._raise_chat_http_error(exc)


@router.get("/ai/actions/pending", response_model=PendingActionPage)
async def list_pending_ai_actions(
    response: Response,
    limit: int = Query(20, ge=1, le=50),
    cursor: str | None = Query(None, min_length=1, max_length=64),
    current_user: User = Depends(require_permission(PERM_CHAT_AI_USE)),
):
    ensure_user_permission(current_user, PERM_CHAT_READ)
    from backend.ai_chat.action_inbox import list_pending_action_links

    response.headers["Cache-Control"] = "private, no-store"
    try:
        return await chat_api()._run_chat_read_call(
            list_pending_action_links, current_user=current_user, limit=limit, cursor=cursor,
        )
    except Exception as exc:
        chat_api()._raise_chat_http_error(exc)


def _desktop_generation(current_user: User, session_id: str | None, binding_id: str) -> int:
    ensure_user_permission(current_user, PERM_CHAT_READ)
    ensure_user_permission(current_user, PERM_CHAT_AI_SANDBOX)
    if not session_id:
        raise HTTPException(status_code=401, detail="Session required")
    generation = assistant_session_generation(session_id)
    if binding_id != assistant_binding_id(current_user.id, generation):
        raise HTTPException(status_code=409, detail="Assistant session changed")
    return generation


def _desktop_template_viewer(
    binding_id: str = Query(..., min_length=1, max_length=64),
    current_user: User = Depends(require_permission(PERM_CHAT_AI_USE)),
    session_id: str | None = Depends(get_current_session_id),
) -> dict:
    _desktop_generation(current_user, session_id, binding_id)
    ensure_user_permission(current_user, PERM_KB_READ)
    return current_user.model_dump(include={"id", "username", "role", "department", "permissions"})


@router.get("/ai/desktop/templates")
async def desktop_template_catalog(
    response: Response, q: str = Query("", max_length=200), viewer: dict = Depends(_desktop_template_viewer),
):
    response.headers["Cache-Control"] = "private, no-store"
    items = await chat_api()._run_chat_read_call(desktop_templates.search_templates, viewer, q)
    return {"items": items}


@router.get("/ai/desktop/template")
async def desktop_template_copy(
    response: Response,
    article_id: str = Query(..., min_length=1, max_length=200),
    attachment_id: str = Query(..., min_length=1, max_length=200),
    revision: str | None = Query(None, pattern="^[0-9a-f]{64}$"),
    viewer: dict = Depends(_desktop_template_viewer),
):
    try:
        preview, data = await chat_api()._run_chat_read_call(
            desktop_templates.read_template, viewer, article_id, attachment_id,
        )
    except desktop_templates.TemplateUnavailable as exc:
        raise HTTPException(status_code=404, detail="Бланк недоступен.") from exc
    response.headers["Cache-Control"] = "private, no-store"
    if not revision:
        return preview
    if revision != preview["revision"]:
        raise HTTPException(status_code=409, detail="Бланк изменился. Выберите его заново.")
    return Response(data, media_type="application/octet-stream", headers={
        "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
    })


@router.post("/ai/actions/desktop/mail-draft")
async def create_desktop_mail_draft(
    request: DesktopMailDraftRequest,
    response: Response,
    current_user: User = Depends(require_permission(PERM_CHAT_AI_USE)),
    session_id: str | None = Depends(get_current_session_id),
):
    from backend.ai_chat.act_surface import DesktopMailSourceUnavailable, prepare_desktop_mail_draft
    from backend.assistant_gateway.mail_intent import mail_intent_enabled

    generation = _desktop_generation(current_user, session_id, request.binding_id)
    ensure_user_permission(current_user, PERM_MAIL_ACCESS)
    if not mail_intent_enabled():
        raise HTTPException(status_code=403, detail="Подготовка писем в Desktop отключена.")
    if request.shared_opencode:
        # Scope correlation only: the binding, session and permission checks above
        # already ran against the real login — a spoofed flag can never skip them.
        from backend.assistant_gateway.mcp import _act_mail_send_draft_enabled

        if not shared_actions_enabled(current_user.permissions) or not _act_mail_send_draft_enabled():
            raise HTTPException(status_code=403, detail="Shared mail unavailable")
        generation = SHARED_ACTION_GENERATION
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return await chat_api()._run_chat_call(
            prepare_desktop_mail_draft, user_id=int(current_user.id), generation=generation, request=request,
        )
    except DesktopMailSourceUnavailable as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except Exception as exc:
        chat_api()._raise_chat_http_error(exc)


@router.post("/ai/actions/desktop/{action_id}/attach-document")
async def attach_desktop_mail_document(
    action_id: str,
    request: DesktopMailAttachmentRequest,
    response: Response,
    current_user: User = Depends(require_permission(PERM_CHAT_AI_USE)),
    session_id: str | None = Depends(get_current_session_id),
):
    """Portal-only employee attach for a waiting structured mail draft. Not part of
    any tool surface: the model cannot invoke it, nothing is sent here, and the new
    card still requires the explicit portal confirmation."""
    from backend.ai_chat.act_surface import DesktopMailSourceUnavailable, prepare_desktop_mail_attachment
    from backend.ai_chat.action_cards import SavedDocumentPendingError, SavedDocumentUnavailableError
    from backend.assistant_gateway.mcp import _act_mail_send_draft_enabled

    generation = _desktop_generation(current_user, session_id, request.binding_id)
    ensure_user_permission(current_user, PERM_MAIL_ACCESS)
    ensure_user_permission(current_user, PERM_MY_FILES_READ)
    if not _act_mail_send_draft_enabled():
        raise HTTPException(status_code=403, detail="Подготовка писем в Desktop отключена.")
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return await chat_api()._run_chat_call(
            prepare_desktop_mail_attachment,
            current_user=current_user, generation=generation, action_id=action_id, request=request,
        )
    except SavedDocumentPendingError as exc:
        return JSONResponse(status_code=409, headers={'Cache-Control': 'private, no-store'}, content={
            'detail': 'Файл ещё обрабатывается.', 'status': exc.status,
        })
    except SavedDocumentUnavailableError as exc:
        raise HTTPException(
            status_code=409,
            detail="Файл ещё не готов, изменён или недоступен. Проверьте его в Моих файлах.",
        ) from exc
    except DesktopMailSourceUnavailable as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail="Действие недоступно.") from exc
    except Exception as exc:
        chat_api()._raise_chat_http_error(exc)


@router.get("/ai/actions/desktop", response_model=PendingActionPage)
async def list_desktop_ai_actions(
    response: Response,
    binding_id: str = Query(..., min_length=1, max_length=64),
    preferred_id: str | None = Query(None, min_length=1, max_length=64),
    opencode_session_id: str | None = Query(None, pattern=OPENCODE_SESSION),
    current_user: User = Depends(require_permission(PERM_CHAT_AI_USE)),
    session_id: str | None = Depends(get_current_session_id),
):
    """Only offer drafts from the current authenticated HUB session to the Desktop host."""
    from backend.ai_chat.action_inbox import list_pending_action_links

    generation = _desktop_generation(current_user, session_id, binding_id)
    if opencode_session_id is not None:
        response.headers["X-Hub-Action-Scope"] = "opencode"
    response.headers["Cache-Control"] = "private, no-store"
    try:
        return await chat_api()._run_chat_read_call(
            list_pending_action_links, current_user=current_user, limit=20, cursor=None,
            desktop_generation=generation, preferred_id=preferred_id,
            opencode_session_id=opencode_session_id,
        )
    except Exception as exc:
        chat_api()._raise_chat_http_error(exc)


@router.post("/ai/actions/{action_id}/confirm")
async def confirm_ai_action(
    action_id: str,
    payload: dict[str, Any] | None = Body(default=None),
    current_user: User = Depends(require_permission(PERM_CHAT_AI_USE)),
):
    from backend.ai_chat.action_cards import confirm_action
    from backend.ai_chat.timeouts import ai_action_confirm_timeout_sec

    try:
        # A1: bound the confirm call — external systems (Exchange, ITINVENT,
        # 1C) have their own driver timeouts, but the request must not hang
        # past this budget. On timeout the outcome is unknown: the action
        # stays in "executing" and existing repair mechanisms reconcile it;
        # the user is told not to retry blindly.
        card = await asyncio.wait_for(
            chat_api()._run_chat_call(
                confirm_action,
                action_id=action_id,
                current_user=current_user,
                payload_overrides=payload,
            ),
            timeout=ai_action_confirm_timeout_sec(),
        )
        _after_choice_reply(card, current_user)
        _publish_mail_card_update(card, current_user)
        return card
    except asyncio.TimeoutError:
        raise HTTPException(
            status_code=504,
            detail=(
                "Подтверждение выполняется слишком долго. Результат операции "
                "неизвестен — проверьте состояние карточки перед повтором."
            ),
        )
    except LookupError:
        raise HTTPException(status_code=404, detail="Action was not found")
    except Exception as exc:
        chat_api()._raise_chat_http_error(exc)


@router.post("/ai/actions/{action_id}/cancel")
async def cancel_ai_action(
    action_id: str,
    current_user: User = Depends(require_permission(PERM_CHAT_AI_USE)),
):
    from backend.ai_chat.action_cards import cancel_action

    try:
        card = await chat_api()._run_chat_call(
            cancel_action,
            action_id=action_id,
            current_user=current_user,
        )
        _publish_mail_card_update(card, current_user)
        return card
    except LookupError:
        raise HTTPException(status_code=404, detail="Action was not found")
    except Exception as exc:
        chat_api()._raise_chat_http_error(exc)


# --- AG-6: read-only карта возможностей «HUB Ассистента» ---------------------
#
# Контракт «группа инструментов -> требуемые права портала» (раздел 25 плана
# CHAT_WEB_STABILITY_PLAN_2026-09-30). Базовая таблица статична; когда появится
# backend/ai_chat/tool_permissions.py (AG-2), точные права и фактический список
# доступных групп вычисляются из него — см. _assistant_group_permissions().

_AI_ASSISTANT_CAPABILITIES: tuple[dict[str, Any], ...] = (
    {
        "key": "files",
        "group": "files",
        "label": "Создание файлов, отчётов и конвертация документов",
        "permissions": ["chat.ai.use"],
    },
    {
        "key": "kb",
        "group": "kb",
        "label": "База знаний: поиск и чтение статей и вложений",
        "permissions": ["kb.read"],
    },
    {
        "key": "itinvent.read",
        "group": "itinvent",
        "label": "ITinvent: поиск техники, карточки, справочники, история и акты",
        "permissions": ["database.read"],
    },
    {
        "key": "itinvent.write",
        "group": "itinvent",
        "label": "ITinvent: черновики перемещений, статусов, локаций, расходников и работ",
        "permissions": ["database.write"],
    },
    {
        "key": "itinvent.multi_db",
        "group": "itinvent",
        "label": "ITinvent: поиск оборудования сразу по нескольким базам",
        "permissions": [],
        "admin_only": True,
    },
    {
        "key": "computers.read",
        "group": "itinvent",
        "label": "Компьютеры: поиск по ПК, пользователю, PST и профилям; аптайм, перезагрузка, диски, изменения железа, программы",
        "permissions": ["computers.read"],
    },
    {
        "key": "self",
        "group": "self",
        "label": "Мои данные: моя техника, мой компьютер, моя учётная запись, мой почтовый ящик, мои заявки на закупку и обращение в IT",
        "permissions": ["chat.ai.use"],
    },
    {
        "key": "self.files",
        "group": "self",
        "label": "Мои файлы: найти и приложить свой файл к ответу",
        "permissions": ["my_files.read"],
    },
    {
        "key": "directory.people",
        "group": "directory",
        "label": "Справочник сотрудников: рабочие телефоны, e-mail, кабинет, отсутствие",
        "permissions": ["address_book.read"],
    },
    {
        "key": "directory.structure",
        "group": "directory",
        "label": "Оргструктура: руководители подразделений",
        "permissions": ["company_structure.read"],
    },
    {
        "key": "itinvent.audit",
        "group": "itinvent",
        "label": "Аудит: уволенные сотрудники с техникой, неподписанные акты передачи",
        "permissions": ["database.read", "address_book.dismissed.read"],
        "it_only": True,
    },
    {
        "key": "office.mailbox_quota",
        "group": "office",
        "label": "Квоты почтовых ящиков: переполненные ящики",
        "permissions": ["mail.quotas.read"],
        "it_only": True,
    },
    {
        "key": "warehouse.balances",
        "group": "warehouse",
        "label": "Склад 1С: остатки номенклатуры по складам",
        "permissions": ["warehouse_1c.read"],
        "it_only": True,
    },
    {
        "key": "warehouse.it_requests",
        "group": "warehouse",
        "label": "Склад 1С: ИТ-заявки на закупку, стадии и просрочки",
        "permissions": ["warehouse_1c.it_requests.read"],
        "it_only": True,
    },
    {
        "key": "office.mail",
        "group": "office",
        "label": "Почта: поиск писем и черновики писем",
        "permissions": ["mail.access"],
    },
    {
        "key": "office.tasks.read",
        "group": "office",
        "label": "Задачи: просмотр и сводка рабочего дня",
        "permissions": ["tasks.read"],
    },
    {
        "key": "office.tasks.write",
        "group": "office",
        "label": "Задачи: создание, комментарии и смена статуса (черновики)",
        "permissions": ["tasks.create", "tasks.write"],
        "any_of": True,
    },
    {
        "key": "office.announcements",
        "group": "office",
        "label": "Объявления компании",
        "permissions": ["announcements.read"],
    },
    {
        "key": "mfu",
        "group": "mfu",
        "label": "МФУ и принтеры: список, статус SNMP/ping, счётчики страниц, заканчивающийся тонер",
        "permissions": ["mfu.read"],
    },
    {
        "key": "ad.read",
        "group": "ad",
        "label": "Active Directory: срок пароля, блокировка, группы, история входов",
        "permissions": ["ad_users.read"],
        "it_only": True,
    },
    {
        "key": "ad.manage",
        "group": "ad",
        "label": "Active Directory: черновик разблокировки учётной записи",
        "permissions": ["ad_users.manage"],
        "it_only": True,
    },
    {
        "key": "network.read",
        "group": "network",
        "label": "Сеть: ping, DNS, SSL, порты коммутаторов, розетки, обзор филиала",
        "permissions": ["networks.read"],
        "it_only": True,
    },
    {
        "key": "network.write",
        "group": "network",
        "label": "Сеть: Wake-on-LAN (черновик)",
        "permissions": ["networks.write"],
        "it_only": True,
    },
    {
        "key": "chat.read",
        "group": "chat",
        "label": "Чат: поиск сотрудников и бесед",
        "permissions": ["chat.read"],
    },
    {
        "key": "chat.write",
        "group": "chat",
        "label": "Чат: черновик сообщения коллеге или в беседу",
        "permissions": ["chat.write"],
    },
    {
        "key": "other",
        "group": "other",
        "label": "Общие ответы без обращения к данным HUB",
        "permissions": [],
    },
)


def _load_tool_permissions_module():
    """AG-2 module; import defensively and tolerate late/parallel landing.

    tools.context грузится первым: прямой импорт tool_permissions может
    попасть на частично инициализированный tools-пакет (циклический импорт
    tools/__init__ -> registry -> tool_permissions).
    """
    try:
        from backend.ai_chat.tools import context as _tools_context  # noqa: F401
        from backend.ai_chat import tool_permissions  # type: ignore
    except Exception:
        try:
            from backend.ai_chat import tool_permissions  # type: ignore  # noqa: F811
        except Exception:
            return None
    return tool_permissions


def _registered_tool_ids() -> list[str]:
    try:
        from backend.ai_chat.tools import ai_tool_registry
        return [str(spec.get("tool_id") or "") for spec in ai_tool_registry.list_specs()
                if str(spec.get("tool_id") or "").strip()]
    except Exception:
        return []


def _assistant_group_permissions() -> dict[str, list[str]] | None:
    """group -> required permissions, вычисленные из tool_permissions (AG-2).

    Возвращает None, пока модуль/хелпер недоступен — тогда используется
    статичная таблица _AI_ASSISTANT_CAPABILITIES.
    """
    module = _load_tool_permissions_module()
    getter = getattr(module, "tool_required_permissions", None) if module else None
    if not callable(getter):
        return None
    try:
        from backend.ai_chat.tools.context import get_tool_group
    except Exception:
        return None
    grouped: dict[str, set[str]] = {}
    for tool_id in _registered_tool_ids():
        try:
            required = getter(tool_id)
        except Exception:
            continue
        permissions = {
            str(item or "").strip()
            for item in list(required or [])
            if str(item or "").strip()
        }
        if not permissions:
            continue
        grouped.setdefault(get_tool_group(tool_id), set()).update(permissions)
    return {group: sorted(perms) for group, perms in grouped.items()} or None


def _assistant_allowed_groups(user_payload: dict[str, Any], tool_ids: list[str]) -> set[str] | None:
    """Фактически доступные пользователю группы через filter_tools_for_user (AG-2)."""
    module = _load_tool_permissions_module()
    filter_fn = getattr(module, "filter_tools_for_user", None) if module else None
    if not callable(filter_fn) or not tool_ids:
        return None
    try:
        allowed = filter_fn(list(tool_ids), user_payload)
    except Exception:
        return None
    if allowed is None:
        return None
    try:
        from backend.ai_chat.tools.context import get_tool_group
    except Exception:
        return None
    return {get_tool_group(item) for item in list(allowed or [])}


def _capability_granted(row: dict[str, Any], *, effective: set[str], is_admin: bool) -> bool:
    if is_admin:
        return True
    required = {str(item or "").strip() for item in list(row.get("permissions") or [])}
    required.discard("")
    if row.get("admin_only"):
        return False
    if not required:
        return True
    if row.get("any_of"):
        return bool(required & effective)
    return required <= effective


@router.get("/ai/assistant/capabilities")
async def get_ai_assistant_capabilities(
    current_user: User = Depends(require_permission(PERM_CHAT_AI_USE)),
):
    """Read-only карта «что умеет ассистент» с пометкой доступных текущему
    пользователю возможностей по его правам портала (AG-6)."""
    effective = {str(item or "").strip() for item in list(getattr(current_user, "permissions", []) or [])}
    effective.discard("")
    is_admin = str(getattr(current_user, "role", "") or "").strip().lower() == "admin"
    user_payload = {
        "id": int(getattr(current_user, "id", 0) or 0),
        "role": getattr(current_user, "role", None),
        "permissions": sorted(effective),
        "use_custom_permissions": bool(getattr(current_user, "use_custom_permissions", False)),
        "custom_permissions": list(getattr(current_user, "custom_permissions", []) or []),
    }

    tool_ids = _registered_tool_ids()
    group_permissions = await chat_api()._run_chat_call(_assistant_group_permissions)
    allowed_groups = await chat_api()._run_chat_call(
        _assistant_allowed_groups, user_payload, tool_ids
    )
    source = "tool_permissions" if group_permissions is not None else "static"

    capabilities: list[dict[str, Any]] = []
    for row in _AI_ASSISTANT_CAPABILITIES:
        item = dict(row)
        item["granted"] = _capability_granted(row, effective=effective, is_admin=is_admin)
        if allowed_groups is not None and item.get("group") in {
            "itinvent", "office", "files", "mfu", "network", "ad", "kb", "chat", "self", "directory", "warehouse",
        }:
            # AG-2: учитываем и фактический набор групп из filter_tools_for_user,
            # и точные права строки — групповая доступность не должна
            # «включать» возможности вроде почты без mail.access.
            item["granted"] = item["granted"] and item["group"] in allowed_groups
        capabilities.append(item)

    return {
        "assistant": {
            "label": "HUB Ассистент",
            "access": "all_with_permission",
            "required_permission": PERM_CHAT_AI_USE,
        },
        "capabilities": capabilities,
        "group_permissions": group_permissions,
        "source": source,
    }
