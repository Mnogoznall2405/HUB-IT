from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from sqlalchemy import select

from backend.appdb.db import app_session
from backend.appdb.models import AppMyFile, AppMyFileAudit
from backend.models.auth import User
from backend.services.my_files_service import (
    MyFilesService,
    MyFilesValidationError,
)
from backend.services.my_files_antivirus_service import SecurityScanResult
from backend.services.secret_crypto_service import _build_fernet


@pytest.fixture(autouse=True)
def _configure_share_token_key(monkeypatch):
    monkeypatch.setenv("MY_FILES_SHARE_TOKEN_KEY", "test-my-files-share-token-key")
    _build_fernet.cache_clear()
    yield
    _build_fernet.cache_clear()


@pytest.fixture(autouse=True)
def _prebuilt_app_schema(prebuilt_app_db):
    return prebuilt_app_db


def _sqlite_url(path: Path) -> str:
    return f"sqlite:///{path.as_posix()}"


def _user(user_id: int = 7) -> User:
    return User(id=user_id, username=f"user-{user_id}", role="viewer", is_active=True)


def _new_service(tmp_path: Path) -> MyFilesService:
    return MyFilesService(
        database_url=_sqlite_url(tmp_path / "app.db"),
        storage_root=tmp_path / "my-files",
        antivirus_scanner=lambda _path: SecurityScanResult(status="clean", engine="test"),
    )


def _ready_file(service: MyFilesService, actor: User, name: str, retention: int, payload: bytes = b"data") -> dict:
    spool = service.new_spool_path(name)
    spool.write_bytes(payload)
    created = service.create_pending_upload(
        actor=actor,
        original_file_name=name,
        mime_type="application/octet-stream",
        spool_path=spool,
        original_size_bytes=len(payload),
        retention_days=retention,
    )
    service.process_file(created["id"])
    return created


def _set_expiry(service: MyFilesService, file_id: str, expires_at: datetime) -> None:
    with app_session(service._database_url_or_raise()) as session:
        row = session.get(AppMyFile, file_id)
        row.expires_at = expires_at


def test_extend_retention_updates_expiry_and_audit(tmp_path):
    service = _new_service(tmp_path)
    actor = _user()
    created = _ready_file(service, actor, "a.bin", 1)

    result = service.extend_files_retention(actor=actor, file_ids=[created["id"]], retention_days=30)

    assert result["updated"] == 1
    item = result["results"][0]
    assert item["ok"] is True
    new_expiry = datetime.fromisoformat(item["expires_at"])
    assert new_expiry > datetime.now(timezone.utc) + timedelta(days=29)
    with app_session(service._database_url_or_raise()) as session:
        row = session.get(AppMyFile, created["id"])
        assert int(row.retention_days) == 30
        audit = session.scalars(
            select(AppMyFileAudit).where(
                AppMyFileAudit.file_id == created["id"],
                AppMyFileAudit.action == "retention_extended",
            )
        ).all()
        assert len(audit) == 1
        assert "1 -> 30" in audit[0].details


def test_extend_retention_forever(tmp_path):
    service = _new_service(tmp_path)
    actor = _user()
    created = _ready_file(service, actor, "keep.bin", 3)

    result = service.extend_files_retention(actor=actor, file_ids=[created["id"]], retention_days=0)

    assert result["updated"] == 1
    new_expiry = datetime.fromisoformat(result["results"][0]["expires_at"])
    assert new_expiry > datetime.now(timezone.utc) + timedelta(days=36000)


def test_extend_retention_never_shortens_existing_deadline(tmp_path):
    service = _new_service(tmp_path)
    actor = _user()
    long_term = _ready_file(service, actor, "long.bin", 30)
    forever = _ready_file(service, actor, "forever.bin", 0)
    result = service.extend_files_retention(
        actor=actor, file_ids=[long_term["id"], forever["id"]], retention_days=1
    )
    assert result["updated"] == 0
    assert [item["error"] for item in result["results"]] == ["would_shorten", "would_shorten"]
    with app_session(service._database_url_or_raise()) as session:
        assert session.get(AppMyFile, long_term["id"]).retention_days == 30
        assert session.get(AppMyFile, forever["id"]).retention_days == 0


def test_upload_reservation_reuse_preserves_explicit_retention(tmp_path):
    service = _new_service(tmp_path)
    actor = _user()
    def reserve(days):
        return service.reserve_upload(
            actor=actor, original_file_name="retry.bin", mime_type="application/octet-stream",
            spool_path=service.new_spool_path("retry.bin"), expected_size_bytes=100,
            retention_days=days, reuse_existing=True,
        )
    first = reserve(1)
    second = reserve(7)
    assert first["id"] != second["id"]
    assert reserve(7)["id"] == second["id"]
    assert service.get_upload_session(file_id=second["id"], user_id=actor.id)["retention_days"] == 7


def test_extend_retention_rejects_invalid_days(tmp_path):
    service = _new_service(tmp_path)
    actor = _user()
    created = _ready_file(service, actor, "b.bin", 1)

    with pytest.raises(MyFilesValidationError):
        service.extend_files_retention(actor=actor, file_ids=[created["id"]], retention_days=5)


def test_extend_retention_missing_and_foreign_files(tmp_path):
    service = _new_service(tmp_path)
    actor = _user()
    other = _user(99)
    created = _ready_file(service, other, "foreign.bin", 1)

    result = service.extend_files_retention(
        actor=actor, file_ids=[created["id"], "missing-id"], retention_days=7
    )

    assert result["updated"] == 0
    assert {item["error"] for item in result["results"]} == {"not_found"}


