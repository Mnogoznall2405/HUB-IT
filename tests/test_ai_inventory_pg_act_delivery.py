"""Confirmation -> temporary inventory PG -> local LibreOffice -> a private test AI chat."""
import sys
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

import pytest
from sqlalchemy import select, text

from test_equipment_pg_reads import engine
from test_equipment_pg_writes import write_cluster
from test_ai_inventory_pg_actions import pg, item

from backend.ai_chat import action_cards as cards, inventory_scope
from backend.ai_chat.tools import context
from backend.appdb.db import app_session
from backend.appdb.models import AppAiBot, AppAiBotConversation, AppAiPendingAction, AppUser
from backend.chat import db as chat_db, service as chat
from backend.chat.models import ChatConversation, ChatMember, ChatMessage, ChatMessageAttachment
from backend.config import config
from backend.database import queries
from backend.models.auth import User
from backend.services import equipment_pg_service, equipment_pg_tasks, mail_attachment_preview_service


@pytest.fixture
def local_transfer(pg, prebuilt_chat_db, tmp_path, monkeypatch):
    url = f"sqlite:///{prebuilt_chat_db.as_posix()}"
    monkeypatch.setenv("APP_DATABASE_URL", url)
    monkeypatch.setenv("CHAT_DATABASE_URL", url)
    monkeypatch.setenv("CHAT_MEDIA_STORAGE", "local")
    monkeypatch.setenv("CHAT_ENABLED", "1")
    monkeypatch.setattr(config.app_db, "database_url", url)
    monkeypatch.setattr(config.chat, "database_url", url)
    monkeypatch.setattr(config.chat, "enabled", True)
    monkeypatch.setattr(chat.hub_service, "data_dir", tmp_path)
    svc = chat.ChatService()
    svc._attachments_root = tmp_path / "attachments"
    monkeypatch.setattr(chat, "chat_service", svc)
    monkeypatch.setattr(svc, "_create_chat_notifications", lambda **kwargs: {})
    monkeypatch.setattr(cards, "_publish_chat_message_created", lambda **kwargs: None)
    monkeypatch.setattr(cards, "transfer_controller", lambda: {"id": 0, "name": ""})
    monkeypatch.setattr(equipment_pg_tasks, "deliver", lambda *args: False)
    monkeypatch.setattr(context, "resolve_effective_database_id", lambda **kwargs: "A")
    monkeypatch.setattr(inventory_scope, "_engine", lambda *, writable: pg.engine)
    monkeypatch.setattr(inventory_scope.database_catalog, "get_all_db_configs", lambda: [{"id": "A"}])
    monkeypatch.setattr(inventory_scope.it_object_branch_scope, "branch_scope", lambda user, db: pg.scope)
    monkeypatch.setattr(queries, "get_db", lambda *a, **k: pytest.fail("Legacy database"))
    monkeypatch.setattr(cards, "get_act_record", lambda *a: pytest.fail("Legacy act storage"))
    actor = User(id=83, username="recipient", role="admin", assigned_database="A")
    bot_id = 84
    chat_id, parent_id, run = [str(uuid4()) for _ in range(3)]
    with app_session() as db:
        db.add(AppUser(id=actor.id, username=actor.username, role=actor.role))
        db.add(AppUser(id=bot_id, username="assistant", auth_source="bot"))
        db.add(AppAiBot(id="test-agent", slug="test-agent", title="Тест", bot_user_id=bot_id))
        db.add(AppAiBotConversation(conversation_id=chat_id, bot_id="test-agent", user_id=actor.id))
    with chat_db.chat_session() as db:
        db.add(ChatConversation(id=chat_id, kind="ai", created_by_user_id=actor.id,
                                last_message_id=parent_id, last_message_seq=1))
        db.flush()
        db.add_all([ChatMember(conversation_id=chat_id, user_id=uid) for uid in (actor.id, bot_id)])
        db.add(ChatMessage(id=parent_id, conversation_id=chat_id, sender_user_id=bot_id,
                           body="Подтвердите передачу", conversation_seq=1))
    with pg.engine.begin() as conn:
        conn.execute(text("""INSERT INTO pilot_import.owners(db_id,owner_no,owner_display_name,owner_dept)
                             SELECT 'A',3,'Сидоров','ИТ' WHERE NOT EXISTS
                             (SELECT 1 FROM pilot_import.owners WHERE db_id='A' AND owner_no=3)"""))
        conn.execute(text("UPDATE pilot_import.items SET empl_no=3 WHERE db_id='A' AND id=4"))
    with inventory_scope.action_scope(actor):
        draft = cards.build_transfer_draft(
            conversation_id=chat_id, requester_user_id=actor.id, run_id=run, database_id="A",
            payload=dict(inv_nos=["123"], new_employee_no=3, new_employee="Сидоров", branch_no=1, loc_no=2))
    cards.attach_run_actions_to_message(run_id=run, message_id=parent_id)
    return actor, draft["id"], svc, chat_id, parent_id, bot_id


@pytest.fixture
def local_pdf():
    try:
        mail_attachment_preview_service.resolve_soffice_path()
    except mail_attachment_preview_service.MailAttachmentPreviewError:
        pytest.skip("local LibreOffice is required to exercise the DOCX template")


