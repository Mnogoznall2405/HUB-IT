"""Read-only KB picker for the authenticated HUB host, not an MCP file tool."""
import json
from hashlib import sha256
from pathlib import Path

from backend.ai_chat.tools.templates import (
    _OOXML_EXTENSIONS, _attachment_extension, _document_attachments, _intent_keys,
    _is_template_article, _score_template, _template_card, _template_rows,
)
from backend.services.kb_service import kb_service


MAX_UPLOAD_BYTES = 8 * 1024 * 1024


class TemplateUnavailable(ValueError):
    pass


def _eligible(article):
    if not article or article.get("status") != "published" or not _is_template_article(article):
        return
    for item in _document_attachments(article):
        name = str(item.get("file_name") or "")
        if (item.get("id") and _attachment_extension(name) in _OOXML_EXTENSIONS
                and len(name) <= 255 and name.isprintable() and not any(c in name for c in "/\\")):
            yield item


def search_templates(viewer: dict, query: str) -> list[dict]:
    query = query.strip()
    intents = _intent_keys(query)
    matches = []
    for article in _template_rows(viewer):
        for item in _eligible(article):
            card = _template_card(article, item)
            if card["size_bytes"] > MAX_UPLOAD_BYTES:
                continue
            score = _score_template(article, card, query, intents)[0] if query else 1
            if score or query.casefold() in card["file_name"].casefold():
                matches.append((score, {key: card[key] for key in (
                    "article_id", "attachment_id", "title", "file_name", "updated_at",
                )}))
    matches.sort(key=lambda match: (-match[0], match[1]["title"]))
    return [card for _, card in matches[:20]]


def read_template(viewer: dict, article_id: str, attachment_id: str) -> tuple[dict, bytes]:
    article = kb_service.get_article(article_id, current_user=viewer)
    selected = [item for item in _eligible(article) if item["id"] == attachment_id]
    if len(selected) != 1:
        raise TemplateUnavailable
    attachment = kb_service.get_attachment(
        article_id=article_id, attachment_id=attachment_id, current_user=viewer,
    )
    if not attachment or attachment["file_name"] != selected[0]["file_name"]:
        raise TemplateUnavailable
    try:
        with Path(attachment["path"]).open("rb") as stream:
            data = stream.read(MAX_UPLOAD_BYTES + 1)
    except OSError as exc:
        raise TemplateUnavailable from exc
    if not 0 < len(data) <= MAX_UPLOAD_BYTES:
        raise TemplateUnavailable
    # Re-read the article after file I/O: withdrawn publications and changed
    # ownership, attachment metadata or titles invalidate the selection.
    if kb_service.get_article(article_id, current_user=viewer) != article:
        raise TemplateUnavailable
    card = _template_card(article, selected[0])
    preview = {key: card[key] for key in ("article_id", "attachment_id", "title", "file_name", "updated_at")}
    preview.update(size_bytes=len(data), sha256=sha256(data).hexdigest())
    preview["revision"] = sha256(json.dumps(preview, sort_keys=True).encode()).hexdigest()
    return preview, data
