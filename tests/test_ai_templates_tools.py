"""Boundary tests for the corporate template catalog tools (templates.*).

The tools are a read-only facade over KB template articles: intent search,
catalog listing and template detail with slot/fill-support metadata. No LLM
calls, no SMB share access, no attachment bytes in tool results.
"""
from __future__ import annotations

import importlib
import io
import json
import sys
import zipfile
from pathlib import Path

import pytest

_ROOT = Path(__file__).resolve().parents[1]
for _p in (str(_ROOT), str(_ROOT / "WEB-itinvent")):
    if _p not in sys.path:
        sys.path.insert(0, _p)

context_module = importlib.import_module("backend.ai_chat.tools.context")
templates_module = importlib.import_module("backend.ai_chat.tools.templates")
registry_module = importlib.import_module("backend.ai_chat.tools.registry")
permissions_module = importlib.import_module("backend.ai_chat.tool_permissions")
mcp_module = importlib.import_module("backend.assistant_gateway.mcp")
user_service_module = importlib.import_module("backend.services.user_service")
kb_service_module = importlib.import_module("backend.services.kb_service")


def _ctx(*, user_id: int = 7):
    return context_module.AiToolExecutionContext(
        bot_id="bot",
        bot_title="Ассистент",
        conversation_id="conv-1",
        run_id="run-1",
        user_id=user_id,
        user_payload={
            "id": user_id,
            "role": "viewer",
            "username": "ivanov_ii",
            "use_custom_permissions": True,
            "custom_permissions": ["kb.read"],
        },
        effective_database_id="ITINVENT",
        enabled_tools=[],
        tool_settings={"multi_db_mode": "single", "allowed_databases": []},
    )


def _article(
    article_id: str,
    title: str,
    *,
    file_name: str = "blank.docx",
    category: str = "forms",
    article_type: str = "runbook",
    status: str = "published",
    visibility: str = "global",
    attachment_id: str = "att-1",
    summary: str = "",
    tags: list[str] | None = None,
) -> dict:
    return {
        "id": article_id,
        "title": title,
        "category": category,
        "article_type": article_type,
        "status": status,
        "summary": summary or title,
        "tags": list(tags or []),
        "visibility_scope": visibility,
        "updated_at": "2026-09-21T17:27:03+00:00",
        "primary_attachment_id": None,
        "content": {"overview": summary or title},
        "attachments": [
            {
                "id": attachment_id,
                "file_name": file_name,
                "content_type": "application/octet-stream",
                "size": 1024,
                "storage_name": f"{attachment_id}_{file_name}",
            }
        ],
    }


def _catalog() -> list[dict]:
    return [
        _article(
            "art-remote",
            "Заявление на дистанционную работу",
            file_name="Zayavlenie-na-distantsionnuyu-rabotu.pdf",
        ),
        _article(
            "art-vacation",
            "Заявление на ежегодный оплачиваемый отпуск",
            file_name="otpusk.pdf",
        ),
        _article(
            "art-memo",
            "Шаблон служебной записки ООО",
            file_name="memo.docx",
            article_type="template",
            category="forms",
        ),
        _article(
            "art-hidden",
            "Заявление секретного отдела",
            file_name="secret.docx",
            visibility="private",
        ),
    ]


@pytest.fixture
def kb(monkeypatch):
    """Canned KB catalog honoring the real visibility rule for private articles.

    The visibility filtering itself stays inside the kb_service seam (the fake
    applies the same owner/global rule), so what is tested here is that the
    tools always pass the calling user through and never leak hidden rows.
    """
    rows = _catalog()

    def _visible(row, user) -> bool:
        if str(row.get("visibility_scope") or "") == "private":
            owner = row.get("owner_user_id")
            return owner is not None and int(owner) == int((user or {}).get("id") or 0)
        return True

    def fake_list_articles(*, q="", category="", article_type="", status="", tags=None, limit=100, offset=0, current_user=None):
        filtered = []
        for row in rows:
            if category and row.get("category") != category:
                continue
            if article_type and row.get("article_type") != article_type:
                continue
            if status and row.get("status") != status:
                continue
            if current_user is not None and not _visible(row, current_user):
                continue
            filtered.append(dict(row))
        return {"items": filtered, "total": len(filtered), "limit": limit, "offset": 0}

    def fake_get_article(article_id, *, current_user=None):
        for row in rows:
            if row["id"] == article_id:
                if current_user is not None and not _visible(row, current_user):
                    return None
                return dict(row)
        return None

    monkeypatch.setattr(kb_service_module.kb_service, "list_articles", fake_list_articles)
    monkeypatch.setattr(kb_service_module.kb_service, "get_article", fake_get_article)
    monkeypatch.setattr(
        user_service_module.user_service,
        "get_by_id",
        lambda uid: {"id": int(uid), "username": "ivanov_ii", "role": "viewer"},
    )
    return rows


