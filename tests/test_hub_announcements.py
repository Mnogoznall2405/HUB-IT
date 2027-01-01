from __future__ import annotations

import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
import importlib

PROJECT_ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = PROJECT_ROOT / "WEB-itinvent"

if str(WEB_ROOT) not in sys.path:
    sys.path.insert(0, str(WEB_ROOT))

from backend.api import deps
from backend.api.v1 import hub
from backend.models.auth import User

hub_service_module = importlib.import_module("backend.services.hub_service")
from backend.services.sql_query_counter import track_sql_queries


DASHBOARD_READ = "dashboard.read"
ANNOUNCEMENTS_WRITE = "announcements.write"
ANNOUNCEMENTS_MODERATE = "announcements.moderate"


def _raw_user(
    user_id: int,
    username: str,
    full_name: str,
    role: str,
    permissions: list[str],
) -> dict:
    return {
        "id": user_id,
        "username": username,
        "email": None,
        "full_name": full_name,
        "is_active": True,
        "role": role,
        "permissions": permissions,
        "use_custom_permissions": True,
        "custom_permissions": permissions,
        "auth_source": "local",
        "telegram_id": None,
        "assigned_database": None,
        "mailbox_email": None,
        "mailbox_login": None,
        "mail_profile_mode": "manual",
        "mail_signature_html": None,
        "mail_is_configured": False,
        "created_at": None,
        "updated_at": None,
        "mail_updated_at": None,
    }


def _public_user(raw: dict) -> User:
    permissions = list(raw.get("custom_permissions") or raw.get("permissions") or [])
    return User(
        id=int(raw["id"]),
        username=str(raw["username"]),
        email=None,
        full_name=str(raw["full_name"]),
        role=str(raw["role"]),
        is_active=True,
        permissions=permissions,
        use_custom_permissions=True,
        custom_permissions=permissions,
        auth_source="local",
        telegram_id=None,
        assigned_database=None,
        mailbox_email=None,
        mailbox_login=None,
        mail_profile_mode="manual",
        mail_signature_html=None,
        mail_is_configured=False,
        created_at=None,
        updated_at=None,
        mail_updated_at=None,
    )


@pytest.fixture
def announcement_env(temp_dir, monkeypatch):
    raw_users = {
        1: _raw_user(1, "author", "Announcement Author", "operator", [DASHBOARD_READ, ANNOUNCEMENTS_WRITE]),
        2: _raw_user(2, "operator_user", "Operator User", "operator", [DASHBOARD_READ]),
        3: _raw_user(3, "viewer_user", "Viewer User", "viewer", [DASHBOARD_READ]),
        4: _raw_user(4, "outsider", "Announcement Outsider", "operator", [DASHBOARD_READ]),
        5: _raw_user(5, "feed_admin", "Announcement Admin", "admin", [DASHBOARD_READ, ANNOUNCEMENTS_WRITE, ANNOUNCEMENTS_MODERATE]),
    }
    users_by_id = dict(raw_users)
    store = SimpleNamespace(
        db_path=str(Path(temp_dir) / "hub_announcements.db"),
        data_dir=str(Path(temp_dir) / "data"),
    )
    Path(store.data_dir).mkdir(parents=True, exist_ok=True)

    monkeypatch.setattr(hub_service_module, "get_local_store", lambda: store)
    monkeypatch.setattr(hub_service_module, "is_app_database_configured", lambda: False)
    monkeypatch.setattr(hub_service_module.user_service, "list_users", lambda: list(users_by_id.values()))
    monkeypatch.setattr(hub_service_module.user_service, "get_by_id", lambda user_id: users_by_id.get(int(user_id)))

    service = hub_service_module.HubService()
    monkeypatch.setattr(hub, "hub_service", service)

    app = FastAPI()
    app.include_router(hub.router, prefix="/hub")

    current = {"user": _public_user(raw_users[1])}

    def _override_current_user() -> User:
        return current["user"]

    app.dependency_overrides[deps.get_current_active_user] = _override_current_user
    client = TestClient(app)

    def set_user(user_id: int) -> None:
        current["user"] = _public_user(raw_users[user_id])

    return {
        "client": client,
        "set_user": set_user,
        "raw_users": raw_users,
        "service": service,
    }


def _create_announcement(client: TestClient, **payload) -> dict:
    body = {
        "title": payload.pop("title", "Announcement Alpha"),
        "preview": payload.pop("preview", "Preview"),
        "body": payload.pop("body", "Body"),
        "priority": payload.pop("priority", "normal"),
        **payload,
    }
    response = client.post("/hub/announcements", json=body)
    assert response.status_code == 200, response.text
    return response.json()


def test_managed_announcements_paginate_and_filter(announcement_env):
    client = announcement_env["client"]
    created = [_create_announcement(client, title=f"Paging needle {i}", status="draft") for i in range(5)]
    first = client.get("/hub/announcements/manage", params={"status": "draft", "limit": 2, "q": "needle"})
    assert first.status_code == 200, first.text
    page = first.json()
    assert page["total"] == 5 and page["has_more"] and page["next_offset"] == 2
    second = client.get("/hub/announcements/manage", params={"status": "draft", "limit": 3, "offset": 2, "q": "needle"}).json()
    assert not second["has_more"]
    ids = [item["id"] for item in page["items"] + second["items"]]
    assert len(set(ids)) == 5
    assert set(ids) == {item["id"] for item in created}
    assert client.get("/hub/announcements/manage", params={"q": "missing"}).json()["total"] == 0
    russian = _create_announcement(client, title="Проверка публикации", status="draft")
    assert client.get("/hub/announcements/manage", params={"q": "проверка"}).json()["items"][0]["id"] == russian["id"]
    assert client.get("/hub/announcements/manage", params={"offset": -1}).status_code == 422
    announcement_env["set_user"](2)
    assert client.get("/hub/announcements/manage").status_code == 403


def test_detail_and_manage_scope_auxiliary_hydration_to_selected_ids(announcement_env, monkeypatch):
    """External output cannot reveal global auxiliary scans; instrument real service boundaries."""
    client = announcement_env["client"]
    service = announcement_env["service"]
    created = [_create_announcement(client, title=f"Scoped auxiliary {i}", status="draft") for i in range(4)]
    target = created[0]
    loader_calls = []

    loader_names = [
        "_load_announcement_reads_for_user",
        "_load_announcement_attachment_counts",
        "_load_announcement_attachments_by_announcement",
        "_load_announcement_cover_attachments",
        "_load_announcement_social_state",
        "_load_announcement_taxonomy_state",
        "_load_announcement_polls",
    ]

    for name in loader_names:
        original = getattr(service, name)

        def recording_loader(*args, _name=name, _original=original, **kwargs):
            loader_calls.append((_name, kwargs.get("announcement_ids")))
            return _original(*args, **kwargs)

        monkeypatch.setattr(service, name, recording_loader)

    announcement_env["set_user"](5)
    detail = client.get(f"/hub/announcements/{target['id']}")
    assert detail.status_code == 200, detail.text
    assert detail.json()["id"] == target["id"]
    detail_scopes = dict(loader_calls)
    assert detail_scopes["_load_announcement_cover_attachments"] == [target["id"]]
    assert detail_scopes["_load_announcement_social_state"] == [target["id"]]
    assert detail_scopes["_load_announcement_taxonomy_state"] == [target["id"]]
    assert detail_scopes["_load_announcement_polls"] == [target["id"]]

    loader_calls.clear()
    managed = client.get("/hub/announcements/manage", params={"status": "draft", "limit": 2})
    assert managed.status_code == 200, managed.text
    page_ids = {item["id"] for item in managed.json()["items"]}
    assert len(page_ids) == 2
    for name, scoped_ids in loader_calls:
        assert scoped_ids is not None, name
        assert set(scoped_ids) == page_ids, name


