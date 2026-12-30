"""
Uploaded signed act service:
- parse uploaded PDF via RouterAI into a draft,
- validate/edit draft,
- commit draft into DOCS + DOCS_LIST + FILES.
"""
from __future__ import annotations

import logging
import os
import re
import threading
import time
import base64
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Optional
from uuid import uuid4

import pyodbc
from dotenv import dotenv_values

from backend.database import queries
from backend.utils.inv_no import cleanup_inv_no_candidate, normalize_inv_no_token
from shared.llm import (
    OpenRouterClientError,
    is_image_unsupported_error,
    openrouter_client,
    provider_error_text,
    resolve_model_candidates,
)

PROJECT_ROOT = Path(__file__).resolve().parents[3]
ROOT_ENV_PATH = PROJECT_ROOT / ".env"
ROOT_ENV = dotenv_values(str(ROOT_ENV_PATH)) if ROOT_ENV_PATH.exists() else {}

_ACT_DRAFTS: dict[str, dict[str, Any]] = {}
_DRAFTS_LOCK = threading.Lock()
logger = logging.getLogger(__name__)


class DraftNotFoundError(RuntimeError):
    """Draft not found or expired."""


class DraftValidationError(RuntimeError):
    """Draft cannot be committed due to validation errors."""


class DuplicateActError(RuntimeError):
    """Duplicate act/document detected."""


class ActTransactionLogFullError(RuntimeError):
    """SQL Server rejected the act write because the transaction log is full."""


def _read_env(name: str, default: Optional[str] = None) -> Optional[str]:
    value = os.getenv(name)
    if value not in (None, ""):
        return str(value).strip()
    root_value = ROOT_ENV.get(name)
    if root_value not in (None, ""):
        return str(root_value).strip()
    return default


def _cleanup_expired_drafts() -> None:
    now = datetime.now()
    expired = [
        draft_id
        for draft_id, payload in _ACT_DRAFTS.items()
        if payload.get("expires_at") and payload["expires_at"] < now
    ]
    for draft_id in expired:
        _ACT_DRAFTS.pop(draft_id, None)


def _extract_pdf_text(file_bytes: bytes) -> tuple[str, list[str]]:
    warnings: list[str] = []
    if not file_bytes:
        return "", ["Файл пустой."]

    def _extract_with_pymupdf(raw_bytes: bytes) -> tuple[str, Optional[str]]:
        try:
            import fitz  # type: ignore
        except Exception:
            return "", "Модуль PyMuPDF недоступен для fallback-извлечения текста."

        try:
            doc = fitz.open(stream=raw_bytes, filetype="pdf")
            chunks: list[str] = []
            for page in doc:
                page_text = str(page.get_text("text") or "").strip()
                if page_text:
                    chunks.append(page_text)
            doc.close()
            return "\n\n".join(chunks).strip(), None
        except Exception as exc:
            return "", f"Ошибка fallback-извлечения текста PyMuPDF: {exc}"

    try:
        from pypdf import PdfReader  # type: ignore
    except Exception:
        warnings.append("Модуль pypdf не установлен, пробую fallback через PyMuPDF.")
        text, fallback_warning = _extract_with_pymupdf(file_bytes)
        if fallback_warning:
            warnings.append(fallback_warning)
        if not text:
            logger.info("Uploaded act parse: PDF text layer not found after fallback extraction.")
        return text, warnings

    try:
        import io

        reader = PdfReader(io.BytesIO(file_bytes))
        chunks: list[str] = []
        for page in reader.pages:
            page_text = page.extract_text() or ""
            if page_text.strip():
                chunks.append(page_text.strip())
        text = "\n\n".join(chunks).strip()
        if text:
            return text, warnings

        fallback_text, fallback_warning = _extract_with_pymupdf(file_bytes)
        if fallback_warning:
            warnings.append(fallback_warning)
        if fallback_text:
            warnings.append("Текст PDF извлечен через fallback PyMuPDF.")
            return fallback_text, warnings

        logger.info("Uploaded act parse: PDF text layer not found after pypdf and PyMuPDF extraction.")
        return text, warnings
    except Exception as exc:
        warnings.append(f"Ошибка извлечения текста PDF (pypdf): {exc}")
        fallback_text, fallback_warning = _extract_with_pymupdf(file_bytes)
        if fallback_warning:
            warnings.append(fallback_warning)
        if fallback_text:
            warnings.append("Текст PDF извлечен через fallback PyMuPDF.")
            return fallback_text, warnings
        return "", warnings


def _extract_pdf_images_for_llm(file_bytes: bytes, max_pages: int = 3) -> tuple[list[str], list[str]]:
    """
    Render first PDF pages into PNG data URLs for multimodal LLM OCR fallback.
    """
    warnings: list[str] = []
    if not file_bytes:
        return [], warnings

    try:
        import fitz  # type: ignore
    except Exception:
        warnings.append("PyMuPDF недоступен для OCR fallback по изображениям PDF.")
        return [], warnings

    images: list[str] = []
    try:
        doc = fitz.open(stream=file_bytes, filetype="pdf")
        pages_limit = min(max(len(doc), 0), max(1, int(max_pages)))
        zoom = 2.0
        matrix = fitz.Matrix(zoom, zoom)
        for page_index in range(pages_limit):
            page = doc.load_page(page_index)
            pix = page.get_pixmap(matrix=matrix, alpha=False)
            png_bytes = pix.tobytes("png")
            encoded = base64.b64encode(png_bytes).decode("ascii")
            images.append(f"data:image/png;base64,{encoded}")
        doc.close()
    except Exception as exc:
        warnings.append(f"Не удалось подготовить изображения PDF для OCR fallback: {exc}")

    return images, warnings


