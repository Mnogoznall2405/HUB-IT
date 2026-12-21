"""Captured agent failures through real chat routes, worker and SQLite storage.

Only LDAP, Exchange and the LLM transport are replaced; drafts, permissions,
message history, cancellation and confirmation run through production code.
"""
from __future__ import annotations

import json
import threading
from datetime import datetime, timedelta, timezone
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import select

from test_ai_chat_runtime import _configure_local_backend_runtime, _make_user
from backend.api import deps
from backend.api.v1 import chat as chat_api
from backend.ai_chat import action_cards, service as ai_module
from backend.ai_chat.tools import ad, office, self_service
from backend.ai_chat.tools.context import AiToolExecutionContext
from backend.appdb.db import app_session
from backend.appdb.models import AppAiBot, AppAiBotAccess, AppAiBotConversation, AppAiBotRun, AppAiPendingAction, AppUser
from backend.chat import service as chat_module
from backend.chat.db import chat_session
from backend.chat.models import ChatConversation, ChatConversationUserState, ChatMember, ChatMessage
from backend.json_db.manager import JSONDataManager
from backend.services import address_book_service as address_module
from backend.services import user_service as user_module
from backend.services.mail_service import MailService
from backend.services.user_service import UserService


TOOLS = ["directory.people.search", "office.mail.contacts.resolve", "office.action.mail_send_draft",
         "chat.action.message_send_draft", "ad.user.password_status", "chat.users.search"]
PERMISSIONS = ["chat.read", "chat.write", "chat.ai.use", "mail.access", "address_book.read", "ad_users.read"]


def call(tool_id, **args):
    return {"tool_id": tool_id, "args": args}


@pytest.fixture
def agent(tmp_path, monkeypatch):
    url = _configure_local_backend_runtime(tmp_path, monkeypatch, "agent_reliability.db")
    users = UserService(database_url=url)
    chat = chat_module.ChatService()
    svc = ai_module.AiChatService()
    monkeypatch.setenv("AI_JEV_ROUTING", "0")
    monkeypatch.setattr(ai_module, "user_service", users)
    monkeypatch.setattr(ai_module, "chat_service", chat)
    monkeypatch.setattr(ai_module, "ai_chat_service", svc)
    monkeypatch.setattr(chat_module, "user_service", users)
    monkeypatch.setattr(user_module, "user_service", users)
    # chat tools bound user_service at import time — patch that binding too,
    # otherwise chat.users.search queries a different (empty) database.
    monkeypatch.setattr("backend.ai_chat.tools.chat.user_service", users)
    monkeypatch.setattr(chat_api, "chat_service", chat)
    monkeypatch.setattr(chat_api, "_schedule_chat_message_side_effects", lambda **kwargs: None)
    monkeypatch.setattr(chat_api, "_schedule_ai_run_for_message", lambda **kwargs: None)
    monkeypatch.setattr(svc, "_enqueue_message_side_effects_after_send", lambda **kwargs: None)
    monkeypatch.setattr(svc, "_publish_status_event", lambda **kwargs: None)
    monkeypatch.setattr(svc, "_publish_response_preview", lambda **kwargs: None)
    monkeypatch.setattr(svc, "_enqueue_typing_event", lambda **kwargs: None)
    monkeypatch.setattr(ai_module.openrouter_client, "get_status", lambda: {"configured": True})
    monkeypatch.setattr(ai_module.ai_kb_retrieval_service, "ensure_index_fresh", lambda **kwargs: None)
    monkeypatch.setattr(ai_module.ai_kb_retrieval_service, "retrieve", lambda **kwargs: [])
    with app_session(url) as db:
        db.add_all([
            AppUser(id=99, username="actor", full_name="Actor", role="viewer", is_active=True,
                    use_custom_permissions=True, custom_permissions_json=json.dumps(PERMISSIONS)),
            AppUser(id=39, username="ai_test", full_name="Assistant", role="viewer", is_active=True),
            AppUser(id=848, username="recipient", full_name="Антонова Ольга Павловна", role="viewer", is_active=True),
            AppAiBot(id="agent", slug="corp-assistant", title="Assistant", bot_user_id=39,
                     enabled_tools_json=json.dumps(TOOLS), use_personal_memory=False,
                     tool_settings_json='{"max_tool_rounds":6,"max_tool_calls_per_round":3}'),
            AppAiBotAccess(bot_id="agent", user_id=99, allowed=True, updated_by=99),
            AppAiBotConversation(bot_id="agent", user_id=99, conversation_id="agent-conv", use_personal_memory=False),
        ])
    with chat_session() as db:
        db.add(ChatConversation(id="agent-conv", kind="ai", title="Assistant", created_by_user_id=99))
        db.flush()
        db.add_all([ChatMember(conversation_id="agent-conv", user_id=99), ChatMember(conversation_id="agent-conv", user_id=39)])

    app = FastAPI()
    app.include_router(chat_api.router, prefix="/api/v1/chat")
    app.dependency_overrides[deps.get_current_user] = lambda: _make_user(permissions=PERMISSIONS)
    app.dependency_overrides[deps.get_current_database_id] = lambda: "ITINVENT"
    steps = []
    prompts = []
    sent = []

    def complete(**kwargs):
        prompts.append(kwargs)
        assert steps, "unexpected extra LLM request"
        response = steps.pop(0)
        if isinstance(response, Exception):
            raise response
        return response, {"output_tokens": 10}

    monkeypatch.setattr(ai_module.openrouter_client, "complete_json", complete)
    monkeypatch.setattr(office.mail_service, "search_contacts", lambda *args, **kwargs: [
        {"name": "Антонова Ольга Павловна", "email": "antonova.op@example.test", "source": "gal"},
    ])
    monkeypatch.setattr(action_cards.mail_service, "send_message", lambda **kwargs: sent.append(kwargs) or {"ok": True, "message_id": "sent-1"})
    with TestClient(app) as client:
        def request(text, *, process=True, reply_to_message_id=None):
            response = client.post("/api/v1/chat/conversations/agent-conv/messages", json={"body": text, "reply_to_message_id": reply_to_message_id})
            assert response.status_code == 200, response.text
            queued = svc.queue_run_for_message(current_user_id=99, conversation_id="agent-conv",
                                               trigger_message_id=response.json()["id"], effective_database_id="ITINVENT")
            if process:
                assert svc.process_next_run()
            with app_session(url) as db:
                runs = list(db.execute(select(AppAiBotRun).order_by(AppAiBotRun.created_at.desc())).scalars())
                return json.loads(runs[0].result_json) if process else queued

        yield SimpleNamespace(client=client, steps=steps, prompts=prompts, sent=sent, request=request, url=url, svc=svc, chat=chat)


def actions(agent):
    with app_session(agent.url) as db:
        return [{"id": row.id, "status": row.status, "action_type": row.action_type,
                 "payload": json.loads(row.payload_json), "result": json.loads(row.result_json)}
                for row in db.execute(select(AppAiPendingAction).order_by(AppAiPendingAction.created_at)).scalars()]


def _seed_shared_report_revisions(agent, tmp_path, monkeypatch):
    """Two real generated report.txt revisions delivered as chat attachments."""
    monkeypatch.setattr(chat_module, 'chat_service', agent.chat)
    monkeypatch.setattr(chat_module.hub_service, 'data_dir', tmp_path, raising=False)
    agent.chat._attachments_root = tmp_path / 'chat_message_attachments'
    agent.chat._upload_sessions_root = tmp_path / 'chat_upload_sessions'
    for path in (agent.chat._attachments_root, agent.chat._upload_sessions_root):
        path.mkdir(exist_ok=True)
    with app_session(agent.url) as db:
        bot = db.get(AppAiBot, 'agent')
        bot.enabled_tools_json = json.dumps([*TOOLS, 'ai.files.create'])
        bot.allow_generated_artifacts = True
    for value in ('version-one', 'version-two'):
        agent.steps[:] = [
            {'tool_calls': [call('ai.files.create', files=[{'format': 'txt', 'file_name': 'report.txt', 'content': value}])]},
            {'answer_markdown': 'Готово, файл приложен к чату.'},
        ]
        result = agent.request(f'Создай файл report.txt с текстом {value}')
        assert result['generated_files_count'] == 1, result
    url = '/api/v1/chat/ai/conversations/agent-conv/documents'
    listing = agent.client.get(url)
    assert listing.status_code == 200, listing.text
    rows = listing.json()['items'][::-1]
    assert [r['file_name'] for r in rows] == ['report.txt', 'report.txt']
    return rows


@pytest.mark.parametrize(('command', 'version', 'index'), [
    ('Отправь этот файл Антоновой', 'latest', 1),
    ('Отлично, теперь отправь предыдущую версию Антоновой по почте', 'previous', 0),
])
def test_shared_worker_generated_versions(agent, tmp_path, monkeypatch, command, version, index):
    rows = _seed_shared_report_revisions(agent, tmp_path, monkeypatch)
    agent.steps[:] = [
        {'tool_calls': [call('office.mail.contacts.resolve', q='Антонова')]},
        {'tool_calls': [call('office.action.mail_send_draft', to=['antonova.op@example.test'], subject='Документ',
                             body='Направляю документ.', attachment_version=version)]},
        {'answer_markdown': 'Готово'},
    ]
    result = agent.request(command)
    assert 'подтвердите' in result['answer_markdown'].lower(), result
    assert 'ai.files.create' not in result['used_tools']
    assert agent.sent == []
    card, = actions(agent)
    pin, = card['payload']['history_documents']
    assert pin['attachment_id'] == rows[index]['attachment_id']
    for _ in range(2):
        response = agent.client.post(f"/api/v1/chat/ai/actions/{card['id']}/confirm")
        assert response.status_code == 200, response.text
        assert response.json()['status'] == 'confirmed'
    sent, = agent.sent
    (name, content), = sent['attachments']
    assert name == 'report.txt' and content.decode('utf-8-sig').strip() == ('version-one', 'version-two')[index]


@pytest.mark.parametrize(('command', 'draft_args'), [
    # Recipient named in the request does not match the single resolved contact.
    ('Отправь этот файл Борисовой',
     {'to': ['antonova.op@example.test'], 'subject': 'Документ', 'body': 'Направляю документ.', 'attachment_version': 'latest'}),
    # Wrong selector for a single-file request.
    ('Отправь этот файл Антоновой',
     {'to': ['antonova.op@example.test'], 'subject': 'Документ', 'body': 'Направляю документ.', 'attachment_version': 'both'}),
    # Extra recipients are never allowed on this route.
    ('Отправь этот файл Антоновой',
     {'to': ['antonova.op@example.test'], 'cc': ['extra@example.test'], 'subject': 'Документ', 'body': 'Направляю документ.', 'attachment_version': 'latest'}),
    # Explicit «по почте» without the structured selector must not create a bare send.
    ('Отправь этот файл Антоновой по почте',
     {'to': ['antonova.op@example.test'], 'subject': 'Документ', 'body': 'Направляю документ.'}),
    # Explicit chat channel with a mail tool call stays rejected.
    ('Отправь этот файл Антоновой в чат',
     {'to': ['antonova.op@example.test'], 'subject': 'Документ', 'body': 'Направляю документ.', 'attachment_version': 'latest'}),
], ids=['mismatched_name', 'wrong_selector_both', 'extra_cc', 'missing_selector_mail', 'explicit_chat_mail'])
def test_shared_worker_rejects_unsafe_document_mail(agent, tmp_path, monkeypatch, command, draft_args):
    _seed_shared_report_revisions(agent, tmp_path, monkeypatch)
    agent.steps[:] = [
        {'tool_calls': [call('office.mail.contacts.resolve', q='Антонова')]},
        {'tool_calls': [call('office.action.mail_send_draft', **draft_args)]},
        {'answer_markdown': 'Готово, письмо отправлено.'},
    ]
    result = agent.request(command)
    assert actions(agent) == [], result
    assert agent.sent == []
    assert 'письмо отправлено' not in result['answer_markdown'].lower()


@pytest.mark.parametrize('tool_id', ['ai.files.create', 'ai.files.report', 'ai.files.convert_document'])
def test_shared_worker_blocks_file_regeneration(agent, tmp_path, monkeypatch, tool_id):
    _seed_shared_report_revisions(agent, tmp_path, monkeypatch)
    agent.steps[:] = [
        {'tool_calls': [call(tool_id, files=[{'format': 'txt', 'file_name': 'report.txt', 'content': 'fake'}])]},
        {'answer_markdown': 'Готово, письмо отправлено.'},
    ]
    result = agent.request('Отправь этот файл Антоновой')
    assert actions(agent) == [], result
    assert agent.sent == []
    assert result.get('generated_files_count') == 0, result
    assert 'Письмо не отправлено.' in result['answer_markdown']
    url = '/api/v1/chat/ai/conversations/agent-conv/documents'
    rows = agent.client.get(url).json()['items']
    assert len(rows) == 2, rows  # exactly the two seeded revisions — nothing regenerated


def test_shared_worker_ignores_delivery_prose_and_legacy_artifacts(agent, tmp_path, monkeypatch):
    _seed_shared_report_revisions(agent, tmp_path, monkeypatch)
    agent.steps[:] = [{'answer_markdown': 'Готово, письмо отправлено.', 'artifacts': [{'file_name': 'report.txt', 'format': 'txt', 'content': 'impostor'}], 'quick_replies': ['Подтвердить отправку', 'Отмена']}]
    result = agent.request('Отправь этот файл Антоновой')
    assert 'Письмо не отправлено.' in result['answer_markdown']
    assert actions(agent) == [] and not agent.sent
    assert result['generated_files_count'] == 0
    assert len(agent.client.get('/api/v1/chat/ai/conversations/agent-conv/documents').json()['items']) == 2