def test_extend_retention_bulk_partial(tmp_path):
    service = _new_service(tmp_path)
    actor = _user()
    first = _ready_file(service, actor, "one.bin", 1)
    second = _ready_file(service, actor, "two.bin", 1)

    result = service.extend_files_retention(
        actor=actor, file_ids=[first["id"], "nope", second["id"]], retention_days=10
    )

    assert result["updated"] == 2
    assert len(result["results"]) == 3


def test_extend_expired_file_rescues_before_cleanup(tmp_path):
    service = _new_service(tmp_path)
    actor = _user()
    created = _ready_file(service, actor, "expired.bin", 1)
    _set_expiry(service, created["id"], datetime.now(timezone.utc) - timedelta(seconds=5))

    result = service.extend_files_retention(actor=actor, file_ids=[created["id"]], retention_days=7)

    assert result["updated"] == 1
    # The sweeper must no longer claim the file.
    service.cleanup_expired()
    with app_session(service._database_url_or_raise()) as session:
        row = session.get(AppMyFile, created["id"])
        assert row.status != "deleted"


def test_extend_retention_quota_blocks_resurrecting_bytes(tmp_path):
    service = _new_service(tmp_path)
    actor = _user()
    created = _ready_file(service, actor, "big.bin", 1, payload=b"x" * 100)
    _set_expiry(service, created["id"], datetime.now(timezone.utc) - timedelta(seconds=5))
    # Fill the quota with fresh files so re-activating the expired bytes overflows.
    with app_session(service._database_url_or_raise()) as session:
        from backend.appdb.models import AppUser
        user_row = session.get(AppUser, int(actor.id))
        if user_row is not None:
            user_row.my_files_quota_bytes = 150
    # Even without an override row the default quota is huge; emulate a tiny limit instead.
    service_small = service
    original = MyFilesService._user_quota_limit_locked
    try:
        MyFilesService._user_quota_limit_locked = lambda self, session, user_id: 50
        result = service_small.extend_files_retention(actor=actor, file_ids=[created["id"]], retention_days=7)
    finally:
        MyFilesService._user_quota_limit_locked = original
    assert result["updated"] == 0
    assert result["results"][0]["error"] == "quota_exceeded"


def test_expiring_filter_and_expires_sort(tmp_path):
    service = _new_service(tmp_path)
    actor = _user()
    soon = _ready_file(service, actor, "soon.bin", 1)
    later = _ready_file(service, actor, "later.bin", 30)
    forever = _ready_file(service, actor, "forever.bin", 0)

    result = service.list_files(user_id=int(actor.id), expiring=True)
    names = {item["original_file_name"] for item in result["items"]}
    assert "soon.bin" in names
    assert "forever.bin" not in names
    # 30-day file expires beyond the 72h window.
    assert "later.bin" not in names

    ordered = service.list_files(user_id=int(actor.id), sort="expires", order="asc")
    expiry_order = [item["original_file_name"] for item in ordered["items"]]
    assert expiry_order.index("soon.bin") < expiry_order.index("later.bin")


def test_notify_expiring_files_windows_and_grouping(tmp_path, monkeypatch):
    service = _new_service(tmp_path)
    actor = _user()
    now = datetime.now(timezone.utc)
    one_day = _ready_file(service, actor, "oneday.bin", 1)
    _set_expiry(service, one_day["id"], now + timedelta(hours=1, minutes=30))
    week = _ready_file(service, actor, "week.bin", 7)
    _set_expiry(service, week["id"], now + timedelta(hours=20))
    far = _ready_file(service, actor, "far.bin", 30)
    forever = _ready_file(service, actor, "forever.bin", 0)

    sent = []

    class _HubStub:
        def create_user_notification(self, **kwargs):
            sent.append(kwargs)
            return "nid-1"

    from backend.services.hub_service import hub_service as real_hub
    monkeypatch.setattr(real_hub, "create_user_notification", _HubStub().create_user_notification)

    totals = service.notify_expiring_files(now=now)

    assert totals["files"] == 2  # oneday + week; far and forever excluded
    assert totals["notified"] == 1  # grouped per owner
    assert len(sent) == 1
    note = sent[0]
    assert note["recipient_user_id"] == int(actor.id)
    assert note["event_type"] == "my_files.expiring"
    assert note["entity_type"] == "my_file_expiry"
    assert note["dedupe_same_day"] is True
    assert "2" in note["title"]  # grouped count


def test_notify_expiring_files_skips_single_day_file_outside_window(tmp_path, monkeypatch):
    service = _new_service(tmp_path)
    actor = _user()
    now = datetime.now(timezone.utc)
    one_day = _ready_file(service, actor, "oneday.bin", 1)
    # 5 hours left on a 1-day file: outside the 2h warning window.
    _set_expiry(service, one_day["id"], now + timedelta(hours=5))

    sent = []

    class _HubStub:
        def create_user_notification(self, **kwargs):
            sent.append(kwargs)
            return "nid-1"

    from backend.services.hub_service import hub_service as real_hub
    monkeypatch.setattr(real_hub, "create_user_notification", _HubStub().create_user_notification)

    totals = service.notify_expiring_files(now=now)
    assert totals["files"] == 0
    assert sent == []