def _write_docx_with_slots(path: Path) -> None:
    document_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        "<w:body>"
        "<w:p><w:r><w:t>Заявление от {{EmployeeName}}</w:t></w:r></w:p>"
        "<w:p><w:r><w:t>Период с {{DateFrom}} по {{DateTo}}</w:t></w:r></w:p>"
        '<w:sdt><w:sdtPr><w:tag w:val="ReasonCode"/></w:sdtPr>'
        "<w:sdtContent><w:p><w:r><w:t>причина</w:t></w:r></w:p></w:sdtContent>"
        "</w:sdt>"
        "</w:body></w:document>"
    )
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("[Content_Types].xml", '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>')
        archive.writestr("word/document.xml", document_xml)


# ---------- registration / classification / RBAC wiring ----------


def test_templates_tools_registered_and_classified_read():
    for tool_id in ("templates.list", "templates.search", "templates.get"):
        tool = registry_module.ai_tool_registry.get(tool_id)
        assert tool is not None, tool_id
        assert context_module.tool_effect(tool_id) == context_module.TOOL_EFFECT_READ


def test_templates_tools_require_kb_read_permission():
    for tool_id in ("templates.list", "templates.search", "templates.get"):
        assert permissions_module.tool_required_permissions(tool_id) == ["kb.read"]


def test_templates_tools_exposed_through_mcp_with_wire_names():
    exposed = list(mcp_module.MCP_EXPOSED_TOOL_IDS)
    for tool_id in ("templates.list", "templates.search", "templates.get"):
        assert tool_id in exposed
        wire = mcp_module.mcp_tool_name(tool_id)
        assert wire.startswith("hub_templates_")
        assert mcp_module._resolve_mcp_tool_name(wire) == tool_id
        assert mcp_module._mcp_effect_exposable(tool_id)


# ---------- templates.search ----------


def test_search_finds_remote_work_template_by_colloquial_intent(kb):
    tool = templates_module.TemplatesSearchTool()
    for query in ("хочу удаленку", "как получить удалёнку", "дистанционная работа", "remote work"):
        args = tool.validate_args({"query": query})
        result = tool.execute(context=_ctx(), args=args)
        assert result.ok, query
        ids = [item["article_id"] for item in result.data["items"]]
        assert "art-remote" in ids, (query, ids)
        assert "remote_work" in result.data["intents"] or query == "дистанционная работа"


def test_search_ranks_title_match_first(kb):
    tool = templates_module.TemplatesSearchTool()
    result = tool.execute(context=_ctx(), args=tool.validate_args({"query": "оплачиваемый отпуск"}))
    assert result.ok
    assert result.data["items"][0]["article_id"] == "art-vacation"


def test_search_never_returns_hidden_articles(kb):
    tool = templates_module.TemplatesSearchTool()
    result = tool.execute(context=_ctx(), args=tool.validate_args({"query": "заявление секретного отдела"}))
    assert result.ok
    ids = [item["article_id"] for item in result.data["items"]]
    assert "art-hidden" not in ids


def test_search_output_carries_no_paths_or_bytes(kb):
    tool = templates_module.TemplatesSearchTool()
    result = tool.execute(context=_ctx(), args=tool.validate_args({"query": "заявление"}))
    payload = json.dumps(result.to_payload(), ensure_ascii=False)
    assert "storage_name" not in payload
    assert "kb_attachments" not in payload
    # No Windows/UNC path separators anywhere in the projection: card fields are
    # titles, ids, file names and metadata only.
    assert "\\" not in payload


def test_search_empty_result_is_honest(kb):
    tool = templates_module.TemplatesSearchTool()
    result = tool.execute(context=_ctx(), args=tool.validate_args({"query": "ксерокопия паспорта кота"}))
    assert result.ok
    assert result.data["count"] == 0
    assert result.data["items"] == []


# ---------- templates.list ----------


def test_list_returns_visible_catalog_only(kb):
    tool = templates_module.TemplatesListTool()
    result = tool.execute(context=_ctx(), args=tool.validate_args({}))
    assert result.ok
    ids = [item["article_id"] for item in result.data["items"]]
    assert "art-remote" in ids
    assert "art-memo" in ids
    assert "art-hidden" not in ids
    assert result.data["truncated"] is False


def test_list_limit_is_bounded(kb):
    tool = templates_module.TemplatesListTool()
    result = tool.execute(context=_ctx(), args=tool.validate_args({"limit": 1}))
    assert result.ok
    assert result.data["count"] == 1
    assert result.data["total"] == 3
    assert result.data["truncated"] is True
    with pytest.raises(Exception):
        tool.validate_args({"limit": 0})
    with pytest.raises(Exception):
        tool.validate_args({"limit": 500})


# ---------- templates.get ----------


