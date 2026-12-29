from __future__ import annotations

from copy import deepcopy
import hashlib
import json
import logging
import mimetypes
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable
from uuid import uuid4

from fastapi import UploadFile
from sqlalchemy import select, update
from sqlalchemy.orm import object_session
from sqlalchemy.exc import DBAPIError, DisconnectionError, IntegrityError, TimeoutError as DatabaseTimeoutError

from backend.ai_chat.artifact_generator import GeneratedFileError, build_generated_uploads, normalize_generated_file_specs
from backend.ai_chat.helpdesk import ROUTE_CHANGED, helpdesk_route
from backend.ai_chat.mail_forward import forward_identity
from backend.ai_chat.mail_reply import mail_content_digest, reply_source
from backend.appdb.db import app_session
from backend.appdb.models import AppAiPendingAction, AppAiUserMemory, AppMailSendIdempotency, AppUser
from backend.ai_chat import inventory_queries as queries
from backend.database.equipment_db import invalidate_equipment_cache
from backend.json_db.works import WorkJournalWriteError
from backend.services.authorization_service import (
    PERM_CHAT_AI_SANDBOX,
    PERM_CHAT_AI_USE,
    PERM_CHAT_READ,
    PERM_CHAT_WRITE,
    PERM_AD_USERS_MANAGE,
    PERM_NETWORKS_WRITE,
    PERM_DATABASE_READ,
    PERM_DATABASE_WRITE,
    PERM_MAIL_ACCESS,
    PERM_MY_FILES_READ,
    PERM_TASKS_CREATE,
    PERM_TASKS_READ,
    PERM_TASKS_WRITE,
    authorization_service,
)
from backend.services.equipment_transfer_execution_service import (
    execute_equipment_location_transfer,
    execute_equipment_status_change,
    execute_equipment_transfer,
    reviewed_transfer_location,
    transfer_controller,
)
from backend.services.hub_service import hub_service
from backend.services.mail_service import mail_service
from backend.services.my_files_service import MyFilesDownloadPendingError, my_files_service
from backend.services.transfer_service import get_act_record

logger = logging.getLogger(__name__)

ACTION_STATUS_PENDING = "pending"
ACTION_STATUS_EXECUTING = "executing"
ACTION_STATUS_CONFIRMED = "confirmed"
ACTION_STATUS_CANCELLED = "cancelled"
ACTION_STATUS_EXPIRED = "expired"
ACTION_STATUS_FAILED = "failed"

ACTION_TRANSFER = "itinvent.transfer"
ACTION_STATUS_CHANGE = "itinvent.status_change"
ACTION_LOCATION_CHANGE = "itinvent.location_change"
# Legacy cards created before the dispatcher support existed persisted the
# draft tool id as action_type.  They must remain confirmable.
LEGACY_ACTION_STATUS_CHANGE = "itinvent.action.status_change_draft"
LEGACY_ACTION_LOCATION_CHANGE = "itinvent.action.location_change_draft"
ACTION_STATUS_CHANGE_TYPES = {ACTION_STATUS_CHANGE, LEGACY_ACTION_STATUS_CHANGE}
ACTION_LOCATION_CHANGE_TYPES = {ACTION_LOCATION_CHANGE, LEGACY_ACTION_LOCATION_CHANGE}
EQUIPMENT_CHANGE_TYPES = ACTION_STATUS_CHANGE_TYPES | ACTION_LOCATION_CHANGE_TYPES | {ACTION_TRANSFER}
ACTION_CONSUMABLE_CONSUME = "itinvent.consumable.consume"
ACTION_CONSUMABLE_QTY = "itinvent.consumable.qty"
ACTION_OFFICE_MAIL_SEND = "office.mail.send"
ACTION_OFFICE_MAIL_REPLY = "office.mail.reply"
ACTION_OFFICE_MAIL_FORWARD = "office.mail.forward"
OFFICE_MAIL_ACTIONS = (ACTION_OFFICE_MAIL_SEND, ACTION_OFFICE_MAIL_REPLY, ACTION_OFFICE_MAIL_FORWARD)
DESKTOP_MAIL_RUN_PREFIX = "desktopmail-"

# Server-owned attachment pins copied forward byte-exact by a verified edit_ref
# correction — never anything the model supplied.
_MAIL_REVISION_PINS = ("mail_document", "saved_document", "attachment_parent_id", "history_documents", "history_parent_id", "requires_attachment", "additional_documents", "required_attachment_count", "attachment_turn", "attachment_scope", "report_bundle")
_MAIL_REVISION_CONFLICT = "Черновик уже отправлен, заменён, истёк или недоступен. Обновите карточку."

ACTION_OFFICE_TASK_CREATE = "office.task.create"
ACTION_OFFICE_TASK_COMMENT = "office.task.comment"
ACTION_OFFICE_TASK_STATUS = "office.task.status"
ACTION_OFFICE_TASK_UPDATE = "office.task.update"
ACTION_REPORT_FORMAT_CHOICE = "ai.report.format_choice"
ACTION_AI_CHOICE = "ai.choice.reply"
AI_CHOICE_MAX_OPTIONS = 8
ACTION_DOC_CONVERT_FORMAT_CHOICE = "ai.doc.convert.format_choice"
ACTION_SANDBOX_PERMISSION = "ai.sandbox.permission"
ACTION_WORKS_CARTRIDGE = "itinvent.works.cartridge"
ACTION_WORKS_BATTERY = "itinvent.works.battery"
ACTION_WORKS_COMPONENT = "itinvent.works.component"
ACTION_WORKS_PC_CLEANING = "itinvent.works.pc_cleaning"
ACTION_CHAT_MESSAGE_SEND = "chat.message.send"
ACTION_MEMORY_SAVE = "memory.save"
ACTION_MEMORY_FORGET = "memory.forget"
MEMORY_ACTIONS = frozenset({ACTION_MEMORY_SAVE, ACTION_MEMORY_FORGET})
ACTION_HELPDESK_REQUEST_CREATE = "helpdesk.request.create"
TASK_DOCUMENT_ACTIONS = (ACTION_OFFICE_TASK_CREATE, ACTION_HELPDESK_REQUEST_CREATE)
_TASK_DOCUMENT_FIELDS = frozenset({
    "attachment_scope", "attachment_parent_id", "requires_attachment", "required_attachment_count",
    "mail_document", "saved_document", "additional_documents",
})
_TASK_DOCUMENT_RUN = re.compile(r"mcpact-\d+-t[0-9a-f]{16}-[A-Za-z0-9_-]{16}")
ACTION_AD_UNLOCK = "ad.unlock"
ACTION_NETWORK_WOL = "network.wol"
ACTION_WORKS_TYPES = frozenset(
    {
        ACTION_WORKS_CARTRIDGE,
        ACTION_WORKS_BATTERY,
        ACTION_WORKS_COMPONENT,
        ACTION_WORKS_PC_CLEANING,
    }
)
INVENTORY_ACTION_TYPES = frozenset({ACTION_TRANSFER, ACTION_CONSUMABLE_CONSUME, ACTION_CONSUMABLE_QTY}) | ACTION_WORKS_TYPES | ACTION_STATUS_CHANGE_TYPES | ACTION_LOCATION_CHANGE_TYPES

DRAFT_EXPIRES_IN = timedelta(hours=1)
REPORT_FORMAT_CHOICES = ("xlsx", "pdf", "docx", "csv", "txt", "md", "json")
DOC_CONVERT_FORMAT_CHOICES = ("docx", "txt", "md", "pdf", "xlsx")
DOC_CONVERT_FORMAT_LABELS = {
    "docx": "Word",
    "txt": "Текст",
    "md": "Markdown",
    "pdf": "PDF",
    "xlsx": "Excel",
}


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _action_timestamp(value: datetime | None) -> str | None:
    if value is None:
        return None
    return (value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)).isoformat()


def _normalize_text(value: object, default: object = "") -> str:
    if value is None or value == "":
        return str(default or "").strip()
    return str(value).strip()


def _json_dumps(value: Any) -> str:
    return json.dumps(value if value is not None else {}, ensure_ascii=False, default=str)


def _json_loads(value: Any, default: Any = None) -> Any:
    try:
        return json.loads(str(value or ""))
    except Exception:
        return default


def _to_int(value: Any) -> int | None:
    if value in (None, "", "null"):
        return None
    try:
        return int(value)
    except Exception:
        return None


def _user_attr(user: Any, key: str, default: Any = None) -> Any:
    if isinstance(user, dict):
        return user.get(key, default)
    return getattr(user, key, default)


def _user_dict(user: Any) -> dict[str, Any]:
    return {
        "id": int(_user_attr(user, "id", 0) or 0),
        "username": _normalize_text(_user_attr(user, "username")),
        "full_name": _normalize_text(_user_attr(user, "full_name")),
        "department": _normalize_text(_user_attr(user, "department")),
        "role": _normalize_text(_user_attr(user, "role"), "viewer"),
        "permissions": _user_attr(user, "permissions", []) or [],
        "use_custom_permissions": bool(_user_attr(user, "use_custom_permissions", False)),
        "custom_permissions": _user_attr(user, "custom_permissions", []) or [],
    }


def _has_permission(user: Any, permission: str) -> bool:
    payload = _user_dict(user)
    return authorization_service.has_permission(
        payload.get("role"),
        permission,
        use_custom_permissions=bool(payload.get("use_custom_permissions")),
        custom_permissions=payload.get("custom_permissions") or [],
    )


def _require_permission(user: Any, permission: str) -> None:
    if not _has_permission(user, permission):
        raise PermissionError(f"Permission required: {permission}")


def _require_any_permission(user: Any, permissions: tuple[str, ...]) -> None:
    if any(_has_permission(user, permission) for permission in permissions):
        return
    raise PermissionError(f"Permission required: one of {', '.join(permissions)}")


def _is_admin_user(user: Any) -> bool:
    return _normalize_text(_user_attr(user, "role")).lower() == "admin"


def _build_upload_file(*, file_name: str, content_type: str, payload: bytes) -> UploadFile:
    import io

    return UploadFile(
        filename=file_name,
        file=io.BytesIO(bytes(payload or b"")),
        headers={"content-type": content_type or "application/octet-stream"},
    )


def _set_expired_if_needed(row: AppAiPendingAction, *, now: datetime | None = None) -> bool:
    current_now = now or _utc_now()
    expires_at = row.expires_at
    if expires_at is not None and expires_at.tzinfo is None:
        expires_at = expires_at.replace(tzinfo=timezone.utc)
    if row.status == ACTION_STATUS_PENDING and expires_at is not None and expires_at <= current_now:
        row.status = ACTION_STATUS_EXPIRED
        row.updated_at = current_now
        return True
    return False


def _transition_pending(session, row: AppAiPendingAction, **values: Any) -> AppAiPendingAction:
    """Compare-and-set ``pending`` -> new state; the authoritative row is re-read afterwards.

    A plain ORM assignment would write over a concurrent confirm that already claimed the
    action (``executing``) and had its side effect executed (DAI-02).
    """
    session.execute(
        update(AppAiPendingAction)
        .where(AppAiPendingAction.id == row.id, AppAiPendingAction.status == ACTION_STATUS_PENDING)
        .values(**values)
        .execution_options(synchronize_session=False)
    )
    session.expire_all()
    return session.get(AppAiPendingAction, row.id) or row


def _action_to_card(row: AppAiPendingAction) -> dict[str, Any]:
    preview = _json_loads(row.preview_json, {}) or {}
    # A verified attachment replaces the waiting action. Retain the parent
    # locator for matching its tool receipt even after the portal remounts.
    parent = None
    if (row.action_type in (ACTION_OFFICE_MAIL_SEND, ACTION_OFFICE_MAIL_REPLY, ACTION_OFFICE_TASK_CREATE)
            and str(row.run_id or "").startswith(("desktopmail-0-t", "mcpact-0-t"))):
        parent = (_json_loads(row.payload_json, {}) or {}).get("attachment_parent_id")
    # Older pending cards stored shortened previews. Review the exact frozen
    # text without returning the rest of the execution payload.
    if row.status == ACTION_STATUS_PENDING:
        if row.action_type in MEMORY_ACTIONS:
            # The confirmation text is rendered from the frozen payload while the
            # card is pending only; nothing of it persists past the terminal scrub.
            frozen = _json_loads(row.payload_json, {}) or {}
            if row.action_type == ACTION_MEMORY_SAVE:
                if frozen.get("content"):
                    preview["summary"] = frozen["content"]
            else:
                db = object_session(row)
                note = db.get(AppAiUserMemory, frozen.get("memory_id")) if db is not None and frozen.get("memory_id") else None
                if (
                    note is not None
                    and int(note.user_id) == int(row.requester_user_id or 0)
                    and note.is_active
                    and hashlib.sha256(str(note.content or "").encode()).hexdigest() == frozen.get("expected_digest")
                ):
                    preview["summary"] = note.content
                else:
                    preview["summary"] = "Заметка изменилась или недоступна. Отмените карточку."
        if row.action_type == ACTION_CHAT_MESSAGE_SEND:
            payload = _json_loads(row.payload_json, {}) or {}
            preview["text_preview"] = _normalize_text(payload.get("text"))
        elif row.action_type in {ACTION_OFFICE_TASK_CREATE, ACTION_OFFICE_TASK_COMMENT, ACTION_OFFICE_TASK_UPDATE}:
            preview = _build_office_task_preview(
                action_type=row.action_type, payload=_json_loads(row.payload_json, {}) or {},
            )
    return {
        "id": row.id,
        **({"attachment_parent_id": parent} if parent else {}),
        "action_type": row.action_type,
        "status": row.status,
        "conversation_id": row.conversation_id,
        "message_id": row.message_id,
        "database_id": row.database_id,
        "preview": preview,
        "result": _json_loads(row.result_json, {}) or {},
        "error_text": _normalize_text(row.error_text) or None,
        "expires_at": _action_timestamp(row.expires_at),
        "created_at": _action_timestamp(row.created_at),
        "updated_at": _action_timestamp(row.updated_at),
        "executed_by_user_id": row.executed_by_user_id,
    }


def _mark_abandoned_executing_actions(session, rows: list[AppAiPendingAction]) -> None:
    """Non-mail actions stuck in ``executing`` (process died after the claim) get an explicit unknown outcome.

    Nothing records what the domain service did, so the action is never re-run; the user is told to
    verify the result themselves instead of seeing a card that stays "executing" forever (DAI-08).
    """
    now = _utc_now()
    for row in rows:
        if row.status != ACTION_STATUS_EXECUTING or row.action_type in OFFICE_MAIL_ACTIONS:
            continue
        touched = row.updated_at
        if touched is None:
            continue
        if touched.tzinfo is None:
            touched = touched.replace(tzinfo=timezone.utc)
        if (now - touched).total_seconds() < 300:
            continue
        text = "Результат действия неизвестен. Проверьте результат вручную; повторное выполнение заблокировано."
        session.execute(update(AppAiPendingAction).where(
            AppAiPendingAction.id == row.id, AppAiPendingAction.status == ACTION_STATUS_EXECUTING,
            AppAiPendingAction.updated_at == row.updated_at,
        ).values(
            status=ACTION_STATUS_FAILED,
            result_json=_json_dumps({"success": False, "outcome": "unknown", "message": text}),
            error_text=text,
            updated_at=now,
        ).execution_options(synchronize_session=False))
        session.refresh(row)


def _reconcile_mail_action_results(session, rows: list[AppAiPendingAction]) -> None:
    """Recover only ledger-proven outcomes; never call Exchange or resend here."""
    _mark_abandoned_executing_actions(session, rows)
    candidates = [row for row in rows if row.action_type in OFFICE_MAIL_ACTIONS
                  and (row.status == ACTION_STATUS_EXECUTING or (
                      row.status == ACTION_STATUS_FAILED and (_json_loads(row.result_json, {}) or {}).get("send_outcome") == "unknown"))]
    if not candidates:
        return
    keys = {f"ai-action:{row.id}": row for row in candidates}
    ledger_rows = list(session.execute(select(AppMailSendIdempotency).where(
        AppMailSendIdempotency.user_id.in_({int(row.requester_user_id) for row in candidates}),
        AppMailSendIdempotency.idempotency_key.in_(keys),
    )).scalars())
    by_key: dict[str, list] = {}
    for item in ledger_rows:
        by_key.setdefault(item.idempotency_key, []).append(item)
    now = _utc_now()
    for key, row in keys.items():
        matches = [item for item in by_key.get(key, []) if int(item.user_id) == int(row.requester_user_id)]
        ledger = matches[0] if len(matches) == 1 else None
        result = _json_loads(ledger.response_json, {}) if ledger is not None else {}
        values = None
        if ledger is not None and ledger.status == "sent" and result.get("ok") is True:
            values = {"status": ACTION_STATUS_CONFIRMED, "result_json": _json_dumps({"success": True, **result}), "error_text": None}
        else:
            touched = row.updated_at
            if touched is not None and touched.tzinfo is None:
                touched = touched.replace(tzinfo=timezone.utc)
            if row.status == ACTION_STATUS_EXECUTING and touched is not None and (now - touched).total_seconds() >= 300:
                text = "Результат отправки неизвестен. Проверьте папку «Отправленные»; повторная отправка заблокирована."
                values = {"status": ACTION_STATUS_FAILED, "result_json": _json_dumps({"success": False, "send_outcome": "unknown", "message": text}), "error_text": text}
        if values is not None:
            session.execute(update(AppAiPendingAction).where(
                AppAiPendingAction.id == row.id, AppAiPendingAction.status == row.status,
                AppAiPendingAction.updated_at == row.updated_at,
            ).values(**values, updated_at=now).execution_options(synchronize_session=False))
            session.refresh(row)


def _build_transfer_preview(*, payload: dict[str, Any], database_id: str, items: list[dict[str, Any]], target_owner: dict[str, Any]) -> dict[str, Any]:
    target_name = (
        _normalize_text(target_owner.get("OWNER_DISPLAY_NAME"))
        or _normalize_text(target_owner.get("owner_display_name"))
        or _normalize_text(payload.get("new_employee"))
    )
    return {
        "title": "Передача оборудования",
        "summary": f"Передать {len(items)} поз. сотруднику {target_name}",
        "database_id": database_id,
        "effects": ["смена владельца", "запись в историю", "PDF акта в этой беседе"],
        "controller": payload["expected_controller"],
        "items": [_equipment_item_brief(item) for item in items],
        "target": {
            "owner_no": _to_int(payload.get("new_employee_no")),
            "name": target_name,
            "department": _normalize_text(target_owner.get("OWNER_DEPT") or target_owner.get("employee_dept") or payload.get("new_employee_dept")) or None,
            "branch_no": payload.get("branch_no"),
            "loc_no": payload.get("loc_no"),
            **payload["expected_location"],
        },
        "comment": _normalize_text(payload.get("comment")) or None,
    }


def _build_consumable_preview(*, action_type: str, payload: dict[str, Any], database_id: str, item: dict[str, Any]) -> dict[str, Any]:
    qty = _to_int(payload.get("qty")) or 0
    current_qty = _to_int(item.get("QTY") if item.get("QTY") is not None else item.get("qty"))
    title = "Списание расходника" if action_type == ACTION_CONSUMABLE_CONSUME else "Изменение остатка расходника"
    if action_type == ACTION_CONSUMABLE_CONSUME:
        summary = f"Списать {qty} шт. расходника"
        next_qty = None if current_qty is None else current_qty - qty
    else:
        summary = f"Установить остаток {qty} шт."
        next_qty = qty
    return {
        "title": title,
        "summary": summary,
        "database_id": database_id,
        "item": {
            "item_id": _to_int(item.get("ID") or item.get("id")),
            "inv_no": payload["inv_no"],
            "part_no": _normalize_text(_row_get(item, "part_no")) or None,
            "type": _normalize_text(item.get("TYPE_NAME") or item.get("type_name")) or None,
            "model": _normalize_text(item.get("MODEL_NAME") or item.get("model_name")) or None,
            "branch": _normalize_text(item.get("BRANCH_NAME") or item.get("branch_name")) or None,
            "location": _normalize_text(item.get("LOCATION_NAME") or item.get("location_name")) or None,
            "qty_current": current_qty,
            "qty_next": next_qty,
        },
        "qty": qty,
        "reason": _normalize_text(payload.get("reason")) or None,
    }


def _normalize_mail_attachment_refs(value: Any) -> list[dict[str, str]]:
    refs: list[dict[str, str]] = []
    seen: set[tuple[str, str]] = set()
    for item in list(value or []):
        if not isinstance(item, dict):
            continue
        message_id = _normalize_text(item.get("message_id"))
        attachment_id = _normalize_text(item.get("attachment_id") or item.get("id"))
        if not message_id or not attachment_id:
            continue
        key = (message_id, attachment_id)
        if key in seen:
            continue
        seen.add(key)
        refs.append(
            {
                "message_id": message_id,
                "attachment_id": attachment_id,
                "file_name": _normalize_text(item.get("file_name")) or None,
                "size": _to_int(item.get("size") or item.get("file_size")),
            }
        )
        if len(refs) >= 10:
            break
    return refs


def _normalize_mail_generated_file_specs(value: Any) -> list[dict[str, Any]]:
    try:
        return normalize_generated_file_specs(list(value or []))[:5]
    except GeneratedFileError as exc:
        raise ValueError(f"Generated mail attachment is invalid: {exc}") from exc


def _mail_generated_file_previews(value: Any) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for item in _normalize_mail_generated_file_specs(value):
        rows.append(
            {
                "file_name": _normalize_text(item.get("file_name")) or None,
                "format": _normalize_text(item.get("format")) or None,
                "size_bytes": _to_int(item.get("size_bytes")),
            }
        )
    return rows


def _build_office_mail_preview_v2(*, action_type: str, payload: dict[str, Any]) -> dict[str, Any]:
    to = [item for item in list(payload.get("to") or []) if _normalize_text(item)]
    cc = [item for item in list(payload.get("cc") or []) if _normalize_text(item)]
    bcc = [item for item in list(payload.get("bcc") or []) if _normalize_text(item)]
    subject = _normalize_text(payload.get("subject"))
    body = _normalize_text(payload.get("body"))
    attachments = _normalize_mail_attachment_refs(payload.get("attachment_refs"))
    generated_files = _mail_generated_file_previews(payload.get("generated_file_specs"))
    saved_document = payload.get("saved_document") if isinstance(payload.get("saved_document"), dict) else None
    has_saved_document = bool(saved_document) and bool(_normalize_text((saved_document or {}).get("file_id")))
    if payload.get("mail_document"):
        saved_document = payload["mail_document"]
        has_saved_document = True
    history_documents = payload.get("history_documents") if isinstance(payload.get("history_documents"), list) else None
    history_items = [
        {key: pin.get(key) for key in ("file_name", "size", "sha256", "sequence", "message_id", "attachment_id")}
        for pin in (history_documents or [])
        if isinstance(pin, dict)
    ]
    extra_documents = payload.get("additional_documents") if isinstance(payload.get("additional_documents"), list) else []
    extra_items = [
        {key: pin.get(key) for key in ("file_name", "size", "sha256")}
        for pin in extra_documents
        if isinstance(pin, dict)
    ]
    report_bundle = payload.get("report_bundle") if isinstance(payload.get("report_bundle"), dict) else None
    report_items = [
        {key: entry.get(key) for key in ("file_name", "size", "sha256")}
        for entry in ((report_bundle or {}).get("files") or [])
        if isinstance(entry, dict)
    ]
    waiting_attachment = bool(payload.get("requires_attachment")) and not has_saved_document
    attachment_count = len(attachments) + len(generated_files) + (1 if has_saved_document else 0) + len(history_items) + len(extra_items) + len(report_items)
    forward = payload.get("forward_source") or {}
    forwarded_files = [
        {key: file[key] for key in ("file_name", "size_bytes", "sha256")}
        for file in forward.get("attachments", [])
    ]
    attachment_count += len(forwarded_files)
    warnings: list[str] = []
    if not subject:
        warnings.append("Письмо без темы.")
    if (re.search(r"\b(влож|файл|прикреп|attachment|attach)\b", body, flags=re.IGNORECASE)
            and not attachment_count and not waiting_attachment):
        warnings.append("В тексте упоминается вложение, но файлы не выбраны.")
    recipient_domains = {
        item.rsplit("@", 1)[1].lower()
        for item in [*to, *cc, *bcc]
        if "@" in item and item.rsplit("@", 1)[1]
    }
    title = "Ответ на письмо" if action_type == ACTION_OFFICE_MAIL_REPLY else "Отправка письма"
    if action_type == ACTION_OFFICE_MAIL_FORWARD:
        title = "Пересылка письма"
    source = payload.get("reply_source") or {}
    card_preview = {
        "title": title,
        "summary": f"{subject or 'Без темы'} -> {', '.join(to[:3])}{' +' + str(len(to) - 3) if len(to) > 3 else ''}",
        "effects": ["Отправка с вашей почты. Подпись добавится автоматически."],
        "warnings": warnings,
        "mail": {
            "to": to,
            "cc": cc,
            "bcc": bcc,
            "bcc_count": len(bcc),
            "subject": subject,
            "body": body,
            "body_preview": body[:500],
            "delivery_pinned": bool(payload.get("pin_delivery")),
            "mailbox_id": _normalize_text(payload.get("mailbox_id")) or None,
            "reply_to_message_id": _normalize_text(payload.get("reply_to_message_id")) or None,
            "reply_source": {key: source.get(key) for key in ("subject", "sender", "mailbox_email")} if source else None,
            **({"forward_source": {
                **{key: forward.get(key) for key in ("subject", "sender", "mailbox_email", "quote")},
                "attachments": forwarded_files,
            }} if forward else {}),
            "attachment_refs": attachments,
            "generated_files": generated_files,
            "attachment_count": attachment_count,
            **({"from_mail": True} if payload.get("mail_document") else {}),
            "saved_document": (
                {
                    "file_name": _normalize_text(saved_document.get("file_name")) or None,
                    "size": int(saved_document.get("size") or 0),
                    "sha256": _normalize_text(saved_document.get("sha256")) or None,
                }
                if has_saved_document else None
            ),
            "chat_attachment_count": len(attachments),
            "generated_file_count": len(generated_files),
            "recipient_domains": sorted(recipient_domains),
            "signature_auto": True,
        },
    }
    if history_documents is not None:
        # Empty list means the card is still waiting for the employee's pick; the
        # key is absent entirely on ordinary cards without the shared-history flow.
        card_preview["mail"]["history_documents"] = history_items
        card_preview["mail"]["history_scope"] = (
            "shared" if _normalize_text(payload.get("attachment_scope")) == "shared" else "desktop"
        )
    if extra_items:
        card_preview["mail"]["additional_documents"] = extra_items
    if report_items:
        # Names/sizes/digests only: the opaque key, database id and scope digest
        # never leave the server, and no bytes ride the card or the wire.
        card_preview["mail"]["report_documents"] = report_items
        if (report_bundle or {}).get("branch"):
            card_preview["mail"]["report_branch"] = report_bundle["branch"]
        if isinstance((report_bundle or {}).get("period_days"), int):
            card_preview["mail"]["report_period_days"] = int(report_bundle["period_days"])
        if _normalize_text((report_bundle or {}).get("scope")) == "all":
            card_preview["mail"]["report_scope"] = "all"
    required_count = payload.get("required_attachment_count")
    if isinstance(required_count, int) and not isinstance(required_count, bool):
        card_preview["mail"]["required_attachment_count"] = int(required_count)
    if waiting_attachment:
        card_preview["mail"]["requires_attachment"] = True
    return card_preview