PENDING_URL = "/api/v1/chat/ai/actions/pending"


@pytest.fixture
def maintenance(agent, tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1] / "WEB-itinvent/frontend/e2e/stack"))
    from inventory_fixture import InventoryFixture

    inventory = InventoryFixture(tmp_path)
    monkeypatch.setattr(action_cards.queries, "get_db", lambda db_id: inventory if db_id == "ITINVENT" else pytest.fail("wrong database"))
    monkeypatch.setattr(action_cards, "invalidate_equipment_cache", lambda *args: None)
    monkeypatch.setattr("backend.ai_chat.tools.context.get_available_database_options", lambda: [{"id": "ITINVENT"}])
    perms = [*PERMISSIONS, "database.read", "database.write"]
    work = call("itinvent.action.cartridge_replacement_draft", inv_no="9072", cartridge_model="TN-54")
    stock = call("itinvent.action.consumable_consume_draft", inv_no="9061", qty=1)
    with app_session(agent.url) as db:
        db.get(AppAiBot, "agent").enabled_tools_json = json.dumps([
            *TOOLS, work["tool_id"], stock["tool_id"], "itinvent.equipment.search",
            "itinvent.entity.resolve", "itinvent.consumables.search",
        ])
        db.get(AppUser, 99).custom_permissions_json = json.dumps(perms)
    user = _make_user(permissions=perms)
    user.assigned_database = "ITINVENT"
    agent.client.app.dependency_overrides[deps.get_current_user] = lambda: user
    return SimpleNamespace(
        inventory=inventory, work=work, stock=stock,
        text="Зарегистрируй замену картриджа TN-54 на принтере 9072 и спиши 1 шт. 9061",
        balance=lambda: inventory.execute_query("SELECT QTY FROM ITEMS WHERE ID=61")[0]["QTY"],
    )


def _visible_run_cards(agent):
    response = agent.client.get("/api/v1/chat/conversations/agent-conv/thread-bootstrap", params={"lightweight": 1})
    replies = [m for m in response.json()["items"] if m.get("sender", {}).get("id") == 39]
    assert all(m.get("action_card") for m in replies)
    return {m["action_card"]["id"]: m["id"] for m in replies}


@pytest.mark.parametrize("case", ["together", "sequential", "partial", "omitted", "with_chat"])
def test_compound_maintenance_shows_independent_confirmations(agent, maintenance, case):
    work, stock = maintenance.work, maintenance.stock
    text = maintenance.text
    expected = {"itinvent.works.cartridge"}
    if case == "partial":
        stock["args"]["qty"] = 10
        text = text.replace("1 шт.", "10 шт.")
    if case not in {"partial", "omitted"}:
        expected.add("itinvent.consumable.consume")
    if case in {"together", "partial"}:
        agent.steps.append({"tool_calls": [work, stock]})
    else:
        agent.steps.append({"tool_calls": [work]})
        if case != "omitted":
            agent.steps.append({"tool_calls": [stock]})
    if case == "with_chat":
        text += ", затем напиши Антоновой в чат: Проверьте печать"
        expected.add("chat.message.send")
        agent.steps.append({"tool_calls": [call("chat.users.search", query="Антонова"),
                                            call("chat.action.message_send_draft", peer_user_id=848, text="Проверьте печать")]})
    agent.steps.append({"answer_markdown": "Всё уже выполнено, сообщение отправлено."})
    result = agent.request(text)
    rows = actions(agent)
    assert {row["action_type"] for row in rows} == expected
    assert len(rows) == len(expected) and all(row["status"] == "pending" for row in rows)
    inbox = agent.client.get(PENDING_URL).json()["items"]
    assert len(inbox) == len(expected)
    assert _visible_run_cards(agent) == {item["id"]: item["message_id"] for item in inbox}
    answer = result["answer_markdown"].lower()
    assert "уже выполнено" not in answer and "замен" in answer and "списан" in answer
    if case == "partial":
        assert "недостаточно" in answer
    if case == "omitted":
        assert "не подготов" in answer
    if case == "with_chat":
        assert "чат" in answer
        with chat_session() as db:
            assert not db.scalar(select(ChatMessage.id).where(ChatMessage.body == "Проверьте печать"))
    assert maintenance.balance() == 8
    for item in inbox:
        confirm = item["action_type"] == "itinvent.consumable.consume"
        url = f"/api/v1/chat/ai/actions/{item['id']}/" + ("confirm" if confirm else "cancel")
        assert agent.client.post(url).json()["status"] == ("confirmed" if confirm else "cancelled")
        assert agent.client.post(f"/api/v1/chat/ai/actions/{item['id']}/confirm").json()["status"] == ("confirmed" if confirm else "cancelled")
    assert maintenance.balance() == (7 if "itinvent.consumable.consume" in expected else 8)
    assert not agent.client.get(PENDING_URL).json()["items"]


@pytest.mark.parametrize("resolve", [False, True])
def test_duplicate_beyond_serial_search_source_limit_is_not_a_unique_match(agent, maintenance, resolve):
    with maintenance.inventory.get_connection() as db:
        db.executemany("INSERT INTO ITEMS (ID, INV_NO, SERIAL_NO, CI_TYPE) VALUES (?, ?, ?, 1)",
                       [(n, n, f"WORK-72-{n}") for n in range(10001, 10200)])
        db.execute("INSERT INTO ITEMS (ID, INV_NO, SERIAL_NO, CI_TYPE) VALUES (10200, 10200, 'WORK-72', 1)")
    search = (call("itinvent.entity.resolve", entity="equipment", query="WORK-72") if resolve
              else call("itinvent.equipment.search", query="WORK-72"))
    agent.steps.append({"tool_calls": [search, maintenance.work]})
    result = agent.request("Найди принтер WORK-72 и зарегистрируй замену картриджа TN-54")
    assert result["tool_traces"][0]["result_count"] == 200
    assert not actions(agent)
    assert "уточните" in result["answer_markdown"].lower()


def test_quoted_work_in_chat_body_does_not_request_inventory_drafts(agent, maintenance):
    body = "Зарегистрируй замену картриджа на 9072 и спиши 1 шт. 9061"
    agent.steps.extend([
        {"tool_calls": [call("chat.users.search", query="Антонова"),
                        call("chat.action.message_send_draft", peer_user_id=848, text=body)]},
        {"answer_markdown": "Готово"},
    ])
    result = agent.request(f"Напиши Антоновой в чат: {body}")
    card, = actions(agent)
    assert card["payload"]["text"] == body
    answer = result["answer_markdown"].lower()
    assert "сообщения в чате" in answer and "списание" not in answer and "замена" not in answer


@pytest.mark.parametrize("channel", ["chat", "reply"])
def test_model_cannot_turn_dictated_body_into_separate_stock_card(agent, maintenance, reply_mail, channel):
    with app_session(agent.url) as db:
        db.get(AppAiBot, "agent").enabled_tools_json = json.dumps([
            *TOOLS, "office.mail.get_message", "office.action.mail_reply_draft", maintenance.stock["tool_id"],
        ])
    body = "Спиши 1 шт. 9061"
    if channel == "chat":
        instruction = f"Напиши Антоновой в чат: {body}"
        lookup = call("chat.users.search", query="Антонова")
        message = call("chat.action.message_send_draft", peer_user_id=848, text=body)
    else:
        instruction = f"Ответь на письмо клиента: {body}"
        lookup = call("office.mail.get_message", message_id="incoming-1")
        message = reply_mail.draft
        message["args"]["body"] = body
    agent.steps.extend([
        {"tool_calls": [lookup]}, {"tool_calls": [maintenance.stock, message]},
        {"answer_markdown": "Расходник списан"},
    ])
    result = agent.request(instruction)
    row, = actions(agent)
    assert row["action_type"] == ("office.mail.reply" if channel == "reply" else "chat.message.send")
    assert "списание" not in result["answer_markdown"].lower()
    assert not agent.sent and maintenance.balance() == 8


def test_failed_stock_lookup_never_reports_a_write(agent, maintenance, monkeypatch):
    lookup = action_cards.queries.get_consumables_lookup

    def unavailable(*args, **kwargs):
        if kwargs.get("search_text"):
            raise TimeoutError("stock lookup unavailable")
        return lookup(*args, **kwargs)

    monkeypatch.setattr(action_cards.queries, "get_consumables_lookup", unavailable)
    agent.steps.extend([
        {"tool_calls": [call("itinvent.consumables.search", query="9061"), maintenance.stock]},
        {"answer_markdown": "Картридж списан."},
    ])
    result = agent.request("Найди расходник 9061 и спиши 1 шт.")
    assert not actions(agent) and maintenance.balance() == 8
    assert "списан" not in result["answer_markdown"].lower()
    assert "уточните" in result["answer_markdown"].lower()


@pytest.mark.parametrize("only_chat", [True, False])
def test_compound_maintenance_reports_missing_steps_even_without_inventory_calls(agent, maintenance, only_chat):
    if only_chat:
        agent.steps.append({"tool_calls": [call("chat.users.search", query="Антонова"),
                                            call("chat.action.message_send_draft", peer_user_id=848, text="Проверьте печать")]})
    agent.steps.append({"answer_markdown": "Все три действия выполнены."})
    result = agent.request(maintenance.text + ", затем напиши Антоновой в чат: Проверьте печать")
    answer = result["answer_markdown"].lower()
    assert "выполнены" not in answer
    assert "замена картриджа: черновик не подготовлен" in answer
    assert "списание расходника: черновик не подготовлен" in answer
    assert ("сообщение в чате: ожидает подтверждения" if only_chat else
            "сообщение в чате: черновик не подготовлен") in answer
    assert [row["action_type"] for row in actions(agent)] == (["chat.message.send"] if only_chat else [])
    assert maintenance.balance() == 8


@pytest.mark.parametrize("case", [
    "exact", "parallel", "wrong_device", "reissued", "owner_changed", "stock_moved", "equipment_error", "stock_error",
])
def test_compound_searches_bind_each_draft_to_its_own_result(agent, maintenance, monkeypatch, tmp_path, case):
    inventory = maintenance.inventory
    journal = JSONDataManager(data_dir=tmp_path / "works", database_url=agent.url)
    monkeypatch.setattr("backend.json_db.works.JSONDataManager", lambda: journal)
    monkeypatch.setattr(chat_module, "chat_service", agent.chat)
    search_device = action_cards.queries.search_equipment_by_serial
    search_stock = action_cards.queries.get_consumables_lookup

    def device_rows(*args, **kwargs):
        if case == "equipment_error":
            raise TimeoutError("equipment lookup unavailable")
        rows = search_device(*args, **kwargs)
        with inventory.get_connection() as db:
            if case == "reissued":
                db.execute("UPDATE ITEMS SET ID=172 WHERE ID=72")
            elif case == "owner_changed":
                db.execute("UPDATE ITEMS SET EMPL_NO=78 WHERE ID=72")
        return rows

    def stock_rows(*args, **kwargs):
        if kwargs.get("search_text") and case == "stock_error":
            raise TimeoutError("stock lookup unavailable")
        rows = search_stock(*args, **kwargs)
        if kwargs.get("search_text") and case == "stock_moved":
            with inventory.get_connection() as db:
                db.execute("UPDATE ITEMS SET BRANCH_NO=2, LOC_NO=20 WHERE ID=61")
        return rows

    monkeypatch.setattr(action_cards.queries, "search_equipment_by_serial", device_rows)
    monkeypatch.setattr(action_cards.queries, "get_consumables_lookup", stock_rows)
    lookup = call("itinvent.equipment.search", query="WORK-72")
    if case == "wrong_device":
        lookup = call("itinvent.entity.resolve", entity="equipment", query="WORK-72")
        maintenance.work["args"]["inv_no"] = "9071"
    steps = [
        lookup, maintenance.work,
        call("itinvent.consumables.search", query="9061"),
        call("itinvent.action.consumable_consume_draft", item_id=61, qty=1),
        call("chat.users.search", query="Антонова"),
        call("chat.action.message_send_draft", peer_user_id=848, text="Проверьте печать"),
    ]
    if case == "parallel":
        steps = steps[::2] + steps[1::2]
        agent.steps.extend([{"tool_calls": steps[:3]}, {"tool_calls": steps[3:]}])
    else:
        agent.steps.extend({"tool_calls": [step]} for step in steps)
    agent.steps.append({"answer_markdown": "Всё списано и отправлено."})
    result = agent.request("Найди принтер WORK-72, зарегистрируй замену картриджа TN-54, "
                           "найди расходник 9061 и спиши 1 шт., затем напиши Антоновой в чат: Проверьте печать")
    traces = result["tool_traces"]
    assert [t["tool_id"] for t in traces] == [step["tool_id"] for step in steps]
    for trace, kind in zip(traces[:3] if case == "parallel" else traces[::2], ["equipment_error", "stock_error", None]):
        if case != kind:
            assert trace.get("result_count", trace.get("result_returned_count")) == 1, trace.get("error")
    rows = actions(agent)
    cards = {row["action_type"]: row for row in rows}
    assert len(rows) == len(cards)
    work = cards.get("itinvent.works.cartridge")
    stock = cards.get("itinvent.consumable.consume")
    chat = cards["chat.message.send"]
    assert bool(work) == (case not in {"wrong_device", "reissued", "owner_changed", "equipment_error"})
    assert bool(stock) == (case not in {"stock_moved", "stock_error"})
    if work:
        assert (work["payload"]["equipment_id"], work["payload"]["serial_number"]) == (72, "WORK-72")
    if stock:
        assert (stock["payload"]["item_id"], stock["payload"]["expected_item"]["qty"]) == (61, 8)
    assert chat["payload"]["peer_user_id"] == 848
    assert set(_visible_run_cards(agent)) == {row["id"] for row in rows}
    assert "списано и отправлено" not in result["answer_markdown"]
    if case not in {"exact", "parallel"}:
        assert "не удалось" in result["answer_markdown"].lower()
    assert maintenance.balance() == 8
    assert not journal.load_json("cartridge_replacements.json", default_content=[])
    assert inventory.execute_query("SELECT DESCR FROM ITEMS WHERE SERIAL_NO='WORK-72'")[0]["DESCR"] == "Первая пометка"
    with chat_session() as db:
        assert not db.scalar(select(ChatMessage.id).where(ChatMessage.body == "Проверьте печать"))
    if case == "exact":
        assert len(agent.prompts) == 6  # No model call for a final answer after the last allowed tool round.
        for _ in range(2):
            assert agent.client.post(f"/api/v1/chat/ai/actions/{work['id']}/confirm").json()["status"] == "confirmed"
        record, = journal.load_json("cartridge_replacements.json")
        assert record["serial_number"] == "WORK-72"
        assert maintenance.balance() == 8
        assert agent.client.post(f"/api/v1/chat/ai/actions/{stock['id']}/cancel").json()["status"] == "cancelled"
        for _ in range(2):
            assert agent.client.post(f"/api/v1/chat/ai/actions/{chat['id']}/confirm").json()["status"] == "confirmed"
        with chat_session() as db:
            delivered, = db.scalars(select(ChatMessage).where(ChatMessage.body == "Проверьте печать"))
            assert db.scalar(select(ChatMember.user_id).where(ChatMember.conversation_id == delivered.conversation_id,
                                                               ChatMember.user_id == 848)) == 848
        assert maintenance.balance() == 8


