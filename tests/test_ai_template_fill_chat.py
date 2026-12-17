"""Employee command -> real AI worker -> downloadable chat attachment, without LLM or live KB."""
import json
from hashlib import sha256
from io import BytesIO
from zipfile import ZipFile

import pytest
from docx import Document
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from lxml import etree
from sqlalchemy import select

from test_e2e_ai_draft_reliability import PERMISSIONS, actions, agent
from test_assistant_mcp_act_draft import _strip_viewer_baseline
from backend.ai_chat import service
from backend.appdb.db import app_session
from backend.appdb.models import AppAiBot, AppUser
from backend.chat.db import chat_session
from backend.chat.models import ChatMessage, ChatMessageAttachment


COMMAND = "Заполни бланк «Заявление на отпуск»"
VALUES = "ФИО: Мария Орлова\nОтдел: Учёт & аудит"


def _field(paragraph, tag):
    control = OxmlElement("w:sdt")
    props = OxmlElement("w:sdtPr")
    name = OxmlElement("w:tag")
    name.set(qn("w:val"), tag)
    props.extend([name, OxmlElement("w:text")])
    content = OxmlElement("w:sdtContent")
    run = paragraph.add_run("Введите текст")
    run.bold = True
    content.append(run._r)
    control.extend([props, content])
    paragraph._p.append(control)


@pytest.fixture
def form(agent, monkeypatch, tmp_path):
    _strip_viewer_baseline(monkeypatch, "kb.read")
    agent.chat._attachments_root = tmp_path / "local-chat"
    agent.chat._attachments_root.mkdir(exist_ok=True)
    with app_session(agent.url) as db:
        db.get(AppUser, 99).custom_permissions_json = json.dumps([*PERMISSIONS, "kb.read"])
        bot = db.get(AppAiBot, "agent")
        bot.allow_kb_document_delivery = bot.allow_generated_artifacts = True
        bot.enabled_tools_json = '["ai.files.create", "templates.get"]'
        bot.allowed_kb_scope_json = '["forms"]'
    doc = Document()
    doc.add_heading("Отпуск", 1)
    _field(doc.add_paragraph("Заявитель: "), "ФИО")
    _field(doc.add_table(rows=1, cols=1).cell(0, 0).paragraphs[0], "Отдел")
    root = tmp_path / "kb"
    (root / "leave").mkdir(parents=True)
    source = root / "leave" / "request.docx"
    doc.save(source)
    rows = [{
        "id": "leave", "title": "Заявление на отпуск", "category": "forms",
        "article_type": "template", "status": "published", "visibility": "global",
        "primary_attachment_id": "doc", "attachments": [{
            "id": "doc", "file_name": "Отпуск.docx", "storage_name": source.name, "size": source.stat().st_size,
        }],
    }]
    monkeypatch.setattr(service.kb_service, "_load_articles", lambda: rows)
    monkeypatch.setattr(service.kb_service, "_attachments_root", root)
    monkeypatch.setattr(service.ai_kb_retrieval_service, "retrieve_template_candidates", lambda **kwargs: [])
    return source, rows


def _no_delivery(agent):
    assert not agent.prompts and not actions(agent) and not agent.sent
    with chat_session() as db:
        assert not db.scalar(select(ChatMessageAttachment.id))


@pytest.mark.parametrize("instruction", [
    f"{COMMAND}\n{VALUES}",
    "Пожалуйста, заполни шаблон Заявление на отпуск: фио=Мария Орлова; Отдел=Учёт & аудит",
], ids=["multiline", "inline"])
def test_employee_downloads_a_separate_filled_copy(agent, form, instruction):
    source, _ = form
    original = source.read_bytes()
    result = agent.request(instruction)
    assert not agent.prompts and not actions(agent) and not agent.sent
    assert source.read_bytes() == original
    assert "Мария Орлова" not in json.dumps(result, ensure_ascii=False)
    file, = result["generated_files"]
    assert file["message_id"] == result["result_message_id"]
    assert file["file_name"].endswith(".docx") and file["file_name"] != "Отпуск.docx"
    response = agent.client.get(f"/api/v1/chat/messages/{file['message_id']}/attachments/{file['attachment_id']}/file")
    assert response.status_code == 200
    assert sha256(response.content).hexdigest() == file["sha256"]
    assert sha256(original).hexdigest() == file["source_sha256"]
    assert Document(BytesIO(response.content)).paragraphs[0].text == "Отпуск"
    with ZipFile(BytesIO(response.content)) as copy:
        xml = etree.fromstring(copy.read("word/document.xml"))
        assert [node.text for node in xml.iter(qn("w:t"))] == [
            "Отпуск", "Заявитель: ", "Мария Орлова", "Учёт & аудит",
        ]
    assert agent.svc.repair_result_deliveries() == 0
    with chat_session() as db:
        assert len(db.scalars(select(ChatMessageAttachment)).all()) == 1


