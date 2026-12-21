"""Shared assistant-conversation document history (server-owned selection and pinning).

The source of truth is the actual corp-assistant conversation and its
``ChatMessageAttachment`` rows ordered by chat sequence — never model arguments,
never a shadow copy. Selection resolves ``latest``/``previous``/``both`` strictly
and returns ``[]`` for anything ambiguous or ineligible, which the callers turn
into a waiting card instead of a guess. Pinning re-reads exact bytes through the
owner-authorized download path so a confirm-time re-pin detects deletion or
substitution as a deterministic non-send.
"""
from __future__ import annotations

import hashlib
import re
from datetime import timezone
from pathlib import Path
from typing import Any

from sqlalchemy import and_, or_, select

from backend.ai_chat.access import MAIN_ASSISTANT_BOT_SLUG, require_bot_access
from backend.appdb.db import app_session
from backend.appdb.models import AppAiBot, AppAiBotConversation
from backend.chat.db import chat_read_session
from backend.chat.models import ChatMessage, ChatMessageAttachment

HISTORY_MIN_BYTES = 1
HISTORY_MAX_BYTES = 8 * 1024 * 1024
HISTORY_MAX_DOCUMENTS = 5
HISTORY_PAGE_SIZE = 101
# Selection scans the whole scope in one bounded select; a history longer than
# this is an incomplete page — never a reason to guess from a partial window.
HISTORY_SCAN_LIMIT = 1001

ELIGIBLE_EXTENSIONS = frozenset({"docx", "xlsx", "pptx", "pdf", "txt", "csv", "tsv"})
_UNSAFE_NAME_RE = re.compile(r'[<>:\"|\\/?*\x00-\x1f\u200e\u200f\u202a-\u202e\u2066-\u2069]')
_SHA256_RE = re.compile(r"[0-9a-f]{64}")


def _normalize_text(value: object) -> str:
    return str(value if value is not None else "").strip()


def plain_document_name(file_name: object) -> bool:
    """Name-shape guard shared by row eligibility and the tool validator:
    no path separators, colon, control characters or bidi overrides."""
    name = _normalize_text(file_name)
    if not name or name in {".", ".."} or len(name) > 255:
        return False
    return not _UNSAFE_NAME_RE.search(name)


def safe_history_file_name(file_name: object) -> bool:
    """Plain document name with an attachable document extension."""
    if not plain_document_name(file_name):
        return False
    name = _normalize_text(file_name)
    suffix = name.rsplit(".", 1)[-1].lower() if "." in name else ""
    return suffix in ELIGIBLE_EXTENSIONS


def normalize_history_pin(pin: Any) -> dict[str, Any]:
    """Validate and normalize one server-owned history pin (single shared shape)."""
    if not isinstance(pin, dict):
        raise ValueError("history pin is invalid")
    normalized = {
        "attachment_id": _normalize_text(pin.get("attachment_id")),
        "message_id": _normalize_text(pin.get("message_id")),
        "file_name": _normalize_text(pin.get("file_name")),
        "size": int(pin.get("size") or 0),
        "sequence": int(pin.get("sequence") or 0),
        "sha256": _normalize_text(pin.get("sha256")).lower(),
    }
    if (
        not normalized["attachment_id"]
        or not normalized["message_id"]
        or not normalized["file_name"]
        or not HISTORY_MIN_BYTES <= normalized["size"] <= HISTORY_MAX_BYTES
        or normalized["sequence"] <= 0
        or not _SHA256_RE.fullmatch(normalized["sha256"])
        or not safe_history_file_name(normalized["file_name"])
    ):
        raise ValueError("history pin is incomplete")
    return normalized


def document_scope(user_id: int, conversation_id: str, *, upload: bool = False) -> int:
    """Authorize the owner-scoped corp-assistant conversation and return its reset watermark.

    Uses only the existing server-authorized owner mapping: the exact
    user/bot/conversation row, an enabled main assistant and the live RBAC grant.
    ``upload=True`` additionally requires the bot to allow file input — publishing
    documents into the history is an upload, listing is not.
    """
    with app_session() as db:
        row = db.execute(
            select(AppAiBotConversation, AppAiBot)
            .join(AppAiBot, AppAiBot.id == AppAiBotConversation.bot_id)
            .where(
                AppAiBotConversation.user_id == int(user_id),
                AppAiBotConversation.conversation_id == str(conversation_id),
                AppAiBot.slug == MAIN_ASSISTANT_BOT_SLUG,
                AppAiBot.is_enabled.is_(True),
            )
        ).one_or_none()
        if not row:
            raise PermissionError("Assistant conversation unavailable")
        mapping, bot = row
        require_bot_access(db, bot, user_id)
        if upload and not bot.allow_file_input:
            raise PermissionError("Assistant conversation unavailable")
        reset = int(mapping.context_reset_seq or 0)
    from backend.chat.service import chat_service

    summary = chat_service.get_conversation_summary(
        current_user_id=int(user_id),
        conversation_id=str(conversation_id),
    )
    if summary.get("kind") != "ai" or summary.get("is_archived"):
        raise PermissionError("Assistant conversation unavailable")
    return reset