def test_compound_delivery_recovers_after_second_message_commit(agent, maintenance, monkeypatch):
    send = agent.chat.send_message
    replies = []

    def interrupt(**kwargs):
        message = send(**kwargs)
        if kwargs["current_user_id"] == 39:
            replies.append(message["id"])
            if len(replies) == 2:
                raise TimeoutError("lost second message response")
        return message

    monkeypatch.setattr(agent.chat, "send_message", interrupt)
    agent.steps.extend([{"tool_calls": [maintenance.work, maintenance.stock]}, {"answer_markdown": "Готово"}])
    agent.request(maintenance.text)
    assert len(replies) == 2
    assert agent.svc.repair_result_deliveries() == 1
    assert agent.svc.repair_result_deliveries() == 0
    assert len(set(replies)) == 2
    assert set(_visible_run_cards(agent).values()) == set(replies)
    assert len(agent.client.get(PENDING_URL).json()["items"]) == 2
    assert len(actions(agent)) == 2 and maintenance.balance() == 8


@pytest.mark.parametrize("case", ["search", "wrong_row", "ambiguous", "replenish", "insufficient", "partial_number", "plural"])
def test_stock_search_to_confirmation_uses_catalog_evidence(agent, monkeypatch, tmp_path, case):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1] / "WEB-itinvent/frontend/e2e/stack"))
    from inventory_fixture import InventoryFixture

    inventory = InventoryFixture(tmp_path)
    with inventory.get_connection() as db:
        db.executemany("INSERT INTO ITEMS (ID, INV_NO, CI_TYPE, QTY) VALUES (?, ?, 4, 1)",
                       [(i, i) for i in range(10000, 11001)])
        if case == "plural":
            db.execute("UPDATE ITEMS SET QTY=0 WHERE ID=63")
        if case == "partial_number":
            db.execute("UPDATE ITEMS SET INV_NO=19061 WHERE ID=61")
    monkeypatch.setattr(action_cards.queries, "get_db", lambda db_id: inventory if db_id == "ITINVENT" else pytest.fail("wrong database"))
    monkeypatch.setattr(action_cards, "invalidate_equipment_cache", lambda *args: None)
    monkeypatch.setattr("backend.ai_chat.tools.context.get_available_database_options", lambda: [{"id": "ITINVENT"}])
    perms = [*PERMISSIONS, "database.read", "database.write"]
    replenish = case == "replenish"
    tool = "itinvent.action.consumable_qty_draft" if replenish else "itinvent.action.consumable_consume_draft"
    lookup = "itinvent.entity.resolve" if replenish else "itinvent.consumables.search"
    with app_session(agent.url) as db:
        db.get(AppAiBot, "agent").enabled_tools_json = json.dumps([lookup, tool])
        db.get(AppUser, 99).custom_permissions_json = json.dumps(perms)
    user = _make_user(permissions=perms)
    user.assigned_database = "ITINVENT"
    agent.client.app.dependency_overrides[deps.get_current_user] = lambda: user
    query = {"replenish": "9062", "ambiguous": "пробный TN-54", "plural": "картриджи"}.get(case, "9061")
    target = 62 if replenish else 63 if case == "wrong_row" else 61
    qty = 19 if case == "insufficient" else 2
    search = call(lookup, query=query, **({"entity": "consumable"} if replenish else {}))
    change = call(tool, item_id=target, qty=qty)
    agent.steps.extend([{"tool_calls": [search, change]}, {"answer_markdown": "Остаток уже изменён."}])
    instruction = "установи остаток" if replenish else "спиши"
    result = agent.request(f"Найди картридж {query} и {instruction} {qty} шт.")
    assert [t["tool_id"] for t in result["tool_traces"]] == [lookup, tool]
    assert "уже изменён" not in result["answer_markdown"]
    assert len(agent.prompts) == 1
    if case in ("wrong_row", "ambiguous", "insufficient", "partial_number"):
        assert not actions(agent)
        expected = "недостаточно" if case == "insufficient" else "уточните"
        assert expected in result["answer_markdown"].lower()
        return
    row, = actions(agent)
    assert row["status"] == "pending"
    assert "подтвердите" in result["answer_markdown"].lower()
    assert inventory.execute_query("SELECT QTY FROM ITEMS WHERE ID=?", (target,))[0]["QTY"] == (0 if replenish else 8)
    response = agent.client.post(f"/api/v1/chat/ai/actions/{row['id']}/confirm")
    assert response.json()["status"] == "confirmed"
    assert inventory.execute_query("SELECT QTY FROM ITEMS WHERE ID=?", (target,))[0]["QTY"] == (2 if replenish else 6)


@pytest.mark.parametrize("kind", ["status", "location", "transfer", "cleaning"])
@pytest.mark.parametrize("case", ["exact", "other_device", "reissued", "ambiguous", "same_round"])
def test_inventory_search_then_change_waits_for_review(agent, monkeypatch, kind, case):
    tool = "itinvent.action.transfer_draft" if kind == "transfer" else f"itinvent.action.{kind}_change_draft"
    if kind == "cleaning":
        tool = "itinvent.action.pc_cleaning_draft"
    perms = [*PERMISSIONS, "database.read", "database.write"]
    with app_session(agent.url) as db:
        db.get(AppAiBot, "agent").enabled_tools_json = json.dumps(["itinvent.equipment.search", tool])
        db.get(AppUser, 99).custom_permissions_json = json.dumps(perms)
    user = _make_user(permissions=perms)
    user.assigned_database = "ITINVENT"
    agent.client.app.dependency_overrides[deps.get_current_user] = lambda: user
    monkeypatch.setattr("backend.ai_chat.tools.context.get_available_database_options", lambda: [{"id": "ITINVENT"}])
    queries = action_cards.queries
    item = {"id": 10, "inv_no": 8101.0, "serial_no": "LOCAL-1", "model_name": "Ноутбук",
            "status_no": 1, "branch_no": 1, "loc_no": 10, "empl_no": 77}
    other = {**item, "id": 11, "inv_no": 8102.0, "serial_no": "LOCAL-2"}
    found = [item, {**other, "serial_no": "LOCAL-1"}] if case == "ambiguous" else [item]
    by_inv = {"8101": item, "8102": other}
    if case == "reissued":
        by_inv["8101"] = {**other, "inv_no": 8101.0}
    monkeypatch.setattr(queries, "search_equipment_by_serial", lambda serial, db: found if serial == "LOCAL-1" else [])
    monkeypatch.setattr(queries, "get_equipment_by_inv", lambda inv, db: by_inv.get(inv))
    monkeypatch.setattr(queries, "get_work_equipment_candidates", lambda inv_no, **kw: [by_inv[inv_no]])
    monkeypatch.setattr(queries, "get_all_statuses", lambda db: [{"STATUS_NO": 3, "STATUS_NAME": "В эксплуатации"}])
    monkeypatch.setattr(queries, "get_all_branches", lambda db: [{"id": 2, "name": "Юг"}])
    rooms = [{"loc_no": 15, "loc_name": "Кабинет 214", "branch_no": 1},
             {"loc_no": 20, "loc_name": "Кабинет 214", "branch_no": 2}]
    monkeypatch.setattr(queries, "get_all_locations", lambda db, branch_no=None: [
        room for room in rooms if branch_no is None or room["branch_no"] == branch_no
    ])
    monkeypatch.setattr(queries, "is_location_in_branch", lambda loc, branch, db: (loc, branch) == (20, 2))
    monkeypatch.setattr(queries, "get_db", lambda *a, **kw: pytest.fail("No external inventory calls"))
    monkeypatch.setattr(queries, "get_owner_by_no", lambda no, db: {"OWNER_NO": 78, "OWNER_DISPLAY_NAME": "Получатель теста"})
    monkeypatch.setattr("backend.services.app_settings_service.app_settings_service.resolve_transfer_act_reminder_controller",
                        lambda: {"resolved_controller": {"id": 99, "username": "reviewer"}})
    target = ({"new_status": "В эксплуатации"} if kind == "status"
              else {"new_branch": "Юг", "new_location": "Кабинет 214"})
    if kind == "transfer":
        target = {"new_employee": "Получатель теста", "new_employee_no": 78}
    search = call("itinvent.equipment.search", query="LOCAL-1")
    numbers = ["8102"] if case in ("other_device", "same_round") else ["8101", "8101.0"]
    change = call(tool, inv_no=numbers[0]) if kind == "cleaning" else call(tool, inv_nos=numbers, **target)
    if case == "same_round":
        agent.steps.append({"tool_calls": [search, change]})
    else:
        agent.steps.extend([{"tool_calls": [search]}, {"tool_calls": [change]}])
    agent.steps.append({"answer_markdown": "Данные уже изменены."})
    question = "измени статус на «В эксплуатации»" if kind == "status" else "перемести в филиал Юг, кабинет 214"
    if kind == "transfer":
        question = "передай сотруднику Получатель теста (№78)"
    if kind == "cleaning":
        question = "зарегистрируй чистку ПК"
    result = agent.request(f"Найди ноутбук по номеру LOCAL-1, затем {question}")
    assert [t["tool_id"] for t in result["tool_traces"]] == ["itinvent.equipment.search", tool]
    if case != "exact":
        assert not actions(agent)
        assert "уточните" in result["answer_markdown"].lower()
        assert not agent.client.get(PENDING_URL).json()["items"]
        return
    row, = actions(agent)
    assert row["status"] == "pending"
    if kind == "cleaning":
        assert row["payload"]["inv_no"] == "8101" and row["payload"]["equipment_id"] == 10
    else:
        assert row["payload"]["inv_nos"] == ["8101"]
    if kind == "location":
        assert (row["payload"]["new_branch_no"], row["payload"]["new_location_no"]) == (2, 20)
    assert "подтвердите" in result["answer_markdown"].lower()
    assert len(agent.prompts) == 2
    inbox = agent.client.get(PENDING_URL).json()["items"]
    assert [entry["id"] for entry in inbox] == [row["id"]]
    response = agent.client.post(f"/api/v1/chat/ai/actions/{row['id']}/cancel")
    assert response.json()["status"] == "cancelled"
    assert agent.client.post(f"/api/v1/chat/ai/actions/{row['id']}/confirm").json()["status"] == "cancelled"


@pytest.fixture
def helpdesk(agent, monkeypatch):
    monkeypatch.delenv("AI_HELPDESK_EMAIL", raising=False)
    monkeypatch.setenv("AI_HELPDESK_PROJECT_ID", "project-it")
    monkeypatch.setenv("AI_HELPDESK_ASSIGNEE_USER_ID", "848")
    monkeypatch.delenv("AI_HELPDESK_CONTROLLER_USER_ID", raising=False)
    monkeypatch.setattr(action_cards.hub_service, "list_task_projects",
                        lambda **kw: [{"id": "project-it", "name": "ИТ"}])
    created = []
    monkeypatch.setattr(action_cards.hub_service, "create_task",
                        lambda **kw: created.append(kw) or {"id": f"task-{len(created)}"})
    tool = self_service.HelpdeskRequestDraftTool()
    context = AiToolExecutionContext(
        bot_id="agent", bot_title="Assistant", conversation_id="agent-conv", run_id="helpdesk-1",
        user_id=99, user_payload={"id": 99, "role": "viewer", "use_custom_permissions": True,
                                 "custom_permissions": PERMISSIONS},
        effective_database_id=None, enabled_tools=[tool.tool_id], tool_settings={},
    )
    args = self_service.HelpdeskRequestDraftArgs(
        title="Принтер не печатает", description="Ошибка при печати из приложения.\n" * 18 + "Кабинет 214.",
        category="printer", urgent=True, include_computer_info=False,
    )

    def draft():
        result = tool.execute(context=context, args=args)
        assert result.ok, result.error
        return result.data["action_card"]

    return SimpleNamespace(draft=draft, created=created)