# Reasoning models (Gemini etc.) spend most of max_tokens on reasoning; keep headroom for JSON.
_ACT_PARSE_MAX_TOKENS = 4000
_ACT_PARSE_WEAK_TEXT_MARKERS = (
    "инвентар",
    "inv_no",
    "inv no",
    "акт",
    "сдал",
    "принял",
    "переда",
    "employee",
)


def _pdf_text_looks_weak(pdf_text: str, *, file_name: str = "") -> bool:
    """Heuristic: scanned/garbage text layers should prefer vision OCR."""
    text = str(pdf_text or "").strip()
    name = str(file_name or "").strip().lower()
    if name.startswith("img_") or name.startswith("scan") or name.startswith("image"):
        return True
    if not text:
        return True
    if len(text) < 40:
        return True
    lower = text.lower()
    has_act_signal = any(marker in lower for marker in _ACT_PARSE_WEAK_TEXT_MARKERS)
    if not has_act_signal:
        return True
    letters = sum(1 for ch in text if ch.isalpha())
    if letters and (letters / max(len(text), 1)) < 0.25:
        return True
    return False


def _normalize_date(value: Any) -> Optional[datetime]:
    if value is None:
        return None

    if isinstance(value, datetime):
        return value

    text = str(value or "").strip()
    if not text:
        return None

    # Common direct ISO-like values (with time).
    iso_candidate = text.replace("Z", "+00:00")
    try:
        return datetime.fromisoformat(iso_candidate)
    except Exception:
        pass

    # Extract date token from noisy text, e.g. "16.02.2026 г." / "Дата: 2026-02-16 10:22".
    token_patterns = [
        r"(\d{4}[./-]\d{1,2}[./-]\d{1,2})",
        r"(\d{1,2}[./-]\d{1,2}[./-]\d{4})",
        r"(\d{1,2}[./-]\d{1,2}[./-]\d{2})",
    ]
    candidates: list[str] = [text]
    for pattern in token_patterns:
        match = re.search(pattern, text)
        if match:
            token = str(match.group(1) or "").strip()
            if token and token not in candidates:
                candidates.append(token)

    formats = [
        "%Y-%m-%d",
        "%Y.%m.%d",
        "%Y/%m/%d",
        "%d.%m.%Y",
        "%d-%m-%Y",
        "%d/%m/%Y",
        "%d.%m.%y",
        "%d-%m-%y",
        "%d/%m/%y",
    ]
    for candidate in candidates:
        cleaned = candidate.strip().replace("Рі.", "").replace("Рі", "").strip()
        for fmt in formats:
            try:
                parsed = datetime.strptime(cleaned, fmt)
                # Normalize 2-digit year into 2000+ window if parser returned 19xx unexpectedly.
                if parsed.year < 2000 and "%y" in fmt:
                    parsed = parsed.replace(year=parsed.year + 100)
                return parsed
            except Exception:
                continue

    return None


def _extract_doc_date_from_text(pdf_text: str) -> Optional[datetime]:
    """
    Best-effort extraction of document date from PDF text.
    Priority:
      1) contextual patterns (акт ... от ..., дата документа ...),
      2) first generic date token.
    """
    text = str(pdf_text or "").strip()
    if not text:
        return None

    contextual_patterns = [
        r"(?is)\bакт\b.{0,120}?\bот\b\s*([0-3]?\d[./-][01]?\d[./-](?:\d{2}|\d{4}))",
        r"(?is)\bдата(?:\s+документа|\s+составления)?\b\s*[:№]?\s*([0-3]?\d[./-][01]?\d[./-](?:\d{2}|\d{4}))",
    ]
    for pattern in contextual_patterns:
        for raw in re.findall(pattern, text):
            parsed = _normalize_date(raw)
            if parsed:
                return parsed

    generic_matches = re.findall(r"\b([0-3]?\d[./-][01]?\d[./-](?:\d{2}|\d{4}))\b", text)
    for raw in generic_matches:
        parsed = _normalize_date(raw)
        if parsed:
            return parsed

    return None


def _extract_doc_date_from_payload(parsed_payload: dict) -> Optional[datetime]:
    """
    Read document date from various LLM keys.
    """
    if not isinstance(parsed_payload, dict):
        return None

    for key in ("doc_date", "document_date", "act_date", "date"):
        parsed = _normalize_date(parsed_payload.get(key))
        if parsed:
            return parsed

    return None


def _normalize_item_ids_legacy(raw_ids: Any) -> list[int]:
    """Legacy fallback when model returns ITEMS.ID instead of INV_NO."""
    source = raw_ids if isinstance(raw_ids, list) else [raw_ids]
    result: list[int] = []
    for raw in source:
        if raw in (None, "", "null"):
            continue
        try:
            value = int(str(raw).strip())
        except Exception:
            continue
        if value > 0 and value not in result:
            result.append(value)
    return result


def _cleanup_inv_no_candidate(raw: Any) -> Optional[str]:
    return cleanup_inv_no_candidate(raw)


def _normalize_inv_no_token(raw: Any) -> Optional[str]:
    # Strict semantics for uploaded acts: non-numeric tokens are rejected into
    # the "unmatched" list instead of being passed to the lookup.
    return normalize_inv_no_token(raw, strict_digits=True)


def _collect_inv_nos(raw_values: Any) -> tuple[list[str], list[str]]:
    source = raw_values if isinstance(raw_values, list) else [raw_values]
    accepted: list[str] = []
    rejected: list[str] = []
    for raw in source:
        if raw in (None, "", "null"):
            continue
        cleaned = _cleanup_inv_no_candidate(raw)
        if not cleaned:
            continue
        token = _normalize_inv_no_token(cleaned)
        if token:
            if token not in accepted:
                accepted.append(token)
            continue
        if cleaned not in rejected:
            rejected.append(cleaned)
    return accepted, rejected


