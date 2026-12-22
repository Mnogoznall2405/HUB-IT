"""Desktop reply/forward via the chat API, with real action storage and no Exchange I/O."""
import json
from copy import deepcopy
from hashlib import sha256
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from test_assistant_mcp_act_draft import (
    _claims, _pending_rows, _portal_user, _strip_viewer_baseline, act_runtime,
)
from backend.ai_chat import act_surface, action_cards
from backend.api import deps
from backend.api.v1 import chat as chat_api
from backend.assistant_gateway.grants import assistant_binding_id, assistant_session_generation


ACTIONS = "/api/v1/chat/ai/actions"
DESKTOP = f"{ACTIONS}/desktop"
DRAFT = f"{DESKTOP}/mail-draft"
PERMISSIONS = ("chat.ai.use", "chat.read", "chat.ai.sandbox", "mail.access")
FLAGS = ("MCP_ACT_DRAFT_ENABLED", "MCP_ACT_MAIL_INTENT_ENABLED")
SESSION = _claims().session_id
LOOKUP = {"user_id": 99, "mailbox_id": "work", "message_id": "incoming-1"}
REPLY_TO = "support@example.com"
RECIPIENT = "reviewer@example.com"
ORIGINAL = "Акт согласован. Контакт: info@example.com"
CONTENT = b"total=120"


def _binding(session):
    return assistant_binding_id(99, assistant_session_generation(session))


def _draft(kind="reply"):
    data = {
        "binding_id": _binding(SESSION), "kind": kind, "mailbox_id": LOOKUP["mailbox_id"],
        "message_id": LOOKUP["message_id"], "body": "Спасибо за информацию.",
    }
    if kind == "forward":
        data["recipient"] = RECIPIENT
    return data


@pytest.fixture(autouse=True)
def _local_environment(monkeypatch):
    # act_runtime directs both App and Chat to a fresh tmp_path SQLite schema.
    monkeypatch.setenv("APP_ENV", "development")
    monkeypatch.setenv("ENVIRONMENT", "development")
    monkeypatch.setenv("CHAT_REALTIME_TRANSPORT", "local")
    monkeypatch.setenv("PYTEST_USE_LIVE_APP_DATABASE", "0")
    for name in FLAGS:
        monkeypatch.setenv(name, "1")


@pytest.fixture
def desktop(act_runtime, monkeypatch):
    mail = Mock(spec_set=["get_message", "forward_attachments", "send_message"])
    mail.get_message.return_value = {
        "id": LOOKUP["message_id"], "mailbox_id": LOOKUP["mailbox_id"],
        "sender": "author@example.com", "subject": "Акт №12", "body_text": ORIGINAL,
        "compose_context": {"mailbox_email": "actor@example.com", "reply": {"to": [REPLY_TO]}},
        "has_attachments": True, "attachments": [{
            "id": "att-1", "name": "act.txt", "content_type": "text/plain",
            "size": len(CONTENT), "downloadable": True, "is_inline": False,
        }],
    }
    mail.forward_attachments.return_value = ([{
        "attachment_id": "att-1", "file_name": "act.txt", "mime": "text/plain",
        "size_bytes": len(CONTENT), "sha256": sha256(CONTENT).hexdigest(),
    }], [("act.txt", CONTENT)])
    mail.send_message.return_value = {"ok": True, "message_id": "outgoing-1"}
    monkeypatch.setattr(act_surface, "mail_service", mail)
    monkeypatch.setattr(action_cards, "mail_service", mail)

    app = FastAPI()
    app.include_router(chat_api.router, prefix="/api/v1/chat")
    runtime = SimpleNamespace(user=_portal_user(perms=PERMISSIONS), session=SESSION, mail=mail, url=act_runtime.url)
    app.dependency_overrides[deps.get_current_user] = lambda: runtime.user
    app.dependency_overrides[deps.get_current_session_id] = lambda: runtime.session
    with TestClient(app) as client:
        runtime.client = client
        yield runtime