@pytest.mark.parametrize("channel", ["task", "mail", "unconfigured", "unclear"])
def test_helpdesk_followup_reports_only_the_actual_draft_without_an_extra_model_call(agent, helpdesk, monkeypatch, channel):
    if channel == "mail":
        monkeypatch.setenv("AI_HELPDESK_EMAIL", "dispatch@example.test")
    if channel == "unconfigured":
        monkeypatch.delenv("AI_HELPDESK_PROJECT_ID")
    with app_session(agent.url) as db:
        db.get(AppAiBot, "agent").enabled_tools_json = json.dumps([*TOOLS, "helpdesk.request_draft"])
    agent.steps.append({"answer_markdown": "Что случилось? Уточните кабинет и устройство."})
    agent.request("Подготовь заявку в ИТ, нужна помощь.")
    assert not actions(agent)
    description = "Не работает" if channel == "unclear" else "В кабинете 214 принтер зажевал бумагу."
    agent.steps.extend([
        {"tool_calls": [call("helpdesk.request_draft", title="Проблема с принтером",
                             description=description, category="printer", include_computer_info=False)]},
        {"answer_markdown": "Заявка уже отправлена, номер 456."},
    ])
    result = agent.request(description)
    answer = result["answer_markdown"]
    assert "456" not in answer
    assert len(agent.prompts) == 2
    assert not agent.sent and not helpdesk.created
    if channel in ("unclear", "unconfigured"):
        assert not actions(agent)
        assert "уточните" in answer.lower() if channel == "unclear" else "не настроен" in answer
        return
    assert "черновик" in answer.lower() and "подтвердите" in answer.lower()
    assert ("письма" in answer) == (channel == "mail")
    row, = actions(agent)
    assert row["status"] == "pending"
    history = agent.client.get("/api/v1/chat/conversations/agent-conv/messages").json()["items"]
    reply = next(item for item in history if item["body"] == answer)
    assert reply["action_card"]["id"] == row["id"]


@pytest.mark.parametrize("setting,value", [
    ("AI_HELPDESK_PROJECT_ID", "another-project"),
    ("AI_HELPDESK_ASSIGNEE_USER_ID", "39"),
    ("AI_HELPDESK_CONTROLLER_USER_ID", "99"),
    ("AI_HELPDESK_EMAIL", "it@example.test"),
])
def test_helpdesk_route_change_never_redirects_old_approval(agent, helpdesk, monkeypatch, setting, value):
    card = helpdesk.draft()
    monkeypatch.setenv(setting, value)
    path = f"/api/v1/chat/ai/actions/{card['id']}/confirm"
    for _ in range(2):
        response = agent.client.post(path)
        assert response.status_code == 200
        assert response.json()["status"] == "failed"
        assert "новую заявку" in response.json()["error_text"]
    assert not helpdesk.created and not agent.sent


def test_helpdesk_cancellation_then_new_exact_task(agent, helpdesk):
    cancelled = helpdesk.draft()
    path = f"/api/v1/chat/ai/actions/{cancelled['id']}"
    assert agent.client.post(path + "/cancel").json()["status"] == "cancelled"
    assert agent.client.post(path + "/confirm").json()["status"] == "cancelled"
    card = helpdesk.draft()
    assert card["id"] != cancelled["id"]
    assert helpdesk.draft()["id"] == card["id"]
    path = f"/api/v1/chat/ai/actions/{card['id']}/confirm"
    assert agent.client.post(path, json={"assignee_user_id": 39}).status_code == 400
    assert not helpdesk.created
    for _ in range(2):
        assert agent.client.post(path).json()["result"]["task_id"] == "task-1"
    created, = helpdesk.created
    assert created["description"] == card["preview"]["task"]["description_preview"]
    assert "Кабинет 214." in created["description"] and "Компьютер:" not in created["description"]
    assert created["title"] == card["preview"]["summary"]
    assert created["assignee_user_id"] == 848 and created["priority"] == "high"
    assert not agent.sent


def test_helpdesk_old_unbound_card_does_not_choose_a_dispatcher_at_confirm(agent, helpdesk):
    card = action_cards.create_pending_action(
        action_type=action_cards.ACTION_HELPDESK_REQUEST_CREATE, conversation_id="agent-conv",
        run_id="old", requester_user_id=99, database_id=None,
        payload={"title": "Принтер не печатает", "description": "Кабинет 214"}, preview={},
    )
    result = agent.client.post(f"/api/v1/chat/ai/actions/{card['id']}/confirm")
    assert result.json()["status"] == "failed"
    assert not helpdesk.created and not agent.sent


def test_helpdesk_two_clients_share_one_task_and_one_result(agent, helpdesk, monkeypatch):
    card = helpdesk.draft()
    entered, release = threading.Event(), threading.Event()
    create = action_cards.hub_service.create_task

    def slow_create(**kwargs):
        entered.set()
        assert release.wait(5)
        return create(**kwargs)

    monkeypatch.setattr(action_cards.hub_service, "create_task", slow_create)
    path = f"/api/v1/chat/ai/actions/{card['id']}/confirm"
    with ThreadPoolExecutor(max_workers=1) as pool:
        first = pool.submit(agent.client.post, path)
        try:
            assert entered.wait(5)
            assert agent.client.post(path).json()["status"] == "executing"
        finally:
            release.set()
        assert first.result(timeout=5).json()["result"]["task_id"] == "task-1"
    assert agent.client.post(path).json()["result"]["task_id"] == "task-1"
    assert len(helpdesk.created) == 1 and not agent.sent


def test_helpdesk_mail_is_bound_to_the_configured_inbox(agent, helpdesk, monkeypatch):
    monkeypatch.setenv("AI_HELPDESK_EMAIL", "it@example.test")
    card = helpdesk.draft()
    assert card["action_type"] == "office.mail.send"
    path = f"/api/v1/chat/ai/actions/{card['id']}/confirm"
    assert agent.client.post(path, json={"cc": ["other@example.test"]}).status_code == 400
    monkeypatch.setenv("AI_HELPDESK_EMAIL", "support@example.test")
    assert agent.client.post(path).json()["status"] == "failed"
    assert not helpdesk.created and not agent.sent
    new_card = helpdesk.draft()
    path = f"/api/v1/chat/ai/actions/{new_card['id']}/confirm"
    for _ in range(2):
        assert agent.client.post(path, json={"body": "Исправленный текст\nКабинет 214."}).json()["status"] == "confirmed"
    sent, = agent.sent
    assert sent["to"] == ["support@example.test"] and sent["cc"] == [] and sent["bcc"] == []
    assert sent["is_html"] is False and sent["body"] == "Исправленный текст\nКабинет 214."
    assert not helpdesk.created


def test_pending_inbox_only_links_live_owned_cards_across_personal_archive(agent):
    now = datetime.now(timezone.utc)
    with chat_session() as db:
        for cid in ("archive", "closed", "left", "revoked", "foreign", "unmapped"):
            db.add(ChatConversation(id=cid, kind="ai", created_by_user_id=99, is_archived=cid == "closed"))
            db.flush()
            db.add(ChatMember(conversation_id=cid, user_id=99, left_at=now if cid == "left" else None))
        db.add(ChatConversationUserState(conversation_id="archive", user_id=99, is_archived=True))
    with app_session(agent.url) as db:
        db.add(AppAiBot(id="legacy", slug="legacy", title="Legacy", bot_user_id=39))
        for cid in ("archive", "closed", "left", "revoked", "foreign"):
            db.add(AppAiBotConversation(bot_id="legacy" if cid == "revoked" else "agent",
                                        user_id=848 if cid == "foreign" else 99, conversation_id=cid))
    with chat_session() as chat_db, app_session(agent.url) as db:
        cases = ("archive", "agent-conv", "closed", "left", "revoked", "foreign", "unmapped",
                 "deleted", "orphan", "expired", "cancelled", "executing", "choice", "wrong", "other")
        for seq, key in enumerate(cases, start=1):
            cid = key if key in {"archive", "closed", "left", "revoked", "foreign", "unmapped"} else "agent-conv"
            chat_db.add(ChatMessage(id=f"msg-{key}", conversation_id=cid, sender_user_id=39,
                                    body="Test", conversation_seq=seq, is_deleted=key == "deleted"))
            db.add(AppAiPendingAction(
                id=key, conversation_id="archive" if key == "wrong" else cid, run_id=f"run-{key}",
                requester_user_id=848 if key == "other" else 99,
                action_type="ai.choice.reply" if key == "choice" else "office.mail.send",
                status=key if key in {"cancelled", "executing"} else "pending",
                message_id=None if key == "orphan" else f"msg-{key}",
                preview_json='{"title":"Private subject","mail":{"body":"Private content"}}',
                created_at=now, expires_at=now + timedelta(minutes=-1 if key == "expired" else 5),
            ))
    response = agent.client.get(PENDING_URL, params={"limit": 1})
    assert response.status_code == 200, response.text
    assert "no-store" in response.headers["cache-control"]
    page = response.json()
    assert len(page["items"]) == 1 and page["next_cursor"]
    item = page["items"][0]
    assert set(item) == {"id", "conversation_id", "message_id", "action_type", "title", "created_at", "expires_at"}
    assert item["title"] == "Отправка письма"
    assert agent.client.post(f"/api/v1/chat/ai/actions/{item['id']}/cancel").json()["status"] == "cancelled"
    # Cancelling page 1 must not skip the next item with an identical deadline.
    tail = agent.client.get(PENDING_URL, params={"cursor": page["next_cursor"], "limit": 1}).json()
    assert not tail["next_cursor"] and len(tail["items"]) == 1
    assert {(i["conversation_id"], i["message_id"]) for i in [item, *tail["items"]]} == {
        ("archive", "msg-archive"), ("agent-conv", "msg-agent-conv"),
    }
    assert agent.client.get(PENDING_URL).json()["items"] == tail["items"]
    with app_session(agent.url) as db:
        assert db.get(AppAiPendingAction, "expired").status == "pending"
    second_user = _make_user(permissions=PERMISSIONS).model_copy(update={"id": 848})
    agent.client.app.dependency_overrides[deps.get_current_user] = lambda: second_user
    assert agent.client.get(PENDING_URL).json() == {"items": [], "next_cursor": None}
    assert agent.client.get(PENDING_URL, params={"cursor": page["next_cursor"]}).status_code == 400
    assert agent.client.post(f"/api/v1/chat/ai/actions/{tail['items'][0]['id']}/confirm").status_code == 403
    assert not agent.sent


def test_pending_inbox_rechecks_permissions_and_rejects_invalid_pagination(agent, monkeypatch):
    for params in ({"limit": 0}, {"limit": 51}, {"cursor": ""}, {"cursor": "x" * 65}):
        assert agent.client.get(PENDING_URL, params=params).status_code == 422
    assert agent.client.get(PENDING_URL, params={"cursor": "missing"}).status_code == 400
    # Both permissions are in the current viewer baseline. Exercise a policy
    # where the role does not supply missing permissions automatically.
    monkeypatch.setattr(deps.authorization_service, "has_permission", lambda *args, **kwargs: False)
    for permission in ("chat.read", "chat.ai.use"):
        agent.client.app.dependency_overrides[deps.get_current_user] = lambda: _make_user(permissions=[permission])
        assert agent.client.get(PENDING_URL).status_code == 403


def test_pending_inbox_distinguishes_mail_by_subject_without_disclosing_message_fields(agent, monkeypatch):
    message = agent.chat.send_message(current_user_id=39, conversation_id="agent-conv", body="Mail")
    preview = {"summary": "Private summary", "mail": {
        "subject": "Отчёт\nдля contact@example.test", "to": ["recipient@example.test"], "body": "Private text",
    }}
    with app_session(agent.url) as db:
        db.add(AppAiPendingAction(
            id="mail", action_type="office.mail.send", status="pending", preview_json=json.dumps(preview),
            conversation_id="agent-conv", message_id=message["id"], run_id="run", requester_user_id=99,
            expires_at=datetime.now(timezone.utc) + timedelta(minutes=5),
        ))
    response = agent.client.get(PENDING_URL)
    assert response.json()["items"][0]["title"] == "Отправка письма: Отчёт для [адрес]"
    assert "example.test" not in response.text and "Private" not in response.text
    original = deps.authorization_service.has_permission
    monkeypatch.setattr(deps.authorization_service, "has_permission",
                        lambda role, permission, **kw: permission != "mail.access" and original(role, permission, **kw))
    assert agent.client.get(PENDING_URL).json()["items"][0]["title"] == "Отправка письма"


def test_link_hydration_identifies_only_visible_incoming_ai_run_replies(agent):
    def send(sender, key):
        return agent.chat.send_message(current_user_id=sender, conversation_id="agent-conv",
                                       body="Example", client_message_id=key, defer_push_notifications=True)["id"]

    answer = send(39, "ai-run:result")
    own = send(99, "ai-run:own")
    deleted = send(39, "ai-run:removed")
    other = send(39, "ai-action:sibling")
    with chat_session() as db:
        db.get(ChatMessage, deleted).is_deleted = True
    response = agent.client.get("/api/v1/chat/conversations/agent-conv/messages/hydrate",
                                params={"message_ids": ",".join([answer, own, deleted, other, "missing"])})
    assert response.status_code == 200, response.text
    assert {row["message_id"]: row["is_ai_run_reply"] for row in response.json()["items"]} == {
        answer: True, own: False, deleted: False, other: False,
    }
    assert not agent.sent and not agent.prompts