def _normalize_inv_nos(raw_values: Any) -> list[str]:
    accepted, _ = _collect_inv_nos(raw_values)
    return accepted


def _normalized_inv_key(raw: Any) -> Optional[str]:
    token = _normalize_inv_no_token(raw)
    return token.lower() if token else None


def _parse_inv_nos_from_text(pdf_text: str) -> list[str]:
    result: list[str] = []
    if not pdf_text:
        return result

    explicit_patterns = [
        r"(?iu)\binv(?:_?no|\.?\s*no|entory\s*number|#)?\s*[:=#-]?\s*№?\s*(\d{4,}(?:[.,]0+)?)",
        r"(?iu)\bинв(?:\.|ентарн(?:ый|ая|ое|ые|ы\s*й)?(?:\s*номер)?)?\s*[:=#-]?\s*№?\s*(\d{4,}(?:[.,]0+)?)",
    ]
    numeric_candidate_pattern = re.compile(r"(?<![\d./-])\d{4,}(?:[.,]0+)?(?![\d./-])")
    context_markers = [
        re.compile(r"(?iu)\binv(?:_?no|\.?\s*no|entory\s*number)\b"),
        re.compile(r"(?iu)\bинв(?:\.|ентарн(?:ый|ая|ое|ые|ы\s*й)?(?:\s*номер)?)\b"),
    ]

    for pattern in explicit_patterns:
        for match in re.findall(pattern, pdf_text, flags=re.IGNORECASE):
            token = _normalize_inv_no_token(match)
            if token and token not in result:
                result.append(token)

    for marker in context_markers:
        for match in marker.finditer(pdf_text):
            context = pdf_text[match.end() : match.end() + 400]
            for candidate in numeric_candidate_pattern.findall(context):
                token = _normalize_inv_no_token(candidate)
                if token and token not in result:
                    result.append(token)
    return result


def _format_warning_tokens(values: list[str], limit: int = 8) -> str:
    if not values:
        return ""
    if len(values) <= limit:
        return ", ".join(values)
    return f"{', '.join(values[:limit])} и ещё {len(values) - limit}"



def _resolve_cyrillic_ttf_path() -> Optional[str]:
    """
    Return path to a TTF font with Cyrillic glyphs for PDF stamps.
    Priority: env override -> common Windows fonts.
    """
    env_candidates = [
        _read_env("ACT_ANNULLED_FONT_PATH"),
        _read_env("PDF_CYRILLIC_FONT_PATH"),
    ]
    for raw in env_candidates:
        path = str(raw or "").strip()
        if path and Path(path).exists():
            return path

    win_dir = os.environ.get("WINDIR") or r"C:\Windows"
    fonts_dir = Path(win_dir) / "Fonts"
    font_candidates = [
        fonts_dir / "arial.ttf",
        fonts_dir / "arialbd.ttf",
        fonts_dir / "calibri.ttf",
        fonts_dir / "times.ttf",
        fonts_dir / "tahoma.ttf",
        fonts_dir / "verdana.ttf",
    ]
    for path in font_candidates:
        if path.exists():
            return str(path)
    return None


def _stamp_pdf_overlay(file_bytes: bytes, label: str, draw_fn) -> bytes:
    """Shared PDF stamp skeleton: first-page overlay merged into the output.

    ``draw_fn(overlay, width, height)`` draws on the reportlab canvas.
    Returns original bytes on any non-critical failure.
    """
    if not file_bytes or not bytes(file_bytes).startswith(b"%PDF-"):
        return bytes(file_bytes or b"")

    try:
        import io
        from pypdf import PdfReader, PdfWriter  # type: ignore
        from reportlab.pdfgen import canvas  # type: ignore
    except Exception as exc:
        logger.warning("%s stamp skipped: PDF libs unavailable (%s)", label, exc)
        return bytes(file_bytes)

    try:
        source = io.BytesIO(bytes(file_bytes))
        reader = PdfReader(source)
        if not reader.pages:
            return bytes(file_bytes)

        writer = PdfWriter()
        for index, page in enumerate(reader.pages):
            # pypdf>=7: merge only works on pages already owned by the writer.
            out_page = writer.add_page(page)
            if index == 0:
                width = float(page.mediabox.width)
                height = float(page.mediabox.height)
                overlay_stream = io.BytesIO()
                overlay = canvas.Canvas(overlay_stream, pagesize=(width, height))
                draw_fn(overlay, width, height)
                overlay.save()
                overlay_stream.seek(0)

                overlay_reader = PdfReader(overlay_stream)
                out_page.merge_page(overlay_reader.pages[0])

        out = io.BytesIO()
        writer.write(out)
        stamped = out.getvalue()
        return stamped or bytes(file_bytes)
    except Exception as exc:
        logger.warning("%s stamp failed: %s", label, exc)
        return bytes(file_bytes)


def _register_stamp_cyrillic_font(font_name: str, label: str) -> bool:
    """Register the Cyrillic TTF under ``font_name``; returns True when usable."""
    from reportlab.pdfbase import pdfmetrics  # type: ignore
    from reportlab.pdfbase.ttfonts import TTFont  # type: ignore

    cyr_font_path = _resolve_cyrillic_ttf_path()
    if cyr_font_path:
        try:
            if font_name not in pdfmetrics.getRegisteredFontNames():
                pdfmetrics.registerFont(TTFont(font_name, cyr_font_path))
            return True
        except Exception as exc:
            logger.warning("%s stamp: failed to load Cyrillic font (%s)", label, exc)
    else:
        logger.warning("%s stamp: Cyrillic font not found", label)
    return False


