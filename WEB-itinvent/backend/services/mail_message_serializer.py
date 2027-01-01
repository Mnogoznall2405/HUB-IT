from __future__ import annotations

import base64
import html
import logging
import os
import re
from typing import Any, Callable

from backend.services.mail_outgoing_html import plain_text_to_html
from backend.services.mail_reference_codec import (
    MAIL_FLAG_CATEGORY,
    build_inline_attachment_src,
    encode_attachment_token,
    encode_message_id,
    extract_attachment_raw_id,
    normalize_attachment_content_id,
    referenced_inline_content_ids,
)

logger = logging.getLogger(__name__)


def _normalize_text(value: Any, default: str = "") -> str:
    if value is None:
        return default
    try:
        text = str(value).strip()
    except Exception:
        return default
    return text or default


def _message_body_html(body: Any) -> str:
    # EWS Body and HTMLBody both inherit str. Read the type before converting
    # to str so literal tags and newlines stay intact in the reader and quotes.
    value = _normalize_text(body)
    return plain_text_to_html(value) if getattr(body, "body_type", None) == "Text" else value


def _resolve_person_avatar_url(email: Any) -> str | None:
    try:
        from backend.services.employee_photo_service import employee_photo_resolver
        return employee_photo_resolver.url_for_email(email)
    except Exception:
        return None


def serialize_person(value: Any, *, include_avatar: bool = True) -> dict[str, str | None]:
    if value is None:
        return {"name": None, "email": None, "display": None, "avatar_url": None}
    if isinstance(value, str):
        email = _normalize_text(value).lower()
        display = email or None
        return {
            "name": None,
            "email": email or None,
            "display": display,
            "avatar_url": _resolve_person_avatar_url(email) if include_avatar else None,
        }
    email = _normalize_text(getattr(value, "email_address", None)).lower()
    name = _normalize_text(
        getattr(value, "name", None)
        or getattr(value, "display_name", None)
        or getattr(value, "mailbox_name", None)
    )
    display = name or email or None
    return {
        "name": name or None,
        "email": email or None,
        "display": display,
        "avatar_url": _resolve_person_avatar_url(email) if include_avatar else None,
    }


def person_lookup_key(person: dict[str, Any] | None) -> str:
    if not isinstance(person, dict):
        return ""
    return _normalize_text(person.get("email") or person.get("display") or person.get("name")).lower()


def item_sender_person(item: Any, *, include_avatar: bool = True) -> dict[str, str | None]:
    sender = getattr(item, "sender", None)
    if sender is not None:
        person = serialize_person(sender, include_avatar=include_avatar)
        if person.get("email") or person.get("display"):
            return person
    author = getattr(item, "author", None)
    if author is not None:
        person = serialize_person(author, include_avatar=include_avatar)
        if person.get("email") or person.get("display"):
            return person
    return {"name": None, "email": None, "display": None}


def item_sender(item: Any) -> str:
    return _normalize_text(item_sender_person(item).get("email")).lower()


def mail_use_reply_to_enabled(raw: Any | None = None) -> bool:
    value = os.getenv("MAIL_USE_REPLY_TO") if raw is None else raw
    if value is None:
        return True
    text = str(value).strip().lower()
    if not text:
        return True
    if text in {"0", "false", "no", "off"}:
        return False
    if text in {"1", "true", "yes", "on"}:
        return True
    logger.warning("MAIL_USE_REPLY_TO has unrecognized value %r; keeping Reply-To enabled", text)
    return True


def item_reply_to_emails(item: Any) -> list[str]:
    return [
        _normalize_text(person.get("email")).lower()
        for person in item_recipient_people(item, attrs=("reply_to",))
        if _normalize_text(person.get("email"))
    ]


def draft_sender_person_fallback(
    folder_key: str,
    mailbox_email: str,
    base_person: dict[str, str | None],
) -> dict[str, str | None]:
    if _normalize_text(folder_key).lower() != "drafts":
        return base_person
    if _normalize_text(base_person.get("email")) or _normalize_text(base_person.get("display")):
        return base_person
    email = _normalize_text(mailbox_email).lower()
    if not email:
        return base_person
    return {"name": None, "email": email, "display": email, "avatar_url": _resolve_person_avatar_url(email)}