def _links(desktop, **params):
    response = desktop.client.get(DESKTOP, params={"binding_id": _binding(desktop.session), **params})
    assert response.status_code == 200, response.text
    return response.json()["items"]


def _create(desktop, data):
    response = desktop.client.post(DRAFT, json=data)
    assert response.status_code == 200, response.text
    card = response.json()
    assert set(card) == {"id", "status", "action_type", "conversation_id", "message_id"}
    assert card["id"] and card["message_id"] and card["conversation_id"] == "agent-conv"
    assert card["status"] == "pending" and card["action_type"] == f"office.mail.{data['kind']}"
    desktop.mail.get_message.assert_called_once_with(**LOOKUP, fresh=True)
    desktop.mail.send_message.assert_not_called()
    return card


def _assert_attachment_lookup(mail, with_files):
    if with_files:
        mail.forward_attachments.assert_called_once_with(**LOOKUP, message=mail.get_message.return_value)
    else:
        mail.forward_attachments.assert_not_called()


@pytest.mark.parametrize("kind,with_files", [("reply", False), ("forward", False), ("forward", True)])
def test_desktop_draft_is_session_scoped_and_only_confirm_sends_once(desktop, kind, with_files):
    data = _draft(kind)
    if with_files:
        data["include_attachments"] = True
    card = _create(desktop, data)
    link, = _links(desktop)
    for key in ("id", "action_type", "conversation_id", "message_id"):
        assert link[key] == card[key]
    desktop.session = "another-login"
    assert _links(desktop) == []
    desktop.session = SESSION

    row, = _pending_rows(desktop.url, card["action_type"])
    preview = json.loads(row.preview_json)["mail"]
    expected_to = [REPLY_TO if kind == "reply" else RECIPIENT]
    assert preview["to"] == expected_to and preview["cc"] == preview["bcc"] == []
    assert preview["attachment_count"] == int(with_files)
    _assert_attachment_lookup(desktop.mail, with_files)

    confirm = f"{ACTIONS}/{card['id']}/confirm"
    anchor = "reply_to_message_id" if kind == "reply" else "forward_message_id"
    for override in (
        {"mailbox_id": "other"}, {anchor: "incoming-2"}, {"to": ["other@example.com"]},
        {"cc": ["other@example.com"]}, {"bcc": ["other@example.com"]},
        {"subject": "Тема\r\nКопия: text"}, {"body": ["body"]}, {"body": "x" * 12001},
    ):
        rejected = desktop.client.post(confirm, json=override)
        assert rejected.status_code == 400, (override, rejected.text)
    assert _links(desktop) == [link]
    desktop.mail.send_message.assert_not_called()
    desktop.mail.get_message.reset_mock()
    desktop.mail.forward_attachments.reset_mock()

    response = desktop.client.post(confirm)
    assert response.status_code == 200, response.text
    assert response.json()["status"] == "confirmed"
    desktop.mail.get_message.assert_called_once_with(**LOOKUP, fresh=True)
    _assert_attachment_lookup(desktop.mail, with_files)
    desktop.mail.send_message.assert_called_once()
    sent = desktop.mail.send_message.call_args.kwargs
    assert sent["user_id"] == 99 and sent["mailbox_id"] == data["mailbox_id"]
    assert sent[anchor] == data["message_id"]
    assert sent["to"] == expected_to and sent["cc"] == sent["bcc"] == []
    assert sent["is_html"] is False
    assert sent["attachments"] == ([("act.txt", CONTENT)] if with_files else [])
    assert sent["idempotency_key"] == f"ai-action:{card['id']}" and sent["require_idempotency"] is True
    if kind == "forward":
        assert sent["body"].startswith(data["body"]) and sent["body"].count(ORIGINAL) == 1
        assert sent["forward_attachment_refs"] == []
    else:
        assert sent["body"] == data["body"]
    assert _links(desktop) == []
    replay = desktop.client.post(confirm)
    assert replay.status_code == 200 and replay.json()["status"] == "confirmed"
    desktop.mail.send_message.assert_called_once()