def _row_item(attachment_id, message_id, file_name, file_size, created_at, sequence) -> dict[str, Any]:
    name = _normalize_text(file_name)
    size = int(file_size or 0)
    stamp = created_at
    if stamp is not None and getattr(stamp, "tzinfo", None) is None:
        stamp = stamp.replace(tzinfo=timezone.utc)
    return {
        "attachment_id": _normalize_text(attachment_id),
        "message_id": _normalize_text(message_id),
        "file_name": name,
        "size": size,
        "created_at": stamp.isoformat() if stamp is not None else None,
        "sequence": int(sequence or 0),
        # Oversized and ineligible rows stay visible as disabled entries: hiding
        # them would silently fall back to a stale older revision.
        "eligible": bool(
            HISTORY_MIN_BYTES <= size <= HISTORY_MAX_BYTES and safe_history_file_name(name)
        ),
    }


def _owned_trigger(db, user_id: int, conversation_id: str, trigger_message_id: str):
    """Sequence and body of the employee's own live trigger message, or None."""
    return db.execute(
        select(ChatMessage.conversation_seq, ChatMessage.body).where(
            ChatMessage.id == str(trigger_message_id),
            ChatMessage.conversation_id == str(conversation_id),
            ChatMessage.sender_user_id == int(user_id),
            ChatMessage.is_deleted.is_(False),
        )
    ).one_or_none()


def document_rows(
    user_id: int,
    conversation_id: str,
    *,
    trigger_message_id: str = "",
    before=None,
    only=None,
    scan: bool = False,
) -> dict[str, Any]:
    """Bounded newest-first document rows for the authorized owner.

    ``scan=True`` is the internal selection path: a single bounded select of up to
    ``HISTORY_SCAN_LIMIT`` rows instead of repeated scope re-validation per page.
    """
    reset = document_scope(user_id, conversation_id)
    limit = HISTORY_SCAN_LIMIT if scan else HISTORY_PAGE_SIZE
    with chat_read_session() as db:
        A, M = ChatMessageAttachment, ChatMessage
        stmt = (
            select(A.id, A.message_id, A.file_name, A.file_size, A.created_at, M.conversation_seq)
            .join(M, M.id == A.message_id)
            .where(
                A.conversation_id == str(conversation_id),
                M.conversation_id == str(conversation_id),
                M.is_deleted.is_(False),
                M.conversation_seq > reset,
            )
        )
        if trigger_message_id:
            trigger = _owned_trigger(db, user_id, conversation_id, trigger_message_id)
            if trigger is None or int(trigger.conversation_seq or 0) <= reset:
                raise PermissionError("Trigger unavailable")
            stmt = stmt.where(M.conversation_seq <= trigger.conversation_seq)
        if before:
            anchor = db.execute(stmt.where(A.id == str(before))).one_or_none()
            if not anchor:
                raise LookupError("Cursor unavailable")
            stmt = stmt.where(
                or_(
                    M.conversation_seq < anchor.conversation_seq,
                    and_(M.conversation_seq == anchor.conversation_seq, A.id < str(before)),
                )
            )
        if only:
            stmt = stmt.where(A.id.in_([str(item) for item in only]))
        rows = db.execute(stmt.order_by(M.conversation_seq.desc(), A.id.desc()).limit(limit)).all()
    items = [_row_item(*row) for row in rows[: limit - 1]]
    has_more = len(rows) == limit
    next_before = items[-1]["attachment_id"] if has_more and items and not scan else None
    return {"items": items, "has_more": has_more, "next_before": next_before}


