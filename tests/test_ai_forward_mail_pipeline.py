from unittest.mock import Mock

import pytest
from exchangelib import Account, Message
from exchangelib.attachments import FileAttachment

from backend.services.mail_service import mail_service


@pytest.mark.parametrize(
    "body",
    [
        pytest.param("Согласовано: <b>акт</b> & отчёт", id="literal-markup"),
        pytest.param("Ссылка в тексте: cid:logo@example.org", id="literal-cid"),
        pytest.param('Пример:\n<img src="cid:logo@example.org">', id="literal-img"),
    ],
)
def test_plain_forward_sends_only_approved_bytes(monkeypatch, body):
    approved = ("акт.pdf", b"approved")
    # The source may have changed since approval, even under the same filename.
    source = Message(
        message_id="<original@example.org>",
        attachments=[
            FileAttachment(name="акт.pdf", content=b"changed"),
            FileAttachment(name="new.txt", content=b"not approved"),
            FileAttachment(
                name="logo.png",
                content=b"inline",
                content_type="image/png",
                content_id="<logo@example.org>",
                is_inline=True,
            ),
        ],
    )
    profile = {
        "mailbox_id": "work",
        "user": {"id": 42, "username": "sender"},
        "email": "sender@example.org",
        "login": "sender",
        "password": None,
        "signature": "",
    }
    monkeypatch.setattr(mail_service, "_resolve_mail_profile", Mock(return_value=profile))
    monkeypatch.setattr(mail_service, "_create_account", Mock(return_value=Mock(spec=Account, sent=None)))
    monkeypatch.setattr(mail_service, "_locate_message_item", Mock(return_value=(None, "inbox", source)))
    monkeypatch.setattr(mail_service, "_log_message", Mock())
    monkeypatch.setattr(mail_service, "invalidate_user_cache", Mock())
    sent = []
    monkeypatch.setattr(Message, "send_and_save", lambda self: sent.append(self))

    mail_service.send_message(
        user_id=42,
        mailbox_id="work",
        to=["recipient@example.org"],
        subject="Fwd: Акт",
        forward_message_id=mail_service._encode_message_id("inbox", "exchange-id", "work"),
        forward_attachment_refs=[],
        is_html=False,
        body=body,
        attachments=[approved],
    )

    message, = sent
    message.clean()
    assert message.references == "<original@example.org>"
    assert not message.in_reply_to
    assert message.body.body_type == "Text"
    assert message.body == body
    assert [(part.name, part.content) for part in message.attachments] == [approved]
    assert not message.attachments[0].is_inline
    assert not message.attachments[0].content_id
