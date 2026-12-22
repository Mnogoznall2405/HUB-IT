"""Plain-text forwarding: exercise the real detail serializer and byte reader without EWS."""
import hashlib
import sys
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from exchangelib import Body, HTMLBody

from backend.services.mail_service import MailPayloadTooLargeError, MailServiceError, mail_service


class FileAttachment(SimpleNamespace):
    pass


class ItemAttachment(SimpleNamespace):
    pass


def file(part_id, data=b"abc", **fields):
    return FileAttachment(
        attachment_id=SimpleNamespace(id=part_id), name="report.pdf", content=data,
        size=len(data), content_type="application/pdf", **fields,
    )


@pytest.fixture
def source(monkeypatch):
    monkeypatch.setitem(sys.modules, "exchangelib.attachments", SimpleNamespace(
        FileAttachment=FileAttachment, ItemAttachment=ItemAttachment,
    ))
    item = SimpleNamespace(id="ews-1", body='<img src="cid:logo">', attachments=[file("a")])
    profile = {"mailbox_id": "work", "email": "self@example.test"}
    account = SimpleNamespace(protocol=SimpleNamespace(get_attachments=Mock()))
    monkeypatch.setattr(mail_service, "_resolve_account_context", lambda **kw: {"account": account, "profile": profile})
    fetch = Mock(return_value=(None, "inbox", item))
    monkeypatch.setattr(mail_service, "_locate_message_item", fetch)
    monkeypatch.setattr(mail_service, "_cached_attachment_content", lambda **kw: pytest.fail("cached bytes"))
    request = dict(user_id=42, mailbox_id="work", message_id=mail_service._encode_message_id("inbox", item.id, "work"))

    def read():
        return mail_service.get_message(**request, fresh=True)

    def snapshot(detail):
        return mail_service.forward_attachments(**request, message=detail)

    return SimpleNamespace(item=item, profile=profile, read=read, snapshot=snapshot, fetch=fetch, request=request)


def test_literal_cid_in_text_keeps_regular_forwarded_file_but_not_explicit_inline(source):
    source.item.body = Body("Example:\n<img src=\"cid:report\">")
    source.item.attachments = [file("report", content_id="<report>"), file("inline", is_inline=True)]
    detail = source.read()
    pins, pairs = source.snapshot(detail)
    assert pairs == [("report.pdf", b"abc")]
    assert [pin["attachment_id"] for pin in pins] == ["report"]

    # A real HTML reference now changes the classification; a stale pin must fail.
    source.item.body = HTMLBody(str(source.item.body))
    with pytest.raises(MailServiceError, match="metadata changed"):
        source.snapshot(detail)
    assert source.snapshot(source.read()) == ([], [])


def test_fresh_bytes_bound_by_id_not_name_or_position(source):
    source.item.attachments.extend([
        file("b", b"", content_id="<unused>"),
        file("hidden", is_inline=True),
        file("logo", content_id="<Logo>"),
    ])
    detail = source.read()
    source.item.attachments.reverse()
    pins, pairs = source.snapshot(detail)
    assert pairs == [("report.pdf", b"abc"), ("report.pdf", b"")]
    assert pins == [
        {"attachment_id": part_id, "file_name": "report.pdf", "mime": "application/pdf",
         "size_bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
        for part_id, data in (("a", b"abc"), ("b", b""))
    ]
    source.item.attachments[-1] = file("a", b"xyz")
    new_pins, new_pairs = source.snapshot(detail)
    assert new_pairs[0] == ("report.pdf", b"xyz")
    assert new_pins[0]["sha256"] != pins[0]["sha256"]


def test_attached_message_pins_the_actual_eml_not_exchange_storage_size(source):
    data = b"Subject: Nested\r\n\r\nBody"
    source.item.attachments = [ItemAttachment(
        attachment_id=SimpleNamespace(id="nested"), name="nested", size=4096,
        item=SimpleNamespace(mime_content=data),
    )]
    pins, pairs = source.snapshot(source.read())
    assert pairs == [("nested.eml", data)]
    assert pins == [{
        "attachment_id": "nested", "file_name": "nested.eml", "mime": "message/rfc822",
        "size_bytes": len(data), "sha256": hashlib.sha256(data).hexdigest(),
    }]


@pytest.mark.parametrize("parts", [[], [file("logo", content_id="logo"), file("hidden", is_inline=True)]])
def test_no_regular_files_never_reopens_exchange(source, parts):
    source.item.attachments = parts
    detail = source.read()
    source.fetch.side_effect = AssertionError("unexpected Exchange access")
    assert source.snapshot(detail) == ([], [])


@pytest.mark.parametrize("change", [
    "missing", "extra", "duplicate", "renamed", "hidden", "unsupported", "empty", "unreadable",
])
def test_no_partial_forward_on_changed_or_unavailable_part(source, change):
    parts = source.item.attachments
    parts.append(file("b"))
    detail = source.read()
    if change == "missing":
        parts.pop()
    elif change == "extra":
        parts.append(file("c"))
    elif change == "duplicate":
        parts[1] = file("a")
    elif change == "renamed":
        parts[1].name = "different.pdf"
    elif change == "hidden":
        parts[1].is_inline = True
    elif change == "unsupported":
        parts[1] = SimpleNamespace(**vars(parts[1]))
    elif change == "empty":
        parts[1].content = b""
    else:
        parts[1].content = None
    with pytest.raises(MailServiceError):
        source.snapshot(detail)


@pytest.mark.parametrize("scope", ["detail", "token", "account", "item"])
def test_rejects_different_source_or_mailbox(source, scope):
    detail = source.read()
    if scope == "detail":
        detail["mailbox_id"] = "other"
    elif scope == "token":
        detail["id"] = source.request["message_id"] = mail_service._encode_message_id("inbox", "ews-1", "other")
    elif scope == "account":
        source.profile["mailbox_id"] = "other"
    else:
        source.item.id = "ews-2"
    with pytest.raises(MailServiceError):
        source.snapshot(detail)


def test_count_and_actual_byte_limits(source, monkeypatch):
    monkeypatch.setenv("MAIL_MAX_FILES", "1")
    monkeypatch.setenv("MAIL_MAX_TOTAL_SIZE_MB", "1")
    source.item.attachments.append(file("b"))
    detail = source.read()
    with pytest.raises(MailPayloadTooLargeError):
        source.snapshot(detail)
    source.item.attachments.pop()
    source.item.attachments[0].content = b"x" * (1024 * 1024 + 1)
    with pytest.raises(MailPayloadTooLargeError):
        source.snapshot(source.read())
