from __future__ import annotations

import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

PROJECT_ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = PROJECT_ROOT / "WEB-itinvent"

if str(WEB_ROOT) not in sys.path:
    sys.path.insert(0, str(WEB_ROOT))

from backend.services.mail_compose_orchestration import RecipientSet, OutboundSendPlan
from backend.services.mail_outgoing_attachment import MailOutgoingAttachment
from backend.services.mail_send_pipeline import (
    REPLY_INLINE_SOURCE_FIELDS,
    MailSendPipeline,
    MailSendPipelineError,
)


class FakeHTMLBody(str):
    pass


class FakeMailbox:
    def __init__(self, *, email_address: str):
        self.email_address = email_address


class FakeFileAttachment:
    def __init__(self, *, name: str, content: bytes, content_type: str = "", content_id: str = "", is_inline: bool = False):
        self.name = name
        self.content = content
        self.content_type = content_type
        self.content_id = content_id
        self.is_inline = is_inline


class FakeMessage:
    created: list["FakeMessage"] = []

    def __init__(self, **kwargs):
        self.kwargs = kwargs
        self.attachments = []
        self.id = "sent-exchange-id"
        self.message_id = None
        FakeMessage.created.append(self)

    def attach(self, attachment):
        self.attachments.append(attachment)

    def send_and_save(self):
        self.sent = True


def _plan(**overrides):
    payload = dict(
        effective_mailbox_id="mb-1",
        recipients=RecipientSet(to=["to@example.com"], cc=["cc@example.com"], bcc=[]),
        subject="Hello",
        body="<p>Hi</p>",
        is_html=True,
        reply_to_message_id="",
        forward_message_id="",
        draft_id="",
    )
    payload.update(overrides)
    return OutboundSendPlan(**payload)


def _pipeline() -> MailSendPipeline:
    FakeMessage.created.clear()
    return MailSendPipeline(
        exchange_classes_factory=lambda: (FakeHTMLBody, FakeMailbox, FakeMessage, FakeFileAttachment),
    )


def test_send_pipeline_attaches_files_and_saves_to_sent():
    account = SimpleNamespace(sent="sent-folder")
    msg = _pipeline().send(
        account=account,
        send_plan=_plan(),
        attachments=[("note.txt", b"note")],
        internet_message_id="<id@example.com>",
        decode_message_id=lambda _token: ("inbox", "ex-1"),
        resolve_folder=lambda *_args: (SimpleNamespace(), "inbox"),
        locate_message_item=lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("no locate")),
        collect_forwarded_attachments=lambda **_kwargs: (_ for _ in ()).throw(AssertionError("no collect")),
        item_message_id=lambda _item: "",
        resolve_attachment_id=lambda token: token,
        validate_attachments=lambda _attachments: None,
    )

    assert msg.sent is True
    assert msg.kwargs["folder"] == "sent-folder"
    assert msg.kwargs["subject"] == "Hello"
    assert [item.name for item in msg.attachments] == ["note.txt"]
    assert msg.message_id == "<id@example.com>"
    assert [box.email_address for box in msg.kwargs["to_recipients"]] == ["to@example.com"]
    assert [box.email_address for box in msg.kwargs["cc_recipients"]] == ["cc@example.com"]


def test_send_pipeline_attaches_inline_image_with_exchange_metadata():
    from backend.services.mail_outgoing_attachment import MailOutgoingAttachment

    msg = _pipeline().send(
        account=SimpleNamespace(sent="sent-folder"),
        send_plan=_plan(),
        attachments=[
            MailOutgoingAttachment(
                filename="paste.png",
                content=b"png",
                content_type="image/png",
                content_id="hubit-inline-2@hubit.local",
                is_inline=True,
            )
        ],
        decode_message_id=lambda _token: ("inbox", "ex-1"),
        resolve_folder=lambda *_args: (SimpleNamespace(), "inbox"),
        locate_message_item=lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("no locate")),
        collect_forwarded_attachments=lambda **_kwargs: (_ for _ in ()).throw(AssertionError("no collect")),
        item_message_id=lambda _item: "",
        resolve_attachment_id=lambda token: token,
        validate_attachments=lambda _attachments: None,
    )

    inline = msg.attachments[0]
    assert inline.content_type == "image/png"
    assert inline.content_id == "hubit-inline-2@hubit.local"
    assert inline.is_inline is True


