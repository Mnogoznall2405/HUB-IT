"""Exercise the ZIP/XML boundary, including parts not exposed by Document.paragraphs."""
from io import BytesIO
from zipfile import ZIP_DEFLATED, ZipFile

import pytest
from docx import Document
from docx.oxml.ns import qn
from lxml import etree as ET

from backend.ai_chat.template_docx import TemplateFillError, fill_docx

_MAIN = "word/document.xml"
_W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
_RUN = "<w:r><w:t>Образец</w:t></w:r>"


def _control(name="ФИО", *, properties="<w:text/>", content=_RUN):
    return ET.fromstring(
        f'<w:sdt xmlns:w="{_W}"><w:sdtPr><w:tag w:val="{name}"/>'
        f"{properties}</w:sdtPr><w:sdtContent>{content}</w:sdtContent></w:sdt>"
    )


def _save(doc):
    stream = BytesIO()
    doc.save(stream)
    return stream.getvalue()


def _template(*controls):
    doc = Document()
    paragraph = doc.add_paragraph("{{Подсказка}}")
    paragraph._p.extend(controls)
    return _save(doc)


def _unpack(data):
    with ZipFile(BytesIO(data)) as archive:
        return {name: archive.read(name) for name in archive.namelist()}


def _pack(parts):
    stream = BytesIO()
    with ZipFile(stream, "w", ZIP_DEFLATED) as archive:
        for name, data in parts.items():
            archive.writestr(name, data)
    return stream.getvalue()


def test_copy_fills_inline_block_cell_and_repeated_fields_without_rewriting_other_parts():
    doc = Document()
    p = doc.add_paragraph("{{Имя}}: ")
    p._p.append(_control(
        " Имя   сотрудника ", properties="<w:showingPlcHdr/><w:text/>",
        content=(
            '<w:r><w:rPr><w:b/></w:rPr><w:t>Введите</w:t><w:t/></w:r>'
            '<w:r><w:rPr><w:i/></w:rPr><w:t xml:space="preserve"> имя</w:t></w:r>'
        ),
    ))
    p.add_run(" конец")
    doc.add_table(1, 1).cell(0, 0).paragraphs[0]._p.append(_control("ИМЯ сотрудника"))
    section = doc.sections[0]
    section.header.paragraphs[0]._p.append(_control("Номер", content="<w:r><w:t/></w:r>"))
    section.footer._element.append(_control("номер", content=f"<w:p><w:pPr/>{_RUN}</w:p>"))
    source = _save(doc)
    before = _unpack(source)
    value = " Иванов <И.И.> & {{Номер}} "
    result = fill_docx(source, {"имя СОТРУДНИКА": value, " Номер ": "123"})
    after = _unpack(result)
    assert _unpack(source) == before
    assert before.keys() == after.keys()
    assert {key for key in after if before[key] != after[key]} == {
        _MAIN, "word/header1.xml", "word/footer1.xml",
    }
    assert Document(BytesIO(result)).paragraphs[0].text == "{{Имя}}:  конец"
    root = ET.fromstring(after[_MAIN])
    first, cell = root.iter(qn("w:sdt"))
    assert not list(root.iter(qn("w:showingPlcHdr")))
    assert first.find(".//" + qn("w:b")) is not None and first.find(".//" + qn("w:i")) is not None
    texts = list(first.iter(qn("w:t")))
    assert [t.text or "" for t in texts] == [value, "", ""]
    assert texts[0].get(qn("xml:space")) == texts[-1].get(qn("xml:space")) == "preserve"
    assert next(cell.iter(qn("w:t"))).text == value
    for name in ("word/header1.xml", "word/footer1.xml"):
        assert next(ET.fromstring(after[name]).iter(qn("w:t"))).text == "123"


def test_exact_keys_and_safe_errors():
    source = _template(_control(), _control("Адрес"), _control("Город"))
    with pytest.raises(TemplateFillError) as caught:
        fill_docx(source, {"ФИО": "секрет", "Лишнее": "другой секрет"})
    message = str(caught.value)
    assert all(name in message for name in ("Город", "Адрес", "Лишнее"))
    assert "секрет" not in message
    for keys in ({"ФИО": "секрет", "фио ": "секрет"}, {"C:\\секрет": "секрет"}):
        with pytest.raises(TemplateFillError) as caught:
            fill_docx(_template(_control()), keys)
        assert "секрет" not in str(caught.value)


@pytest.mark.parametrize("value", [None, 123, "", "  ", "я" * 2001, "а\nб", "а\r", "а\u2028б", "\0", "\ud800"])
def test_rejects_invalid_values(value):
    with pytest.raises(TemplateFillError):
        fill_docx(_template(_control()), {"ФИО": value})


def test_bounds_count_occurrences_not_just_distinct_names():
    key = "П" * 120
    value = "Я" * 2000
    controls = [_control(key) for _ in range(100)]
    result = fill_docx(_template(*controls), {key: value})
    root = ET.fromstring(_unpack(result)[_MAIN])
    assert [node.text for node in root.iter(qn("w:t"))][1:] == [value] * 100
    with pytest.raises(TemplateFillError):
        fill_docx(_template(*controls, _control(key)), {key: value})
    with pytest.raises(TemplateFillError):
        fill_docx(_template(_control(key + "П")), {key + "П": value})