def _stamp_pdf_doc_no(file_bytes: bytes, doc_no: int) -> bytes:
    """
    Put visible document number in the top-left corner of first PDF page.
    Returns original bytes on any non-critical failure.
    """
    font_name = "Helvetica-Bold"
    font_size = 10
    stamp_text = f"№{int(doc_no)}"
    if _register_stamp_cyrillic_font("StampCyrFontDocNo", "DOC_NO"):
        font_name = "StampCyrFontDocNo"

    def _draw(overlay, width, height):
        overlay.setFont(font_name, font_size)
        margin = 18
        x = margin
        y = max(margin, height - margin - font_size)
        overlay.drawString(x, y, stamp_text)

    return _stamp_pdf_overlay(file_bytes, "DOC_NO", _draw)


def _stamp_pdf_annulled(file_bytes: bytes, doc_no: int) -> bytes:
    """
    Put visible annulled stamp on first PDF page.
    Returns original bytes on any non-critical failure.
    """
    font_name = "Helvetica-Bold"
    font_size = 36
    stamp_text = f"АННУЛИРОВАНО DOC_NO: {int(doc_no)}"
    if _register_stamp_cyrillic_font("StampCyrFont", "ANNULLED"):
        font_name = "StampCyrFont"

    def _draw(overlay, width, height):
        overlay.setFillColorRGB(0.75, 0.0, 0.0)
        overlay.setFont(font_name, font_size)
        overlay.saveState()
        overlay.translate(width / 2.0, height / 2.0)
        overlay.rotate(27)
        text_width = overlay.stringWidth(stamp_text, font_name, font_size)
        overlay.drawString(-text_width / 2.0, 0, stamp_text)
        overlay.restoreState()

    return _stamp_pdf_overlay(file_bytes, "ANNULLED", _draw)