def test_targeted_announcements_visibility_and_author_seen_state(announcement_env):
    client = announcement_env["client"]
    set_user = announcement_env["set_user"]

    set_user(1)
    role_note = _create_announcement(
        client,
        title="Viewer Role Note",
        audience_scope="roles",
        audience_roles=["viewer"],
        requires_ack=True,
    )
    direct_note = _create_announcement(
        client,
        title="Operator Direct Note",
        audience_scope="users",
        audience_user_ids=[2],
    )

    assert role_note["is_unread"] is False
    assert role_note["is_ack_pending"] is False

    set_user(2)
    operator_list = client.get("/hub/announcements")
    assert operator_list.status_code == 200
    operator_ids = {item["id"] for item in operator_list.json()["items"]}
    assert direct_note["id"] in operator_ids
    assert role_note["id"] not in operator_ids
    assert client.get(f"/hub/announcements/{role_note['id']}").status_code == 403

    set_user(3)
    viewer_list = client.get("/hub/announcements")
    assert viewer_list.status_code == 200
    viewer_ids = {item["id"] for item in viewer_list.json()["items"]}
    assert role_note["id"] in viewer_ids
    assert direct_note["id"] not in viewer_ids
    viewer_detail = client.get(f"/hub/announcements/{role_note['id']}")
    assert viewer_detail.status_code == 200
    assert viewer_detail.json()["is_unread"] is True
    assert viewer_detail.json()["is_ack_pending"] is True

    set_user(4)
    outsider_list = client.get("/hub/announcements")
    assert outsider_list.status_code == 200
    outsider_ids = {item["id"] for item in outsider_list.json()["items"]}
    assert role_note["id"] not in outsider_ids
    assert direct_note["id"] not in outsider_ids


@pytest.mark.parametrize(("action", "remaining_ack"), [("mark-as-read", 1), ("ack", 0)])
def test_announcement_actions_refresh_only_the_viewers_warm_counts(announcement_env, monkeypatch, action, remaining_ack):
    from backend.services.employee_absence_service import employee_absence_service

    client, set_user = announcement_env["client"], announcement_env["set_user"]
    service = announcement_env["service"]
    monkeypatch.setattr(employee_absence_service, "dashboard_embed", lambda **_: {"count": 0, "items": []})
    # Keep both viewers' snapshots warm even on slow test hosts.
    monkeypatch.setattr(service, "_dashboard_cache_ttl_sec", 300)
    monkeypatch.setattr(service, "_notifications_poll_cache_ttl_sec", 300)
    monkeypatch.setattr(service, "_unread_counts_cache_ttl_sec", 300)
    note = _create_announcement(client, audience_scope="users", audience_user_ids=[2, 3], requires_ack=True)
    path = f"/hub/announcements/{note['id']}/{action}"

    def snapshots(viewer, unread, pending):
        set_user(viewer)
        counters = client.get("/hub/notifications/unread-counts").json()
        poll = client.get("/hub/notifications/poll").json()
        dashboard = client.get("/hub/dashboard").json()
        feed = dashboard["announcements"]
        summary = dashboard["summary"]
        actual = [
            (counts["announcements_unread"], counts["announcements_ack_pending"])
            for counts in (counters, poll["unread_counts"], dashboard["unread_counts"])
        ]
        actual.append((feed["unread_total"], feed["ack_pending_total"]))
        actual.append((summary["announcements_attention"], summary["announcements_ack_pending"]))
        assert actual == [(unread, pending)] * 5
        return poll["generated_at"], dashboard["generated_at"]

    other = snapshots(3, 1, 1)
    snapshots(2, 1, 1)
    set_user(4)
    assert client.post(path).status_code == 403
    set_user(2)
    assert client.post(path).status_code == 200
    snapshots(2, 0, remaining_ack)
    assert snapshots(3, 1, 1) == other


def test_announcement_read_ack_versioning_and_notifications(announcement_env):
    client = announcement_env["client"]
    set_user = announcement_env["set_user"]

    set_user(1)
    note = _create_announcement(
        client,
        title="Versioned Note",
        audience_scope="users",
        audience_user_ids=[2],
        requires_ack=True,
    )
    note_id = note["id"]

    set_user(2)
    poll_initial = client.get("/hub/notifications/poll")
    assert poll_initial.status_code == 200
    initial_events = [item for item in poll_initial.json()["items"] if item["entity_id"] == note_id]
    assert any(item["event_type"] == "announcement.new" and item["entity_type"] == "announcement" for item in initial_events)

    detail_before = client.get(f"/hub/announcements/{note_id}")
    assert detail_before.status_code == 200
    assert detail_before.json()["version"] == 1
    assert detail_before.json()["is_unread"] is True
    assert detail_before.json()["is_ack_pending"] is True

    mark_read = client.post(f"/hub/announcements/{note_id}/mark-as-read")
    assert mark_read.status_code == 200
    detail_after_read = client.get(f"/hub/announcements/{note_id}")
    assert detail_after_read.status_code == 200
    assert detail_after_read.json()["is_unread"] is False

    ack_response = client.post(f"/hub/announcements/{note_id}/ack")
    assert ack_response.status_code == 200
    assert ack_response.json()["acknowledged_version"] == 1
    assert ack_response.json()["is_ack_pending"] is False

    set_user(1)
    update_response = client.patch(
        f"/hub/announcements/{note_id}",
        json={"title": "Versioned Note Updated", "body": "Updated body", "notify_on_update": True},
    )
    assert update_response.status_code == 200
    assert update_response.json()["version"] == 2

    author_poll = client.get("/hub/notifications/poll")
    assert author_poll.status_code == 200
    assert not any(item["entity_id"] == note_id for item in author_poll.json()["items"])

    set_user(2)
    poll_after_update = client.get("/hub/notifications/poll")
    assert poll_after_update.status_code == 200
    updated_events = [item for item in poll_after_update.json()["items"] if item["entity_id"] == note_id]
    assert any(item["event_type"] == "announcement.updated" for item in updated_events)

    detail_after_update = client.get(f"/hub/announcements/{note_id}")
    assert detail_after_update.status_code == 200
    payload = detail_after_update.json()
    assert payload["version"] == 2
    assert payload["is_unread"] is True
    assert payload["is_ack_pending"] is True