def test_cold_history_and_hydration_restore_mail_action(agent):
    message = agent.chat.send_message(current_user_id=39, conversation_id="agent-conv", body="Черновик готов", client_message_id="ai-run:cold-run")
    with app_session(agent.url) as db:
        db.add(AppAiPendingAction(
            id="cold-draft", action_type="office.mail.send", status="pending",
            conversation_id="agent-conv", run_id="cold-run", message_id=message["id"], requester_user_id=99,
            payload_json="{}", preview_json='{"mail":{"to":["recipient@example.test"],"body":"Example"}}',
            result_json="{}", expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
        ))
    for lightweight in (0, 1):
        response = agent.client.get("/api/v1/chat/conversations/agent-conv/thread-bootstrap", params={"lightweight": lightweight})
        assert response.status_code == 200, response.text
        row = next(item for item in response.json()["items"] if item["id"] == message["id"])
        assert row["action_card"]["id"] == "cold-draft"
    response = agent.client.get("/api/v1/chat/conversations/agent-conv/messages/hydrate", params={"message_ids": message["id"]})
    assert response.status_code == 200, response.text
    assert response.json()["items"][0]["action_card"]["status"] == "pending"
    assert response.json()["items"][0]["is_ai_run_reply"] is False
    with app_session(agent.url) as db:
        db.get(AppAiPendingAction, "cold-draft").status = "cancelled"
    response = agent.client.get("/api/v1/chat/conversations/agent-conv/messages/hydrate", params={"message_ids": message["id"]})
    assert response.json()["items"][0]["action_card"]["status"] == "cancelled"
    cached = agent.client.get("/api/v1/chat/conversations/agent-conv/thread-bootstrap", params={"lightweight": 1})
    assert cached.status_code == 200, cached.text
    assert next(item for item in cached.json()["items"] if item["id"] == message["id"])["action_card"]["status"] == "cancelled"
    assert agent.sent == []


def test_mail_confirmation_passes_a_stable_operation_key(agent):
    card = action_cards.build_office_mail_draft(action_type="office.mail.send", conversation_id="agent-conv",
        run_id="mail-key", requester_user_id=99,
        payload={"to": ["recipient@example.test"], "subject": "Example", "body": "Example"})
    for _ in range(2):
        response = agent.client.post(f"/api/v1/chat/ai/actions/{card['id']}/confirm")
        assert response.status_code == 200, response.text
        assert response.json()["status"] == "confirmed"
    assert len(agent.sent) == 1
    assert agent.sent[0]["idempotency_key"] == f"ai-action:{card['id']}"
    assert agent.sent[0]["require_idempotency"] is True


@pytest.fixture
def reply_mail(agent, monkeypatch):
    with app_session(agent.url) as db:
        db.get(AppAiBot, "agent").enabled_tools_json = json.dumps([
            *TOOLS, "office.mail.search", "office.mail.get_message", "office.action.mail_reply_draft",
        ])
    message = {
        "id": "incoming-1", "mailbox_id": "work", "sender": "client@example.test", "subject": "Акт №12",
        "compose_context": {"mailbox_email": "me@example.test", "reply": {"to": ["client@example.test"]}},
    }
    reads = []

    def get_message(**kwargs):
        reads.append(kwargs)
        return json.loads(json.dumps(message))

    monkeypatch.setattr(office.mail_service, "get_message", get_message)
    monkeypatch.setattr(office.mail_service, "list_messages", lambda **kw: {
        "items": [{**message, "sender": "client@example.test", "mailbox_id": "work", "id": "incoming-1"}],
        "total": 1,
    })
    draft = call("office.action.mail_reply_draft", reply_to_message_id="incoming-1", to=["client@example.test"],
                 subject="Re: Акт №12", body="Контакт для сверки: info@example.test")

    def request(instruction="Ответь на письмо об акте: Контакт для сверки: info@example.test", *, search=False):
        read = (call("office.mail.search", q="Акт") if search
                else call("office.mail.get_message", message_id="incoming-1", mailbox_id="work"))
        agent.steps.extend([{"tool_calls": [read]}, {"tool_calls": [draft]}, {"answer_markdown": "Ответ отправлен."}])
        return agent.request(instruction)

    return SimpleNamespace(request=request, message=message, reads=reads, draft=draft)


@pytest.mark.parametrize("case", ["ordinary", "reply_to", "copy", "body_to", "body_cc", "body_bcc",
                                  "different_box", "different_message", "different_sender"])
def test_reply_uses_one_source_and_only_requested_recipients(agent, reply_mail, case):
    args = reply_mail.draft["args"]
    if case.startswith("body_"):
        args[case[5:]] = ["info@example.test"]
    elif case == "different_box":
        args["mailbox_id"] = "other"
    elif case == "different_message":
        reply_mail.message["id"] = "incoming-2"
    elif case == "different_sender":
        reply_mail.message["sender"] = "other@example.test"
    elif case == "reply_to":
        reply_mail.message["compose_context"]["reply"]["to"] = ["service@example.test"]
        args["to"] = ["service@example.test"]
    if case == "copy":
        args["cc"] = ["info@example.test"]
        result = reply_mail.request("Ответь на письмо об акте и поставь в копию info@example.test")
    else:
        result = reply_mail.request(search=case in {"ordinary", "different_message", "different_sender"})
    assert not agent.sent
    assert "ответ отправлен" not in result["answer_markdown"].lower()
    if case not in {"ordinary", "reply_to", "copy"}:
        assert not actions(agent)
        assert "не создан" in result["answer_markdown"].lower()
        return
    row, = actions(agent)
    assert row["action_type"] == "office.mail.reply" and row["status"] == "pending"
    assert row["payload"]["mailbox_id"] == "work"
    assert row["payload"]["reply_to_message_id"] == "incoming-1"
    assert row["payload"]["to"] == args["to"]
    assert row["payload"]["cc"] == args.get("cc", []) and not row["payload"]["bcc"]
    assert "ответ" in result["answer_markdown"].lower()
    assert row["id"] in _visible_run_cards(agent)
    for _ in range(2):
        response = agent.client.post(f"/api/v1/chat/ai/actions/{row['id']}/confirm", json={"body": "Проверено"})
        assert response.status_code == 200 and response.json()["status"] == "confirmed"
    sent, = agent.sent
    assert (sent["reply_to_message_id"], sent["mailbox_id"], sent["body"]) == ("incoming-1", "work", "Проверено")
    assert sent["to"] == args["to"] and sent["cc"] == args.get("cc", []) and not sent["bcc"]
    assert sent["idempotency_key"] == f"ai-action:{row['id']}"


@pytest.mark.parametrize("case", ["no_tools", "read_only", "quoted", "separate", "fast_read"])
def test_reply_result_reports_real_actions_not_dictated_work(agent, reply_mail, monkeypatch, case):
    instruction = "Ответь на письмо клиента: Проверено"
    if case == "read_only":
        agent.steps.append({"tool_calls": [call("office.mail.get_message", message_id="incoming-1")]})
    if case in {"no_tools", "read_only"}:
        agent.steps.append({"answer_markdown": "Ответ отправлен."})
        answer = agent.request(instruction)["answer_markdown"].lower()
        assert not agent.sent and not actions(agent)
        assert "ответ отправлен" not in answer and "не создан" in answer
        return
    if case == "quoted":
        instruction = "Ответь на письмо клиента: Спиши картридж и создай задачу на проверку печати"
    if case == "separate":
        instruction = "Создай задачу на проверку печати и ответь на письмо клиента: Проверено"
    if case == "fast_read":
        monkeypatch.setattr(ai_module, "AI_READ_FAST_PATH_ENABLED", True)
    answer = reply_mail.request(instruction, search=case == "fast_read")["answer_markdown"].lower()
    row, = actions(agent)
    assert row["action_type"] == "office.mail.reply" and not agent.sent
    assert "ответ" in answer and "списание" not in answer
    if case == "separate":
        assert "создание задачи: черновик не подготовлен" in answer
    else:
        assert "создание задачи" not in answer


@pytest.mark.parametrize("change", ["mailbox_id", "reply_to_message_id", "to", "bcc"])
def test_reply_edit_cannot_redirect_the_thread(agent, reply_mail, change):
    reply_mail.request()
    row, = actions(agent)
    value = ["other@example.test"] if change in {"to", "bcc"} else "other"
    response = agent.client.post(f"/api/v1/chat/ai/actions/{row['id']}/confirm", json={change: value})
    assert not agent.sent
    assert response.status_code == 400
    assert actions(agent) == [row]


@pytest.mark.parametrize("change", ["none", "new_id", "reply_to_changed", "reply_to_disabled"])
def test_reply_confirmation_reads_past_the_mail_detail_cache(agent, reply_mail, monkeypatch, change):
    service = MailService(database_url=agent.url)
    monkeypatch.setattr(office, "mail_service", service)
    monkeypatch.setattr(action_cards, "mail_service", service)
    monkeypatch.setattr(service, "send_message", lambda **kw: agent.sent.append(kw) or {"ok": True})
    monkeypatch.setenv("MAIL_USE_REPLY_TO", "0" if change == "reply_to_disabled" else "1")
    sender = SimpleNamespace(email_address="client@example.test", name="Клиент")
    target = SimpleNamespace(email_address="desk@example.test", name="Диспетчер")
    item = SimpleNamespace(id="e-12", message_id="<id-12@example.test>", subject="Акт №12", sender=sender,
                           reply_to=[target], to_recipients=[], cc_recipients=[], bcc_recipients=[], attachments=[],
                           body="Акт", text_body="Акт")
    anchor = service._encode_message_id("inbox", item.id, "work")
    reads = []

    def read(**kw):
        reads.append(kw)
        return {"item": item, "folder_key": "inbox", "exchange_id": "e-12",
                "profile": {"email": "me@example.test", "mailbox_id": "work"}}

    monkeypatch.setattr(service, "_get_message_context", read)
    recipient = sender.email_address if change == "reply_to_disabled" else target.email_address
    agent.steps.extend([
        {"tool_calls": [call("office.mail.get_message", message_id=anchor)]},
        {"tool_calls": [call("office.action.mail_reply_draft", reply_to_message_id=anchor,
                             to=[recipient], subject="Re: Акт №12", body="Проверено")]},
        {"answer_markdown": "Ответ отправлен"},
    ])
    agent.request("Ответь на письмо об акте: Проверено")
    row, = actions(agent)
    assert len(reads) == 1 and not agent.sent
    if change == "new_id":
        item.message_id = "<different@example.test>"
    elif change == "reply_to_changed":
        item.reply_to = [sender]
    for _ in range(2):
        response = agent.client.post(f"/api/v1/chat/ai/actions/{row['id']}/confirm")
        assert response.status_code == 200
    assert len(reads) == 2
    if change in {"new_id", "reply_to_changed"}:
        assert response.json()["status"] == "failed" and not agent.sent
    else:
        sent, = agent.sent
        assert sent["to"] == [recipient] and sent["reply_to_message_id"] == anchor


@pytest.mark.parametrize("case", ["latest", "older", "as_new", "cc_as_bcc", "tied", "other_sender", "other_only"])
def test_reply_to_latest_does_not_change_thread_or_copy_role(agent, reply_mail, monkeypatch, case):
    latest = reply_mail.message
    older = {**latest, "id": "incoming-0", "subject": "Акт №11"}
    if case in {"other_sender", "other_only"}:
        older["sender"] = "another@example.test"
        older["compose_context"] = {"reply": {"to": [older["sender"]]}}
        older["received_at"] = "2026-05-02T07:05:00Z"
    rows = [
        {"received_at": "2026-05-02T10:01:00+03:00" if case == "tied" else "2026-05-02T10:00:00+03:00", **older},
        {**latest, "received_at": "2026-05-02T07:01:00Z"},
    ]
    if case == "other_only":
        rows = rows[:1]
    monkeypatch.setattr(office.mail_service, "list_messages", lambda **kw: {
        "items": rows, "total": len(rows),
    })
    monkeypatch.setattr(office.mail_service, "get_message", lambda **kw: (
        latest if kw["message_id"] == latest["id"] else older
    ))
    draft = reply_mail.draft
    if case in {"older", "other_sender", "other_only"}:
        draft["args"]["reply_to_message_id"] = older["id"]
        draft["args"]["to"] = [older["sender"]]
    if case == "as_new":
        draft["tool_id"] = "office.action.mail_send_draft"
        draft["args"].pop("reply_to_message_id")
    draft["args"]["bcc" if case == "cc_as_bcc" else "cc"] = ["boss@example.test"]
    result = reply_mail.request(
        "Ответь на последнее письмо от client@example.test и поставь в копию boss@example.test: Акт проверен",
        search=True,
    )
    assert not agent.sent
    if case != "latest":
        assert not actions(agent) and "не создан" in result["answer_markdown"].lower()
    else:
        row, = actions(agent)
        assert row["payload"]["reply_to_message_id"] == "incoming-1"
        assert row["payload"]["cc"] == ["boss@example.test"]


@pytest.mark.parametrize("case", ["no_search", "empty", "page_two", "only_one_of_many", "question"])
def test_opening_a_message_does_not_prove_it_is_the_latest(agent, reply_mail, monkeypatch, case):
    item = {**reply_mail.message, "received_at": "2026-05-01T10:00:00Z"}
    if case not in {"no_search", "question"}:
        monkeypatch.setattr(office.mail_service, "list_messages", lambda **kw: {
            "items": [] if case == "empty" else [item], "total": 0 if case == "empty" else 5,
            "offset": kw["offset"], "has_more": case != "empty",
        })
        agent.steps.append({"tool_calls": [call("office.mail.search", offset=1 if case == "page_two" else 0)]})
    instruction = ("Как ответить на письмо клиента?" if case == "question"
                   else "Ответь на последнее письмо клиента: Акт проверен")
    reply_mail.request(instruction)
    assert not actions(agent) and not agent.sent