def test_send_pipeline_forwards_source_attachments():
    source = SimpleNamespace(message_id="<fwd@example.com>")
    collected = []

    def collect_forwarded_attachments(**kwargs):
        collected.append(kwargs)
        return [("source.pdf", b"pdf")]

    def locate_message_item(account, *, folder_key, exchange_id, only_fields=None):
        assert folder_key == "inbox"
        assert exchange_id == "fwd-ex"
        assert only_fields == ("message_id", "attachments")
        return object(), folder_key, source

    msg = _pipeline().send(
        account=SimpleNamespace(sent="sent-folder"),
        send_plan=_plan(forward_message_id="encoded-forward"),
        attachments=[("manual.txt", b"manual")],
        decode_message_id=lambda token: ("inbox", "fwd-ex") if token == "encoded-forward" else ("inbox", "other"),
        resolve_folder=lambda *_args: (SimpleNamespace(), "inbox"),
        locate_message_item=locate_message_item,
        collect_forwarded_attachments=collect_forwarded_attachments,
        item_message_id=lambda item: item.message_id,
        resolve_attachment_id=lambda token: token,
        validate_attachments=lambda attachments: collected.append({"validated": len(attachments)}),
    )

    assert [item.name for item in msg.attachments] == ["manual.txt", "source.pdf"]
    assert collected[0]["item"] is source
    assert collected[1] == {"validated": 2}
    assert msg.kwargs.get("references") == "<fwd@example.com>" or "references" in msg.kwargs


def test_send_pipeline_forward_allowlist_resolves_selected_attachment_tokens():
    source = SimpleNamespace(message_id="<fwd@example.com>")
    collected = []

    def collect_forwarded_attachments(**kwargs):
        collected.append(kwargs)
        return []

    _pipeline().send(
        account=SimpleNamespace(sent="sent-folder"),
        send_plan=_plan(forward_message_id="encoded-forward"),
        attachments=[],
        forward_attachment_refs=["token-report", ""],
        decode_message_id=lambda token: ("inbox", "fwd-ex") if token == "encoded-forward" else ("inbox", "other"),
        resolve_folder=lambda *_args: (SimpleNamespace(), "inbox"),
        locate_message_item=lambda *_args, **_kwargs: (object(), "inbox", source),
        collect_forwarded_attachments=collect_forwarded_attachments,
        item_message_id=lambda item: item.message_id,
        resolve_attachment_id=lambda token: {"token-report": "att-report"}[token],
        validate_attachments=lambda _attachments: None,
    )

    assert collected[0]["retain_attachment_ids"] == {"att-report"}


def test_send_pipeline_forward_without_allowlist_keeps_all_source_attachments():
    source = SimpleNamespace(message_id="<fwd@example.com>")
    collected = []

    def collect_forwarded_attachments(**kwargs):
        collected.append(kwargs)
        return []

    _pipeline().send(
        account=SimpleNamespace(sent="sent-folder"),
        send_plan=_plan(forward_message_id="encoded-forward"),
        attachments=[],
        decode_message_id=lambda token: ("inbox", "fwd-ex") if token == "encoded-forward" else ("inbox", "other"),
        resolve_folder=lambda *_args: (SimpleNamespace(), "inbox"),
        locate_message_item=lambda *_args, **_kwargs: (object(), "inbox", source),
        collect_forwarded_attachments=collect_forwarded_attachments,
        item_message_id=lambda item: item.message_id,
        resolve_attachment_id=lambda _token: (_ for _ in ()).throw(AssertionError("not resolved")),
        validate_attachments=lambda _attachments: None,
    )

    assert collected[0]["retain_attachment_ids"] is None