def _attach_file(monkeypatch, path: Path):
    def fake_get_attachment(*, article_id, attachment_id, current_user):
        assert current_user["id"] == 7
        return {
            "id": attachment_id,
            "file_name": path.name,
            "content_type": "application/octet-stream",
            "size": path.stat().st_size,
            "storage_name": path.name,
            "path": str(path),
        }

    monkeypatch.setattr(kb_service_module.kb_service, "get_attachment", fake_get_attachment)


@pytest.mark.parametrize("missing", [None, {}])
def test_get_missing_attachment_keeps_catalog_card_but_flags_unavailable_preview(kb, monkeypatch, missing):
    monkeypatch.setattr(kb_service_module.kb_service, "get_attachment", lambda **kwargs: missing)
    tool = templates_module.TemplatesGetTool()
    result = tool.execute(context=_ctx(), args=tool.validate_args({"article_id": "art-memo"}))
    assert result.ok and result.data["article_id"] == "art-memo"
    assert result.data["text_preview"] is None
    assert result.data["preview_error"] is True
    assert result.data["fill_support"] == templates_module.FILL_SUPPORT_UNSUPPORTED


def test_get_extracts_slots_from_marked_up_docx(kb, monkeypatch, tmp_path):
    docx = tmp_path / "memo.docx"
    _write_docx_with_slots(docx)
    _attach_file(monkeypatch, docx)

    tool = templates_module.TemplatesGetTool()
    result = tool.execute(context=_ctx(), args=tool.validate_args({"article_id": "art-memo"}))
    assert result.ok, result.error
    names = {slot["name"] for slot in result.data["slots"]}
    assert "EmployeeName" in names
    assert "DateFrom" in names
    assert "DateTo" in names
    kinds = {slot["name"]: slot["kind"] for slot in result.data["slots"]}
    assert kinds["ReasonCode"] == "content_control"
    assert result.data["fill_support"] == templates_module.FILL_SUPPORT_TEMPLATE_SLOTS
    # The detail view must not leak storage internals or raw bytes.
    payload = json.dumps(result.to_payload(), ensure_ascii=False)
    assert "storage_name" not in payload
    assert str(tmp_path) not in payload


def test_get_pdf_template_is_print_only(kb, monkeypatch, tmp_path):
    pdf = tmp_path / "Zayavlenie-na-distantsionnuyu-rabotu.pdf"
    pdf.write_bytes(b"%PDF-1.5\n%flat-form-no-fields\n")
    _attach_file(monkeypatch, pdf)

    tool = templates_module.TemplatesGetTool()
    result = tool.execute(context=_ctx(), args=tool.validate_args({"article_id": "art-remote"}))
    assert result.ok, result.error
    assert result.data["fill_support"] == templates_module.FILL_SUPPORT_PRINT_ONLY
    assert result.data["slots"] == []
    assert result.data["format"] == "pdf"


def test_get_legacy_doc_is_convert_first(kb, monkeypatch, tmp_path):
    doc = tmp_path / "memo.docx"
    doc.write_bytes(b"\xd0\xcf\x11\xe0 legacy")
    _attach_file(monkeypatch, doc)
    # Repoint the catalog row at a legacy .doc attachment.
    rows = kb
    for row in rows:
        if row["id"] == "art-memo":
            row["attachments"][0]["file_name"] = "memo.doc"

    tool = templates_module.TemplatesGetTool()
    result = tool.execute(context=_ctx(), args=tool.validate_args({"article_id": "art-memo"}))
    assert result.ok, result.error
    assert result.data["fill_support"] == templates_module.FILL_SUPPORT_CONVERT_FIRST


def test_get_corrupt_docx_degrades_without_exception(kb, monkeypatch, tmp_path):
    corrupt = tmp_path / "memo.docx"
    corrupt.write_bytes(b"PK\x03\x04 truncated garbage not a real zip at all")
    _attach_file(monkeypatch, corrupt)

    tool = templates_module.TemplatesGetTool()
    result = tool.execute(context=_ctx(), args=tool.validate_args({"article_id": "art-memo"}))
    assert result.ok, result.error
    assert result.data["slots"] == []
    assert result.data["fill_support"] == templates_module.FILL_SUPPORT_UNSUPPORTED
    assert result.data["preview_error"] is True


