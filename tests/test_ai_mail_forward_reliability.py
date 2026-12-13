"""Forwarding through the web chat worker and confirmation API, without live mail."""
import json
from hashlib import sha256

import pytest

from test_e2e_ai_draft_reliability import _visible_run_cards, actions, agent, call, reply_mail
from backend.ai_chat.tools import office
from backend.appdb.db import app_session
from backend.appdb.models import AppAiBot


FORWARD = "office.action.mail_forward_draft"
RECIPIENT = "antonova.op@example.test"
BODY_ADDRESS = "info@example.test"
INSTRUCTION = f"Перешли письмо об акте на {RECIPIENT} без вложений: Для ознакомления."
FALSE_SUCCESS = "Письмо переслано."


@pytest.fixture
def forward_draft(agent, reply_mail):
    with app_session(agent.url) as db:
        bot = db.get(AppAiBot, "agent")
        bot.enabled_tools_json = json.dumps([*json.loads(bot.enabled_tools_json), FORWARD])
    reply_mail.message.update(
        body_text=f"Акт согласован. Контакт для сверки: {BODY_ADDRESS}",
        received_at="2026-05-02T07:01:00Z", has_attachments=False, attachments=[],
    )
    return call(FORWARD, forward_message_id="incoming-1", to=[RECIPIENT],
                subject="Fwd: Акт №12", body="Для ознакомления.")


def _request(agent, draft, *, instruction=INSTRUCTION, search=False):
    source = (call("office.mail.search", q="Акт") if search
              else call("office.mail.get_message", message_id="incoming-1", mailbox_id="work"))
    agent.steps.extend([
        {"tool_calls": [source, call("office.mail.contacts.resolve", q=RECIPIENT)]},
        {"tool_calls": [draft]},
        {"answer_markdown": FALSE_SUCCESS},
    ])
    return agent.request(instruction)


def _assert_refused(agent, result):
    assert not actions(agent) and not agent.sent
    answer = result["answer_markdown"].lower()
    assert "не создан" in answer and "письмо переслано" not in answer


@pytest.mark.parametrize("search", [False, True], ids=["opened", "search"])
def test_forward_is_bound_to_source_and_sent_once_after_confirmation(agent, forward_draft, search):
    result = _request(agent, forward_draft, search=search)
    assert not agent.sent
    contact = next(t for t in result["tool_traces"] if t["tool_id"] == "office.mail.contacts.resolve")
    assert contact["result_count"] == 1
    answer = result["answer_markdown"].lower()
    assert "черновик" in answer and "пересыл" in answer and "письмо переслано" not in answer
    row, = actions(agent)
    assert row["action_type"] == "office.mail.forward" and row["status"] == "pending"
    assert row["id"] in _visible_run_cards(agent)
    payload = row["payload"]
    assert (payload["mailbox_id"], payload["forward_message_id"]) == ("work", "incoming-1")
    assert payload["to"] == [RECIPIENT] and not payload["cc"] and not payload["bcc"]

    for _ in range(2):
        response = agent.client.post(f"/api/v1/chat/ai/actions/{row['id']}/confirm")
        assert response.status_code == 200 and response.json()["status"] == "confirmed"
    sent, = agent.sent
    assert (sent["mailbox_id"], sent["forward_message_id"]) == ("work", "incoming-1")
    assert not sent.get("reply_to_message_id")
    assert sent["to"] == [RECIPIENT] and not sent["cc"] and not sent["bcc"]
    assert "Акт №12" in sent["subject"] and "Для ознакомления." in sent["body"]
    assert "Акт согласован." in sent["body"]
    # None would let the Exchange pipeline collect all source attachments.
    assert not sent["attachments"] and sent["forward_attachment_refs"] == []
    assert sent["idempotency_key"] == f"ai-action:{row['id']}"


def test_forward_cannot_substitute_another_existing_message(agent, forward_draft, reply_mail, monkeypatch):
    # Both IDs exist, but only incoming-1 was opened by a tool in this run.
    monkeypatch.setattr(office.mail_service, "get_message", lambda **kw: {
        **reply_mail.message, "id": kw["message_id"],
    })
    forward_draft["args"]["forward_message_id"] = "incoming-2"
    _assert_refused(agent, _request(agent, forward_draft))


@pytest.mark.parametrize("subject, search", [
    ("Бюджет отдела", False),
    ("Контакт нового сотрудника", True),
    ("Актуальный график отпусков", False),
    ("", True),
])
def test_forward_topic_requires_the_original_subject(agent, forward_draft, reply_mail, subject, search):
    # Both the original body and the model's proposed subject still say «Акт».
    reply_mail.message["subject"] = subject
    _assert_refused(agent, _request(agent, forward_draft, search=search))