def test_send_pipeline_rejects_invalid_forward_attachment_reference():
    def resolve_attachment_id(_token):
        raise ValueError("malformed token")

    with pytest.raises(MailSendPipelineError, match="Invalid attachment reference"):
        _pipeline().send(
            account=SimpleNamespace(sent="sent-folder"),
            send_plan=_plan(),
            attachments=[],
            forward_attachment_refs=["bad-token"],
            decode_message_id=lambda _token: ("inbox", "other"),
            resolve_folder=lambda *_args: (SimpleNamespace(), "inbox"),
            locate_message_item=lambda *_args, **_kwargs: (object(), "inbox", SimpleNamespace(message_id="<x@example.com>")),
            collect_forwarded_attachments=lambda **_kwargs: [],
            item_message_id=lambda item: item.message_id,
            resolve_attachment_id=resolve_attachment_id,
            validate_attachments=lambda _attachments: None,
        )


@pytest.mark.parametrize(("body", "is_html"), [
    ("<p>Hi</p>", True),
    ('Example: <img src="cid:logo">', False),
    ('<blockquote>See cid:report and &lt;img src=&quot;cid:logo&quot;&gt;</blockquote>', True),
])
def test_send_pipeline_reply_loads_header_fields_only(body, is_html):
    source = SimpleNamespace(message_id="<reply@example.com>", references="<prev@example.com>")
    located = {}

    def locate_message_item(account, *, folder_key, exchange_id, only_fields=None):
        located.update(folder_key=folder_key, exchange_id=exchange_id, only_fields=only_fields)
        return object(), folder_key, source

    msg = _pipeline().send(
        account=SimpleNamespace(sent="sent-folder"),
        send_plan=_plan(reply_to_message_id="encoded-reply", body=body, is_html=is_html),
        attachments=[],
        decode_message_id=lambda token: ("inbox", "reply-ex") if token == "encoded-reply" else ("inbox", "other"),
        resolve_folder=lambda *_args: (SimpleNamespace(), "inbox"),
        locate_message_item=locate_message_item,
        collect_forwarded_attachments=lambda **_kwargs: (_ for _ in ()).throw(AssertionError("no collect")),
        item_message_id=lambda item: item.message_id,
        resolve_attachment_id=lambda token: token,
        validate_attachments=lambda _attachments: None,
    )

    assert located == {
        "folder_key": "inbox",
        "exchange_id": "reply-ex",
        "only_fields": ("message_id", "references"),
    }
    assert msg.kwargs.get("in_reply_to") == "<reply@example.com>" or "in_reply_to" in msg.kwargs


class FakeReplyItem:
    def __init__(self, **kwargs):
        self.kwargs = kwargs
        self.id = "threaded-reply-id"
        self.sent = False
        self.copy_to_folder = None

    def send(self, save_copy=True, copy_to_folder=None):
        self.sent = True
        self.save_copy = save_copy
        self.copy_to_folder = copy_to_folder
        return self


class FakeReplySource:
    def __init__(self):
        self.message_id = "<reply@example.com>"
        self.references = "<prev@example.com>"
        self.calls = []

    def create_reply(self, subject, body, to_recipients=None, cc_recipients=None, bcc_recipients=None, author=None):
        item = FakeReplyItem(
            subject=subject,
            body=body,
            to_recipients=to_recipients,
            cc_recipients=cc_recipients,
            bcc_recipients=bcc_recipients,
            author=author,
        )
        self.calls.append(item)
        return item


def test_send_pipeline_reply_uses_exchange_create_reply_without_attachments():
    source = FakeReplySource()
    account = SimpleNamespace(sent="sent-folder")
    quoted_body = (
        '<div data-mail-outgoing="true">'
        "<p>Согласен</p>"
        '<div data-mail-quoted-block="true"><div class="quoted-mail"><p>Старое</p></div></div>'
        "</div>"
    )

    msg = _pipeline().send(
        account=account,
        send_plan=_plan(reply_to_message_id="encoded-reply", body=quoted_body),
        attachments=[],
        decode_message_id=lambda token: ("inbox", "reply-ex") if token == "encoded-reply" else ("inbox", "other"),
        resolve_folder=lambda *_args: (SimpleNamespace(), "inbox"),
        locate_message_item=lambda *_args, **_kwargs: (object(), "inbox", source),
        collect_forwarded_attachments=lambda **_kwargs: (_ for _ in ()).throw(AssertionError("no collect")),
        item_message_id=lambda item: item.message_id,
        resolve_attachment_id=lambda token: token,
        validate_attachments=lambda _attachments: None,
    )

    assert msg is source.calls[0]
    assert msg.sent is True
    assert msg.copy_to_folder == "sent-folder"
    assert "Согласен" in str(msg.kwargs["body"])
    assert "Старое" not in str(msg.kwargs["body"])
    assert FakeMessage.created == []


