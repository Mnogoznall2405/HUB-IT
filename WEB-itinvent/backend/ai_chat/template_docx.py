"""Fill explicitly tagged, plain-text Word controls in a new in-memory package."""
from __future__ import annotations

import posixpath
import re
import struct
from io import BytesIO
from typing import NamedTuple
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile

from lxml import etree as ET

_W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
_W15 = "{http://schemas.microsoft.com/office/word/2012/wordml}"
_CT = "{http://schemas.openxmlformats.org/package/2006/content-types}"
_REL = "{http://schemas.openxmlformats.org/package/2006/relationships}"
_OFFICE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/"
_WORD_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml."
_TYPES = "[Content_Types].xml"
_MAIN = "word/document.xml"
_STORY = re.compile(r"word/(document|header[0-9]*|footer[0-9]*)\.xml")
_ACTIVE = re.compile(r"macroenabled|vbaproject|vbadata|activex|oleobject|digital-signature|_xmlsignatures|afchunk", re.I)
_LINK_FIELD = re.compile(r"\b(?:DDE(?:AUTO)?|INCLUDE(?:TEXT|PICTURE)|HYPERLINK|LINK|DATABASE|RD)\b", re.I)
PLACEHOLDER_RE = re.compile(r"\{\{([A-Za-zА-Яа-яЁё0-9_.\- ]{1,80})\}\}")
_MIB = 1024 * 1024
_BAD_DOC = "Шаблон повреждён или не поддерживается. Нужен обычный DOCX без макросов, подписи и внешних ссылок."
_BAD_FIELD = "Поддерживаются только незаблокированные текстовые поля Word с тегом и одним абзацем."


class TemplateFillError(ValueError):
    """A user-facing failure, never containing a field value or parser diagnostic."""


class MissingTemplateFields(TemplateFillError):
    """All supplied keys are valid; a subsequent reply may complete the request."""


class _Field(NamedTuple):
    path: str
    name: str
    props: ET._Element
    texts: list[ET._Element]


def _check(condition, message: str = _BAD_DOC) -> None:
    if not condition:
        raise TemplateFillError(message)


def _name(raw: str) -> str:
    error = "Укажите корректные непустые имена полей длиной до 120 символов."
    _check(isinstance(raw, str) and len(raw) <= 120, error)
    name = " ".join(raw.split())
    _check(name and name.isprintable() and not re.search(r'[\\/:<>]', name), error)
    return name


def _match(fields: list[_Field], values: dict[str, str]) -> dict[str, str]:
    _check(isinstance(values, dict) and len(values) <= 100, "Передайте не более 100 полей.")
    expected = {field.name.casefold(): field.name for field in fields}
    supplied = {}
    for raw, value in values.items():
        name = _name(raw)
        key = name.casefold()
        _check(key not in supplied, "Одно поле передано несколько раз. Уточните имена.")
        supplied[key] = (name, value)
    missing = [name for key, name in expected.items() if key not in supplied]
    unknown = [name for key, (name, _) in supplied.items() if key not in expected]
    errors = []
    if missing:
        errors.append("Не заполнены поля: " + ", ".join(missing))
    if unknown:
        errors.append("Неизвестные поля: " + ", ".join(unknown))
    if unknown:
        raise TemplateFillError(". ".join(errors) + ".")
    result = {}
    for key, (_, value) in supplied.items():
        _check(
            isinstance(value, str) and len(value) <= 2000 and value.strip()
            and not re.search(r"[\x00-\x1f\x7f-\x9f\u2028\u2029\ud800-\udfff\ufffe\uffff]", value),
            "Заполните каждое поле одной непустой строкой до 2000 символов.",
        )
        result[key] = value
    if missing:
        raise MissingTemplateFields(errors[0] + ".")
    return result


def _unpack(source: bytes) -> dict[str, bytes]:
    _check(isinstance(source, bytes) and 22 <= len(source) <= 32 * _MIB)
    # Bound the central directory before ZipFile allocates one object per entry.
    end = source.rfind(b"PK\x05\x06", -65557)
    _check(source.startswith(b"PK\x03\x04") and end >= 0)
    disk, start, count, total, size, offset, comment = struct.unpack_from("<4H2IH", source, end + 4)
    _check(disk == start == 0 and 0 < count == total <= 512 and size <= _MIB)
    _check(end + 22 + comment == len(source) and offset + size == end)
    parts = {}
    seen = set()
    remaining = 16 * _MIB
    with ZipFile(BytesIO(source)) as archive:
        _check(len(archive.infolist()) == total)
        for entry in archive.infolist():
            name = entry.filename
            key = name.casefold()
            _check(name == entry.orig_filename and key not in seen and len(name) <= 512)
            _check(not re.search(r"[\\:%?#\x00-\x1f]", name) and all(
                segment and not segment.endswith((".", " ")) for segment in name.split("/")
            ))
            _check(not _ACTIVE.search(name) and not key.endswith(".bin"))
            _check(entry.compress_type in (ZIP_STORED, ZIP_DEFLATED) and not entry.flag_bits & 1)
            _check(entry.file_size <= min(remaining, 8 * _MIB))
            parts[name] = archive.read(entry)  # CRC and local header checks, never extract.
            _check(len(parts[name]) == entry.file_size)
            remaining -= entry.file_size
            seen.add(key)
    return parts


