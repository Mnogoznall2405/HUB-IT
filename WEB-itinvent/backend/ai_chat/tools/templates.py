"""Corporate form/blank template catalog tools for ai_chat.

Read-only facade over the knowledge base: template articles are KB articles typed
``template`` or — transitionally, until moderators retype the corpus — published
articles of the ``forms`` category with a document attachment. No second template
store, no runtime access to the corporate SMB share, no attachment bytes in tool
results (see assistant_gateway/MCP_SKILLS_KB_ARCHITECTURE.md and
TEMPLATES_INTEGRATION_DESIGN.md).
"""
from __future__ import annotations

import re
import xml.etree.ElementTree as ET
import zipfile
import zlib
from pathlib import Path
from typing import Any, Optional

from pydantic import BaseModel, Field, field_validator

from backend.ai_chat.template_docx import PLACEHOLDER_RE
from backend.ai_chat.tools.base import AiTool, AiToolResult
from backend.ai_chat.tools.context import (
    AiToolExecutionContext,
    TEMPLATES_TOOL_GET,
    TEMPLATES_TOOL_LIST,
    TEMPLATES_TOOL_SEARCH,
)
from backend.ai_chat.tools.registry import ai_tool_registry
from backend.services.kb_service import kb_service
from backend.services.user_service import user_service

DEFAULT_LIMIT = 10
MAX_LIMIT = 50
MAX_TEXT_PREVIEW_CHARS = 6000
_MAX_TEXT_FIELD = 2000
# Slot scan bounds: templates are small office documents; anything larger is
# outside the catalog contract and must degrade honestly instead of scanning.
_SLOT_SCAN_MAX_FILE_BYTES = 32 * 1024 * 1024
_SLOT_SCAN_MAX_PART_BYTES = 8 * 1024 * 1024
_SLOT_SCAN_MAX_TOTAL_BYTES = 16 * 1024 * 1024
_SLOT_SCAN_MAX_SLOTS = 100

_DOCUMENT_EXTENSIONS = {".docx", ".xlsx", ".pptx", ".pdf", ".doc", ".xls", ".ppt"}
_OOXML_EXTENSIONS = {".docx", ".xlsx", ".pptx"}
_LEGACY_EXTENSIONS = {".doc", ".xls", ".ppt"}

FILL_SUPPORT_TEMPLATE_SLOTS = "fill_template_slots"
FILL_SUPPORT_ANCHORED_EDIT = "anchored_edit"
FILL_SUPPORT_PRINT_ONLY = "print_only"
FILL_SUPPORT_CONVERT_FIRST = "convert_first"
FILL_SUPPORT_UNSUPPORTED = "unsupported"

_WORD = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
_DOCX_SLOT_PARTS_RE = re.compile(r"\Aword/(document\.xml|header\d*\.xml|footer\d*\.xml)\Z")

# Intent synonym groups: stem -> canonical intent key. Stems are matched as
# prefixes of lowercase query tokens, so inflected Russian forms collapse to one
# intent without a morphology dependency. Group membership is matched against
# the template title/summary/tags the same way.
_INTENT_GROUPS: dict[str, tuple[str, ...]] = {
    "remote_work": ("удален", "удалён", "дистанц", "remote", "home office", "надомн"),
    "vacation": ("отпуск",),
    "day_off": ("отгул",),
    "sick_leave": ("больничн",),
    "business_trip": ("командиров",),
    "advance_report": ("авансов",),
    "dismissal": ("увольнен",),
    "transfer": ("перевод",),
    "training": ("обучен",),
    "part_time": ("неполн",),
    "maternity": ("беременност", "уходу за ребенком", "декрет"),
    "money_transfer": ("перечислен", "денежн"),
    "bank_card": ("банковск", "зарплатн", "карт"),
    "certificate": ("эцп", "подписи", "сертификат"),
    "1c_access": ("1с", "1c", "допуск"),
    "sim_card": ("сим", "sim"),
    "vpn_access": ("check point", "checkpoint", "vpn", "удаленн", "удалённ"),
    "tax_deduction": ("налогов", "вычет"),
    "payslip": ("расчетн", "расчётн", "листк"),
    "donor": ("донорск",),
    "letterhead": ("бланк", "шаблон письма", "шапк"),
    "memo": ("служебн", "записк"),
    "staffing": ("штатн",),
}