def _build_office_mail_preview(*, action_type: str, payload: dict[str, Any]) -> dict[str, Any]:
    to = [item for item in list(payload.get("to") or []) if _normalize_text(item)]
    cc = [item for item in list(payload.get("cc") or []) if _normalize_text(item)]
    subject = _normalize_text(payload.get("subject"))
    title = "Ответ на письмо" if action_type == ACTION_OFFICE_MAIL_REPLY else "Отправка письма"
    return {
        "title": title,
        "summary": f"{subject or 'Без темы'} -> {', '.join(to[:3])}{' +' + str(len(to) - 3) if len(to) > 3 else ''}",
        "effects": ["отправка письма из mailbox текущего пользователя"],
        "mail": {
            "to": to,
            "cc": cc,
            "bcc_count": len(list(payload.get("bcc") or [])),
            "subject": subject,
            "body_preview": _normalize_text(payload.get("body"))[:500],
            "mailbox_id": _normalize_text(payload.get("mailbox_id")) or None,
            "reply_to_message_id": _normalize_text(payload.get("reply_to_message_id")) or None,
        },
    }


def _build_office_task_preview(*, action_type: str, payload: dict[str, Any]) -> dict[str, Any]:
    if action_type == ACTION_OFFICE_TASK_CREATE:
        from backend.ai_chat.draft_documents import task_document_preview

        title = "Создание задачи"
        summary = _normalize_text(payload.get("title"))
        return {
            "title": title,
            "summary": summary,
            "effects": ["создание Hub-задачи", "уведомление участников"],
            "task": {
                **task_document_preview(payload),
                "title": summary,
                "description_preview": _normalize_text(payload.get("description")),
                "assignee_user_id": _to_int(payload.get("assignee_user_id")),
                "assignee_name": _normalize_text(payload.get("assignee_name")) or None,
                "controller_user_id": _to_int(payload.get("controller_user_id")),
                "controller_name": _normalize_text(payload.get("controller_name")) or None,
                "due_at": _normalize_text(payload.get("due_at")) or None,
                "project_id": _normalize_text(payload.get("project_id")) or None,
                "project_name": _normalize_text(payload.get("project_name")) or None,
                "object_id": _normalize_text(payload.get("object_id")) or None,
                "protocol_date": _normalize_text(payload.get("protocol_date")) or None,
                "priority": _normalize_text(payload.get("priority"), "normal"),
            },
        }
    if action_type == ACTION_OFFICE_TASK_COMMENT:
        return {
            "title": "Комментарий к задаче",
            "summary": _normalize_text(payload.get("task_title")) or _normalize_text(payload.get("task_id")),
            "effects": ["добавление комментария к Hub-задаче"],
            "task": {
                "task_id": _normalize_text(payload.get("task_id")),
                "body_preview": _normalize_text(payload.get("body")),
            },
        }
    if action_type == ACTION_OFFICE_TASK_UPDATE:
        changes = []
        for key, label in (("title", "название"), ("description", "описание"), ("due_at", "срок"), ("priority", "приоритет")):
            if _normalize_text(payload.get(key)):
                changes.append(label)
        return {
            "title": "Изменение задачи",
            "summary": f"{_normalize_text(payload.get('task_title')) or _normalize_text(payload.get('task_id'))}: {', '.join(changes) or 'обновление'}",
            "effects": ["изменение параметров Hub-задачи"],
            "task": {
                "task_id": _normalize_text(payload.get("task_id")),
                "title": _normalize_text(payload.get("title")) or None,
                "description_preview": _normalize_text(payload.get("description")) or None,
                "due_at": _normalize_text(payload.get("due_at")) or None,
                "priority": _normalize_text(payload.get("priority")) or None,
            },
        }
    operation = _normalize_text(payload.get("operation"))
    operation_label = {
        "start": "взять в работу",
        "submit": "отправить на проверку",
        "approve": "принять задачу",
        "reject": "вернуть задачу",
    }.get(operation, operation)
    return {
        "title": "Изменение статуса задачи",
        "summary": f"{_normalize_text(payload.get('task_title')) or _normalize_text(payload.get('task_id'))}: {operation_label}",
        "effects": ["изменение статуса Hub-задачи по текущим правилам workflow"],
        "task": {
            "task_id": _normalize_text(payload.get("task_id")),
            "operation": operation,
            "current_status": _normalize_text(payload.get("current_status")) or None,
            "comment": _normalize_text(payload.get("comment")) or None,
        },
    }


def _normalize_report_format(value: Any) -> str:
    file_format = _normalize_text(value).lower().lstrip(".")
    aliases = {
        "excel": "xlsx",
        "xls": "xlsx",
        "word": "docx",
        "document": "docx",
    }
    file_format = aliases.get(file_format, file_format)
    if file_format not in REPORT_FORMAT_CHOICES:
        raise ValueError(f"Unsupported report format: {file_format or 'empty'}")
    return file_format


def _normalize_report_sections(value: Any) -> list[dict[str, str]]:
    sections: list[dict[str, str]] = []
    for item in list(value or []):
        payload = item if isinstance(item, dict) else {}
        heading = _normalize_text(payload.get("heading") or payload.get("title")) or "Section"
        body = _normalize_text(payload.get("body") or payload.get("content") or payload.get("text"))
        if heading or body:
            sections.append({"heading": heading, "body": body})
    return sections[:20]


def _normalize_report_tables(value: Any) -> list[dict[str, Any]]:
    tables: list[dict[str, Any]] = []
    for index, item in enumerate(list(value or []), start=1):
        payload = item if isinstance(item, dict) else {}
        rows = payload.get("rows")
        if not isinstance(rows, list) or not rows:
            continue
        columns = payload.get("columns") if isinstance(payload.get("columns"), list) else []
        tables.append(
            {
                "title": _normalize_text(payload.get("title")) or f"Table {index}",
                "columns": list(columns or []),
                "rows": list(rows or []),
            }
        )
    return tables[:20]


def _report_table_row_count(tables: list[dict[str, Any]]) -> int:
    count = 0
    for table in tables:
        rows = list(table.get("rows") or [])
        if rows and all(isinstance(row, list) for row in rows):
            count += max(0, len(rows) - 1)
        else:
            count += len(rows)
    return count


def _normalize_report_source_file_spec(value: Any) -> dict[str, Any] | None:
    source = value if isinstance(value, dict) else None
    if source is None:
        return None
    metadata = dict(source.get("metadata") or {}) if isinstance(source.get("metadata"), dict) else {}
    metadata.pop("content_b64", None)
    probe_source = {
        "format": "txt",
        "file_name": _normalize_text(source.get("file_name")) or "generated-file",
        "title": _normalize_text(source.get("title")) or None,
        "content": source.get("content"),
        "rows": list(source.get("rows") or []) if isinstance(source.get("rows"), list) else [],
        "columns": list(source.get("columns") or []) if isinstance(source.get("columns"), list) else [],
        "sheets": list(source.get("sheets") or []) if isinstance(source.get("sheets"), list) else [],
        "metadata": metadata,
    }
    normalized = normalize_generated_file_specs([probe_source])[0]
    normalized.pop("format", None)
    normalized.pop("size_bytes", None)
    return normalized


def _normalize_report_payload(payload: dict[str, Any], *, database_id: str | None = None) -> dict[str, Any]:
    source = payload if isinstance(payload, dict) else {}
    title = _normalize_text(source.get("title")) or "Report"
    summary = _normalize_text(source.get("summary"))
    file_name_base = _normalize_text(source.get("file_name_base")) or title or "report"
    normalized_database_id = _normalize_text(source.get("database_id")) or _normalize_text(database_id) or None
    return {
        "title": title,
        "summary": summary,
        "sections": _normalize_report_sections(source.get("sections")),
        "tables": _normalize_report_tables(source.get("tables")),
        "file_name_base": file_name_base,
        "source_tool_results": list(source.get("source_tool_results") or [])[:20],
        "source_file_spec": _normalize_report_source_file_spec(source.get("source_file_spec")),
        "database_id": normalized_database_id,
    }


def _normalize_report_tool_rows(rows: list[dict[str, Any]]) -> list[dict[str, str]]:
    columns: list[dict[str, str]] = []
    columns_set: set[str] = set()
    for row in list(rows or []):
        for key in row.keys():
            normalized = _normalize_text(key)
            if normalized and normalized not in columns_set:
                columns_set.add(normalized)
                columns.append({"key": normalized, "label": normalized})
            if len(columns) >= 20:
                break
        if len(columns) >= 20:
            break
    return columns


def _generic_report_tool_tables_from_results(results: list[dict[str, Any]]) -> list[dict[str, Any]]:
    best_title = ""
    best_rows: list[dict[str, Any]] = []
    for result in list(results or []):
        if not isinstance(result, dict) or not bool(result.get("ok")):
            continue
        tool_id = _normalize_text(result.get("tool_id"))
        if not tool_id or tool_id.startswith("ai.files."):
            continue
        data = result.get("data") if isinstance(result.get("data"), dict) else {}
        candidates: list[list[dict[str, Any]]] = []
        for key in ("items", "rows", "results", "data"):
            value = data.get(key)
            if isinstance(value, list):
                rows = [item for item in list(value or []) if isinstance(item, dict)]
                candidates.append(rows)
        for candidate in candidates:
            if len(candidate) > len(best_rows):
                best_rows = candidate
                best_title = _normalize_text(result.get("tool_id")) or "Data"
    if not best_rows:
        return []
    return [
        {
            "title": best_title or "Data",
            "columns": _normalize_report_tool_rows(best_rows),
            "rows": best_rows,
        }
    ]


def _is_report_source_file_spec_empty_for_format(spec: dict[str, Any] | None, file_format: str) -> bool:
    normalized = spec or {}
    rows = list(normalized.get("rows") or [])
    sheets = list(normalized.get("sheets") or [])
    if file_format == "xlsx":
        return not rows and not sheets and not _normalize_text(normalized.get("content"))
    if file_format == "csv":
        return not rows
    return not rows and not _normalize_text(normalized.get("content"))


def _repair_report_file_spec_with_tool_results(spec: dict[str, Any], source_tool_results: list[dict[str, Any]]) -> dict[str, Any]:
    if not isinstance(spec, dict) or not source_tool_results:
        return spec
    try:
        from backend.ai_chat import service as ai_chat_service

        repaired = ai_chat_service._repair_generated_file_specs_with_tool_data([spec], source_tool_results)
        if repaired and isinstance(repaired[0], dict):
            return repaired[0]
    except Exception:
        return spec
    return spec


def _build_report_format_preview(*, payload: dict[str, Any], database_id: str | None) -> dict[str, Any]:
    tables = _normalize_report_tables(payload.get("tables"))
    source_file_spec = payload.get("source_file_spec") if isinstance(payload.get("source_file_spec"), dict) else {}
    source_rows = list(source_file_spec.get("rows") or [])
    source_sheets = list(source_file_spec.get("sheets") or [])
    source_row_count = len(source_rows) + sum(
        len(list(item.get("rows") or [])) for item in source_sheets if isinstance(item, dict)
    )
    source_results = [item for item in list(payload.get("source_tool_results") or []) if isinstance(item, dict)]
    source_tool_ids = sorted({_normalize_text(item.get("tool_id")) for item in source_results if _normalize_text(item.get("tool_id"))})
    return {
        "title": _normalize_text(payload.get("title")) or "Report",
        "summary": _normalize_text(payload.get("summary")) or "Choose a report format.",
        "database_id": _normalize_text(payload.get("database_id")) or _normalize_text(database_id) or None,
        "formats": list(REPORT_FORMAT_CHOICES),
        "report": {
            "title": _normalize_text(payload.get("title")) or "Report",
            "summary": _normalize_text(payload.get("summary")) or None,
            "table_count": len(tables),
            "row_count": _report_table_row_count(tables) or source_row_count,
            "source": ", ".join(source_tool_ids[:4]) or ("User content" if source_file_spec else "ITinvent"),
            "formats": list(REPORT_FORMAT_CHOICES),
        },
    }


def build_choice_card(
    *,
    conversation_id: str,
    run_id: str,
    requester_user_id: int,
    title: str,
    summary: str,
    choices: list[dict[str, Any]],
    kind: str = "",
) -> dict[str, Any]:
    """Buttons the employee presses instead of typing an answer (for example which of several namesakes).

    ``kind="suggestions"`` marks optional next-step hints: the web client shows them above the composer, not in the bubble.

    Each choice is ``{"label": shown on the button, "reply": text sent to the assistant as the employee's message}``.
    """
    normalized: list[dict[str, str]] = []
    for index, item in enumerate(list(choices or [])[:AI_CHOICE_MAX_OPTIONS]):
        label = _normalize_text((item or {}).get("label"))[:160]
        reply = _normalize_text((item or {}).get("reply")) or label
        if label and reply:
            normalized.append({"id": str(index + 1), "label": label, "reply": reply[:500]})
    if len(normalized) < 2:
        raise ValueError("A choice card needs at least two options")
    return create_pending_action(
        action_type=ACTION_AI_CHOICE,
        conversation_id=conversation_id,
        run_id=run_id,
        requester_user_id=requester_user_id,
        database_id=None,
        payload={"choices": normalized},
        preview={
            "title": _normalize_text(title) or "Выберите вариант",
            "summary": _normalize_text(summary),
            "choices": [{"id": item["id"], "label": item["label"]} for item in normalized],
            **({"kind": kind} if kind else {}),
        },
    )


AI_QUICK_REPLIES_MAX = 4


def build_quick_replies_card(
    *,
    conversation_id: str,
    run_id: str,
    requester_user_id: int,
    replies: Any,
    title: str = "Что дальше?",
) -> dict[str, Any] | None:
    """Buttons with the model's suggested next requests; None when there is nothing to show.

    A message carries one card, so a run that already produced another card (a draft, a format choice)
    keeps it and the suggestions are dropped.
    """
    if not isinstance(replies, list):
        return None
    choices: list[dict[str, str]] = []
    seen: set[str] = set()
    for item in replies:
        if not isinstance(item, dict):
            continue
        label = _normalize_text(item.get("label"))[:60]
        reply = _normalize_text(item.get("reply")) or label
        key = reply.casefold()
        if not label or not reply or key in seen:
            continue
        seen.add(key)
        choices.append({"label": label, "reply": reply})
        if len(choices) >= AI_QUICK_REPLIES_MAX:
            break
    normalized_run_id = _normalize_text(run_id)
    if len(choices) < 2 or not normalized_run_id:
        return None
    with app_session() as session:
        existing = session.execute(
            select(AppAiPendingAction.id)
            .where(AppAiPendingAction.run_id == normalized_run_id)
            .where(AppAiPendingAction.message_id.is_(None))
            .limit(1)
        ).first()
    if existing is not None:
        return None
    try:
        return build_choice_card(
            conversation_id=conversation_id,
            run_id=normalized_run_id,
            requester_user_id=requester_user_id,
            title=title,
            summary="",
            choices=choices,
            kind="suggestions",
        )
    except Exception:
        logger.warning("AI quick replies card was not created: run_id=%s", normalized_run_id, exc_info=True)
        return None


def _execute_ai_choice(*, row: AppAiPendingAction, payload: dict[str, Any], current_user: Any, payload_overrides: dict[str, Any] | None) -> dict[str, Any]:
    _require_permission(current_user, PERM_CHAT_AI_USE)
    chosen_id = _normalize_text((payload_overrides or {}).get("choice"))
    choice = next((item for item in list(payload.get("choices") or []) if _normalize_text(item.get("id")) == chosen_id), None)
    if choice is None:
        raise ValueError("Unknown choice")
    from backend.chat.service import chat_service

    message = chat_service.send_message(
        current_user_id=int(_user_attr(current_user, "id", 0) or 0),
        conversation_id=_normalize_text(row.conversation_id),
        body=_normalize_text(choice.get("reply")),
    )
    return {
        "success": True,
        "choice": choice.get("label"),
        "message_id": _normalize_text(message.get("id")) or None,
        "conversation_id": _normalize_text(row.conversation_id),
    }


def build_report_format_choice(
    *,
    conversation_id: str,
    run_id: str,
    requester_user_id: int,
    database_id: str | None,
    payload: dict[str, Any],
) -> dict[str, Any]:
    normalized_payload = _normalize_report_payload(payload, database_id=database_id)
    return create_pending_action(
        action_type=ACTION_REPORT_FORMAT_CHOICE,
        conversation_id=conversation_id,
        run_id=run_id,
        requester_user_id=requester_user_id,
        database_id=_normalize_text(database_id) or _normalize_text(normalized_payload.get("database_id")) or None,
        payload=normalized_payload,
        preview=_build_report_format_preview(payload=normalized_payload, database_id=database_id),
    )


def _normalize_doc_convert_format(value: object) -> str:
    text = _normalize_text(value).lower().lstrip(".")
    aliases = {
        "word": "docx",
        "document": "docx",
        "doc": "docx",
        "text": "txt",
        "plaintext": "txt",
        "markdown": "md",
        "excel": "xlsx",
        "xls": "xlsx",
    }
    normalized = aliases.get(text, text)
    if normalized not in DOC_CONVERT_FORMAT_CHOICES:
        raise ValueError("Unsupported document convert format")
    return normalized


def _normalize_doc_convert_payload(payload: dict[str, Any]) -> dict[str, Any]:
    formats = [
        item
        for item in list(payload.get("formats") or DOC_CONVERT_FORMAT_CHOICES)
        if _normalize_text(item).lower() in DOC_CONVERT_FORMAT_CHOICES
    ]
    if not formats:
        formats = list(DOC_CONVERT_FORMAT_CHOICES)
    structure_pages = [
        item for item in list(payload.get("structure_pages") or []) if isinstance(item, dict)
    ]
    signatures = [
        item for item in list(payload.get("signatures") or []) if isinstance(item, dict) and item.get("png_b64")
    ]
    return {
        "markdown": str(payload.get("markdown") or ""),
        "title": _normalize_text(payload.get("title")) or "Документ",
        "source_names": [str(item) for item in list(payload.get("source_names") or []) if str(item).strip()],
        "warnings": [str(item) for item in list(payload.get("warnings") or []) if str(item).strip()],
        "table_count": int(payload.get("table_count") or 0),
        "page_count": int(payload.get("page_count") or 0),
        "used_vision": bool(payload.get("used_vision")),
        "formats": formats,
        "structure_pages": structure_pages,
        "signatures": signatures,
        "high_fidelity": bool(payload.get("high_fidelity", True)),
        "verify_fidelity": float(payload.get("verify_fidelity") or 0.0),
    }


def _build_doc_convert_format_preview(payload: dict[str, Any]) -> dict[str, Any]:
    normalized = _normalize_doc_convert_payload(payload)
    summary_parts = [
        f"Страниц: {normalized['page_count']}",
        f"Таблиц: {normalized['table_count']}",
    ]
    if normalized["used_vision"]:
        summary_parts.append("vision")
    if normalized.get("structure_pages"):
        summary_parts.append("high-fidelity")
    fidelity = float(normalized.get("verify_fidelity") or 0.0)
    if fidelity > 0:
        summary_parts.append(f"точность: {fidelity:.0%}")
    if normalized.get("signatures"):
        summary_parts.append(f"подписей: {len(normalized['signatures'])}")
    return {
        "title": "Выберите формат",
        "summary": "Документ распознан. Нажмите нужный формат.",
        "formats": list(normalized["formats"]),
        "format_labels": {key: DOC_CONVERT_FORMAT_LABELS.get(key, key) for key in normalized["formats"]},
        "doc_convert": {
            "title": normalized["title"],
            "page_count": normalized["page_count"],
            "table_count": normalized["table_count"],
            "summary": " · ".join(summary_parts),
            "warnings": list(normalized["warnings"]),
        },
    }


def build_doc_convert_format_choice(
    *,
    conversation_id: str,
    run_id: str,
    requester_user_id: int,
    payload: dict[str, Any],
) -> dict[str, Any]:
    normalized_payload = _normalize_doc_convert_payload(payload)
    if not _normalize_text(normalized_payload.get("markdown")):
        raise ValueError("Converted markdown is empty")
    return create_pending_action(
        action_type=ACTION_DOC_CONVERT_FORMAT_CHOICE,
        conversation_id=conversation_id,
        run_id=run_id,
        requester_user_id=requester_user_id,
        database_id=None,
        payload=normalized_payload,
        preview=_build_doc_convert_format_preview(normalized_payload),
    )


def _execute_doc_convert_format_choice(
    *,
    row: AppAiPendingAction,
    payload: dict[str, Any],
    current_user: Any,
    payload_overrides: dict[str, Any] | None,
) -> dict[str, Any]:
    requester_user_id = int(getattr(row, "requester_user_id", 0) or 0)
    current_user_id = int(_user_attr(current_user, "id", 0) or 0)
    if requester_user_id and requester_user_id != current_user_id:
        raise PermissionError("Only the requester can choose the document format")
    file_format = _normalize_doc_convert_format((payload_overrides or {}).get("format"))
    markdown = str(payload.get("markdown") or "")
    if not markdown.strip():
        raise ValueError("Cached document markdown is empty")
    from backend.ai_chat.doc_convert_runtime import build_upload_from_export, export_converted_markdown

    exported = export_converted_markdown(
        markdown=markdown,
        export_format=file_format,
        source_name=_normalize_text(payload.get("title")) or "document",
        title=_normalize_text(payload.get("title")) or "Документ",
        structure_pages=list(payload.get("structure_pages") or []),
        signatures=list(payload.get("signatures") or []),
    )
    uploads: list[UploadFile] = []
    try:
        uploads = [build_upload_from_export(exported)]
        from backend.chat.service import chat_service

        sender_user_id = _resolve_action_message_sender(row, fallback_user_id=current_user_id)
        body_bits = [f"Файл: {exported.get('file_name')}"]
        for warning in list(exported.get("warnings") or [])[:3]:
            body_bits.append(str(warning))
        message = chat_service.send_files(
            current_user_id=sender_user_id,
            conversation_id=_normalize_text(row.conversation_id),
            body="\n".join(body_bits),
            uploads=uploads,
            reply_to_message_id=_normalize_text(row.message_id) or None,
            defer_push_notifications=True,
        )
        message_id = _normalize_text(message.get("id"))
        if message_id:
            _publish_chat_message_created(conversation_id=_normalize_text(row.conversation_id), message_id=message_id)
        return {
            "success": True,
            "keep_pending": True,
            "format": file_format,
            "message_id": message_id or None,
            "generated_files": [
                {
                    "attachment_id": _normalize_text(item.get("id")) or None,
                    "file_name": _normalize_text(item.get("file_name")) or None,
                    "size_bytes": _to_int(item.get("file_size")),
                }
                for item in list(message.get("attachments") or [])
                if isinstance(item, dict)
            ],
        }
    finally:
        for upload in uploads:
            try:
                upload.file.close()
            except Exception:
                pass