@pytest.mark.parametrize("change", ["sender", "id", "mailbox_id", "subject", "reply_to", "unavailable"])
def test_reply_rechecks_original_before_delivery(agent, reply_mail, monkeypatch, change):
    reply_mail.request()
    row, = actions(agent)
    if change == "unavailable":
        def offline(**kwargs):
            raise TimeoutError("test unavailable")
        monkeypatch.setattr(office.mail_service, "get_message", offline)
    elif change == "reply_to":
        reply_mail.message["compose_context"]["reply"]["to"] = ["other@example.test"]
    else:
        reply_mail.message[change] = "other"
    for _ in range(2):
        response = agent.client.post(f"/api/v1/chat/ai/actions/{row['id']}/confirm")
        assert not agent.sent
        card = response.json()
        assert card["status"] == "failed" and "не отправлен" in card["error_text"].lower()
        assert not card["result"].get("send_outcome")


@pytest.mark.parametrize("change", ["body", "new_message", "another_box"])
def test_reply_correction_keeps_original_thread(agent, reply_mail, change):
    reply_mail.request()
    old, = actions(agent)
    draft = reply_mail.draft
    draft["args"]["body"] = "Исправлено"
    if change == "new_message":
        draft["tool_id"] = "office.action.mail_send_draft"
        draft["args"].pop("reply_to_message_id")
    elif change == "another_box":
        draft["args"]["mailbox_id"] = "personal"
    agent.steps.extend([{"tool_calls": [draft]}, {"answer_markdown": "Исправлено"}])
    agent.request("Исправь текст ответа")
    assert not agent.sent
    if change != "body":
        assert actions(agent) == [old]
        return
    replaced, current = actions(agent)
    assert replaced["status"] == "cancelled" and current["status"] == "pending"
    assert current["payload"]["body"] == "Исправлено"
    assert current["payload"]["mailbox_id"] == "work"
    assert current["payload"]["reply_to_message_id"] == "incoming-1"


def test_mail_edits_are_durable_before_external_send(agent, monkeypatch):
    card = action_cards.build_office_mail_draft(action_type="office.mail.send", conversation_id="agent-conv",
        run_id="edited-mail", requester_user_id=99,
        payload={"to": ["recipient@example.test"], "subject": "Original", "body": "Original"})
    def send(**kwargs):
        with app_session(agent.url) as db:
            current = db.get(AppAiPendingAction, card["id"])
            assert current.status == "executing"
            assert json.loads(current.payload_json)["body"] == kwargs["body"] == "Confirmed edit"
        agent.sent.append(kwargs)
        return {"ok": True, "message_id": "edited-sent"}
    monkeypatch.setattr(action_cards.mail_service, "send_message", send)
    response = agent.client.post(f"/api/v1/chat/ai/actions/{card['id']}/confirm", json={"body": "Confirmed edit"})
    assert response.status_code == 200, response.text
    assert response.json()["status"] == "confirmed"
    assert len(agent.sent) == 1


def test_unknown_mail_send_is_not_offered_as_a_safe_failure_or_repeated(agent, monkeypatch):
    from backend.services.mail_service import MailServiceError
    card = action_cards.build_office_mail_draft(action_type="office.mail.send", conversation_id="agent-conv",
        run_id="unknown-mail", requester_user_id=99,
        payload={"to": ["recipient@example.test"], "subject": "Example", "body": "Example"})
    def send(**kwargs):
        agent.sent.append(kwargs)
        raise MailServiceError("Ambiguous timeout", code="MAIL_SEND_UNKNOWN", status_code=409)
    monkeypatch.setattr(action_cards.mail_service, "send_message", send)
    for _ in range(2):
        response = agent.client.post(f"/api/v1/chat/ai/actions/{card['id']}/confirm")
        assert response.status_code == 200, response.text
        assert response.json()["status"] == "failed"
        assert response.json()["result"]["send_outcome"] == "unknown"
        assert "могло быть отправлено" in response.json()["error_text"]
    assert len(agent.sent) == 1


@pytest.mark.parametrize("ledger_status,expected", [("sent", "confirmed"), ("processing", "failed")])
def test_confirmation_recovers_after_crash_without_resending(agent, ledger_status, expected):
    from backend.appdb.models import AppMailSendIdempotency
    card = action_cards.build_office_mail_draft(action_type="office.mail.send", conversation_id="agent-conv",
        run_id="crashed-mail", requester_user_id=99,
        payload={"to": ["recipient@example.test"], "subject": "Example", "body": "Example"})
    # Persist the state left by a process killed after Exchange/ledger work,
    # before the final action transaction. The HTTP retry must only reconcile.
    with app_session(agent.url) as db:
        row = db.get(AppAiPendingAction, card["id"])
        row.status = "executing"
        row.updated_at = datetime.now(timezone.utc) - timedelta(minutes=6)
        db.add(AppMailSendIdempotency(id="crash-ledger", user_id=99, mailbox_id="primary",
            idempotency_key=f"ai-action:{card['id']}", request_payload_hash="test-hash", status=ledger_status,
            response_json=json.dumps({"ok": True, "message_id": "accepted-before-crash"}) if ledger_status == "sent" else "{}"))
    response = agent.client.post(f"/api/v1/chat/ai/actions/{card['id']}/confirm")
    assert response.status_code == 200, response.text
    assert response.json()["status"] == expected
    if ledger_status == "sent":
        assert response.json()["result"]["message_id"] == "accepted-before-crash"
    else:
        assert response.json()["result"]["send_outcome"] == "unknown"
    assert agent.sent == []


@pytest.mark.parametrize("crash_window", ["action_only", "message_unlinked", "message_linked"])
def test_worker_repairs_saved_draft_after_restart_without_llm_or_send(agent, monkeypatch, crash_window):
    from backend.chat import realtime_side_effects
    queued = agent.request("Напиши письмо", process=False)
    run_id = queued["run_id"]
    card = action_cards.build_office_mail_draft(action_type="office.mail.send", conversation_id="agent-conv",
        run_id=run_id, requester_user_id=99,
        payload={"to": ["recipient@example.test"], "subject": "Example", "body": "Example"})
    if crash_window != "action_only":
        message = agent.chat.send_message(current_user_id=39, conversation_id="agent-conv",
            body="Черновик готов", client_message_id=f"ai-run:{run_id}", defer_push_notifications=True)
        if crash_window == "message_linked":
            action_cards.attach_run_actions_to_message(run_id=run_id, message_id=message["id"])
    with app_session(agent.url) as db:
        run = db.get(AppAiBotRun, run_id)
        run.status = "running"
        run.updated_at = datetime.now(timezone.utc) - timedelta(hours=2)
    monkeypatch.setattr(realtime_side_effects, "chat_service", agent.chat)
    monkeypatch.setattr(agent.svc, "_enqueue_message_side_effects_after_send",
        ai_module.AiChatService._enqueue_message_side_effects_after_send.__get__(agent.svc))
    assert agent.svc.repair_result_deliveries() == 1
    assert agent.svc.repair_result_deliveries() == 0
    history = agent.client.get("/api/v1/chat/conversations/agent-conv/thread-bootstrap", params={"lightweight": 1})
    assert history.status_code == 200, history.text
    results = [item for item in history.json()["items"] if item.get("action_card")]
    assert len(results) == 1
    assert results[0]["action_card"]["id"] == card["id"]
    assert results[0]["action_card"]["status"] == "pending"
    assert agent.prompts == agent.sent == []


def test_two_clients_confirm_the_same_mail_without_second_send(agent, monkeypatch):
    entered, release = threading.Event(), threading.Event()
    card = action_cards.build_office_mail_draft(action_type="office.mail.send", conversation_id="agent-conv",
        run_id="concurrent-mail", requester_user_id=99,
        payload={"to": ["recipient@example.test"], "subject": "Example", "body": "Example"})
    def send(**kwargs):
        agent.sent.append(kwargs)
        entered.set()
        assert release.wait(5), "The competing confirmation did not finish"
        return {"ok": True, "message_id": "one-send"}
    monkeypatch.setattr(action_cards.mail_service, "send_message", send)
    path = f"/api/v1/chat/ai/actions/{card['id']}/confirm"
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(agent.client.post, path)
        try:
            assert entered.wait(5)
            second = agent.client.post(path)
            assert second.status_code == 200, second.text
            assert second.json()["status"] == "executing"
        finally:
            release.set()
        assert first.result(timeout=5).json()["status"] == "confirmed"
    assert len(agent.sent) == 1


def test_expired_mail_cannot_be_confirmed_from_an_old_client(agent):
    card = action_cards.build_office_mail_draft(action_type="office.mail.send", conversation_id="agent-conv",
        run_id="expired-mail", requester_user_id=99,
        payload={"to": ["recipient@example.test"], "subject": "Example", "body": "Example"})
    with app_session(agent.url) as db:
        db.get(AppAiPendingAction, card["id"]).expires_at = datetime.now(timezone.utc) - timedelta(seconds=1)
    response = agent.client.post(f"/api/v1/chat/ai/actions/{card['id']}/confirm")
    assert response.status_code == 200, response.text
    assert response.json()["status"] == "expired"
    assert agent.sent == []


def test_transient_attachment_failure_is_repaired_with_an_enriched_event(agent, monkeypatch):
    from backend.chat import realtime_side_effects
    original = action_cards.attach_run_actions_to_message
    attempts = 0
    def attach(**kwargs):
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise RuntimeError("Temporary APP connection failure")
        return original(**kwargs)
    monkeypatch.setattr(action_cards, "attach_run_actions_to_message", attach)
    monkeypatch.setattr(realtime_side_effects, "chat_service", agent.chat)
    monkeypatch.setattr(agent.svc, "_enqueue_message_side_effects_after_send",
        ai_module.AiChatService._enqueue_message_side_effects_after_send.__get__(agent.svc))
    events = []
    monkeypatch.setattr(agent.svc, "_enqueue_realtime_jobs", lambda jobs: events.extend(jobs))
    agent.steps.extend([
        {"tool_calls": [call("office.mail.contacts.resolve", q="Антонова"),
                        call("office.action.mail_send_draft", to=["antonova.op@example.test"], subject="Example", body="Example")]},
        {"answer_markdown": "Готово"},
    ])
    result = agent.request("Напиши письмо Антоновой")
    assert "Восстанавливаю" in result["answer_markdown"]
    before = [job for job in events if job["event_type"] == "chat.message.created" and job["target_user_id"] == 99]
    assert len(before) == 1 and not before[0]["payload"].get("action_card")
    assert agent.svc.repair_result_deliveries() == 1
    after = [job for job in events if job["event_type"] == "chat.message.created" and job["target_user_id"] == 99]
    assert len(after) == 2
    assert after[1]["payload"]["id"] == after[0]["payload"]["id"]
    assert after[1]["payload"]["action_card"]["status"] == "pending"
    assert after[0]["dedupe_key"] != after[1]["dedupe_key"]
    assert agent.svc.repair_result_deliveries() == 0
    assert agent.sent == []


def test_parallel_recovery_keeps_one_reply_and_one_card(agent, monkeypatch, caplog):
    from backend.chat import realtime_side_effects
    queued = agent.request("Напиши письмо", process=False)
    action_cards.build_office_mail_draft(action_type="office.mail.send", conversation_id="agent-conv",
        run_id=queued["run_id"], requester_user_id=99,
        payload={"to": ["recipient@example.test"], "subject": "Example", "body": "Example"})
    with app_session(agent.url) as db:
        run = db.get(AppAiBotRun, queued["run_id"])
        run.status = "running"
        run.updated_at = datetime.now(timezone.utc) - timedelta(hours=2)
    monkeypatch.setattr(realtime_side_effects, "chat_service", agent.chat)
    monkeypatch.setattr(agent.svc, "_enqueue_message_side_effects_after_send",
        ai_module.AiChatService._enqueue_message_side_effects_after_send.__get__(agent.svc))
    gate = threading.Barrier(2)
    def recover(_):
        gate.wait(timeout=5)
        return agent.svc.repair_result_deliveries()
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(recover, range(2)))
    assert any(results)
    assert "AI result delivery repair failed" not in caplog.text
    response = agent.client.get("/api/v1/chat/conversations/agent-conv/thread-bootstrap", params={"lightweight": 1})
    assert response.status_code == 200, response.text
    replies = [item for item in response.json()["items"] if item.get("sender", {}).get("id") == 39]
    assert len(replies) == 1
    assert replies[0]["action_card"]["status"] == "pending"
    assert agent.prompts == agent.sent == []


def test_generic_retry_after_unknown_send_does_not_create_another_letter(agent, monkeypatch):
    from backend.services.mail_service import MailServiceError
    agent.steps.extend([
        {"tool_calls": [call("office.mail.contacts.resolve", q="Антонова"),
                        call("office.action.mail_send_draft", to=["antonova.op@example.test"], subject="Example", body="Example")]},
        {"answer_markdown": "Готово"},
    ])
    agent.request("Напиши письмо Антоновой")
    card = actions(agent)[0]
    def uncertain(**kwargs):
        agent.sent.append(kwargs)
        raise MailServiceError("Unknown result", code="MAIL_SEND_UNKNOWN", status_code=409)
    monkeypatch.setattr(action_cards.mail_service, "send_message", uncertain)
    response = agent.client.post(f"/api/v1/chat/ai/actions/{card['id']}/confirm")
    assert response.json()["result"]["send_outcome"] == "unknown"
    prompt_count = len(agent.prompts)
    result = agent.request("Давай ещё раз")
    assert "результат" in result["answer_markdown"].lower()
    assert "повтор" in result["answer_markdown"].lower()
    assert len(actions(agent)) == 1
    assert len(agent.prompts) == prompt_count
    assert len(agent.sent) == 1


