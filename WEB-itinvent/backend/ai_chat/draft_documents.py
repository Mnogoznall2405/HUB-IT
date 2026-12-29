"""Document sources for OpenCode drafts. No bytes or raw paths in tool results."""
from __future__ import annotations

import hashlib
import hmac
import re
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, model_validator

from backend.ai_chat.mail_reply import mail_source_ref
from backend.ai_chat.tools.base import AiToolValidationError
from backend.services.mail_service import mail_service


class MailPart(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    mailbox_id: str = Field(min_length=1, max_length=128)
    message_id: str = Field(min_length=1, max_length=2048)
    source_ref: str = Field(pattern=r"^[a-f0-9]{32}$")
    attachment_id: str = Field(min_length=1, max_length=2048)
    attachment_revision: str | None = Field(None, pattern=r"^[a-f0-9]{64}$",
        description="If the selected original was read, copy its attachment_revision to require the same bytes.")


class DraftDocuments(BaseModel):
    requires_attachment: bool = Field(False, strict=True, description=(
        "For original files uploaded to this prompt, generated documents or local files. "
        "Attach through the HUB confirmation card. No document reading for delivery alone."
    ))
    required_attachment_count: int | None = Field(None, strict=True, ge=1, le=5)
    file_ref: str | None = Field(None, pattern=r"^[A-Za-z0-9_-]{1,80}\.[0-9a-f]{64}$",
                                description="Exact My Files reference from me.files.read in this conversation.")
    mail_attachment: MailPart | None = Field(None, description=(
        "One requested original attachment from office.mail.get_message. Copy mailbox_id, id as message_id, "
        "source_ref and the selected attachment id. Never guess or combine sources."
    ))

    @model_validator(mode="after")
    def check_source(self):
        if (sum((self.requires_attachment, bool(self.file_ref), bool(self.mail_attachment))) > 1
                or self.required_attachment_count is not None and not self.requires_attachment
                or any(getattr(self, k) is None for k in ("file_ref", "mail_attachment") if k in self.model_fields_set)):
            raise ValueError("Выберите один источник документа.")
        return self


def draft_documents(context, args: DraftDocuments) -> dict[str, Any]:
    """Resolve references with the caller's permissions, never from user-supplied paths."""
    from backend.ai_chat.tools.office import _require_permission, _shared_mail_document
    from backend.services.authorization_service import PERM_MY_FILES_READ

    if not (args.requires_attachment or args.file_ref or args.mail_attachment):
        return {}
    if (context.bot_id != "hub-assistant-mcp" or context.intent_mode != "act_draft"
            or not re.fullmatch(r"mcpact-\d+-t[0-9a-f]{16}-[A-Za-z0-9_-]{16}", context.run_id)):
        raise AiToolValidationError("Откройте карточку с файлом в текущем диалоге OpenCode.")
    if args.mail_attachment:
        return {"mail_document": pin_mail_part(context, args.mail_attachment)}
    if args.file_ref:
        return {"saved_document": _shared_mail_document(context, args.file_ref)}
    _require_permission(context, PERM_MY_FILES_READ)
    return {"requires_attachment": True, "required_attachment_count": args.required_attachment_count}


def pin_mail_part(context, part: MailPart) -> dict:
    from backend.ai_chat.desktop_scope import shared_action_run_prefix
    from backend.ai_chat.tools.office import _require_permission
    from backend.services.authorization_service import PERM_MAIL_ACCESS

    _require_permission(context, PERM_MAIL_ACCESS)
    session = (context.tool_settings or {}).get("shared_mail_session")
    if (not session or context.bot_id != "hub-assistant-mcp" or context.intent_mode != "act_draft"
            or not context.user_payload.get("_shared_actions")
            or not context.run_id.startswith(shared_action_run_prefix(session))):
        raise AiToolValidationError("Откройте исходное письмо в этом диалоге.")
    return _load_selected_part(context, part, session)[0]


def _load_selected_part(context, part: MailPart, session: str) -> tuple[dict, bytes]:
    """One fresh, scoped selection for either reading or drafting. Bytes stay server-side."""
    user_id = int(context.user_id)
    try:
        message = mail_service.get_message(user_id=user_id, mailbox_id=part.mailbox_id,
                                           message_id=part.message_id, fresh=True)
        if (message.get("id") != part.message_id or message.get("mailbox_id") != part.mailbox_id
                or not hmac.compare_digest(mail_source_ref(user_id, session, message), part.source_ref)):
            raise ValueError
        [item] = [row for row in message.get("attachments") or [] if row.get("id") == part.attachment_id]
        if item.get("is_inline") or item.get("downloadable") is False:
            raise ValueError
        source = part.model_dump(exclude={"source_ref", "attachment_revision"})
        source.update(name=item["name"], size=item["size"])
        digest, data = mail_service.read_assistant_attachment(user_id=user_id, **source)
        if not 0 < len(data) <= 8 * 1024 * 1024 or hashlib.sha256(data).hexdigest() != digest:
            raise ValueError
        if part.attachment_revision and not hmac.compare_digest(part.attachment_revision, digest):
            raise AiToolValidationError("Вложение изменилось. Прочитайте его заново с первой страницы.")
        return {"source": source, "file_name": item["name"], "size": len(data), "sha256": digest}, data
    except AiToolValidationError:
        raise
    except Exception:
        raise AiToolValidationError("Проверьте выбранное вложение и заново откройте исходное письмо.") from None


def read_selected_part_page(context, part: MailPart, offset: int, *, stage_for_edit: bool = False) -> dict:
    from backend.ai_chat.my_file_documents import extract_document_text
    from backend.ai_chat.tools.office import _require_permission
    from backend.services.authorization_service import PERM_MAIL_ACCESS

    _require_permission(context, PERM_MAIL_ACCESS)
    session = (context.tool_settings or {}).get("shared_mail_session")
    if (context.bot_id != "hub-assistant-mcp" or context.intent_mode != "read" or not session
            or not context.user_payload.get("_shared_actions")):
        raise AiToolValidationError("Откройте письмо в текущем диалоге HUB.")
    if offset and not part.attachment_revision:
        raise AiToolValidationError("Для продолжения укажите версию вложения с предыдущей страницы.")
    pin, data = _load_selected_part(context, part, session)
    if len(pin["file_name"]) > 255:
        raise AiToolValidationError("Слишком длинное имя вложения.")
    try:
        text = extract_document_text(pin, data, mark_formulas=True)
    except Exception:
        raise AiToolValidationError("Текст вложения недоступен. Проверьте формат и целостность документа.") from None
    if stage_for_edit:
        from backend.assistant_gateway.mail_upload import stage_mail_copy

        ext = pin["file_name"].lower().rpartition(".")[2]
        if ext not in ("xlsx", "docx") or offset:
            raise AiToolValidationError("Правка доступна с первой страницы XLSX и DOCX.")
        try:
            path = stage_mail_copy(context, ext, data)
        except Exception:
            raise AiToolValidationError("Копия недоступна в этой сессии. Не заменяйте оригинал новым документом.") from None
        return {
            "file_name": pin["file_name"], "path": path, "size": len(data),
            "attachment_revision": pin["sha256"], "text": text[:3000], "truncated": len(text) > 3000,
            "attachment_offset": 0, "next_attachment_offset": 3000 if len(text) > 3000 else None,
        }
    if not text or not text.strip():
        raise AiToolValidationError("Нет извлекаемого текста. Для скана может потребоваться распознавание.")
    if not 0 <= offset < len(text):
        raise AiToolValidationError("Смещение выходит за пределы текста вложения.")
    # Keep even escaped Unicode below the 32 KiB MCP envelope. No body, HTML or download links.
    page = text[offset:offset + 3000]
    end = offset + len(page)
    return {
        "file_name": pin["file_name"], "size": pin["size"], "text": page,
        "attachment_revision": pin["sha256"], "attachment_offset": offset,
        "next_attachment_offset": end if end < len(text) else None, "truncated": end < len(text),
    }


def read_mail_part(user, pin: dict) -> bytes:
    from backend.ai_chat.action_cards import SavedDocumentUnavailableError, _require_permission, _user_attr
    from backend.services.authorization_service import PERM_MAIL_ACCESS

    _require_permission(user, PERM_MAIL_ACCESS)
    try:
        digest, data = mail_service.read_assistant_attachment(user_id=int(_user_attr(user, "id", 0)), **pin["source"])
        if (pin["source"]["name"] != pin["file_name"] or not 0 < len(data) == pin["size"] <= 8 * 1024 * 1024
                or digest != pin["sha256"] or hashlib.sha256(data).hexdigest() != digest):
            raise ValueError
        return data
    except Exception:
        raise SavedDocumentUnavailableError("Вложение изменилось или больше недоступно.") from None


def visible_document(pin: dict) -> dict:
    return {key: pin[key] for key in ("file_name", "size", "sha256")}


def task_document_preview(payload: dict) -> dict:
    pin = payload.get("mail_document") or payload.get("saved_document")
    if pin:
        from backend.services.hub_service import validate_task_document_name

        for item in [pin, *payload.get("additional_documents", [])]:
            validate_task_document_name(item["file_name"])
        return {"saved_document": visible_document(pin),
                "additional_documents": [visible_document(item) for item in payload.get("additional_documents", [])]}
    if payload.get("requires_attachment"):
        return {"requires_attachment": True, "required_attachment_count": payload.get("required_attachment_count")}
    return {}