class MailBundleConflictError(ValueError):
    """A same-submission requires_attachment collision with a changed payload.

    A model-correctable tool-level failure (isError result), never a protocol
    error: the model must use the one existing card instead of stacking siblings.
    """


def _waiting_attachment_dedupe_identity(payload: dict[str, Any]) -> dict[str, Any] | None:
    """Scope/recipient dedupe identity of an initial waiting requires_attachment card.

    OpenCode supplies the admitted-input correlation only on the initial dispatch,
    so the fallback deliberately does not depend on it: one waiting bundle card per
    (tab scope, mailbox, exact recipient set), with the server-derived turn hash
    separating distinct user submissions whenever it is known — never authorization.
    """
    # One initial v4 reply per input and original, including a retry that drops a file
    # option. The full payload still has to match for idempotent replay.
    if (payload.get("pin_delivery") is True and payload.get("reply_to_message_id")
            and isinstance(payload.get("reply_source"), dict)
            and re.fullmatch(r"mcpact-0-t[0-9a-f]{16}-", _normalize_text(payload.get("attachment_scope")))):
        return {
            "attachment_turn": _normalize_text(payload.get("attachment_turn")),
            "attachment_scope": payload["attachment_scope"],
            "mailbox_id": payload.get("mailbox_id"),
            "reply_to_message_id": payload["reply_to_message_id"],
        }
    report_keyed = isinstance(payload.get("report_bundle"), dict)
    if ((payload.get("requires_attachment") is not True and not report_keyed) or payload.get("pin_delivery") is not True
            or "history_documents" in payload or payload.get("attachment_parent_id")):
        return None
    scope = _normalize_text(payload.get("attachment_scope"))
    if not scope:
        return None
    return {
        "attachment_turn": _normalize_text(payload.get("attachment_turn")),
        "attachment_scope": scope,
        "mailbox_id": _normalize_text(payload.get("mailbox_id")) or None,
        "to": sorted(str(item).casefold() for item in list(payload.get("to") or [])),
        "cc": sorted(str(item).casefold() for item in list(payload.get("cc") or [])),
        "bcc": sorted(str(item).casefold() for item in list(payload.get("bcc") or [])),
    }


def _attachment_request(payload: dict[str, Any]) -> dict[str, Any]:
    # Retry-equality view of one mail payload: volatile report-bundle internals
    # (store key, generated sizes/digests) never decide whether a retry is the
    # same letter — the requested database/scope/branch/period and exact file
    # names do.
    if not isinstance(payload, dict):
        return payload
    bundle = payload.get("report_bundle")
    if not isinstance(bundle, dict):
        return payload
    return {
        **payload,
        "report_bundle": {
            **{key: bundle.get(key) for key in ("database_id", "scope_digest", "scope", "branch", "period_days")},
            "names": [entry.get("file_name") for entry in (bundle.get("files") or []) if isinstance(entry, dict)],
        },
    }