def _call_openrouter_act_parser(
    *,
    file_name: str,
    pdf_text: str,
    file_bytes: Optional[bytes] = None,
) -> tuple[Optional[dict], list[str]]:
    warnings: list[str] = []

    model_candidates = resolve_model_candidates("act")
    if not openrouter_client.is_configured():
        warnings.append("ROUTERAI_API_KEY не задан, распознавание через модель пропущено.")
        return None, warnings
    if not model_candidates:
        warnings.append("ACT_PARSE_MODEL/OCR_MODEL не заданы, распознавание через модель пропущено.")
        return None, warnings

    text_for_model = pdf_text[:50000]
    image_urls: list[str] = []
    images_prepared = False
    prefer_images_first = _pdf_text_looks_weak(text_for_model, file_name=file_name)

    def _ensure_images() -> list[str]:
        nonlocal image_urls, images_prepared
        if images_prepared:
            return image_urls
        images_prepared = True
        if not file_bytes:
            return image_urls
        rendered_images, image_warnings = _extract_pdf_images_for_llm(file_bytes=file_bytes, max_pages=3)
        warnings.extend(image_warnings)
        image_urls = rendered_images
        return image_urls

    if prefer_images_first:
        _ensure_images()
        if image_urls and text_for_model.strip():
            warnings.append("Текст PDF слабый или похож на скан — приоритет vision OCR.")

    if not text_for_model.strip() and not image_urls:
        warnings.append(
            "Текст PDF пустой и изображения для OCR fallback недоступны. "
            "Для сканов включите OCR или введите данные вручную."
        )
        text_for_model = "[PDF_TEXT_EMPTY]"

    user_prompt_header = (
        "Return JSON object only (without markdown) in format:\n"
        "{\n"
        '  "from_employee": "string",\n'
        '  "to_employee": "string",\n'
        '  "doc_date": "YYYY-MM-DD or empty",\n'
        '  "equipment_inv_nos": ["100887", "100888"]\n'
        "}\n"
        "Rules:\n"
        "- equipment_inv_nos must contain ONLY inventory numbers from the 'Инвентарный номер' / 'INV_NO' field or column.\n"
        "- every equipment_inv_nos value must be digits only, with no letters, spaces, slashes, page markers or comments.\n"
        "- never return act number, document number, row number, page number, date, serial number, party number, internal item ID or any other numeric field.\n"
        "- if the inventory number is ambiguous or not clearly visible, return an empty array instead of guessing.\n"
        "- doc_date must be extracted from the act date in the document text and normalized to YYYY-MM-DD.\n"
        "- if data is not found, return empty string or empty array.\n\n"
        f"File name: {file_name}\n\n"
    )

    def _build_user_content(use_images: bool) -> Any:
        if use_images and image_urls:
            content: Any = [{"type": "text", "text": user_prompt_header + "Document is provided as images below."}]
            for url in image_urls:
                content.append({"type": "image_url", "image_url": {"url": url}})
            return content
        return user_prompt_header + f"Document text:\n{text_for_model}"

    def _attempt_modes_for_model() -> list[bool]:
        modes: list[bool] = []
        has_text = bool(text_for_model.strip()) and text_for_model.strip() != "[PDF_TEXT_EMPTY]"
        if prefer_images_first:
            if image_urls:
                modes.append(True)
            if has_text:
                modes.append(False)
        else:
            if has_text:
                modes.append(False)
            # Vision fallback prepared lazily after text failure.
        if not modes and image_urls:
            modes.append(True)
        if not modes and has_text:
            modes.append(False)
        return modes

    system_prompt = (
        "Extract structured data from a signed transfer act and return strict JSON. "
        "Be conservative: return only exact inventory numbers and never guess."
    )

    last_exc: Optional[Exception] = None
    partial_payload: dict[str, Any] = {}

    def _merge_payload(current: dict[str, Any], incoming: dict[str, Any]) -> dict[str, Any]:
        merged = dict(current)
        for key, value in incoming.items():
            if key == "equipment_inv_nos":
                incoming_inv_nos = _collect_inv_nos(value)[0]
                current_inv_nos = _collect_inv_nos(merged.get(key))[0]
                if incoming_inv_nos and not current_inv_nos:
                    merged[key] = incoming_inv_nos
                continue
            if value in (None, "", []):
                continue
            if merged.get(key) in (None, "", []):
                merged[key] = value
        return merged

    logger.info(
        "Uploaded act parse: model candidates=%s prefer_images_first=%s text_len=%s",
        model_candidates,
        prefer_images_first,
        len(text_for_model),
    )

    # Bound the whole parse: candidates x modes x per-attempt timeout is
    # otherwise unbounded (N x M x 45s default).
    llm_attempt_timeout_sec = max(
        10.0, float(_read_env("ACT_PARSE_LLM_TIMEOUT_SEC", "45") or "45")
    )
    llm_total_timeout_sec = max(
        llm_attempt_timeout_sec,
        float(_read_env("ACT_PARSE_LLM_TOTAL_TIMEOUT_SEC", "150") or "150"),
    )
    llm_deadline = time.monotonic() + llm_total_timeout_sec
    total_timeout_hit = False

    for model in model_candidates:
        if total_timeout_hit:
            break
        attempt_modes = _attempt_modes_for_model()
        tried_images = False
        mode_index = 0
        while mode_index < len(attempt_modes):
            use_images = attempt_modes[mode_index]
            mode_index += 1
            if use_images:
                tried_images = True
                if not image_urls:
                    continue
            if (not use_images) and (not text_for_model.strip()):
                continue
            remaining_sec = llm_deadline - time.monotonic()
            if remaining_sec <= 5:
                total_timeout_hit = True
                warnings.append(
                    "Исчерпан общий лимит времени LLM-парсинга — попробуйте повторить или введите данные вручную."
                )
                logger.warning(
                    "Uploaded act parse: total LLM timeout budget exhausted (file=%s)",
                    file_name,
                )
                break
            try:
                logger.info(
                    "Uploaded act parse: sending request to RouterAI (file=%s, model=%s, text_len=%s, images=%s, healing=1)",
                    file_name,
                    model,
                    len(text_for_model),
                    len(image_urls) if use_images else 0,
                )
                payload, _usage = openrouter_client.complete_json(
                    system_prompt=system_prompt,
                    user_content=_build_user_content(use_images),
                    model=model,
                    purpose="act",
                    temperature=0,
                    max_tokens=_ACT_PARSE_MAX_TOKENS,
                    response_schema=None,
                    response_healing=True,
                    timeout=min(llm_attempt_timeout_sec, remaining_sec),
                )
                logger.info(
                    "Uploaded act parse: RouterAI response received (file=%s, model=%s, use_images=%s)",
                    file_name,
                    model,
                    use_images,
                )
                if not isinstance(payload, dict):
                    warnings.append("RouterAI вернул невалидный JSON.")
                    logger.warning("Uploaded act parse: RouterAI returned invalid JSON (file=%s)", file_name)
                elif not payload:
                    warnings.append(
                        f"Модель {model} вернула пустой JSON, пробую следующий режим/модель."
                    )
                    logger.warning(
                        "Uploaded act parse: empty JSON payload (file=%s, model=%s, use_images=%s)",
                        file_name,
                        model,
                        use_images,
                    )
                else:
                    # Inventory numbers are the critical result of act parsing.
                    # Keep partial people/date fields, but continue with vision or
                    # another model until equipment identifiers are available.
                    has_inv = bool(_collect_inv_nos(payload.get("equipment_inv_nos"))[0])
                    has_legacy_ids = bool(_normalize_item_ids_legacy(payload.get("equipment_item_ids")))
                    has_people = bool(
                        str(payload.get("from_employee") or "").strip()
                        or str(payload.get("to_employee") or "").strip()
                    )
                    has_date = bool(str(payload.get("doc_date") or "").strip())
                    partial_payload = _merge_payload(partial_payload, payload)
                    if has_inv or has_legacy_ids:
                        logger.info("Uploaded act parse: RouterAI JSON parsed successfully (file=%s)", file_name)
                        return partial_payload, warnings
                    if has_people or has_date:
                        warnings.append(
                            f"Модель {model} вернула данные без INV_NO, пробую следующий режим/модель."
                        )
                    else:
                        warnings.append(
                            f"Модель {model} вернула JSON без полезных полей, пробую следующий режим/модель."
                        )
            except OpenRouterClientError as exc:
                last_exc = exc
                if use_images and is_image_unsupported_error(exc):
                    warnings.append(
                        f"Модель {model} не поддерживает image input, пробую следующий режим/модель."
                    )
                    logger.warning(
                        "Uploaded act parse: image input unsupported (file=%s, model=%s): %s",
                        file_name,
                        model,
                        provider_error_text(exc),
                    )
                    break
                logger.warning(
                    "Uploaded act parse: RouterAI call failed (file=%s, model=%s, use_images=%s): %s",
                    file_name,
                    model,
                    use_images,
                    provider_error_text(exc),
                )
            except Exception as exc:
                last_exc = exc
                if use_images and is_image_unsupported_error(exc):
                    warnings.append(
                        f"Модель {model} не поддерживает image input, пробую следующий режим/модель."
                    )
                    break
                logger.warning(
                    "Uploaded act parse: RouterAI call failed (file=%s, model=%s, use_images=%s): %s",
                    file_name,
                    model,
                    use_images,
                    exc,
                )

            # After text-mode failure, prepare vision fallback once per model.
            if (not use_images) and (not tried_images) and file_bytes:
                _ensure_images()
                if image_urls and True not in attempt_modes[mode_index:]:
                    attempt_modes.append(True)
                    warnings.append("Текстовый режим не сработал — пробую vision OCR.")

    if partial_payload:
        warnings.append("Модели не определили INV_NO; сохранены остальные распознанные поля.")
        return partial_payload, warnings

    detail = provider_error_text(last_exc) if last_exc else ""
    warnings.append(f"Ошибка RouterAI: {detail}" if detail else "Ошибка RouterAI: пустой ответ.")
    return None, warnings