def test_transfer_pdf_is_saved_once_and_readable_only_in_its_chat(pg, local_transfer, local_pdf, monkeypatch):
    from pypdf import PdfReader

    actor, ticket, svc, chat_id, parent_id, bot_id = local_transfer
    assert item(pg)["empl_no"] == 1
    confirmed = cards.confirm_action(action_id=ticket, current_user=actor)
    assert confirmed["status"] == "confirmed", confirmed.get("error_text")
    result = confirmed["result"]
    delivery = result["chat_act_delivery"]
    assert delivery["sent_count"] == 1 and not delivery["warning"]
    assert item(pg)["empl_no"] == 3
    assert cards.confirm_action(action_id=ticket, current_user=actor)["result"] == result
    act_id = result["acts"][0]["act_id"]
    with chat_db.chat_session() as db:
        attachment = db.scalars(select(ChatMessageAttachment)).one()
        message = db.get(ChatMessage, attachment.message_id)
        assert message.conversation_id == chat_id and message.reply_to_message_id == parent_id
        assert message.sender_user_id == bot_id
        assert delivery["messages"] == [{"message_id": message.id, "attachment_count": 1}]
        ref = dict(message_id=message.id, attachment_id=attachment.id)
    with pytest.raises(PermissionError):
        svc.get_attachment_for_download(current_user_id=999, **ref)
    file = svc.get_attachment_for_download(current_user_id=actor.id, **ref)
    assert file["file_name"] == f"transfer_{act_id}.pdf" and file["mime_type"] == "application/pdf"
    path = Path(file["path"])
    assert path.is_relative_to(svc._attachments_root)
    pdf = PdfReader(str(path), strict=True)
    words = "".join("".join(page.extract_text().split()) for page in pdf.pages)
    assert all(value in words for value in ("Иванова", "Сидоров", "ПК", "Сфера", "AB-17", "PN1", "123"))
    assert "{{" not in words and "AB-18" not in words
    monkeypatch.setattr(equipment_pg_service, "render_pdf", lambda *a: pytest.fail("PDF was not cached"))
    assert equipment_pg_service.download(pg, actor, act_id) == path.read_bytes()
    with pytest.raises(equipment_pg_service.EquipmentError) as denied:
        equipment_pg_service.download(pg, actor.model_copy(update={"id": 999}), act_id)
    assert denied.value.status == 404
    # Simulate lost acknowledgment between chat commit and card persistence.
    with app_session() as db:
        row = db.get(AppAiPendingAction, ticket)
    retry = cards._send_transfer_acts_to_chat(row=row, result=result, current_user=actor, pg=pg)
    assert retry == delivery
    # The chat deduplication key includes sender_user_id. If the original
    # sender cannot be resolved, never retry as the requesting employee.
    with monkeypatch.context() as patch:
        def unavailable():
            raise TimeoutError("chat lookup")

        patch.setattr(chat_db, "chat_session", unavailable)
        with pytest.raises(PermissionError):
            cards._send_transfer_acts_to_chat(row=row, result=result, current_user=actor, pg=pg)
    assert list(svc._attachments_root.rglob("*.pdf")) == [path]
    with chat_db.chat_session() as db:
        assert db.scalars(select(ChatMessageAttachment)).one().id == ref["attachment_id"]
        member = db.scalars(select(ChatMember).filter_by(conversation_id=chat_id, user_id=actor.id)).one()
        member.left_at = datetime.now(timezone.utc)
    with pytest.raises(PermissionError):
        cards._send_transfer_acts_to_chat(row=row, result=result, current_user=actor, pg=pg)


def test_missing_docx_library_preserves_committed_transfer_and_warns(pg, local_transfer, monkeypatch):
    actor, ticket, *_ = local_transfer
    monkeypatch.setitem(sys.modules, "docx", None)
    card = cards.confirm_action(action_id=ticket, current_user=actor)
    assert item(pg)["empl_no"] == 3 and card["status"] == "confirmed"
    result = card["result"]
    assert result["job_status"] == "failed" and result["acts"] == []
    assert result["chat_act_delivery"]["sent_count"] == 0
    assert "PDF" in result["chat_act_delivery"]["warning"]
    assert cards.confirm_action(action_id=ticket, current_user=actor)["result"] == result
    with chat_db.chat_session() as db:
        assert db.scalars(select(ChatMessageAttachment)).first() is None


def test_local_upload_failure_does_not_repeat_the_transfer_or_report_delivery(pg, local_transfer, local_pdf):
    actor, ticket, svc, chat_id, *_ = local_transfer
    (svc._attachments_root / chat_id).touch()
    card = cards.confirm_action(action_id=ticket, current_user=actor)
    assert item(pg)["empl_no"] == 3 and card["status"] == "confirmed"
    result = card["result"]
    assert len(result["acts"]) == 1
    assert result["chat_act_delivery"]["sent_count"] == 0 and result["chat_act_delivery"]["warning"]
    assert cards.confirm_action(action_id=ticket, current_user=actor)["result"] == result
    with chat_db.chat_session() as db:
        assert db.scalars(select(ChatMessageAttachment)).first() is None