@pytest.mark.parametrize("kind", ["reply", "forward"])
def test_confirm_rechecks_original_before_sending(desktop, kind):
    card = _create(desktop, _draft(kind))
    changed = deepcopy(desktop.mail.get_message.return_value)
    if kind == "reply":
        changed["compose_context"]["reply"]["to"] = ["changed@example.com"]
    else:
        changed["body_text"] = "Изменённый текст"
    desktop.mail.get_message.return_value = changed
    desktop.mail.get_message.reset_mock()
    response = desktop.client.post(f"{ACTIONS}/{card['id']}/confirm")
    assert response.status_code == 200 and response.json()["status"] == "failed"
    desktop.mail.get_message.assert_called_once_with(**LOOKUP, fresh=True)
    desktop.mail.send_message.assert_not_called()


def _assert_denied(desktop, data, status, *, source_read=False):
    response = desktop.client.post(DRAFT, json=data)
    assert response.status_code == status, (data, response.text)
    if source_read:
        desktop.mail.get_message.assert_called_once_with(**LOOKUP, fresh=True)
    else:
        desktop.mail.get_message.assert_not_called()
    desktop.mail.forward_attachments.assert_not_called()
    desktop.mail.send_message.assert_not_called()
    for kind in ("reply", "forward"):
        assert not _pending_rows(desktop.url, f"office.mail.{kind}")


@pytest.mark.parametrize("missing", PERMISSIONS)
def test_each_permission_is_required_before_mail_lookup(desktop, monkeypatch, missing):
    _strip_viewer_baseline(monkeypatch, missing)
    desktop.user = _portal_user(perms=[p for p in PERMISSIONS if p != missing])
    _assert_denied(desktop, _draft(), 403)


@pytest.mark.parametrize("flag", FLAGS)
def test_disabled_drafts_do_not_open_mail(desktop, monkeypatch, flag):
    monkeypatch.setenv(flag, "0")
    _assert_denied(desktop, _draft(), 403)


def test_binding_and_session_are_required_before_mail_lookup(desktop):
    _assert_denied(desktop, {**_draft(), "binding_id": _binding("another-login")}, 409)
    desktop.session = None
    _assert_denied(desktop, _draft(), 401)


def test_repeated_preparation_reuses_only_the_same_login_and_keeps_original_link(desktop):
    data = _draft("forward")
    card = _create(desktop, data)
    assert desktop.client.post(DRAFT, json=data).json() == card
    desktop.session = "another-login"
    other = desktop.client.post(DRAFT, json={**data, "binding_id": _binding(desktop.session)})
    assert other.status_code == 409
    assert _links(desktop) == []
    desktop.session = SESSION
    link, = _links(desktop)
    assert link["id"] == card["id"] and link["message_id"] == card["message_id"]
    desktop.mail.send_message.assert_not_called()


def test_desktop_tab_does_not_take_over_another_tabs_reply(desktop):
    a, b = "ses_" + "a" * 26, "ses_" + "b" * 26
    card = _create(desktop, {**_draft(), "opencode_session_id": a})
    assert _links(desktop, opencode_session_id=b, preferred_id=card["id"]) == []
    assert [item["id"] for item in _links(desktop, opencode_session_id=a)] == [card["id"]]
    desktop.mail.get_message.reset_mock()
    taken = desktop.client.post(DRAFT, json={**_draft(), "opencode_session_id": b})
    assert taken.status_code == 409, taken.text
    assert "уже подготовлен" in taken.json()["detail"]
    desktop.mail.send_message.assert_not_called()


def test_preferred_id_only_reorders_visible_cards(desktop):
    first = _create(desktop, _draft())
    desktop.mail.get_message.reset_mock()
    second = _create(desktop, _draft("forward"))
    assert [item["id"] for item in _links(desktop, preferred_id=second["id"])] == [second["id"], first["id"]]
    desktop.session = "another-login"
    assert _links(desktop, preferred_id=first["id"]) == []