def test_send_pipeline_native_reply_preserves_prepared_html_quote():
    source = FakeReplySource()
    prepared_body = (
        '<div data-mail-outgoing="true">'
        '<div data-mail-native-body="true"><p>Новый ответ<br>Вторая строка</p></div>'
        '<div data-mail-quoted-block="true">'
        '<div data-mail-native-quote="true" data-mail-quoted-history="true">'
        '<div class="quoted-mail"><blockquote><strong>Форматированный исходный текст</strong></blockquote></div>'
        "</div></div></div>"
    )

    msg = _pipeline().send(
        account=SimpleNamespace(sent="sent-folder"),
        send_plan=_plan(reply_to_message_id="encoded-reply", body=prepared_body),
        attachments=[],
        decode_message_id=lambda token: ("inbox", "reply-ex") if token == "encoded-reply" else ("inbox", "other"),
        resolve_folder=lambda *_args: (SimpleNamespace(), "inbox"),
        locate_message_item=lambda *_args, **_kwargs: (object(), "inbox", source),
        collect_forwarded_attachments=lambda **_kwargs: (_ for _ in ()).throw(AssertionError("no collect")),
        item_message_id=lambda item: item.message_id,
        resolve_attachment_id=lambda token: token,
        validate_attachments=lambda _attachments: None,
    )

    assert source.calls == []
    assert msg is FakeMessage.created[0]
    assert msg.sent is True
    assert msg.kwargs["in_reply_to"] == "<reply@example.com>"
    assert "Новый ответ<br>Вторая строка" in str(msg.kwargs["body"])
    assert "<strong>Форматированный исходный текст</strong>" in str(msg.kwargs["body"])


def test_send_pipeline_reply_keeps_new_message_path_when_attachments_present():
    source = FakeReplySource()
    msg = _pipeline().send(
        account=SimpleNamespace(sent="sent-folder"),
        send_plan=_plan(reply_to_message_id="encoded-reply"),
        attachments=[("note.txt", b"note")],
        decode_message_id=lambda token: ("inbox", "reply-ex") if token == "encoded-reply" else ("inbox", "other"),
        resolve_folder=lambda *_args: (SimpleNamespace(), "inbox"),
        locate_message_item=lambda *_args, **_kwargs: (object(), "inbox", source),
        collect_forwarded_attachments=lambda **_kwargs: (_ for _ in ()).throw(AssertionError("no collect")),
        item_message_id=lambda item: item.message_id,
        resolve_attachment_id=lambda token: token,
        validate_attachments=lambda _attachments: None,
    )

    assert source.calls == []
    assert msg.kwargs.get("in_reply_to") == "<reply@example.com>" or "in_reply_to" in msg.kwargs
    assert [item.name for item in msg.attachments] == ["note.txt"]


def test_send_pipeline_forward_passes_quoted_body_for_inline_images():
    source = SimpleNamespace(message_id="<fwd@example.com>")
    collected = []

    def collect_forwarded_attachments(**kwargs):
        collected.append(kwargs)
        return [
            MailOutgoingAttachment(
                filename="logo.png",
                content=b"png",
                content_type="image/png",
                content_id="logo123",
                is_inline=True,
            )
        ]

    body = '<p>Пересылаю</p><div class="quoted-mail"><p><img src="cid:logo123" /></p></div>'
    msg = _pipeline().send(
        account=SimpleNamespace(sent="sent-folder"),
        send_plan=_plan(forward_message_id="encoded-forward", body=body),
        attachments=[],
        decode_message_id=lambda token: ("inbox", "fwd-ex") if token == "encoded-forward" else ("inbox", "other"),
        resolve_folder=lambda *_args: (SimpleNamespace(), "inbox"),
        locate_message_item=lambda *_args, **_kwargs: (object(), "inbox", source),
        collect_forwarded_attachments=collect_forwarded_attachments,
        item_message_id=lambda item: item.message_id,
        resolve_attachment_id=lambda token: token,
        validate_attachments=lambda _attachments: None,
    )

    assert "cid:logo123" in collected[0]["body_html"]
    assert [(item.name, item.content_id, item.is_inline) for item in msg.attachments] == [
        ("logo.png", "logo123", True)
    ]