@pytest.mark.parametrize("body, expected", [
    ("<w:p><w:r><w:t>Отдел</w:t></w:r></w:p>", []),
    ("<w:p><w:r><w:t>{{Фа</w:t></w:r><w:r><w:t>милия}}</w:t></w:r></w:p>", ["Фамилия"]),
    ("<w:p><w:r><w:t>{{Фа</w:t></w:r></w:p><w:p><w:r><w:t>милия}}</w:t></w:r></w:p>", []),
    ("<w:p><w:r><w:t>{{Фамилия}}</w:t>", None),
])
def test_get_distinguishes_a_plain_form_from_incomplete_markup(kb, monkeypatch, tmp_path, body, expected):
    path = tmp_path / "memo.docx"
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr("[Content_Types].xml", '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>')
        archive.writestr("word/document.xml",
                         '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
                         f"<w:body>{body}</w:body></w:document>")
    _attach_file(monkeypatch, path)
    tool = templates_module.TemplatesGetTool()
    result = tool.execute(context=_ctx(), args=tool.validate_args({"article_id": "art-memo"}))
    assert result.ok
    assert [slot["name"] for slot in result.data["slots"]] == (expected or [])
    # Plain text placeholders are not confirmed scalar controls.
    assert result.data["fill_support"] == (
        templates_module.FILL_SUPPORT_UNSUPPORTED if expected is None else templates_module.FILL_SUPPORT_ANCHORED_EDIT
    )


def test_get_oversized_docx_is_not_scanned(kb, monkeypatch, tmp_path):
    big = tmp_path / "memo.docx"
    _write_docx_with_slots(big)
    monkeypatch.setattr(templates_module, "_SLOT_SCAN_MAX_FILE_BYTES", 16)
    _attach_file(monkeypatch, big)

    tool = templates_module.TemplatesGetTool()
    result = tool.execute(context=_ctx(), args=tool.validate_args({"article_id": "art-memo"}))
    assert result.ok, result.error
    assert result.data["slots"] == []
    assert result.data["fill_support"] == templates_module.FILL_SUPPORT_UNSUPPORTED
    assert result.data["preview_error"] is True


def test_get_hidden_article_is_not_found(kb, monkeypatch, tmp_path):
    docx = tmp_path / "memo.docx"
    _write_docx_with_slots(docx)
    _attach_file(monkeypatch, docx)
    tool = templates_module.TemplatesGetTool()
    result = tool.execute(context=_ctx(), args=tool.validate_args({"article_id": "art-hidden"}))
    assert not result.ok
    assert "not found" in (result.error or "").lower()


def test_get_unknown_article_is_error_not_exception(kb):
    tool = templates_module.TemplatesGetTool()
    result = tool.execute(context=_ctx(), args=tool.validate_args({"article_id": "no-such"}))
    assert not result.ok
    assert result.error


def test_get_text_preview_is_bounded(kb, monkeypatch, tmp_path):
    docx = tmp_path / "memo.docx"
    _write_docx_with_slots(docx)
    _attach_file(monkeypatch, docx)

    import backend.ai_chat.document_extractors as extractors

    monkeypatch.setattr(
        extractors,
        "extract_text_from_path",
        lambda *a, **kw: "x" * (templates_module.MAX_TEXT_PREVIEW_CHARS + 500),
    )
    tool = templates_module.TemplatesGetTool()
    result = tool.execute(context=_ctx(), args=tool.validate_args({"article_id": "art-memo"}))
    assert result.ok, result.error
    assert len(result.data["text_preview"]) == templates_module.MAX_TEXT_PREVIEW_CHARS
    assert result.data["preview_truncated"] is True


# ---------- intent matcher edge cases ----------


def test_intent_keys_cover_owner_scenario():
    assert "remote_work" in templates_module._intent_keys("хочу удаленку")
    assert "remote_work" in templates_module._intent_keys("как оформить удалённую работу")
    assert "remote_work" in templates_module._intent_keys("заявление на дистанционную работу")
    assert "vacation" in templates_module._intent_keys("отпуск за свой счёт")
    assert not templates_module._intent_keys("просто привет")
def test_list_paginates_stably_with_next_offset(kb):
    tool = templates_module.TemplatesListTool()
    first = tool.execute(context=_ctx(), args=tool.validate_args({"limit": 2}))
    assert first.ok
    assert first.data["count"] == 2
    assert first.data["total"] == 3
    assert first.data["offset"] == 0
    assert first.data["truncated"] is True
    assert first.data["next_offset"] == 2
    first_ids = [item["article_id"] for item in first.data["items"]]

    second = tool.execute(context=_ctx(), args=tool.validate_args({"limit": 2, "offset": first.data["next_offset"]}))
    assert second.ok
    assert second.data["count"] == 1
    assert second.data["total"] == 3
    assert second.data["truncated"] is False
    assert second.data["next_offset"] is None
    second_ids = [item["article_id"] for item in second.data["items"]]

    assert not set(first_ids) & set(second_ids)
    assert sorted(first_ids + second_ids) == sorted(["art-remote", "art-vacation", "art-memo"])

    beyond = tool.execute(context=_ctx(), args=tool.validate_args({"limit": 2, "offset": 3}))
    assert beyond.ok
    assert beyond.data["count"] == 0
    assert beyond.data["items"] == []
    assert beyond.data["truncated"] is False
    assert beyond.data["next_offset"] is None