def _normalize_text(value: object) -> str:
    return str(value or "").strip()


def _bounded_text(value: object, limit: int = _MAX_TEXT_FIELD) -> str:
    return _normalize_text(value)[:limit]


def _tool_user(context: AiToolExecutionContext) -> dict[str, Any]:
    user_id = int(context.user_id or 0)
    try:
        user = user_service.get_by_id(user_id)
    except Exception:
        user = None
    return user if isinstance(user, dict) else {"id": user_id}


def _attachment_extension(file_name: object) -> str:
    name = _normalize_text(file_name).lower()
    return Path(name).suffix if "." in name else ""


def _document_attachments(article: dict[str, Any]) -> list[dict[str, Any]]:
    result = []
    for item in list(article.get("attachments") or []):
        if not isinstance(item, dict):
            continue
        if _attachment_extension(item.get("file_name")) in _DOCUMENT_EXTENSIONS:
            result.append(item)
    return result


def _is_template_article(row: dict[str, Any]) -> bool:
    if str(row.get("article_type") or "").strip().lower() == "template":
        return True
    # Transitional corpus: the production forms category is the approved template
    # catalog until moderators finish retyping articles (see design doc §7 этап 2).
    return str(row.get("category") or "").strip().lower() == "forms"


def _template_rows(user: dict[str, Any]) -> list[dict[str, Any]]:
    """Published template articles visible to this user, KB ACL applied."""
    collected: dict[str, dict[str, Any]] = {}
    for type_filter, category_filter in (("template", ""), ("", "forms")):
        try:
            result = kb_service.list_articles(
                category=category_filter,
                article_type=type_filter,
                status="published",
                limit=500,
                current_user=user,
            )
        except Exception:
            continue
        for row in list(result.get("items") or []):
            if not isinstance(row, dict):
                continue
            article_id = _normalize_text(row.get("id"))
            if article_id:
                collected[article_id] = row
    return [row for row in collected.values() if _is_template_article(row)]


def _pick_attachment(article: dict[str, Any], attachment_id: str = "") -> Optional[dict[str, Any]]:
    documents = _document_attachments(article)
    if not documents:
        return None
    wanted = _normalize_text(attachment_id)
    if wanted:
        for item in documents:
            if _normalize_text(item.get("id")) == wanted:
                return item
        return None
    primary = _normalize_text(article.get("primary_attachment_id"))
    if primary:
        for item in documents:
            if _normalize_text(item.get("id")) == primary:
                return item
    return documents[0]


def _fill_support(extension: str, slots_count: int) -> str:
    if extension in _LEGACY_EXTENSIONS:
        return FILL_SUPPORT_CONVERT_FIRST
    if extension == ".pdf":
        # Flat corporate PDF forms have no AcroForm fields; the sandbox PDF toolset
        # is passive-only and rejects forms. Overlay filling is a separate design.
        return FILL_SUPPORT_PRINT_ONLY
    if extension in _OOXML_EXTENSIONS:
        return FILL_SUPPORT_TEMPLATE_SLOTS if slots_count > 0 else FILL_SUPPORT_ANCHORED_EDIT
    return FILL_SUPPORT_UNSUPPORTED


_FILL_NOTES = {
    FILL_SUPPORT_TEMPLATE_SLOTS: (
        "Possible fields found. Confirm bindable slots with inspect_template before fill_template. "
        "Plain {{markers}} are hints, not confirmed scalar slots. Ask the user to confirm values."
    ),
    FILL_SUPPORT_ANCHORED_EDIT: (
        "No confirmed scalar fields in the catalog. Inspect the actual copy in Desktop first. "
        "Use only verified slots or unique text anchors and check the exported copy. "
        "Never reconstruct formatting from plain text."
    ),
    FILL_SUPPORT_PRINT_ONLY: (
        "PDF filling is not supported here. Explain how to complete the blank form; "
        "the catalog does not place a copy in the user's workspace."
    ),
    FILL_SUPPORT_CONVERT_FIRST: (
        "Legacy binary Office format: needs conversion to DOCX/XLSX before template tooling; "
        "layout may shift, verify against the original."
    ),
    FILL_SUPPORT_UNSUPPORTED: "File unavailable, incomplete or unsupported. Do not claim it can be filled.",
}