@pytest.mark.parametrize(("title", "command"), [
    ("Заявление на отпуск", "Заполни заявление на отпуск"),
    ("Заявление: учебный отпуск", "Заполните, пожалуйста, бланк «Заявление: учебный отпуск»:"),
    ("Заявление на отпуск", "Прошу заполнить «Заявление на отпуск»"),
], ids=["direct-title", "quoted-colon", "quoted-title"])
def test_exact_form_title_without_catalog_jargon(agent, form, title, command):
    _, articles = form
    articles[0]["title"] = title
    result = agent.request(f"{command}\n{VALUES}")
    assert len(result["generated_files"]) == 1
    assert not agent.prompts and not actions(agent) and not agent.sent


def test_mixed_form_does_not_deliver_unresolved_hint_in_header(agent, form):
    source, _ = form
    doc = Document(source)
    heading = doc.sections[0].header.paragraphs[0]
    heading.add_run("Дата начала: {{Да")
    heading.add_run("та}}").bold = True
    doc.save(source)
    before = source.read_bytes()
    result = agent.request(f"{COMMAND}\n{VALUES}")
    assert "Дата" in result["answer_markdown"] and "тег" in result["answer_markdown"]
    assert source.read_bytes() == before
    _no_delivery(agent)


def test_literal_braces_in_employee_text_are_not_template_fields(agent, form):
    source, _ = form
    doc = Document(source)
    control = next(doc.paragraphs[1]._p.iter(qn("w:sdt")))
    next(control.iter(qn("w:t"))).text = "{{ФИО}}"
    doc.save(source)
    result = agent.request(f"{COMMAND}\n{VALUES} {{{{код}}}}")
    file, = result["generated_files"]
    response = agent.client.get(f"/api/v1/chat/messages/{file['message_id']}/attachments/{file['attachment_id']}/file")
    with ZipFile(BytesIO(response.content)) as copy:
        xml = copy.read("word/document.xml").decode()
        assert "{{код}}" in xml and "{{ФИО}}" not in xml


@pytest.mark.parametrize("text,expected", [
    (COMMAND, "ФИО"),
    (f"{COMMAND}\nФИО: Мария Орлова", "Отдел"),
    (f"{COMMAND}\n{VALUES}\nфио: Другой сотрудник", "повтор"),
    (f"{COMMAND}\n{VALUES}\nОтправь письмо в бухгалтерию", "поле"),
    (f"Заполни бланк «Командировка»\n{VALUES}", "не найден"),
], ids=["fields", "missing", "duplicate-field", "extra-action", "no-match"])
def test_clarification_creates_no_blank_or_invented_document(agent, form, text, expected):
    answer = agent.request(text)["answer_markdown"]
    _no_delivery(agent)
    assert expected.casefold() in answer.casefold()
    assert "Мария Орлова" not in answer


@pytest.mark.parametrize("reason", ["unpublished", "duplicate", "scope", "bad-scope", "disabled", "generation", "tool", "missing"])
def test_unavailable_or_ambiguous_form_is_not_replaced_by_another_file(agent, form, reason):
    _, rows = form
    if reason == "duplicate":
        rows.append({**rows[0], "id": "another"})
    elif reason == "unpublished":
        rows[0]["status"] = "draft"
    elif reason == "missing":
        rows[0]["attachments"][0]["storage_name"] = "missing.docx"
    else:
        with app_session(agent.url) as db:
            bot = db.get(AppAiBot, "agent")
            if reason == "scope":
                bot.allowed_kb_scope_json = '["other"]'
            elif reason == "bad-scope":
                bot.allowed_kb_scope_json = "null"
            elif reason == "disabled":
                bot.allow_kb_document_delivery = False
            elif reason == "tool":
                bot.enabled_tools_json = '["templates.get"]'
            else:
                bot.allow_generated_artifacts = False
    result = agent.request(f"{COMMAND}\n{VALUES}")
    assert result["answer_markdown"] and not result["generated_files"]
    _no_delivery(agent)


