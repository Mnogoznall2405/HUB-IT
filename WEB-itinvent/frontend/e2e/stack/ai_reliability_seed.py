"""Opt-in local E2E fixtures: real persisted cards/routes, fake outbound mail."""
import json
import os
from datetime import datetime, timedelta, timezone
from functools import partial
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile

from docx import Document


def _document_revisions(state_dir):
    # Store the ZIP entries uncompressed so even the two file sizes match.
    document = Document()
    document.add_heading("Акт передачи", 0)
    document.add_paragraph("Редакция 1: кабинет 101")
    for version in (1, 2):
        path = state_dir / f"revision-{version}.docx"
        stream = BytesIO()
        document.save(stream)
        with ZipFile(stream) as source, ZipFile(path, "w") as output:
            for name in source.namelist():
                output.writestr(name, source.read(name))
        document = Document(path)
        if version == 1:
            document.paragraphs[-1].text = "Редакция 2: кабинет 102"
    assert document.paragraphs[-1].text == "Редакция 2: кабинет 102"


def seed_desktop_template(state_dir, document, title, file_name):
    from backend.services.kb_service import kb_service

    # Synthetic KB only. Exercise the real article ACL and attachment resolver.
    kb_service._attachments_root = state_dir / "template-catalog"
    source = kb_service._attachments_root / "leave" / "source.docx"
    source.parent.mkdir(parents=True, exist_ok=True)
    source.write_bytes(document.read_bytes())
    kb_service._load_articles = lambda: [{
        "id": "leave", "title": title, "article_type": "template",
        "status": "published", "category": "forms", "visibility_scope": "global",
        "attachments": [{"id": "word", "storage_name": source.name, "file_name": file_name,
                         "size": source.stat().st_size}],
    }]