def test_send_pipeline_reply_attaches_source_inline_images_referenced_in_quote():
    source = FakeReplySource()
    located = {}
    collected = []

    def locate_message_item(account, *, folder_key, exchange_id, only_fields=None):
        located.update(folder_key=folder_key, exchange_id=exchange_id, only_fields=only_fields)
        return object(), folder_key, source

    def collect_forwarded_attachments(**kwargs):
        collected.append(kwargs)
        return [
            MailOutgoingAttachment(
                filename="logo.png",
                content=b"png",
                content_type="image/png",
                content_id="logo123",
                is_inline=True,
            )
        ]

    body = (
        '<div data-mail-outgoing="true">'
        "<p>Ответ</p>"
        '<div data-mail-quoted-block="true"><p><img src="cid:logo123" /></p></div>'
        "</div>"
    )
    msg = _pipeline().send(
        account=SimpleNamespace(sent="sent-folder"),
        send_plan=_plan(reply_to_message_id="encoded-reply", body=body),
        attachments=[],
        decode_message_id=lambda token: ("inbox", "reply-ex") if token == "encoded-reply" else ("inbox", "other"),
        resolve_folder=lambda *_args: (SimpleNamespace(), "inbox"),
        locate_message_item=locate_message_item,
        collect_forwarded_attachments=collect_forwarded_attachments,
        item_message_id=lambda item: item.message_id,
        resolve_attachment_id=lambda token: token,
        validate_attachments=lambda _attachments: None,
    )

    assert located["only_fields"] == REPLY_INLINE_SOURCE_FIELDS
    assert collected[0]["inline_only"] is True
    assert "cid:logo123" in collected[0]["body_html"]
    assert msg is FakeMessage.created[0]
    assert [(item.name, item.content_id, item.is_inline) for item in msg.attachments] == [
        ("logo.png", "logo123", True)
    ]
    assert msg.kwargs.get("in_reply_to") == "<reply@example.com>"


class _FakeDraftQuery:
    def __init__(self, folder):
        self.folder = folder

    def only(self, *fields):
        self.folder.last_only_fields = fields
        return self

    def get(self, *, id: str):
        self.folder.only_get_ids.append(id)
        if id not in self.folder.items:
            raise KeyError(id)
        return self.folder.items[id]


class _FakeDraftFolder:
    def __init__(self, items, *, fail_only=False):
        self.items = dict(items)
        self.last_only_fields = None
        self.only_get_ids = []
        self.full_get_ids = []
        self.fail_only = fail_only

    def all(self):
        return _FakeDraftQuery(self)

    def get(self, *, id: str):
        self.full_get_ids.append(id)
        if self.fail_only:
            return self.items[id]
        raise AssertionError("full folder get should not run when only() works")


def test_send_pipeline_draft_loads_attachments_only():
    draft_item = SimpleNamespace(id="draft-ex")
    folder = _FakeDraftFolder({"draft-ex": draft_item})
    collected = []

    msg = _pipeline().send(
        account=SimpleNamespace(sent="sent-folder", drafts=folder),
        send_plan=_plan(draft_id="encoded-draft"),
        attachments=[("new.txt", b"new")],
        decode_message_id=lambda token: ("drafts", "draft-ex") if token == "encoded-draft" else ("inbox", "other"),
        resolve_folder=lambda *_args: (folder, "drafts"),
        locate_message_item=lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("no locate")),
        collect_forwarded_attachments=lambda **kwargs: collected.append(kwargs) or [("kept.pdf", b"pdf")],
        item_message_id=lambda _item: "",
        resolve_attachment_id=lambda token: token,
        validate_attachments=lambda _attachments: None,
    )

    assert folder.last_only_fields == ("attachments",)
    assert folder.only_get_ids == ["draft-ex"]
    assert folder.full_get_ids == []
    assert collected[0]["item"] is draft_item
    assert [item.name for item in msg.attachments] == ["new.txt", "kept.pdf"]


