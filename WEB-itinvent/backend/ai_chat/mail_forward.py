"""Server-owned plain-text quote and source pin for a mail forward."""
from __future__ import annotations

from hashlib import sha256

from backend.ai_chat.mail_reply import reply_source


def pin_forward_files(*, mail, lookup: dict, message: dict, source: dict, comment: str,
                      include_files: bool, require_files: bool) -> dict:
    """Both portal and tool drafts use the same server-owned selection and plain-text rules."""
    if message.get("body_text_from_html"):
        raise ValueError("У письма нет текстовой версии. Для пересылки с исходным оформлением откройте почту.")
    if source["quote"] in comment:
        raise ValueError("Укажите только новый комментарий. HUB добавит оригинал автоматически.")
    if not include_files:
        if not str(message.get("body_text") or "").strip():
            raise ValueError("В письме нет доступного текста для пересылки без вложений.")
        return {**source, "without_files": True, "attachments": []}
    try:
        pins, _ = mail.forward_attachments(**lookup, message=message)
    except Exception as exc:
        raise ValueError("Не удалось проверить вложения. Пересылка не подготовлена.") from exc
    if require_files and not pins:
        raise ValueError("В исходном письме нет доступных файлов для пересылки.")
    return {**source, "attachments": pins}


def forward_identity(message: dict) -> dict:
    """Pin a mail detail or its AI projection, never a preview or a compose template."""
    source = reply_source(message)
    source.pop("to", None)  # Reply-To is not a forward recipient.
    context = message.get("compose_context") or {}
    source["mailbox_email"] = str(context.get("mailbox_email") or "").strip().lower()

    # Match the regular downloadable files in the forward composer. Do not pin
    # download tokens, inline data URLs, or mutable dictionaries from the cache.
    files = [
        {key: item.get(key) for key in ("id", "name", "content_type", "size")}
        for item in message.get("attachments") or []
        if isinstance(item, dict) and item.get("id") and not item.get("is_inline")
        and item.get("downloadable") is not False
    ]
    # An HTML-derived preview is not an original text part. Its provenance
    # needs to survive projection because the HTML itself is no longer there.
    body = message.get("body_text")
    if isinstance(body, str) and len(body) > 32_000:
        raise ValueError("Текст исходного письма слишком длинный для пересылки (более 32000 символов).")
    if message.get("body_text_from_html") or not isinstance(body, str) or not body.strip():
        body = ""
    if not body and not files:
        raise ValueError("Недоступен текст исходного письма и нет вложений для пересылки.")

    header = ["---------- Пересланное сообщение ----------", f"От: {source['sender']}"]
    received = message.get("received_at") or message.get("sent_at")
    if received:
        source["received_at"] = received
        header.append(f"Дата: {received}")
    header.append(f"Тема: {source['subject']}")
    source["quote"] = "\n".join(header) + ("\n\n" + body if body else "")
    source["body_sha256"] = sha256(body.encode("utf-8")).hexdigest()
    source["file_refs"] = files
    return source