@pytest.mark.parametrize("change", ["bytes", "unpublish", "edited", "withdraw", "revoke"])
def test_changes_while_rendering_do_not_deliver_stale_bytes(agent, form, monkeypatch, change):
    source, rows = form
    render = service.fill_docx

    def render_then_change(*args, **kwargs):
        result = render(*args, **kwargs)
        if change == "bytes":
            source.write_bytes(source.read_bytes() + b"new revision")
        elif change == "unpublish":
            rows[0]["status"] = "draft"
        elif change == "edited":
            with chat_session() as db:
                db.scalar(select(ChatMessage).where(ChatMessage.sender_user_id == 99)).body = "Отмена"
        else:
            with app_session(agent.url) as db:
                if change == "revoke":
                    db.get(AppUser, 99).custom_permissions_json = json.dumps(PERMISSIONS)
                else:
                    db.get(AppAiBot, "agent").allow_kb_document_delivery = False
        return result

    monkeypatch.setattr(service, "fill_docx", render_then_change)
    result = agent.request(f"{COMMAND}\n{VALUES}")
    assert result["answer_markdown"] and not result["generated_files"]
    _no_delivery(agent)


@pytest.mark.parametrize("change", ["unpublish", "private", "primary", "revoke", "none"])
def test_original_is_only_delivered_while_still_available(agent, form, monkeypatch, change):
    source, rows = form
    candidate = {"article_id": "leave", "attachment_id": "doc", "title": rows[0]["title"], "category": "forms"}

    def withdraw(**kwargs):
        if change == "unpublish":
            rows[0]["status"] = "draft"
        elif change == "primary":
            rows[0]["attachments"].append({**rows[0]["attachments"][0], "id": "other"})
            rows[0]["primary_attachment_id"] = "other"
        elif change == "private":
            rows[0]["visibility_scope"] = "private"
            rows[0]["created_by"] = "someone-else"
        elif change == "revoke":
            with app_session(agent.url) as db:
                db.get(AppUser, 99).custom_permissions_json = json.dumps(PERMISSIONS)
        return {"kb_attachment_send": candidate, "answer_markdown": "Бланк приложен."}, {}

    monkeypatch.setattr(service.ai_kb_retrieval_service, "retrieve_template_candidates", lambda **kw: [candidate])
    monkeypatch.setattr(service.openrouter_client, "complete_json", withdraw)
    result = agent.request("Пришли бланк заявления на отпуск")
    if change == "none":
        delivered = result["kb_attachment_delivered"]
        with chat_session() as db:
            attachment, = db.scalars(select(ChatMessageAttachment)).all()
            response = agent.client.get(f"/api/v1/chat/messages/{delivered['message_id']}/attachments/{attachment.id}/file")
        assert response.status_code == 200 and response.content == source.read_bytes()
        return
    assert not result["kb_attachment_delivered"]
    assert "недоступен" in result["answer_markdown"].lower()
    _no_delivery(agent)


def test_reply_uses_only_the_selected_question_and_never_other_turns(agent, form, monkeypatch):
    monkeypatch.setenv("AI_JEV_ROUTING", "1")
    monkeypatch.setattr(agent.svc, "_route_for_run", lambda **kw: pytest.fail("form data routed to model"))
    first = agent.request(f"{COMMAND}\nФИО: Мария Орлова")
    second = agent.request(f"{COMMAND}\nФИО: Елена Вторая")
    assert "ответьте" in first["answer_markdown"].lower()
    assert first["result_message_id"] != second["result_message_id"]
    _no_delivery(agent)
    result = agent.request("Отдел: Учёт", reply_to_message_id=first["result_message_id"])
    file, = result["generated_files"]
    response = agent.client.get(f"/api/v1/chat/messages/{file['message_id']}/attachments/{file['attachment_id']}/file")
    with ZipFile(BytesIO(response.content)) as copy:
        xml = copy.read("word/document.xml").decode()
        assert "Мария Орлова" in xml and "Учёт" in xml and "Елена Вторая" not in xml
    assert not agent.prompts and not agent.sent and not actions(agent)


@pytest.mark.parametrize("change", ["original", "template", "overwrite", "deleted"])
def test_followup_cannot_replace_fields_or_reuse_obsolete_inputs(agent, form, change):
    source, _ = form
    first = agent.request(f"{COMMAND}\nФИО: Мария Орлова")
    reply = "Отдел: Учёт"
    if change == "template":
        doc = Document(source)
        doc.add_paragraph("Новая редакция")
        doc.save(source)
    elif change == "overwrite":
        reply += "\nФИО: Другой сотрудник"
    else:
        with chat_session() as db:
            trigger = db.scalar(select(ChatMessage).where(ChatMessage.sender_user_id == 99))
            if change == "deleted":
                trigger.is_deleted = True
            else:
                trigger.body = f"{COMMAND}\nФИО: Другой сотрудник"
    result = agent.request(reply, reply_to_message_id=first["result_message_id"])
    assert "заново" in result["answer_markdown"].lower() or "повтор" in result["answer_markdown"].lower()
    _no_delivery(agent)