def test_send_pipeline_draft_falls_back_to_full_get():
    draft_item = SimpleNamespace(id="draft-ex")
    folder = _FakeDraftFolder({"draft-ex": draft_item}, fail_only=True)

    def _failing_only(*_fields):
        raise RuntimeError("only unsupported")

    folder.all = lambda: SimpleNamespace(only=_failing_only)

    collected = []
    _pipeline().send(
        account=SimpleNamespace(sent="sent-folder", drafts=folder),
        send_plan=_plan(draft_id="encoded-draft"),
        attachments=[],
        decode_message_id=lambda token: ("drafts", "draft-ex") if token == "encoded-draft" else ("inbox", "other"),
        resolve_folder=lambda *_args: (folder, "drafts"),
        locate_message_item=lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("no locate")),
        collect_forwarded_attachments=lambda **kwargs: collected.append(kwargs) or [],
        item_message_id=lambda _item: "",
        resolve_attachment_id=lambda token: token,
        validate_attachments=lambda _attachments: None,
    )

    assert folder.full_get_ids == ["draft-ex"]
    assert collected[0]["item"] is draft_item


def test_send_pipeline_rejects_non_draft_folder():
    with pytest.raises(MailSendPipelineError, match="Draft id must point to drafts folder"):
        _pipeline().send(
            account=SimpleNamespace(sent="sent-folder"),
            send_plan=_plan(draft_id="encoded-draft"),
            attachments=[],
            decode_message_id=lambda _token: ("inbox", "draft-ex"),
            resolve_folder=lambda *_args: (SimpleNamespace(), "inbox"),
            locate_message_item=lambda *_args, **_kwargs: (None, "", None),
            collect_forwarded_attachments=lambda **_kwargs: [],
            item_message_id=lambda _item: "",
            resolve_attachment_id=lambda token: token,
            validate_attachments=lambda _attachments: None,
        )


def test_send_pipeline_missing_exchangelib_uses_dedicated_code():
    pipeline = MailSendPipeline(
        exchange_classes_factory=lambda: (_ for _ in ()).throw(
            MailSendPipelineError("exchangelib package is not installed", code="MAIL_EXCHANGELIB_MISSING")
        )
    )
    with pytest.raises(MailSendPipelineError) as exc_info:
        pipeline.send(
            account=SimpleNamespace(sent="sent-folder"),
            send_plan=_plan(),
            attachments=[],
            decode_message_id=lambda _token: ("inbox", "ex-1"),
            resolve_folder=lambda *_args: (SimpleNamespace(), "inbox"),
            locate_message_item=lambda *_args, **_kwargs: (None, "", None),
            collect_forwarded_attachments=lambda **_kwargs: [],
            item_message_id=lambda _item: "",
            resolve_attachment_id=lambda token: token,
            validate_attachments=lambda _attachments: None,
        )
    assert exc_info.value.code == "MAIL_EXCHANGELIB_MISSING"


def test_send_error_code_classifies_ambiguous_ews_errors():
    from backend.services.mail_send_pipeline import (
        MAIL_SEND_OUTCOME_UNKNOWN,
        send_error_code,
    )

    try:
        from exchangelib.errors import (
            ErrorConnectionFailed,
            ErrorInsufficientResources,
            ErrorInternalServerError,
            ErrorMailboxStoreUnavailable,
            ErrorMessageSizeExceeded,
            ErrorServerBusy,
            ErrorTimeoutExpired,
        )
    except Exception:
        pytest.skip("exchangelib error classes unavailable")

    for error_cls in (
        ErrorServerBusy,
        ErrorMailboxStoreUnavailable,
        ErrorConnectionFailed,
        ErrorInsufficientResources,
        ErrorInternalServerError,
        ErrorTimeoutExpired,
    ):
        assert send_error_code(error_cls("x")) == MAIL_SEND_OUTCOME_UNKNOWN

    assert send_error_code(ErrorMessageSizeExceeded("x")) == "MAIL_SEND_FAILED"
    assert send_error_code(ValueError("x")) == "MAIL_SEND_FAILED"
    assert send_error_code(RuntimeError("x")) == MAIL_SEND_OUTCOME_UNKNOWN