def _scan_docx_slots(path: Path) -> list[dict[str, Any]] | None:
    """None means inspection failed; only a complete scan may report zero slots."""
    slots: dict[str, dict[str, Any]] = {}

    def _add(name: str, kind: str) -> None:
        normalized = _normalize_text(name)
        if not normalized or len(normalized) > 120:
            return
        if normalized in slots and kind == "placeholder":
            return
        if normalized not in slots and len(slots) >= _SLOT_SCAN_MAX_SLOTS:
            raise ValueError("Template field limit exceeded")
        slots[normalized] = {"name": normalized, "kind": kind}

    try:
        if not 0 < path.stat().st_size <= _SLOT_SCAN_MAX_FILE_BYTES:
            return None
        with zipfile.ZipFile(path) as archive:
            names = archive.namelist()
            if "word/document.xml" not in names or "[Content_Types].xml" not in names or len(names) != len(set(names)):
                return None
            total_read = 0
            for info in archive.infolist():
                if not _DOCX_SLOT_PARTS_RE.match(info.filename):
                    continue
                total_read += info.file_size
                if info.file_size > _SLOT_SCAN_MAX_PART_BYTES or total_read > _SLOT_SCAN_MAX_TOTAL_BYTES:
                    return None
                xml = archive.read(info).decode("utf-8-sig")
                if "<!DOCTYPE" in xml or "\x00" in xml:
                    return None
                root = ET.fromstring(xml)
                if info.filename == "word/document.xml" and (
                    root.tag != _WORD + "document" or root.find(_WORD + "body") is None
                ):
                    return None
                for tag in root.iterfind(f".//{_WORD}sdtPr/{_WORD}tag"):
                    _add(tag.get(_WORD + "val", ""), "content_control")
                # A field can span formatting runs, never paragraph or cell boundaries.
                for paragraph in root.iter(_WORD + "p"):
                    text = "".join(node.text or "" for node in paragraph.iter(_WORD + "t"))
                    for match in PLACEHOLDER_RE.findall(text):
                        _add(match, "placeholder")
    except (OSError, EOFError, ValueError, RuntimeError, ET.ParseError, zipfile.BadZipFile, zlib.error):
        return None
    return [slots[name] for name in sorted(slots)]


def _template_card(row: dict[str, Any], attachment: Optional[dict[str, Any]]) -> dict[str, Any]:
    extension = _attachment_extension((attachment or {}).get("file_name"))
    return {
        "article_id": _normalize_text(row.get("id")),
        "title": _bounded_text(row.get("title"), 200),
        "category": _normalize_text(row.get("category")) or None,
        "article_type": _normalize_text(row.get("article_type")) or None,
        "tags": [str(tag) for tag in list(row.get("tags") or [])[:12]],
        "updated_at": _normalize_text(row.get("updated_at")) or None,
        "attachment_id": _normalize_text((attachment or {}).get("id")) or None,
        "file_name": _normalize_text((attachment or {}).get("file_name")) or None,
        "format": extension.lstrip(".") or None,
        "size_bytes": int((attachment or {}).get("size") or 0),
    }


def _intent_keys(text: str) -> set[str]:
    lowered = " " + str(text or "").lower() + " "
    padded = re.sub(r"[\s,.;:!?()«»\"'/\\\-]+", " ", lowered)
    tokens = [token for token in padded.split() if token]
    keys: set[str] = set()
    for key, stems in _INTENT_GROUPS.items():
        for stem in stems:
            stem = stem.lower()
            if " " in stem:
                if stem in lowered:
                    keys.add(key)
                    break
            elif any(token.startswith(stem) for token in tokens):
                keys.add(key)
                break
    return keys