def test_archived_and_expired_announcements_are_hidden_from_feed(announcement_env):
    client = announcement_env["client"]
    set_user = announcement_env["set_user"]
    service = announcement_env["service"]

    set_user(1)
    archived = _create_announcement(client, title="Archive Me")
    expired = _create_announcement(
        client,
        title="Expired Note",
        expires_at=(datetime.now(timezone.utc) + timedelta(hours=2)).isoformat(),
    )
    invalid_response = client.post(
        "/hub/announcements",
        json={"title": "Invalid expiry", "expires_at": (datetime.now(timezone.utc) - timedelta(hours=2)).isoformat()},
    )
    assert invalid_response.status_code == 400
    with service._connect() as conn:
        conn.execute(
            f"UPDATE {service._ANN_TABLE} SET expires_at = ? WHERE id = ?",
            ((datetime.now(timezone.utc) - timedelta(hours=2)).isoformat(), expired["id"]),
        )
        conn.commit()

    archive_response = client.patch(f"/hub/announcements/{archived['id']}", json={"is_active": False})
    assert archive_response.status_code == 200

    author_feed = client.get("/hub/announcements")
    assert author_feed.status_code == 200
    author_ids = {item["id"] for item in author_feed.json()["items"]}
    assert archived["id"] not in author_ids
    assert expired["id"] not in author_ids

    author_hidden_detail = client.get(f"/hub/announcements/{archived['id']}")
    assert author_hidden_detail.status_code == 200

    set_user(2)
    recipient_feed = client.get("/hub/announcements")
    assert recipient_feed.status_code == 200
    recipient_ids = {item["id"] for item in recipient_feed.json()["items"]}
    assert archived["id"] not in recipient_ids
    assert expired["id"] not in recipient_ids


def test_reads_recipients_endpoint_and_admin_only_delete(announcement_env):
    client = announcement_env["client"]
    set_user = announcement_env["set_user"]

    set_user(1)
    recipients_response = client.get("/hub/users/announcement-recipients")
    assert recipients_response.status_code == 200
    recipients_payload = recipients_response.json()
    assert len(recipients_payload["users"]) >= 5
    assert any(item["value"] == "viewer" for item in recipients_payload["roles"])

    bounded_response = client.get(
        "/hub/users/announcement-recipients",
        params={"q": "viewer", "limit": 1, "user_ids": "[2]"},
    )
    assert bounded_response.status_code == 200
    bounded_payload = bounded_response.json()
    assert [int(item["id"]) for item in bounded_payload["users"]] == [2, 3]
    assert bounded_payload["total"] == 1
    assert bounded_payload["limit"] == 1

    note = _create_announcement(
        client,
        title="Receipts Note",
        audience_scope="users",
        audience_user_ids=[2, 3],
        requires_ack=True,
    )
    note_id = note["id"]

    set_user(2)
    assert client.post(f"/hub/announcements/{note_id}/mark-as-read").status_code == 200
    assert client.post(f"/hub/announcements/{note_id}/ack").status_code == 200

    set_user(1)
    reads_response = client.get(f"/hub/announcements/{note_id}/reads")
    assert reads_response.status_code == 200
    reads_payload = reads_response.json()
    assert reads_payload["summary"]["recipients_total"] == 2
    assert reads_payload["summary"]["seen_total"] == 1
    assert reads_payload["summary"]["ack_total"] == 1
    assert reads_payload["summary"]["pending_ack_total"] == 1
    items_by_user_id = {int(item["user_id"]): item for item in reads_payload["items"]}
    assert items_by_user_id[2]["is_seen"] is True
    assert items_by_user_id[2]["is_acknowledged"] is True
    assert items_by_user_id[2]["read_at"]
    assert items_by_user_id[2]["acknowledged_at"]
    assert items_by_user_id[3]["is_seen"] is False
    assert items_by_user_id[3]["is_acknowledged"] is False
    assert items_by_user_id[3]["read_at"] == ""
    assert items_by_user_id[3]["acknowledged_at"] == ""

    delete_as_author = client.delete(f"/hub/announcements/{note_id}")
    assert delete_as_author.status_code == 403

    set_user(5)
    delete_as_admin = client.delete(f"/hub/announcements/{note_id}")
    assert delete_as_admin.status_code == 200
    assert client.get(f"/hub/announcements/{note_id}").status_code == 404


def test_feed_likes_are_idempotent_and_included_in_list(announcement_env):
    client = announcement_env["client"]
    set_user = announcement_env["set_user"]

    set_user(1)
    post = _create_announcement(client, title="Feed Like Post", body="Full feed body")
    post_id = post["id"]

    set_user(2)
    first_like = client.put(f"/hub/announcements/{post_id}/like")
    second_like = client.put(f"/hub/announcements/{post_id}/like")
    assert first_like.status_code == 200
    assert second_like.status_code == 200
    assert second_like.json()["likes_count"] == 1
    assert second_like.json()["viewer_has_liked"] is True

    feed = client.get("/hub/announcements", params={"include_body": True})
    assert feed.status_code == 200
    item = next(row for row in feed.json()["items"] if row["id"] == post_id)
    assert item["body"] == "Full feed body"
    assert item["likes_count"] == 1
    assert item["viewer_has_liked"] is True
    assert item["comments_count"] == 0

    unlike = client.delete(f"/hub/announcements/{post_id}/like")
    assert unlike.status_code == 200
    assert unlike.json()["likes_count"] == 0
    assert unlike.json()["viewer_has_liked"] is False


def test_feed_comments_edit_moderation_and_author_notification(announcement_env):
    client = announcement_env["client"]
    set_user = announcement_env["set_user"]

    set_user(1)
    post = _create_announcement(client, title="Feed Comment Post")
    post_id = post["id"]

    set_user(2)
    created = client.post(f"/hub/announcements/{post_id}/comments", json={"body": "Первый комментарий"})
    assert created.status_code == 200
    comment_id = created.json()["id"]
    assert created.json()["can_edit"] is True
    assert created.json()["can_delete"] is True

    updated = client.patch(
        f"/hub/announcements/{post_id}/comments/{comment_id}",
        json={"body": "Комментарий обновлён"},
    )
    assert updated.status_code == 200
    assert updated.json()["body"] == "Комментарий обновлён"

    set_user(3)
    forbidden_edit = client.patch(
        f"/hub/announcements/{post_id}/comments/{comment_id}",
        json={"body": "Чужая правка"},
    )
    assert forbidden_edit.status_code == 403

    comments = client.get(f"/hub/announcements/{post_id}/comments")
    assert comments.status_code == 200
    assert comments.json()["total"] == 1
    assert comments.json()["items"][0]["can_edit"] is False

    set_user(1)
    author_notifications = client.get("/hub/notifications/poll")
    assert author_notifications.status_code == 200
    assert any(
        item["event_type"] == "announcement.comment_added" and item["entity_id"].startswith(f"{post_id}#")
        for item in author_notifications.json()["items"]
    )
    author_comments = client.get(f"/hub/announcements/{post_id}/comments")
    assert author_comments.json()["items"][0]["can_delete"] is True
    deleted = client.delete(f"/hub/announcements/{post_id}/comments/{comment_id}")
    assert deleted.status_code == 200
    detail = client.get(f"/hub/announcements/{post_id}")
    assert detail.status_code == 200
    assert detail.json()["comments_count"] == 0