def seed_ai_reliability(state_dir):
    from sqlalchemy import select
    from backend.appdb.db import app_session
    from backend.appdb.models import AppUser, AppAiBot, AppAiBotAccess, AppAiBotConversation, AppAiBotRun, AppAiPendingAction
    from backend.chat.db import chat_session
    from backend.chat.models import ChatConversation, ChatMember, ChatMessage
    from backend.chat.service import chat_service
    from backend.ai_chat import action_cards
    from backend.ai_chat.service import ai_chat_service
    from backend.ai_chat.tools.context import AiToolExecutionContext
    from backend.ai_chat.tools.office import TaskCreateDraftArgs, TaskCreateDraftTool
    from backend.ai_chat.tools.self_service import HelpdeskRequestDraftArgs, HelpdeskRequestDraftTool
    from backend.services.hub_service import hub_service
    from backend.ai_chat.mail_forward import forward_identity
    from backend.ai_chat.mail_reply import reply_source

    if os.environ.get("E2E_FILES_WORKER") == "1":
        _document_revisions(state_dir)
        seed_desktop_template(state_dir, state_dir / "revision-1.docx", "Заявление на отпуск", "Отпуск.docx")
    corporate_id = ai_chat_service.ensure_default_bot()["id"]
    with app_session() as db:
        owner = db.execute(select(AppUser).where(AppUser.username == "e2e_admin")).scalar_one().id
        corporate_user = db.get(AppAiBot, corporate_id).bot_user_id
        legacy_user = db.execute(select(AppUser).where(AppUser.username == "e2e_user")).scalar_one().id
        assignee = db.execute(select(AppUser.id).where(AppUser.username == "e2e_viewer")).scalar_one()
        db.add(AppAiBot(id="reliability-bot", slug="reliability-mail", title="Проверка черновиков", bot_user_id=legacy_user))
        db.add(AppAiBotAccess(bot_id="reliability-bot", user_id=owner, allowed=True, updated_by=owner))
    inventory_kinds = ()
    if os.getenv("E2E_AI_INVENTORY") == "1":
        from inventory_fixture import InventoryFixture
        from backend.ai_chat.tools.context import resolve_effective_database_id
        from backend.json_db import works
        from backend.json_db.manager import JSONDataManager

        inventory = InventoryFixture(state_dir)
        database_id = resolve_effective_database_id(user_payload={"role": "admin", "id": owner})
        assert database_id

        def local_catalog(db_id=None):
            assert db_id == database_id
            return inventory

        action_cards.queries.get_db = local_catalog
        works.JSONDataManager = lambda: JSONDataManager(data_dir=state_dir / "works", database_url=os.environ["APP_DATABASE_URL"])
        status_write = action_cards.queries.transfer_equipment_status_by_inv_with_history

        def lose_one_response(**kwargs):
            result = status_write(**kwargs)
            if kwargs["inv_no"] == "8111" and result["success"]:
                raise TimeoutError("local simulated connection loss after commit")
            return result

        action_cards.queries.transfer_equipment_status_by_inv_with_history = lose_one_response
        inventory_kinds = ("status", "location", "reassigned", "partial", "stale", "lost-commit")
        inventory_kinds += ("consume", "replenish", "stock-stale")
        inventory_kinds += ("cartridge", "cleaning", "desktop")
        if os.getenv("E2E_AI_TRANSFER_PDF") == "1":
            from backend.services import transfer_service
            from backend.services.app_settings_service import app_settings_service

            os.environ["OFFICE_PREVIEW_PROVIDER"] = "libreoffice"
            # LibreOffice locks temporary files; keep them outside Vite's watch tree.
            transfer_service.DEFAULT_ACTS_DIR = Path(os.environ["HUB_DATA_DIR"]) / "acts"
            app_settings_service.resolve_transfer_act_reminder_controller = lambda: {
                "resolved_controller": {"id": owner, "username": "e2e_admin", "full_name": "E2E Админ"},
            }
            inventory_kinds += ("transfer",)
    original = {
        "id": "reply-original", "mailbox_id": "local-mailbox", "sender": "client@example.test",
        "subject": "Согласование акта №12",
        "compose_context": {"mailbox_email": "operations@example.test", "reply": {"to": ["desk@example.test"]}},
    }
    forward_original = {
        "id": "forward-original", "mailbox_id": "local-mailbox", "sender": "supplier@example.test",
        "subject": "Срок поставки №24", "body_text": "Поставка запланирована на 15 мая.",
        "received_at": "2026-05-02T07:01:00Z", "has_attachments": False, "attachments": [],
        "compose_context": {"mailbox_email": "operations@example.test"},
    }
    desktop_original = {**forward_original, "id": "desktop-original"}
    desktop_sources = {
        "host-reply": {**original, "id": "host-reply", "subject": "Акт приёмки №71"},
        "host-forward": {**forward_original, "id": "host-forward", "subject": "Доставка №72"},
    }
    for kind in ("draft", "reply", "desktop-forward", "expired", "unknown", "progress", "unknown-editor", "lost-direct", "lost-editor",
                 "archived", "task", "task-unknown", "helpdesk", *inventory_kinds):
        conversation = f"reliability-{kind}"
        bot_id, assistant = (corporate_id, corporate_user) if kind == "progress" else ("reliability-bot", legacy_user)
        with app_session() as db:
            db.add(AppAiBotConversation(bot_id=bot_id, user_id=owner, conversation_id=conversation))
            db.add(AppAiBotRun(id=conversation, bot_id=bot_id, conversation_id=conversation,
                user_id=owner, trigger_message_id=f"trigger-{kind}",
                status="running" if kind == "progress" else "completed",
                stage="generating_answer" if kind == "progress" else "completed"))
        with chat_session() as db:
            db.add(ChatConversation(id=conversation, kind="ai", title=f"Проверка: {kind}", created_by_user_id=owner))
            db.flush()
            db.add_all([ChatMember(conversation_id=conversation, user_id=owner), ChatMember(conversation_id=conversation, user_id=assistant)])
        if kind in inventory_kinds:
            if kind == "desktop":
                with inventory.get_connection() as db:
                    db.execute("INSERT INTO ITEMS (ID, INV_NO, TYPE_NO, MODEL_NO, CI_TYPE, BRANCH_NO, LOC_NO, QTY) "
                               "VALUES (65, 9065, 7, 54, 4, 1, 10, 6)")
                build = partial(action_cards.build_consumable_draft, action_type=action_cards.ACTION_CONSUMABLE_CONSUME)
                payload = {"item_id": 65, "qty": 1}
            elif kind in ("cartridge", "cleaning"):
                work_type = action_cards.ACTION_WORKS_CARTRIDGE if kind == "cartridge" else action_cards.ACTION_WORKS_PC_CLEANING
                build = partial(action_cards.build_works_draft, action_type=work_type)
                payload = {"serial_number": "WORK-72" if kind == "cartridge" else "WORK-71", "comment": "Проверено на месте"}
                if kind == "cartridge":
                    payload.update(cartridge_model="TN-54", cartridge_color="Чёрный")
            elif kind in ("consume", "replenish", "stock-stale"):
                stock_type = action_cards.ACTION_CONSUMABLE_QTY if kind == "replenish" else action_cards.ACTION_CONSUMABLE_CONSUME
                build = partial(action_cards.build_consumable_draft, action_type=stock_type)
                payload = {"item_id": {"consume": 61, "replenish": 62, "stock-stale": 63}[kind],
                           "qty": 3, "reason": "Плановая замена в бухгалтерии"}
            elif kind == "transfer":
                build = action_cards.build_transfer_draft
                payload = {"inv_nos": ["8114", "8115"], "new_employee_no": 78, "new_employee": "Тестовый получатель",
                           "branch_no": 2, "loc_no": 20, "comment": "Выдача двух ноутбуков"}
            elif kind in ("status", "reassigned", "stale", "lost-commit"):
                build = action_cards.build_status_change_draft
                numbers = {"status": ["8101", "8102", "8103", "8104", "8105"], "reassigned": ["8106"],
                           "stale": ["8110"], "lost-commit": ["8111"]}
                payload = {"inv_nos": numbers[kind],
                           "new_status": "В эксплуатации", "comment": "Ввод после проверки"}
            else:
                build = action_cards.build_location_change_draft
                payload = {"inv_nos": ["8107"] if kind == "location" else ["8108", "8109"],
                           "new_branch": "Юг", "new_location": "Кабинет 214", "comment": "Переезд отдела"}
            build(conversation_id=conversation, run_id=conversation, requester_user_id=owner,
                  database_id=database_id, payload=payload)
        elif kind == "helpdesk":
            by_mail = os.getenv("E2E_HELPDESK_MAIL") == "1"
            project = hub_service.create_task_project(name="Поддержка сотрудников")
            os.environ.update(
                AI_HELPDESK_EMAIL="support@example.test" if by_mail else "",
                AI_HELPDESK_PROJECT_ID=project["id"],
                AI_HELPDESK_ASSIGNEE_USER_ID=str(assignee),
                AI_HELPDESK_CONTROLLER_USER_ID=str(owner),
            )
            result = HelpdeskRequestDraftTool().execute(
                context=AiToolExecutionContext(
                    bot_id=bot_id, bot_title="HUB", conversation_id=conversation, run_id=conversation,
                    user_id=owner, user_payload={"id": owner, "role": "admin"},
                    effective_database_id=None, enabled_tools=[HelpdeskRequestDraftTool.tool_id], tool_settings={},
                ),
                args=HelpdeskRequestDraftArgs(
                    title="Принтер не печатает", category="printer", urgent=True, include_computer_info=False,
                    description="При печати договора появляется ошибка замятия бумаги.\n" * 10 + "Кабинет 214.",
                ),
            )
            assert result.ok and result.data["draft_channel"] == ("mail" if by_mail else "task")
        elif kind == "desktop-forward":
            action_cards.build_office_mail_draft(
                action_type="office.mail.forward", conversation_id=conversation, run_id=conversation,
                requester_user_id=owner, pin_delivery=True,
                forward_source_pin={**forward_identity(desktop_original), "attachments": []},
                payload={"mailbox_id": desktop_original["mailbox_id"], "forward_message_id": desktop_original["id"],
                         "to": ["warehouse@example.test"], "subject": "Fwd: Срок поставки №24",
                         "body": "Проверьте дату.", "is_html": False},
            )
        elif kind == "reply":
            action = action_cards.build_office_mail_draft(
                action_type="office.mail.reply", conversation_id=conversation, run_id=conversation, requester_user_id=owner,
                pin_delivery=True, reply_source_pin=reply_source(original),
                payload={"mailbox_id": original["mailbox_id"], "reply_to_message_id": original["id"],
                         "to": ["desk@example.test"], "cc": ["review@example.test"],
                         "bcc": ["archive-of-signed-documents@example.test"],
                         "subject": "Re: Согласование акта №12", "body": "Подтверждаю получение акта."},
            )
        elif kind in ("task", "task-unknown"):
            project = hub_service.create_task_project(name="Переезд офиса" if kind == "task" else "Инвентаризация")
            TaskCreateDraftTool().execute(
                context=AiToolExecutionContext(
                    bot_id=bot_id, bot_title="HUB", conversation_id=conversation, run_id=conversation,
                    user_id=owner, user_payload={"id": owner, "role": "admin"},
                    effective_database_id=None, enabled_tools=[TaskCreateDraftTool.tool_id], tool_settings={},
                ),
                args=TaskCreateDraftArgs(
                    title="Сверить акт передачи" if kind == "task" else "Сверить опись склада",
                    description="Сверить серийные номера.\n" * 24 + "Передать акт в кабинет 102.",
                    assignee_user_id=assignee, controller_user_id=owner, project_id=project["id"],
                    priority="high", due_at="2030-05-21T12:00:00+03:00",
                ),
            )
        else:
            action = action_cards.build_office_mail_draft(action_type="office.mail.send", conversation_id=conversation,
                run_id=conversation, requester_user_id=owner,
                payload={"to": ["recipient@example.test"], "subject": f"Reliability {kind}", "body": "Пожалуйста, исправьте номер телефона сотрудника на портале."})
        message = chat_service.send_message(current_user_id=assistant, conversation_id=conversation,
            body="Проверьте карточку." if kind in ("task", "task-unknown", "helpdesk", *inventory_kinds) else "Подготовил черновик письма. Проверьте карточку и подтвердите отправку.",
            client_message_id=f"ai-run:{conversation}", defer_push_notifications=True)
        ai_chat_service._attach_result_actions(
            run_id=conversation, conversation_id=conversation, bot_user_id=assistant, message_id=message["id"],
        )
        if kind == "archived":
            # Keep the target outside the initial page, as in a long conversation.
            with chat_session() as db:
                thread = db.get(ChatConversation, conversation)
                for index in range(120):
                    thread.last_message_seq += 1
                    thread.last_message_id = f"later-{index}"
                    thread.last_message_at = datetime.now(timezone.utc)
                    db.add(ChatMessage(id=thread.last_message_id, conversation_id=conversation,
                                       sender_user_id=assistant, conversation_seq=thread.last_message_seq,
                                       created_at=thread.last_message_at, body=f"Later message {index}"))
            chat_service.update_conversation_settings(current_user_id=owner, conversation_id=conversation,
                                                      is_archived=True)
        with app_session() as db:
            run = db.get(AppAiBotRun, conversation)
            run.result_json = json.dumps({"result_message_id": message["id"], "result_delivery_enqueued": True})
            if kind == "expired":
                db.get(AppAiPendingAction, action["id"]).expires_at = datetime.now(timezone.utc) - timedelta(minutes=1)

    # Exercise the actual assistant conversation, not a legacy confirmation link.
    scope = dict(conversation_id="reliability-progress", run_id="forward", requester_user_id=owner)
    action_cards.build_office_mail_draft(
        **scope, action_type="office.mail.forward", pin_delivery=True,
        forward_source_pin={**forward_identity(forward_original), "attachments": []},
        payload={"mailbox_id": forward_original["mailbox_id"], "forward_message_id": forward_original["id"],
                 "to": ["logistics@example.test"], "subject": "Fwd: Срок поставки №24",
                 "body": "Для ознакомления.", "is_html": False},
    )
    message = chat_service.send_message(current_user_id=corporate_user, conversation_id=scope["conversation_id"],
        body="Подготовил черновик пересылки письма.", client_message_id="ai-run:forward",
        defer_push_notifications=True)
    ai_chat_service._attach_result_actions(run_id=scope["run_id"], conversation_id=scope["conversation_id"],
                                          bot_user_id=corporate_user, message_id=message["id"])

    if os.environ.get('E2E_AI_HISTORY') == '1':
        from backend.ai_chat.act_surface import materialize_draft_card_message
        waiting = action_cards.build_office_mail_draft(
            conversation_id='reliability-progress', run_id='history-e2e', requester_user_id=owner,
            action_type='office.mail.send', pin_delivery=True, history_documents=[],
            payload={'to':['history@example.test'], 'subject':'HUB-HISTORY', 'body':'Направляю документ.', 'is_html':False},
        )
        materialize_draft_card_message(bot_user_id=corporate_user, conversation_id='reliability-progress',
                                       action_id=waiting['id'], body='Выберите документы из общего чата.')

    if os.environ.get('E2E_AI_REPLY_LINK') == '1':
        chat_service.send_message(
            current_user_id=corporate_user, conversation_id='reliability-progress',
            body='Ответ из уведомления: отдел снабжения, кабинет 317.',
            client_message_id='ai-run:reply-link', defer_push_notifications=True,
        )

    if inventory_kinds:
        # An earlier compound turn in the same corporate chat as the live progress fixture.
        with inventory.get_connection() as db:
            db.execute("INSERT INTO ITEMS (ID, INV_NO, SERIAL_NO, MODEL_NO, CI_TYPE, BRANCH_NO, LOC_NO, QTY) "
                       "VALUES (73, 9073, 'WORK-73', 43, 1, 1, 10, 1)")
            db.execute("INSERT INTO ITEMS (ID, INV_NO, TYPE_NO, MODEL_NO, CI_TYPE, BRANCH_NO, LOC_NO, QTY) "
                       "VALUES (64, 9064, 7, 54, 4, 1, 10, 4)")
        scope = dict(conversation_id="reliability-progress", run_id="compound", requester_user_id=owner)
        action_cards.build_chat_message_draft(**scope, payload={"peer_user_id": assignee, "text": "Проверьте печать на 9073"})
        action_cards.build_consumable_draft(**scope, action_type=action_cards.ACTION_CONSUMABLE_CONSUME,
                                            database_id=database_id, payload={"item_id": 64, "qty": 1})
        action_cards.build_works_draft(**scope, action_type=action_cards.ACTION_WORKS_CARTRIDGE,
                                       database_id=database_id, payload={"inv_no": "9073", "cartridge_model": "TN-54", "cartridge_color": "Синий"})
        message = chat_service.send_message(current_user_id=corporate_user, conversation_id=scope["conversation_id"],
            body="Проверьте и подтвердите каждое действие отдельно.", client_message_id="ai-run:compound",
            defer_push_notifications=True)
        ai_chat_service._attach_result_actions(run_id=scope["run_id"], conversation_id=scope["conversation_id"],
                                              bot_user_id=corporate_user, message_id=message["id"])
        # Another operator changed the catalog after these cards were prepared.
        with inventory.get_connection() as db:
            db.execute("UPDATE ITEMS SET ID=106 WHERE ID=6")
            db.execute("UPDATE ITEMS SET EMPL_NO=99 WHERE ID=9")
            db.execute("UPDATE ITEMS SET STATUS_NO=3 WHERE ID=10")
            db.execute("UPDATE ITEMS SET QTY=4 WHERE ID=63")
            db.execute("UPDATE ITEMS SET DESCR='Комментарий коллеги' WHERE ID=72")
            db.execute("""CREATE TRIGGER reject_cleaning_note BEFORE UPDATE OF DESCR ON ITEMS WHEN OLD.ID=71
                          BEGIN SELECT RAISE(ABORT, 'simulated failure after saving work'); END""")

    create_task = hub_service.create_task

    def create_with_ack_loss(*args, **kwargs):
        created = create_task(*args, **kwargs)
        if kwargs.get("title") == "Сверить опись склада":
            raise TimeoutError("Local task acknowledgement lost after commit")
        return created

    hub_service.create_task = create_with_ack_loss

    def list_inbox(**kwargs):
        if kwargs["user_id"] != owner or kwargs["folder"] != "inbox":
            return {"items": []}
        return {"items": [
            {key: item[key] for key in ("id", "mailbox_id", "sender", "subject")}
            for item in desktop_sources.values() if kwargs["q"].casefold() in item["subject"].casefold()
        ]}

    def get_original(**kwargs):
        if kwargs["message_id"] in desktop_sources:
            item = desktop_sources[kwargs["message_id"]]
            assert kwargs["mailbox_id"] == item["mailbox_id"] and kwargs["fresh"] and kwargs["user_id"] == owner
            return item
        if kwargs["message_id"] == desktop_original["id"]:
            assert kwargs["mailbox_id"] == desktop_original["mailbox_id"] and kwargs["fresh"]
            return desktop_original
        if kwargs["message_id"] == forward_original["id"]:
            assert kwargs["mailbox_id"] == forward_original["mailbox_id"]
            return forward_original
        assert kwargs["message_id"] == original["id"] and kwargs["mailbox_id"] == original["mailbox_id"]
        return original

    action_cards.mail_service.list_messages = list_inbox
    action_cards.mail_service.get_message = get_original
    os.environ.update(MCP_ACT_DRAFT_ENABLED="1", MCP_ACT_MAIL_INTENT_ENABLED="1")
    install_mail_sink(state_dir)


