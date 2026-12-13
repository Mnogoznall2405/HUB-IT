"""Verify the frozen forward at the last boundary before handing mail to Exchange."""
from copy import deepcopy
from hashlib import sha256
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from backend.ai_chat import action_cards
from backend.ai_chat.mail_forward import forward_identity


CONTENT = b"total=120"
COMMENT = "Для ознакомления."
ORIGINAL = "Акт согласован бухгалтерией."


def _attachments(content):
    pin = {
        "attachment_id": "att-1", "file_name": "act.txt", "mime": "text/plain",
        "size_bytes": len(content), "sha256": sha256(content).hexdigest(),
    }
    return [pin], [(pin["file_name"], content)]


@pytest.fixture
def forward(monkeypatch):
    message = {
        "id": "incoming-1", "mailbox_id": "work", "sender": "client@example.test",
        "subject": "Акт №12", "body_text": ORIGINAL, "received_at": "2026-05-02T07:01:00Z",
        "has_attachments": True, "attachments": [{
            "id": "att-1", "name": "act.txt", "content_type": "text/plain",
            "size": len(CONTENT), "downloadable": True, "is_inline": False,
        }],
    }
    pins, _ = _attachments(CONTENT)
    payload = {
        "pin_delivery": True, "forward_message_id": message["id"], "mailbox_id": message["mailbox_id"],
        "to": ["recipient@example.test"], "subject": "Fwd: Акт №12", "body": COMMENT, "is_html": False,
        "forward_source": {**forward_identity(message), "attachments": pins},
    }
    mail = Mock(spec_set=["get_message", "forward_attachments", "send_message"])
    mail.get_message.return_value = deepcopy(message)
    mail.forward_attachments.return_value = _attachments(CONTENT)
    mail.send_message.return_value = {"ok": True}
    monkeypatch.setattr(action_cards, "mail_service", mail)
    return payload, mail


def _execute(payload):
    return action_cards._execute_office_mail(
        action_type="office.mail.forward", payload=payload,
        current_user={"id": 42, "use_custom_permissions": True, "custom_permissions": [action_cards.PERM_MAIL_ACCESS]},
        row=SimpleNamespace(id="card-12"),
    )


def test_forward_sends_frozen_quote_and_verified_bytes_only(forward):
    payload, mail = forward
    result = _execute(payload)

    mail.get_message.assert_called_once_with(user_id=42, mailbox_id="work", message_id="incoming-1", fresh=True)
    mail.forward_attachments.assert_called_once_with(
        user_id=42, mailbox_id="work", message_id="incoming-1", message=mail.get_message.return_value,
    )
    mail.send_message.assert_called_once()
    sent = mail.send_message.call_args.kwargs
    assert (sent["user_id"], sent["mailbox_id"], sent["forward_message_id"]) == (42, "work", "incoming-1")
    assert sent["to"] == ["recipient@example.test"] and sent["subject"] == "Fwd: Акт №12"
    assert sent["is_html"] is False
    assert sent["body"].startswith(COMMENT) and sent["body"].count(ORIGINAL) == 1
    assert sent["attachments"] == [("act.txt", CONTENT)]
    # None would let Exchange collect the source attachments again after verification.
    assert sent["forward_attachment_refs"] == []
    assert sent["idempotency_key"] == "ai-action:card-12" and sent["require_idempotency"] is True
    assert result["success"] is True and result["attachment_count"] == 1


def test_forward_refuses_same_size_attachment_with_new_digest(forward):
    payload, mail = forward
    mail.forward_attachments.return_value = _attachments(b"total=920")
    with pytest.raises(ValueError):
        _execute(payload)
    mail.forward_attachments.assert_called_once()
    mail.send_message.assert_not_called()


@pytest.mark.parametrize("field", ["subject", "body_text"])
def test_forward_refuses_changed_source(forward, field):
    payload, mail = forward
    mail.get_message.return_value[field] = "Другой документ"
    with pytest.raises(ValueError):
        _execute(payload)
    mail.get_message.assert_called_once_with(user_id=42, mailbox_id="work", message_id="incoming-1", fresh=True)
    mail.send_message.assert_not_called()


@pytest.mark.parametrize("read", ["get_message", "forward_attachments"])
def test_forward_refuses_unavailable_source_before_send(forward, read):
    payload, mail = forward
    lookup = getattr(mail, read)
    lookup.side_effect = TimeoutError("unavailable")
    with pytest.raises(ValueError):
        _execute(payload)
    lookup.assert_called_once()
    mail.send_message.assert_not_called()


def test_forward_override_cannot_replace_message_id(forward):
    payload, _ = forward
    with pytest.raises(ValueError):
        action_cards._apply_office_mail_overrides(payload, {"forward_message_id": "incoming-2"})
    assert payload["forward_message_id"] == "incoming-1"