def test_feed_uses_first_image_attachment_as_cover(announcement_env):
    client = announcement_env["client"]
    response = client.post(
        "/hub/announcements",
        data={
            "title": "Post with cover",
            "preview": "Preview",
            "body": "Body",
            "priority": "normal",
            "audience_scope": "all",
        },
        files=[("files", ("cover.png", b"not-a-real-png", "image/png"))],
    )
    assert response.status_code == 200, response.text
    post_id = response.json()["id"]

    feed = client.get("/hub/announcements")
    assert feed.status_code == 200
    item = next(row for row in feed.json()["items"] if row["id"] == post_id)
    assert item["cover_attachment"]["file_name"] == "cover.png"
    assert item["cover_attachment"]["file_mime"] == "image/png"

    feed_with_body = client.get("/hub/announcements", params={"include_body": True})
    assert feed_with_body.status_code == 200
    item_with_body = next(row for row in feed_with_body.json()["items"] if row["id"] == post_id)
    assert [attachment["file_name"] for attachment in item_with_body["attachments"]] == ["cover.png"]


def test_announcement_attachment_upload_is_idempotent(announcement_env):
    client = announcement_env["client"]
    post = _create_announcement(client, title="Idempotent attachment")
    endpoint = f"/hub/announcements/{post['id']}/attachments"
    upload = {
        "data": {"client_upload_id": "native-upload-1"},
        "files": {"file": ("plan.pdf", b"same-content", "application/pdf")},
    }

    first = client.post(endpoint, **upload)
    second = client.post(endpoint, **upload)

    assert first.status_code == 200, first.text
    assert second.status_code == 200, second.text
    assert second.json()["id"] == first.json()["id"]
    detail = client.get(f"/hub/announcements/{post['id']}")
    assert detail.status_code == 200
    assert [item["file_name"] for item in detail.json()["attachments"]] == ["plan.pdf"]

    conflict = client.post(
        endpoint,
        data={"client_upload_id": "native-upload-1"},
        files={"file": ("other.pdf", b"other-content", "application/pdf")},
    )
    assert conflict.status_code == 409


def test_announcement_attachment_download_returns_410_when_file_is_gone(announcement_env):
    client = announcement_env["client"]
    service = announcement_env["service"]
    post = _create_announcement(client, title="Gone file")
    upload = client.post(
        f"/hub/announcements/{post['id']}/attachments",
        files={"file": ("plan.pdf", b"payload", "application/pdf")},
    )
    assert upload.status_code == 200, upload.text
    attachment_id = upload.json()["id"]
    meta = service.get_announcement_attachment(announcement_id=post["id"], attachment_id=attachment_id)
    Path(meta["file_abs_path"]).unlink()

    gone = client.get(f"/hub/announcements/{post['id']}/attachments/{attachment_id}/file")
    assert gone.status_code == 410


def test_announcement_fanout_does_not_wait_for_each_push_delivery(announcement_env, monkeypatch):
    service = announcement_env["service"]
    actor = announcement_env["raw_users"][1]
    recipients = [actor] + [
        _raw_user(
            user_id,
            f"viewer_{user_id}",
            f"Viewer {user_id}",
            "viewer",
            [DASHBOARD_READ],
        )
        for user_id in range(2, 851)
    ]
    monkeypatch.setattr(service, "_active_users", lambda: recipients)
    monkeypatch.setattr(
        hub_service_module.notification_preferences_service,
        "is_enabled",
        lambda **_kwargs: True,
    )
    monkeypatch.setattr(
        hub_service_module.notification_preferences_service,
        "enabled_user_ids",
        lambda *, user_ids, channel: set(user_ids),
    )
    push_calls: list[int] = []

    def slow_push(**payload):
        time.sleep(0.002)
        push_calls.append(int(payload["recipient_user_id"]))

    monkeypatch.setattr(hub_service_module.app_push_service, "enqueue_notification", slow_push)

    started_at = time.perf_counter()
    created = service.create_announcement(
        payload={
            "title": "Fast broadcast",
            "body": "Broadcast body",
            "audience_scope": "all",
        },
        actor=actor,
    )
    elapsed = time.perf_counter() - started_at

    assert elapsed < 0.75
    with service._connect() as conn:
        row = conn.execute(
            f"SELECT COUNT(*) AS c FROM {service._NOTIF_TABLE} WHERE entity_type = ? AND entity_id = ?",
            ("announcement", created["id"]),
        ).fetchone()
    assert int(row["c"]) == 849

    deadline = time.monotonic() + 4.0
    while len(push_calls) < 849 and time.monotonic() < deadline:
        time.sleep(0.01)
    assert len(push_calls) == 849


def test_draft_publishes_once_and_only_then_notifies(announcement_env):
    client = announcement_env["client"]
    set_user = announcement_env["set_user"]

    draft = client.post("/hub/announcements/drafts", json={})
    assert draft.status_code == 200, draft.text
    draft_id = draft.json()["id"]
    set_user(2)
    assert all(item["id"] != draft_id for item in client.get("/hub/announcements").json()["items"])
    assert not any(item["entity_id"].startswith(draft_id) for item in client.get("/hub/notifications/poll").json()["items"])

    set_user(1)
    updated = client.patch(f"/hub/announcements/{draft_id}", json={"title": "Готовая публикация", "body": "Полный текст"})
    assert updated.status_code == 200, updated.text
    published = client.post(f"/hub/announcements/{draft_id}/publish")
    assert published.status_code == 200, published.text
    assert published.json()["status"] == "published"
    assert client.post(f"/hub/announcements/{draft_id}/publish").status_code == 200

    set_user(2)
    events = [item for item in client.get("/hub/notifications/poll").json()["items"] if item["entity_id"] == draft_id]
    assert [item["event_type"] for item in events].count("announcement.new") == 1