def _xml(data: bytes) -> ET._Element:
    _check(b"\0" not in data and b"<!DOCTYPE" not in data and data.count(b"<") <= 250_000)
    parser = ET.XMLParser(resolve_entities=False, load_dtd=False, no_network=True, huge_tree=False)
    root = ET.fromstring(data, parser)
    _check(not root.getroottree().docinfo.doctype)
    return root


def _content_types(parts: dict[str, bytes]) -> dict[str, str]:
    root = _xml(parts[_TYPES])
    _check(root.tag == _CT + "Types")
    defaults, overrides = {}, {}
    for item in root:
        mime = item.get("ContentType", "")
        _check(mime and not _ACTIVE.search(mime))
        if item.tag == _CT + "Default":
            ext = item.get("Extension", "").lower()
            _check(ext and ext not in defaults)
            defaults[ext] = mime
        else:
            path = item.get("PartName", "")
            _check(item.tag == _CT + "Override" and path.startswith("/"))
            _check(path[1:] in parts and path[1:] not in overrides)
            overrides[path[1:]] = mime
    return {
        path: overrides.get(path) or defaults[path.rsplit(".", 1)[-1].lower()]
        for path in parts if path != _TYPES
    }


def _relationships(path: str, root: ET._Element, parts: dict[str, bytes]) -> dict[str, tuple[str, str]]:
    _check(root.tag == _REL + "Relationships")
    folder, filename = posixpath.split(path)
    base, rels = posixpath.split(folder)
    _check(rels == "_rels" and (path == "_rels/.rels" or posixpath.join(base, filename[:-5]) in parts))
    links = {}
    for item in root:
        rid, kind, target = (item.get(key, "") for key in ("Id", "Type", "Target"))
        _check(item.tag == _REL + "Relationship" and rid and rid not in links)
        _check(kind and not _ACTIVE.search(kind) and item.get("TargetMode", "Internal") == "Internal")
        _check(target and not re.search(r"[\\:%?#]|//", target))
        dest = posixpath.normpath(posixpath.join(base, target)).removeprefix("/")
        _check(dest in parts)
        links[rid] = (kind, dest)
    return links


def _stories(parts: dict[str, bytes]) -> dict[str, ET._Element]:
    types = _content_types(parts)
    _check(types[_MAIN] == _WORD_TYPE + "document.main+xml")
    _check(list(types.values()).count(types[_MAIN]) == 1)
    stories, links = {}, {}
    for path, mime in types.items():
        if path.lower().endswith(".rels"):
            _check(mime == "application/vnd.openxmlformats-package.relationships+xml")
            links[path] = _relationships(path, _xml(parts[path]), parts)
        elif path.lower().endswith(".xml") or mime.lower().endswith("xml"):
            root = _xml(parts[path])
            # Field instructions can refer to external files without a .rels entry,
            # and Word can split the instruction itself across formatting runs.
            instructions = "".join(
                item.text or "" if item.tag == _W + "instrText" else "\n"
                for item in root.iter(_W + "fldChar", _W + "instrText")
            )
            _check(not _LINK_FIELD.search(instructions))
            for item in root.iter(_W + "fldSimple"):
                _check(not _LINK_FIELD.search(item.get(_W + "instr", "")))
            if not _STORY.fullmatch(path):
                _check(next(root.iter(_W + "sdt"), None) is None, _BAD_FIELD)
                continue
            if path == _MAIN:
                _check(root.tag == _W + "document" and len(root.findall(_W + "body")) == 1)
            else:
                kind = "header" if path.startswith("word/header") else "footer"
                _check(root.tag == _W + ("hdr" if kind == "header" else "ftr"))
                _check(mime == _WORD_TYPE + kind + "+xml")
            stories[path] = root
    main_targets = [dest for kind, dest in links["_rels/.rels"].values() if kind == _OFFICE + "officeDocument"]
    _check(main_targets == [_MAIN])
    referenced = {_MAIN}
    for kind in ("header", "footer"):
        for ref in stories[_MAIN].iter(_W + kind + "Reference"):
            rid = ref.get("{" + _OFFICE.rstrip("/") + "}id")
            rel, path = links["word/_rels/document.xml.rels"][rid]
            _check(rel == _OFFICE + kind and path.startswith("word/" + kind))
            referenced.add(path)
    _check(referenced == stories.keys())
    return stories


def _one(parent: ET._Element, tag: str) -> ET._Element:
    nodes = parent.findall(_W + tag)
    _check(len(nodes) == 1, _BAD_FIELD)
    return nodes[0]