def seed_document_delivery(state_dir):
    from sqlalchemy import select
    from backend.appdb.db import app_session
    from backend.appdb.models import AppUser
    from backend.chat.service import chat_service
    from backend.services.mail_service import mail_service

    install_mail_sink(state_dir)
    with app_session() as db:
        owner = db.execute(select(AppUser.id).where(AppUser.username == "e2e_admin")).scalar_one()
        peer = db.execute(select(AppUser.id).where(AppUser.username == "e2e_viewer")).scalar_one()

    def contacts(*, user_id, q, mailbox_id):
        assert user_id == owner and mailbox_id is None
        if q == "орлова":
            return [{"name": "Орлова Анна", "email": "office@example.com", "source": "exchange_gal"}]
        if q == "иванов":
            return [
                {"name": "Иванов Павел", "email": "pavel@example.com", "source": "itinvent_users"},
                {"name": "Иванов Антон", "email": "office@example.com", "source": "itinvent_users"},
            ]
        return []

    mail_service.search_contacts = contacts
    target = chat_service.create_direct_conversation(current_user_id=owner, peer_user_id=peer)
    (state_dir / "document-chat.txt").write_text(target["id"], encoding="utf-8")


def install_mail_sink(state_dir):
    """Capture only in the local stack. The Desktop probe requires the empty log before it can proceed."""
    from backend.ai_chat import action_cards
    from backend.services.mail_service import MailServiceError

    sends = []

    def send(**kwargs):
        assert kwargs.get("require_idempotency") is True
        assert str(kwargs.get("idempotency_key", "")).startswith("ai-action:")
        sends.append({"subject": kwargs["subject"], "body": kwargs["body"], "to": kwargs["to"], "is_html": kwargs["is_html"]})
        if kwargs.get("reply_to_message_id"):
            sends[-1].update({key: kwargs[key] for key in ("cc", "bcc", "mailbox_id", "reply_to_message_id")})
        if kwargs.get("forward_message_id"):
            fields = ("cc", "bcc", "mailbox_id", "forward_message_id", "forward_attachment_refs")
            sends[-1].update({key: kwargs[key] for key in fields})
        if kwargs.get("attachments"):
            (attachment,) = kwargs["attachments"]
            name, content = attachment
            sends[-1]["attachment"] = name
            (state_dir / f"attachment-{len(sends)}.bin").write_bytes(content)
        (state_dir / "mail-sends.json").write_text(json.dumps(sends, ensure_ascii=False), encoding="utf-8")
        if kwargs["subject"].startswith("Reliability unknown"):
            raise MailServiceError("Ambiguous upstream result", code="MAIL_SEND_UNKNOWN", status_code=409)
        return {"ok": True, "message_id": f"e2e-sent-{len(sends)}", "mailbox_id": "local-mailbox"}
    action_cards.mail_service.send_message = send
    (state_dir / "mail-sends.json").write_text("[]", encoding="utf-8")