def item_recipient_people(
    item: Any,
    attrs: tuple[str, ...] = ("to_recipients", "cc_recipients"),
    *,
    include_avatar: bool = True,
) -> list[dict[str, str | None]]:
    recipients: list[dict[str, str | None]] = []
    seen: set[str] = set()
    for attr in attrs:
        values = getattr(item, attr, None) or []
        for rec in values:
            person = serialize_person(rec, include_avatar=include_avatar)
            lookup_key = person_lookup_key(person)
            if not lookup_key or lookup_key in seen:
                continue
            seen.add(lookup_key)
            recipients.append(person)
    return recipients


def item_recipients(item: Any) -> list[str]:
    return [
        _normalize_text(person.get("email")).lower()
        for person in item_recipient_people(item)
        if _normalize_text(person.get("email"))
    ]


def item_bcc_recipient_people(item: Any) -> list[dict[str, str | None]]:
    return item_recipient_people(item, attrs=("bcc_recipients",))


def item_bcc_recipients(item: Any) -> list[str]:
    return [
        _normalize_text(person.get("email")).lower()
        for person in item_bcc_recipient_people(item)
        if _normalize_text(person.get("email"))
    ]


def item_message_id(item: Any) -> str:
    return _normalize_text(getattr(item, "message_id", None)).strip()


_SUBJECT_PREFIX_RE = re.compile(
    r"^(?:(?:re|aw|sv|odp|resp|отв|ответ|fw|fwd|wg|vs|tr|пересл(?:ано)?)\s*:\s*)+",
    re.IGNORECASE,
)
_REPLY_SUBJECT_PREFIX_RE = re.compile(r"^(?:re|aw|sv|odp|resp|отв|ответ)\s*:", re.IGNORECASE)
_FORWARD_SUBJECT_PREFIX_RE = re.compile(r"^(?:fw|fwd|wg|vs|tr|пересл(?:ано)?)\s*:", re.IGNORECASE)


def normalize_subject_for_conversation(subject: Any) -> str:
    value = _normalize_text(subject).lower()
    if not value:
        return "(без темы)"
    normalized = _SUBJECT_PREFIX_RE.sub("", value).strip()
    return normalized or "(без темы)"


def item_conversation_key(item: Any) -> str:
    conversation_id = getattr(item, "conversation_id", None)
    if conversation_id is not None:
        value = _normalize_text(getattr(conversation_id, "id", None) or conversation_id)
        if value:
            return value
    return normalize_subject_for_conversation(getattr(item, "subject", ""))


def _is_display_attachment(attachment: Any) -> bool:
    if bool(getattr(attachment, "is_inline", False)):
        return False
    content_id = normalize_attachment_content_id(getattr(attachment, "content_id", None))
    content_type = _normalize_text(getattr(attachment, "content_type", "")).lower()
    return not (content_id and content_type.startswith("image/"))


def item_display_attachment_stats(item: Any) -> tuple[bool, int] | None:
    attachments = getattr(item, "attachments", None)
    if not isinstance(attachments, (list, tuple)):
        return None
    visible = [att for att in attachments if _is_display_attachment(att)]
    return bool(visible), len(visible)


def item_attachments_count(item: Any) -> int:
    stats = item_display_attachment_stats(item)
    if stats is not None:
        return stats[1]
    return 1 if bool(getattr(item, "has_attachments", False)) else 0


def item_importance(item: Any) -> str:
    value = _normalize_text(getattr(item, "importance", None), "normal").lower()
    if value in {"high", "low", "normal"}:
        return value
    return "normal"