@pytest.mark.parametrize("properties", [
    "", "<w:date/>", "<w:text/><w:dataBinding/>", "<w:text/><w:comboBox/>",
    '<w:lock w:val="sdtLocked"/><w:text/>', "<w:text/><w:text/>",
    '<w:text/><w:tag w:val="ФИО"/>',
])
def test_one_unsupported_control_rejects_whole_template(properties):
    source = _template(_control(), _control(properties=properties))
    with pytest.raises(TemplateFillError):
        fill_docx(source, {"ФИО": "Тест"})


@pytest.mark.parametrize("content", [
    "", "<w:r/>", f"<w:p>{_RUN}</w:p>" * 2, _RUN + "<w:sdt/>",
    _RUN + "<w:r><w:br/></w:r>", _RUN + "<w:r><w:instrText>PAGE</w:instrText></w:r>",
])
def test_ambiguous_content_is_not_flattened(content):
    with pytest.raises(TemplateFillError):
        fill_docx(_template(_control(content=content)), {"ФИО": "Тест"})


def test_hint_alone_blank_or_missing_tag_does_not_authorize_edit():
    untagged = _control()
    untagged[0].remove(untagged[0][0])
    for source in (_template(), _template(_control("  ")), _template(untagged)):
        with pytest.raises(TemplateFillError):
            fill_docx(source, {"Подсказка": "Тест"})


def test_existing_page_field_is_untouched_but_a_control_inside_a_field_is_ambiguous():
    doc = Document()
    p = doc.add_paragraph()._p
    p.append(ET.fromstring(
        f'<w:fldSimple xmlns:w="{_W}" w:instr="PAGE"><w:r><w:t>7</w:t></w:r></w:fldSimple>'
    ))
    p.append(_control())
    result = fill_docx(_save(doc), {"ФИО": "Тест"})
    page = next(ET.fromstring(_unpack(result)[_MAIN]).iter(qn("w:fldSimple")))
    assert page.get(qn("w:instr")) == "PAGE" and next(page.iter(qn("w:t"))).text == "7"
    p.insert(1, ET.fromstring(f'<w:r xmlns:w="{_W}"><w:fldChar w:fldCharType="begin"/></w:r>'))
    p.append(ET.fromstring(f'<w:r xmlns:w="{_W}"><w:fldChar w:fldCharType="end"/></w:r>'))
    with pytest.raises(TemplateFillError):
        fill_docx(_save(doc), {"ФИО": "Тест"})


@pytest.mark.parametrize(("part", "data"), [
    ("word/vbaProject.bin", b"macro"),
    ("_xmlsignatures/sig1.xml", b"<signature/>"),
    ("../outside.xml", b"<x/>"),
    ("word/Document.xml", b"<x/>"),
    ("word/settings.xml", b"<!DOCTYPE x><x/>"),
    ("word/settings.xml", b"<broken>"),
    ("word/settings.xml", b" " * (8 * 1024 * 1024) + b"<x/>"),
    ("[Content_Types].xml", b"<Types/>"),
    ("_rels/.rels", b"<Relationships/>"),
])
def test_rejects_unsafe_or_broken_package_without_exposing_details(part, data):
    parts = _unpack(_template(_control()))
    parts[part] = data
    with pytest.raises(TemplateFillError) as caught:
        fill_docx(_pack(parts), {"ФИО": "секрет"})
    assert part not in str(caught.value) and "секрет" not in str(caught.value)


def test_rejects_external_relationship_in_an_untouched_part_and_bad_zip():
    doc = Document()
    doc.add_paragraph()._p.append(_control())
    doc.sections[0].header.part.relate_to("https://example.invalid", "hyperlink", is_external=True)
    source = _save(doc)
    for data in (source, source[:-8], b"not a zip"):
        with pytest.raises(TemplateFillError) as caught:
            fill_docx(data, {"ФИО": "Тест"})
        assert "example.invalid" not in str(caught.value)


@pytest.mark.parametrize(("part", "original", "replacement"), [
    ("[Content_Types].xml", b"wordprocessingml.document.main+xml", b"wordprocessingml.document.macroEnabled.main+xml"),
    ("_rels/.rels", b"metadata/thumbnail", b"digital-signature/origin"),
    ("_rels/.rels", b'Id="rId2"', b'Id="rId1"'),
    ("_rels/.rels", b'Target="word/document.xml"', b'Target="word/absent.xml"'),
    (_MAIN, b"<w:p>", b"<w:p><w:r><w:instrText>HYPER</w:instrText><w:instrText>LINK </w:instrText></w:r>"),
])
def test_rejects_changed_manifest_or_links(part, original, replacement):
    parts = _unpack(_template(_control()))
    assert original in parts[part]
    parts[part] = parts[part].replace(original, replacement, 1)
    with pytest.raises(TemplateFillError):
        fill_docx(_pack(parts), {"ФИО": "Тест"})
