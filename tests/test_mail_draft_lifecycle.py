from __future__ import annotations

import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

PROJECT_ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = PROJECT_ROOT / "WEB-itinvent"

if str(WEB_ROOT) not in sys.path:
    sys.path.insert(0, str(WEB_ROOT))

from backend.services.mail_draft_lifecycle import MailDraftLifecycle, MailDraftLifecycleError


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


class FakeAttachment:
    def __init__(self, attachment_id: str):
        self.attachment_id = SimpleNamespace(id=attachment_id)
        self.detached = False

    def detach(self):
        self.detached = True


class FakeMessage:
    created: list["FakeMessage"] = []

    def __init__(
        self,
        *,
        account,
        folder,
        subject,
        body,
        to_recipients,
        cc_recipients,
        bcc_recipients,
    ):
        self.account = account
        self.folder = folder
        self.id = "draft-created"
        self.subject = subject
        self.body = body
        self.to_recipients = to_recipients
        self.cc_recipients = cc_recipients
        self.bcc_recipients = bcc_recipients
        self.attachments = []
        self.saved_update_fields = None
        FakeMessage.created.append(self)

    def attach(self, attachment):
        self.attachments.append(attachment)

    def save(self, update_fields=None):
        self.saved_update_fields = update_fields


class FakeDrafts:
    def __init__(self, existing=None):
        self.existing = existing

    def get(self, *, id: str):
        if self.existing is None:
            raise KeyError(id)
        return self.existing


def _factory():
    return FakeHTMLBody, FakeMailbox, FakeMessage, FakeFileAttachment


def _plan(**overrides):
    values = {
        "recipients": SimpleNamespace(to=["to@example.com"], cc=["cc@example.com"], bcc=[]),
        "subject": "Subject",
        "body": "<p>Body</p>",
        "is_html": True,
        "retain_attachment_ids": [],
    }
    values.update(overrides)
    return SimpleNamespace(**values)


def test_draft_lifecycle_creates_new_draft_with_recipients_and_attachments():
    FakeMessage.created = []
    account = SimpleNamespace(drafts=FakeDrafts())
    lifecycle = MailDraftLifecycle(exchange_classes_factory=_factory)

    draft = lifecycle.upsert_draft(
        account=account,
        draft_plan=_plan(),
        attachments=[("file.txt", b"data")],
    )

    assert draft is FakeMessage.created[0]
    assert draft.subject == "Subject"
    assert isinstance(draft.body, FakeHTMLBody)
    assert [mailbox.email_address for mailbox in draft.to_recipients] == ["to@example.com"]
    assert [attachment.name for attachment in draft.attachments] == ["file.txt"]
    assert draft.saved_update_fields is None


def test_draft_lifecycle_preserves_inline_attachment_metadata():
    from backend.services.mail_outgoing_attachment import MailOutgoingAttachment

    FakeMessage.created = []
    account = SimpleNamespace(drafts=FakeDrafts())
    lifecycle = MailDraftLifecycle(exchange_classes_factory=_factory)

    draft = lifecycle.upsert_draft(
        account=account,
        draft_plan=_plan(),
        attachments=[
            MailOutgoingAttachment(
                filename="screenshot.png",
                content=b"png",
                content_type="image/png",
                content_id="hubit-inline-1@hubit.local",
                is_inline=True,
            )
        ],
    )

    inline = draft.attachments[0]
    assert inline.content_type == "image/png"
    assert inline.content_id == "hubit-inline-1@hubit.local"
    assert inline.is_inline is True


def test_draft_lifecycle_updates_existing_draft_and_detaches_unretained_attachments():
    retained = FakeAttachment("keep")
    removed = FakeAttachment("remove")
    existing = SimpleNamespace(
        id="draft-existing",
        attachments=[retained, removed],
        attach=lambda attachment: existing.attachments.append(attachment),
        save=lambda update_fields=None: setattr(existing, "saved_update_fields", update_fields),
    )
    account = SimpleNamespace(drafts=FakeDrafts(existing=existing))
    lifecycle = MailDraftLifecycle(exchange_classes_factory=_factory)

    draft = lifecycle.upsert_draft(
        account=account,
        draft_plan=_plan(retain_attachment_ids=["keep"], is_html=False, body="plain"),
        attachments=[("new.txt", b"new")],
        draft_exchange_id="draft-existing",
    )

    assert draft is existing
    assert existing.subject == "Subject"
    assert existing.body == "plain"
    assert retained.detached is False
    assert removed.detached is True
    assert [getattr(attachment, "name", "") for attachment in existing.attachments][-1] == "new.txt"
    assert existing.saved_update_fields == ["subject", "body", "to_recipients", "cc_recipients", "bcc_recipients"]


def test_draft_lifecycle_delete_draft_deletes_existing_item():
    deleted = {"called": False}
    existing = SimpleNamespace(delete=lambda: deleted.__setitem__("called", True))
    account = SimpleNamespace(drafts=FakeDrafts(existing=existing))

    MailDraftLifecycle.delete_draft(account=account, draft_exchange_id="draft-existing")

    assert deleted["called"] is True


def test_draft_lifecycle_delete_draft_wraps_exchange_errors():
    account = SimpleNamespace(drafts=FakeDrafts())

    with pytest.raises(MailDraftLifecycleError):
        MailDraftLifecycle.delete_draft(account=account, draft_exchange_id="missing")


class _DraftQuery:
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


class _DraftFolder:
    def __init__(self, items):
        self.items = dict(items)
        self.last_only_fields = None
        self.only_get_ids = []
        self.full_get_ids = []

    def all(self):
        return _DraftQuery(self)

    def get(self, *, id: str):
        self.full_get_ids.append(id)
        raise AssertionError("full folder get should not run when only() works")