@pytest.mark.parametrize("instruction", [
    f"Перешли письмо от other@example.test на {RECIPIENT}",
    f"Перешли письмо от Ивана <other@example.test> на {RECIPIENT}: от client@example.test",
    f"Перешли письмо от Иванова на {RECIPIENT}",
    f"Forward email from <other@example.test> to {RECIPIENT}",
])
def test_forward_rejects_unverified_sender(agent, forward_draft, instruction):
    _assert_refused(agent, _request(agent, forward_draft, instruction=instruction))


def test_forward_latest_from_address_ignores_newer_unrelated_sender(agent, forward_draft, reply_mail, monkeypatch):
    other = {**reply_mail.message, "id": "incoming-2", "sender": "other@example.test",
             "received_at": "2026-05-02T07:02:00Z"}
    monkeypatch.setattr(office.mail_service, "list_messages", lambda **kw: {
        "items": [other, reply_mail.message], "total": 2,
    })
    instruction = f"Перешли последнее письмо от Ивана <CLIENT@example.test> на {RECIPIENT}"
    _request(agent, forward_draft, instruction=instruction, search=True)
    row, = actions(agent)
    assert row["payload"]["forward_message_id"] == "incoming-1"
    assert row["status"] == "pending" and not agent.sent


def test_forward_one_row_of_many_does_not_prove_uniqueness(agent, forward_draft, reply_mail, monkeypatch):
    monkeypatch.setattr(office.mail_service, "list_messages", lambda **kw: {
        "items": [reply_mail.message], "total": 3,
    })
    _assert_refused(agent, _request(agent, forward_draft, search=True))


@pytest.mark.parametrize("selector, other_subject, other_time, allowed", [
    ("письмо об акте", "Акт №11", "10:00:00+03:00", False),
    ("письмо об акте", "План работ", "10:02:00+03:00", True),
    ("последнее письмо об акте", "Акт №11", "10:00:00+03:00", True),
    ("последнее письмо об акте", "Акт №13", "10:02:00+03:00", False),
    ("последнее письмо об акте", "Акт №11", "10:01:00+03:00", False),
    ("последнее письмо об акте", "Акт №11", None, False),
    ("последнее письмо об акте", "План работ", "10:02:00+03:00", True),
    ("письмо от Ивана <CLIENT@example.test>", "План работ", "10:02:00+03:00", False),
])
def test_forward_selects_only_unambiguous_matching_mail(
    agent, forward_draft, reply_mail, monkeypatch, selector, other_subject, other_time, allowed,
):
    other = {**reply_mail.message, "id": "incoming-2", "subject": other_subject,
             "received_at": f"2026-05-02T{other_time}" if other_time else None}
    monkeypatch.setattr(office.mail_service, "list_messages", lambda **kw: {
        "items": [other, reply_mail.message], "total": 2,
    })
    result = _request(agent, forward_draft, instruction=f"Перешли {selector} на {RECIPIENT}", search=True)
    if not allowed:
        _assert_refused(agent, result)
        return
    row, = actions(agent)
    assert row["payload"]["forward_message_id"] == "incoming-1"
    assert row["status"] == "pending" and not agent.sent


def test_forward_never_silently_drops_html_only_body_when_files_exist(agent, forward_draft, reply_mail):
    reply_mail.message.update(body_text_from_html=True, attachments=[{
        "id": "att", "name": "info.pdf", "size": 123, "downloadable": True,
    }])
    result = _request(agent, forward_draft)
    _assert_refused(agent, result)
    assert "текстовой версии" in result["answer_markdown"]


@pytest.mark.parametrize("case", ["body_to", "body_bcc", "as_new", "latest_without_search"])
def test_forward_rejects_substitutions_and_unproven_latest(agent, forward_draft, monkeypatch, case):
    args = forward_draft["args"]
    instruction = INSTRUCTION
    if case in {"body_to", "body_bcc"}:
        # A real contact found in the source body is still not a requested recipient.
        monkeypatch.setattr(office.mail_service, "search_contacts", lambda *a, **kw: [
            {"email": RECIPIENT, "source": "gal"}, {"email": BODY_ADDRESS, "source": "gal"},
        ])
        args[case.removeprefix("body_")] = [BODY_ADDRESS]
    elif case == "as_new":
        forward_draft["tool_id"] = "office.action.mail_send_draft"
        args.pop("forward_message_id")
    elif case == "latest_without_search":
        instruction = f"Перешли последнее письмо на {RECIPIENT} без вложений: Для ознакомления."
    result = _request(agent, forward_draft, instruction=instruction)
    _assert_refused(agent, result)