def _score_template(row: dict[str, Any], card: dict[str, Any], query: str, query_intents: set[str]) -> tuple[int, list[str]]:
    haystack = " ".join(
        [
            str(row.get("title") or ""),
            str(row.get("summary") or ""),
            " ".join(str(tag or "") for tag in row.get("tags") or []),
        ]
    ).lower()
    title = str(row.get("title") or "").lower()
    normalized_query = query.lower()
    score = 0
    reasons: list[str] = []
    if normalized_query and normalized_query in title:
        score += 100
        reasons.append("query_in_title")
    elif normalized_query and normalized_query in haystack:
        score += 60
        reasons.append("query_in_text")
    tokens = [token for token in re.sub(r"[\s,.;:!?()«»\"'/\\\-]+", " ", normalized_query).split() if len(token) >= 3]
    if tokens:
        matched = sum(1 for token in tokens if token in haystack)
        if matched == len(tokens):
            score += 40
            reasons.append("all_tokens")
        elif matched:
            score += 10 * matched
            reasons.append("some_tokens")
    if query_intents:
        card_intents = _intent_keys(haystack)
        overlap = query_intents & card_intents
        if overlap:
            score += 50 * len(overlap)
            reasons.append("intent:" + ",".join(sorted(overlap)))
    return score, reasons


class TemplatesSearchArgs(BaseModel):
    query: str = Field(..., min_length=2, max_length=200)
    limit: int = Field(default=5, ge=1, le=MAX_LIMIT)

    @field_validator("query", mode="before")
    @classmethod
    def _normalize(cls, value):
        return _normalize_text(value)


class TemplatesListArgs(BaseModel):
    limit: int = Field(default=30, ge=1, le=MAX_LIMIT)
    offset: int = Field(default=0, ge=0)


class TemplatesGetArgs(BaseModel):
    article_id: str = Field(..., min_length=1, max_length=200)
    attachment_id: Optional[str] = Field(default=None, max_length=200)

    @field_validator("article_id", "attachment_id", mode="before")
    @classmethod
    def _normalize(cls, value):
        text = _normalize_text(value)
        return text or None


class TemplatesSearchTool(AiTool):
    tool_id = TEMPLATES_TOOL_SEARCH
    description = (
        "Search the corporate form/blank template catalog by the employee's intent in free text, "
        "Russian or English ('хочу удалёнку', 'отпуск за свой счёт', 'авансовый отчёт', 'remote work form'). "
        "Returns ranked template cards with format and fill support; open one with templates.get. "
        "Use this before telling the user how to write заявления, служебные записки or other corporate forms."
    )
    input_model = TemplatesSearchArgs
    stage = "checking_kb"

    def execute(self, *, context: AiToolExecutionContext, args: TemplatesSearchArgs) -> AiToolResult:
        user = _tool_user(context)
        rows = _template_rows(user)
        query = _normalize_text(args.query)
        query_intents = _intent_keys(query)
        scored = []
        for row in rows:
            attachment = _pick_attachment(row)
            card = _template_card(row, attachment)
            if attachment is None:
                continue
            score, reasons = _score_template(row, card, query, query_intents)
            if score > 0:
                scored.append((score, card, reasons))
        scored.sort(key=lambda item: (-item[0], str(item[1].get("title") or "")))
        limit = max(1, min(MAX_LIMIT, int(args.limit or 5)))
        page = scored[:limit]
        items = []
        for score, card, reasons in page:
            items.append({**card, "score": score, "match": reasons[:4]})
        return AiToolResult(
            tool_id=self.tool_id,
            ok=True,
            data={
                "count": len(items),
                "candidates_count": len(scored),
                "truncated": len(scored) > len(items),
                "intents": sorted(query_intents),
                "items": items,
            },
        )