def pin_documents(user_id: int, conversation_id: str, ids, *, expected=None):
    """Re-resolve live rows and pin exact verified bytes for a strict id set.

    Returns ``(pins, [(name, data), ...])`` in the order of ``ids``. Every row
    must still live in this thread; combined size is bounded; multiple documents
    must carry distinct names. When ``expected`` is supplied it must equal the
    freshly computed pins exactly, order included — anything missing, unreadable,
    resized or substituted is a deterministic failure, never a partial result.
    """
    unique_ids = []
    seen = set()
    for raw in list(ids or []):
        attachment_id = _normalize_text(raw)
        if attachment_id and attachment_id not in seen:
            seen.add(attachment_id)
            unique_ids.append(attachment_id)
    if not 1 <= len(unique_ids) <= HISTORY_MAX_DOCUMENTS or len(unique_ids) != len(list(ids or [])):
        raise ValueError("history document selection is invalid")
    page = document_rows(user_id, conversation_id, only=unique_ids)
    rows = {item["attachment_id"]: item for item in page["items"]}
    if len(rows) != len(unique_ids):
        raise LookupError("history document is unavailable")
    ordered = [rows[attachment_id] for attachment_id in unique_ids]
    if any(not item["eligible"] for item in ordered):
        raise ValueError("history document is not attachable")
    if sum(int(item["size"]) for item in ordered) > HISTORY_MAX_BYTES:
        raise ValueError("history documents exceed the size limit")
    if len(ordered) > 1:
        names = [_normalize_text(item["file_name"]).casefold() for item in ordered]
        if len(set(names)) != len(names):
            raise ValueError("history documents must have different names")
    from backend.chat.service import chat_service

    pins: list[dict[str, Any]] = []
    files: list[tuple[str, bytes]] = []
    for item in ordered:
        payload = chat_service.get_attachment_for_download(
            current_user_id=int(user_id),
            message_id=item["message_id"],
            attachment_id=item["attachment_id"],
        )
        if _normalize_text(payload.get("file_name")) != item["file_name"]:
            raise LookupError("history document changed")
        path = Path(_normalize_text(payload.get("path")))
        try:
            with path.open("rb") as stream:
                data = stream.read(int(item["size"]) + 1)
        except (OSError, ValueError) as exc:
            raise LookupError("history document is unreadable") from exc
        if len(data) != int(item["size"]):
            raise LookupError("history document size changed")
        pin = {key: item[key] for key in ("attachment_id", "message_id", "file_name", "size", "sequence")}
        pin["sha256"] = hashlib.sha256(data).hexdigest()
        pins.append(pin)
        files.append((item["file_name"], data))
    if expected is not None:
        expected_pins = [normalize_history_pin(pin) for pin in list(expected)]
        if expected_pins != pins:
            raise LookupError("history documents changed")
    return pins, files


def select_documents(
    user_id: int,
    conversation_id: str,
    *,
    version: str,
    name: str | None,
    trigger_message_id: str = "",
    observed_text: str = "",
) -> list[dict[str, Any]]:
    """Resolve a history selector to exact rows, or ``[]`` when anything is ambiguous.

    ``latest``/``previous`` pick the newest/second-newest revision of one exact
    casefolded document name; the name may be omitted only when the scope holds a
    single distinct document name. ``both`` takes the newest revision of exactly
    two distinct names and never accepts a supplied name. Two different names are
    never versions of one another; there is no fallback to older or partial rows.
    Authorization failures (scope, trigger) raise — they are never a waiting card.
    """
    version = _normalize_text(version)
    if version not in {"latest", "previous", "both", "choose"}:
        return []
    if version == "choose":
        return []
    page = document_rows(user_id, conversation_id, trigger_message_id=trigger_message_id, scan=True)
    if page["has_more"]:
        # Incomplete scan: never guess from a partial window.
        return []
    rows = page["items"]
    if not rows:
        return []
    # A duplicated document name inside one message is ambiguous by construction.
    names_by_message: dict[str, set[str]] = {}
    for item in rows:
        key = _normalize_text(item["file_name"]).casefold()
        bucket = names_by_message.setdefault(item["message_id"], set())
        if key in bucket:
            return []
        bucket.add(key)
    distinct_names = {_normalize_text(item["file_name"]).casefold() for item in rows}
    supplied = _normalize_text(name).casefold()

    if version == "both":
        if supplied or len(distinct_names) != 2:
            return []
    elif supplied:
        if supplied not in distinct_names:
            return []
    else:
        # Nameless latest/previous is only defined for a single shared document.
        if len(distinct_names) != 1:
            return []
    if supplied:
        # Defense against model-invented names across ambiguous files: an explicit
        # name is honored only when the employee's own text mentions it. The web
        # anchor is the owned trigger body; the MCP anchor is the server-side input
        # observation, defaulting to empty — never a guessed name.
        if trigger_message_id:
            with chat_read_session() as db:
                trigger = _owned_trigger(db, user_id, conversation_id, trigger_message_id)
            hint = _normalize_text(trigger.body if trigger is not None else "").casefold()
        else:
            hint = _normalize_text(observed_text).casefold()
        if {candidate for candidate in distinct_names if candidate in hint} != {supplied}:
            # Conservative choice: the mention must single out exactly the supplied
            # name — a hint matching several candidates (or only a different one,
            # for example report.xlsx inside old-report.xlsx) is never a resolution.
            return []
    picked: list[dict[str, Any]] = []
    if version == "both":
        seen_names: set[str] = set()
        for item in rows:
            key = _normalize_text(item["file_name"]).casefold()
            if key in seen_names:
                continue
            seen_names.add(key)
            picked.append(item)
            if len(picked) == 2:
                break
        if len(picked) != 2:
            return []
    else:
        target = supplied or next(iter(distinct_names))
        revisions = [
            item for item in rows
            if _normalize_text(item["file_name"]).casefold() == target
        ]
        index = 0 if version == "latest" else 1
        if len(revisions) <= index:
            # Missing requested revision (for example no previous version exists).
            return []
        picked = [revisions[index]]
    if any(not item["eligible"] for item in picked):
        # Ineligible targets stay unresolvable; skipping them would silently
        # substitute a stale revision for the document the employee means.
        return []
    return picked
