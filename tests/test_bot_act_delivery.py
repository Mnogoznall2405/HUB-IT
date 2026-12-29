"""Telegram act delivery with disposable documents and no external delivery."""
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest


@pytest.fixture
def act_chat(monkeypatch, tmp_path):
    from bot import local_json_store
    monkeypatch.setattr(local_json_store, "load_json_data", lambda *args, **kwargs: {})
    from importlib import import_module
    from bot.handlers import act_email
    start = import_module("bot.handlers.start")
    from bot.utils import decorators

    monkeypatch.setattr(decorators, "check_user_access", AsyncMock(return_value=True))
    monkeypatch.setattr(start, "return_to_main_menu", AsyncMock())
    monkeypatch.setattr(act_email.database_manager, "get_user_database", lambda uid: "A")
    monkeypatch.setattr(act_email.database_manager, "create_database_connection",
                        lambda uid: pytest.fail("unexpected directory lookup"))
    monkeypatch.setattr("smtplib.SMTP", lambda *a, **k: pytest.fail("unexpected SMTP"))
    acts = []
    for number in (1, 2):
        pdf = tmp_path / f"act-{number}.pdf"
        pdf.write_bytes(f"%PDF-test-{number}".encode())
        acts.append({"old_employee": f"Sender {number}", "pdf_path": str(pdf), "equipment_count": 1})
    query = SimpleNamespace(data="act:email_owners", edit_message_text=AsyncMock(), answer=AsyncMock(),
                            message=SimpleNamespace(chat_id=7))
    update = SimpleNamespace(effective_user=SimpleNamespace(id=7), callback_query=query,
                             message=SimpleNamespace(text="qa@example.org", reply_text=AsyncMock()))
    context = SimpleNamespace(user_data={"act_files_info": {"acts": acts, "db_name": "A"}},
                              bot=SimpleNamespace(send_message=AsyncMock()))
    from backend.services.task_email_service import task_email_service
    monkeypatch.setenv("TASK_EMAIL_TRANSPORT", "exchange")
    context.sent = []
    monkeypatch.setattr(task_email_service, "_send_via_exchange",
                        lambda **mail: context.sent.append(mail) or True)
    return act_email, update, context


@pytest.mark.asyncio
async def test_catalog_switch_does_not_redirect_documents(act_chat, monkeypatch):
    handler, update, context = act_chat
    monkeypatch.setattr(handler.database_manager, "get_user_database", lambda uid: "B")
    await handler.handle_act_action_callback(update, context)
    assert "каталог" in update.callback_query.answer.await_args.kwargs["text"]
    assert len(context.user_data["act_files_info"]["acts"]) == 2


@pytest.mark.asyncio
async def test_missing_document_keeps_entire_package_for_retry(act_chat):
    from pathlib import Path
    handler, update, context = act_chat
    update.callback_query.data = "act:email"
    await handler.handle_act_action_callback(update, context)
    paths = [Path(row["pdf_path"]) for row in context.user_data["act_files_info"]["acts"]]
    paths[1].unlink()
    await handler.handle_email_input(update, context)
    assert context.user_data["waiting_for_email"] and paths[0].is_file()
    assert "Ошибка при отправке" in update.message.reply_text.return_value.edit_text.await_args.args[0]
    assert not context.sent


@pytest.mark.asyncio
@pytest.mark.parametrize("single", [True, False])
async def test_manual_address_gets_exact_act_package(act_chat, single):
    handler, update, context = act_chat
    if single:
        first = context.user_data.pop("act_files_info")["acts"][0]
        context.user_data["act_file_info"] = {"path": first["pdf_path"]}
    update.callback_query.data = "act:email_input" if single else "act:email"
    await handler.handle_act_action_callback(update, context)
    await handler.handle_email_input(update, context)
    assert len(context.sent) == 1
    mail = context.sent[0]
    assert mail["recipient_email"] == "qa@example.org"
    assert mail["attachments"] == [(f"act-{n}.pdf", f"%PDF-test-{n}".encode())
                                    for n in ([1] if single else [1, 2])]
    assert "ответным письмом" in mail["body_text"]
    assert not context.user_data.get("waiting_for_email")


@pytest.mark.asyncio
async def test_retry_after_partial_owner_delivery_excludes_sent_acts(act_chat, monkeypatch):
    handler, update, context = act_chat
    directory = SimpleNamespace(get_owner_email=lambda name, strict: (
        "owner@example.org" if name == "Sender 1" else None))
    monkeypatch.setattr(handler.database_manager, "create_database_connection", lambda uid: directory)
    await handler.handle_act_action_callback(update, context)
    assert len(context.sent) == 1 and context.sent[0]["recipient_email"] == "owner@example.org"
    assert context.sent[0]["attachments"] == [("act-1.pdf", b"%PDF-test-1")]
    update.callback_query.data = "act:email"
    await handler.handle_act_action_callback(update, context)
    await handler.handle_email_input(update, context)
    assert len(context.sent) == 2 and context.sent[1]["recipient_email"] == "qa@example.org"
    assert context.sent[1]["attachments"] == [("act-2.pdf", b"%PDF-test-2")]


@pytest.mark.asyncio
async def test_exchange_uncertain_result_does_not_repeat_or_discard_files(act_chat, monkeypatch):
    from pathlib import Path
    from backend.services.task_email_service import EmailDeliveryOutcomeUnknownError, task_email_service
    handler, update, context = act_chat

    def lost_reply(**message):
        context.sent.append(message)
        raise EmailDeliveryOutcomeUnknownError("lost reply")

    monkeypatch.setattr(task_email_service, "_send_via_exchange", lost_reply)
    update.callback_query.data = "act:email"
    await handler.handle_act_action_callback(update, context)
    await handler.handle_email_input(update, context)
    await handler.handle_email_input(update, context)
    assert len(context.sent) == 1
    assert "проверьте" in update.message.reply_text.return_value.edit_text.await_args.args[0].lower()
    assert all(Path(act["pdf_path"]).is_file() for act in context.user_data["act_files_info"]["acts"])


@pytest.mark.asyncio
async def test_single_owner_receives_only_the_issued_document(act_chat, monkeypatch):
    handler, update, context = act_chat
    first = context.user_data.pop("act_files_info")["acts"][0]
    context.user_data["act_file_info"] = {"path": first["pdf_path"], "from_employee_value": "Sender 1"}
    directory = SimpleNamespace(get_owner_email=lambda name, strict: (
        "issuer@example.org" if name == "Sender 1" and strict else None))
    monkeypatch.setattr(handler.database_manager, "create_database_connection", lambda uid: directory)
    update.callback_query.data = "act:email_owner"
    await handler.handle_act_action_callback(update, context)
    assert len(context.sent) == 1
    assert context.sent[0]["recipient_email"] == "issuer@example.org"
    assert context.sent[0]["attachments"] == [("act-1.pdf", b"%PDF-test-1")]
    assert "act_file_info" not in context.user_data


@pytest.mark.asyncio
async def test_lost_telegram_confirmation_cannot_resubmit_sent_documents(act_chat):
    handler, update, context = act_chat
    update.callback_query.data = "act:email"
    await handler.handle_act_action_callback(update, context)
    update.message.reply_text.return_value.edit_text.side_effect = [TimeoutError(), None]
    await handler.handle_email_input(update, context)
    await handler.handle_email_input(update, context)
    assert len(context.sent) == 1
    assert "act_files_info" not in context.user_data