def _build_resolved_items(rows: list[dict]) -> list[dict]:
    return [
        {
            "item_id": int(row.get("item_id") or row.get("ITEM_ID")),
            "inv_no": str(row.get("inv_no") or row.get("INV_NO") or "").strip() or None,
            "serial_no": str(row.get("serial_no") or row.get("SERIAL_NO") or "").strip() or None,
            "model_name": str(row.get("model_name") or row.get("MODEL_NAME") or "").strip() or None,
            "employee_name": str(row.get("employee_name") or row.get("EMPLOYEE_NAME") or "").strip() or None,
            "branch_name": str(row.get("branch_name") or row.get("BRANCH_NAME") or "").strip() or None,
            "location_name": str(row.get("location_name") or row.get("LOCATION_NAME") or "").strip() or None,
        }
        for row in rows
        if (row.get("item_id") is not None or row.get("ITEM_ID") is not None)
    ]


def _resolve_rows_for_inv_nos(inv_nos: list[str], db_id: Optional[str]) -> tuple[list[dict], list[str], dict[str, list[int]]]:
    rows = queries.get_equipment_items_by_inv_nos(inv_nos, db_id)

    by_key: dict[str, list[dict]] = {}
    for row in rows:
        key = _normalized_inv_key(row.get("inv_no") or row.get("INV_NO"))
        if not key:
            continue
        by_key.setdefault(key, []).append(row)

    ordered_rows: list[dict] = []
    missing: list[str] = []
    duplicate_matches: dict[str, list[int]] = {}
    seen_item_ids: set[int] = set()

    for raw_inv in inv_nos:
        key = _normalized_inv_key(raw_inv)
        if not key:
            continue
        matches = by_key.get(key) or []
        if not matches:
            missing.append(raw_inv)
            continue
        if len(matches) > 1:
            duplicate_matches[raw_inv] = [
                int(row.get("item_id") or row.get("ITEM_ID"))
                for row in matches
                if row.get("item_id") is not None or row.get("ITEM_ID") is not None
            ]
        row = matches[0]
        item_id = int(row.get("item_id") or row.get("ITEM_ID"))
        if item_id in seen_item_ids:
            continue
        seen_item_ids.add(item_id)
        ordered_rows.append(row)

    return ordered_rows, missing, duplicate_matches


def _build_draft_response_payload(draft: dict) -> dict:
    return {
        "draft_id": draft["draft_id"],
        "file_name": draft["file_name"],
        "from_employee": draft.get("from_employee") or "",
        "to_employee": draft.get("to_employee") or "",
        "doc_date": draft.get("doc_date"),
        "equipment_inv_nos": list(draft.get("equipment_inv_nos") or []),
        "resolved_items": list(draft.get("resolved_items") or []),
        "warnings": list(draft.get("warnings") or []),
    }


