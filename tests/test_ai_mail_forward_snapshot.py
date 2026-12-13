"""Check the server-owned forward pin before and after the AI mail projection."""
from datetime import datetime, timezone
from hashlib import sha256
from types import SimpleNamespace

import pytest

from backend.ai_chat.mail_forward import forward_identity
from backend.ai_chat.tools.office import _mail_message_for_ai
from backend.services import mail_message_serializer


@pytest.fixture
def detail(monkeypatch):
    monkeypatch.setattr(mail_message_serializer, "_resolve_person_avatar_url", lambda email: None)
    serializer = mail_message_serializer.MailMessageSerializer(
        inline_attachment_embed_max_size=1024,
        is_downloadable_attachment=lambda item: item.id != "unavailable",
    )
    item = SimpleNamespace(
        id="message-1", message_id="<msg@example.test>", subject="Акт №12",
        sender=SimpleNamespace(email_address="Client@Example.test"),
        datetime_received=datetime(2026, 5, 3, 12, 30, tzinfo=timezone.utc),
        text_body="Акт  согласован.\r\n\r\n\t1 < 2 & 3 > 2",
        body='<div style="display:none">НЕ ЦИТИРОВАТЬ</div><img src="cid:logo">',
        attachments=[
            SimpleNamespace(id="logo", name="logo.png", content_type="image/png", content_id="<logo>"),
            SimpleNamespace(id="report", name="акт.pdf", content_type="application/pdf", size=324),
            SimpleNamespace(id="unavailable", name="other.txt"),
        ],
    )
    return serializer.serialize_message_detail(
        item=item, folder_key="inbox", mailbox_id="work", mailbox_email="Me@Example.test",
    )


def test_forward_keeps_original_text_and_metadata_across_projection(detail):
    detail["quote"] = "Цитата модели"
    detail["compose_context"]["forward"]["quote_html"] = "<b>Шаблон</b>"
    pin = forward_identity(detail)
    assert pin == forward_identity(_mail_message_for_ai(detail))
    assert pin["id"] == detail["id"] and pin["internet_message_id"] == "<msg@example.test>"
    assert (pin["mailbox_id"], pin["mailbox_email"]) == ("work", "me@example.test")
    assert (pin["sender"], pin["subject"]) == ("client@example.test", "Акт №12")
    assert pin["received_at"] == "2026-05-03T12:30:00+00:00"
    assert all(pin[field] in pin["quote"] for field in ("sender", "subject", "received_at"))
    assert pin["quote"].endswith("\n\n" + detail["body_text"])
    assert pin["body_sha256"] == sha256(detail["body_text"].encode()).hexdigest()
    assert pin["file_refs"] == [
        {"id": "report", "name": "акт.pdf", "content_type": "application/pdf", "size": 324},
    ]
    assert "attachments" not in pin and "to" not in pin
    assert not any(value in str(pin) for value in ("НЕ ЦИТИРОВАТЬ", "Шаблон", "Цитата модели"))


def test_forward_pin_tracks_changes_but_not_read_state_or_inline_data(detail):
    pin = forward_identity(detail)
    detail["is_read"] = True
    detail["attachments"][0]["inline_data_url"] = "data:image/png;base64,AA=="
    assert forward_identity(detail) == pin
    assert forward_identity(dict(detail, body_text=detail["body_text"] + "!"))["body_sha256"] != pin["body_sha256"]
    detail["attachments"][1]["size"] += 1
    assert forward_identity(detail) != pin


def test_forward_requires_full_text_or_visible_files(detail):
    detail.update(body_text="", body_preview="Фрагмент", quote="Текст модели")
    file_only = forward_identity(detail)
    assert file_only["file_refs"] and "НЕ ЦИТИРОВАТЬ" not in file_only["quote"]
    detail["attachments"].pop(1)
    with pytest.raises(ValueError, match="текст"):
        forward_identity(detail)


def test_html_fallback_cannot_supply_original_text(detail):
    detail.update(body_text="", body_text_from_html=True)
    projected = _mail_message_for_ai(detail)
    assert forward_identity(projected) == forward_identity(detail)
    with pytest.raises(ValueError, match="текст"):
        forward_identity(dict(projected, attachments=[]))


def test_forward_never_truncates_even_with_attachments(detail):
    detail["body_text"] = "я" * 31_999 + "\n"
    assert forward_identity(detail)["quote"].endswith(detail["body_text"])
    detail["body_text"] += "!"
    with pytest.raises(ValueError, match="32000"):
        forward_identity(detail)