def _compute_action_dedupe_key(
    *,
    action_type: str,
    database_id: str | None,
    payload: dict[str, Any],
) -> str:
    """Server-computed idempotency key for draft creation (MCP ACT contract blocker 3).

    The key covers everything that makes the business effect distinct — action type,
    target database and the frozen payload — canonicalized so that a retry of the same
    tool call (same normalized arguments in any dict ordering) yields the same key.
    ``requester_user_id``/``conversation_id`` are part of the unique-index scope rather
    than the hash. Array order inside the payload is significant on purpose: dedupe is
    retry protection, not fuzzy semantic matching.
    """
    waiting_identity = (_waiting_attachment_dedupe_identity(payload)
                        if action_type in (ACTION_OFFICE_MAIL_SEND, ACTION_OFFICE_MAIL_REPLY) and payload is not None else None)
    canonical = json.dumps(
        {
            "action_type": _normalize_text(action_type),
            "database_id": _normalize_text(database_id) or "",
            "payload": waiting_identity if waiting_identity is not None else (payload if payload is not None else {}),
        },
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
        default=str,
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _select_active_dedupe_collision(
    session,
    *,
    conversation_id: str,
    requester_user_id: int,
    dedupe_key: str,
) -> AppAiPendingAction | None:
    return session.execute(
        select(AppAiPendingAction).where(
            AppAiPendingAction.conversation_id == conversation_id,
            AppAiPendingAction.requester_user_id == requester_user_id,
            AppAiPendingAction.dedupe_key == dedupe_key,
            AppAiPendingAction.status.in_([ACTION_STATUS_PENDING, ACTION_STATUS_EXECUTING]),
        )
    ).scalars().first()


def _card_with_dedupe_replay_marker(row: AppAiPendingAction) -> dict[str, Any]:
    card = _action_to_card(row)
    card["dedupe_replayed"] = True
    return card


def _check_uncorrelated_attachment_retry(session, conversation_id, user_id, payload, now, action_type):
    """A continuation can lose the input ID after the first tool call.

    Compare under the conversation lock. Two known, distinct inputs are independent;
    if only one input is known, never silently bind a new request to the older letter.
    """
    identity = _waiting_attachment_dedupe_identity(payload)
    if not identity:
        return
    turn = identity.pop("attachment_turn")
    action = AppAiPendingAction
    scope = identity["attachment_scope"]
    match = action.run_id.startswith(scope, autoescape=True)
    live = action.status.in_([ACTION_STATUS_PENDING, ACTION_STATUS_CANCELLED]) & (action.expires_at > now)
    if action_type == ACTION_OFFICE_MAIL_REPLY:
        # A waiting reply and its attached successor use the same dedupe slot.
        # Only the live row counts: the old parent's expiry and cancellation
        # are unrelated to the successor's own lifecycle.
        attached = scope.replace("mcpact-", DESKTOP_MAIL_RUN_PREFIX, 1)
        match |= action.run_id.startswith(attached, autoescape=True)
        live = ((action.status == ACTION_STATUS_PENDING) & (action.expires_at > now)) | (action.status == ACTION_STATUS_EXECUTING)
    waiting = select(action.payload_json, action.status, action.result_json).where(
        action.conversation_id == conversation_id,
        action.requester_user_id == user_id,
        action.action_type == action_type,
        match, live,
    )
    for raw, status, result in session.execute(waiting):
        superseded = status == ACTION_STATUS_CANCELLED
        if superseded and not (_json_loads(result, {}) or {}).get("superseded_by"):
            continue
        other = _waiting_attachment_dedupe_identity(_json_loads(raw, {}) or {})
        if not other:
            continue
        prior_turn = other.pop("attachment_turn")
        if identity != other or (turn and prior_turn and turn != prior_turn):
            continue
        if superseded and not prior_turn:
            # An uncorrelated old draft must not block an unrelated future letter.
            continue
        if superseded or bool(prior_turn) != bool(turn):
            raise MailBundleConflictError("Письмо уже подготовлено. Проверьте статус существующей карточки.")


def create_pending_action(
    *,
    action_type: str,
    conversation_id: str,
    run_id: str,
    requester_user_id: int,
    database_id: str | None,
    payload: dict[str, Any],
    preview: dict[str, Any],
    replace_action_id: str | None = None,
    revision: dict[str, Any] | None = None,
) -> dict[str, Any]:
    action_type = _normalize_text(action_type)
    if action_type in INVENTORY_ACTION_TYPES:
        from backend.ai_chat.inventory_actions import pin_backend

        payload = pin_backend(payload)
    if revision is not None and not replace_action_id:
        raise ValueError(_MAIL_REVISION_CONFLICT)
    now = _utc_now()
    with app_session() as session:
        from backend.ai_chat.access import require_conversation_access
        require_conversation_access(conversation_id, requester_user_id, db=session, lock=True, require_mapping=revision is not None)
        if action_type in (ACTION_OFFICE_MAIL_SEND, ACTION_OFFICE_MAIL_REPLY) and not replace_action_id:
            _check_uncorrelated_attachment_retry(session, conversation_id, requester_user_id, payload, now, action_type)
        new_action_id = str(uuid4())
        if replace_action_id:
            revision_payload = None
            revision_run_id = ""
            revision_message_id = ""
            if revision is not None:
                # Server-resolved correction of one pending new letter: the exact
                # target row, re-read inside this transaction, must be byte-identical
                # to what the resolver validated — anything else is a stale ref and
                # the edit is refused with the same generic conflict as the CAS.
                if (not isinstance(revision, dict) or action_type != ACTION_OFFICE_MAIL_SEND
                        or _normalize_text(revision.get("id")) != _normalize_text(replace_action_id)
                        or not isinstance(revision.get("payload"), dict)
                        or not _normalize_text(revision.get("run_id"))
                        or not _normalize_text(revision.get("message_id"))):
                    raise ValueError(_MAIL_REVISION_CONFLICT)
                scoped = re.fullmatch(r"mcpact-0-t([0-9a-f]{16})-[A-Za-z0-9_-]{16}", _normalize_text(run_id))
                tab = scoped.group(1) if scoped else ""
                if not tab or not _normalize_text(revision.get("run_id")).startswith((f"mcpact-0-t{tab}-", f"desktopmail-0-t{tab}-")):
                    raise ValueError(_MAIL_REVISION_CONFLICT)
                revision_payload = revision["payload"]
                revision_run_id = _normalize_text(revision.get("run_id"))
                revision_message_id = _normalize_text(revision.get("message_id"))
            target_json = session.scalar(
                select(AppAiPendingAction.payload_json).where(
                    AppAiPendingAction.id == replace_action_id,
                    AppAiPendingAction.requester_user_id == requester_user_id,
                    AppAiPendingAction.conversation_id == conversation_id,
                    AppAiPendingAction.status == ACTION_STATUS_PENDING,
                )
            )
            if target_json is not None:
                target_payload = _json_loads(target_json, {}) or {}
                if revision is not None:
                    # Both the full target payload and the exact pin dict — key
                    # presence included — must match what the server re-read;
                    # anything less is a stale or forged edit, never a bypass.
                    if target_payload != revision_payload:
                        raise ValueError(_MAIL_REVISION_CONFLICT)
                    def _pin_dict(document):
                        return {key: document[key] for key in _MAIL_REVISION_PINS if key in document}
                    if _pin_dict(target_payload) != _pin_dict(payload or {}):
                        raise ValueError(_MAIL_REVISION_CONFLICT)
                target_ref = target_payload.get("saved_document") if isinstance(target_payload.get("saved_document"), dict) else {}
                target_needs_file = bool(target_payload.get("requires_attachment")) or bool(_normalize_text((target_ref or {}).get("file_id"))) or "report_bundle" in target_payload or "mail_document" in target_payload
                new_ref = payload.get("saved_document") if isinstance(payload, dict) and isinstance(payload.get("saved_document"), dict) else {}
                server_attach = (
                    isinstance(payload, dict)
                    and _normalize_text(payload.get("attachment_parent_id")) == _normalize_text(replace_action_id)
                    and bool(target_payload.get("requires_attachment"))
                )
                if action_type in TASK_DOCUMENT_ACTIONS:
                    fixed = {k: v for k, v in target_payload.items() if k not in ("requires_attachment", "required_attachment_count")}
                    rebound = {k: v for k, v in payload.items() if k not in ("attachment_parent_id", "saved_document", "additional_documents")}
                    if (not server_attach or not new_ref.get("file_id") or fixed != rebound
                            or fixed.get("attachment_scope") != run_id[:-16]):
                        raise ValueError("Обновите карточку и выберите файлы заново.")
                if revision is None and "history_documents" in target_payload:
                    # Waiting and bound history cards alike are protected from ANY
                    # replacement except the server attach/remove flow superseding
                    # the exact parent — tool edits can never drop or substitute
                    # the pinned shared documents.
                    server_history_attach = (
                        isinstance(payload, dict)
                        and isinstance(payload.get("history_documents"), list)
                        and _normalize_text(payload.get("history_parent_id")) == _normalize_text(replace_action_id)
                    )
                    if not server_history_attach:
                        raise ValueError("Черновик уже отправлен, заменён, истёк или недоступен. Обновите карточку.")
                elif revision is None and target_needs_file and not (server_attach and _normalize_text((new_ref or {}).get("file_id"))):
                    # A replacement that cannot carry the verified file forward would
                    # silently drop the required or already attached document. Only the
                    # server-side attach flow (which re-pins the checked file onto a
                    # still-waiting target) may supersede such a card; model-driven
                    # edits are refused with the same generic conflict as the CAS.
                    raise ValueError("Черновик уже отправлен, заменён, истёк или недоступен. Обновите карточку.")
            replace_filters = [
                AppAiPendingAction.id == replace_action_id,
                AppAiPendingAction.conversation_id == conversation_id,
                AppAiPendingAction.requester_user_id == requester_user_id,
                AppAiPendingAction.action_type.in_(
                    (action_type,) if action_type in TASK_DOCUMENT_ACTIONS and payload.get("attachment_parent_id")
                    else (*OFFICE_MAIL_ACTIONS, ACTION_CHAT_MESSAGE_SEND)
                ),
                AppAiPendingAction.status == ACTION_STATUS_PENDING,
                AppAiPendingAction.expires_at > now,
            ]
            if payload.get("attachment_parent_id"):
                # The attachment replacement cannot switch a reply into a new letter.
                replace_filters.append(AppAiPendingAction.action_type == action_type)
            if revision is not None:
                # A correction cancels exactly the server-resolved row: the scoped
                # run id, the send action type and the attached message all match,
                # so a stale or foreign ref can never supersede the wrong card.
                replace_filters.extend([
                    AppAiPendingAction.run_id == revision_run_id,
                    AppAiPendingAction.action_type == ACTION_OFFICE_MAIL_SEND,
                    AppAiPendingAction.message_id == revision_message_id,
                ])
            replaced = session.execute(
                update(AppAiPendingAction).where(
                    *replace_filters,
                ).values(
                    status=ACTION_STATUS_CANCELLED,
                    result_json=_json_dumps({"superseded_by": new_action_id}),
                    updated_at=now,
                ).execution_options(synchronize_session=False)
            )
            if int(replaced.rowcount or 0) != 1:
                raise ValueError("Черновик уже отправлен, заменён, истёк или недоступен. Обновите карточку.")
        dedupe_key = _compute_action_dedupe_key(action_type=action_type, database_id=database_id, payload=payload)
        waiting_keyed = (action_type in (ACTION_OFFICE_MAIL_SEND, ACTION_OFFICE_MAIL_REPLY)
                         and _waiting_attachment_dedupe_identity(payload) is not None)
        normalized_conversation_id = _normalize_text(conversation_id)
        normalized_requester_user_id = int(requester_user_id or 0)
        # Rows can stay status='pending' past expires_at until something touches them;
        # the partial unique index cannot express "not expired", so logically expired
        # collisions are reaped here first — otherwise one abandoned draft would block
        # its key forever.
        session.execute(
            update(AppAiPendingAction).where(
                AppAiPendingAction.conversation_id == normalized_conversation_id,
                AppAiPendingAction.requester_user_id == normalized_requester_user_id,
                AppAiPendingAction.dedupe_key == dedupe_key,
                AppAiPendingAction.status == ACTION_STATUS_PENDING,
                AppAiPendingAction.expires_at <= now,
            ).values(status=ACTION_STATUS_EXPIRED, updated_at=now)
        )
        existing = _select_active_dedupe_collision(
            session,
            conversation_id=normalized_conversation_id,
            requester_user_id=normalized_requester_user_id,
            dedupe_key=dedupe_key,
        )
        if existing is not None:
            if revision is not None:
                raise ValueError("Черновик уже отправлен, заменён, истёк или недоступен. Обновите карточку.")
            if waiting_keyed and _attachment_request(_json_loads(existing.payload_json, {}) or {}) != _attachment_request(payload):
                # One submission, one recipient set, one waiting bundle card: a changed
                # letter is a refusal — never stack siblings, never mutate the prior card.
                raise MailBundleConflictError("Для этого запроса уже подготовлено одно письмо с вложениями. Не создавайте отдельные письма для каждого отчёта. Проверьте карточку.")
            # Idempotent replay: a timeout/retry of the same draft creation returns the
            # surviving card instead of inserting a duplicate. The original run/message
            # linkage is preserved; within-run retries re-attach naturally because the
            # run_id matches.
            return _card_with_dedupe_replay_marker(existing)
        row = AppAiPendingAction(
            id=new_action_id,
            action_type=_normalize_text(action_type),
            status=ACTION_STATUS_PENDING,
            conversation_id=normalized_conversation_id,
            run_id=_normalize_text(run_id),
            message_id=None,
            requester_user_id=normalized_requester_user_id,
            database_id=_normalize_text(database_id) or None,
            payload_json=_json_dumps(payload),
            preview_json=_json_dumps(preview),
            result_json="{}",
            error_text=None,
            expires_at=now + DRAFT_EXPIRES_IN,
            dedupe_key=dedupe_key,
            executed_by_user_id=None,
            created_at=now,
            updated_at=now,
        )
        session.add(row)
        try:
            # The conversation lock serializes same-conversation creates, so the
            # pre-check above is the common path; the partial unique index is the
            # database-enforced backstop for anything the lock does not cover. The
            # savepoint keeps the surrounding transaction usable after a conflict.
            with session.begin_nested():
                session.flush()
        except IntegrityError:
            winner = _select_active_dedupe_collision(
                session,
                conversation_id=normalized_conversation_id,
                requester_user_id=normalized_requester_user_id,
                dedupe_key=dedupe_key,
            )
            if winner is not None and winner.id != new_action_id:
                if revision is not None:
                    raise ValueError("Черновик уже отправлен, заменён, истёк или недоступен. Обновите карточку.")
                if waiting_keyed and _attachment_request(_json_loads(winner.payload_json, {}) or {}) != _attachment_request(payload):
                    raise MailBundleConflictError("Для этого запроса уже подготовлено одно письмо с вложениями. Не создавайте отдельные письма для каждого отчёта. Проверьте карточку.")
                return _card_with_dedupe_replay_marker(winner)
            raise
        return _action_to_card(row)


def attach_run_actions_to_message(
    *, run_id: str, message_id: str, sibling_message: Callable[[str], str] | None = None,
) -> list[dict[str, Any]]:
    normalized_run_id = _normalize_text(run_id)
    normalized_message_id = _normalize_text(message_id)
    if not normalized_run_id or not normalized_message_id:
        return []
    now = _utc_now()
    with app_session() as session:
        query = select(AppAiPendingAction).where(AppAiPendingAction.run_id == normalized_run_id)
        if sibling_message is None:
            query = query.where(AppAiPendingAction.message_id.is_(None))
        rows = list(session.scalars(query.order_by(AppAiPendingAction.created_at, AppAiPendingAction.id)))
        if len(rows) <= 1 or sibling_message is None:
            attached = []
            for row in rows:
                if not row.message_id:
                    row.message_id = normalized_message_id
                    row.updated_at = now
                    attached.append(_action_to_card(row))
            return attached
        action_ids = [row.id for row in rows]

    # Chat commits separately. Create all sibling messages outside the APP
    # transaction, then publish the links together. A retry uses the same IDs.
    targets = {action_ids[0]: normalized_message_id}
    for action_id in action_ids[1:]:
        targets[action_id] = sibling_message(action_id)
    if not all(targets.values()) or len(set(targets.values())) != len(targets):
        raise ValueError("Missing or duplicate action message")
    with app_session() as session:
        attached = []
        for action_id, target in targets.items():
            changed = session.execute(update(AppAiPendingAction).where(
                AppAiPendingAction.id == action_id, AppAiPendingAction.run_id == normalized_run_id,
                AppAiPendingAction.message_id.is_(None),
            ).values(message_id=target, updated_at=now))
            if changed.rowcount == 1:
                attached.append(_action_to_card(session.get(AppAiPendingAction, action_id)))
        return attached


def get_action_card_for_message(message_id: str) -> dict[str, Any] | None:
    normalized_message_id = _normalize_text(message_id)
    if not normalized_message_id:
        return None
    cards = get_action_cards_for_messages([normalized_message_id])
    return cards.get(normalized_message_id)


def redisplay_pending_action(*, action_id: str, conversation_id: str, requester_user_id: int,
                            message_id: str) -> dict[str, Any]:
    """Move the same pending card to the retry response, without extending its TTL."""
    now = _utc_now()
    with app_session() as session:
        from backend.ai_chat.access import require_conversation_access
        require_conversation_access(conversation_id, requester_user_id, db=session, lock=True)
        changed = session.execute(update(AppAiPendingAction).where(
            AppAiPendingAction.id == action_id,
            AppAiPendingAction.conversation_id == conversation_id,
            AppAiPendingAction.requester_user_id == int(requester_user_id),
            AppAiPendingAction.status == ACTION_STATUS_PENDING,
            AppAiPendingAction.expires_at > now,
        ).values(message_id=message_id, updated_at=now))
        if int(changed.rowcount or 0) != 1:
            raise ValueError("Черновик уже отправлен, заменён, истёк или недоступен. Обновите карточку.")
        return _action_to_card(session.get(AppAiPendingAction, action_id))


def get_action_cards_for_messages(message_ids: list[str]) -> dict[str, dict[str, Any]]:
    normalized_ids = []
    seen: set[str] = set()
    for raw_id in list(message_ids or []):
        normalized_message_id = _normalize_text(raw_id)
        if not normalized_message_id or normalized_message_id in seen:
            continue
        seen.add(normalized_message_id)
        normalized_ids.append(normalized_message_id)
    if not normalized_ids:
        return {}

    with app_session() as session:
        rows = list(
            session.execute(
                select(AppAiPendingAction)
                .where(AppAiPendingAction.message_id.in_(normalized_ids))
                .order_by(
                    AppAiPendingAction.message_id.asc(),
                    AppAiPendingAction.created_at.desc(),
                    AppAiPendingAction.id.desc(),
                )
            ).scalars()
        )
        cards_by_message_id: dict[str, dict[str, Any]] = {}
        _reconcile_mail_action_results(session, rows)
        for row in rows:
            normalized_message_id = _normalize_text(row.message_id)
            if not normalized_message_id or normalized_message_id in cards_by_message_id:
                continue
            _set_expired_if_needed(row)
            cards_by_message_id[normalized_message_id] = _action_to_card(row)
        session.flush()
        return cards_by_message_id


InventoryMatches = dict[tuple[str, int], dict[str, Any]]


def build_transfer_draft(
    *,
    conversation_id: str,
    run_id: str,
    requester_user_id: int,
    database_id: str,
    payload: dict[str, Any],
    equipment_matches: InventoryMatches | None = None,
) -> dict[str, Any]:
    inv_nos = _normalized_inv_nos_or_raise(payload)
    items = _load_equipment_items_or_raise(inv_nos, database_id, equipment_matches)
    if any(_row_get(item, "qty") not in (None, 1) for item in items):
        raise ValueError("Для передачи по акту у каждой записи должна быть одна единица оборудования.")
    expected = {inv: queries.equipment_change_snapshot(item) for inv, item in zip(inv_nos, items)}

    target_employee_name = _normalize_text(payload.get("new_employee"))
    target_employee_no = _to_int(payload.get("new_employee_no"))
    if target_employee_no is None and target_employee_name:
        target_employee_no = queries.get_unique_owner_no_by_name(target_employee_name, database_id)
    if target_employee_no is None:
        raise ValueError("Target employee is not resolved exactly. Ask the user to choose an existing employee.")
    target_owner = queries.get_owner_by_no(int(target_employee_no), database_id)
    if not target_owner:
        raise ValueError("Target employee was not found")
    owner = queries.transfer_owner_snapshot(target_owner)
    department = _normalize_text(payload.get("new_employee_dept"))
    if not owner["owner_display_name"] or owner["owner_display_name"].casefold() != target_employee_name.casefold():
        raise ValueError("ФИО и номер получателя не совпадают. Уточните сотрудника.")
    if department and department.casefold() != owner["owner_dept"].casefold():
        raise ValueError("Подразделение получателя не совпадает. Уточните сотрудника.")
    branch_no, loc_no = (_to_int(payload.get(key)) for key in ("branch_no", "loc_no"))
    if any(_normalize_text(payload.get(key)) and _to_int(payload[key]) is None for key in ("branch_no", "loc_no")):
        raise ValueError("Укажите номер филиала и помещения из справочника.")

    from backend.ai_chat.inventory_actions import reviewed_destination
    controller, destination = reviewed_destination(database_id, branch_no, loc_no, expected)
    normalized_payload = {
        "inv_nos": inv_nos,
        "expected_items": expected,
        "expected_owner": owner,
        "expected_controller": controller,
        "expected_location": destination,
        "new_employee": owner["owner_display_name"],
        "new_employee_no": int(target_employee_no),
        "new_employee_dept": owner["owner_dept"] or None,
        "branch_no": branch_no,
        "loc_no": loc_no,
        "comment": _normalize_text(payload.get("comment")) or None,
    }
    preview = _build_transfer_preview(
        payload=normalized_payload,
        database_id=database_id,
        items=items,
        target_owner=target_owner,
    )
    return create_pending_action(
        action_type=ACTION_TRANSFER,
        conversation_id=conversation_id,
        run_id=run_id,
        requester_user_id=requester_user_id,
        database_id=database_id,
        payload=normalized_payload,
        preview=preview,
    )


def _row_get(row: dict[str, Any], *keys: str) -> Any:
    """Case-insensitive multi-key lookup for legacy rows with unstable casing."""
    lowered = {str(key).lower(): value for key, value in row.items()}
    for key in keys:
        value = lowered.get(key.lower())
        if value not in (None, ""):
            return value
    return None


def _resolve_named_reference(
    *,
    rows_loader,
    raw_no: Any,
    raw_name: Any,
    no_keys: tuple[str, ...],
    name_keys: tuple[str, ...],
    by_no_loader,
    label: str,
) -> tuple[int, str]:
    """Resolve a directory entry either by number or by exact (case-insensitive) name."""
    resolved_no = _to_int(raw_no)
    wanted = _normalize_text(raw_name).casefold()
    if _normalize_text(raw_no) and resolved_no is None:
        raise ValueError(f"{label} number is invalid")
    if resolved_no is not None:
        row = by_no_loader(resolved_no)
        if not row:
            raise ValueError(f"{label} with number {resolved_no} was not found")
        name = _normalize_text(_row_get(row, *name_keys))
        if wanted and name.casefold() != wanted:
            raise ValueError(f"{label} name and number do not match. Check the directory before retrying.")
        return int(resolved_no), name or str(resolved_no)

    if not wanted:
        raise ValueError(f"{label} is required")
    matches = [
        row for row in rows_loader() or []
        if _normalize_text(_row_get(row, *name_keys)).casefold() == wanted
    ]
    if len(matches) != 1:
        raise ValueError(
            f"{label} '{_normalize_text(raw_name)}' is not resolved exactly. "
            "Ask the user to choose an existing value."
        )
    row = matches[0]
    number = _to_int(_row_get(row, *no_keys))
    if number is None:
        raise ValueError(f"{label} '{_normalize_text(raw_name)}' has no number")
    return int(number), _normalize_text(_row_get(row, *name_keys))


def _require_equipment_match(database_id: str, expected: dict[str, Any], matches: InventoryMatches | None) -> None:
    if matches is not None and matches.get((database_id, expected["id"])) != expected:
        raise ValueError("Оборудование не совпадает с результатом поиска. Уточните инвентарный номер.")


def _load_equipment_items_or_raise(
    inv_nos: list[str], database_id: str, matches: InventoryMatches | None,
) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    missing: list[str] = []
    for inv_no in inv_nos:
        item = queries.get_equipment_by_inv(inv_no, database_id)
        if isinstance(item, dict):
            if not _to_int(_row_get(item, "id")) or _normalize_inventory_number_text(_row_get(item, "inv_no")) != inv_no:
                raise ValueError(f"Cannot verify equipment identity: {inv_no}")
            _require_equipment_match(database_id, queries.work_equipment_snapshot(item), matches)
            items.append(item)
        else:
            missing.append(inv_no)
    if missing:
        raise ValueError(f"Equipment not found: {', '.join(missing)}")
    return items


def _normalized_inv_nos_or_raise(payload: dict[str, Any]) -> list[str]:
    inv_nos: list[str] = []
    for raw in list(payload.get("inv_nos") or []):
        inv_no = _normalize_inventory_number_text(raw)
        if inv_no and inv_no not in inv_nos:
            inv_nos.append(inv_no)
    if not inv_nos:
        raise ValueError("inv_nos is required")
    return inv_nos


def _equipment_item_brief(item: dict[str, Any]) -> dict[str, Any]:
    return {
        "inv_no": _normalize_inventory_number_text(item.get("INV_NO") or item.get("inv_no")),
        "name": _normalize_text(item.get("ITEM_NAME") or item.get("MODEL_NAME") or item.get("model_name")),
        "owner": _normalize_text(item.get("FIO") or item.get("employee_name") or item.get("OWNER_DISPLAY_NAME")),
        "serial_no": _normalize_text(_row_get(item, "serial_no")),
        "status": _normalize_text(_row_get(item, "status", "status_name")),
        "branch": _normalize_text(_row_get(item, "branch_name")),
        "location": _normalize_text(_row_get(item, "location", "location_name")),
    }


def build_status_change_draft(
    *,
    conversation_id: str,
    run_id: str,
    requester_user_id: int,
    database_id: str,
    payload: dict[str, Any],
    equipment_matches: InventoryMatches | None = None,
) -> dict[str, Any]:
    inv_nos = _normalized_inv_nos_or_raise(payload)
    items = _load_equipment_items_or_raise(inv_nos, database_id, equipment_matches)

    status_no, status_name = _resolve_named_reference(
        rows_loader=lambda: queries.get_all_statuses(database_id),
        raw_no=payload.get("new_status_no"),
        raw_name=payload.get("new_status"),
        no_keys=("status_no", "id"),
        name_keys=("status_name", "status", "name", "descr"),
        by_no_loader=lambda number: queries.get_status_by_no(number, database_id),
        label="Status",
    )

    normalized_payload = {
        "inv_nos": inv_nos,
        "expected_items": {inv: queries.equipment_change_snapshot(item) for inv, item in zip(inv_nos, items)},
        "new_status": status_name,
        "new_status_no": int(status_no),
        "comment": _normalize_text(payload.get("comment")) or None,
    }
    preview = {
        "title": "Изменение статуса оборудования",
        "summary": f"Установить статус «{status_name}» для {len(items)} поз.",
        "database_id": database_id,
        "effects": ["смена статуса оборудования", "запись в историю"],
        "items": [_equipment_item_brief(item) for item in items],
        "target": {
            "status_no": int(status_no),
            "name": status_name,
        },
        "comment": normalized_payload["comment"],
    }
    return create_pending_action(
        action_type=ACTION_STATUS_CHANGE,
        conversation_id=conversation_id,
        run_id=run_id,
        requester_user_id=requester_user_id,
        database_id=database_id,
        payload=normalized_payload,
        preview=preview,
    )


def build_location_change_draft(
    *,
    conversation_id: str,
    run_id: str,
    requester_user_id: int,
    database_id: str,
    payload: dict[str, Any],
    equipment_matches: InventoryMatches | None = None,
) -> dict[str, Any]:
    inv_nos = _normalized_inv_nos_or_raise(payload)
    items = _load_equipment_items_or_raise(inv_nos, database_id, equipment_matches)

    branch_no, branch_name = _resolve_named_reference(
        rows_loader=lambda: queries.get_all_branches(database_id),
        raw_no=payload.get("new_branch_no"),
        raw_name=payload.get("new_branch"),
        no_keys=("branch_no", "branch_id", "id"),
        name_keys=("branch_name", "branch", "name"),
        by_no_loader=lambda number: queries.get_branch_by_no(number, database_id),
        label="Branch",
    )

    location_no, location_name = _resolve_named_reference(
        rows_loader=lambda: queries.get_all_locations(database_id, branch_no=branch_no),
        raw_no=payload.get("new_location_no"),
        raw_name=payload.get("new_location"),
        no_keys=("loc_no", "location_no", "location_id", "id"),
        name_keys=("loc_name", "location", "location_name", "name", "descr"),
        by_no_loader=lambda number: queries.get_location_by_no(number, database_id),
        label="Location",
    )
    if not queries.is_location_in_branch(location_no, branch_no, database_id):
        raise ValueError("Target location does not belong to the target branch")

    normalized_payload = {
        "inv_nos": inv_nos,
        "expected_items": {inv: queries.equipment_change_snapshot(item) for inv, item in zip(inv_nos, items)},
        "new_branch": branch_name,
        "new_branch_no": int(branch_no),
        "new_location": location_name,
        "new_location_no": int(location_no),
        "comment": _normalize_text(payload.get("comment")) or None,
    }
    preview = {
        "title": "Перемещение оборудования",
        "summary": f"Переместить {len(items)} поз. в {branch_name}, {location_name}",
        "database_id": database_id,
        "effects": ["смена филиала и локации оборудования", "запись в историю"],
        "items": [_equipment_item_brief(item) for item in items],
        "target": {
            "branch_no": int(branch_no),
            "branch_name": branch_name,
            "location_no": int(location_no),
            "location_name": location_name,
        },
        "comment": normalized_payload["comment"],
    }
    return create_pending_action(
        action_type=ACTION_LOCATION_CHANGE,
        conversation_id=conversation_id,
        run_id=run_id,
        requester_user_id=requester_user_id,
        database_id=database_id,
        payload=normalized_payload,
        preview=preview,
    )


def _normalize_inventory_number_text(value: Any) -> str:
    """Inventory numbers are stored as FLOAT in the legacy database, so raw
    values surface as "157526.0".  Normalize integral floats to their canonical
    integer text for exact matching; non-numeric values pass through unchanged."""
    text = _normalize_text(value)
    if not text:
        return ""
    try:
        numeric = float(text)
    except (TypeError, ValueError):
        return text
    if numeric.is_integer():
        return str(int(numeric))
    return text


def _resolve_consumable_item(*, database_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    item_id = _to_int(payload.get("item_id"))
    inv_no = _normalize_inventory_number_text(payload.get("inv_no"))
    if item_id is None and not inv_no:
        raise ValueError("item_id or inv_no is required")
    rows = queries.get_consumables_lookup(
        db_id=database_id, item_id=item_id, inv_no=inv_no, only_positive_qty=False, limit=2,
    )
    matches = []
    for row in rows or []:
        row_item_id = _to_int(row.get("ID") or row.get("id"))
        row_inv_no = _normalize_inventory_number_text(row.get("INV_NO") or row.get("inv_no"))
        # Every selector the caller supplied must match the same row; conflicting
        # identifiers must never silently pick one of the candidates.
        if item_id is not None and row_item_id != item_id:
            continue
        if inv_no and row_inv_no != inv_no:
            continue
        matches.append(row)
    if len(matches) == 1:
        return matches[0]
    if len(matches) > 1:
        raise ValueError("Ambiguous consumable item; specify a single item id or inventory number")
    raise ValueError("Consumable item was not found")


def build_consumable_draft(
    *,
    action_type: str,
    conversation_id: str,
    run_id: str,
    requester_user_id: int,
    database_id: str,
    payload: dict[str, Any],
    stock_matches: InventoryMatches | None = None,
) -> dict[str, Any]:
    qty = _to_int(payload.get("qty"))
    if qty is None or qty < 0 or (action_type == ACTION_CONSUMABLE_CONSUME and qty <= 0):
        raise ValueError("Invalid qty")
    item = _resolve_consumable_item(database_id=database_id, payload=payload)
    expected = queries.consumable_snapshot(item)
    if stock_matches is not None and stock_matches.get((database_id, expected["id"])) != expected:
        raise ValueError("Уточните расходник: запись или остаток не совпадают с результатом поиска.")
    if action_type == ACTION_CONSUMABLE_CONSUME and expected["qty"] < qty:
        raise ValueError("Insufficient consumable quantity")
    normalized_payload = {
        "item_id": expected["id"],
        "inv_no": expected["inv_no"],
        "expected_item": expected,
        "qty": qty,
        "reason": _normalize_text(payload.get("reason")) or None,
    }
    return create_pending_action(
        action_type=action_type,
        conversation_id=conversation_id,
        run_id=run_id,
        requester_user_id=requester_user_id,
        database_id=database_id,
        payload=normalized_payload,
        preview=_build_consumable_preview(
            action_type=action_type,
            payload=normalized_payload,
            database_id=database_id,
            item=item,
        ),
    )


SAVED_DOCUMENT_MAX_BYTES = 8 * 1024 * 1024


class SavedDocumentUnavailableError(Exception):
    """The pinned saved document is not ready, was replaced or is no longer readable.

    Raised both at draft creation (the portal maps it to a fixed 409 without
    internals) and at confirm time, where the generic failure path fails the card
    closed — mail with a missing or substituted attachment must never leave.
    """


class SavedDocumentPendingError(SavedDocumentUnavailableError):
    def __init__(self, status: str):
        super().__init__('saved document is not ready')
        self.status = status


def _load_checked_saved_document(*, current_user: Any, ref: Any) -> tuple[str, bytes, dict[str, Any]]:
    """Read the owner-pinned file server-side and verify it against the pinned reference.

    Returns (trusted_name, checked_bytes, full_ref). The trusted name always comes
    from the server-side download payload, never from the client. File IO and the
    hash run outside any app DB transaction (get_download opens and closes its own
    short session; read_bounded_download is pure storage IO).
    """
    if not isinstance(ref, dict):
        raise SavedDocumentUnavailableError("saved document reference is invalid")
    file_id = _normalize_text(ref.get("file_id"))
    expected_sha = _normalize_text(ref.get("sha256")).lower()
    if not file_id or len(expected_sha) != 64:
        raise SavedDocumentUnavailableError("saved document reference is incomplete")
    user_id = int(_user_attr(current_user, "id", 0) or 0)

    def saved_document_snapshot():
        try:
            return my_files_service.get_download(file_id=file_id, user_id=user_id, owner_only=True)
        except MyFilesDownloadPendingError as exc:
            raise SavedDocumentPendingError(exc.status) from exc
        except Exception as exc:
            raise SavedDocumentUnavailableError("saved document is unavailable") from exc

    payload = saved_document_snapshot()
    if not _normalize_text(payload.blob_id) or not _normalize_text(payload.file_id):
        raise SavedDocumentUnavailableError("saved document storage revision is missing")
    try:
        checked = my_files_service.read_bounded_download(payload, limit=SAVED_DOCUMENT_MAX_BYTES)
    except Exception as exc:
        raise SavedDocumentUnavailableError("saved document could not be read") from exc
    digest = hashlib.sha256(checked).hexdigest()
    if digest != expected_sha:
        raise SavedDocumentUnavailableError("saved document content changed")
    strict_fields = (
        ("blob_id", _normalize_text(payload.blob_id)),
        ("file_name", _normalize_text(payload.file_name)),
        ("file_id", _normalize_text(payload.file_id)),
    )
    for field, actual in strict_fields:
        expected = _normalize_text(ref.get(field))
        if expected and expected != actual:
            raise SavedDocumentUnavailableError("saved document was replaced")
    expected_size = int(ref.get("size") or 0)
    if expected_size and expected_size != len(checked):
        raise SavedDocumentUnavailableError("saved document size changed")
    # Trash and version history retain readable blobs. Recheck the owner-scoped
    # snapshot after storage I/O and hashing, without rereading the bytes.
    if saved_document_snapshot() != payload:
        raise SavedDocumentUnavailableError("saved document was replaced")
    trusted_name = _normalize_text(payload.file_name) or "document.bin"
    full_ref = {
        "file_id": _normalize_text(payload.file_id),
        "blob_id": _normalize_text(payload.blob_id),
        "file_name": trusted_name,
        "size": len(checked),
        "sha256": digest,
    }
    return trusted_name, checked, full_ref


def _normalize_saved_document_pin(saved_document: Any) -> dict[str, Any]:
    """Validate the immutable five-field server-owned pin shared by mail/chat drafts."""
    if not isinstance(saved_document, dict):
        raise ValueError("saved_document must be a server-built reference dict")
    pinned_ref = {
        "file_id": _normalize_text(saved_document.get("file_id")),
        "blob_id": _normalize_text(saved_document.get("blob_id")),
        "file_name": _normalize_text(saved_document.get("file_name")),
        "size": int(saved_document.get("size") or 0),
        "sha256": _normalize_text(saved_document.get("sha256")).lower(),
    }
    if not pinned_ref["file_id"] or not pinned_ref["blob_id"] or len(pinned_ref["sha256"]) != 64 or pinned_ref["size"] <= 0:
        raise ValueError("saved_document reference is incomplete")
    return pinned_ref


def build_office_mail_draft(
    *,
    action_type: str,
    conversation_id: str,
    run_id: str,
    requester_user_id: int,
    payload: dict[str, Any],
    saved_document: dict[str, Any] | None = None,
    pin_delivery: bool = False,
    helpdesk_mail: bool = False,
    mail_document: dict[str, Any] | None = None,
    reply_source_pin: dict[str, Any] | None = None,
    forward_source_pin: dict[str, Any] | None = None,
    review: dict[str, Any] | None = None,
    requires_attachment: bool = False,
    attachment_parent_id: str | None = None,
    history_documents: list[dict[str, Any]] | None = None,
    history_parent_id: str | None = None,
    additional_documents: list[dict[str, Any]] | None = None,
    required_attachment_count: int | None = None,
    attachment_turn: str | None = None,
    report_bundle: dict[str, Any] | None = None,
    revision: dict[str, Any] | None = None,
) -> dict[str, Any]:
    if action_type not in OFFICE_MAIL_ACTIONS:
        raise ValueError(f"Unsupported office mail action_type: {action_type}")
    if revision is not None and (
        action_type != ACTION_OFFICE_MAIL_SEND or not pin_delivery or helpdesk_mail
        or saved_document is not None or requires_attachment or attachment_parent_id is not None
        or history_documents is not None or history_parent_id is not None
    ):
        raise ValueError("revision edits are only supported for a delivery-pinned new-mail draft")
    payload = dict(payload or {})
    # The attachment requirement and its session scope are server-owned state:
    # the tool arguments always carry the raw flag (model_dump), so it is popped
    # here and only the validated dedicated keyword may re-establish it.
    payload.pop("requires_attachment", None)
    payload.pop("attachment_scope", None)
    # Same server-owned rule for the shared-history selector words: the model may
    # request resolution, but only the validated builder keyword carries the pins.
    payload.pop("attachment_version", None)
    payload.pop("attachment_name", None)
    if "attachment_parent_id" in payload:
        raise ValueError("attachment_parent_id is server-owned and cannot be supplied in payload")
    if "history_documents" in payload or "history_parent_id" in payload:
        raise ValueError("history_documents is server-owned and cannot be supplied in payload")
    to = [_normalize_text(item) for item in list(payload.get("to") or []) if _normalize_text(item)]
    if not to:
        raise ValueError("At least one recipient is required")
    subject = _normalize_text(payload.get("subject"))
    body = _normalize_text(payload.get("body"))
    if not subject:
        raise ValueError("subject is required")
    if not body and action_type != ACTION_OFFICE_MAIL_FORWARD:
        raise ValueError("body is required")
    if "saved_document" in (payload or {}):
        # The pin is server-owned: it must never arrive through tool arguments or the
        # generic payload channel, only through the dedicated builder keyword.
        raise ValueError("saved_document is server-owned and cannot be supplied in payload")
    if "pin_delivery" in (payload or {}):
        # Same server-owned rule for the delivery pin: only the dedicated builder
        # keyword may set it, never model/portal arguments.
        raise ValueError("pin_delivery is server-owned and cannot be supplied in payload")
    if "review" in (payload or {}):
        # Review annotations (recipient anchor, conflict warnings) are computed
        # server-side from the observed user input; a model must never write them.
        raise ValueError("review is server-owned and cannot be supplied in payload")
    for server_owned_key in ("additional_documents", "required_attachment_count", "attachment_turn", "report_bundle"):
        if server_owned_key in (payload or {}):
            raise ValueError(f"{server_owned_key} is server-owned and cannot be supplied in payload")
    normalized_payload = {
        "mailbox_id": _normalize_text(payload.get("mailbox_id")) or None,
        "to": to,
        "cc": [_normalize_text(item) for item in list(payload.get("cc") or []) if _normalize_text(item)],
        "bcc": [_normalize_text(item) for item in list(payload.get("bcc") or []) if _normalize_text(item)],
        "subject": subject,
        "body": body,
        "is_html": bool(payload.get("is_html", True)),
        "reply_to_message_id": _normalize_text(payload.get("reply_to_message_id")) or "",
        "attachment_refs": _normalize_mail_attachment_refs(payload.get("attachment_refs")),
        "generated_file_specs": _normalize_mail_generated_file_specs(payload.get("generated_file_specs")),
    }
    if mail_document is not None:
        if (action_type != ACTION_OFFICE_MAIL_SEND or not pin_delivery or saved_document or requires_attachment
                or attachment_parent_id or history_documents is not None or report_bundle or revision
                or normalized_payload["attachment_refs"] or normalized_payload["generated_file_specs"]
                or not re.fullmatch(r"mcpact-0-t[0-9a-f]{16}-[A-Za-z0-9_-]{16}", run_id)):
            raise ValueError("Для вложения из почты нужен один источник в текущем диалоге.")
        normalized_payload.update(mail_document=mail_document, attachment_scope=run_id[:-16])
    if helpdesk_mail:
        if (action_type != ACTION_OFFICE_MAIL_SEND or to != [helpdesk_route().get("email")]
                or normalized_payload["cc"] or normalized_payload["bcc"]):
            raise ValueError(ROUTE_CHANGED)
        normalized_payload["helpdesk_mail"] = True
    if pin_delivery or helpdesk_mail:
        # Delivery-pinned card (private mail intent): recipient/channel fields are
        # immutable at confirm time; the pin also separates dedupe from ordinary cards.
        normalized_payload["pin_delivery"] = True
    if action_type == ACTION_OFFICE_MAIL_REPLY and not normalized_payload["reply_to_message_id"]:
        raise ValueError("reply_to_message_id is required")
    if reply_source_pin is not None:
        if action_type != ACTION_OFFICE_MAIL_REPLY or not pin_delivery:
            raise ValueError("A reply source requires a pinned reply")
        normalized_payload["reply_source"] = reply_source_pin
    if action_type == ACTION_OFFICE_MAIL_FORWARD:
        anchor = _normalize_text(payload.get("forward_message_id"))
        if (not pin_delivery or not forward_source_pin or not anchor or not forward_source_pin.get("quote")
                or not normalized_payload["mailbox_id"] or normalized_payload["mailbox_id"] != forward_source_pin["mailbox_id"]
                or anchor != forward_source_pin["id"] or normalized_payload["reply_to_message_id"]
                or normalized_payload["attachment_refs"] or normalized_payload["generated_file_specs"]
                or saved_document or normalized_payload["is_html"] or len(to) != 1
                or normalized_payload["cc"] or normalized_payload["bcc"]):
            raise ValueError("Для пересылки нужны проверенные исходное письмо, ящик и адресат.")
        normalized_payload.update(forward_message_id=anchor, forward_source=forward_source_pin)
    if saved_document is not None:
        pinned_ref = _normalize_saved_document_pin(saved_document)
        # A pinned card carries exactly this attachment: no mixing with chat refs or
        # generated files, so there is nothing to substitute at confirm time.
        normalized_payload["saved_document"] = pinned_ref
        if pin_delivery and re.fullmatch(r'mcpact-0-t[0-9a-f]{16}-[A-Za-z0-9_-]{16}', _normalize_text(run_id)):
            # Include the shared tab in dedupe, as for shared-history attachments.
            normalized_payload['attachment_scope'] = run_id[:-16]
        normalized_payload["attachment_refs"] = []
        normalized_payload["generated_file_specs"] = []
    if action_type == ACTION_OFFICE_MAIL_REPLY and (requires_attachment or saved_document is not None or attachment_parent_id):
        # A document reply is always a plain, scoped v4 reply with the complete original.
        # Neither the model nor the portal can supply a replacement thread or destination.
        prefix = "desktopmail" if attachment_parent_id else "mcpact"
        if (not pin_delivery or not isinstance(reply_source_pin, dict)
                or not re.fullmatch(prefix + r"-0-t[0-9a-f]{16}-[A-Za-z0-9_-]{16}", _normalize_text(run_id))
                or not re.fullmatch(r"[a-f0-9]{64}", str(reply_source_pin.get("content_sha256") or ""))
                or not normalized_payload["mailbox_id"]
                or reply_source_pin.get("mailbox_id") != normalized_payload["mailbox_id"]
                or reply_source_pin.get("id") != normalized_payload["reply_to_message_id"]
                or reply_source_pin.get("to") != to or normalized_payload["is_html"]
                or normalized_payload["cc"] or normalized_payload["bcc"]
                or history_documents is not None or report_bundle is not None
                or payload.get("attachment_refs") or payload.get("generated_file_specs")
                or (attachment_parent_id and (saved_document is None or attachment_parent_id != payload.get("replace_action_id")))):
            raise ValueError("Документы можно приложить только к проверенному ответу в текущем диалоге.")
    if additional_documents is not None:
        # Bundle extras only ever extend the pinned server-side attach replacement of
        # a waiting requires_attachment card: exact parent linkage, primary pin present,
        # no other attachment source, one to four distinct files.
        if not isinstance(additional_documents, list) or not 1 <= len(additional_documents) <= 4:
            raise ValueError("additional_documents must be one to four server-built pins")
        normalized_extras = [_normalize_saved_document_pin(item) for item in additional_documents]
        if (saved_document is None or action_type not in (ACTION_OFFICE_MAIL_SEND, ACTION_OFFICE_MAIL_REPLY)
                or not pin_delivery
                or attachment_parent_id is None
                or _normalize_text(payload.get("replace_action_id")) != _normalize_text(attachment_parent_id)
                or requires_attachment or history_documents is not None or revision is not None
                or (action_type == ACTION_OFFICE_MAIL_SEND and normalized_payload["reply_to_message_id"])
                or normalized_payload["attachment_refs"] or normalized_payload["generated_file_specs"]):
            raise ValueError("additional_documents is only supported for the pinned server attach replacement")
        all_pins = [normalized_payload["saved_document"], *normalized_extras]
        if len({pin["file_id"] for pin in all_pins}) != len(all_pins):
            raise ValueError("additional_documents entries must be distinct files")
        normalized_payload["additional_documents"] = normalized_extras
    if requires_attachment:
        # Portal-only attachment. The scoped reply was also checked against its source above.
        scoped = re.fullmatch(r"mcpact-\d+-t[0-9a-f]{16}-[A-Za-z0-9_-]{16}", _normalize_text(run_id)) is not None
        if (action_type not in (ACTION_OFFICE_MAIL_SEND, ACTION_OFFICE_MAIL_REPLY) or not pin_delivery or not scoped
                or (action_type == ACTION_OFFICE_MAIL_SEND and normalized_payload["reply_to_message_id"])
                or normalized_payload["attachment_refs"]
                or normalized_payload["generated_file_specs"] or saved_document is not None
                or _normalize_text(payload.get("replace_action_id"))):
            raise ValueError("requires_attachment is only supported for a scoped pinned mail draft")
        normalized_payload["requires_attachment"] = True
        # The scope is the run id without its 16-char urlsafe entropy suffix, i.e.
        # the exact mcpact-<generation>-t<session tag>- prefix: identical letters
        # drafted in different OpenCode sessions can never dedupe into one card.
        normalized_payload["attachment_scope"] = run_id[:-16]
    if required_attachment_count is not None:
        # The exact bundle size is waiting-card state only: it constrains the portal
        # attach, never the letter itself, and is meaningful solely within the
        # requires_attachment contract.
        if (not requires_attachment or isinstance(required_attachment_count, bool)
                or not isinstance(required_attachment_count, int) or not 1 <= required_attachment_count <= 5):
            raise ValueError("required_attachment_count is only valid for a requires_attachment draft")
        normalized_payload["required_attachment_count"] = required_attachment_count
    if report_bundle is not None:
        # Server-generated frozen report bundle: exactly one tab-scoped pinned new
        # letter with injection review, never mixed with any other attachment
        # source, replacement or edit channel. The pin carries only the opaque
        # store key and the non-secret manifest — never bytes or scope data.
        scoped = re.fullmatch(r"mcpact-\d+-t[0-9a-f]{16}-[A-Za-z0-9_-]{16}", _normalize_text(run_id)) is not None
        if (action_type != ACTION_OFFICE_MAIL_SEND or not pin_delivery or not scoped or not isinstance(review, dict)
                or requires_attachment or saved_document is not None or history_documents is not None
                or additional_documents is not None or revision is not None or helpdesk_mail
                or attachment_parent_id is not None or required_attachment_count is not None
                or normalized_payload["reply_to_message_id"] or normalized_payload["attachment_refs"]
                or normalized_payload["generated_file_specs"] or _normalize_text(payload.get("replace_action_id"))):
            raise ValueError("report_bundle is only supported for a scoped pinned new-mail draft")
        try:
            pin = dict(report_bundle)
            key = _normalize_text(pin.get("key"))
            database_id = _normalize_text(pin.get("database_id"))
            scope_digest = _normalize_text(pin.get("scope_digest"))
            branch = _normalize_text(pin.get("branch")) or None
            period_days = pin.get("period_days")
            pin_scope = _normalize_text(pin.get("scope")) or "selected"
            files = pin.get("files")
            if (not re.fullmatch(r"[0-9a-f]{32}", key) or not database_id
                    or not re.fullmatch(r"[0-9a-f]{64}", scope_digest)
                    or pin_scope not in ("selected", "all")
                    or not isinstance(files, list) or not 1 <= len(files) <= 3):
                raise ValueError("bad shape")
            normalized_files = []
            total_size = 0
            for entry in files:
                if not isinstance(entry, dict):
                    raise ValueError("bad shape")
                file_name = _normalize_text(entry.get("file_name"))
                size = int(entry.get("size") or 0)
                sha256 = _normalize_text(entry.get("sha256"))
                if (file_name not in ("fleet.xlsx", "cleaning.xlsx", "support.docx")
                        or not 0 < size <= SAVED_DOCUMENT_MAX_BYTES
                        or not re.fullmatch(r"[0-9a-f]{64}", sha256)):
                    raise ValueError("bad shape")
                total_size += size
                normalized_files.append({"file_name": file_name, "size": size, "sha256": sha256})
            if len({entry["file_name"] for entry in normalized_files}) != len(normalized_files) or total_size > SAVED_DOCUMENT_MAX_BYTES:
                raise ValueError("bad shape")
            if period_days is not None and (isinstance(period_days, bool) or not isinstance(period_days, int) or not 1 <= period_days <= 3650):
                raise ValueError("bad shape")
        except (TypeError, ValueError):
            raise ValueError("report_bundle must be a complete server-built pin") from None
        normalized_payload["report_bundle"] = {
            "key": key,
            "database_id": database_id,
            "scope_digest": scope_digest,
            "scope": pin_scope,
            "branch": branch,
            "period_days": period_days,
            "files": normalized_files,
        }
        normalized_payload["attachment_scope"] = run_id[:-16]
    scoped_reply = (action_type == ACTION_OFFICE_MAIL_REPLY and pin_delivery and reply_source_pin is not None
                    and re.fullmatch(r"(?:mcpact|desktopmail)-0-t[0-9a-f]{16}-[A-Za-z0-9_-]{16}", _normalize_text(run_id))
                    and (bool(attachment_parent_id) or run_id.startswith("mcpact-")))
    if scoped_reply:
        normalized_payload["attachment_scope"] = run_id[:-16].replace(DESKTOP_MAIL_RUN_PREFIX, "mcpact-", 1)
    if attachment_turn is not None:
        # Duplicate-suppression correlation hash: server-derived, never authorization.
        if not (requires_attachment or scoped_reply or "report_bundle" in normalized_payload) or not re.fullmatch(r"[0-9a-f]{64}", _normalize_text(attachment_turn)):
            raise ValueError("attachment_turn requires a scoped reply or an attachment draft")
        normalized_payload["attachment_turn"] = _normalize_text(attachment_turn)
    if attachment_parent_id is not None:
        normalized_payload["attachment_parent_id"] = _normalize_text(attachment_parent_id)
    if history_documents is not None:
        # Shared-history draft: exactly the server-pinned documents (or an empty
        # waiting list), never mixed with any other attachment source, reply,
        # forward, helpdesk, legacy parent flow or arbitrary replacement.
        if not isinstance(history_documents, list) or len(history_documents) > 5:
            raise ValueError("history_documents must be a bounded server-built list")
        from backend.ai_chat.document_history import normalize_history_pin

        normalized_history: list[dict[str, Any]] = []
        for pin in history_documents:
            try:
                normalized_history.append(normalize_history_pin(pin))
            except (ValueError, TypeError) as exc:
                raise ValueError("history_documents entries must be complete server-built pins") from exc
        scoped = re.fullmatch(r"mcpact-\d+-t[0-9a-f]{16}-[A-Za-z0-9_-]{16}", _normalize_text(run_id)) is not None
        if _normalize_text(run_id).startswith("mcpact-") and not scoped:
            # An MCP act run that lost its tab scope must never degrade into a
            # shared-scope history draft — the scoped, reviewed shape is the only
            # MCP form, exactly like the old required-attachment contract.
            raise ValueError("history_documents requires a scoped or shared non-MCP surface")
        replace_target = _normalize_text(payload.get("replace_action_id"))
        if (action_type != ACTION_OFFICE_MAIL_SEND or not pin_delivery
                or normalized_payload["reply_to_message_id"] or normalized_payload["attachment_refs"]
                or normalized_payload["generated_file_specs"] or saved_document is not None
                or helpdesk_mail or attachment_parent_id is not None or requires_attachment):
            raise ValueError("history_documents is only supported for a pinned new-mail draft")
        if replace_target and (_normalize_text(history_parent_id) != replace_target or not history_parent_id):
            # The only replacement of a history draft is the server attach/remove
            # flow superseding the exact parent card — never a model-driven edit.
            raise ValueError("history drafts can only be replaced through the server attach flow")
        normalized_payload["history_documents"] = normalized_history
        normalized_payload["requires_attachment"] = not normalized_history
        normalized_payload["attachment_scope"] = run_id[:-16] if scoped else "shared"
        if history_parent_id is not None:
            normalized_payload["history_parent_id"] = _normalize_text(history_parent_id)
    if revision is not None:
        # Copy forward ONLY the server-owned pins of the exact target payload —
        # including an empty waiting history list — never anything the model sent.
        target_payload = revision.get("payload") if isinstance(revision, dict) else None
        if not isinstance(target_payload, dict) or not target_payload.get("pin_delivery"):
            raise ValueError("revision target is not a delivery-pinned new letter")
        for pin_key in _MAIL_REVISION_PINS:
            if pin_key in target_payload:
                normalized_payload[pin_key] = deepcopy(target_payload[pin_key])
    preview = _build_office_mail_preview_v2(action_type=action_type, payload=normalized_payload)
    if isinstance(review, dict):
        # Display annotations for the decision point: conflict warnings join the
        # existing yellow warning lane, the recipient anchor rides separately so
        # the portal can give it its own red treatment. Execution payload untouched.
        base_warnings = list(preview.get("warnings", []))
        extra_warnings = [
            str(item)[:300] for item in list(review.get("warnings") or [])
            if str(item or "").strip() and str(item)[:300] not in base_warnings
        ]
        if extra_warnings:
            preview["warnings"] = [*base_warnings, *extra_warnings][:12]
        anchor = str(review.get("recipient_anchor") or "").strip()
        if anchor in {"anchored", "unanchored", "no_input"}:
            preview["review"] = {"recipient_anchor": anchor}
    return create_pending_action(
        action_type=action_type,
        conversation_id=conversation_id,
        run_id=run_id,
        requester_user_id=requester_user_id,
        database_id=None,
        payload=normalized_payload,
        preview=preview,
        replace_action_id=(_normalize_text(revision.get("id")) if revision is not None else (_normalize_text(payload.get("replace_action_id")) or None)),
        revision=revision,
    )


def _checked_saved_bundle(payload, current_user):
    saved_ref = payload.get("saved_document")
    pins = [saved_ref]
    if "additional_documents" in payload:
        extras = payload.get("additional_documents")
        # The key being present but malformed is corruption, not "no extras":
        # fail closed instead of silently dropping files from the bundle.
        if not isinstance(extras, list) or not 1 <= len(extras) <= 4 or not all(isinstance(item, dict) for item in extras):
            raise ValueError("Письмо не отправлено. Вложения недоступны.")
        pins = [saved_ref, *extras]
    verified: list[tuple[str, bytes]] = []
    seen_names: set[str] = set()
    total_bytes = 0
    for pin in pins:
        trusted_name, checked_bytes, _verified = _load_checked_saved_document(current_user=current_user, ref=pin)
        folded = trusted_name.casefold()
        if folded in seen_names or total_bytes + len(checked_bytes) > SAVED_DOCUMENT_MAX_BYTES:
            raise ValueError("Письмо не отправлено. Вложения недоступны.")
        seen_names.add(folded)
        total_bytes += len(checked_bytes)
        verified.append((trusted_name, checked_bytes))
    return verified


def _task_draft_files(payload, preview, documents, run_id):
    from backend.ai_chat.draft_documents import task_document_preview

    if not documents:
        return
    if not _TASK_DOCUMENT_RUN.fullmatch(run_id):
        raise ValueError("Для вложения нужен текущий диалог OpenCode.")
    payload.update(documents, attachment_scope=run_id[:-16])
    preview["task"].update(task_document_preview(payload))


def _check_task_documents(row, current_user):
    """Match the stored review to the frozen sources before claiming either kind of task."""
    payload = _json_loads(row.payload_json)
    preview = _json_loads(row.preview_json)
    shown = preview.get("task", {}) if isinstance(preview, dict) else None
    error = "Не удалось сверить вложения задачи. Подготовьте карточку заново."
    if not isinstance(payload, dict) or not isinstance(shown, dict):
        raise ValueError(error)
    if _TASK_DOCUMENT_FIELDS.isdisjoint(payload) and _TASK_DOCUMENT_FIELDS.isdisjoint(shown):
        return

    from backend.ai_chat.draft_documents import task_document_preview
    from backend.assistant_gateway.mcp import _act_draft_enabled

    _require_permission(current_user, PERM_CHAT_AI_SANDBOX)
    if row.action_type == ACTION_OFFICE_TASK_CREATE:
        _require_permission(current_user, PERM_TASKS_READ)
    if (not _act_draft_enabled() or not row.message_id or payload.get("requires_attachment")
            or shown.get("requires_attachment")):
        raise ValueError("Перед подтверждением прикрепите документ в ассистенте.")

    mail = "mail_document" in payload
    extras = payload.get("additional_documents", [])
    if (not _TASK_DOCUMENT_RUN.fullmatch(row.run_id or "") or payload.get("attachment_scope") != row.run_id[:-16]
            or mail == ("saved_document" in payload) or not isinstance(extras, list) or len(extras) > 4
            or (mail and extras)):
        raise ValueError(error)
    _require_permission(current_user, PERM_MAIL_ACCESS if mail else PERM_MY_FILES_READ)
    try:
        if not mail:
            for pin in [payload["saved_document"], *extras]:
                _normalize_saved_document_pin(pin)
        expected = task_document_preview(payload)
    except (KeyError, TypeError, ValueError, OverflowError) as exc:
        raise ValueError(error) from exc
    if (not expected.get("saved_document") or expected["saved_document"] != shown.get("saved_document")
            or expected["additional_documents"] != shown.get("additional_documents", [])):
        raise ValueError(error)


def _task_files_for_creation(payload, current_user, action_id):
    if _TASK_DOCUMENT_FIELDS.isdisjoint(payload):
        return {}
    if not payload.get("attachment_scope") or payload.get("requires_attachment"):
        raise ValueError("Невозможно создать задачу без проверенного вложения.")
    if "mail_document" in payload:
        from backend.ai_chat.draft_documents import read_mail_part

        pin = payload["mail_document"]
        files = [(pin["file_name"], read_mail_part(current_user, pin))]
    else:
        _require_permission(current_user, PERM_MY_FILES_READ)
        files = _checked_saved_bundle(payload, current_user)
    if not files or not action_id:
        raise ValueError("Невозможно создать задачу без проверенного вложения.")
    return {"initial_attachments": files, "message_request_id": f"ai-action:{action_id}"}


def build_office_task_draft(
    *,
    action_type: str,
    conversation_id: str,
    run_id: str,
    requester_user_id: int,
    payload: dict[str, Any],
    documents: dict | None = None,
) -> dict[str, Any]:
    if action_type not in {ACTION_OFFICE_TASK_CREATE, ACTION_OFFICE_TASK_COMMENT, ACTION_OFFICE_TASK_STATUS, ACTION_OFFICE_TASK_UPDATE}:
        raise ValueError(f"Unsupported office task action_type: {action_type}")
    normalized_payload = dict(payload or {})
    preview = _build_office_task_preview(action_type=action_type, payload=normalized_payload)
    if action_type == ACTION_OFFICE_TASK_CREATE:
        _task_draft_files(normalized_payload, preview, documents, run_id)
    return create_pending_action(
        action_type=action_type,
        conversation_id=conversation_id,
        run_id=run_id,
        requester_user_id=requester_user_id,
        database_id=None,
        payload=normalized_payload,
        preview=preview,
    )


def _build_helpdesk_request_preview(payload: dict[str, Any]) -> dict[str, Any]:
    priority = _normalize_text(payload.get("priority"), "normal")
    route = payload["helpdesk_route"]
    return {
        "title": "Обращение в IT",
        "summary": payload["title"],
        "effects": ["создание задачи для службы ИТ"],
        "task": {
            **route,
            "title": payload["title"],
            "description_preview": payload["description"],
            "category": _normalize_text(payload.get("category_label")) or None,
            "priority": priority,
            "urgent": priority == "high",
            "computers": [str(item) for item in list(payload.get("computers") or [])[:5]],
        },
    }


def build_helpdesk_request_draft(
    *,
    conversation_id: str,
    run_id: str,
    requester_user_id: int,
    payload: dict[str, Any],
    documents: dict | None = None,
) -> dict[str, Any]:
    route = helpdesk_route()
    if not route.get("project_id"):
        raise ValueError(ROUTE_CHANGED)
    normalized_payload = {
        "helpdesk_route": route,
        "title": f"[IT] {_normalize_text(payload.get('title'))}"[:300],
        "description": _helpdesk_task_description(payload),
        "priority": "high" if payload.get("priority") == "high" else "normal",
        "category_label": payload.get("category_label"),
        "computers": list(payload.get("computers") or [])[:5],
    }
    preview = _build_helpdesk_request_preview(normalized_payload)
    _task_draft_files(normalized_payload, preview, documents, run_id)
    project = next((p for p in hub_service.list_task_projects(include_inactive=False)
                    if p["id"] == route["project_id"]), None)
    if not project:
        raise ValueError("Проект службы ИТ недоступен.")
    preview["task"]["project_name"] = project["name"]
    with app_session() as db:
        for role in ("assignee", "controller"):
            user_id = route[f"{role}_user_id"]
            if user_id:
                user = db.get(AppUser, user_id)
                if not user or not user.is_active:
                    raise ValueError("Участник проекта службы ИТ недоступен.")
                preview["task"][f"{role}_name"] = user.full_name or user.username
    return create_pending_action(
        action_type=ACTION_HELPDESK_REQUEST_CREATE,
        conversation_id=conversation_id,
        run_id=run_id,
        requester_user_id=requester_user_id,
        database_id=None,
        payload=normalized_payload,
        preview=preview,
    )


def _helpdesk_task_description(payload: dict[str, Any]) -> str:
    lines = [_normalize_text(payload.get("description")), ""]
    lines.append(f"Категория: {_normalize_text(payload.get('category_label')) or 'Другое'}")
    requester = _normalize_text(payload.get("requester_name"))
    login = _normalize_text(payload.get("requester_login"))
    if requester or login:
        lines.append(f"Сотрудник: {requester}{f' ({login})' if login else ''}".strip())
    computers = [str(item) for item in list(payload.get("computers") or []) if _normalize_text(item)]
    if computers:
        lines.append("Компьютер: " + "; ".join(computers[:5]))
    lines.append("")
    lines.append("Создано через ИИ-ассистента Hub.")
    return "\n".join(lines).strip()


def _execute_helpdesk_request_create(*, payload: dict[str, Any], current_user: Any, action_id: str | None = None) -> dict[str, Any]:
    # Self-service: any employee who may use the assistant can file a request to IT;
    # the IT project and the dispatcher come from server settings, not from the model.
    _require_permission(current_user, PERM_CHAT_AI_USE)
    settings = helpdesk_route()
    if not settings.get("project_id") or payload.get("helpdesk_route") != settings:
        raise ValueError(ROUTE_CHANGED)
    task = hub_service.create_task(
        title=payload["title"],
        description=payload["description"],
        assignee_user_id=int(settings["assignee_user_id"]),
        controller_user_id=int(settings.get("controller_user_id") or 0),
        due_at=None,
        project_id=settings["project_id"],
        priority="high" if _normalize_text(payload.get("priority")) == "high" else "normal",
        actor=_user_dict(current_user),
        **_task_files_for_creation(payload, current_user, action_id),
    )
    return {"success": True, "task": task, "task_id": _normalize_text(task.get("id")) or None}


_WORKS_ACTION_TITLES = {
    ACTION_WORKS_CARTRIDGE: "Замена картриджа",
    ACTION_WORKS_BATTERY: "Замена батареи",
    ACTION_WORKS_COMPONENT: "Замена комплектующей",
    ACTION_WORKS_PC_CLEANING: "Чистка ПК",
}


def _equip_field(item: dict[str, Any], *keys: str) -> str:
    for key in keys:
        value = item.get(key)
        if isinstance(value, float) and value.is_integer():
            value = int(value)
        text = _normalize_text(value)
        if text:
            return text
    return ""


def _resolve_works_equipment(*, database_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    inv_no = _normalize_inventory_number_text(payload.get("inv_no"))
    serial = _normalize_text(payload.get("serial_number") or payload.get("serial_no"))
    if not inv_no and not serial:
        raise ValueError("inv_no or serial_number is required")
    rows = queries.get_work_equipment_candidates(inv_no=inv_no, serial=serial, db_id=database_id)
    if inv_no:
        if len(rows) > 1:
            raise ValueError("Ambiguous equipment inventory number")
        if rows:
            item = rows[0]
            if _normalize_inventory_number_text(_row_get(item, "inv_no")) != inv_no:
                raise ValueError("Equipment identifiers do not match")
            if serial and _equip_field(item, "SERIAL_NO", "serial_no", "serial_number").casefold() != serial.casefold():
                raise ValueError("Equipment identifiers do not match")
            return item
        raise ValueError(f"Equipment not found by inventory number: {inv_no}")
    matches = [row for row in rows if _equip_field(row, "SERIAL_NO", "serial_no", "serial_number").casefold() == serial.casefold()]
    if len(matches) == 1:
        return matches[0]
    if len(matches) > 1:
        raise ValueError("Ambiguous equipment serial number; specify inventory number")
    raise ValueError("Equipment not found by exact serial number")


def _build_works_preview(*, action_type: str, payload: dict[str, Any], database_id: str, item: dict[str, Any]) -> dict[str, Any]:
    model = _equip_field(item, "MODEL_NAME", "model_name", "ITEM_NAME", "item_name")
    inv_no = _equip_field(item, "INV_NO", "inv_no") or _normalize_text(payload.get("inv_no"))
    serial = _equip_field(item, "SERIAL_NO", "serial_no", "serial_number") or _normalize_text(payload.get("serial_number"))
    details: dict[str, Any] = {}
    if action_type == ACTION_WORKS_CARTRIDGE:
        details = {
            "cartridge_color": _normalize_text(payload.get("cartridge_color")) or None,
            "component_type": _normalize_text(payload.get("component_type")) or None,
            "component_color": _normalize_text(payload.get("component_color")) or None,
            "cartridge_model": _normalize_text(payload.get("cartridge_model")) or None,
        }
    elif action_type == ACTION_WORKS_COMPONENT:
        details = {
            "component_type": _normalize_text(payload.get("component_type")) or None,
            "component_model": _normalize_text(payload.get("component_model")) or None,
            "component_name": _normalize_text(payload.get("component_name")) or None,
        }
    title = _WORKS_ACTION_TITLES.get(action_type, "Операция обслуживания")
    return {
        "title": title,
        "summary": f"{title}: {model or serial or inv_no}",
        "database_id": database_id,
        "effects": ["запись операции в журнал работ", "отметка в карточке оборудования"],
        "equipment": {
            "inv_no": inv_no or None,
            "serial_no": serial or None,
            "model": model or None,
            "branch": _equip_field(item, "BRANCH_NAME", "branch_name", "branch") or None,
            "location": _equip_field(item, "LOCATION_NAME", "location_name", "location") or None,
            "employee": _equip_field(item, "OWNER_DISPLAY_NAME", "FIO", "employee_name", "owner_display_name") or None,
        },
        "details": details,
        "comment": _normalize_text(payload.get("comment")) or None,
    }


def build_works_draft(
    *,
    action_type: str,
    conversation_id: str,
    run_id: str,
    requester_user_id: int,
    database_id: str,
    payload: dict[str, Any],
    equipment_matches: InventoryMatches | None = None,
) -> dict[str, Any]:
    if action_type not in ACTION_WORKS_TYPES:
        raise ValueError(f"Unsupported works action_type: {action_type}")
    item = _resolve_works_equipment(database_id=database_id, payload=payload)
    expected = queries.work_equipment_snapshot(item)
    if not expected["id"]:
        raise ValueError("Не удалось определить запись оборудования.")
    _require_equipment_match(database_id, expected, equipment_matches)
    normalized_payload = {
        "expected_item": expected,
        "inv_no": _equip_field(item, "INV_NO", "inv_no") or _normalize_text(payload.get("inv_no")),
        "serial_number": _equip_field(item, "SERIAL_NO", "serial_no", "serial_number") or _normalize_text(payload.get("serial_number")),
        "model_name": _equip_field(item, "MODEL_NAME", "model_name", "ITEM_NAME", "item_name"),
        "manufacturer": _equip_field(item, "MANUFACTURER", "manufacturer", "VENDOR_NAME", "vendor_name"),
        "hw_serial_no": _equip_field(item, "HW_SERIAL_NO", "hw_serial_no"),
        "equipment_id": expected["id"],
        "branch": _equip_field(item, "BRANCH_NAME", "branch_name", "branch"),
        "location": _equip_field(item, "LOCATION_NAME", "location_name", "location"),
        "employee": _equip_field(item, "OWNER_DISPLAY_NAME", "FIO", "employee_name", "owner_display_name"),
        "db_name": _normalize_text(database_id),
        "comment": _normalize_text(payload.get("comment")) or None,
    }
    if action_type == ACTION_WORKS_CARTRIDGE:
        normalized_payload.update(
            {
                "cartridge_color": _normalize_text(payload.get("cartridge_color")) or None,
                "component_type": _normalize_text(payload.get("component_type")) or None,
                "component_color": _normalize_text(payload.get("component_color")) or None,
                "cartridge_model": _normalize_text(payload.get("cartridge_model")) or None,
            }
        )
    elif action_type == ACTION_WORKS_COMPONENT:
        normalized_payload.update(
            {
                "component_type": _normalize_text(payload.get("component_type")) or None,
                "component_model": _normalize_text(payload.get("component_model")) or None,
                "component_name": _normalize_text(payload.get("component_name")) or None,
            }
        )
    # Battery/component/cleaning executors mandate a resolved serial: reject the draft
    # now instead of letting an unconfirmable card reach the portal surface.
    if action_type in {ACTION_WORKS_BATTERY, ACTION_WORKS_COMPONENT, ACTION_WORKS_PC_CLEANING} and not _normalize_text(normalized_payload.get("serial_number")):
        raise ValueError("serial_number could not be resolved for this equipment")
    return create_pending_action(
        action_type=action_type,
        conversation_id=conversation_id,
        run_id=run_id,
        requester_user_id=requester_user_id,
        database_id=database_id,
        payload=normalized_payload,
        preview=_build_works_preview(
            action_type=action_type,
            payload=normalized_payload,
            database_id=database_id,
            item=item,
        ),
    )


def _execute_works_action(*, action_type: str, payload: dict[str, Any], current_user: Any,
                          database_id: str, operation_id: str) -> dict[str, Any]:
    _require_permission(current_user, PERM_DATABASE_WRITE)
    from backend.json_db.works import WorksManager

    stale = "Данные оборудования изменились. Проверьте запись и подготовьте новую карточку."
    expected = payload.get("expected_item")
    if not expected or payload.get("db_name") != database_id or expected.get("id") != payload.get("equipment_id"):
        raise ValueError(stale)
    try:
        item = _resolve_works_equipment(database_id=database_id, payload=payload)
    except ValueError as exc:
        raise ValueError(stale) from exc
    if queries.work_equipment_snapshot(item) != expected:
        raise ValueError(stale)

    note_status = "not_updated"

    def write_note(merge):
        nonlocal note_status
        try:
            updated = queries.update_reviewed_work_note(db_id=database_id, expected=expected, merge=merge)
        except Exception:
            logger.exception("Could not verify work note for operation %s", operation_id)
            note_status = "unknown"
            return
        note_status = "updated" if updated else "stale"

    manager = WorksManager(note_writer=write_note)
    record = _append_works_record(manager, action_type, payload, database_id, operation_id, expected)
    result = {"success": note_status == "updated", "record": record, "work_recorded": True,
              "note_status": note_status, "operation_id": operation_id}
    if result["success"]:
        try:
            invalidate_equipment_cache(database_id)
        except Exception:
            logger.exception("Cache invalidation failed after work note %s", operation_id)
    else:
        result["message"] = ("Работа сохранена в журнале. Проверьте отметку в ITinvent. "
                             "Не повторяйте регистрацию работы.")
    return result


def _append_works_record(manager, action_type, payload, database_id, operation_id, expected):
    serial = _normalize_text(payload.get("serial_number"))
    inv_no = _normalize_text(payload.get("inv_no"))
    common = {
        "inv_no": inv_no or None,
        "db_name": database_id,
        "branch": _normalize_text(payload.get("branch")),
        "location": _normalize_text(payload.get("location")),
        "additional_data": {"comment": payload.get("comment"), "equipment_id": expected["id"], "operation_id": operation_id},
        "equipment_id": _to_int(payload.get("equipment_id")),
        "hw_serial_no": _normalize_text(payload.get("hw_serial_no")) or None,
        "model_name": _normalize_text(payload.get("model_name")) or None,
        "manufacturer": _normalize_text(payload.get("manufacturer")) or None,
    }
    if action_type == ACTION_WORKS_CARTRIDGE:
        record = manager.add_cartridge_replacement(
            printer_model=_normalize_text(payload.get("model_name")) or serial or inv_no,
            cartridge_color=_normalize_text(payload.get("cartridge_color")),
            serial_number=serial or None,
            component_type=_normalize_text(payload.get("component_type")) or None,
            component_color=_normalize_text(payload.get("component_color")) or None,
            cartridge_model=_normalize_text(payload.get("cartridge_model")) or None,
            detection_source="ai_chat",
            employee=_normalize_text(payload.get("employee")) or None,
            **common,
        )
    elif action_type == ACTION_WORKS_BATTERY:
        if not serial:
            raise ValueError("serial_number is required for battery replacement")
        record = manager.add_battery_replacement(
            serial_number=serial,
            employee=_normalize_text(payload.get("employee")) or None,
            **common,
        )
    elif action_type == ACTION_WORKS_COMPONENT:
        if not serial:
            raise ValueError("serial_number is required for component replacement")
        record = manager.add_component_replacement(
            serial_number=serial,
            component_type=_normalize_text(payload.get("component_type")),
            component_model=_normalize_text(payload.get("component_model")),
            component_name=_normalize_text(payload.get("component_name")) or None,
            employee=_normalize_text(payload.get("employee")) or None,
            **common,
        )
    elif action_type == ACTION_WORKS_PC_CLEANING:
        if not serial:
            raise ValueError("serial_number is required for PC cleaning")
        record = manager.add_pc_cleaning(
            serial_number=serial,
            employee=_normalize_text(payload.get("employee")),
            **common,
        )
    else:
        raise ValueError(f"Unsupported works action_type: {action_type}")
    return record


def build_chat_message_draft(
    *,
    conversation_id: str,
    run_id: str,
    requester_user_id: int,
    payload: dict[str, Any],
    saved_document: dict[str, Any] | None = None,
) -> dict[str, Any]:
    if "saved_document" in (payload or {}):
        # The pin is server-owned: it must never arrive through tool arguments or the
        # generic payload channel, only through the dedicated builder keyword.
        raise ValueError("saved_document is server-owned and cannot be supplied in payload")
    pinned_ref = _normalize_saved_document_pin(saved_document) if saved_document is not None else None
    text = _normalize_text(payload.get("text"))[:4000]
    if not text:
        raise ValueError("text is required")
    peer_user_id = _to_int(payload.get("peer_user_id"))
    target_conversation_id = _normalize_text(payload.get("conversation_id"))
    peer_name = _normalize_text(payload.get("peer_name"))
    conversation_title = _normalize_text(payload.get("conversation_title"))
    if pinned_ref is not None:
        # The portal pinned flow targets one exact server-validated conversation:
        # legacy peer/name/fuzzy selectors are not part of it.
        if peer_user_id or peer_name or conversation_title:
            raise ValueError("Pinned chat drafts require the exact conversation id only")
        if not target_conversation_id:
            raise ValueError("Pinned chat drafts require the exact conversation id")

    from backend.services.user_service import user_service

    if not peer_user_id and not target_conversation_id:
        if peer_name:
            result = user_service.search_users(query=peer_name, limit=10, status="active")
            items = result.get("items") if isinstance(result, dict) else list(result or [])
            candidates = [
                user
                for user in (items or [])
                if isinstance(user, dict) and int(user.get("id") or 0) > 0 and int(user.get("id") or 0) != requester_user_id
            ]
            if len(candidates) == 1:
                peer_user_id = int(candidates[0].get("id") or 0) or None
            elif not candidates:
                raise ValueError(f"User not found: {peer_name}")
            else:
                names = ", ".join(
                    _normalize_text(user.get("display_name") or user.get("full_name") or user.get("username"))
                    for user in candidates[:5]
                )
                raise ValueError(f"Несколько пользователей подходят под '{peer_name}': {names}. Уточните.")
        elif conversation_title:
            from backend.chat.service import chat_service

            result = chat_service.list_conversations(
                current_user_id=int(requester_user_id),
                q=conversation_title,
                limit=10,
            )
            if not isinstance(result, dict) or result.get("has_more") or result.get("next_cursor"):
                raise ValueError("Уточните чат: выберите его по идентификатору.")
            items = result.get("items") or []
            matches = [
                item
                for item in items
                if isinstance(item, dict)
                and _normalize_text(item.get("kind")) == "group"
                and _normalize_text(item.get("title") or item.get("name")).strip().casefold()
                == conversation_title.casefold()
            ]
            if not matches:
                raise ValueError(f"Чат не найден: '{conversation_title}'. Уточните чат: выберите его по идентификатору.")
            if len(matches) > 1:
                raise ValueError(
                    f"Найдено несколько чатов с названием '{conversation_title}'. "
                    "Уточните чат: выберите его по идентификатору."
                )
            matched = matches[0]
            target_conversation_id = _normalize_text(matched.get("id") or matched.get("conversation_id"))
            if not target_conversation_id:
                raise ValueError("Conversation is not resolved")
            conversation_title = (
                _normalize_text(matched.get("title") or matched.get("name")).strip() or conversation_title
            )
        else:
            raise ValueError("peer_user_id, peer_name, conversation_id or conversation_title is required")

    target_label = ""
    if pinned_ref is not None:
        # The endpoint passes the server-resolved conversation title; the client
        # never supplies it.
        target_label = _normalize_text(payload.get("target_label")) or target_conversation_id
    elif peer_user_id:
        user = user_service.get_by_id(int(peer_user_id)) or {}
        target_label = (
            _normalize_text(user.get("display_name") or user.get("full_name"))
            or _normalize_text(user.get("username"))
            or f"user #{peer_user_id}"
        )
    else:
        target_label = conversation_title or target_conversation_id

    normalized_payload = {
        "text": text,
        "peer_user_id": peer_user_id,
        "conversation_id": target_conversation_id or None,
        "target_label": target_label,
    }
    if pinned_ref is not None:
        normalized_payload["saved_document"] = pinned_ref
    preview = {
        "title": "Отправка сообщения",
        "summary": f"{target_label}: {text[:200]}",
        "effects": ["отправка сообщения в Hub-чат"],
        "target": {
            "label": target_label,
            "peer_user_id": peer_user_id,
            "conversation_id": target_conversation_id or None,
        },
        "text_preview": text,
    }
    if pinned_ref is not None:
        preview["saved_document"] = {
            "file_name": pinned_ref["file_name"],
            "size": pinned_ref["size"],
            "sha256": pinned_ref["sha256"],
        }
        preview["effects"] = ["отправка файла с сообщением в Hub-чат"]
    return create_pending_action(
        action_type=ACTION_CHAT_MESSAGE_SEND,
        conversation_id=conversation_id,
        run_id=run_id,
        requester_user_id=requester_user_id,
        database_id=None,
        payload=normalized_payload,
        preview=preview,
        replace_action_id=_normalize_text(payload.get("replace_action_id")) or None,
    )


def _execute_pinned_chat_message_send(*, payload: dict[str, Any], current_user: Any, action_id: Any) -> dict[str, Any]:
    """Deliver a pinned saved-document copy as a native chat file message.

    Fail closed: the live membership/posting/file ACL is re-enforced, the pinned
    bytes are re-read and re-verified under the owner (including the storage
    revision), and the deterministic ``ai-action:<id>`` client_message_id makes a
    repeated confirmation a replay of the same message rather than a duplicate.
    """
    if not _normalize_text(action_id):
        raise ValueError("Pinned chat delivery requires the action id")
    conversation_id = _normalize_text(payload.get("conversation_id"))
    if not conversation_id:
        raise ValueError("Pinned chat delivery requires the exact conversation id")
    _require_permission(current_user, PERM_CHAT_READ)
    _require_permission(current_user, PERM_MY_FILES_READ)
    from backend.chat.service import chat_service

    current_user_id = int(_user_attr(current_user, "id", 0) or 0)
    text = _normalize_text(payload.get("text"))
    if not text:
        raise ValueError("text is required")
    # Live recheck before any byte moves: membership, group posting policy and the
    # files-allowed ACL are re-evaluated now, not at draft creation time.
    chat_service.enforce_file_posting_allowed(
        current_user_id=current_user_id,
        conversation_id=conversation_id,
    )
    trusted_name, checked, _full_ref = _load_checked_saved_document(
        current_user=current_user,
        ref=payload.get("saved_document"),
    )
    upload = _build_upload_file(
        file_name=trusted_name,
        content_type=mimetypes.guess_type(trusted_name)[0] or "application/octet-stream",
        payload=checked,
    )
    try:
        message = chat_service.send_files(
            current_user_id=current_user_id,
            conversation_id=conversation_id,
            body=text,
            uploads=[upload],
            client_message_id=f"ai-action:{action_id}",
            defer_push_notifications=True,
        )
    finally:
        upload.file.close()
    result = {
        "success": True,
        "message": {
            "id": _normalize_text(message.get("id")) or None,
            "conversation_id": conversation_id,
        },
        "conversation_id": conversation_id,
    }
    # The message is already persisted: enqueue the same postcommit realtime/inbox
    # effects the native send route schedules, exactly once per execution (the CAS
    # claim and the deterministic client_message_id keep replays out of this path).
    # A queue failure must never reclassify the confirmed delivery as failed — the
    # outbox repair sweep republishes from the durable rows.
    try:
        from backend.ai_chat.service import ai_chat_service

        ai_chat_service._enqueue_message_side_effects_after_send(
            conversation_id=conversation_id,
            message_id=_normalize_text(message.get("id")),
            message=message,
        )
    except Exception as exc:  # noqa: BLE001 - deliberately swallowed after persistence
        logger.error(
            "pinned_chat_side_effects_enqueue_failed conversation_id=%s error=%s",
            conversation_id,
            type(exc).__name__,
        )
        result["delivery_warning"] = "realtime publication is delayed"
    return result


def _execute_chat_message_send(*, payload: dict[str, Any], current_user: Any, action_id: Any = None) -> dict[str, Any]:
    _require_permission(current_user, PERM_CHAT_WRITE)
    if payload.get("saved_document") is not None:
        return _execute_pinned_chat_message_send(payload=payload, current_user=current_user, action_id=action_id)
    from backend.chat.service import chat_service

    current_user_id = int(_user_attr(current_user, "id", 0) or 0)
    text = _normalize_text(payload.get("text"))
    if not text:
        raise ValueError("text is required")
    conversation_id = _normalize_text(payload.get("conversation_id"))
    if not conversation_id:
        peer_user_id = _to_int(payload.get("peer_user_id"))
        if not peer_user_id:
            raise ValueError("Message recipient is not resolved")
        conversation = chat_service.create_direct_conversation(
            current_user_id=current_user_id,
            peer_user_id=int(peer_user_id),
        )
        conversation_id = _normalize_text(
            conversation.get("id") or conversation.get("conversation_id")
        )
        if not conversation_id:
            raise ValueError("Direct conversation was not resolved")
    message = chat_service.send_message(
        current_user_id=current_user_id,
        conversation_id=conversation_id,
        body=text,
    )
    return {
        "success": True,
        "message": {
            "id": _normalize_text(message.get("id")) or None,
            "conversation_id": conversation_id,
        },
        "conversation_id": conversation_id,
    }


def _execute_transfer(*, payload: dict[str, Any], database_id: str, current_user: Any) -> dict[str, Any]:
    result = execute_equipment_transfer(
        payload=payload,
        db_id=database_id,
        current_user=current_user,
        allow_create_owner=False,
    )
    return _equipment_change_result(result)


def _equipment_change_result(result: dict[str, Any]) -> dict[str, Any]:
    success_count = int(result.get("success_count") or 0)
    failed_count = int(result.get("failed_count") or 0)
    result["success"] = result.get("success", True) and success_count > 0 and failed_count == 0
    if failed_count:
        messages = [entry.get("error") or entry.get("message") for entry in result.get("failed", [])]
        result["message"] = "; ".join(dict.fromkeys(filter(None, messages))) or "Проверьте состояние оборудования в ITinvent."
    return result


def _execute_status_change(*, payload: dict[str, Any], database_id: str, current_user: Any) -> dict[str, Any]:
    return _equipment_change_result(execute_equipment_status_change(
        payload=payload,
        db_id=database_id,
        current_user=current_user,
    ))


def _execute_location_change(*, payload: dict[str, Any], database_id: str, current_user: Any) -> dict[str, Any]:
    # Draft payloads carry new_branch_no/new_location_no; the execution service
    # expects branch_no/loc_no like the Web transfer flow.
    service_payload = dict(payload)
    service_payload["branch_no"] = payload.get("new_branch_no") or payload.get("branch_no")
    service_payload["loc_no"] = payload.get("new_location_no") or payload.get("loc_no")
    result = execute_equipment_location_transfer(
        payload=service_payload,
        db_id=database_id,
        current_user=current_user,
        operation_id=None,
    )
    return _equipment_change_result(result)


def _resolve_action_message_sender(row: AppAiPendingAction, *, fallback_user_id: int) -> int:
    message_id = _normalize_text(row.message_id)
    if not message_id:
        return int(fallback_user_id or 0)
    try:
        from backend.chat.db import chat_session
        from backend.chat.models import ChatMessage

        with chat_session() as session:
            message = session.get(ChatMessage, message_id)
            sender_user_id = int(getattr(message, "sender_user_id", 0) or 0) if message is not None else 0
            return sender_user_id or int(fallback_user_id or 0)
    except Exception:
        return int(fallback_user_id or 0)


def _publish_chat_message_created(*, conversation_id: str, message_id: str) -> None:
    try:
        import asyncio

        from backend.chat.realtime_side_effects import publish_message_created_after_send

        asyncio.run(
            publish_message_created_after_send(
                conversation_id=conversation_id,
                message_id=message_id,
            )
        )
    except Exception:
        pass


def _send_transfer_acts_to_chat(
    *,
    row: AppAiPendingAction,
    result: dict[str, Any],
    current_user: Any,
    pg=None,
) -> dict[str, Any]:
    conversation_id = _normalize_text(row.conversation_id)
    acts = [item for item in list(result.get("acts") or []) if isinstance(item, dict)]
    if pg is not None and not acts and result.get("job_status") == "failed":
        return {"sent_count": 0, "messages": [], "warning": "Передача выполнена. Не удалось сформировать PDF акта."}
    if not conversation_id or not acts:
        return {"sent_count": 0, "messages": [], "warning": None}

    uploads: list[UploadFile] = []
    missing: list[str] = []
    try:
        for act in acts:
            act_id = _normalize_text(act.get("act_id"))
            if pg is not None:
                from backend.services.equipment_pg_service import download

                uploads.append(_build_upload_file(
                    file_name=f"transfer_{act_id}.pdf", content_type="application/pdf",
                    payload=download(pg, current_user, act_id),
                ))
                continue
            record = get_act_record(act_id) if act_id else None
            file_path = Path(_normalize_text((record or {}).get("file_path")))
            if not act_id or not file_path.exists() or not file_path.is_file():
                missing.append(act_id or _normalize_text(act.get("file_name")) or "unknown")
                continue
            file_name = _normalize_text((record or {}).get("file_name")) or _normalize_text(act.get("file_name")) or file_path.name
            content_type = mimetypes.guess_type(file_name)[0] or "application/octet-stream"
            uploads.append(
                _build_upload_file(
                    file_name=file_name,
                    content_type=content_type,
                    payload=file_path.read_bytes(),
                )
            )

        if not uploads:
            warning = "Файлы актов не найдены для отправки в чат."
            if missing:
                warning = f"{warning} act_id: {', '.join(missing)}"
            return {"sent_count": 0, "messages": [], "warning": warning}

        from backend.chat.service import CHAT_MAX_FILES_PER_MESSAGE, chat_service

        # The chat idempotency key includes the sender. If the PG card has a
        # parent, never retry a bot message under the requesting employee.
        pinned_sender = pg is not None and bool(_normalize_text(row.message_id))
        sender_user_id = _resolve_action_message_sender(
            row,
            fallback_user_id=0 if pinned_sender else int(_user_attr(current_user, "id", 0) or 0),
        )
        if pg is not None:
            members = chat_service.get_conversation_member_ids(conversation_id=conversation_id)
            if sender_user_id not in members or row.requester_user_id not in members:
                raise PermissionError("Unable to verify the transfer conversation members")
        messages: list[dict[str, Any]] = []
        for start in range(0, len(uploads), int(CHAT_MAX_FILES_PER_MESSAGE)):
            chunk = uploads[start : start + int(CHAT_MAX_FILES_PER_MESSAGE)]
            body = "Акт перемещения техники" if len(chunk) == 1 else f"Акты перемещения техники: {len(chunk)} файла"
            message = chat_service.send_files(
                current_user_id=sender_user_id,
                conversation_id=conversation_id,
                body=body,
                uploads=chunk,
                # PG replays the same ordered act list from the operation ledger.
                # A retry after chat commit must reuse the original attachment.
                client_message_id=f"ai-transfer:{row.id}:{start}" if pg is not None else None,
                reply_to_message_id=_normalize_text(row.message_id) or None,
                defer_push_notifications=True,
            )
            message_id = _normalize_text(message.get("id"))
            if pg is not None:
                saved = sorted(_normalize_text(file.get("file_name")) for file in message.get("attachments") or [])
                if not message_id or message.get("is_deleted") or saved != sorted(upload.filename for upload in chunk):
                    raise ValueError("Could not verify the saved act attachments")
            if message_id:
                _publish_chat_message_created(conversation_id=conversation_id, message_id=message_id)
            messages.append(
                {
                    "message_id": message_id or None,
                    "attachment_count": len(message.get("attachments") or []),
                }
            )
        warning = None
        if missing:
            warning = f"Часть актов не отправлена в чат: {', '.join(missing)}"
        return {"sent_count": len(uploads), "messages": messages, "warning": warning}
    finally:
        for upload in uploads:
            try:
                upload.file.close()
            except Exception:
                pass


def _report_file_name(file_name_base: str, file_format: str) -> str:
    base = Path(_normalize_text(file_name_base).replace("\\", "/")).name
    base = re.sub(r"[\x00-\x1f<>:\"/\\|?*]+", "_", base).strip(" ._")
    if not base:
        base = "report"
    suffix = f".{file_format}"
    if base.lower().endswith(tuple(f".{item}" for item in REPORT_FORMAT_CHOICES)):
        base = base.rsplit(".", 1)[0]
    return f"{base[:150]}{suffix}"


def _report_rows_for_table(table: dict[str, Any]) -> list[Any]:
    rows = list(table.get("rows") or [])
    columns = list(table.get("columns") or [])
    if rows and all(isinstance(row, dict) for row in rows) and columns:
        normalized_columns: list[dict[str, str]] = []
        for column in columns:
            if isinstance(column, dict):
                key = _normalize_text(column.get("key") or column.get("id") or column.get("name") or column.get("field"))
                label = _normalize_text(column.get("label") or column.get("title") or column.get("header") or key)
            else:
                key = _normalize_text(column)
                label = key
            if key or label:
                normalized_columns.append({"key": key or label, "label": label or key})
        if normalized_columns:
            return [[column["label"] for column in normalized_columns]] + [
                [_normalize_text(row.get(column["key"])) for column in normalized_columns]
                for row in rows
                if isinstance(row, dict)
            ]
    return rows


def _report_file_spec_from_payload(payload: dict[str, Any], file_format: str) -> dict[str, Any]:
    normalized = _normalize_report_payload(payload, database_id=_normalize_text(payload.get("database_id")) or None)
    title = _normalize_text(normalized.get("title")) or "Report"
    source_tool_results = list(normalized.get("source_tool_results") or [])
    source_file_spec = (
        dict(normalized.get("source_file_spec") or {})
        if isinstance(normalized.get("source_file_spec"), dict)
        else {}
    )
    if source_file_spec and not _is_report_source_file_spec_empty_for_format(source_file_spec, file_format):
        source_file_spec["format"] = file_format
        source_file_spec["file_name"] = _report_file_name(
            _normalize_text(source_file_spec.get("file_name"))
            or _normalize_text(normalized.get("file_name_base"))
            or title,
            file_format,
        )
        source_file_spec["title"] = _normalize_text(source_file_spec.get("title")) or title
        return _repair_report_file_spec_with_tool_results(source_file_spec, source_tool_results)

    summary = _normalize_text(normalized.get("summary"))
    sections = _normalize_report_sections(normalized.get("sections"))
    tables = _normalize_report_tables(normalized.get("tables"))
    if not tables:
        tables = _generic_report_tool_tables_from_results(source_tool_results)
    report_tables = [
        {
            "title": _normalize_text(table.get("title")) or f"Table {index}",
            "columns": list(table.get("columns") or []),
            "rows": _report_rows_for_table(table),
        }
        for index, table in enumerate(tables, start=1)
    ]
    metadata = {
        "report": True,
        "report_title": title,
        "report_summary": summary,
        "report_sections": sections,
        "report_tables": report_tables,
        "database_id": normalized.get("database_id"),
        "source_tool_results": normalized.get("source_tool_results") or [],
    }
    spec: dict[str, Any] = {
        "format": file_format,
        "file_name": _report_file_name(_normalize_text(normalized.get("file_name_base")) or title, file_format),
        "title": title,
        "metadata": metadata,
    }
    if file_format == "xlsx":
        sheets: list[dict[str, Any]] = []
        summary_rows = [["Field", "Value"]]
        if summary:
            summary_rows.append(["Summary", summary])
        if normalized.get("database_id"):
            summary_rows.append(["Database", normalized.get("database_id")])
        summary_rows.append(["Tables", str(len(report_tables))])
        summary_rows.append(["Rows", str(_report_table_row_count(report_tables))])
        sheets.append({"title": "Summary", "rows": summary_rows, "header_row_index": 1})
        for table in report_tables:
            sheets.append({"title": table["title"], "rows": table["rows"], "header_row_index": 1})
        spec["sheets"] = sheets
    elif file_format == "csv":
        spec["rows"] = list((report_tables[0] or {}).get("rows") or []) if report_tables else [["Summary"], [summary or title]]
    else:
        content_lines = [title]
        if summary:
            content_lines.extend(["", summary])
        for section in sections:
            content_lines.extend(["", section.get("heading") or "Section", section.get("body") or ""])
        spec["content"] = "\n".join(content_lines)
    return _repair_report_file_spec_with_tool_results(spec, source_tool_results)


def _send_report_failure_to_chat(*, row: AppAiPendingAction, current_user: Any, error_text: str) -> None:
    conversation_id = _normalize_text(row.conversation_id)
    if not conversation_id:
        return
    try:
        from backend.chat.service import chat_service

        sender_user_id = _resolve_action_message_sender(
            row,
            fallback_user_id=int(_user_attr(current_user, "id", 0) or 0),
        )
        message = chat_service.send_message(
            current_user_id=sender_user_id,
            conversation_id=conversation_id,
            body=f"Не удалось создать отчёт: {_normalize_text(error_text) or 'unknown error'}",
            body_format="markdown",
            reply_to_message_id=_normalize_text(row.message_id) or None,
            defer_push_notifications=True,
        )
        message_id = _normalize_text(message.get("id"))
        if message_id:
            _publish_chat_message_created(conversation_id=conversation_id, message_id=message_id)
    except Exception:
        logger = __import__("logging").getLogger(__name__)
        logger.exception("Failed to send report format choice failure message")


def _execute_report_format_choice(
    *,
    row: AppAiPendingAction,
    payload: dict[str, Any],
    current_user: Any,
    payload_overrides: dict[str, Any] | None,
) -> dict[str, Any]:
    requester_user_id = int(getattr(row, "requester_user_id", 0) or 0)
    current_user_id = int(_user_attr(current_user, "id", 0) or 0)
    if requester_user_id and requester_user_id != current_user_id:
        raise PermissionError("Only the requester can choose the report format")
    file_format = _normalize_report_format((payload_overrides or {}).get("format"))
    spec = _report_file_spec_from_payload(payload, file_format)
    uploads: list[UploadFile] = []
    try:
        uploads = build_generated_uploads([spec])
        from backend.chat.service import chat_service

        sender_user_id = _resolve_action_message_sender(row, fallback_user_id=current_user_id)
        message = chat_service.send_files(
            current_user_id=sender_user_id,
            conversation_id=_normalize_text(row.conversation_id),
            body=_normalize_text(payload.get("title")) or "Report",
            uploads=uploads,
            reply_to_message_id=_normalize_text(row.message_id) or None,
            defer_push_notifications=True,
        )
        message_id = _normalize_text(message.get("id"))
        if message_id:
            _publish_chat_message_created(conversation_id=_normalize_text(row.conversation_id), message_id=message_id)
        return {
            "success": True,
            "format": file_format,
            "message_id": message_id or None,
            "generated_files": [
                {
                    "attachment_id": _normalize_text(item.get("id")) or None,
                    "file_name": _normalize_text(item.get("file_name")) or None,
                    "size_bytes": _to_int(item.get("file_size")),
                }
                for item in list(message.get("attachments") or [])
                if isinstance(item, dict)
            ],
        }
    except Exception as exc:
        _send_report_failure_to_chat(row=row, current_user=current_user, error_text=_normalize_text(exc))
        raise
    finally:
        for upload in uploads:
            try:
                upload.file.close()
            except Exception:
                pass


def _execute_consumable(*, action_type: str, payload: dict[str, Any], database_id: str, current_user: Any) -> dict[str, Any]:
    changed_by = _normalize_text(_user_attr(current_user, "username")) or "IT-WEB"
    expected = payload.get("expected_item")
    if not expected or expected.get("id") != payload.get("item_id") or expected.get("inv_no") != payload.get("inv_no"):
        raise ValueError("Данные расходника не зафиксированы. Подготовьте новую карточку.")
    write = queries.consume_consumable_stock if action_type == ACTION_CONSUMABLE_CONSUME else queries.set_consumable_stock_qty
    try:
        result = write(
            db_id=database_id, item_id=payload["item_id"], inv_no=payload["inv_no"],
            qty=payload["qty"], changed_by=changed_by, expected_item=expected,
        )
    except Exception:
        logger.exception("Could not verify consumable write item=%s", payload["item_id"])
        result = {
            "success": False, "outcome": "unknown",
            "message": "Не удалось подтвердить изменение. Проверьте остаток в ITinvent, прежде чем повторять действие.",
        }
    if result.get("success") or result.get("outcome") == "unknown":
        try:
            invalidate_equipment_cache(database_id)
        except Exception:
            logger.exception("Consumable cache invalidation failed after inventory write")
    return result


def _apply_office_mail_overrides(payload: dict[str, Any], overrides: dict[str, Any] | None) -> dict[str, Any]:
    if isinstance(overrides, dict) and "saved_document" in overrides:
        # The pin is immutable and server-owned: a forged key must never create,
        # replace or drop it — for pinned and for ordinary cards alike.
        raise ValueError("saved_document cannot be overridden")
    if isinstance(overrides, dict) and "pin_delivery" in overrides:
        # Same immutable server-owned rule for the delivery pin.
        raise ValueError("pin_delivery cannot be overridden")
    if isinstance(overrides, dict) and ("additional_documents" in overrides or "required_attachment_count" in overrides or "attachment_turn" in overrides):
        # Bundle pins and their server-owned count/turn are immutable: a forged key
        # must never create, replace or drop them.
        raise ValueError("additional_documents cannot be overridden")
    if isinstance(overrides, dict) and ("report_bundle" in overrides or "mail_document" in overrides):
        # The frozen server-generated report pin is immutable: a forged key must
        # never create, replace or drop it — including an absent-key overwrite.
        raise ValueError("report_bundle cannot be overridden")
    if isinstance(overrides, dict) and ("history_documents" in overrides or "history_parent_id" in overrides or "attachment_scope" in overrides):
        # History pins are immutable server-owned state: no override may create,
        # replace, rescope or drop them.
        raise ValueError("history documents cannot be overridden")
    if not isinstance(overrides, dict) or not overrides:
        return dict(payload or {})
    next_payload = dict(payload or {})
    if "history_documents" in payload or "report_bundle" in payload or "mail_document" in payload:
        # A pinned shared-history or server-report draft is editable in its letter
        # text only; everything that decides content, recipients or attachments is
        # frozen at build time.
        if set(overrides) - {"subject", "body"} or not all(isinstance(v, str) for v in overrides.values()):
            raise ValueError("В письме с документами можно изменить только тему и текст.")
        next_payload.update({key: _normalize_text(value) for key, value in overrides.items()})
        if (not 0 < len(next_payload["subject"]) <= 500 or "\r" in next_payload["subject"]
                or "\n" in next_payload["subject"] or not 0 < len(next_payload["body"]) <= 12000):
            raise ValueError("Проверьте тему и длину текста письма.")
        return next_payload
    if payload.get("forward_message_id"):
        if set(overrides) - {"subject", "body"} or not all(isinstance(v, str) for v in overrides.values()):
            raise ValueError("В пересылке можно изменить только тему и комментарий.")
        next_payload.update({key: _normalize_text(value) for key, value in overrides.items()})
        if not 0 < len(next_payload["subject"]) <= 500 or len(next_payload["body"]) > 12000:
            raise ValueError("Проверьте тему и длину комментария к письму.")
        return next_payload
    pinned = isinstance(next_payload.get("saved_document"), dict) and bool(_normalize_text((next_payload.get("saved_document") or {}).get("file_id")))
    if pinned:
        # A pinned card keeps exactly its verified document: attachment overrides are
        # rejected when they would substitute or mix content. The edit dialog sends
        # empty lists, which are a no-op rather than an attack surface.
        if _normalize_mail_attachment_refs(overrides.get("attachment_refs")) if "attachment_refs" in overrides else []:
            raise ValueError("attachments cannot be overridden for a pinned saved-document card")
        if _normalize_mail_generated_file_specs(overrides.get("generated_file_specs")) if "generated_file_specs" in overrides else []:
            raise ValueError("attachments cannot be overridden for a pinned saved-document card")
    for key in ("mailbox_id", "subject", "body", "reply_to_message_id"):
        if key in overrides:
            next_payload[key] = _normalize_text(overrides.get(key))
    if "is_html" in overrides:
        next_payload["is_html"] = bool(overrides.get("is_html", True))
    for key in ("to", "cc", "bcc"):
        if key in overrides:
            next_payload[key] = [_normalize_text(item) for item in list(overrides.get(key) or []) if _normalize_text(item)]
    if "attachment_refs" in overrides:
        next_payload["attachment_refs"] = _normalize_mail_attachment_refs(overrides.get("attachment_refs"))
    if "generated_file_specs" in overrides:
        next_payload["generated_file_specs"] = _normalize_mail_generated_file_specs(overrides.get("generated_file_specs"))
    if pinned:
        next_payload["attachment_refs"] = []
        next_payload["generated_file_specs"] = []
    if not next_payload.get("to"):
        raise ValueError("At least one recipient is required")
    if not _normalize_text(next_payload.get("body")):
        raise ValueError("body is required")
    if payload.get("pin_delivery"):
        # Delivery-pinned card: nothing that decides where or how the mail goes may
        # change at confirm time — subject/body-only edits stay allowed. Compared
        # after the same normalization both sides went through; a missing and an
        # empty mailbox/reply anchor are the same value.
        for key in ("to", "cc", "bcc"):
            if [str(item) for item in list(next_payload.get(key) or [])] != [str(item) for item in list(payload.get(key) or [])]:
                raise ValueError("Pinned delivery recipients cannot be overridden")
        if _normalize_text(next_payload.get("mailbox_id")) != _normalize_text(payload.get("mailbox_id")):
            raise ValueError("Pinned delivery mailbox cannot be overridden")
        if _normalize_text(next_payload.get("reply_to_message_id")) != _normalize_text(payload.get("reply_to_message_id")):
            raise ValueError("Pinned delivery reply anchor cannot be overridden")
        if bool(next_payload.get("is_html", True)) != bool(payload.get("is_html", True)):
            raise ValueError("Pinned delivery format cannot be overridden")
        if _normalize_mail_attachment_refs(next_payload.get("attachment_refs")) != _normalize_mail_attachment_refs(payload.get("attachment_refs")):
            raise ValueError("Pinned delivery attachments cannot be overridden")
        if _normalize_mail_generated_file_specs(next_payload.get("generated_file_specs")) != _normalize_mail_generated_file_specs(payload.get("generated_file_specs")):
            raise ValueError("Pinned delivery attachments cannot be overridden")
    return next_payload


def _resolve_office_mail_attachments(*, row: AppAiPendingAction, payload: dict[str, Any], current_user: Any) -> list[tuple[str, bytes]]:
    if "mail_document" in payload:
        from backend.ai_chat.draft_documents import read_mail_part

        pin = payload["mail_document"]
        return [(pin["file_name"], read_mail_part(current_user, pin))]
    if isinstance(payload, dict) and "report_bundle" in payload:
        # Frozen server-generated reports: every binding — owner, conversation, tab
        # scope, database, permissions, branch scopes and the encrypted manifest —
        # is re-verified inside the loader before any byte is returned. The key
        # being present but invalid or the store entry missing/expired is a
        # deterministic non-send, never a bare letter.
        from backend.ai_chat.report_bundle import load_report_bundle

        _require_permission(current_user, PERM_MAIL_ACCESS)
        files = load_report_bundle(row=row, payload=payload, current_user=current_user)
        if not files:
            raise ValueError("Письмо не отправлено. Отчёты недоступны.")
        return files
    if isinstance(payload, dict) and "history_documents" in payload:
        # Shared-history pins: re-resolve the exact live rows through the owner-
        # authorized download path and require byte equality with the stored pins,
        # order included. Deletion, substitution or lost access is a deterministic
        # non-send — there is no silent missing file and no older fallback. The key
        # being present but empty or malformed is corruption, not "no attachment":
        # fail closed instead of dropping through to a bare send.
        from backend.ai_chat.document_history import pin_documents

        stored = payload.get("history_documents")
        if not isinstance(stored, list) or not stored:
            raise ValueError("Письмо не отправлено. Вложение из истории недоступно.")
        _require_permission(current_user, PERM_CHAT_READ)
        _require_permission(current_user, PERM_MAIL_ACCESS)
        _pins, files = pin_documents(
            int(_user_attr(current_user, "id", 0) or 0),
            _normalize_text(row.conversation_id),
            [_normalize_text(pin.get("attachment_id")) for pin in stored if isinstance(pin, dict)],
            expected=stored,
        )
        return files
    saved_ref = payload.get("saved_document") if isinstance(payload, dict) else None
    if isinstance(saved_ref, dict) and _normalize_text(saved_ref.get("file_id")):
        # Pinned saved document: re-verify everything at confirm time — RBAC, owner
        # scope, immutable storage revision and exact content bytes. Fail closed: any
        # mismatch or unreadable file means no attachment and therefore no mail.
        _require_permission(current_user, PERM_MY_FILES_READ)
        _require_permission(current_user, PERM_MAIL_ACCESS)
        return _checked_saved_bundle(payload, current_user)
    refs = _normalize_mail_attachment_refs(payload.get("attachment_refs"))
    from backend.chat.db import chat_session
    from backend.chat.models import ChatMessageAttachment
    from backend.chat.service import chat_service

    attachments: list[tuple[str, bytes]] = []
    seen: set[tuple[str, str]] = set()
    for ref in refs:
        message_id = _normalize_text(ref.get("message_id"))
        attachment_id = _normalize_text(ref.get("attachment_id"))
        key = (message_id, attachment_id)
        if not message_id or not attachment_id or key in seen:
            continue
        seen.add(key)
        with chat_session() as session:
            attachment = session.get(ChatMessageAttachment, attachment_id)
            if attachment is None or attachment.message_id != message_id:
                raise LookupError("Mail attachment was not found in chat")
            if _normalize_text(attachment.conversation_id) != _normalize_text(row.conversation_id):
                raise ValueError("Mail attachment belongs to another chat conversation")
        file_payload = chat_service.get_attachment_for_download(
            current_user_id=int(_user_attr(current_user, "id", 0) or 0),
            message_id=message_id,
            attachment_id=attachment_id,
        )
        file_path = Path(_normalize_text(file_payload.get("path")))
        if not file_path.exists() or not file_path.is_file():
            raise LookupError("Mail attachment file was not found")
        attachments.append((_normalize_text(file_payload.get("file_name")) or file_path.name, file_path.read_bytes()))
    generated_specs = _normalize_mail_generated_file_specs(payload.get("generated_file_specs"))
    if generated_specs:
        available_slots = max(0, 5 - len(attachments))
        uploads = build_generated_uploads(generated_specs[:available_slots])
        for upload in uploads:
            try:
                upload.file.seek(0)
                attachments.append((_normalize_text(upload.filename) or "attachment.bin", upload.file.read()))
            finally:
                try:
                    upload.file.close()
                except Exception:
                    pass
    return attachments


def _execute_office_mail(*, action_type: str, payload: dict[str, Any], current_user: Any, row: AppAiPendingAction | None = None) -> dict[str, Any]:
    _require_permission(current_user, PERM_MAIL_ACCESS)
    if payload.get("requires_attachment") or payload.get("attachment_parent_id"):
        required_ref = payload.get("saved_document") if isinstance(payload.get("saved_document"), dict) else {}
        if not _normalize_text((required_ref or {}).get("file_id")):
            raise ValueError("Письмо не отправлено. Прикрепите документ в ассистенте перед отправкой.")
    if action_type == ACTION_OFFICE_MAIL_REPLY:
        # Recheck after claiming the card, outside the DB transaction. Failure here
        # is a definite non-send, not an ambiguous Exchange delivery timeout.
        expected = payload.get("reply_source")
        if not expected or not payload.get("pin_delivery"):
            raise ValueError("Ответ не отправлен. Откройте исходное письмо и подготовьте новый черновик.")
        try:
            original = mail_service.get_message(
                user_id=int(_user_attr(current_user, "id", 0) or 0),
                mailbox_id=payload.get("mailbox_id"), message_id=payload["reply_to_message_id"], fresh=True,
            )
            actual = reply_source(original)
            if "content_sha256" in expected:
                actual["content_sha256"] = mail_content_digest(original)
        except Exception as exc:
            raise ValueError("Ответ не отправлен. Не удалось проверить исходное письмо.") from exc
        if expected != actual:
            raise ValueError("Ответ не отправлен. Исходное письмо изменилось. Откройте его заново.")
    if payload.get("helpdesk_mail"):
        _require_permission(current_user, PERM_CHAT_AI_USE)
        if payload.get("to") != [helpdesk_route().get("email")]:
            raise ValueError(ROUTE_CHANGED)
    forward_args = {}
    body = _normalize_text(payload.get("body"))
    if action_type == ACTION_OFFICE_MAIL_FORWARD:
        expected = payload.get("forward_source")
        if not expected or not payload.get("pin_delivery") or payload.get("is_html", True):
            raise ValueError("Письмо не отправлено. Создайте черновик пересылки заново.")
        lookup = dict(user_id=int(_user_attr(current_user, "id", 0) or 0),
                      mailbox_id=payload["mailbox_id"], message_id=payload["forward_message_id"])
        try:
            message = mail_service.get_message(**lookup, fresh=True)
            actual = forward_identity(message)
            attachments = []
            pins = []
            if not expected.get("without_files"):
                pins, attachments = mail_service.forward_attachments(**lookup, message=message)
            else:
                actual["without_files"] = True
            actual["attachments"] = pins
        except Exception as exc:
            raise ValueError("Письмо не отправлено. Не удалось проверить оригинал и вложения.") from exc
        if (actual != expected or actual["id"] != lookup["message_id"]
                or actual["mailbox_id"] != lookup["mailbox_id"]):
            raise ValueError("Письмо не отправлено. Оригинал или вложения изменились.")
        body = "\n\n".join(filter(None, (body, expected["quote"])))
        # Only the bytes verified above may leave the mailbox, never a second automatic selection.
        forward_args = {"forward_message_id": lookup["message_id"], "forward_attachment_refs": []}
    else:
        if row is None and isinstance(payload, dict) and ("history_documents" in payload or "report_bundle" in payload):
            # A shared-history or server-report draft only exists as a durable card:
            # without the row there is no binding to re-verify against — never a bare send.
            raise ValueError("Письмо не отправлено. Вложения недоступны.")
        attachments = _resolve_office_mail_attachments(row=row, payload=payload, current_user=current_user) if row is not None else []
    result = mail_service.send_message(
        user_id=int(_user_attr(current_user, "id", 0) or 0),
        mailbox_id=_normalize_text(payload.get("mailbox_id")) or None,
        to=[_normalize_text(item) for item in list(payload.get("to") or []) if _normalize_text(item)],
        cc=[_normalize_text(item) for item in list(payload.get("cc") or []) if _normalize_text(item)],
        bcc=[_normalize_text(item) for item in list(payload.get("bcc") or []) if _normalize_text(item)],
        subject=_normalize_text(payload.get("subject")),
        body=body,
        is_html=bool(payload.get("is_html", True)),
        attachments=attachments,
        **forward_args,
        reply_to_message_id=_normalize_text(payload.get("reply_to_message_id")) if action_type == ACTION_OFFICE_MAIL_REPLY else "",
        idempotency_key=f"ai-action:{row.id}" if row is not None else "",
        require_idempotency=row is not None,
    )
    return {"success": result.get("ok") is True, "attachment_count": len(attachments), **result}


def _task_acknowledgement_lost(exc: Exception) -> bool:
    if isinstance(exc, DBAPIError):
        # PostgreSQL connection exceptions and query cancellation (including statement timeout).
        state = str(getattr(exc.orig, "sqlstate", None) or getattr(exc.orig, "pgcode", None) or "")
        if exc.connection_invalidated or state.startswith("08") or state == "57014":
            return True
        exc = exc.orig
    return isinstance(exc, (TimeoutError, ConnectionError, DatabaseTimeoutError, DisconnectionError))


def _execute_office_task_create(*, payload: dict[str, Any], current_user: Any, action_id: str | None = None) -> dict[str, Any]:
    _require_any_permission(current_user, (PERM_TASKS_CREATE, PERM_TASKS_WRITE))
    task = hub_service.create_task(
        title=_normalize_text(payload.get("title")),
        description=_normalize_text(payload.get("description")),
        assignee_user_id=int(_to_int(payload.get("assignee_user_id")) or 0),
        controller_user_id=int(_to_int(payload.get("controller_user_id")) or 0),
        due_at=_normalize_text(payload.get("due_at")) or None,
        project_id=_normalize_text(payload.get("project_id")) or None,
        object_id=_normalize_text(payload.get("object_id")) or None,
        protocol_date=_normalize_text(payload.get("protocol_date")) or None,
        priority=_normalize_text(payload.get("priority"), "normal"),
        actor=_user_dict(current_user),
        **_task_files_for_creation(payload, current_user, action_id),
    )
    return {"success": True, "task": task, "task_id": _normalize_text(task.get("id")) or None}


def _execute_office_task_comment(*, payload: dict[str, Any], current_user: Any) -> dict[str, Any]:
    _require_permission(current_user, PERM_TASKS_READ)
    task_id = _normalize_text(payload.get("task_id"))
    body = _normalize_text(payload.get("body"))
    user_payload = _user_dict(current_user)
    from backend.chat.task_discussion import is_task_discussion_chat_enabled, send_task_discussion_message

    if is_task_discussion_chat_enabled():
        message = send_task_discussion_message(
            task_id=task_id,
            actor_user_id=int(user_payload.get("id") or 0),
            body=body,
        )
        return {
            "success": bool(message),
            "message": message,
            "task_id": task_id,
            "conversation_id": _normalize_text(message.get("conversation_id")) or None,
        }
    comment = hub_service.add_task_comment(
        task_id=task_id,
        user=user_payload,
        body=body,
    )
    return {"success": bool(comment), "comment": comment, "task_id": task_id}


def _execute_office_task_status(*, payload: dict[str, Any], current_user: Any) -> dict[str, Any]:
    _require_permission(current_user, PERM_TASKS_READ)
    task_id = _normalize_text(payload.get("task_id"))
    operation = _normalize_text(payload.get("operation")).lower()
    user_payload = _user_dict(current_user)
    if operation == "start":
        task = hub_service.start_task(task_id=task_id, user=user_payload)
    elif operation == "submit":
        task = hub_service.submit_task(
            task_id=task_id,
            user=user_payload,
            comment=_normalize_text(payload.get("comment")),
            file_name=None,
            file_bytes=None,
            file_mime=None,
        )
    elif operation in {"approve", "reject"}:
        task = hub_service.review_task(
            task_id=task_id,
            reviewer=user_payload,
            decision=operation,
            comment=_normalize_text(payload.get("comment")),
            is_admin=_is_admin_user(current_user),
        )
    else:
        raise ValueError("Unsupported task status operation")
    return {"success": bool(task), "task": task, "task_id": task_id, "operation": operation}


def _execute_office_task_update(*, payload: dict[str, Any], current_user: Any) -> dict[str, Any]:
    _require_permission(current_user, PERM_TASKS_WRITE)
    task_id = _normalize_text(payload.get("task_id"))
    update_payload: dict[str, Any] = {}
    for key in ("title", "description", "due_at", "priority"):
        if _normalize_text(payload.get(key)):
            update_payload[key] = _normalize_text(payload.get(key))
    if not update_payload:
        raise ValueError("No task changes to apply")
    task = hub_service.update_task(
        task_id,
        update_payload,
        actor_user_id=int(_user_attr(current_user, "id", 0) or 0),
        is_admin=_is_admin_user(current_user),
    )
    if not task:
        raise LookupError("Task not found or not editable")
    return {"success": True, "task": task, "task_id": task_id, "updated_fields": sorted(update_payload)}


def _execute_ad_unlock(*, payload: dict[str, Any], current_user: Any) -> dict[str, Any]:
    _require_permission(current_user, PERM_AD_USERS_MANAGE)
    from backend.services.ad_users_service import unlock_ad_user_account
    from backend.ai_chat.tools.ad import AdUnlockDraftArgs

    args = AdUnlockDraftArgs.model_validate(payload)
    return unlock_ad_user_account(
        login=args.login,
        object_guid=_normalize_text(payload.get("object_guid")),
        expected_lockout_time=_normalize_text(payload.get("lockout_time")),
    )


def _execute_network_wol(*, payload: dict[str, Any], current_user: Any) -> dict[str, Any]:
    _require_permission(current_user, PERM_NETWORKS_WRITE)
    from backend.ai_chat.tools.network import NetworkWolDraftArgs, _normalize_mac, _send_wol_packet

    args = NetworkWolDraftArgs.model_validate(payload)
    if not args.mac_address:
        raise ValueError("В карточке WOL отсутствует MAC-адрес")
    mac = _normalize_mac(args.mac_address)
    _send_wol_packet(mac, args.broadcast_ip)
    return {"success": True, "packet_sent": True, "mac_address": mac,
            "broadcast_ip": args.broadcast_ip, "message": "WOL-пакет отправлен"}


def _require_action_database(user: Any, database_id: str, *, mcp_card: bool) -> None:
    """Re-resolve the action's frozen database against the confirmer's current assignment.

    The draft pinned ``database_id`` at creation time; if the employee's effective
    database no longer resolves to that exact value (reassignment, revoked pinned or
    dangling assignment), the confirmation must not run in a database the user can no
    longer reach, and must never silently switch targets.
    """
    from backend.ai_chat.tools.context import resolve_effective_database_id

    user_dict = _user_dict(user) | {
        "telegram_id": _user_attr(user, "telegram_id"),
        "assigned_database": _user_attr(user, "assigned_database"),
    }
    # Legacy admin portal multi-db: an admin may act across configured databases, so
    # the frozen id counts as an explicit valid selection. MCP cards have a single
    # database scope: the resolver decides from assignment alone.
    explicit_database_id = database_id if _is_admin_user(user) and not mcp_card else None
    resolved = _normalize_text(
        resolve_effective_database_id(user_payload=user_dict, explicit_database_id=explicit_database_id)
    )
    if resolved != _normalize_text(database_id):
        raise ValueError("The database of this action is no longer available to this employee")


def confirm_action(*, action_id: str, current_user: Any, payload_overrides: dict[str, Any] | None = None) -> dict[str, Any]:
    from backend.ai_chat.inventory_scope import action_scope
    with action_scope(current_user):
        return _confirm_action(action_id=action_id, current_user=current_user, payload_overrides=payload_overrides)


def _confirm_action(*, action_id: str, current_user: Any, payload_overrides: dict[str, Any] | None = None) -> dict[str, Any]:
    normalized_action_id = _normalize_text(action_id)
    current_user_id = int(_user_attr(current_user, "id", 0) or 0)
    with app_session() as session:
        row = session.get(AppAiPendingAction, normalized_action_id)
        if row is None:
            raise LookupError("Action was not found")
        if int(row.requester_user_id or 0) != current_user_id:
            raise PermissionError("Only the action initiator can confirm it")
        shared_tagged = _normalize_text(row.run_id).startswith(("mcpact-0-t", "desktopmail-0-t"))
        if shared_tagged:
            # Generation-zero cards of the shared-actions runtime: every confirm —
            # replayed or fresh — re-verifies the operator gates and the permission
            # triplet, and the card must be anchored to a materialized chat message.
            from backend.assistant_gateway.grants import shared_actions_enabled
            from backend.assistant_gateway.mcp import _act_draft_enabled, _act_mail_send_draft_enabled

            if not shared_actions_enabled(getattr(current_user, "permissions", None)):
                raise PermissionError("Общие действия в Desktop отключены.")
            if not _act_draft_enabled():
                raise PermissionError("Подготовка действий в Desktop отключена.")
            if row.action_type in (ACTION_AD_UNLOCK, ACTION_NETWORK_WOL):
                from backend.assistant_gateway.mcp import _act_draft_exposable

                tool_id = "ad.action.unlock_draft" if row.action_type == ACTION_AD_UNLOCK else "network.action.wol_draft"
                if not _act_draft_exposable(tool_id, shared_actions=True):
                    raise PermissionError("Администратор отключил это действие.")
                if payload_overrides:
                    raise ValueError("Цель действия нельзя менять при подтверждении.")
            if row.action_type in OFFICE_MAIL_ACTIONS and not _act_mail_send_draft_enabled():
                raise PermissionError("Подготовка писем в Desktop отключена.")
            if not _normalize_text(row.message_id):
                raise ValueError("Действие недоступно. Обновите карточку.")
            if row.action_type == ACTION_CHAT_MESSAGE_SEND and payload_overrides:
                # Shared chat cards are immutable end to end: no override path exists
                # for them at all, before or after the CAS claim.
                raise ValueError("Параметры сообщения нельзя изменять при подтверждении.")
        desktop_mail = row.action_type in OFFICE_MAIL_ACTIONS and (
            _normalize_text(row.run_id).startswith(DESKTOP_MAIL_RUN_PREFIX)
            or (shared_tagged and row.action_type in {ACTION_OFFICE_MAIL_REPLY, ACTION_OFFICE_MAIL_FORWARD})
            or (shared_tagged and row.action_type == ACTION_OFFICE_MAIL_SEND
                and bool((_json_loads(row.payload_json, {}) or {}).get('attachment_parent_id')))
        )
        if desktop_mail:
            # mail_intent imports the action builders. Recheck before returning even a replayed preview.
            from backend.assistant_gateway.mail_intent import mail_intent_enabled

            for permission in (PERM_CHAT_AI_USE, PERM_CHAT_READ, PERM_CHAT_AI_SANDBOX, PERM_MAIL_ACCESS):
                _require_permission(current_user, permission)
            if not mail_intent_enabled():
                raise PermissionError("Подготовка писем в Desktop отключена.")
        from backend.ai_chat.access import require_conversation_access
        require_conversation_access(row.conversation_id, current_user_id, db=session, lock=True, require_mapping=desktop_mail)
        _reconcile_mail_action_results(session, [row])
        if _set_expired_if_needed(row):
            session.flush()
            return _action_to_card(row)
        if row.status != ACTION_STATUS_PENDING:
            return _action_to_card(row)
        if row.action_type == ACTION_HELPDESK_REQUEST_CREATE and payload_overrides:
            raise ValueError("Параметры заявки нельзя изменять при подтверждении.")
        if row.action_type == ACTION_OFFICE_TASK_CREATE and payload_overrides:
            raise ValueError("Параметры задачи нельзя изменять при подтверждении.")
        if row.action_type in TASK_DOCUMENT_ACTIONS:
            _check_task_documents(row, current_user)
        if row.action_type in INVENTORY_ACTION_TYPES and payload_overrides:
            raise ValueError("Параметры ITinvent нельзя изменять при подтверждении.")
        if row.action_type in MEMORY_ACTIONS:
            if payload_overrides:
                # Memory cards are immutable end to end, exactly like shared chat.
                raise ValueError("Параметры памяти нельзя изменять при подтверждении.")
            if not _normalize_text(row.run_id).startswith("mcpact-0-t"):
                # Memory writes exist exclusively as shared-actions portal cards.
                raise ValueError("Действие недоступно. Обновите карточку.")
        if row.action_type == ACTION_CHAT_MESSAGE_SEND and payload_overrides:
            stored_payload = _json_loads(row.payload_json, {}) or {}
            if stored_payload.get("saved_document") is not None:
                # A pinned card is immutable end to end: any nonempty override is a
                # forgery attempt. Rejecting here, before the CAS claim, keeps the
                # card pending so a legitimate confirmation can still execute it.
                raise ValueError("Pinned chat actions do not accept payload overrides")
        claim_values = {
            "status": ACTION_STATUS_EXECUTING,
            "executed_by_user_id": current_user_id or None,
            "updated_at": _utc_now(),
        }
        if row.action_type in OFFICE_MAIL_ACTIONS:
            # Freeze the exact confirmed content before contacting Exchange. A
            # restart must never reconcile edited mail against the old draft body.
            if desktop_mail and payload_overrides:
                if (set(payload_overrides) - {"subject", "body"}
                        or not all(isinstance(value, str) for value in payload_overrides.values())):
                    raise ValueError("Можно изменить только тему и текст письма.")
            confirmed_payload = _apply_office_mail_overrides(_json_loads(row.payload_json, {}) or {}, payload_overrides)
            waiting_ref = confirmed_payload.get("saved_document") if isinstance(confirmed_payload.get("saved_document"), dict) else {}
            if confirmed_payload.get("attachment_parent_id") or (shared_tagged and waiting_ref):
                # A card born of the portal attach flow is only confirmable while the
                # structured migration and the file-read capability are still in effect:
                # the rechecks mirror draft creation so a flag rollback or a permission
                # revocation cannot be circumvented through an already-bound card.
                from backend.assistant_gateway.mcp import _act_mail_send_draft_enabled

                if not _act_mail_send_draft_enabled():
                    raise PermissionError("Подготовка писем в Desktop отключена.")
                _require_permission(current_user, PERM_MY_FILES_READ)
                if not _normalize_text((waiting_ref or {}).get("file_id")) or not _normalize_text(row.message_id):
                    raise ValueError("Прикрепите документ в ассистенте перед отправкой.")
            if confirmed_payload.get("requires_attachment") and not _normalize_text((waiting_ref or {}).get("file_id")):
                # A card still waiting for its employee-attached document can never
                # be confirmed — overrides cannot supply the server-owned pin, so
                # this refusal is absolute. The card stays pending for the attach flow.
                raise ValueError("Прикрепите документ в ассистенте перед отправкой.")
            if "history_documents" in confirmed_payload:
                # Shared-history draft: the live permissions are rechecked before the
                # CAS claim exactly like the other structured flows; scoped MCP cards
                # additionally re-verify the sandbox capability and the structured
                # mail flag, including when the confirm targets a replacement card.
                for permission in (PERM_CHAT_READ, PERM_CHAT_AI_USE, PERM_MAIL_ACCESS):
                    _require_permission(current_user, permission)
                if _normalize_text(confirmed_payload.get("attachment_scope")) != "shared":
                    from backend.assistant_gateway.mcp import _act_mail_send_draft_enabled

                    if not _act_mail_send_draft_enabled():
                        raise PermissionError("Подготовка писем в Desktop отключена.")
                    _require_permission(current_user, PERM_CHAT_AI_SANDBOX)
                from backend.ai_chat.document_history import normalize_history_pin

                history_pins = confirmed_payload.get("history_documents")
                pins_valid = isinstance(history_pins, list) and 1 <= len(history_pins) <= 5
                if pins_valid:
                    try:
                        for pin in history_pins:
                            normalize_history_pin(pin)
                    except (ValueError, TypeError):
                        pins_valid = False
                if not pins_valid or not _normalize_text(row.message_id):
                    # The card must carry complete server pins AND be anchored to a
                    # materialized portal message — a confirm of a draft whose chat
                    # echo never landed is not a delivery the employee ever saw.
                    raise ValueError("Прикрепите документ в ассистенте перед отправкой.")
            if desktop_mail:
                subject = confirmed_payload["subject"]
                if not 0 < len(subject) <= 500 or "\r" in subject or "\n" in subject or len(confirmed_payload["body"]) > 12000:
                    raise ValueError("Проверьте тему и длину текста письма.")
            claim_values.update(
                payload_json=_json_dumps(confirmed_payload),
                preview_json=_json_dumps(_build_office_mail_preview_v2(action_type=row.action_type, payload=confirmed_payload)),
            )
        claimed = session.execute(
            update(AppAiPendingAction)
            .where(
                AppAiPendingAction.id == normalized_action_id,
                AppAiPendingAction.requester_user_id == current_user_id,
                AppAiPendingAction.status == ACTION_STATUS_PENDING,
            )
            .values(**claim_values)
            .execution_options(synchronize_session=False)
        )
        if int(claimed.rowcount or 0) != 1:
            session.expire_all()
            current = session.get(AppAiPendingAction, normalized_action_id)
            return _action_to_card(current or row)
        session.expire_all()
        row = session.get(AppAiPendingAction, normalized_action_id)

    payload = _json_loads(row.payload_json, {}) or {}
    database_id = _normalize_text(row.database_id)
    if (
        row.action_type == ACTION_TRANSFER
        or row.action_type in ACTION_STATUS_CHANGE_TYPES
        or row.action_type in ACTION_LOCATION_CHANGE_TYPES
    ):
        # Idempotent-replay wiring (release review MAJOR-2): the SQL writers
        # record a stable operation id as a replay marker in CI_HISTORY and
        # recognise a re-execution of the same operation as a replay instead of
        # applying a blind second write. The id derives from the durable card
        # id, so every execution attempt of this card carries the same value;
        # any client-supplied value is overridden because the card identity is
        # the authoritative scope.
        payload = dict(payload)
        payload["operation_id"] = f"ac-{_normalize_text(row.id)}"
    if row.action_type in INVENTORY_ACTION_TYPES and not database_id:
        error = ValueError("Action database is not resolved")
        result = {"success": False, "message": str(error)}
    else:
        # A1: SQL mutations executed from AI action cards get a scoped driver
        # statement timeout so a hung ITINVENT write cannot block the request.
        from backend.ai_chat.timeouts import ai_sql_mutation_timeout_sec
        from backend.database.connection import ai_sql_query_timeout

        _sql_timeout_token = ai_sql_query_timeout.set(ai_sql_mutation_timeout_sec())
        try:
            require_conversation_access(row.conversation_id, current_user_id)
            pg = None
            if row.action_type in INVENTORY_ACTION_TYPES:
                from backend.ai_chat import inventory_actions

                # A frozen-database mismatch is permanent for this card: the raised
                # ValueError lands in the generic failure path (failed state), while
                # transient permission lookups keep the PermissionError/pending path.
                _require_action_database(
                    current_user,
                    database_id,
                    mcp_card=_normalize_text(row.run_id).startswith("mcpact-"),
                )
                _require_permission(current_user, PERM_DATABASE_WRITE)
                pg = inventory_actions.write_catalog(database_id, payload, row.id)
            if row.action_type in EQUIPMENT_CHANGE_TYPES:
                expected = payload.get("expected_items")
                if not expected or set(expected) != set(payload["inv_nos"]) or not all(
                    isinstance(item, dict) and item.get("id") for item in expected.values()
                ):
                    raise ValueError("В карточке не зафиксированы записи ITinvent. Подготовьте новую карточку.")
            if row.action_type == ACTION_TRANSFER:
                if pg is not None:
                    result = inventory_actions.execute(pg, current_user, row.action_type, payload)
                else:
                    result = _execute_transfer(payload=payload, database_id=database_id, current_user=current_user)
                try:
                    result["chat_act_delivery"] = _send_transfer_acts_to_chat(
                        row=row, result=result, current_user=current_user, **({"pg": pg} if pg is not None else {}),
                    )
                except Exception as exc:
                    logger.warning("Transfer act chat delivery failed for action %s: %s", row.id, type(exc).__name__)
                    result["chat_act_delivery"] = {
                        "sent_count": 0,
                        "messages": [],
                        "warning": "Акт создан. Не удалось подтвердить доставку в беседу. Проверьте вложения.",
                    }
            elif pg is not None:
                result = inventory_actions.execute(pg, current_user, row.action_type, payload)
            elif row.action_type in {ACTION_CONSUMABLE_CONSUME, ACTION_CONSUMABLE_QTY}:
                result = _execute_consumable(
                    action_type=row.action_type,
                    payload=payload,
                    database_id=database_id,
                    current_user=current_user,
                )
            elif row.action_type in ACTION_STATUS_CHANGE_TYPES | ACTION_LOCATION_CHANGE_TYPES:
                execute = _execute_status_change if row.action_type in ACTION_STATUS_CHANGE_TYPES else _execute_location_change
                result = execute(payload=payload, database_id=database_id, current_user=current_user)
            elif row.action_type in OFFICE_MAIL_ACTIONS:
                payload = _apply_office_mail_overrides(payload, payload_overrides)
                row.payload_json = _json_dumps(payload)
                row.preview_json = _json_dumps(_build_office_mail_preview_v2(action_type=row.action_type, payload=payload))
                result = _execute_office_mail(action_type=row.action_type, payload=payload, current_user=current_user, row=row)
            elif row.action_type == ACTION_AI_CHOICE:
                result = _execute_ai_choice(row=row, payload=payload, current_user=current_user, payload_overrides=payload_overrides)
            elif row.action_type == ACTION_REPORT_FORMAT_CHOICE:
                result = _execute_report_format_choice(
                    row=row, payload=payload, current_user=current_user, payload_overrides=payload_overrides
                )
            elif row.action_type == ACTION_DOC_CONVERT_FORMAT_CHOICE:
                result = _execute_doc_convert_format_choice(
                    row=row, payload=payload, current_user=current_user, payload_overrides=payload_overrides
                )
            elif row.action_type == ACTION_OFFICE_TASK_CREATE:
                result = _execute_office_task_create(payload=payload, current_user=current_user, action_id=row.id)
            elif row.action_type == ACTION_OFFICE_TASK_COMMENT:
                result = _execute_office_task_comment(payload=payload, current_user=current_user)
            elif row.action_type == ACTION_OFFICE_TASK_STATUS:
                result = _execute_office_task_status(payload=payload, current_user=current_user)
            elif row.action_type == ACTION_OFFICE_TASK_UPDATE:
                result = _execute_office_task_update(payload=payload, current_user=current_user)
            elif row.action_type in ACTION_WORKS_TYPES:
                result = _execute_works_action(
                    action_type=row.action_type,
                    payload=payload,
                    current_user=current_user,
                    database_id=database_id,
                    operation_id=f"ac-{row.id}",
                )
            elif row.action_type == ACTION_CHAT_MESSAGE_SEND:
                # Nonempty overrides on pinned cards are rejected before the CAS
                # claim in confirm_action; nothing pinned reaches this dispatch.
                result = _execute_chat_message_send(payload=payload, current_user=current_user, action_id=row.id)
            elif row.action_type in MEMORY_ACTIONS:
                # The digest-pinned payload is consumed here and scrubbed before the
                # terminal flush; neither execution path echoes note text anywhere.
                from backend.ai_chat import memory_notes

                if row.action_type == ACTION_MEMORY_SAVE:
                    memory_notes.save_note(user_id=current_user_id, **payload)
                else:
                    memory_notes.forget_note_by_id(user_id=current_user_id, **payload)
                result = {"success": True}
            elif row.action_type == ACTION_HELPDESK_REQUEST_CREATE:
                result = _execute_helpdesk_request_create(payload=payload, current_user=current_user, action_id=row.id)
            elif row.action_type == ACTION_AD_UNLOCK:
                result = _execute_ad_unlock(payload=payload, current_user=current_user)
            elif row.action_type == ACTION_NETWORK_WOL:
                if shared_tagged:
                    from backend.ai_chat.inventory_details import wake_target
                    from backend.ai_chat.tools.network import _normalize_mac

                    _require_permission(current_user, PERM_NETWORKS_WRITE)
                    _require_permission(current_user, PERM_DATABASE_READ)
                    _require_action_database(current_user, database_id, mcp_card=True)
                    target = wake_target(database_id, payload.get("identifier"))
                    if (not target or target["id"] != payload.get("inventory_item_id")
                            or target["branch_no"] != payload.get("inventory_branch")
                            or _normalize_mac(str(target["mac_address"])) != payload.get("mac_address")
                            or payload.get("broadcast_ip") != "255.255.255.255"):
                        raise ValueError("Устройство или доступ изменились. Подготовьте новую карточку.")
                result = _execute_network_wol(payload=payload, current_user=current_user)
            elif row.action_type == ACTION_SANDBOX_PERMISSION:
                _require_permission(current_user, PERM_CHAT_AI_USE)
                permission_id = _normalize_text(payload.get("permission_id"))
                if not permission_id:
                    raise ValueError("Sandbox permission id is missing")
                requested_scope = _normalize_text(
                    (payload_overrides or {}).get("scope") or payload.get("scope") or "once"
                )
                from backend.ai_sandbox.app_service import ai_sandbox_app_service

                permission_result = ai_sandbox_app_service.respond_permission(
                    permission_id=permission_id,
                    current_user_id=current_user_id,
                    decision="allow",
                    scope=requested_scope,
                )
                result = {
                    "success": permission_result.get("status") == "approved",
                    "permission": permission_result,
                }
            else:
                raise ValueError(f"Unsupported action_type: {row.action_type}")
        except WorkJournalWriteError:
            logger.exception("Work journal acknowledgement failed for action %s", row.id)
            result = {
                "success": False, "outcome": "unknown", "operation_id": f"ac-{row.id}",
                "message": "Не удалось подтвердить запись. Проверьте журнал работ. Не повторяйте регистрацию до проверки.",
            }
        except PermissionError:
            with app_session() as session:
                session.execute(
                    update(AppAiPendingAction)
                    .where(
                        AppAiPendingAction.id == normalized_action_id,
                        AppAiPendingAction.status == ACTION_STATUS_EXECUTING,
                    )
                    .values(status=ACTION_STATUS_PENDING, executed_by_user_id=None, updated_at=_utc_now())
                )
            raise
        except Exception as exc:
            result = {"success": False, "message": _normalize_text(exc) or "Action failed"}
            if (
                row.action_type in {ACTION_OFFICE_TASK_CREATE, ACTION_HELPDESK_REQUEST_CREATE}
                and _task_acknowledgement_lost(exc)
            ):
                # Hub commits before notifications and stores no action ID for exact reconciliation.
                result.update(
                    outcome="unknown",
                    message="Задача могла быть создана. Проверьте список задач. Не повторяйте создание до проверки.",
                )
            if row.action_type in OFFICE_MAIL_ACTIONS:
                code = _normalize_text(getattr(exc, "code", ""))
                if code in {"MAIL_SEND_TIMEOUT", "MAIL_SEND_UNKNOWN", "MAIL_SEND_IN_FLIGHT", "MAIL_SEND_FAILED"} or isinstance(exc, (TimeoutError, ConnectionError)):
                    result.update(
                        send_outcome="unknown", error_code=code or "MAIL_SEND_UNKNOWN",
                        message="Не удалось подтвердить результат отправки. Письмо могло быть отправлено. Проверьте папку «Отправленные»; не отправляйте его повторно.",
                    )
        finally:
            ai_sql_query_timeout.reset(_sql_timeout_token)

    with app_session() as session:
        current = session.get(AppAiPendingAction, normalized_action_id)
        if current is None:
            raise LookupError("Action was not found")
        if current.status != ACTION_STATUS_EXECUTING:
            return _action_to_card(current)
        current.payload_json = row.payload_json
        current.preview_json = row.preview_json
        if bool(result.get("keep_pending")) and bool(result.get("success", True)):
            current.status = ACTION_STATUS_PENDING
            current.error_text = None
        else:
            current.status = ACTION_STATUS_CONFIRMED if bool(result.get("success", True)) else ACTION_STATUS_FAILED
            current.error_text = (
                None
                if current.status == ACTION_STATUS_CONFIRMED
                else _normalize_text(result.get("message")) or "Action failed"
            )
        current.result_json = _json_dumps(result)
        current.executed_by_user_id = current_user_id or None
        current.updated_at = _utc_now()
        if current.action_type in MEMORY_ACTIONS and current.status in (ACTION_STATUS_CONFIRMED, ACTION_STATUS_FAILED):
            # The note text never persists beyond the decision: payload scrubbed at
            # the terminal transition; the static preview carries no content either.
            current.payload_json = "{}"
        session.flush()
        return _action_to_card(current)


def cancel_action(*, action_id: str, current_user: Any) -> dict[str, Any]:
    normalized_action_id = _normalize_text(action_id)
    sandbox_permission_id = ""
    with app_session() as session:
        row = session.get(AppAiPendingAction, normalized_action_id)
        if row is None:
            raise LookupError("Action was not found")
        current_user_id = int(_user_attr(current_user, "id", 0) or 0)
        if int(row.requester_user_id or 0) != current_user_id and not _is_admin_user(current_user):
            raise PermissionError("Only the action initiator can cancel it")
        current_now = _utc_now()
        expires_at = row.expires_at
        if expires_at is not None and expires_at.tzinfo is None:
            expires_at = expires_at.replace(tzinfo=timezone.utc)
        if row.status == ACTION_STATUS_PENDING and expires_at is not None and expires_at <= current_now:
            row = _transition_pending(session, row, status=ACTION_STATUS_EXPIRED, updated_at=current_now)
        if row.status == ACTION_STATUS_PENDING:
            if row.action_type == ACTION_SANDBOX_PERMISSION:
                _require_permission(current_user, PERM_CHAT_AI_USE)
                payload = _json_loads(row.payload_json, {}) or {}
                sandbox_permission_id = _normalize_text(payload.get("permission_id"))
                if not sandbox_permission_id:
                    raise ValueError("Sandbox permission id is missing")
            else:
                cancel_values = {
                    "status": ACTION_STATUS_CANCELLED,
                    "executed_by_user_id": int(_user_attr(current_user, "id", 0) or 0) or None,
                    "updated_at": _utc_now(),
                }
                if row.action_type in MEMORY_ACTIONS:
                    # Same terminal scrub as the confirm path.
                    cancel_values["payload_json"] = "{}"
                row = _transition_pending(session, row, **cancel_values)
        session.flush()
        if not sandbox_permission_id:
            return _action_to_card(row)

    # The permission row is the source of truth for both the in-message card
    # and the right-panel control. Its locked transition finalizes the mirrored
    # action card atomically in the same database transaction.
    from backend.ai_sandbox.app_service import ai_sandbox_app_service

    ai_sandbox_app_service.respond_permission(
        permission_id=sandbox_permission_id,
        current_user_id=current_user_id,
        decision="reject",
        scope="once",
    )
    with app_session() as session:
        current = session.get(AppAiPendingAction, normalized_action_id)
        if current is None:
            raise LookupError("Action was not found")
        return _action_to_card(current)