def create_uploaded_act_draft(
    *,
    file_bytes: bytes,
    file_name: str,
    db_id: Optional[str],
    created_by: str,
    skip_llm: bool = False,
    created_by_user_id: Optional[int] = None,
) -> dict:
    _cleanup_expired_drafts()
    warnings: list[str] = []

    pdf_text, text_warnings = _extract_pdf_text(file_bytes)
    warnings.extend(text_warnings)

    if skip_llm:
        parsed_payload = None
        warnings.append(
            "Ручной режим: автоматическое распознавание через API пропущено."
        )
    else:
        parsed_payload, llm_warnings = _call_openrouter_act_parser(
            file_name=file_name,
            pdf_text=pdf_text,
            file_bytes=file_bytes,
        )
        warnings.extend(llm_warnings)

    from_employee = ""
    to_employee = ""
    inv_nos: list[str] = []
    legacy_inv_nos: list[str] = []
    # DOC_DATE / CREATE_DATE must reflect upload time, not the date printed in the act PDF.
    upload_doc_date = datetime.now()

    if isinstance(parsed_payload, dict):
        from_employee = str(parsed_payload.get("from_employee") or "").strip()
        to_employee = str(parsed_payload.get("to_employee") or "").strip()
        inv_nos, rejected_inv_nos = _collect_inv_nos(parsed_payload.get("equipment_inv_nos"))
        if rejected_inv_nos:
            warnings.append(
                "Из ответа модели отброшены нечисловые кандидаты INV_NO: "
                f"{_format_warning_tokens(rejected_inv_nos)}"
            )

        legacy_item_ids = _normalize_item_ids_legacy(parsed_payload.get("equipment_item_ids"))
        if legacy_item_ids:
            legacy_rows = queries.get_equipment_items_by_ids(legacy_item_ids, db_id)
            legacy_inv_nos = _normalize_inv_nos(
                [row.get("inv_no") or row.get("INV_NO") for row in legacy_rows]
            )
            if legacy_inv_nos and not inv_nos:
                inv_nos = legacy_inv_nos
                warnings.append("Модель вернула ITEMS.ID, выполнена конвертация в INV_NO.")

    if not inv_nos:
        fallback_inv_nos = _parse_inv_nos_from_text(pdf_text)
        if fallback_inv_nos:
            inv_nos = fallback_inv_nos
            warnings.append("INV_NO извлечены по fallback-правилам из текста PDF.")
        else:
            warnings.append("Не удалось автоматически определить инвентарные номера. Укажите их вручную.")

    ordered_rows, missing_inv_nos, duplicate_matches = _resolve_rows_for_inv_nos(inv_nos, db_id)
    if not ordered_rows and inv_nos and legacy_inv_nos and legacy_inv_nos != inv_nos:
        legacy_rows, legacy_missing_inv_nos, legacy_duplicate_matches = _resolve_rows_for_inv_nos(
            legacy_inv_nos,
            db_id,
        )
        if legacy_rows:
            inv_nos = legacy_inv_nos
            ordered_rows = legacy_rows
            missing_inv_nos = legacy_missing_inv_nos
            duplicate_matches = legacy_duplicate_matches
            warnings.append(
                "Использованы INV_NO, полученные через legacy-конвертацию equipment_item_ids."
            )

    confirmed_inv_nos = _normalize_inv_nos(
        [row.get("inv_no") or row.get("INV_NO") for row in ordered_rows]
    )
    if missing_inv_nos:
        warnings.append(f"В текущей БД не найдены INV_NO: {', '.join(missing_inv_nos)}")
    if duplicate_matches:
        details = "; ".join(
            f"{inv_no} -> {', '.join(str(item_id) for item_id in item_ids)}"
            for inv_no, item_ids in duplicate_matches.items()
        )
        warnings.append(f"Найдено несколько ITEMS.ID для одного INV_NO: {details}")
    if confirmed_inv_nos:
        if confirmed_inv_nos != inv_nos:
            warnings.append("В черновике оставлены только INV_NO, подтвержденные в текущей БД.")
        inv_nos = confirmed_inv_nos

    resolved_items = _build_resolved_items(ordered_rows)

    draft_id = str(uuid4())
    draft_payload = {
        "draft_id": draft_id,
        "db_id": str(db_id or "").strip() or None,
        "created_by": str(created_by or "IT-WEB"),
        "created_by_user_id": created_by_user_id,
        "created_at": datetime.now(),
        "expires_at": datetime.now()
        + timedelta(minutes=int(_read_env("ACT_UPLOAD_DRAFT_TTL_MINUTES", "30") or "30")),
        "file_name": str(file_name or "").strip(),
        "file_bytes": bytes(file_bytes),
        "from_employee": from_employee,
        "to_employee": to_employee,
        "doc_date": upload_doc_date.strftime("%Y-%m-%d %H:%M:%S"),
        "equipment_inv_nos": inv_nos,
        "resolved_items": resolved_items,
        "warnings": warnings,
    }
    _ACT_DRAFTS[draft_id] = draft_payload
    return _build_draft_response_payload(draft_payload)


def get_uploaded_act_draft_owner_id(draft_id: str) -> Optional[int]:
    draft = _ACT_DRAFTS.get(str(draft_id or "").strip())
    if not draft:
        raise DraftNotFoundError("Черновик не найден или срок его действия истек.")
    return draft.get("created_by_user_id")


def get_uploaded_act_draft(
    draft_id: str,
    db_id: Optional[str],
) -> dict:
    _cleanup_expired_drafts()
    key = str(draft_id or "").strip()
    draft = _ACT_DRAFTS.get(key)
    if not draft:
        raise DraftNotFoundError("Черновик не найден или срок его действия истек.")

    draft_db = str(draft.get("db_id") or "").strip() or None
    current_db = str(db_id or "").strip() or None
    if draft_db and current_db and draft_db != current_db:
        raise DraftValidationError("Черновик создан для другой базы данных.")

    return _build_draft_response_payload(draft)


def _claim_draft_for_commit(draft_id: str) -> None:
    key = str(draft_id or "").strip()
    with _DRAFTS_LOCK:
        draft = _ACT_DRAFTS.get(key)
        if not draft:
            raise DraftNotFoundError("Черновик не найден или срок его действия истек.")
        if draft.get("committing"):
            raise DuplicateActError("Этот черновик уже сохраняется. Дождитесь результата.")
        draft["committing"] = True


def commit_uploaded_act_draft(
    *,
    draft_id: str,
    payload: dict,
    db_id: Optional[str],
    committed_by: str,
) -> dict:
    _claim_draft_for_commit(draft_id)
    try:
        return _commit_claimed_draft(
            draft_id=draft_id,
            payload=payload,
            db_id=db_id,
            committed_by=committed_by,
        )
    except Exception:
        # A failed create_uploaded_transfer_act leaves nothing stored, so the
        # draft may be committed again.
        with _DRAFTS_LOCK:
            draft = _ACT_DRAFTS.get(str(draft_id or "").strip())
            if draft is not None:
                draft["committing"] = False
        raise