class _NotFoundDraftFolder(_FakeDraftFolder):
    """Draft folder where every lookup path raises a real EWS not-found error."""

    def __init__(self, error=None):
        super().__init__({})
        if error is not None:
            self.error = error
        else:
            from exchangelib.errors import ErrorItemNotFound
            self.error = ErrorItemNotFound("item not found")

    def all(self):
        return self

    def only(self, *fields):
        return self

    def get(self, *, id: str):
        raise self.error


def _recovery_send_kwargs(folder, **overrides):
    source = SimpleNamespace(message_id="<fwd@example.com>")
    kwargs = dict(
        account=SimpleNamespace(sent="sent-folder", drafts=folder),
        send_plan=_plan(draft_id="encoded-draft", forward_message_id="encoded-forward"),
        attachments=[],
        decode_message_id=lambda token: {
            "encoded-draft": ("drafts", "draft-ex"),
            "encoded-forward": ("inbox", "fwd-ex"),
        }[token],
        resolve_folder=lambda *_args: (folder, "drafts"),
        locate_message_item=lambda *_args, **_kw: (object(), "inbox", source),
        collect_forwarded_attachments=lambda **_kw: [],
        item_message_id=lambda item: item.message_id,
        resolve_attachment_id=lambda token: token,
        validate_attachments=lambda _items: None,
    )
    kwargs.update(overrides)
    return kwargs


def test_send_pipeline_recovers_missing_draft_for_forward_without_draft_files():
    folder = _NotFoundDraftFolder()
    pdfs = [(f"doc{index}.pdf", b"pdf") for index in range(16)]
    collected = []

    def collect_forwarded_attachments(**kwargs):
        collected.append(kwargs)
        return list(pdfs)

    msg = _pipeline().send(
        **_recovery_send_kwargs(
            folder,
            attachments=[("picked.txt", b"local")],
            retain_existing_attachments=[],
            collect_forwarded_attachments=collect_forwarded_attachments,
        )
    )

    assert msg.sent is True
    assert len(FakeMessage.created) == 1
    assert [item.name for item in msg.attachments] == ["picked.txt"] + [f"doc{index}.pdf" for index in range(16)]
    assert collected and collected[0]["item"].message_id == "<fwd@example.com>"


def test_send_pipeline_recovers_missing_draft_inline_images_when_supplied():
    folder = _NotFoundDraftFolder()
    body = '<p>Пересылаю</p><div class="quoted-mail"><img src="cid:logo" /></div>'

    def collect_forwarded_attachments(**_kwargs):
        return [
            MailOutgoingAttachment(
                filename="logo.png",
                content=b"png",
                content_type="image/png",
                content_id="logo",
                is_inline=True,
            )
        ]

    msg = _pipeline().send(
        **_recovery_send_kwargs(
            folder,
            send_plan=_plan(draft_id="encoded-draft", forward_message_id="encoded-forward", body=body),
            retain_existing_attachments=[],
            collect_forwarded_attachments=collect_forwarded_attachments,
        )
    )

    assert msg.sent is True
    assert [(item.name, item.content_id) for item in msg.attachments] == [("logo.png", "logo")]


def test_send_pipeline_recovered_forward_blocks_unresolved_inline_content_id():
    folder = _NotFoundDraftFolder()
    body = '<p>Пересылаю</p><div class="quoted-mail"><img src="cid:missing-inline" /></div>'

    with pytest.raises(MailSendPipelineError) as exc_info:
        _pipeline().send(
            **_recovery_send_kwargs(
                folder,
                send_plan=_plan(draft_id="encoded-draft", forward_message_id="encoded-forward", body=body),
                retain_existing_attachments=[],
                collect_forwarded_attachments=lambda **_kw: [],
            )
        )

    assert exc_info.value.code == "MAIL_SEND_SOURCE_UNAVAILABLE"
    assert "встроенные изображения" in str(exc_info.value)
    assert FakeMessage.created == []