def test_large_repeated_context_finishes_recipient_lookup_and_draft(agent, monkeypatch):
    responses = [
        {"tool_calls": [call("office.mail.contacts.resolve", q="Антонова")]},
        {"tool_calls": [call("office.action.mail_send_draft", to=["antonova.op@example.test"],
                             subject="ЗУП", body="Добавьте employee@example.test в ЗУП")]},
        {"answer_markdown": "Готово"},
    ]
    calls = []
    def complete(**kwargs):
        calls.append(kwargs)
        return responses.pop(0), {"prompt_tokens": 16000, "completion_tokens": 200}
    monkeypatch.setattr(ai_module.openrouter_client, "complete_json", complete)
    result = agent.request("Напиши письмо Антоновой: добавьте employee@example.test в ЗУП")
    assert len(calls) == 3
    assert len(actions(agent)) == 1
    assert "подтвердите" in result["answer_markdown"]
    messages = agent.client.get("/api/v1/chat/conversations/agent-conv/messages").json()["items"]
    reply = next(item for item in messages if item["body"] == result["answer_markdown"])
    assert reply["action_card"]["id"] == actions(agent)[0]["id"]
    assert agent.sent == []


@pytest.mark.parametrize("text", ["Давай еще раз", "Попробуй снова", "Не вижу черновик"])
def test_retry_redisplays_same_pending_draft_without_llm_or_send(agent, text):
    old = action_cards.build_office_mail_draft(action_type="office.mail.send", conversation_id="agent-conv",
        run_id="legacy", requester_user_id=99,
        payload={"to": ["antonova.op@example.test"], "subject": "ЗУП", "body": "Добавьте employee@example.test"})
    result = agent.request(text)
    assert len(actions(agent)) == 1
    assert actions(agent)[0]["status"] == "pending"
    assert actions(agent)[0]["payload"]["body"] == "Добавьте employee@example.test"
    response = agent.client.get("/api/v1/chat/conversations/agent-conv/messages")
    assert response.status_code == 200
    reply = next(item for item in response.json()["items"] if item["body"] == result["answer_markdown"])
    assert reply["action_card"]["id"] == old["id"]
    assert datetime.fromisoformat(reply["action_card"]["expires_at"]).replace(tzinfo=timezone.utc) == (
        datetime.fromisoformat(old["expires_at"]).replace(tzinfo=timezone.utc))
    assert agent.prompts == []
    assert agent.sent == []


@pytest.mark.parametrize("usage", [
    {"prompt_tokens": 31000, "completion_tokens": 10},
    {"prompt_tokens": 10, "completion_tokens": 31000},
])
def test_token_limits_still_stop_work_before_creating_a_draft(agent, monkeypatch, usage):
    responses = [
        {"tool_calls": [call("office.mail.contacts.resolve", q="Антонова"),
                        call("office.action.mail_send_draft", to=["antonova.op@example.test"], subject="ЗУП", body="Письмо")]},
    ]
    def complete(**kwargs):
        return responses.pop(0), usage
    monkeypatch.setattr(ai_module.openrouter_client, "complete_json", complete)
    result = agent.request("Напиши письмо Антоновой")
    assert actions(agent) == []
    assert result["tool_traces"] == []
    assert "лимит" in result["answer_markdown"]
    assert agent.sent == []


def test_retry_with_several_pending_drafts_asks_which_one(agent):
    for name in ("first", "second"):
        action_cards.build_office_mail_draft(action_type="office.mail.send", conversation_id="agent-conv",
            run_id=name, requester_user_id=99,
            payload={"to": ["antonova.op@example.test"], "subject": name, "body": "Письмо"})
    result = agent.request("Давай ещё раз")
    assert "несколько" in result["answer_markdown"].lower()
    assert all(card["status"] == "pending" for card in actions(agent))
    assert agent.prompts == []
    assert agent.sent == []


def test_generic_retry_does_not_redisplay_a_letter_after_an_unrelated_request(agent):
    agent.steps.extend([
        {"tool_calls": [call("office.mail.contacts.resolve", q="Антонова"),
                        call("office.action.mail_send_draft", to=["antonova.op@example.test"], subject="ЗУП", body="Письмо")]},
        {"answer_markdown": "Готово"},
    ])
    agent.request("Напиши письмо Антоновой")
    agent.steps.append({"answer_markdown": "Данные техники недоступны."})
    agent.request("Покажи технику сотрудника")
    agent.steps.append({"answer_markdown": "Данные техники всё ещё недоступны."})
    result = agent.request("Давай ещё раз")
    assert result["answer_markdown"] == "Данные техники всё ещё недоступны."
    assert len(actions(agent)) == 1
    assert actions(agent)[0]["status"] == "pending"
    assert agent.sent == []


def test_retry_cannot_redisplay_a_draft_confirmed_during_publication(agent, monkeypatch):
    old = action_cards.build_office_mail_draft(action_type="office.mail.send", conversation_id="agent-conv",
        run_id="legacy", requester_user_id=99,
        payload={"to": ["antonova.op@example.test"], "subject": "ЗУП", "body": "Письмо"})
    original = action_cards.redisplay_pending_action
    def raced(**kwargs):
        with app_session(agent.url) as db:
            db.get(AppAiPendingAction, old["id"]).status = "confirmed"
        return original(**kwargs)
    monkeypatch.setattr(action_cards, "redisplay_pending_action", raced)
    result = agent.request("Давай ещё раз")
    assert "уже отправлен" in result["answer_markdown"]
    messages = agent.client.get("/api/v1/chat/conversations/agent-conv/messages").json()["items"]
    assert any(item["body"] == result["answer_markdown"] for item in messages)
    assert not any("Показываю" in item["body"] for item in messages)
    assert actions(agent)[0]["status"] == "confirmed"
    assert agent.sent == []


def test_worker_realtime_response_contains_the_persisted_draft(agent, monkeypatch):
    from backend.chat import realtime_side_effects
    monkeypatch.setattr(realtime_side_effects, "chat_service", agent.chat)
    deliveries = []
    monkeypatch.setattr(agent.svc, "_enqueue_message_side_effects_after_send",
                        ai_module.AiChatService._enqueue_message_side_effects_after_send.__get__(agent.svc))
    monkeypatch.setattr(agent.svc, "_enqueue_realtime_jobs", lambda jobs: deliveries.extend(jobs))
    agent.steps.extend([
        {"tool_calls": [call("office.mail.contacts.resolve", q="Антонова"),
                        call("office.action.mail_send_draft", to=["antonova.op@example.test"], subject="ЗУП", body="Письмо")]},
        {"answer_markdown": "Готово"},
    ])
    result = agent.request("Напиши письмо Антоновой")
    message = next(job["payload"] for job in deliveries
                   if job["event_type"] == "chat.message.created" and job["target_user_id"] == 99)
    assert message["body"] == result["answer_markdown"]
    assert message["action_card"]["id"] == actions(agent)[0]["id"]
    assert message["action_card"]["status"] == "pending"
    assert agent.sent == []


@pytest.mark.parametrize("employee_email", [None, "invented@example.test", "employee@example.test"])
def test_employee_email_in_mail_body_must_be_present_and_verified(agent, employee_email):
    body = "Прошу внести почтовый электронный адрес сотрудника Лэйлы Гарифуллиной"
    if employee_email:
        body += f": {employee_email}"
    agent.steps.extend([
        {"tool_calls": [call("office.mail.contacts.resolve", q="Антонова"),
                        call("office.action.mail_send_draft", to=["antonova.op@example.test"], subject="ЗУП", body=body)]},
        {"answer_markdown": "Черновик готов"},
    ])
    result = agent.request("Напиши Антоновой письмо: нужно внести почтовый электронный адрес Лэйлы Гарифуллиной. employee@example.test")
    if employee_email == "employee@example.test":
        assert len(actions(agent)) == 1
        assert "подтвердите" in result["answer_markdown"]
    else:
        assert actions(agent) == []
        assert "Черновик не создан" in result["answer_markdown"]
        assert "адрес" in result["answer_markdown"].lower()
    assert agent.sent == []


def test_claude_transport_keeps_recipient_arguments_through_http_worker(agent, monkeypatch):
    from shared.llm import OpenRouterClient

    with app_session(agent.url) as db:
        db.get(AppAiBot, "agent").model = "anthropic/claude-haiku-5.5"
    responses = [
        {"tool_calls": [call("office.mail.contacts.resolve", q="Антонова Ольга Павловна")]},
        {"tool_calls": [call("office.action.mail_send_draft", to=["antonova.op@example.test"], subject="ЗУП", body="Добавить почту")]},
        {"answer_markdown": "Черновик подготовлен"},
    ]
    formats = []
    def provider(**kwargs):
        formats.append(kwargs["response_format"]["type"])
        payload = responses.pop(0)
        # RouterAI accepts this schema but silently closes arbitrary args maps.
        if kwargs["response_format"]["type"] == "json_schema":
            for item in payload.get("tool_calls", []):
                item["args"] = {}
        content = json.dumps(payload, ensure_ascii=False)
        usage = SimpleNamespace(prompt_tokens=1, completion_tokens=1, total_tokens=2)
        if kwargs.get("stream"):
            # A non-iterable mock triggers a fallback request and consumes the next tool turn.
            return iter([
                SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content=part))])
                for part in (content[:len(content) // 2], content[len(content) // 2:])
            ] + [SimpleNamespace(choices=[], usage=usage)])
        return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=content))], usage=usage)
    client = ai_module.openrouter_client
    monkeypatch.setattr(client, "_build_client", lambda **kwargs: SimpleNamespace(
        chat=SimpleNamespace(completions=SimpleNamespace(create=provider))))
    monkeypatch.setattr(client, "complete_json", OpenRouterClient.complete_json.__get__(client))
    result = agent.request("Напиши письмо Антоновой Ольге Павловне: добавьте почту в ЗУП")
    cards = actions(agent)
    assert len(cards) == 1
    assert cards[0]["status"] == "pending"
    assert cards[0]["payload"]["to"] == ["antonova.op@example.test"]
    assert result["tool_traces"][0]["args"]["q"] == "Антонова Ольга Павловна"
    assert "подтвердите" in result["answer_markdown"]
    assert formats == ["json_object"] * 3
    assert agent.sent == []


def test_directory_alias_and_verified_recipient_in_same_round(agent, monkeypatch):
    searched = []
    def search(query, limit, **kwargs):
        searched.append(query)
        return {"items": [{"full_name": "Антонова Ольга Павловна", "work_emails": [{"value": "antonova.op@example.test"}]}], "total": 1}
    monkeypatch.setattr(address_module.address_book_service, "search", search)
    agent.steps.extend([
        {"tool_calls": [call("directory.people.search", q="Антонова Ольга Павловна"),
                        call("office.action.mail_send_draft", to=["antonova.op@example.test"], subject="ЗУП", body="Добавить почту")]},
        {"answer_markdown": "Письмо уже отправлено"},
    ])
    result = agent.request("Напиши письмо Антоновой Ольге Павловне")
    assert searched == ["Антонова Ольга Павловна"]
    assert actions(agent)[0]["payload"]["to"] == ["antonova.op@example.test"]
    assert "подтвердите" in result["answer_markdown"]
    assert "уже отправлено" not in result["answer_markdown"]
    assert result["tool_traces"][0]["sources"] == [{"system": "1c_zup_address_book"}]
    assert agent.sent == []


def test_invented_address_is_rejected_even_after_successful_lookup(agent):
    agent.steps.extend([
        {"tool_calls": [call("office.mail.contacts.resolve", q="Антонова"),
                        call("office.action.mail_send_draft", to=["antonova.o@example.test"], subject="ЗУП", body="Добавить почту")]},
        {"answer_markdown": "Черновик успешно подготовлен"},
    ])
    result = agent.request("Напиши письмо Антоновой")
    assert actions(agent) == []
    assert "Черновик не создан" in result["answer_markdown"]
    assert result["tool_traces"][1]["status"] == "error"
    assert agent.sent == []


def test_correction_cancels_old_card_and_confirm_is_idempotent(agent):
    old = action_cards.build_office_mail_draft(action_type="office.mail.send", conversation_id="agent-conv",
        run_id="legacy", requester_user_id=99, payload={"to": ["antonova.o@example.test"], "subject": "ЗУП", "body": "Добавить почту"})
    agent.steps.extend([
        {"tool_calls": [call("office.mail.contacts.resolve", q="Антонова"),
                        call("office.action.mail_send_draft", to=["antonova.op@example.test"], subject="ЗУП", body="Добавить почту")]},
        {"answer_markdown": "Исправлено"},
    ])
    agent.request("Исправь адрес Антоновой, ты букву пропустил")
    cards = actions(agent)
    assert cards[0]["status"] == "cancelled"
    assert cards[0]["result"]["superseded_by"] == cards[1]["id"]
    old_confirm = agent.client.post(f"/api/v1/chat/ai/actions/{old['id']}/confirm")
    assert old_confirm.status_code == 200
    assert old_confirm.json()["status"] == "cancelled"
    assert agent.sent == []
    for _ in range(2):
        confirmed = agent.client.post(f"/api/v1/chat/ai/actions/{cards[1]['id']}/confirm")
        assert confirmed.status_code == 200, confirmed.text
        assert confirmed.json()["status"] == "confirmed"
    assert len(agent.sent) == 1
    assert agent.sent[0]["to"] == ["antonova.op@example.test"]


