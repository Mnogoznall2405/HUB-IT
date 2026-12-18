"""Structural validation of office documents received from the Document Server.

The ONLYOFFICE converter writes corrupt output when its environment fails (full disk,
OOM, crashed x2t): truncated ZIP archives, missing relationship parts, empty workbooks.
Accepting such payloads as new document versions destroys user data, so every save is
validated before it can replace the current content. The checks are structural only —
they prove the document can be opened, not that its content is correct.
"""

from __future__ import annotations

import logging
import xml.etree.ElementTree as ET
from pathlib import Path, PurePosixPath
from zipfile import BadZipFile, ZipFile, is_zipfile

logger = logging.getLogger("hubit.myfiles.office")

_XML_PARSE_BUDGET = 8 * 1024 * 1024
# Main content parts (document.xml/presentation.xml) of large legitimate documents can be
# big — parse them only within this budget; beyond it the non-empty check still applies.
_CONTENT_PARSE_BUDGET = 32 * 1024 * 1024
_MAX_ENTRIES = 5000
# testzip() fully decompresses every entry; cap the cumulative claim to bound zip-bomb CPU.
_MAX_UNCOMPRESSED_TOTAL = 4 * 1024 * 1024 * 1024

# Formats that are ZIP-based OOXML/ODF containers. Anything else edited in ONLYOFFICE
# (csv, txt) is a plain payload and cannot be validated structurally.
_ZIP_FORMATS = {
    ".xlsx", ".xlsm", ".xltx", ".xltm",
    ".docx", ".docm", ".dotx", ".dotm",
    ".pptx", ".pptm", ".potx", ".potm",
    ".odt", ".ods", ".odp", ".odg",
}

_PACKAGE_REQUIRED = ("[Content_Types].xml", "_rels/.rels")

_OOXML_MAIN_PARTS = {
    ".xlsx": ("xl/workbook.xml", "xl/_rels/workbook.xml.rels"),
    ".xlsm": ("xl/workbook.xml", "xl/_rels/workbook.xml.rels"),
    ".xltx": ("xl/workbook.xml", "xl/_rels/workbook.xml.rels"),
    ".xltm": ("xl/workbook.xml", "xl/_rels/workbook.xml.rels"),
    ".docx": ("word/document.xml",),
    ".docm": ("word/document.xml",),
    ".dotx": ("word/document.xml",),
    ".dotm": ("word/document.xml",),
    ".pptx": ("ppt/presentation.xml", "ppt/_rels/presentation.xml.rels"),
    ".pptm": ("ppt/presentation.xml", "ppt/_rels/presentation.xml.rels"),
    ".potx": ("ppt/presentation.xml", "ppt/_rels/presentation.xml.rels"),
    ".potm": ("ppt/presentation.xml", "ppt/_rels/presentation.xml.rels"),
}

_ODF_REQUIRED = ("mimetype", "content.xml", "META-INF/manifest.xml")

_REL_NS = "{http://schemas.openxmlformats.org/package/2006/relationships}"
_SHEET_NS = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
_OFFICE_REL_NS = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"


class OfficeDocumentCorruptError(ValueError):
    """The payload is not a structurally valid office document."""


def _parse_xml_part(archive: ZipFile, name: str, budget: int = _XML_PARSE_BUDGET) -> ET.Element:
    info = archive.getinfo(name)
    if info.file_size > budget:
        raise OfficeDocumentCorruptError(f"XML part {name} exceeds the parse budget")
    try:
        return ET.fromstring(archive.read(name))
    except (ET.ParseError, KeyError) as exc:
        raise OfficeDocumentCorruptError(f"XML part {name} does not parse") from exc


def _rel_targets(archive: ZipFile, rels_name: str) -> dict[str, str]:
    root = _parse_xml_part(archive, rels_name)
    targets: dict[str, str] = {}
    for rel in root.iter(f"{_REL_NS}Relationship"):
        rel_id = rel.get("Id") or ""
        target = rel.get("Target") or ""
        if rel_id and target and not target.startswith(("http://", "https://")):
            targets[rel_id] = target
    return targets


def _check_entries(archive: ZipFile) -> list[str]:
    entries = archive.infolist()
    if not entries or len(entries) > _MAX_ENTRIES:
        raise OfficeDocumentCorruptError("archive entry count out of bounds")
    names: list[str] = []
    total_uncompressed = 0
    for item in entries:
        if item.flag_bits & 1:
            raise OfficeDocumentCorruptError("encrypted archive entries are not supported")
        normalized = item.filename.replace("\\", "/")
        parts = PurePosixPath(normalized).parts
        if ".." in parts or normalized.startswith("/"):
            raise OfficeDocumentCorruptError("unsafe entry path in archive")
        total_uncompressed += item.file_size
        if total_uncompressed > _MAX_UNCOMPRESSED_TOTAL:
            raise OfficeDocumentCorruptError("archive uncompressed size out of bounds")
        names.append(normalized)
    return names


def _part_size(archive: ZipFile, name: str) -> int:
    try:
        return archive.getinfo(name).file_size
    except KeyError:
        return 0