class TemplatesListTool(AiTool):
    tool_id = TEMPLATES_TOOL_LIST
    description = (
        "List corporate form/blank templates visible to the current user (заявления, служебные записки, "
        "бланки подразделений) with format and fill-support metadata. Use when the user asks what forms "
        "exist or browsing is better than search; open one with templates.get."
    )
    input_model = TemplatesListArgs
    stage = "checking_kb"

    def execute(self, *, context: AiToolExecutionContext, args: TemplatesListArgs) -> AiToolResult:
        user = _tool_user(context)
        rows = _template_rows(user)
        cards = []
        for row in sorted(rows, key=lambda item: (str(item.get("title") or "").casefold(), str(item.get("id") or ""))):
            attachment = _pick_attachment(row)
            if attachment is None:
                continue
            cards.append(_template_card(row, attachment))
        limit = max(1, min(MAX_LIMIT, int(args.limit or 30)))
        page = cards[args.offset : args.offset + limit]
        end = args.offset + len(page)
        truncated = end < len(cards)
        return AiToolResult(
            tool_id=self.tool_id,
            ok=True,
            data={
                "count": len(page),
                "total": len(cards),
                "offset": args.offset,
                "truncated": truncated,
                "next_offset": end if truncated else None,
                "items": page,
            },
        )


class TemplatesGetTool(AiTool):
    tool_id = TEMPLATES_TOOL_GET
    description = (
        "Open one corporate form/blank template by article_id: what data the form needs (slots when the "
        "template is marked up, otherwise a bounded text preview to infer the fields), fill support and "
        "usage notes. Ask the user for the missing values; never invent names, dates or document numbers. "
        "This returns catalog metadata, not a workspace file. For Desktop editing, the user must first supply the selected template in the workspace."
    )
    input_model = TemplatesGetArgs
    stage = "checking_kb"

    def execute(self, *, context: AiToolExecutionContext, args: TemplatesGetArgs) -> AiToolResult:
        user = _tool_user(context)
        try:
            article = kb_service.get_article(args.article_id, current_user=user)
        except Exception as exc:
            return AiToolResult(tool_id=self.tool_id, ok=False, error=str(exc))
        if not isinstance(article, dict) or not _is_template_article(article):
            return AiToolResult(tool_id=self.tool_id, ok=False, error="Template article not found.")
        attachment = _pick_attachment(article, _normalize_text(args.attachment_id))
        if attachment is None:
            return AiToolResult(tool_id=self.tool_id, ok=False, error="Template document attachment not found.")

        card = _template_card(article, attachment)
        extension = _attachment_extension(attachment.get("file_name"))
        slots: list[dict[str, Any]] = []
        text_preview: str | None = None
        preview_truncated = False
        preview_error = False

        attachment_path = ""
        try:
            resolved = kb_service.get_attachment(
                article_id=args.article_id,
                attachment_id=_normalize_text(attachment.get("id")),
                current_user=user,
            )
            if isinstance(resolved, dict):
                attachment_path = _normalize_text(resolved.get("path"))
        except Exception:
            attachment_path = ""

        if attachment_path and extension == ".docx":
            inspected = _scan_docx_slots(Path(attachment_path))
            if inspected is None:
                preview_error = True
            else:
                slots = inspected

        inspection_failed = not attachment_path or preview_error
        if not inspection_failed:
            try:
                from backend.ai_chat.document_extractors import extract_text_from_path

                extracted = extract_text_from_path(
                    attachment_path,
                    file_name=_normalize_text(attachment.get("file_name")),
                    mime_type=_normalize_text(attachment.get("content_type")),
                )
                if _normalize_text(extracted):
                    preview_truncated = len(extracted) > MAX_TEXT_PREVIEW_CHARS
                    text_preview = extracted[:MAX_TEXT_PREVIEW_CHARS]
            except Exception:
                preview_error = True
        else:
            preview_error = True

        controls = sum(slot["kind"] == "content_control" for slot in slots)
        support = FILL_SUPPORT_UNSUPPORTED if inspection_failed else _fill_support(extension, controls)
        content = article.get("content") if isinstance(article.get("content"), dict) else {}
        return AiToolResult(
            tool_id=self.tool_id,
            ok=True,
            data={
                **card,
                "instructions": _bounded_text(content.get("overview") or article.get("summary")) or None,
                "slots": slots,
                "slots_count": len(slots),
                "text_preview": text_preview,
                "preview_truncated": preview_truncated,
                "preview_error": preview_error,
                "fill_support": support,
                "fill_notes": _FILL_NOTES.get(support, ""),
                "attachments_count": len(_document_attachments(article)),
            },
        )


for tool in [
    TemplatesSearchTool(),
    TemplatesListTool(),
    TemplatesGetTool(),
]:
    ai_tool_registry.register(tool)