class MailMessageSerializer:
    def __init__(
        self,
        *,
        inline_attachment_embed_max_size: int,
        is_downloadable_attachment: Callable[[Any], bool],
    ) -> None:
        self.inline_attachment_embed_max_size = max(0, int(inline_attachment_embed_max_size or 0))
        self.is_downloadable_attachment = is_downloadable_attachment

    def build_quote_html(self, item: Any) -> str:
        sender_person = item_sender_person(item)
        sender = _normalize_text(sender_person.get("display") or sender_person.get("email")) or "-"
        subject = _normalize_text(getattr(item, "subject", "")) or "(без темы)"
        received = getattr(item, "datetime_received", None) or getattr(item, "datetime_created", None)
        received_label = received.strftime("%d.%m.%Y %H:%M") if received else "-"
        body_html = _message_body_html(getattr(item, "body", None))
        if not body_html:
            body_html = plain_text_to_html(_normalize_text(getattr(item, "text_body", None)))
        header = (
            f"<p><strong>От:</strong> {html.escape(sender)}</p>"
            f"<p><strong>Дата:</strong> {html.escape(received_label)}</p>"
            f"<p><strong>Тема:</strong> {html.escape(subject)}</p>"
        )
        return f"<div class=\"quoted-mail\"><br><br>{header}<blockquote>{body_html}</blockquote></div>"

    def should_embed_inline_attachment(self, attachment: Any) -> bool:
        content_id = normalize_attachment_content_id(getattr(attachment, "content_id", None))
        if not content_id and not bool(getattr(attachment, "is_inline", False)):
            return False
        content_type = _normalize_text(getattr(attachment, "content_type", "")).lower()
        if not content_type.startswith("image/"):
            return False
        try:
            size = int(getattr(attachment, "size", 0) or 0)
        except Exception:
            size = 0
        return size > 0 and size <= self.inline_attachment_embed_max_size

    def build_inline_attachment_data_url(self, attachment: Any) -> str | None:
        if not self.should_embed_inline_attachment(attachment):
            return None
        try:
            content = attachment.content
        except Exception:
            content = b""
        if not isinstance(content, (bytes, bytearray)) or not content:
            return None
        content_type = _normalize_text(getattr(attachment, "content_type", "application/octet-stream"))
        encoded = base64.b64encode(bytes(content)).decode("ascii")
        return f"data:{content_type};base64,{encoded}"

    def build_compose_context(
        self,
        item: Any,
        mailbox_email: str,
        mailbox_id: str | None = None,
        folder_key: str = "",
    ) -> dict[str, Any]:
        mailbox = _normalize_text(mailbox_email).lower()
        subject = _normalize_text(getattr(item, "subject", "")) or "(без темы)"
        sender = item_sender(item)
        to_values = [
            _normalize_text(getattr(rec, "email_address", None)).lower()
            for rec in (getattr(item, "to_recipients", None) or [])
            if _normalize_text(getattr(rec, "email_address", None))
        ]
        cc_values = [
            _normalize_text(getattr(rec, "email_address", None)).lower()
            for rec in (getattr(item, "cc_recipients", None) or [])
            if _normalize_text(getattr(rec, "email_address", None))
        ]
        bcc_values = [
            _normalize_text(getattr(rec, "email_address", None)).lower()
            for rec in (getattr(item, "bcc_recipients", None) or [])
            if _normalize_text(getattr(rec, "email_address", None))
        ]

        def _dedupe(values: list[str]) -> list[str]:
            result: list[str] = []
            seen: set[str] = set()
            for value in values:
                email = _normalize_text(value).lower()
                if not email or email == mailbox or email in seen:
                    continue
                seen.add(email)
                result.append(email)
            return result

        quote_html = self.build_quote_html(item)
        reply_subject = subject if _REPLY_SUBJECT_PREFIX_RE.match(subject) else f"Re: {subject}"
        forward_subject = subject if _FORWARD_SUBJECT_PREFIX_RE.match(subject) else f"Fwd: {subject}"

        is_self_sent = bool(
            mailbox
            and (
                (sender and sender == mailbox)
                or _normalize_text(folder_key).lower() in {"sent", "sentitems"}
            )
        )
        reply_cc: list[str] = []
        reply_bcc: list[str] = []
        if is_self_sent:
            reply_all_to = _dedupe(to_values)
            reply_all_cc = [value for value in _dedupe(cc_values) if value not in reply_all_to]
            reply_all_bcc = [
                value
                for value in _dedupe(bcc_values)
                if value not in reply_all_to and value not in reply_all_cc
            ]
            reply_to = _dedupe(to_values) or _dedupe(cc_values)
            if not reply_to:
                reply_bcc = _dedupe(bcc_values)
        else:
            reply_all_to = _dedupe([sender, *to_values])
            reply_all_cc = _dedupe(cc_values)
            reply_all_bcc = []
            reply_to = _dedupe([sender])
            if mail_use_reply_to_enabled():
                reply_to = _dedupe(item_reply_to_emails(item)) or reply_to
            if not reply_to:
                reply_to = _dedupe(to_values) or _dedupe(cc_values)

        return {
            "mailbox_id": _normalize_text(mailbox_id) or None,
            "mailbox_email": mailbox or None,
            "reply": {
                "subject": reply_subject,
                "to": reply_to,
                "cc": reply_cc,
                "bcc": reply_bcc,
                "quote_html": quote_html,
            },
            "reply_all": {
                "subject": reply_subject,
                "to": reply_all_to,
                "cc": reply_all_cc,
                "bcc": reply_all_bcc,
                "quote_html": quote_html,
            },
            "forward": {
                "subject": forward_subject,
                "to": [],
                "cc": [],
                "quote_html": quote_html,
            },
        }

    def serialize_message_detail(
        self,
        *,
        item: Any,
        folder_key: str,
        mailbox_id: str | None = None,
        mailbox_email: str,
        restore_hint_folder: str | None = None,
        draft_context: dict[str, Any] | None = None,
        include_inline_data_urls: bool = False,
        inline_embed_budget: int | None = None,
    ) -> dict[str, Any]:
        received = getattr(item, "datetime_received", None) or getattr(item, "datetime_created", None)
        received_iso = received.isoformat() if received else None
        body = getattr(item, "body", None)
        is_text = getattr(body, "body_type", None) == "Text"
        body_html = _message_body_html(body)
        body_text = _normalize_text(getattr(item, "text_body", None))
        if is_text and not body_text:
            body_text = _normalize_text(body)
        body_text_from_html = bool(not body_text and body_html)
        if not body_text and body_html:
            body_text = _normalize_text(re.sub(r"<[^>]+>", " ", body_html))

        resolved_mailbox_id = _normalize_text(mailbox_id)
        encoded_message_id = encode_message_id(folder_key, _normalize_text(getattr(item, "id", "")), resolved_mailbox_id)
        # Use the original EWS type, just as forward_attachments does on re-read.
        referenced_content_ids = referenced_inline_content_ids(body)

        attachments = []
        remaining_inline_budget = inline_embed_budget
        for att in (getattr(item, "attachments", None) or []):
            attachment_raw_id = extract_attachment_raw_id(att)
            download_token = encode_attachment_token(attachment_raw_id, resolved_mailbox_id)
            content_id = normalize_attachment_content_id(getattr(att, "content_id", None))
            is_inline = bool(
                getattr(att, "is_inline", False)
                or (content_id and content_id in referenced_content_ids)
            )
            is_downloadable = bool((download_token or attachment_raw_id) and self.is_downloadable_attachment(att))
            inline_data_url = None
            if include_inline_data_urls and is_inline:
                candidate = self.build_inline_attachment_data_url(att)
                if candidate and (remaining_inline_budget is None or len(candidate) <= remaining_inline_budget):
                    inline_data_url = candidate
                    if remaining_inline_budget is not None:
                        remaining_inline_budget -= len(candidate)
            if not is_downloadable:
                logger.warning(
                    "Mail attachment is not downloadable: name=%s mailbox_id=%s message_exchange_id=%s attachment_type=%s stable_id=%s",
                    _normalize_text(getattr(att, "name", "attachment.bin")),
                    resolved_mailbox_id or "",
                    _normalize_text(getattr(item, "id", "")),
                    type(att).__name__,
                    attachment_raw_id or "",
                )
            attachments.append(
                {
                    "id": attachment_raw_id,
                    "download_token": download_token,
                    "downloadable": is_downloadable,
                    "name": _normalize_text(getattr(att, "name", "attachment.bin")),
                    "content_type": _normalize_text(getattr(att, "content_type", "")),
                    "size": int(getattr(att, "size", 0) or 0),
                    "content_id": content_id,
                    "is_inline": is_inline,
                    "inline_src": build_inline_attachment_src(
                        message_id=encoded_message_id,
                        attachment_ref=download_token or attachment_raw_id,
                    ) if is_inline and (download_token or attachment_raw_id) else None,
                    "inline_data_url": inline_data_url,
                }
            )

        sender_person = draft_sender_person_fallback(folder_key, mailbox_email, item_sender_person(item))
        to_people = item_recipient_people(item, attrs=("to_recipients",))
        cc_people = item_recipient_people(item, attrs=("cc_recipients",))
        bcc_people = item_bcc_recipient_people(item)
        compose_context = self.build_compose_context(item, mailbox_email, resolved_mailbox_id, folder_key)

        sender_email = _normalize_text(sender_person.get("email")).lower()
        categories = [str(value).strip() for value in (getattr(item, "categories", None) or []) if str(value).strip()]
        return {
            "id": encoded_message_id,
            "mailbox_id": resolved_mailbox_id or None,
            "exchange_id": _normalize_text(getattr(item, "id", "")),
            "folder": folder_key,
            "subject": _normalize_text(getattr(item, "subject", "")),
            "sender": sender_email,
            "sender_person": sender_person,
            "sender_name": sender_person.get("name"),
            "sender_email": sender_person.get("email"),
            "sender_display": sender_person.get("display") or sender_email,
            "to": [
                _normalize_text(person.get("email")).lower()
                for person in to_people
                if _normalize_text(person.get("email"))
            ],
            "to_people": to_people,
            "cc": [
                _normalize_text(person.get("email")).lower()
                for person in cc_people
                if _normalize_text(person.get("email"))
            ],
            "cc_people": cc_people,
            "bcc": [
                _normalize_text(person.get("email")).lower()
                for person in bcc_people
                if _normalize_text(person.get("email"))
            ],
            "bcc_people": bcc_people,
            "received_at": received_iso,
            "is_read": bool(getattr(item, "is_read", False)),
            "body_html": body_html,
            "body_text": body_text,
            **({"body_text_from_html": True} if body_text_from_html else {}),
            "importance": item_importance(item),
            "categories": categories,
            "is_flagged": MAIL_FLAG_CATEGORY in categories,
            "reminder_is_set": bool(getattr(item, "reminder_is_set", False)),
            "reminder_due_by": (
                getattr(item, "reminder_due_by", None).isoformat()
                if getattr(item, "reminder_due_by", None) is not None
                else None
            ),
            "internet_message_id": item_message_id(item) or None,
            "conversation_id": item_conversation_key(item),
            "restore_hint_folder": restore_hint_folder,
            "attachments": attachments,
            "compose_context": compose_context,
            "draft_context": draft_context or None,
            "has_external_images": bool(re.search(r"<img[^>]+src=['\"]https?://", body_html, flags=re.IGNORECASE)),
            "can_archive": not str(folder_key).startswith("archive"),
            "can_move": True,
        }

    def serialize_message_preview(
        self,
        *,
        item: Any,
        folder_key: str,
        mailbox_id: str | None = None,
        mailbox_email: str = "",
    ) -> dict[str, Any]:
        received = getattr(item, "datetime_received", None) or getattr(item, "datetime_created", None)
        received_iso = received.isoformat() if received else None
        body_text = _normalize_text(getattr(item, "text_body", None))
        if not body_text:
            body_text = _normalize_text(getattr(item, "body", None))
        body_preview = body_text[:350]
        attachment_stats = item_display_attachment_stats(item)
        has_attachments = attachment_stats[0] if attachment_stats is not None else bool(getattr(item, "has_attachments", False))
        sender_person = draft_sender_person_fallback(folder_key, mailbox_email, item_sender_person(item))
        recipient_people = item_recipient_people(item)
        sender_email = _normalize_text(sender_person.get("email")).lower()
        categories = [str(value).strip() for value in (getattr(item, "categories", None) or []) if str(value).strip()]
        return {
            "id": encode_message_id(folder_key, _normalize_text(getattr(item, "id", "")), _normalize_text(mailbox_id)),
            "mailbox_id": _normalize_text(mailbox_id) or None,
            "exchange_id": _normalize_text(getattr(item, "id", "")),
            "folder": folder_key,
            "subject": _normalize_text(getattr(item, "subject", "")),
            "sender": sender_email,
            "sender_person": sender_person,
            "sender_name": sender_person.get("name"),
            "sender_email": sender_person.get("email"),
            "sender_display": sender_person.get("display") or sender_email,
            "recipients": [
                _normalize_text(person.get("email")).lower()
                for person in recipient_people
                if _normalize_text(person.get("email"))
            ],
            "recipient_people": recipient_people,
            "received_at": received_iso,
            "is_read": bool(getattr(item, "is_read", False)),
            "has_attachments": has_attachments,
            "attachments_count": item_attachments_count(item),
            "body_preview": body_preview,
            "importance": item_importance(item),
            "categories": categories,
            "is_flagged": MAIL_FLAG_CATEGORY in categories,
        }