_PROPERTIES = {_W + tag for tag in (
    "rPr", "alias", "id", "placeholder", "showingPlcHdr", "tag", "text", "lock", "temporary",
)} | {_W15 + "appearance", _W15 + "color"}
_CONTAINERS = {_W + tag for tag in ("document", "body", "tbl", "tr", "tc", "p", "hdr", "ftr")}


def _control(path: str, sdt: ET._Element) -> _Field:
    props = _one(sdt, "sdtPr")
    content = _one(sdt, "sdtContent")
    _check(len(sdt) == 2 or (len(sdt) == 3 and sdt.find(_W + "sdtEndPr") is not None), _BAD_FIELD)
    tags = {child.tag for child in props}
    _check(len(tags) == len(props) and tags <= _PROPERTIES, _BAD_FIELD)
    lock = props.find(_W + "lock")
    _check(lock is None or lock.get(_W + "val") == "unlocked", _BAD_FIELD)
    _check(_one(props, "text").get(_W + "multiLine", "0") in ("0", "false", "off"), _BAD_FIELD)
    name = _name(_one(props, "tag").get(_W + "val", ""))

    parent = sdt.getparent()
    if parent.tag == _W + "p":
        parent = parent.getparent()
        container = content
    else:
        _check(len(content) == 1, _BAD_FIELD)
        container = _one(content, "p")
    _check(parent.tag in {_W + "body", _W + "tc", _W + "hdr", _W + "ftr"}, _BAD_FIELD)
    texts = []
    for run in container:
        if container is not content and run.tag == _W + "pPr":
            continue
        _check(run.tag == _W + "r", _BAD_FIELD)
        for child in run:
            if child.tag == _W + "rPr":
                continue
            _check(child.tag == _W + "t" and not len(child), _BAD_FIELD)
            texts.append(child)
    _check(texts and texts == list(sdt.iter(_W + "t")), _BAD_FIELD)
    return _Field(path, name, props, texts)


def _fields(stories: dict[str, ET._Element]) -> list[_Field]:
    fields = []
    for path, root in stories.items():
        depth = 0
        for node in root.iter(_W + "fldChar", _W + "sdt"):
            if node.tag == _W + "fldChar":
                kind = node.get(_W + "fldCharType")
                depth += (kind == "begin") - (kind == "end")
                _check(depth >= 0)
                continue
            _check(not depth and all(parent.tag in _CONTAINERS for parent in node.iterancestors()), _BAD_FIELD)
            _check(len(fields) < 100, "Шаблон содержит больше 100 полей.")
            fields.append(_control(path, node))
        _check(not depth)
    _check(fields, "В шаблоне нет текстовых полей Word с тегами.")
    return fields


def _check_unmarked_slots(stories: dict[str, ET._Element], fields: list[_Field]) -> None:
    # Scan only the original static text. Word can split a hint across formatted
    # runs; field samples will be replaced and employee values are always literal.
    editable = {node for field in fields for node in field.texts}
    for root in stories.values():
        for paragraph in root.iter(_W + "p"):
            text = "".join("\n" if node in editable else node.text or "" for node in paragraph.iter(_W + "t"))
            hint = PLACEHOLDER_RE.search(text)
            if hint:
                raise TemplateFillError(
                    f"«{hint[1]}» — текстовая подсказка без тега Word. "
                    "Попросите владельца бланка заменить подсказки именованными полями."
                )


def fill_docx(source: bytes, values: dict[str, str], *, reject_unmarked_slots: bool = False) -> bytes:
    """Return a validated copy; leave all non-field parts byte-for-byte intact."""
    try:
        parts = _unpack(source)
        stories = _stories(parts)
        fields = _fields(stories)
        if reject_unmarked_slots:
            _check_unmarked_slots(stories, fields)
        matched = _match(fields, values)
        for field in fields:
            placeholder = field.props.find(_W + "showingPlcHdr")
            if placeholder is not None:
                field.props.remove(placeholder)
            # Keep the runs and use the formatting of the first visible text.
            target = next((text for text in field.texts if text.text), field.texts[0])
            for text in field.texts:
                text.text = matched[field.name.casefold()] if text is target else None
            target.set("{http://www.w3.org/XML/1998/namespace}space", "preserve")
        for path in {field.path for field in fields}:
            parts[path] = ET.tostring(stories[path], encoding="UTF-8", xml_declaration=True, standalone=True)

        output = BytesIO()
        with ZipFile(output, "w", ZIP_DEFLATED) as archive:
            for path, data in parts.items():
                archive.writestr(path, data)
        result = output.getvalue()
        copy = _unpack(result)
        _check(copy == parts)
        actual = _fields(_stories(copy))
        _check(len(actual) == len(fields))
        for original, saved in zip(fields, actual):
            _check((saved.path, saved.name) == (original.path, original.name))
            _check("".join(t.text or "" for t in saved.texts) == matched[original.name.casefold()])
        return result
    except TemplateFillError:
        raise
    except Exception:
        raise TemplateFillError(_BAD_DOC) from None