def test_scheduled_publication_worker_is_idempotent(announcement_env):
    client = announcement_env["client"]
    service = announcement_env["service"]
    set_user = announcement_env["set_user"]
    future = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()
    draft = client.post("/hub/announcements/drafts", json={"title": "Отложенная новость", "published_from": future})
    assert draft.status_code == 200
    post_id = draft.json()["id"]
    scheduled = client.post(f"/hub/announcements/{post_id}/publish")
    assert scheduled.status_code == 200
    assert scheduled.json()["status"] == "scheduled"

    set_user(2)
    assert not any(item["entity_id"] == post_id for item in client.get("/hub/notifications/poll").json()["items"])
    with service._lock, service._connect() as conn:
        conn.execute(
            f"UPDATE {service._ANN_TABLE} SET published_from = ?, publication_notified_at = NULL WHERE id = ?",
            ((datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat(), post_id),
        )
        conn.commit()
    assert service.publish_due_announcements() == 1
    assert service.publish_due_announcements() == 0
    events = [item for item in client.get("/hub/notifications/poll").json()["items"] if item["entity_id"] == post_id]
    assert [item["event_type"] for item in events].count("announcement.new") == 1


def test_replies_soft_delete_reactions_and_bookmarks(announcement_env):
    client = announcement_env["client"]
    set_user = announcement_env["set_user"]
    post_id = _create_announcement(client, title="Обсуждаемая новость")["id"]

    set_user(2)
    root = client.post(f"/hub/announcements/{post_id}/comments", json={"body": "Первый комментарий"})
    assert root.status_code == 200
    root_id = root.json()["id"]
    assert client.put(f"/hub/announcements/{post_id}/reaction", json={"reaction_type": "love"}).json()["viewer_reaction"] == "love"
    changed = client.put(f"/hub/announcements/{post_id}/reaction", json={"reaction_type": "angry"}).json()
    assert changed["viewer_reaction"] == "angry"
    assert changed["reaction_counts"].get("love", 0) == 0
    assert client.put(f"/hub/announcements/{post_id}/bookmark").status_code == 200
    saved = client.get("/hub/announcements", params={"bookmarked_only": True}).json()["items"]
    assert [item["id"] for item in saved] == [post_id]

    set_user(3)
    reply = client.post(
        f"/hub/announcements/{post_id}/comments",
        json={"body": "Ответ", "parent_comment_id": root_id, "mentioned_user_ids": [2]},
    )
    assert reply.status_code == 200, reply.text
    replies = client.get(f"/hub/announcements/{post_id}/comments", params={"root_comment_id": root_id, "sort": "oldest"}).json()
    assert replies["items"][0]["reply_to_user_id"] == 2

    set_user(1)
    assert client.delete(f"/hub/announcements/{post_id}/comments/{root_id}").status_code == 200
    roots = client.get(f"/hub/announcements/{post_id}/comments", params={"sort": "oldest"}).json()["items"]
    assert roots[0]["is_deleted"] is True
    assert roots[0]["body"] == "Комментарий удалён"
    replies_after_delete = client.get(f"/hub/announcements/{post_id}/comments", params={"root_comment_id": root_id}).json()["items"]
    assert len(replies_after_delete) == 1


def test_native_create_draft_and_comment_requests_are_idempotent(announcement_env):
    client = announcement_env["client"]
    set_user = announcement_env["set_user"]

    create_data = {
        "title": "Idempotent native post",
        "body": "Same mobile payload",
        "client_request_id": "native-create-1",
    }
    first = client.post(
        "/hub/announcements",
        data=create_data,
        files={"files": ("plan.txt", b"same", "text/plain")},
    )
    second = client.post(
        "/hub/announcements",
        data=create_data,
        files={"files": ("plan.txt", b"same", "text/plain")},
    )
    assert first.status_code == 200, first.text
    assert second.status_code == 200, second.text
    assert second.json()["id"] == first.json()["id"]
    assert len(second.json()["attachments"]) == 1

    changed = client.post(
        "/hub/announcements",
        json={**create_data, "body": "Different payload"},
    )
    assert changed.status_code == 400

    draft_payload = {
        "title": "Idempotent native draft",
        "body": "Draft body",
        "client_request_id": "native-draft-1",
    }
    draft_first = client.post("/hub/announcements/drafts", json=draft_payload)
    draft_second = client.post("/hub/announcements/drafts", json=draft_payload)
    assert draft_first.status_code == 200, draft_first.text
    assert draft_second.status_code == 200, draft_second.text
    assert draft_second.json()["id"] == draft_first.json()["id"]

    set_user(2)
    post_id = first.json()["id"]
    comment_data = {"body": "Idempotent comment", "client_request_id": "native-comment-1"}
    comment_first = client.post(
        f"/hub/announcements/{post_id}/comments",
        data=comment_data,
        files={"files": ("proof.txt", b"same", "text/plain")},
    )
    comment_second = client.post(
        f"/hub/announcements/{post_id}/comments",
        data=comment_data,
        files={"files": ("proof.txt", b"same", "text/plain")},
    )
    assert comment_first.status_code == 200, comment_first.text
    assert comment_second.status_code == 200, comment_second.text
    assert comment_second.json()["id"] == comment_first.json()["id"]
    assert len(comment_second.json()["attachments"]) == 1

    comments = client.get(f"/hub/announcements/{post_id}/comments", params={"sort": "oldest"}).json()
    assert comments["comments_total"] == 1


def test_announcement_poll_vote_changes_choice_and_locks_options(announcement_env):
    client = announcement_env["client"]
    set_user = announcement_env["set_user"]

    set_user(1)
    announcement = _create_announcement(
        client,
        title="Choose a format",
        poll={
            "question": "Какой формат встречи удобнее?",
            "options": ["Онлайн", "В офисе"],
            "allows_multiple": False,
            "is_anonymous": True,
        },
    )
    options = announcement["poll"]["options"]
    assert [item["text"] for item in options] == ["Онлайн", "В офисе"]

    set_user(2)
    first_vote = client.put(
        f"/hub/announcements/{announcement['id']}/poll/vote",
        json={"option_ids": [options[0]["id"]]},
    )
    assert first_vote.status_code == 200
    assert first_vote.json()["poll"]["total_voters"] == 1
    assert first_vote.json()["poll"]["viewer_option_ids"] == [options[0]["id"]]

    changed_vote = client.put(
        f"/hub/announcements/{announcement['id']}/poll/vote",
        json={"option_ids": [options[1]["id"]]},
    )
    assert changed_vote.status_code == 200
    changed_poll = changed_vote.json()["poll"]
    assert changed_poll["total_voters"] == 1
    assert changed_poll["total_votes"] == 1
    assert changed_poll["viewer_option_ids"] == [options[1]["id"]]

    invalid_multiple = client.put(
        f"/hub/announcements/{announcement['id']}/poll/vote",
        json={"option_ids": [options[0]["id"], options[1]["id"]]},
    )
    assert invalid_multiple.status_code == 409

    set_user(1)
    changed_options = client.patch(
        f"/hub/announcements/{announcement['id']}",
        json={"poll": {"question": "Новый вопрос", "options": ["Да", "Нет"]}},
    )
    assert changed_options.status_code == 400


def test_native_reaction_and_analytics_pages_are_bounded_without_changing_web_shape(announcement_env):
    client = announcement_env["client"]
    set_user = announcement_env["set_user"]
    post_id = _create_announcement(client, title="Paged feed analytics")["id"]

    set_user(2)
    assert client.put(f"/hub/announcements/{post_id}/reaction", json={"reaction_type": "like"}).status_code == 200
    set_user(3)
    assert client.put(f"/hub/announcements/{post_id}/reaction", json={"reaction_type": "love"}).status_code == 200

    unpaged = client.get(f"/hub/announcements/{post_id}/reactions")
    assert unpaged.status_code == 200
    assert set(unpaged.json()) == {"items"}

    first_page = client.get(f"/hub/announcements/{post_id}/reactions", params={"limit": 1, "offset": 0})
    assert first_page.status_code == 200
    assert first_page.json()["total"] == 2
    assert len(first_page.json()["items"]) == 1
    assert first_page.json()["next_offset"] == 1

    set_user(1)
    analytics = client.get(f"/hub/announcements/{post_id}/analytics", params={"limit": 1, "offset": 0})
    assert analytics.status_code == 200, analytics.text
    assert analytics.json()["items_total"] >= 1
    assert len(analytics.json()["items"]) == 1


def test_incomplete_poll_is_allowed_in_draft_but_not_on_publish(announcement_env):
    client = announcement_env["client"]
    set_user = announcement_env["set_user"]

    set_user(1)
    draft_response = client.post(
        "/hub/announcements/drafts",
        json={
            "title": "",
            "poll": {"question": "Куда?", "options": ["Только один", ""]},
        },
    )
    assert draft_response.status_code == 200
    publish_response = client.post(f"/hub/announcements/{draft_response.json()['id']}/publish")
    assert publish_response.status_code == 400


def _insert_feed_announcements(
    service,
    *,
    count: int,
    start_index: int = 0,
    category_id: str | None = None,
    high_priority_every_five: bool = False,
) -> list[str]:
    """Insert deterministic published feed rows without fanout side effects."""
    base = datetime(2025, 1, 1, 12, 0, 0, tzinfo=timezone.utc)
    rows = []
    ids = []
    for offset in range(count):
        row_index = start_index + offset
        announcement_id = f"bulk-{row_index:04d}"
        published = (base + timedelta(minutes=row_index)).isoformat()
        ids.append(announcement_id)
        rows.append(
            (
                announcement_id,
                f"Bulk announcement {row_index:04d}",
                f"Preview {row_index}",
                f"Body {row_index}",
                "high" if high_priority_every_five and row_index % 5 == 0 else "normal",
                1,
                1,
                "author",
                "Announcement Author",
                published,
                published,
                1,
                "all",
                "[]",
                "[]",
                "[]",
                "[]",
                0,
                0,
                None,
                published,
                None,
                "published",
                1,
                1,
                published,
                category_id,
            )
        )
    with service._connect() as conn:
        conn.executemany(
            f"""
            INSERT INTO {service._ANN_TABLE} (
                id, title, preview, body, priority, is_active,
                author_user_id, author_username, author_full_name, published_at, updated_at,
                version, audience_scope, audience_roles, audience_user_ids,
                audience_department_codes, audience_cities, requires_ack,
                is_pinned, pinned_until, published_from, expires_at, status,
                comments_enabled, reactions_enabled, publication_notified_at, category_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            rows,
        )
        conn.commit()
    return ids


def test_notification_counts_match_feed_for_mixed_audiences_and_versions(announcement_env, monkeypatch):
    client, set_user = announcement_env["client"], announcement_env["set_user"]
    service = announcement_env["service"]
    ids = _insert_feed_announcements(service, count=10)
    with service._connect() as conn:
        conn.executemany(
            f"UPDATE {service._ANN_TABLE} SET requires_ack = ? WHERE id = ?",
            [(int(i != 6), note_id) for i, note_id in enumerate(ids)],
        )
        conn.execute(f"UPDATE {service._ANN_TABLE} SET is_active = ? WHERE id = ?", (0, ids[0]))
        conn.execute(f"UPDATE {service._ANN_TABLE} SET status = ? WHERE id = ?", ("draft", ids[1]))
        conn.execute(
            f"UPDATE {service._ANN_TABLE} SET published_from = ? WHERE id = ?",
            ("2099-01-01T00:00:00+00:00", ids[2]),
        )
        conn.execute(
            f"UPDATE {service._ANN_TABLE} SET expires_at = ? WHERE id = ?",
            ("2025-02-01T00:00:00+00:00", ids[3]),
        )
        conn.execute(
            f"UPDATE {service._ANN_TABLE} SET audience_scope = ?, audience_user_ids = ? WHERE id = ?",
            ("users", "[2]", ids[4]),
        )
        conn.execute(
            f"UPDATE {service._ANN_TABLE} SET audience_scope = ?, audience_roles = ? WHERE id = ?",
            ("roles", '["viewer"]', ids[5]),
        )
        conn.commit()

    set_user(2)
    assert client.post(f"/hub/announcements/{ids[7]}/mark-as-read").status_code == 200
    for note_id in ids[8:]:
        assert client.post(f"/hub/announcements/{note_id}/ack").status_code == 200
    with service._connect() as conn:
        conn.execute(f"UPDATE {service._ANN_TABLE} SET version = ? WHERE id = ?", (2, ids[9]))
        conn.commit()

    # Each cold count should read the announcements and the viewer's versions
    # in one snapshot, independent of how many rows the feed actually returns.
    connect = service._connect
    reads = []

    def trace(statement):
        if statement.lstrip().upper().startswith("SELECT") and (
            service._ANN_TABLE in statement or service._ANN_READS_TABLE in statement
        ):
            reads.append(1)

    def traced_connect():
        conn = connect()
        conn.set_trace_callback(trace)
        return conn

    monkeypatch.setattr(service, "_connect", traced_connect)
    query_counts = []
    for user_id, expected in [(2, (3, 3)), (3, (5, 4)), (4, (4, 3)), (1, (0, 0))]:
        set_user(user_id)
        feed = client.get("/hub/announcements", params={"limit": 1}).json()
        assert (feed["unread_total"], feed["ack_pending_total"]) == expected
        reads.clear()
        counts = client.get("/hub/notifications/unread-counts").json()
        query_counts.append(len(reads))
        poll = client.get("/hub/notifications/poll").json()["unread_counts"]
        for snapshot in (counts, poll):
            assert (snapshot["announcements_unread"], snapshot["announcements_ack_pending"]) == expected
    assert query_counts == [1, 1, 1, 1]


def _insert_feed_auxiliary_batch(service, announcement_ids: list[str]) -> None:
    base = datetime(2025, 1, 1, 12, 0, 0, tzinfo=timezone.utc).isoformat()
    attachments = []
    reactions = []
    comments = []
    tag_links = []
    polls = []
    poll_options = []
    poll_votes = []
    bookmarks = []
    for announcement_id in announcement_ids:
        row_index = int(announcement_id.rsplit("-", 1)[1])
        for attachment_index in range(2):
            attachments.append(
                (
                    f"att-{announcement_id}-{attachment_index}",
                    announcement_id,
                    f"file-{attachment_index}.png" if attachment_index == 0 else f"file-{attachment_index}.pdf",
                    f"hub_announcement_attachments/{announcement_id}/file-{attachment_index}.bin",
                    "image/png" if attachment_index == 0 else "application/pdf",
                    128,
                    1,
                    "author",
                    base,
                    attachment_index,
                    1 if attachment_index == 0 else 0,
                )
            )
        for reaction_index, reaction_type in enumerate(("like", "love")):
            reactions.append(
                (
                    announcement_id,
                    100 + reaction_index,
                    reaction_type,
                    f"user{reaction_index}",
                    f"User {reaction_index}",
                    base,
                    base,
                )
            )
        comments.append(
            (
                f"comment-{announcement_id}",
                announcement_id,
                100,
                "user0",
                "User 0",
                "Comment",
                base,
                base,
                None,
                None,
                None,
                "",
                None,
                None,
                1,
            )
        )
        tag_links.append((announcement_id, "tag-ops"))
        if row_index % 4 == 0:
            poll_id = f"poll-{announcement_id}"
            polls.append((poll_id, announcement_id, "Question?", 0, 1, None, base, base))
            for option_index in range(2):
                option_id = f"opt-{announcement_id}-{option_index}"
                poll_options.append((option_id, poll_id, f"Option {option_index}", option_index))
                poll_votes.append((poll_id, option_id, 2 + option_index, base))
        if row_index % 10 == 0:
            bookmarks.append((announcement_id, 2, base))

    with service._connect() as conn:
        conn.execute(
            f"""
            INSERT OR IGNORE INTO {service._ANN_CATEGORIES_TABLE}
            (id, name, slug, is_active, created_by_user_id, created_at, updated_at)
            VALUES ('cat-news', 'News', 'news', 1, 1, ?, ?)
            """,
            (base, base),
        )
        conn.execute(
            f"INSERT OR IGNORE INTO {service._ANN_TAGS_TABLE} (id, name, slug, created_at) VALUES ('tag-ops', 'Operations', 'operations', ?)",
            (base,),
        )
        conn.executemany(
            f"""
            INSERT INTO {service._ANN_ATTACH_TABLE} (
                id, announcement_id, file_name, file_path, file_mime, file_size,
                uploaded_by_user_id, uploaded_by_username, uploaded_at, sort_order, is_cover
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            attachments,
        )
        conn.executemany(
            f"""
            INSERT INTO {service._ANN_REACTIONS_TABLE} (
                announcement_id, user_id, reaction_type, username, full_name, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            reactions,
        )
        conn.executemany(
            f"""
            INSERT INTO {service._ANN_COMMENTS_TABLE} (
                id, announcement_id, user_id, username, full_name, body, created_at, updated_at,
                parent_comment_id, root_comment_id, reply_to_user_id, reply_to_username,
                deleted_at, deleted_by_user_id, change_version
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            comments,
        )
        conn.executemany(
            f"INSERT INTO {service._ANN_TAG_LINKS_TABLE} (announcement_id, tag_id) VALUES (?, ?)",
            tag_links,
        )
        conn.executemany(
            f"""
            INSERT INTO {service._ANN_POLLS_TABLE}
            (id, announcement_id, question, allows_multiple, is_anonymous, closes_at, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            polls,
        )
        conn.executemany(
            f"INSERT INTO {service._ANN_POLL_OPTIONS_TABLE} (id, poll_id, text, sort_order) VALUES (?, ?, ?, ?)",
            poll_options,
        )
        conn.executemany(
            f"INSERT INTO {service._ANN_POLL_VOTES_TABLE} (poll_id, option_id, user_id, created_at) VALUES (?, ?, ?, ?)",
            poll_votes,
        )
        conn.executemany(
            f"INSERT INTO {service._ANN_BOOKMARKS_TABLE} (announcement_id, user_id, created_at) VALUES (?, ?, ?)",
            bookmarks,
        )
        conn.commit()


def test_feed_second_page_keeps_scoped_state_and_global_counters(announcement_env):
    """A page item must be fully hydrated even when social state is loaded only for that page."""
    client = announcement_env["client"]
    set_user = announcement_env["set_user"]
    service = announcement_env["service"]
    _insert_feed_announcements(service, count=35)
    target_id = "bulk-0024"  # first row on the second page of 10 in published_at desc order
    base = datetime(2025, 1, 2, 12, 0, 0, tzinfo=timezone.utc).isoformat()

    with service._connect() as conn:
        conn.execute(
            f"""
            INSERT OR IGNORE INTO {service._ANN_CATEGORIES_TABLE}
            (id, name, slug, is_active, created_by_user_id, created_at, updated_at)
            VALUES ('cat-news', 'News', 'news', 1, 1, ?, ?)
            """,
            (base, base),
        )
        conn.execute(
            f"INSERT OR IGNORE INTO {service._ANN_TAGS_TABLE} (id, name, slug, created_at) VALUES ('tag-ops', 'Operations', 'operations', ?)",
            (base,),
        )
        conn.execute(
            f"UPDATE {service._ANN_TABLE} SET category_id = 'cat-news', requires_ack = 1 WHERE id = ?",
            (target_id,),
        )
        conn.execute(
            f"INSERT INTO {service._ANN_TAG_LINKS_TABLE} (announcement_id, tag_id) VALUES (?, 'tag-ops')",
            (target_id,),
        )
        conn.execute(
            f"""
            INSERT INTO {service._ANN_ATTACH_TABLE} (
                id, announcement_id, file_name, file_path, file_mime, file_size,
                uploaded_by_user_id, uploaded_by_username, uploaded_at, sort_order, is_cover
            ) VALUES ('att-target', ?, 'cover.png', 'hub_announcement_attachments/target/cover.png', 'image/png', 128, 1, 'author', ?, 0, 1)
            """,
            (target_id, base),
        )
        conn.executemany(
            f"""
            INSERT INTO {service._ANN_REACTIONS_TABLE} (
                announcement_id, user_id, reaction_type, username, full_name, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            [
                (target_id, 2, "like", "operator_user", "Operator User", base, base),
                (target_id, 3, "love", "viewer_user", "Viewer User", base, base),
            ],
        )
        conn.execute(
            f"""
            INSERT INTO {service._ANN_COMMENTS_TABLE} (
                id, announcement_id, user_id, username, full_name, body, created_at, updated_at,
                parent_comment_id, root_comment_id, reply_to_user_id, reply_to_username,
                deleted_at, deleted_by_user_id, change_version
            ) VALUES ('comment-target', ?, 2, 'operator_user', 'Operator User', 'Target comment', ?, ?, NULL, NULL, NULL, '', NULL, NULL, 1)
            """,
            (target_id, base, base),
        )
        conn.execute(
            f"""
            INSERT INTO {service._ANN_READS_TABLE}
            (announcement_id, user_id, username, full_name, read_at, seen_version, acknowledged_version, acknowledged_at)
            VALUES (?, 2, 'operator_user', 'Operator User', ?, 1, 0, NULL)
            """,
            (target_id, base),
        )
        conn.execute(
            f"""
            INSERT INTO {service._ANN_POLLS_TABLE}
            (id, announcement_id, question, allows_multiple, is_anonymous, closes_at, created_at, updated_at)
            VALUES ('poll-target', ?, 'Target question?', 0, 1, NULL, ?, ?)
            """,
            (target_id, base, base),
        )
        conn.executemany(
            f"INSERT INTO {service._ANN_POLL_OPTIONS_TABLE} (id, poll_id, text, sort_order) VALUES (?, 'poll-target', ?, ?)",
            [("opt-target-a", "Option A", 0), ("opt-target-b", "Option B", 1)],
        )
        conn.execute(
            f"INSERT INTO {service._ANN_POLL_VOTES_TABLE} (poll_id, option_id, user_id, created_at) VALUES ('poll-target', 'opt-target-a', 2, ?)",
            (base,),
        )
        conn.commit()

    set_user(2)
    response = client.get("/hub/announcements", params={"limit": 10, "offset": 10})
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["total"] == 35
    assert len(payload["items"]) == 10
    assert payload["unread_total"] == 34
    assert payload["ack_pending_total"] == 1

    item = payload["items"][0]
    assert item["id"] == target_id
    assert item["is_unread"] is False
    assert item["is_ack_pending"] is True
    assert item["attachments_count"] == 1
    assert item["cover_attachment"]["file_name"] == "cover.png"
    assert item["reaction_counts"] == {"like": 1, "love": 1}
    assert item["viewer_reaction"] == "like"
    assert item["likes_count"] == 1
    assert item["comments_count"] == 1
    assert item["category"]["id"] == "cat-news"
    assert [tag["slug"] for tag in item["tags"]] == ["operations"]
    assert item["poll"]["question"] == "Target question?"
    assert item["poll"]["total_votes"] == 1
    assert item["poll"]["total_voters"] == 1
    assert item["poll"]["viewer_option_ids"] == ["opt-target-a"]


def test_list_announcements_auxiliary_rows_stay_bounded_by_page_size(announcement_env, monkeypatch):
    """Social/taxonomy/poll hydration must scale with the page, not the whole table.

    This cannot be verified through a boundary status code alone: the regression
    is the number of rows crossing the SQL boundary. The test therefore uses the
    service's sqlite instrumentation point while still executing the real list
    implementation end to end.
    """
    service = announcement_env["service"]
    first_ids = _insert_feed_announcements(
        service,
        count=80,
        category_id="cat-news",
    )
    _insert_feed_auxiliary_batch(service, first_ids)

    auxiliary_markers = tuple(
        table_name.lower()
        for table_name in (
            service._ANN_ATTACH_TABLE,
            service._ANN_REACTIONS_TABLE,
            service._ANN_COMMENTS_TABLE,
            service._ANN_BOOKMARKS_TABLE,
            service._ANN_CATEGORIES_TABLE,
            service._ANN_TAGS_TABLE,
            service._ANN_TAG_LINKS_TABLE,
            service._ANN_POLLS_TABLE,
            service._ANN_POLL_OPTIONS_TABLE,
            service._ANN_POLL_VOTES_TABLE,
        )
    )

    class RowCountingCursor:
        def __init__(self, cursor, state, sql):
            self._cursor = cursor
            self._state = state
            self._sql = sql.lower()

        def _count(self, rows):
            self._state["rows_fetched"] += len(rows)
            if any(marker in self._sql for marker in auxiliary_markers):
                self._state["auxiliary_rows"] += len(rows)
            return rows

        def fetchall(self):
            return self._count(self._cursor.fetchall())

        def fetchone(self):
            row = self._cursor.fetchone()
            if row is not None:
                self._count([row])
            return row

        def __iter__(self):
            for row in self._cursor:
                self._count([row])
                yield row

        def __getattr__(self, name):
            return getattr(self._cursor, name)

    class RowCountingSqliteConnection(hub_service_module._CountingSqliteConnection):
        state = {"enabled": False, "rows_fetched": 0, "auxiliary_rows": 0}

        def execute(self, sql, params=()):
            cursor = super().execute(sql, params)
            if self.state.get("enabled"):
                return RowCountingCursor(cursor, self.state, sql)
            return cursor

    monkeypatch.setattr(hub_service_module, "_CountingSqliteConnection", RowCountingSqliteConnection)

    def measure():
        RowCountingSqliteConnection.state = {"enabled": True, "rows_fetched": 0, "auxiliary_rows": 0}
        try:
            with track_sql_queries(correlation_id="test-announcements-feed") as session:
                result = service.list_announcements(user_id=2, limit=20, offset=0)
            return {
                "rows_fetched": RowCountingSqliteConnection.state["rows_fetched"],
                "auxiliary_rows": RowCountingSqliteConnection.state["auxiliary_rows"],
                "query_count": session.count,
                "result": result,
            }
        finally:
            RowCountingSqliteConnection.state = {"enabled": False, "rows_fetched": 0, "auxiliary_rows": 0}

    first = measure()
    second_ids = _insert_feed_announcements(
        service,
        count=80,
        start_index=80,
        category_id="cat-news",
    )
    _insert_feed_auxiliary_batch(service, second_ids)
    second = measure()

    assert first["result"]["total"] == 80
    assert second["result"]["total"] == 160
    assert len(second["result"]["items"]) == 20
    assert first["query_count"] == second["query_count"]
    assert first["auxiliary_rows"] == second["auxiliary_rows"]
    # Page-local hydration is non-empty but below 250 rows for this fixture;
    # the old global scans fetched 740 rows at N=80 and 1480 rows at N=160.
    assert 100 < second["auxiliary_rows"] < 250


def test_list_announcements_sql_prefilters_non_feed_rows_before_acl_scan(announcement_env, monkeypatch):
    """Archived/draft/inactive rows must not cross the SQL boundary into the
    Python ACL scan. This is a performance regression test that still executes
    the real service path end to end."""
    service = announcement_env["service"]
    ids = _insert_feed_announcements(service, count=80)
    with service._connect() as conn:
        for index, announcement_id in enumerate(ids):
            conn.execute(
                f"UPDATE {service._ANN_TABLE} SET status = ?, is_active = ? WHERE id = ?",
                ("draft" if index % 2 else "published", 0 if index % 3 == 0 else 1, announcement_id),
            )
        conn.commit()

    class MainRowCursor:
        def __init__(self, cursor, state, count_rows):
            self._cursor = cursor
            self._state = state
            self._count_rows = count_rows

        def fetchall(self):
            rows = self._cursor.fetchall()
            if self._count_rows:
                self._state["main_rows"] += len(rows)
            return rows

        def fetchone(self):
            row = self._cursor.fetchone()
            if row is not None and self._count_rows:
                self._state["main_rows"] += 1
            return row

        def __iter__(self):
            for row in self._cursor:
                if self._count_rows:
                    self._state["main_rows"] += 1
                yield row

        def __getattr__(self, name):
            return getattr(self._cursor, name)

    class MainRowCountingConnection(hub_service_module._CountingSqliteConnection):
        state = {"enabled": False, "main_rows": 0}

        def execute(self, sql, params=()):
            cursor = super().execute(sql, params)
            lowered = str(sql).lower()
            count_rows = bool(
                self.state.get("enabled")
                and f"from {service._ANN_TABLE.lower()} a" in lowered
                and " join " not in lowered
            )
            return MainRowCursor(cursor, self.state, count_rows) if self.state.get("enabled") else cursor

    monkeypatch.setattr(hub_service_module, "_CountingSqliteConnection", MainRowCountingConnection)
    MainRowCountingConnection.state = {"enabled": True, "main_rows": 0}
    try:
        result = service.list_announcements(user_id=2, limit=20, offset=0)
        measured_main_rows = MainRowCountingConnection.state["main_rows"]
    finally:
        MainRowCountingConnection.state = {"enabled": False, "main_rows": 0}

    assert result["total"] > 0
    assert result["total"] < len(ids)
    assert measured_main_rows == result["total"]


def test_announcement_queries_use_a_stable_projection():
    """PostgreSQL cached plans must not depend on a mutable SELECT * shape."""
    service_class = hub_service_module.HubService
    source = Path(hub_service_module.__file__).read_text(encoding="utf-8")

    assert "SELECT * FROM {self._ANN_TABLE}" not in source
    assert set(service_class._ANN_SELECT_COLUMNS.split(", ")) == hub_service_module._HUB_REQUIRED_COLUMNS[
        "hub_announcements"
    ]
