from __future__ import annotations

import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from sqlalchemy import select, text, update
from sqlalchemy.exc import IntegrityError

from backend.appdb.db import app_session
from backend.appdb.models import AppMyFile, AppMyFileAudit, AppMyFileExpiryNotice, AppMyFileFolder
from backend.services.notification_preferences_service import NotificationPreferencesService
from backend.models.auth import User
from backend.services.my_files_service import (
    MyFilesNotFoundError,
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


@pytest.fixture(autouse=True)
def _isolated_notification_preferences(tmp_path, monkeypatch):
    service = NotificationPreferencesService(tmp_path / "notification_preferences.json")
    monkeypatch.setattr("backend.services.my_files_service.notification_preferences_service", service)
    monkeypatch.setattr("backend.services.hub_service.notification_preferences_service", service)
    return service


@pytest.fixture(autouse=True)
def _capture_notification_side_effects(monkeypatch):
    from backend.realtime.hub import hub_realtime_publisher
    from backend.services.hub_service import hub_service as real_hub

    captured = {"pushes": [], "published": []}
    monkeypatch.setattr(
        real_hub,
        "_enqueue_notification_push_job",
        lambda push_job: captured["pushes"].append(dict(push_job)),
    )

    def _publish(notification):
        captured["published"].append(dict(notification))
        return True

    monkeypatch.setattr(hub_realtime_publisher, "publish_notification", _publish)
    return captured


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


def _new_notification_service(tmp_path: Path) -> MyFilesService:
    service = _new_service(tmp_path)
    with app_session(service._database_url_or_raise()) as session:
        session.execute(
            text(
                """
                CREATE TABLE IF NOT EXISTS hub_notifications (
                    id TEXT PRIMARY KEY,
                    recipient_user_id INTEGER NULL,
                    event_type TEXT NOT NULL,
                    title TEXT NOT NULL,
                    body TEXT NOT NULL DEFAULT '',
                    entity_type TEXT NOT NULL DEFAULT '',
                    entity_id TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL
                )
                """
            )
        )
        session.execute(
            text(
                """
                CREATE TABLE IF NOT EXISTS hub_notification_reads (
                    notification_id TEXT NOT NULL,
                    user_id INTEGER NOT NULL,
                    read_at TEXT NOT NULL,
                    PRIMARY KEY (notification_id, user_id)
                )
                """
            )
        )
    return service


def _notifications(service: MyFilesService) -> list[dict]:
    with app_session(service._database_url_or_raise()) as session:
        return [
            dict(row)
            for row in session.execute(
                text(
                    """
                    SELECT id, recipient_user_id, event_type, title, body, entity_type, entity_id, created_at
                    FROM hub_notifications
                    ORDER BY created_at ASC, id ASC
                    """
                )
            ).mappings().all()
        ]


def _ledger_rows(service: MyFilesService) -> list[AppMyFileExpiryNotice]:
    with app_session(service._database_url_or_raise()) as session:
        return session.scalars(
            select(AppMyFileExpiryNotice).order_by(
                AppMyFileExpiryNotice.file_id.asc(), AppMyFileExpiryNotice.expires_at.asc()
            )
        ).all()


def _as_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def _ready_file(
    service: MyFilesService,
    actor: User,
    name: str,
    retention: int,
    payload: bytes = b"data",
    folder_id: str | None = None,
) -> dict:
    spool = service.new_spool_path(name)
    spool.write_bytes(payload)
    created = service.create_pending_upload(
        actor=actor,
        original_file_name=name,
        mime_type="application/octet-stream",
        spool_path=spool,
        original_size_bytes=len(payload),
        retention_days=retention,
        folder_id=folder_id,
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


def test_expiring_filter_recent_view_reaches_beyond_limit_window(tmp_path):
    service = _new_service(tmp_path)
    actor = _user()
    now = datetime.now(timezone.utc).replace(microsecond=0)
    # The expiring file is older than 50 fresher non-expiring rows: without a
    # server-side predicate the ORDER BY updated_at DESC LIMIT 50 window pushes
    # it out and a client-side postfilter would render an empty view.
    expiring = _ready_file(service, actor, "expiring.bin", 1)
    fresh = [
        _ready_file(service, actor, f"fresh-{index:02d}.bin", 0, payload=f"payload-{index}".encode())
        for index in range(50)
    ]
    with app_session(service._database_url_or_raise()) as session:
        session.execute(
            update(AppMyFile)
            .where(AppMyFile.id == expiring["id"])
            .values(updated_at=now - timedelta(days=1))
        )
        for index, item in enumerate(fresh):
            session.execute(
                update(AppMyFile)
                .where(AppMyFile.id == item["id"])
                .values(updated_at=now - timedelta(minutes=index))
            )

    # Control: the file is live but sits outside the unfiltered recent window.
    unfiltered = service.list_files(user_id=int(actor.id), view="recent")
    assert len(unfiltered["items"]) == 50
    assert "expiring.bin" not in {item["original_file_name"] for item in unfiltered["items"]}

    result = service.list_files(user_id=int(actor.id), view="recent", expiring=True)

    assert [item["original_file_name"] for item in result["items"]] == ["expiring.bin"]


def test_expiring_filter_applies_in_favorites_view(tmp_path):
    service = _new_service(tmp_path)
    actor = _user()
    expiring_fav = _ready_file(service, actor, "expiring-fav.bin", 1)
    forever_fav = _ready_file(service, actor, "forever-fav.bin", 0)
    later_fav = _ready_file(service, actor, "later-fav.bin", 30)
    _ready_file(service, actor, "expiring-not-fav.bin", 1)
    for item in (expiring_fav, forever_fav, later_fav):
        service.update_file(actor=actor, file_id=item["id"], is_favorite=True)

    all_favorites = service.list_files(user_id=int(actor.id), view="favorites")
    assert {item["original_file_name"] for item in all_favorites["items"]} == {
        "expiring-fav.bin", "forever-fav.bin", "later-fav.bin",
    }

    result = service.list_files(user_id=int(actor.id), view="favorites", expiring=True)

    # Forever files have no finite deadline, the 30-day file expires beyond the
    # 72h window, and the non-favorite expiring file stays out of this view.
    assert {item["original_file_name"] for item in result["items"]} == {"expiring-fav.bin"}


def test_notify_expiring_files_windows_and_grouping(tmp_path, _capture_notification_side_effects):
    service = _new_notification_service(tmp_path)
    actor = _user()
    now = datetime.now(timezone.utc).replace(microsecond=0)
    one_day = _ready_file(service, actor, "oneday.bin", 1)
    _set_expiry(service, one_day["id"], now + timedelta(hours=1, minutes=30))
    week = _ready_file(service, actor, "week.bin", 7)
    _set_expiry(service, week["id"], now + timedelta(hours=20))
    _ready_file(service, actor, "far.bin", 30)
    _ready_file(service, actor, "forever.bin", 0)

    totals = service.notify_expiring_files(now=now)

    assert totals["files"] == 2  # oneday + week; far and forever excluded
    assert totals["claimed"] == 2
    assert totals["notified"] == 1  # grouped per owner
    notifications = _notifications(service)
    assert len(notifications) == 1
    note = notifications[0]
    assert note["recipient_user_id"] == int(actor.id)
    assert note["event_type"] == "my_files.expiring"
    assert note["entity_type"] == "my_file_expiry"
    assert note["entity_id"] == "expiring"
    assert "2" in note["title"]  # grouped count
    assert "oneday.bin" in note["body"]
    assert "week.bin" in note["body"]

    ledger = _ledger_rows(service)
    assert len(ledger) == 2
    assert {row.status for row in ledger} == {"sent"}
    assert {row.notification_id for row in ledger} == {note["id"]}
    assert len(_capture_notification_side_effects["pushes"]) == 1
    push = _capture_notification_side_effects["pushes"][0]
    assert push["channel"] == "my_files"
    assert push["route"] == "/my-files?expiring=1"
    assert push["tag"] == f"hub:{note['id']}"


def test_notify_expiring_files_skips_single_day_file_outside_window(tmp_path):
    service = _new_notification_service(tmp_path)
    actor = _user()
    now = datetime.now(timezone.utc)
    one_day = _ready_file(service, actor, "oneday.bin", 1)
    # 5 hours left on a 1-day file: outside the 2h warning window.
    _set_expiry(service, one_day["id"], now + timedelta(hours=5))

    totals = service.notify_expiring_files(now=now)

    assert totals["files"] == 0
    assert totals["claimed"] == 0
    assert _notifications(service) == []
    assert _ledger_rows(service) == []


def test_expiry_notifications_are_grouped_per_owner(tmp_path):
    service = _new_notification_service(tmp_path)
    first_owner = _user(7)
    second_owner = _user(8)
    now = datetime.now(timezone.utc).replace(microsecond=0)
    first = _ready_file(service, first_owner, "owner-seven.bin", 7)
    second = _ready_file(service, second_owner, "owner-eight.bin", 7)
    _set_expiry(service, first["id"], now + timedelta(hours=20))
    _set_expiry(service, second["id"], now + timedelta(hours=21))

    totals = service.notify_expiring_files(now=now)

    assert totals["owners"] == 2
    assert totals["notified"] == 2
    notifications = _notifications(service)
    assert len(notifications) == 2
    assert {row["recipient_user_id"] for row in notifications} == {7, 8}
    by_recipient = {row["recipient_user_id"]: row for row in notifications}
    assert "owner-seven.bin" in by_recipient[7]["title"]
    assert "owner-eight.bin" in by_recipient[8]["title"]


def test_expiry_notification_second_pass_is_idempotent(tmp_path):
    service = _new_notification_service(tmp_path)
    actor = _user()
    now = datetime.now(timezone.utc).replace(microsecond=0)
    created = _ready_file(service, actor, "once.bin", 7)
    _set_expiry(service, created["id"], now + timedelta(hours=20))

    first = service.notify_expiring_files(now=now)
    second = service.notify_expiring_files(now=now)

    assert first["notified"] == 1
    assert second["claimed"] == 0
    assert second["notified"] == 0
    assert len(_notifications(service)) == 1
    assert len(_ledger_rows(service)) == 1


def test_extend_supersedes_pending_expiry_notice_in_same_operation(tmp_path):
    service = _new_notification_service(tmp_path)
    actor = _user()
    now = datetime.now(timezone.utc).replace(microsecond=0)
    created = _ready_file(service, actor, "extend.bin", 1)
    old_expiry = now + timedelta(hours=1, minutes=30)
    _set_expiry(service, created["id"], old_expiry)
    assert service.scan_and_claim_expiry_notices(now=now)["claimed"] == 1

    result = service.extend_files_retention(actor=actor, file_ids=[created["id"]], retention_days=7)

    assert result["updated"] == 1
    ledger = _ledger_rows(service)
    assert len(ledger) == 1
    assert ledger[0].status == "superseded"
    assert _as_utc(ledger[0].expires_at) == old_expiry


def test_extension_creates_a_new_expiry_version_and_rewarns_after_interval(tmp_path):
    service = _new_notification_service(tmp_path)
    actor = _user()
    now = datetime.now(timezone.utc).replace(microsecond=0)
    created = _ready_file(service, actor, "rewarn.bin", 1)
    _set_expiry(service, created["id"], now + timedelta(hours=1, minutes=30))
    assert service.notify_expiring_files(now=now)["notified"] == 1

    extended = service.extend_files_retention(actor=actor, file_ids=[created["id"]], retention_days=7)
    assert extended["updated"] == 1
    # Six days later the extended seven-day expiry enters the 24h window; the
    # owner rate limit from the first warning has long expired.
    later = now + timedelta(days=6, hours=2, minutes=5)
    totals = service.notify_expiring_files(now=later)

    assert totals["claimed"] == 1
    assert totals["notified"] == 1
    notifications = _notifications(service)
    assert len(notifications) == 2
    ledger = _ledger_rows(service)
    assert len(ledger) == 2
    assert {row.status for row in ledger} == {"sent"}
    assert len({_as_utc(row.expires_at) for row in ledger}) == 2


def test_delete_restore_file_rearms_pending_expiry_notice(tmp_path):
    service = _new_notification_service(tmp_path)
    actor = _user()
    now = datetime.now(timezone.utc).replace(microsecond=0)
    created = _ready_file(service, actor, "delete.bin", 7)
    _set_expiry(service, created["id"], now + timedelta(hours=20))
    assert service.scan_and_claim_expiry_notices(now=now)["claimed"] == 1

    service.delete_file(file_id=created["id"], user_id=int(actor.id), actor=actor)
    trashed_flush = service.flush_pending_expiry_notices(now=now)

    # Trash is reversible, so the ledger row is deferred rather than killed.
    assert trashed_flush["notified"] == 0
    assert trashed_flush["deferred"] == 1
    assert _notifications(service) == []
    trashed_row = _ledger_rows(service)[0]
    assert trashed_row.status == "pending"
    assert _as_utc(trashed_row.notify_after) == now + timedelta(minutes=30)

    service.restore_file(file_id=created["id"], user_id=int(actor.id), actor=actor)
    restored_flush = service.flush_pending_expiry_notices(now=now + timedelta(minutes=30))

    assert restored_flush["notified"] == 1
    assert len(_notifications(service)) == 1
    assert [row.status for row in _ledger_rows(service)] == ["sent"]


def test_flush_reverify_defers_deleted_file_and_omits_it_from_notification_text(tmp_path):
    service = _new_notification_service(tmp_path)
    actor = _user()
    now = datetime.now(timezone.utc).replace(microsecond=0)
    keep = _ready_file(service, actor, "keep.bin", 7)
    gone = _ready_file(service, actor, "gone.bin", 7)
    _set_expiry(service, keep["id"], now + timedelta(hours=20))
    _set_expiry(service, gone["id"], now + timedelta(hours=21))
    assert service.scan_and_claim_expiry_notices(now=now)["claimed"] == 2
    # Bypass the delete hook deliberately: flush-time reverify is the final
    # guard even when a worker picked the row before another transaction changed it.
    with app_session(service._database_url_or_raise()) as session:
        session.execute(
            update(AppMyFile)
            .where(AppMyFile.id == gone["id"])
            .values(deleted_at=now, updated_at=now)
        )

    totals = service.flush_pending_expiry_notices(now=now)

    assert totals["notified"] == 1
    notifications = _notifications(service)
    assert len(notifications) == 1
    assert "keep.bin" in notifications[0]["title"]
    assert "gone.bin" not in notifications[0]["title"]
    assert "gone.bin" not in notifications[0]["body"]
    statuses = {row.file_id: row.status for row in _ledger_rows(service)}
    assert statuses[keep["id"]] == "sent"
    # The trash state is reversible: reverify excludes the row from this live
    # group but leaves it pending for a later restore/purge decision.
    assert statuses[gone["id"]] == "pending"
    assert totals["deferred"] == 1


def test_delete_restore_folder_rearms_pending_expiry_notice(tmp_path):
    service = _new_notification_service(tmp_path)
    actor = _user()
    now = datetime.now(timezone.utc).replace(microsecond=0)
    folder = service.create_folder(actor=actor, name="Временные")
    created = _ready_file(service, actor, "folder-file.bin", 7, folder_id=folder["id"])
    _set_expiry(service, created["id"], now + timedelta(hours=20))
    assert service.scan_and_claim_expiry_notices(now=now)["claimed"] == 1

    assert service.delete_folder(actor=actor, folder_id=folder["id"]) == 1
    trashed_flush = service.flush_pending_expiry_notices(now=now)
    assert trashed_flush["deferred"] == 1
    assert trashed_flush["notified"] == 0

    service.restore_folder(actor=actor, folder_id=folder["id"])
    restored_flush = service.flush_pending_expiry_notices(now=now + timedelta(minutes=30))

    assert restored_flush["notified"] == 1
    notifications = _notifications(service)
    assert len(notifications) == 1
    assert "folder-file.bin" in notifications[0]["title"]
    assert [row.status for row in _ledger_rows(service)] == ["sent"]


def test_scanning_status_defers_notice_until_file_is_ready_again(tmp_path):
    service = _new_notification_service(tmp_path)
    actor = _user()
    now = datetime.now(timezone.utc).replace(microsecond=0)
    created = _ready_file(service, actor, "scanning.bin", 7)
    _set_expiry(service, created["id"], now + timedelta(hours=20))
    assert service.scan_and_claim_expiry_notices(now=now)["claimed"] == 1
    with app_session(service._database_url_or_raise()) as session:
        session.execute(
            update(AppMyFile)
            .where(AppMyFile.id == created["id"])
            .values(status="scanning", updated_at=now)
        )

    scanning_flush = service.flush_pending_expiry_notices(now=now)

    assert scanning_flush["notified"] == 0
    assert scanning_flush["deferred"] == 1
    scanning_row = _ledger_rows(service)[0]
    assert scanning_row.status == "pending"
    assert _as_utc(scanning_row.notify_after) == now + timedelta(minutes=30)

    with app_session(service._database_url_or_raise()) as session:
        session.execute(
            update(AppMyFile)
            .where(AppMyFile.id == created["id"])
            .values(status="ready", updated_at=now + timedelta(minutes=30))
        )
    ready_flush = service.flush_pending_expiry_notices(now=now + timedelta(minutes=30))

    assert ready_flush["notified"] == 1
    assert len(_notifications(service)) == 1
    assert [row.status for row in _ledger_rows(service)] == ["sent"]


def test_purge_supersedes_pending_expiry_notice_permanently(tmp_path):
    service = _new_notification_service(tmp_path)
    actor = _user()
    now = datetime.now(timezone.utc).replace(microsecond=0)
    created = _ready_file(service, actor, "purge.bin", 7)
    _set_expiry(service, created["id"], now + timedelta(hours=20))
    assert service.scan_and_claim_expiry_notices(now=now)["claimed"] == 1

    service.delete_file(file_id=created["id"], user_id=int(actor.id), actor=actor)
    service.purge_file(file_id=created["id"], user_id=int(actor.id), actor=actor)
    flush = service.flush_pending_expiry_notices(now=now + timedelta(minutes=30))

    assert flush["notified"] == 0
    assert flush["deferred"] == 0
    assert _notifications(service) == []
    assert [row.status for row in _ledger_rows(service)] == ["superseded"]


def test_trashed_file_with_expired_deadline_is_expired_unsent_not_deferred(tmp_path):
    service = _new_notification_service(tmp_path)
    actor = _user()
    now = datetime.now(timezone.utc).replace(microsecond=0)
    created = _ready_file(service, actor, "expired-trash.bin", 1)
    _set_expiry(service, created["id"], now + timedelta(hours=1))
    assert service.scan_and_claim_expiry_notices(now=now)["claimed"] == 1
    service.delete_file(file_id=created["id"], user_id=int(actor.id), actor=actor)

    # The expiry instant itself is unchanged, so this is a genuine missed warning
    # rather than a superseded expiry-version mismatch.
    flush = service.flush_pending_expiry_notices(now=now + timedelta(hours=1, seconds=1))

    assert flush["notified"] == 0
    assert flush["deferred"] == 0
    assert flush["expired_unsent"] == 1
    assert [row.status for row in _ledger_rows(service)] == ["expired_unsent"]


def test_restore_expired_file_restarts_retention_deadline(tmp_path):
    service = _new_service(tmp_path)
    actor = _user()
    created = _ready_file(service, actor, "restore-expired.bin", 7)
    expired = datetime.now(timezone.utc).replace(microsecond=0) - timedelta(minutes=5)
    _set_expiry(service, created["id"], expired)
    service.delete_file(file_id=created["id"], user_id=int(actor.id), actor=actor)

    before_restore = datetime.now(timezone.utc)
    service.restore_file(file_id=created["id"], user_id=int(actor.id), actor=actor)

    with app_session(service._database_url_or_raise()) as session:
        row = session.get(AppMyFile, created["id"])
        assert row.deleted_at is None
        assert _as_utc(row.expires_at) >= before_restore + timedelta(days=7) - timedelta(seconds=2)
        assert _as_utc(row.expires_at) <= datetime.now(timezone.utc) + timedelta(days=7) + timedelta(seconds=2)


def test_restore_fresh_and_forever_files_do_not_rewrite_expiry(tmp_path):
    service = _new_service(tmp_path)
    actor = _user()
    fresh = _ready_file(service, actor, "restore-fresh.bin", 7)
    forever = _ready_file(service, actor, "restore-forever.bin", 0)
    fresh_expiry = datetime.now(timezone.utc).replace(microsecond=0) + timedelta(days=5)
    _set_expiry(service, fresh["id"], fresh_expiry)
    with app_session(service._database_url_or_raise()) as session:
        forever_expiry = _as_utc(session.get(AppMyFile, forever["id"]).expires_at)
    service.delete_file(file_id=fresh["id"], user_id=int(actor.id), actor=actor)
    service.delete_file(file_id=forever["id"], user_id=int(actor.id), actor=actor)

    service.restore_file(file_id=fresh["id"], user_id=int(actor.id), actor=actor)
    service.restore_file(file_id=forever["id"], user_id=int(actor.id), actor=actor)

    with app_session(service._database_url_or_raise()) as session:
        assert _as_utc(session.get(AppMyFile, fresh["id"]).expires_at) == fresh_expiry
        assert _as_utc(session.get(AppMyFile, forever["id"]).expires_at) == forever_expiry


def test_restore_folder_restarts_expired_file_deadline(tmp_path):
    service = _new_service(tmp_path)
    actor = _user()
    folder = service.create_folder(actor=actor, name="Восстановление")
    created = _ready_file(service, actor, "folder-expired.bin", 3, folder_id=folder["id"])
    _set_expiry(service, created["id"], datetime.now(timezone.utc) - timedelta(minutes=1))
    service.delete_folder(actor=actor, folder_id=folder["id"])

    before_restore = datetime.now(timezone.utc)
    service.restore_folder(actor=actor, folder_id=folder["id"])

    with app_session(service._database_url_or_raise()) as session:
        row = session.get(AppMyFile, created["id"])
        assert row.deleted_at is None
        assert _as_utc(row.expires_at) >= before_restore + timedelta(days=3) - timedelta(seconds=2)


def test_my_file_insert_without_retention_days_fails(tmp_path):
    service = _new_service(tmp_path)
    now = datetime.now(timezone.utc)
    with pytest.raises(IntegrityError):
        with app_session(service._database_url_or_raise()) as session:
            session.add(
                AppMyFile(
                    id=uuid.uuid4().hex,
                    owner_user_id=7,
                    owner_username="user-7",
                    original_file_name="no-retention.bin",
                    download_file_name="no-retention.bin",
                    mime_type="application/octet-stream",
                    download_mime_type="application/octet-stream",
                    original_size_bytes=1,
                    stored_size_bytes=0,
                    status="ready",
                    storage_mode="stored",
                    spool_path="",
                    error_text="",
                    security_scan_status="clean",
                    security_scan_engine="test",
                    created_at=now,
                    updated_at=now,
                    expires_at=now + timedelta(days=1),
                )
            )


def test_expiry_rate_limit_defers_instead_of_suppressing(tmp_path):
    service = _new_notification_service(tmp_path)
    actor = _user()
    now = datetime.now(timezone.utc).replace(microsecond=0)
    first = _ready_file(service, actor, "first.bin", 7)
    _set_expiry(service, first["id"], now + timedelta(hours=20))
    assert service.notify_expiring_files(now=now)["notified"] == 1
    second = _ready_file(service, actor, "second.bin", 7)
    _set_expiry(service, second["id"], now + timedelta(hours=22))

    deferred = service.notify_expiring_files(now=now + timedelta(hours=1))

    assert deferred["notified"] == 0
    assert deferred["deferred"] == 1
    pending = [row for row in _ledger_rows(service) if row.file_id == second["id"]][0]
    assert pending.status == "pending"
    assert _as_utc(pending.notify_after) == now + timedelta(hours=3)
    assert len(_notifications(service)) == 1

    early = service.flush_pending_expiry_notices(now=now + timedelta(hours=2, minutes=59))
    assert early["notified"] == 0
    due = service.flush_pending_expiry_notices(now=now + timedelta(hours=3))
    assert due["notified"] == 1
    assert len(_notifications(service)) == 2
    assert [row for row in _ledger_rows(service) if row.file_id == second["id"]][0].status == "sent"


def test_expiry_force_send_inside_critical_window_ignores_rate_limit(tmp_path):
    service = _new_notification_service(tmp_path)
    actor = _user()
    now = datetime.now(timezone.utc).replace(microsecond=0)
    first = _ready_file(service, actor, "first-critical.bin", 7)
    _set_expiry(service, first["id"], now + timedelta(hours=20))
    assert service.notify_expiring_files(now=now)["notified"] == 1
    urgent = _ready_file(service, actor, "urgent.bin", 1)
    _set_expiry(service, urgent["id"], now + timedelta(minutes=40))

    totals = service.notify_expiring_files(now=now + timedelta(minutes=5))

    assert totals["notified"] == 1
    assert totals["deferred"] == 0
    assert len(_notifications(service)) == 2
    urgent_row = [row for row in _ledger_rows(service) if row.file_id == urgent["id"]][0]
    assert urgent_row.status == "sent"


def test_expiry_notification_time_is_rendered_in_user_timezone(tmp_path, _isolated_notification_preferences):
    service = _new_notification_service(tmp_path)
    actor = _user()
    _isolated_notification_preferences.update_preferences(
        user_id=int(actor.id),
        patch={"quiet_hours_timezone": "America/New_York"},
    )
    now = datetime(2026, 6, 1, 12, 0, tzinfo=timezone.utc)
    created = _ready_file(service, actor, "tz.bin", 7)
    _set_expiry(service, created["id"], now + timedelta(hours=20))

    assert service.notify_expiring_files(now=now)["notified"] == 1

    body = _notifications(service)[0]["body"]
    assert "02.06.2026 04:00" in body  # UTC-4 (EDT), not server UTC/fallback time.
    assert "02.06.2026 08:00" not in body


def test_expiry_flush_defers_bell_to_quiet_hours_end(tmp_path, _isolated_notification_preferences):
    service = _new_notification_service(tmp_path)
    actor = _user()
    _isolated_notification_preferences.update_preferences(
        user_id=int(actor.id),
        patch={
            "quiet_hours_enabled": True,
            "quiet_hours_start": "11:00",
            "quiet_hours_end": "13:00",
            "quiet_hours_timezone": "UTC",
        },
    )
    now = datetime(2026, 6, 1, 12, 0, tzinfo=timezone.utc)
    created = _ready_file(service, actor, "quiet.bin", 7)
    _set_expiry(service, created["id"], now + timedelta(hours=20))
    assert service.scan_and_claim_expiry_notices(now=now)["claimed"] == 1

    deferred = service.flush_pending_expiry_notices(now=now)

    assert deferred["notified"] == 0
    assert deferred["deferred"] == 1
    assert _notifications(service) == []
    row = _ledger_rows(service)[0]
    assert row.status == "pending"
    assert _as_utc(row.notify_after) == datetime(2026, 6, 1, 13, 0, tzinfo=timezone.utc)

    early = service.flush_pending_expiry_notices(now=datetime(2026, 6, 1, 12, 59, tzinfo=timezone.utc))
    assert early["owners"] == 0
    due = service.flush_pending_expiry_notices(now=datetime(2026, 6, 1, 13, 0, tzinfo=timezone.utc))
    assert due["notified"] == 1
    assert len(_notifications(service)) == 1


def test_expiry_quiet_defer_clamps_to_force_checkpoint(tmp_path, _isolated_notification_preferences):
    service = _new_notification_service(tmp_path)
    actor = _user()
    _isolated_notification_preferences.update_preferences(
        user_id=int(actor.id),
        patch={
            "quiet_hours_enabled": True,
            "quiet_hours_start": "11:00",
            "quiet_hours_end": "15:00",
            "quiet_hours_timezone": "UTC",
        },
    )
    now = datetime(2026, 6, 1, 12, 0, tzinfo=timezone.utc)
    created = _ready_file(service, actor, "quiet-clamp.bin", 7)
    _set_expiry(service, created["id"], now + timedelta(hours=2))
    assert service.scan_and_claim_expiry_notices(now=now)["claimed"] == 1

    deferred = service.flush_pending_expiry_notices(now=now)

    assert deferred["notified"] == 0
    assert deferred["deferred"] == 1
    row = _ledger_rows(service)[0]
    force_checkpoint = now + timedelta(hours=2) - timedelta(minutes=45)
    assert _as_utc(row.notify_after) == force_checkpoint

    # At the checkpoint delivery is already inside the critical window and must
    # bypass quiet hours rather than wait for the 15:00 quiet end.
    forced = service.flush_pending_expiry_notices(now=force_checkpoint)
    assert forced["notified"] == 1
    assert len(_notifications(service)) == 1


def test_expiry_force_send_inside_critical_window_ignores_quiet_hours(tmp_path, _isolated_notification_preferences):
    service = _new_notification_service(tmp_path)
    actor = _user()
    _isolated_notification_preferences.update_preferences(
        user_id=int(actor.id),
        patch={
            "quiet_hours_enabled": True,
            "quiet_hours_start": "11:00",
            "quiet_hours_end": "13:00",
            "quiet_hours_timezone": "UTC",
        },
    )
    now = datetime(2026, 6, 1, 12, 0, tzinfo=timezone.utc)
    urgent = _ready_file(service, actor, "quiet-urgent.bin", 1)
    _set_expiry(service, urgent["id"], now + timedelta(minutes=30))
    assert service.scan_and_claim_expiry_notices(now=now)["claimed"] == 1

    totals = service.flush_pending_expiry_notices(now=now)

    assert totals["notified"] == 1
    assert totals["deferred"] == 0
    assert len(_notifications(service)) == 1
    assert [row.status for row in _ledger_rows(service)] == ["sent"]


def test_expiry_opt_out_keeps_bell_and_only_suppresses_push(
    tmp_path,
    _isolated_notification_preferences,
    _capture_notification_side_effects,
):
    service = _new_notification_service(tmp_path)
    actor = _user()
    _isolated_notification_preferences.update_preferences(user_id=int(actor.id), patch={"my_files": False})
    now = datetime.now(timezone.utc).replace(microsecond=0)
    created = _ready_file(service, actor, "optout.bin", 7)
    _set_expiry(service, created["id"], now + timedelta(hours=20))

    totals = service.notify_expiring_files(now=now)

    # Channel opt-out now has the standard hub semantics: the expiry bell is a
    # durable risk warning and is always created; preference gates only push delivery.
    assert totals["claimed"] == 1
    assert totals["notified"] == 1
    assert totals["superseded"] == 0
    assert "disabled" not in totals
    assert len(_notifications(service)) == 1
    assert _capture_notification_side_effects["pushes"] == []
    assert [row.status for row in _ledger_rows(service)] == ["sent"]


def test_file_expiring_before_flush_is_marked_expired_unsent(tmp_path):
    service = _new_notification_service(tmp_path)
    actor = _user()
    now = datetime.now(timezone.utc).replace(microsecond=0)
    created = _ready_file(service, actor, "missed.bin", 1)
    _set_expiry(service, created["id"], now + timedelta(hours=1))
    assert service.scan_and_claim_expiry_notices(now=now)["claimed"] == 1

    totals = service.flush_pending_expiry_notices(now=now + timedelta(hours=1, seconds=1))

    assert totals["notified"] == 0
    assert totals["expired_unsent"] == 1
    assert _notifications(service) == []
    assert [row.status for row in _ledger_rows(service)] == ["expired_unsent"]


def test_concurrent_scanners_claim_the_same_expiry_version_once(tmp_path):
    service = _new_notification_service(tmp_path)
    actor = _user()
    now = datetime.now(timezone.utc).replace(microsecond=0)
    created = _ready_file(service, actor, "scan-race.bin", 7)
    _set_expiry(service, created["id"], now + timedelta(hours=20))
    database_url = service._database_url_or_raise()
    workers = [service] + [
        MyFilesService(
            database_url=database_url,
            storage_root=tmp_path / f"scan-storage-{index}",
            antivirus_scanner=lambda _path: SecurityScanResult(status="clean", engine="test"),
        )
        for index in range(3)
    ]
    barrier = threading.Barrier(len(workers))

    def scan(worker: MyFilesService) -> dict[str, int]:
        barrier.wait(timeout=5)
        return worker.scan_and_claim_expiry_notices(now=now)

    with ThreadPoolExecutor(max_workers=len(workers)) as executor:
        results = list(executor.map(scan, workers))

    assert sum(result["claimed"] for result in results) == 1
    assert sum(result["errors"] for result in results) == 0
    assert len(_ledger_rows(service)) == 1


def test_concurrent_flushers_create_only_one_notification(tmp_path):
    service = _new_notification_service(tmp_path)
    actor = _user()
    now = datetime.now(timezone.utc).replace(microsecond=0)
    created = _ready_file(service, actor, "race.bin", 7)
    _set_expiry(service, created["id"], now + timedelta(hours=20))
    assert service.scan_and_claim_expiry_notices(now=now)["claimed"] == 1
    database_url = service._database_url_or_raise()
    other = MyFilesService(
        database_url=database_url,
        storage_root=tmp_path / "other-storage",
        antivirus_scanner=lambda _path: SecurityScanResult(status="clean", engine="test"),
    )

    with ThreadPoolExecutor(max_workers=2) as executor:
        results = list(
            executor.map(
                lambda item: item.flush_pending_expiry_notices(now=now),
                [service, other],
            )
        )

    assert sum(result["notified"] for result in results) == 1
    assert sum(result["errors"] for result in results) == 0
    assert len(_notifications(service)) == 1
    assert [row.status for row in _ledger_rows(service)] == ["sent"]


def test_create_user_notification_tx_rolls_back_and_commits_with_caller_transaction(tmp_path, monkeypatch):
    service = _new_notification_service(tmp_path)
    database_url = service._database_url_or_raise()
    from backend.services.hub_service import hub_service

    with pytest.raises(RuntimeError, match="force rollback"):
        with app_session(database_url) as session:
            hub_service.create_user_notification_tx(
                session=session,
                recipient_user_id=7,
                event_type="my_files.expiring",
                title="rollback",
                entity_type="my_file_expiry",
                entity_id="expiring",
            )
            raise RuntimeError("force rollback")
    assert _notifications(service) == []

    with app_session(database_url) as session:
        notification_id = hub_service.create_user_notification_tx(
            session=session,
            recipient_user_id=7,
            event_type="my_files.expiring",
            title="commit",
            entity_type="my_file_expiry",
            entity_id="expiring",
        )
    assert notification_id
    notifications = _notifications(service)
    assert len(notifications) == 1
    assert notifications[0]["id"] == notification_id
    assert notifications[0]["title"] == "commit"

    def _broken_push_job(**_kwargs):
        raise RuntimeError("preference store unavailable")

    monkeypatch.setattr(hub_service, "_build_notification_push_job", _broken_push_job)
    with app_session(database_url) as session:
        degraded_id = hub_service.create_user_notification_tx(
            session=session,
            recipient_user_id=7,
            event_type="my_files.expiring",
            title="degraded push",
            entity_type="my_file_expiry",
            entity_id="expiring",
        )
    assert degraded_id
    assert len(_notifications(service)) == 2


def test_cleanup_expiry_notice_ledger_removes_only_old_terminal_rows(tmp_path):
    service = _new_notification_service(tmp_path)
    now = datetime.now(timezone.utc).replace(microsecond=0)
    old_created = now - timedelta(days=91)
    fresh_created = now - timedelta(days=10)
    rows = [
        AppMyFileExpiryNotice(
            file_id="old-terminal",
            expires_at=now - timedelta(days=90),
            owner_user_id=7,
            status="sent",
            notify_after=old_created,
            claimed_at=old_created,
            sent_at=old_created,
            created_at=old_created,
            updated_at=old_created,
        ),
        AppMyFileExpiryNotice(
            file_id="fresh-terminal",
            expires_at=now - timedelta(days=9),
            owner_user_id=7,
            status="superseded",
            notify_after=fresh_created,
            claimed_at=fresh_created,
            created_at=fresh_created,
            updated_at=fresh_created,
        ),
        AppMyFileExpiryNotice(
            file_id="old-pending",
            expires_at=now + timedelta(hours=20),
            owner_user_id=7,
            status="pending",
            notify_after=now,
            claimed_at=old_created,
            created_at=old_created,
            updated_at=old_created,
        ),
    ]
    with app_session(service._database_url_or_raise()) as session:
        session.add_all(rows)

    deleted = service.cleanup_expiry_notice_ledger(now=now, batch_size=1, max_batches=5)

    assert deleted == 1
    remaining = {row.file_id: row.status for row in _ledger_rows(service)}
    assert remaining == {"fresh-terminal": "superseded", "old-pending": "pending"}


def _mark_file_status(service: MyFilesService, file_id: str, status: str, updated_at: datetime) -> None:
    with app_session(service._database_url_or_raise()) as session:
        session.execute(
            update(AppMyFile)
            .where(AppMyFile.id == file_id)
            .values(status=status, updated_at=updated_at)
        )


def test_transient_defer_is_clamped_to_the_force_checkpoint(tmp_path):
    # A scanning file outside the critical window must still resurface at the
    # force-send checkpoint when that checkpoint is nearer than the transient
    # defer: the file can become ready again long after the defer but the
    # warning has to fire no later than the critical window boundary.
    service = _new_notification_service(tmp_path)
    actor = _user()
    now = datetime.now(timezone.utc).replace(microsecond=0)
    created = _ready_file(service, actor, "clamped-scan.bin", 7)
    _set_expiry(service, created["id"], now + timedelta(minutes=60))
    assert service.scan_and_claim_expiry_notices(now=now)["claimed"] == 1
    _mark_file_status(service, created["id"], "scanning", now)

    flush = service.flush_pending_expiry_notices(now=now)

    assert flush["deferred"] == 1
    assert flush["notified"] == 0
    row = _ledger_rows(service)[0]
    assert row.status == "pending"
    # The nominal transient defer is now+30min (default 1800s); the force
    # checkpoint is expiry-45min = now+15min and must win.
    assert _as_utc(row.notify_after) == now + timedelta(minutes=15)
    assert _as_utc(row.notify_after) <= now + timedelta(minutes=60)


def test_scanning_inside_critical_window_stays_due_and_sends_once_ready(tmp_path):
    # Inside the critical window a transient state no longer defers into the
    # future: the row stays due and every flush pass re-verifies it, so the
    # warning fires on the first pass after the file becomes ready again.
    service = _new_notification_service(tmp_path)
    actor = _user()
    now = datetime.now(timezone.utc).replace(microsecond=0)
    created = _ready_file(service, actor, "critical-scan.bin", 1)
    _set_expiry(service, created["id"], now + timedelta(minutes=30))
    assert service.scan_and_claim_expiry_notices(now=now)["claimed"] == 1
    _mark_file_status(service, created["id"], "scanning", now)

    first = service.flush_pending_expiry_notices(now=now)

    assert first["deferred"] == 1
    assert first["notified"] == 0
    row = _ledger_rows(service)[0]
    assert row.status == "pending"
    # The checkpoint (expiry-45min) is already in the past, so the row remains due now.
    assert _as_utc(row.notify_after) == now

    # Still scanning at the next cadence pass: re-verified, still due, never past expiry.
    second = service.flush_pending_expiry_notices(now=now + timedelta(minutes=10))
    assert second["deferred"] == 1
    assert second["notified"] == 0
    row = _ledger_rows(service)[0]
    assert _as_utc(row.notify_after) == now + timedelta(minutes=10)
    assert _as_utc(row.notify_after) <= now + timedelta(minutes=30)

    _mark_file_status(service, created["id"], "ready", now + timedelta(minutes=20))
    third = service.flush_pending_expiry_notices(now=now + timedelta(minutes=20))

    assert third["notified"] == 1
    assert len(_notifications(service)) == 1
    assert [row.status for row in _ledger_rows(service)] == ["sent"]


def test_scanning_until_expiry_is_expired_unsent_not_infinite_pending(tmp_path):
    # A file that never leaves the transient state must terminate as
    # expired_unsent at its deadline instead of staying pending forever.
    service = _new_notification_service(tmp_path)
    actor = _user()
    now = datetime.now(timezone.utc).replace(microsecond=0)
    created = _ready_file(service, actor, "forever-scan.bin", 1)
    _set_expiry(service, created["id"], now + timedelta(minutes=30))
    assert service.scan_and_claim_expiry_notices(now=now)["claimed"] == 1
    _mark_file_status(service, created["id"], "scanning", now)

    first = service.flush_pending_expiry_notices(now=now)
    assert first["deferred"] == 1

    flush = service.flush_pending_expiry_notices(now=now + timedelta(minutes=30, seconds=1))

    assert flush["notified"] == 0
    assert flush["deferred"] == 0
    assert flush["expired_unsent"] == 1
    assert _notifications(service) == []
    assert [row.status for row in _ledger_rows(service)] == ["expired_unsent"]


def test_restore_file_refuses_after_cleanup_won_the_row(tmp_path):
    # cleanup_expired terminal-deletes an expired trashed file: the blob is
    # physically released, so a later restore must fail instead of resurrecting
    # a row whose bytes are gone.
    service = _new_service(tmp_path)
    actor = _user()
    created = _ready_file(service, actor, "cleanup-won.bin", 1)
    _set_expiry(service, created["id"], datetime.now(timezone.utc) - timedelta(seconds=5))
    service.delete_file(file_id=created["id"], user_id=int(actor.id), actor=actor)

    assert service.cleanup_expired() == 1

    with pytest.raises(MyFilesNotFoundError):
        service.restore_file(file_id=created["id"], user_id=int(actor.id), actor=actor)
    with app_session(service._database_url_or_raise()) as session:
        row = session.get(AppMyFile, created["id"])
        assert row.status == "deleted"
        assert row.deleted_at is not None
        actions = [
            audit.action
            for audit in session.scalars(
                select(AppMyFileAudit).where(AppMyFileAudit.file_id == created["id"])
            ).all()
        ]
        assert "restored" not in actions


def test_restore_file_still_works_for_a_normally_trashed_file(tmp_path):
    service = _new_service(tmp_path)
    actor = _user()
    created = _ready_file(service, actor, "normal-restore.bin", 7)
    service.delete_file(file_id=created["id"], user_id=int(actor.id), actor=actor)

    service.restore_file(file_id=created["id"], user_id=int(actor.id), actor=actor)

    with app_session(service._database_url_or_raise()) as session:
        row = session.get(AppMyFile, created["id"])
        assert row.deleted_at is None
        assert row.status == "ready"


def test_restore_folder_skips_files_cleanup_already_won(tmp_path):
    # Bulk restore must not resurrect terminally swept files either: they drop
    # out of the locked restore set while the folder itself is restored.
    service = _new_service(tmp_path)
    actor = _user()
    folder = service.create_folder(actor=actor, name="Свернутые")
    created = _ready_file(service, actor, "folder-cleanup.bin", 1, folder_id=folder["id"])
    _set_expiry(service, created["id"], datetime.now(timezone.utc) - timedelta(seconds=5))
    assert service.delete_folder(actor=actor, folder_id=folder["id"]) == 1

    assert service.cleanup_expired() == 1

    assert service.restore_folder(actor=actor, folder_id=folder["id"]) == 0
    with app_session(service._database_url_or_raise()) as session:
        file_row = session.get(AppMyFile, created["id"])
        assert file_row.status == "deleted"
        assert file_row.deleted_at is not None
        folder_row = session.get(AppMyFileFolder, folder["id"])
        assert folder_row.deleted_at is None


def test_owner_batch_limits_rows_processed_per_flush_pass(tmp_path, monkeypatch):
    # With the owner batch capped at two rows a pass processes only the two
    # nearest due rows; the rest stay pending and later passes pick them up in
    # the same deterministic expiry order, so no warning is lost.
    monkeypatch.setenv("MY_FILES_EXPIRY_OWNER_BATCH", "2")
    service = _new_notification_service(tmp_path)
    actor = _user()
    now = datetime.now(timezone.utc).replace(microsecond=0)
    created = []
    for index, minutes in enumerate((20, 22, 24, 26, 28)):
        item = _ready_file(service, actor, f"batch-{index}.bin", 7)
        # All five expire inside the 45min critical window: force-send fires on
        # every pass, so the batching itself is what limits each notification.
        _set_expiry(service, item["id"], now + timedelta(minutes=minutes))
        created.append(item)
    assert service.scan_and_claim_expiry_notices(now=now)["claimed"] == 5

    first = service.flush_pending_expiry_notices(now=now)

    assert first["files"] == 2
    assert first["notified"] == 1
    statuses = {row.file_id: row.status for row in _ledger_rows(service)}
    assert [statuses[item["id"]] for item in created] == ["sent", "sent", "pending", "pending", "pending"]
    first_note = _notifications(service)[0]
    assert "batch-0.bin" in first_note["body"]
    assert "batch-1.bin" in first_note["body"]
    assert "batch-2.bin" not in first_note["body"]

    second = service.flush_pending_expiry_notices(now=now)

    assert second["files"] == 2
    assert second["notified"] == 1
    statuses = {row.file_id: row.status for row in _ledger_rows(service)}
    assert [statuses[item["id"]] for item in created] == ["sent", "sent", "sent", "sent", "pending"]

    third = service.flush_pending_expiry_notices(now=now)

    assert third["files"] == 1
    assert third["notified"] == 1
    assert [row.status for row in _ledger_rows(service)] == ["sent"] * 5
    notifications = _notifications(service)
    assert len(notifications) == 3
    # The grouped text never claims completeness beyond the processed batch:
    # each notification counts exactly the files it covers.
    assert notifications[-1]["title"] == "Файл «batch-4.bin» скоро будет удалён"


def test_expiry_force_critical_push_bypasses_quiet_hours_end_to_end(
    tmp_path,
    _isolated_notification_preferences,
    _capture_notification_side_effects,
):
    # The bell is created in the critical window even during quiet hours, and the
    # push job must carry the end-to-end bypass: deferring delivery to the quiet
    # end could mean the file is already deleted when the user finds out.
    service = _new_notification_service(tmp_path)
    actor = _user()
    _isolated_notification_preferences.update_preferences(
        user_id=int(actor.id),
        patch={
            "quiet_hours_enabled": True,
            "quiet_hours_start": "11:00",
            "quiet_hours_end": "13:00",
            "quiet_hours_timezone": "UTC",
        },
    )
    now = datetime(2026, 6, 1, 12, 0, tzinfo=timezone.utc)
    urgent = _ready_file(service, actor, "quiet-critical.bin", 1)
    _set_expiry(service, urgent["id"], now + timedelta(minutes=30))
    assert service.scan_and_claim_expiry_notices(now=now)["claimed"] == 1

    totals = service.flush_pending_expiry_notices(now=now)

    assert totals["notified"] == 1
    assert len(_notifications(service)) == 1
    pushes = _capture_notification_side_effects["pushes"]
    assert len(pushes) == 1
    assert pushes[0]["bypass_quiet_hours"] is True
    assert pushes[0]["channel"] == "my_files"


def test_expiry_non_critical_push_does_not_bypass_quiet_hours(
    tmp_path,
    _isolated_notification_preferences,
    _capture_notification_side_effects,
):
    # Regression guard for the standard path: outside the critical window the
    # bell is deferred to the quiet end and no bypass flag ever leaves the pipeline.
    service = _new_notification_service(tmp_path)
    actor = _user()
    _isolated_notification_preferences.update_preferences(
        user_id=int(actor.id),
        patch={
            "quiet_hours_enabled": True,
            "quiet_hours_start": "11:00",
            "quiet_hours_end": "13:00",
            "quiet_hours_timezone": "UTC",
        },
    )
    now = datetime(2026, 6, 1, 12, 0, tzinfo=timezone.utc)
    created = _ready_file(service, actor, "quiet-normal.bin", 7)
    _set_expiry(service, created["id"], now + timedelta(hours=20))
    assert service.scan_and_claim_expiry_notices(now=now)["claimed"] == 1

    deferred = service.flush_pending_expiry_notices(now=now)
    assert deferred["deferred"] == 1
    assert _capture_notification_side_effects["pushes"] == []

    due = service.flush_pending_expiry_notices(now=datetime(2026, 6, 1, 13, 0, tzinfo=timezone.utc))

    assert due["notified"] == 1
    pushes = _capture_notification_side_effects["pushes"]
    assert len(pushes) == 1
    assert "bypass_quiet_hours" not in pushes[0]