def test_send_pipeline_missing_draft_without_explicit_empty_retain_is_not_recovered():
    folder = _NotFoundDraftFolder()

    with pytest.raises(MailSendPipelineError) as exc_info:
        _pipeline().send(**_recovery_send_kwargs(folder))

    assert exc_info.value.code == "MAIL_SEND_SOURCE_UNAVAILABLE"
    assert "черновик" in str(exc_info.value).lower()
    assert FakeMessage.created == []


def test_send_pipeline_missing_draft_with_retained_refs_is_not_recovered():
    folder = _NotFoundDraftFolder()

    with pytest.raises(MailSendPipelineError) as exc_info:
        _pipeline().send(**_recovery_send_kwargs(folder, retain_existing_attachments=["draft-file-token"]))

    assert exc_info.value.code == "MAIL_SEND_SOURCE_UNAVAILABLE"
    assert FakeMessage.created == []


def test_send_pipeline_missing_draft_without_forward_is_not_recovered():
    folder = _NotFoundDraftFolder()

    with pytest.raises(MailSendPipelineError) as exc_info:
        _pipeline().send(
            **_recovery_send_kwargs(
                folder,
                send_plan=_plan(draft_id="encoded-draft"),
                retain_existing_attachments=[],
            )
        )

    assert exc_info.value.code == "MAIL_SEND_SOURCE_UNAVAILABLE"
    assert FakeMessage.created == []


def test_send_pipeline_transient_draft_lookup_error_is_not_a_missing_draft():
    folder = _NotFoundDraftFolder(TimeoutError("EWS request timed out"))

    with pytest.raises(MailSendPipelineError) as exc_info:
        _pipeline().send(**_recovery_send_kwargs(folder, retain_existing_attachments=[]))

    assert exc_info.value.code == "MAIL_SEND_SOURCE_UNAVAILABLE"
    assert FakeMessage.created == []


def test_send_pipeline_missing_forward_source_uses_source_unavailable_code():
    from exchangelib.errors import ErrorItemNotFound

    def locate_message_item(*_args, **_kwargs):
        raise ErrorItemNotFound("item not found")

    with pytest.raises(MailSendPipelineError) as exc_info:
        _pipeline().send(
            account=SimpleNamespace(sent="sent-folder"),
            send_plan=_plan(forward_message_id="encoded-forward"),
            attachments=[],
            decode_message_id=lambda token: ("inbox", "fwd-ex"),
            resolve_folder=lambda *_args: (SimpleNamespace(), "inbox"),
            locate_message_item=locate_message_item,
            collect_forwarded_attachments=lambda **_kw: [],
            item_message_id=lambda item: item.message_id,
            resolve_attachment_id=lambda token: token,
            validate_attachments=lambda _items: None,
        )

    assert exc_info.value.code == "MAIL_SEND_SOURCE_UNAVAILABLE"
    assert "исходное письмо" in str(exc_info.value)
    assert FakeMessage.created == []


class _NotFoundThenTimeoutDraftFolder:
    """First lookups raise not-found; the final fallback raises a timeout.

    Because the last raise happens inside the previous exception handler, the
    timeout carries the not-found error as implicit __context__ — exactly like
    the real fallback chain in _get_folder_item.
    """

    def __init__(self):
        self.calls = 0

    def all(self):
        return self

    def only(self, *fields):
        return self

    def get(self, *, id: str):
        self.calls += 1
        if self.calls <= 2:
            from exchangelib.errors import ErrorItemNotFound
            raise ErrorItemNotFound("item not found")
        raise TimeoutError("EWS request timed out")


def test_send_pipeline_timeout_after_not_found_fallbacks_is_not_recovered():
    folder = _NotFoundThenTimeoutDraftFolder()

    with pytest.raises(MailSendPipelineError) as exc_info:
        _pipeline().send(**_recovery_send_kwargs(folder, retain_existing_attachments=[]))

    assert exc_info.value.code == "MAIL_SEND_SOURCE_UNAVAILABLE"
    assert "черновик" in str(exc_info.value).lower()
    assert FakeMessage.created == []