@pytest.mark.parametrize("search", [False, True], ids=["open_failed", "detail_failed_after_search"])
def test_forward_read_error_blocks_draft(agent, forward_draft, monkeypatch, search):
    def offline(**kwargs):
        raise TimeoutError("test unavailable")

    monkeypatch.setattr(office.mail_service, "get_message", offline)
    result = _request(agent, forward_draft, search=search)
    trace = result["tool_traces"][-1 if search else 0]
    assert trace["tool_id"] == (FORWARD if search else "office.mail.get_message")
    assert trace["status"] == "error"
    _assert_refused(agent, result)


@pytest.mark.parametrize("field", ["id", "subject", "mailbox_id", "sender"])
def test_forward_rechecks_source_before_delivery(agent, forward_draft, reply_mail, field):
    _request(agent, forward_draft)
    row, = actions(agent)
    assert row["status"] == "pending"
    reply_mail.message[field] = "other"
    for _ in range(2):
        response = agent.client.post(f"/api/v1/chat/ai/actions/{row['id']}/confirm")
        assert response.status_code == 200 and not agent.sent
        card = response.json()
        assert card["status"] == "failed" and "не отправлен" in card["error_text"].lower()
        assert not card["result"].get("send_outcome")
    assert reply_mail.reads[-1].get("fresh") is True


def test_forward_without_tools_never_reports_delivery(agent):
    with app_session(agent.url) as db:
        db.get(AppAiBot, "agent").enabled_tools_json = "[]"
    agent.steps.append({"answer_markdown": FALSE_SUCCESS})
    result = agent.request(INSTRUCTION)
    assert not result["tool_traces"]
    _assert_refused(agent, result)


@pytest.mark.parametrize("mode", ["files", "exclude", "changed", "ambiguous"])
def test_named_forward_reviews_the_original_attachment_before_delivery(agent, forward_draft, reply_mail, monkeypatch, mode):
    original = b"approved bytes"
    content = original
    reply_mail.message.update(has_attachments=True, attachments=[{
        "id": "attachment-1", "name": "report.pdf", "size": len(content),
        "content_type": "application/pdf", "is_inline": False, "downloadable": True,
    }])
    reads = []

    def snapshot(**kwargs):
        reads.append(kwargs["message_id"])
        return [{"file_name": "report.pdf", "attachment_id": "attachment-1", "size_bytes": len(content),
                 "mime": "application/pdf", "sha256": sha256(content).hexdigest()}], [("report.pdf", content)]

    monkeypatch.setattr(office.mail_service, "forward_attachments", snapshot)
    if mode == "ambiguous":
        monkeypatch.setattr(office.mail_service, "search_contacts", lambda *args, **kw: [
            {"name": "Антонова Ольга", "email": RECIPIENT}, {"name": "Антонова Анна", "email": BODY_ADDRESS},
        ])
    forward_draft["args"].pop("body")
    agent.steps.extend([
        {"tool_calls": [call("office.mail.get_message", message_id="incoming-1", mailbox_id="work"),
                        call("office.mail.contacts.resolve", q="Антонова")]},
        {"tool_calls": [forward_draft]}, {"answer_markdown": FALSE_SUCCESS},
    ])
    result = agent.request("Перешли письмо Антоновой " + ("без вложений" if mode == "exclude" else "с вложениями"))
    if mode == "ambiguous":
        _assert_refused(agent, result)
        assert not reads
        return
    card, = actions(agent)
    assert not agent.sent
    source = card["payload"]["forward_source"]
    if mode == "exclude":
        assert not source["attachments"]
    else:
        assert source["attachments"][0]["sha256"] == sha256(original).hexdigest()
    endpoint = f"/api/v1/chat/ai/actions/{card['id']}/confirm"
    assert agent.client.post(endpoint, json={"to": [BODY_ADDRESS]}).status_code == 400
    assert not agent.sent
    if mode == "changed":
        content = b"rejected bytes"
    for _ in range(2):
        response = agent.client.post(endpoint, json={"subject": "Акт", "body": ""})
        assert response.status_code == 200
        assert response.json()["status"] == ("failed" if mode == "changed" else "confirmed")
    assert reads == ([] if mode == "exclude" else ["incoming-1", "incoming-1"])
    if mode == "changed":
        assert not agent.sent
    else:
        sent, = agent.sent
        assert sent["to"] == [RECIPIENT] and sent["body"] == source["quote"]
        assert sent["attachments"] == ([] if mode == "exclude" else [("report.pdf", original)])