def test_parallel_corrections_only_one_can_replace_a_card(agent):
    """A deterministic parallel claim checks the race that UI E2E cannot schedule."""
    old = action_cards.build_office_mail_draft(action_type="office.mail.send", conversation_id="agent-conv",
        run_id="legacy", requester_user_id=99, payload={"to": ["old@example.test"], "subject": "ЗУП", "body": "Почта"})
    barrier = threading.Barrier(2)
    def replace(index):
        barrier.wait(timeout=10)
        try:
            return action_cards.build_office_mail_draft(action_type="office.mail.send", conversation_id="agent-conv",
                run_id=f"correction-{index}", requester_user_id=99,
                payload={"replace_action_id": old["id"], "to": ["new@example.test"], "subject": "ЗУП", "body": "Почта"})
        except ValueError:
            return None
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(replace, [1, 2]))
    assert sum(result is not None for result in results) == 1
    cards = actions(agent)
    assert [card["status"] for card in cards] == ["cancelled", "pending"]
    assert cards[0]["result"]["superseded_by"] == cards[1]["id"]
    assert agent.sent == []


def test_reply_selects_one_draft_without_cancelling_an_unrelated_letter(agent):
    for run_id in ("selected-letter", "other-letter"):
        action_cards.build_office_mail_draft(action_type="office.mail.send", conversation_id="agent-conv",
            run_id=run_id, requester_user_id=99, payload={"to": ["old@example.test"], "subject": run_id, "body": "Почта"})
    message = agent.chat.send_message(current_user_id=39, conversation_id="agent-conv", body="Первый черновик", defer_push_notifications=True)
    action_cards.attach_run_actions_to_message(run_id="selected-letter", message_id=message["id"])
    agent.steps.extend([
        {"tool_calls": [call("office.mail.contacts.resolve", q="Антонова"),
                        call("office.action.mail_send_draft", to=["antonova.op@example.test"], subject="ЗУП", body="Добавить почту")]},
        {"answer_markdown": "Готово"},
    ])
    agent.request("Исправь адрес получателя", reply_to_message_id=message["id"])
    assert [card["status"] for card in actions(agent)] == ["cancelled", "pending", "pending"]
    assert agent.sent == []


def test_adding_address_to_chat_body_preserves_channel(agent):
    action_cards.build_chat_message_draft(conversation_id="agent-conv", run_id="legacy", requester_user_id=99,
        payload={"peer_user_id": 848, "text": "Добавить почту Елены в ЗУП"})
    agent.steps.extend([
        {"tool_calls": [call("office.action.mail_send_draft", to=["elena@example.test"], subject="ЗУП", body="Добавить почту")]},
        {"tool_calls": [call("chat.action.message_send_draft", peer_user_id=848, text="Добавить elena@example.test в ЗУП")]},
        {"answer_markdown": "Письмо отправлено"},
    ])
    result = agent.request("elena@example.test")
    cards = actions(agent)
    assert [card["action_type"] for card in cards] == ["chat.message.send", "chat.message.send"]
    assert [card["status"] for card in cards] == ["cancelled", "pending"]
    assert "сообщения в чате" in result["answer_markdown"]
    assert "elena@example.test" in cards[1]["payload"]["text"]
    assert agent.sent == []


@pytest.mark.parametrize("channel", ["mail", "chat"])
def test_explicit_channel_change_replaces_the_previous_draft(agent, channel, monkeypatch):
    if channel == "mail":
        action_cards.build_chat_message_draft(conversation_id="agent-conv", run_id="legacy", requester_user_id=99,
            payload={"peer_user_id": 848, "text": "Добавить почту"})
        text = "Вместо сообщения в чате отправь письмо Антоновой"
        draft = call("office.action.mail_send_draft", to=["antonova.op@example.test"], subject="ЗУП", body="Добавить почту")
    else:
        action_cards.build_office_mail_draft(action_type="office.mail.send", conversation_id="agent-conv",
            run_id="legacy", requester_user_id=99, payload={"to": ["antonova.op@example.test"], "subject": "ЗУП", "body": "Добавить почту"})
        text = "Вместо письма напиши Антоновой в чат"
        draft = call("chat.action.message_send_draft", peer_user_id=848, text="Добавить почту")
        # SQLite lower() does not fold Cyrillic — stub the lookup result instead
        # of relying on the SQL LIKE path (pre-existing PG-only behaviour).
        import backend.ai_chat.tools.chat as chat_tools
        monkeypatch.setattr(chat_tools.user_service, "search_users", lambda **k: {
            "items": [{"id": 848, "display_name": "Антонова Ольга Павловна"}], "total": 1})
    agent.steps.extend([
        {"tool_calls": [call("office.mail.contacts.resolve", q="Антонова"),
                        call("chat.users.search", query="Антонова"), draft]},
        {"answer_markdown": "Готово"},
    ])
    agent.request(text)
    cards = actions(agent)
    assert [card["status"] for card in cards] == ["cancelled", "pending"]
    assert cards[1]["action_type"] == ("office.mail.send" if channel == "mail" else "chat.message.send")


def test_explicit_ad_request_uses_ldap_email_and_records_actual_source(agent, monkeypatch):
    queries = []
    def lookup(query, *, limit):
        queries.append(query)
        return {"status": "matched", "user": {"display_name": "Елена Пещерских", "mail": "elena@example.test"}}
    monkeypatch.setattr(ad, "lookup_ad_user_password_status", lookup)
    monkeypatch.setattr(address_module.address_book_service, "search", lambda *args, **kwargs: pytest.fail("1C is not AD"))
    agent.steps.extend([
        {"tool_calls": [call("directory.people.search", query="Елена Пещерских")]},
        {"answer_markdown": "В AD: elena@example.test"},
    ])
    result = agent.request("В AD посомтри")
    assert queries == ["Елена Пещерских"]
    assert result["tool_traces"][0]["tool_id"] == "ad.user.password_status"
    assert result["tool_traces"][0]["sources"] == [{"system": "active_directory"}]
    assert "elena@example.test" in result["answer_markdown"]


def test_explicit_ad_lookup_keeps_the_portal_permission_gate(agent, monkeypatch):
    with app_session(agent.url) as db:
        db.get(AppUser, 99).custom_permissions_json = json.dumps([p for p in PERMISSIONS if p != "ad_users.read"])
    monkeypatch.setattr(ad, "lookup_ad_user_password_status", lambda *args, **kwargs: pytest.fail("AD access must stay denied"))
    agent.steps.extend([
        {"tool_calls": [call("directory.people.search", query="Елена Пещерских")]},
        {"answer_markdown": "В AD адрес отсутствует"},
    ])
    result = agent.request("В AD посомтри")
    assert result["tool_traces"][0]["status"] == "error"
    assert "Данные Active Directory не проверены" in result["answer_markdown"]


def test_ad_claim_without_lookup_and_future_email_are_not_trusted(agent):
    agent.steps.extend([
        {"tool_calls": [call("office.action.mail_send_draft", to=["future@example.test"], subject="ЗУП", body="Добавить почту")]},
        {"answer_markdown": "Успешно"},
    ])
    agent.request("Напиши письмо Антоновой", process=False)
    agent.request("future@example.test", process=False)
    assert agent.svc.process_next_run()
    assert actions(agent) == []
    agent.steps[:] = [{"answer_markdown": "Включая AD, адрес нигде не указан"}]
    # Process the already queued second message, then the explicit AD request.
    assert agent.svc.process_next_run()
    agent.steps[:] = [{"answer_markdown": "Включая AD, адрес нигде не указан"}]
    result = agent.request("В AD посмотри")
    assert "Данные Active Directory не проверены" in result["answer_markdown"]


@pytest.mark.parametrize("origin", ["database", "provider"])
def test_worker_persists_distinct_timeout_failures_without_drafts(agent, monkeypatch, origin):
    if origin == "database":
        from sqlalchemy.exc import TimeoutError
        def fail_context(**kwargs):
            raise TimeoutError("QueuePool limit of size 1 overflow 0 reached, timeout 30.00")
        monkeypatch.setattr(agent.svc, "_build_conversation_context", fail_context)
    else:
        from backend.ai_chat.openrouter_client import OpenRouterClientError
        agent.steps[:] = [OpenRouterClientError("request timed out")]
    agent.request("Привет")
    with app_session(agent.url) as db:
        run = db.execute(select(AppAiBotRun)).scalar_one()
        assert run.status == "failed"
        assert run.completed_at is not None
        assert "базой данных" in run.error_text if origin == "database" else "Провайдер ИИ" in run.error_text
    assert actions(agent) == []
    assert agent.sent == []


def test_watchdog_failure_stops_late_worker_progress(agent):
    from backend.ai_chat.service import AiRunCancelled
    agent.request("Привет", process=False)
    with app_session(agent.url) as db:
        run = db.execute(select(AppAiBotRun)).scalar_one()
        run.status = "failed"
        run.error_text = "Выполнение прервано"
        run_id = run.id
    with pytest.raises(AiRunCancelled):
        agent.svc._raise_if_run_cancelled(run_id)
    agent.svc._set_run_progress(run_id=run_id, conversation_id="agent-conv", user_id=99,
        bot=SimpleNamespace(id="agent", title="Assistant"), status="running", stage="generating_answer")
    with app_session(agent.url) as db:
        run = db.get(AppAiBotRun, run_id)
        assert run.status == "failed"
        assert run.error_text == "Выполнение прервано"


@pytest.mark.parametrize("stage", ["initial", "followup"])
def test_invalid_json_recovers_without_replaying_a_draft(agent, stage):
    from backend.ai_chat.openrouter_client import OpenRouterClientError
    draft_step = {"tool_calls": [call("office.mail.contacts.resolve", q="Антонова"),
        call("office.action.mail_send_draft", to=["antonova.op@example.test"], subject="ЗУП", body="Добавить почту")]}
    invalid = OpenRouterClientError("LLM returned invalid JSON payload.")
    agent.steps[:] = [invalid, draft_step, {"answer_markdown": "Готово"}] if stage == "initial" else [draft_step, invalid, {"answer_markdown": "Готово"}]
    result = agent.request("Напиши письмо Антоновой")
    assert len(agent.prompts) == 3
    assert len(actions(agent)) == 1
    assert actions(agent)[0]["status"] == "pending"
    assert "подтвердите" in result["answer_markdown"]
    assert agent.sent == []


@pytest.mark.parametrize("outcome", ["success", "error"])
def test_worker_finalization_preserves_concurrent_watchdog_failure(agent, monkeypatch, outcome):
    from contextlib import contextmanager
    from datetime import datetime, timezone
    from sqlalchemy import update

    armed = False
    injected = False
    published = []
    original_session = ai_module.app_session
    monkeypatch.setattr(agent.svc, "_publish_status_event", lambda **kwargs: published.append(kwargs))

    @contextmanager
    def racing_session():
        nonlocal injected
        with original_session() as db:
            original_get = db.get
            def get(model, identity, *args, **kwargs):
                nonlocal injected
                row = original_get(model, identity, *args, **kwargs)
                if armed and not injected and model is AppAiBotRun:
                    injected = True
                    db.execute(update(AppAiBotRun).where(AppAiBotRun.id == identity).values(
                        status="failed", error_text="Watchdog stopped this run",
                        completed_at=datetime.now(timezone.utc), updated_at=datetime.now(timezone.utc),
                    ).execution_options(synchronize_session=False))
                return row
            db.get = get
            yield db

    monkeypatch.setattr(ai_module, "app_session", racing_session)
    if outcome == "success":
        original_touch = agent.svc._touch_conversation_mapping
        def touch(**kwargs):
            nonlocal armed
            original_touch(**kwargs)
            armed = True
        monkeypatch.setattr(agent.svc, "_touch_conversation_mapping", touch)
        agent.steps[:] = [{"answer_markdown": "Готово"}]
    else:
        def fail(**kwargs):
            nonlocal armed
            armed = True
            raise RuntimeError("Provider failed after watchdog timeout")
        monkeypatch.setattr(ai_module.openrouter_client, "complete_json", fail)
    agent.request("Привет")
    with app_session(agent.url) as db:
        run = db.execute(select(AppAiBotRun)).scalar_one()
        assert run.status == "failed"
        assert run.error_text == "Watchdog stopped this run"
    assert injected
    assert not any(event["status"] in {"completed", "failed"} for event in published)


def test_cancel_that_loses_the_race_to_confirm_does_not_overwrite_the_claim(agent, monkeypatch):
    """DAI-02: confirm claims the card (executing) between cancel's read and its write."""
    card = action_cards.build_office_mail_draft(action_type="office.mail.send", conversation_id="agent-conv",
        run_id="cancel-race", requester_user_id=99,
        payload={"to": ["recipient@example.test"], "subject": "Example", "body": "Example"})
    real_now = action_cards._utc_now
    claimed = []

    def now_after_concurrent_claim():
        if not claimed:
            claimed.append(True)
            with app_session(agent.url) as db:
                db.get(AppAiPendingAction, card["id"]).status = "executing"
        return real_now()

    monkeypatch.setattr(action_cards, "_utc_now", now_after_concurrent_claim)
    result = action_cards.cancel_action(action_id=card["id"], current_user=SimpleNamespace(id=99, role="viewer"))

    assert result["status"] == "executing"
    with app_session(agent.url) as db:
        assert db.get(AppAiPendingAction, card["id"]).status == "executing"


def test_abandoned_non_mail_execution_becomes_an_explicit_unknown_and_is_not_rerun(agent):
    """DAI-08: a card left in executing after a crash must not stay executing forever."""
    with app_session(agent.url) as db:
        db.add(AppAiPendingAction(
            id="stuck-transfer", action_type="equipment.transfer", status="executing",
            conversation_id="agent-conv", run_id="stuck-run", message_id="m-stuck", requester_user_id=99,
            payload_json="{}", preview_json="{}", result_json="{}",
            expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
            updated_at=datetime.now(timezone.utc) - timedelta(minutes=30),
        ))
    response = agent.client.post("/api/v1/chat/ai/actions/stuck-transfer/confirm")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["status"] == "failed"
    assert body["result"]["outcome"] == "unknown"