def _validate_workbook(archive: ZipFile, names: set[str]) -> None:
    """A spreadsheet must declare sheets and every sheet must resolve to an existing part.

    The converter's starvation failure mode emits workbooks with zero sheets or with
    sheet relationships pointing nowhere; both open as empty/broken documents.
    """
    workbook = _parse_xml_part(archive, "xl/workbook.xml")
    sheets = [node for node in workbook.iter(f"{_SHEET_NS}sheet")]
    if not sheets:
        raise OfficeDocumentCorruptError("workbook declares no sheets")
    rels = _rel_targets(archive, "xl/_rels/workbook.xml.rels")
    for sheet in sheets:
        rel_id = sheet.get(f"{_OFFICE_REL_NS}id") or ""
        target = rels.get(rel_id)
        if not target:
            raise OfficeDocumentCorruptError("workbook sheet has no relationship target")
        part = target.lstrip("/")
        if not part.startswith("xl/"):
            part = f"xl/{part}"
        if part not in names:
            raise OfficeDocumentCorruptError(f"worksheet part {part} is missing")
        # The incident's "empty bodies" mode: a correctly finalized zip whose sheet
        # bodies are zero-length. Existence alone does not prove a sheet survived.
        if _part_size(archive, part) == 0:
            raise OfficeDocumentCorruptError(f"worksheet part {part} is empty")


_OFFICE_DOCUMENT_REL_TYPE = "officeDocument"


def _validate_main_parts(archive: ZipFile, names: set[str], extension: str) -> None:
    """Main content parts must exist, be non-empty and (within budget) parse as XML.

    The incident's worst corruption mode was a structurally valid zip whose content
    parts were empty or malformed — existence checks alone accept such payloads.
    """
    for part in _OOXML_MAIN_PARTS.get(extension, ()):
        if part not in names:
            raise OfficeDocumentCorruptError(f"required document part {part} is missing")
        size = _part_size(archive, part)
        if size == 0:
            raise OfficeDocumentCorruptError(f"required document part {part} is empty")
        # .rels companions are small and always parsed; content parts are parsed
        # within the content budget — beyond it the non-empty check is the guarantee.
        if part.endswith(".rels"):
            _parse_xml_part(archive, part)
        elif size <= _CONTENT_PARSE_BUDGET:
            _parse_xml_part(archive, part, budget=_CONTENT_PARSE_BUDGET)


def _validate_entry_point(archive: ZipFile, extension: str) -> None:
    """The package entry point (_rels/.rels) must reference the main document part.

    A zip with an empty or wrong root relationship opens as broken in every consumer,
    so the officeDocument relationship must exist and resolve to the expected part.
    """
    main_parts = _OOXML_MAIN_PARTS.get(extension)
    if not main_parts:
        return
    main_part = main_parts[0]
    root_rels = _parse_xml_part(archive, "_rels/.rels")
    for rel in root_rels.iter(f"{_REL_NS}Relationship"):
        rel_type = rel.get("Type") or ""
        if not rel_type.endswith("/officeDocument"):
            continue
        target = (rel.get("Target") or "").lstrip("/")
        if target == main_part:
            return
    raise OfficeDocumentCorruptError("package entry point does not reference the main document part")


def _validate_ooxml(archive: ZipFile, names: set[str], extension: str) -> None:
    for required in _PACKAGE_REQUIRED:
        if required not in names:
            raise OfficeDocumentCorruptError(f"required package part {required} is missing")
    if _part_size(archive, "[Content_Types].xml") == 0:
        raise OfficeDocumentCorruptError("[Content_Types].xml is empty")
    # The content-type manifest is small by design and load-bearing for every consumer.
    _parse_xml_part(archive, "[Content_Types].xml")
    _validate_main_parts(archive, names, extension)
    _validate_entry_point(archive, extension)
    if extension in (".xlsx", ".xlsm", ".xltx", ".xltm"):
        _validate_workbook(archive, names)


def _validate_odf(archive: ZipFile, names: set[str]) -> None:
    for required in _ODF_REQUIRED:
        if required not in names:
            raise OfficeDocumentCorruptError(f"required ODF part {required} is missing")
    mimetype = archive.read("mimetype")[:64].decode("ascii", errors="replace")
    if not mimetype.startswith("application/vnd.oasis.opendocument"):
        raise OfficeDocumentCorruptError("ODF mimetype entry is invalid")


def validate_office_document(path: Path, *, file_name: str) -> str:
    """Validate the structural integrity of a saved office document.

    Returns the detected container kind (``ooxml``, ``odf``, ``flat``). Raises
    :class:`OfficeDocumentCorruptError` for any payload that could not be produced by a
    healthy conversion. Flat formats (csv/txt/unknown) are accepted as-is because they
    have no container structure to verify.
    """
    extension = Path(file_name or "").suffix.lower()
    if extension not in _ZIP_FORMATS:
        return "flat"
    try:
        size = path.stat().st_size
    except OSError as exc:
        raise OfficeDocumentCorruptError("saved payload is unreadable") from exc
    if size < 100:
        raise OfficeDocumentCorruptError("saved payload is too small to be a document")
    try:
        with path.open("rb") as handle:
            magic = handle.read(4)
    except OSError as exc:
        raise OfficeDocumentCorruptError("saved payload is unreadable") from exc
    if not magic.startswith(b"PK") or not is_zipfile(path):
        raise OfficeDocumentCorruptError("saved payload is not a ZIP container")
    try:
        with ZipFile(path) as archive:
            names_list = _check_entries(archive)
            corrupt_entry = archive.testzip()
            if corrupt_entry is not None:
                raise OfficeDocumentCorruptError(f"CRC check failed for entry {corrupt_entry}")
            names = set(names_list)
            if extension in (".odt", ".ods", ".odp", ".odg"):
                _validate_odf(archive, names)
                return "odf"
            _validate_ooxml(archive, names, extension)
            return "ooxml"
    except BadZipFile as exc:
        raise OfficeDocumentCorruptError("saved payload is a damaged ZIP archive") from exc


def validate_or_raise(path: Path, *, file_name: str, file_id: str) -> str:
    """Validate and log rejections with the correlation identifiers used across the office pipeline."""
    try:
        return validate_office_document(path, file_name=file_name)
    except OfficeDocumentCorruptError as exc:
        logger.warning("office.save_rejected_corrupt file_id=%s reason=%s", file_id, exc)
        raise