def test_draft_lifecycle_loads_existing_draft_attachments_only():
    existing = SimpleNamespace(
        id="draft-existing",
        attachments=[],
        attach=lambda attachment: existing.attachments.append(attachment),
        save=lambda update_fields=None: setattr(existing, "saved_update_fields", update_fields),
    )
    folder = _DraftFolder({"draft-existing": existing})
    account = SimpleNamespace(drafts=folder)
    lifecycle = MailDraftLifecycle(exchange_classes_factory=_factory)

    draft = lifecycle.upsert_draft(
        account=account,
        draft_plan=_plan(),
        attachments=[],
        draft_exchange_id="draft-existing",
    )

    assert draft is existing
    assert folder.last_only_fields == ("attachments",)
    assert folder.only_get_ids == ["draft-existing"]
    assert folder.full_get_ids == []


def test_draft_lifecycle_delete_loads_subject_only():
    deleted = {"called": False}
    existing = SimpleNamespace(delete=lambda: deleted.__setitem__("called", True))
    folder = _DraftFolder({"draft-existing": existing})

    MailDraftLifecycle.delete_draft(account=SimpleNamespace(drafts=folder), draft_exchange_id="draft-existing")

    assert deleted["called"] is True
    assert folder.last_only_fields == ("subject",)
    assert folder.only_get_ids == ["draft-existing"]
    assert folder.full_get_ids == []


class _FailingDraftsFolder:
    def __init__(self, error):
        self.error = error

    def all(self):
        return self

    def only(self, *fields):
        return self

    def get(self, *, id: str):
        raise self.error


def test_draft_lifecycle_upsert_fails_on_transient_lookup_error_without_creating_duplicate():
    FakeMessage.created = []
    account = SimpleNamespace(drafts=_FailingDraftsFolder(TimeoutError("EWS request timed out")))
    lifecycle = MailDraftLifecycle(exchange_classes_factory=_factory)

    with pytest.raises(MailDraftLifecycleError):
        lifecycle.upsert_draft(
            account=account,
            draft_plan=_plan(),
            attachments=[],
            draft_exchange_id="draft-existing",
        )

    assert FakeMessage.created == []


def test_draft_lifecycle_upsert_recreates_draft_when_item_is_gone():
    from exchangelib.errors import DoesNotExist

    FakeMessage.created = []
    account = SimpleNamespace(drafts=_FailingDraftsFolder(DoesNotExist("item not found")))
    lifecycle = MailDraftLifecycle(exchange_classes_factory=_factory)

    draft = lifecycle.upsert_draft(
        account=account,
        draft_plan=_plan(),
        attachments=[],
        draft_exchange_id="draft-deleted-elsewhere",
    )

    assert draft is FakeMessage.created[0]


def test_draft_lifecycle_delete_is_idempotent_when_item_is_gone():
    from exchangelib.errors import DoesNotExist

    account = SimpleNamespace(drafts=_FailingDraftsFolder(DoesNotExist("item not found")))

    MailDraftLifecycle.delete_draft(account=account, draft_exchange_id="draft-deleted-elsewhere")


def test_draft_lifecycle_delete_wraps_transient_delete_errors():
    class _FoundFolder:
        def all(self):
            return self

        def only(self, *fields):
            return self

        def get(self, *, id: str):
            return SimpleNamespace(delete=lambda: (_ for _ in ()).throw(TimeoutError("timed out")))

    account = SimpleNamespace(drafts=_FoundFolder())

    with pytest.raises(MailDraftLifecycleError):
        MailDraftLifecycle.delete_draft(account=account, draft_exchange_id="draft-existing")


def test_draft_lifecycle_upsert_blocks_recreate_when_retained_files_would_be_lost():
    from exchangelib.errors import DoesNotExist

    from backend.services.mail_draft_lifecycle import MailDraftAttachmentsUnavailable

    FakeMessage.created = []
    account = SimpleNamespace(drafts=_FailingDraftsFolder(DoesNotExist("item not found")))
    lifecycle = MailDraftLifecycle(exchange_classes_factory=_factory)

    with pytest.raises(MailDraftAttachmentsUnavailable, match="Черновик недоступен"):
        lifecycle.upsert_draft(
            account=account,
            draft_plan=_plan(retain_attachment_ids=["draft-only-file"]),
            attachments=[],
            draft_exchange_id="draft-deleted-elsewhere",
        )

    assert FakeMessage.created == []


def test_draft_lifecycle_upsert_recreates_without_retained_refs_even_when_gone():
    from exchangelib.errors import DoesNotExist

    FakeMessage.created = []
    account = SimpleNamespace(drafts=_FailingDraftsFolder(DoesNotExist("item not found")))
    lifecycle = MailDraftLifecycle(exchange_classes_factory=_factory)

    draft = lifecycle.upsert_draft(
        account=account,
        draft_plan=_plan(retain_attachment_ids=[]),
        attachments=[("new.txt", b"new")],
        draft_exchange_id="draft-deleted-elsewhere",
    )

    assert draft is FakeMessage.created[0]


def test_is_item_not_found_follow_chain_disabled_ignores_implicit_context():
    from exchangelib.errors import ErrorItemNotFound

    from backend.services.mail_draft_lifecycle import is_item_not_found

    try:
        raise ErrorItemNotFound("item not found")
    except ErrorItemNotFound:
        try:
            raise TimeoutError("EWS request timed out")
        except TimeoutError as exc:
            assert isinstance(exc.__context__, ErrorItemNotFound)
            assert is_item_not_found(exc) is True
            assert is_item_not_found(exc, follow_chain=False) is False
