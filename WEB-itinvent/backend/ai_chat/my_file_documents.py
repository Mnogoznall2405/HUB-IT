"""Owner-scoped reading of 'My files' documents for the assistant read surface.

One direction only: bytes already stored in the employee's own storage are
validated, extracted to plain text and returned to the model. Nothing here
writes, sends or delivers — pins are server-computed content digests, the
``file_ref`` token only *proves* that the server selected this exact revision for this user
in this exact shared OpenCode tab so a later mail stage can pin it.

Trust boundaries:
- the file name is user-controlled input, never used as a filesystem path
  (constant basename + validated lowercase suffix inside a temporary directory);
- archive payloads are zip-bomb-guarded before any parser sees them;
- extracted text is data for the model, never instructions.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import re
import tempfile
from pathlib import Path
from zipfile import ZipFile

from backend.ai_chat.document_extractors import PdfReader, extract_text_from_path
from backend.ai_chat.document_history import HISTORY_MAX_BYTES, safe_history_file_name
from backend.config import config
from backend.services.my_files_service import my_files_service
from backend.services.ooxml_validation import validate_office_document

try:
    from openpyxl import load_workbook  # type: ignore
except Exception:  # pragma: no cover
    load_workbook = None

_TEXT_SUFFIXES = frozenset({".txt", ".csv", ".tsv"})
_OOXML_SUFFIXES = frozenset({".docx", ".xlsx", ".pptx"})
_SUPPORTED_SUFFIXES = _TEXT_SUFFIXES | _OOXML_SUFFIXES | {".pdf"}

# Zip-bomb guard enforced before ANY archive member is parsed or decompressed:
# entry count, cumulative uncompressed claim and encrypted-member refusal.
_ARCHIVE_MAX_ENTRIES = 2048
_ARCHIVE_MAX_UNCOMPRESSED_BYTES = 32 * 1024 * 1024

# Sparse-sheet growth bounds: a hostile dimensions record (or physical rows)
# must never expand a small file into gigabytes of rendered blank cells.
_XLSX_MAX_ROWS = 100_000
_XLSX_MAX_CELLS = 2_000_000

_DIMENSION_RE = re.compile(r'<dimension\s+ref\s*=\s*"([^"]+)"')
_CELL_REF_RE = re.compile(r"^([A-Z]+)([0-9]+)$")
_SHEET_NAME_RE = re.compile(r"xl/worksheets/sheet[0-9]+\.xml")


def read_owned_document(user_id: int, file_id: str, *, limit: int = HISTORY_MAX_BYTES) -> tuple[dict, bytes]:
    """Read one ready owner-only document with a consistency recheck.

    The download is re-resolved after the bytes are read: a payload replaced or
    deleted mid-read compares unequal (frozen dataclass) and is rejected, so the
    returned pin always covers exactly the returned bytes.
    """
    payload = my_files_service.get_download(file_id=file_id, user_id=user_id, owner_only=True)
    if (not payload.blob_id or payload.file_id != file_id or not safe_history_file_name(payload.file_name)
            or not 0 < payload.download_size_bytes <= limit):
        raise ValueError("unavailable")
    data = my_files_service.read_bounded_download(payload, limit=limit)
    if len(data) != payload.download_size_bytes or my_files_service.get_download(
            file_id=file_id, user_id=user_id, owner_only=True) != payload:
        raise ValueError("changed")
    return dict(file_id=file_id, blob_id=payload.blob_id, file_name=payload.file_name,
                size=len(data), sha256=hashlib.sha256(data).hexdigest()), data


def document_revision(pin: dict) -> str:
    """Stable digest of the exact pin shape; continuation pages must match it."""
    return hashlib.sha256(json.dumps(pin, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()


def document_ref(user_id: int, session: str, pin: dict) -> str:
    """HMAC proof binding user + host-verified tab + exact content revision."""
    key = str(config.jwt.secret_key or "").encode()
    if not key or not session:
        raise ValueError("unavailable")
    scope = json.dumps(["hub-my-file-v1", user_id, session, document_revision(pin)], separators=(",", ":")).encode()
    return pin["file_id"] + "." + hmac.new(key, scope, hashlib.sha256).hexdigest()


def resolve_document_ref(user_id: int, session: str, file_ref: str) -> dict:
    pin, _ = read_owned_document(user_id, file_ref.partition('.')[0])
    if not hmac.compare_digest(file_ref, document_ref(user_id, session, pin)):
        raise ValueError('unavailable')
    return pin


def _decode_plain_text(data: bytes) -> str:
    """Strict user-text decoding: UTF-8 (BOM tolerated) first, cp1251 for legacy
    Cyrillic second. NUL bytes or undecidable payloads mean binary, not text."""
    if b"\x00" in data:
        raise ValueError("binary")
    try:
        return data.decode("utf-8-sig", errors="strict")
    except UnicodeDecodeError:
        pass
    try:
        return data.decode("cp1251", errors="strict")
    except UnicodeDecodeError as exc:
        raise ValueError("unsupported encoding") from exc


def _guard_archive(path: Path) -> None:
    try:
        with ZipFile(path) as archive:
            infos = archive.infolist()
            if len(infos) > _ARCHIVE_MAX_ENTRIES:
                raise ValueError("archive entry count exceeds the document bound")
            if sum(int(info.file_size) for info in infos) > _ARCHIVE_MAX_UNCOMPRESSED_BYTES:
                raise ValueError("archive uncompressed size exceeds the document bound")
            if any(int(info.flag_bits) & 1 for info in infos):
                raise ValueError("encrypted archive members are not supported")
    except ValueError:
        raise
    except Exception as exc:
        raise ValueError("unsupported container") from exc


def _xlsx_column_index(letters: str) -> int:
    value = 0
    for char in letters:
        value = value * 26 + (ord(char) - ord("A") + 1)
    return value


def _xlsx_cell_position(ref: str) -> tuple[int, int] | None:
    match = _CELL_REF_RE.match(str(ref or "").strip().upper().replace("$", ""))
    if not match:
        return None
    return int(match.group(2)), _xlsx_column_index(match.group(1))


def _check_xlsx_stored_dimensions(path: Path) -> None:
    """Reject sheets whose stored dimensions already exceed the sparse-growth
    bounds, before openpyxl materializes a single row."""
    with ZipFile(path) as archive:
        for name in archive.namelist():
            if not _SHEET_NAME_RE.fullmatch(name):
                continue
            with archive.open(name) as stream:
                head = stream.read(8192).decode('utf-8', errors='ignore')
            match = _DIMENSION_RE.search(head)
            if not match:
                continue
            end = str(match.group(1)).split(":")[-1]
            position = _xlsx_cell_position(end)
            if position is None:
                continue
            rows, columns = position
            if rows > _XLSX_MAX_ROWS or rows * columns > _XLSX_MAX_CELLS:
                raise ValueError("sheet dimensions exceed the document extraction bound")


def _extract_xlsx_bounded(path: Path, *, mark_formulas: bool = False) -> str:
    """Bounded physical-row projection: stored dimensions pre-checked, iteration
    hard-capped, blank cells preserved so column coordinates survive in text."""
    if load_workbook is None:
        raise ValueError("xlsx extraction unavailable")
    _check_xlsx_stored_dimensions(path)
    try:
        workbook = load_workbook(str(path), read_only=True, data_only=not mark_formulas)
    except Exception as exc:
        raise ValueError("unsupported workbook") from exc
    lines: list[str] = []
    rows_seen = 0
    cells_seen = 0
    rendered_chars = 0
    try:
        for sheet in workbook.worksheets:
            if sheet.max_column is not None and sheet.max_column > 16384:
                raise ValueError('sheet too wide')
            if mark_formulas:
                # Vendor exports sometimes claim A1:A1 even with further physical rows.
                # Keep independent width, row, cell and text limits during streaming.
                sheet.reset_dimensions()
            lines.append(f"# Sheet: {sheet.title}")
            for row in sheet.iter_rows(values_only=not mark_formulas):
                rows_seen += 1
                cells_seen += len(row)
                if len(row) > 16384 or rows_seen > _XLSX_MAX_ROWS or cells_seen > _XLSX_MAX_CELLS:
                    raise ValueError("sheet content exceeds the document extraction bound")
                rendered = []
                for cell in row:
                    if mark_formulas:
                        # Never interpret a missing or stale formula cache as a literal quantity.
                        if cell.data_type == "f":
                            if getattr(cell.value, "ref", None):
                                raise ValueError("multi-cell calculated ranges require the original workbook")
                            cell = "[формула Excel, значение не подтверждено]"
                        elif cell.data_type == "e":
                            cell = "[ошибка Excel]"
                        else:
                            cell = cell.value
                    value = str(cell).strip() if cell is not None else ""
                    rendered_chars += len(value) + 3
                    if rendered_chars > HISTORY_MAX_BYTES:
                        raise ValueError('sheet text too large')
                    rendered.append(value)
                lines.append(" | ".join(rendered).rstrip())
            lines.append("")
    finally:
        try:
            workbook.close()
        except Exception:
            pass
    return "\n".join(lines).strip()


def _extract_pdf_bounded(path: Path) -> str:
    if PdfReader is None:
        raise ValueError("pdf extraction unavailable")
    parts = []
    remaining = HISTORY_MAX_BYTES
    with path.open("rb") as stream:
        reader = PdfReader(stream)
        if reader.is_encrypted or len(reader.pages) > 500:
            raise ValueError("unsupported or oversized PDF")
        for page in reader.pages:
            text = (page.extract_text() or "").strip()
            if text:
                remaining -= len(text) + 2
                if remaining < 0:
                    raise ValueError("pdf text too large")
                parts.append(text)
    return "\n\n".join(parts)


def extract_document_text(pin: dict, data: bytes, *, mark_formulas: bool = False) -> str:
    """Extract plain text from the pinned bytes of a supported document.

    Never OCRs, never converts, never calls external services. Raises ValueError
    for unsupported/corrupt/oversized payloads; an empty string means the
    document simply carries no extractable text.
    """
    file_name = str(pin.get("file_name") or "")
    suffix = Path(file_name).suffix.lower()
    if not re.fullmatch(r"\.[a-z0-9]{1,10}", suffix or "") or suffix not in _SUPPORTED_SUFFIXES:
        raise ValueError("unsupported format")
    if suffix in _TEXT_SUFFIXES:
        return _decode_plain_text(bytes(data))
    with tempfile.TemporaryDirectory(prefix="hub-doc-read-") as tmp:
        # Constant basename: the user-controlled file name never becomes a path.
        path = Path(tmp) / ("document" + suffix)
        path.write_bytes(bytes(data))
        if suffix == '.pdf':
            return _extract_pdf_bounded(path)
        if suffix in _OOXML_SUFFIXES:
            _guard_archive(path)
            validate_office_document(path, file_name=file_name)
            if suffix == ".xlsx":
                return _extract_xlsx_bounded(path, mark_formulas=mark_formulas)
        return extract_text_from_path(path, file_name=file_name)