def _commit_claimed_draft(
    *,
    draft_id: str,
    payload: dict,
    db_id: Optional[str],
    committed_by: str,
) -> dict:
    _cleanup_expired_drafts()
    key = str(draft_id or "").strip()
    draft = _ACT_DRAFTS.get(key)
    if not draft:
        raise DraftNotFoundError("Черновик не найден или срок его действия истек.")

    draft_db = str(draft.get("db_id") or "").strip() or None
    current_db = str(db_id or "").strip() or None
    if draft_db and current_db and draft_db != current_db:
        raise DraftValidationError("Черновик создан для другой базы данных.")

    final_from_employee = str(payload.get("from_employee") or draft.get("from_employee") or "").strip()
    final_to_employee = str(payload.get("to_employee") or draft.get("to_employee") or "").strip()

    raw_inv_nos = payload.get("equipment_inv_nos")
    if raw_inv_nos is None:
        raw_inv_nos = draft.get("equipment_inv_nos") or []
    final_inv_nos = _normalize_inv_nos(raw_inv_nos)
    if not final_inv_nos:
        raise DraftValidationError("Список инвентарных номеров пуст. Укажите оборудование для привязки.")

    ordered_rows, missing_inv_nos, duplicate_matches = _resolve_rows_for_inv_nos(final_inv_nos, db_id)
    if missing_inv_nos:
        raise DraftValidationError(
            f"Не найдены INV_NO в текущей БД: {', '.join(missing_inv_nos)}"
        )
    if duplicate_matches:
        details = "; ".join(
            f"{inv_no} -> {', '.join(str(item_id) for item_id in item_ids)}"
            for inv_no, item_ids in duplicate_matches.items()
        )
        raise DraftValidationError(
            f"Для некоторых INV_NO найдено несколько ITEMS.ID. Уточните вручную: {details}"
        )

    final_item_ids: list[int] = []
    linked_inv_nos: list[str] = []
    for row in ordered_rows:
        item_id = int(row.get("item_id") or row.get("ITEM_ID"))
        inv_no = _normalize_inv_no_token(row.get("inv_no") or row.get("INV_NO"))
        if item_id not in final_item_ids:
            final_item_ids.append(item_id)
        if inv_no and inv_no not in linked_inv_nos:
            linked_inv_nos.append(inv_no)

    original_file_bytes = bytes(draft.get("file_bytes") or b"")

    # Prefer explicit form datetime; otherwise use draft upload time / now.
    # Never fall back to the date printed inside the PDF act.
    # Date-only values (midnight) get the current clock time so DOC_DATE is not 00:00.
    raw_doc_date = payload.get("doc_date")
    if raw_doc_date in (None, ""):
        raw_doc_date = draft.get("doc_date")
    parsed_doc_date = _normalize_date(raw_doc_date)
    now = datetime.now()
    if parsed_doc_date is None:
        parsed_doc_date = now
    elif (
        parsed_doc_date.hour == 0
        and parsed_doc_date.minute == 0
        and parsed_doc_date.second == 0
        and parsed_doc_date.microsecond == 0
        and not re.search(r"\d{1,2}:\d{2}", str(raw_doc_date or ""))
    ):
        parsed_doc_date = parsed_doc_date.replace(
            hour=now.hour,
            minute=now.minute,
            second=now.second,
            microsecond=now.microsecond,
        )

    try:
        result = queries.create_uploaded_transfer_act(
            from_employee=final_from_employee,
            to_employee=final_to_employee,
            doc_date=parsed_doc_date,
            equipment_item_ids=final_item_ids,
            file_name=str(draft.get("file_name") or ""),
            file_bytes=original_file_bytes,
            created_by=str(committed_by or "IT-WEB"),
            db_id=db_id,
        )
    except pyodbc.Error as exc:
        # Match the native ODBC code, independent of the SQL Server message language.
        if not any(re.search(r"\(9002\)(?=\s*(?:\(SQL\w+\)|;|$))", str(arg)) for arg in exc.args[1:]):
            raise
        logger.error("act_upload stage=create sql_error=9002 db_id=%s", db_id)
        raise ActTransactionLogFullError(
            "Акт не сохранён. Переполнен журнал транзакций базы данных. "
            "Сообщите администратору код ошибки 9002. После устранения ошибки повторите сохранение."
        ) from exc
    # Post-process uploaded PDF: add visible DOC_NO mark on first page.
    try:
        doc_no_value = int(result.get("doc_no"))
        file_no_value = int(result.get("file_no"))
        stamped_bytes = _stamp_pdf_doc_no(original_file_bytes, doc_no_value)
        if stamped_bytes and stamped_bytes != original_file_bytes:
            queries.update_uploaded_transfer_act_file(
                file_no=file_no_value,
                file_bytes=stamped_bytes,
                db_id=db_id,
            )
    except Exception as exc:
        logger.warning("DOC_NO stamp update skipped: %s", exc)

    # Post-process old acts: put ANNULLED stamp when act was auto-annulled.
    try:
        raw_annulled = result.get("annulled_doc_nos") or []
        annulled_doc_nos = [int(x) for x in raw_annulled if x not in (None, "")]
    except Exception:
        annulled_doc_nos = []

    for old_doc_no in annulled_doc_nos:
        try:
            payload_old = queries.get_equipment_act_file(doc_no=old_doc_no, db_id=db_id)
            if not payload_old:
                logger.warning("ANNULLED stamp skipped: file not found for doc_no=%s", old_doc_no)
                continue
            if str(payload_old.get("storage") or "").lower() != "blob":
                logger.warning(
                    "ANNULLED stamp skipped: non-blob storage for doc_no=%s (storage=%s)",
                    old_doc_no,
                    payload_old.get("storage"),
                )
                continue
            old_bytes = bytes(payload_old.get("file_bytes") or b"")
            if not old_bytes:
                logger.warning("ANNULLED stamp skipped: empty bytes for doc_no=%s", old_doc_no)
                continue

            stamped_old = _stamp_pdf_annulled(old_bytes, old_doc_no)
            if stamped_old and stamped_old != old_bytes:
                updated_file_no = queries.update_uploaded_transfer_act_file_by_doc_no(
                    doc_no=old_doc_no,
                    file_bytes=stamped_old,
                    db_id=db_id,
                )
                if updated_file_no is None:
                    logger.warning("ANNULLED stamp skipped: FILE_NO not found for doc_no=%s", old_doc_no)
        except Exception as exc:
            logger.warning("ANNULLED stamp update failed for doc_no=%s: %s", old_doc_no, exc)

    result["linked_inv_nos"] = linked_inv_nos
    result["from_employee"] = final_from_employee
    result["to_employee"] = final_to_employee

    _ACT_DRAFTS.pop(key, None)
    return result