@pytest.mark.parametrize("missing", ["mail.access", "chat.read", "chat.ai.sandbox", *FLAGS])
def test_access_loss_after_review_stops_confirmation_before_claim(desktop, monkeypatch, missing):
    card = _create(desktop, _draft())
    desktop.mail.get_message.reset_mock()
    if missing in FLAGS:
        monkeypatch.setenv(missing, "0")
    else:
        _strip_viewer_baseline(monkeypatch, missing)
        desktop.user = _portal_user(perms=[p for p in PERMISSIONS if p != missing])
    if missing == "mail.access" or missing in FLAGS:
        assert not _links(desktop)
    denied = desktop.client.post(f"{ACTIONS}/{card['id']}/confirm")
    assert denied.status_code == 403
    row, = _pending_rows(desktop.url, card["action_type"])
    assert row.status == "pending" and row.executed_by_user_id is None
    desktop.mail.get_message.assert_not_called()
    desktop.mail.send_message.assert_not_called()


@pytest.mark.parametrize("addresses", [[], ["broken"], ["a@example.com,b@example.com"], "person@example.com"])
def test_invalid_reply_to_never_becomes_a_sender_fallback(desktop, addresses):
    desktop.mail.get_message.return_value["compose_context"]["reply"]["to"] = addresses
    _assert_denied(desktop, _draft(), 409, source_read=True)


def test_strict_source_and_destination_fields(desktop):
    reply = _draft()
    forward = _draft("forward")
    for key in ("binding_id", "kind", "mailbox_id", "message_id", "body"):
        _assert_denied(desktop, {k: v for k, v in reply.items() if k != key}, 422)
    for invalid in (
        {"kind": "send"}, {"body": "  "}, {"message_id": 5}, {"mailbox_id": " "},
        {"recipient": RECIPIENT}, {"recipient": None}, {"include_attachments": False},
        {"kind": "forward"}, {"to": [RECIPIENT]}, {"subject": "Подмена"}, {"reply_source": {}},
    ):
        _assert_denied(desktop, {**reply, **invalid}, 422)
    for invalid in (
        {"recipient": "not-an-email"}, {"recipient": f"Reviewer <{RECIPIENT}>"},
        {"recipient": f"{RECIPIENT},other@example.com"}, {"include_attachments": "false"},
        {"forward_source": {}}, {"attachment_refs": []},
    ):
        _assert_denied(desktop, {**forward, **invalid}, 422)


@pytest.mark.parametrize("case", ["unavailable", "id", "mailbox_id"])
def test_unavailable_or_mismatched_source_cannot_create_a_card(desktop, case):
    if case == "unavailable":
        desktop.mail.get_message.side_effect = LookupError("message unavailable")
    else:
        desktop.mail.get_message.return_value[case] = "other"
    for kind in ("reply", "forward"):
        desktop.mail.get_message.reset_mock()
        _assert_denied(desktop, _draft(kind), 409, source_read=True)
@pytest.mark.parametrize("kind", ["reply", "forward"])
def test_shared_source_across_logins(desktop, monkeypatch, kind):
    monkeypatch.setenv("HUB_SHARED_OPENCODE_ACTIONS", "1")
    monkeypatch.setenv("MCP_ACT_MAIL_SEND_DRAFT_ENABLED", "1")
    tab = "ses_" + "a" * 26
    data = dict(_draft(kind), shared_opencode=True, opencode_session_id=tab)
    if kind == "forward":
        data["include_attachments"] = True
    card = _create(desktop, data)
    desktop.session = "second-login"
    assert [i["id"] for i in _links(desktop, opencode_session_id=tab)] == [card["id"]]
    assert not _links(desktop, opencode_session_id="ses_" + "b" * 26)
    endpoint = f"{ACTIONS}/{card['id']}/confirm"
    for _ in range(2):
        assert desktop.client.post(endpoint).json()["status"] == "confirmed"
    desktop.mail.send_message.assert_called_once()
