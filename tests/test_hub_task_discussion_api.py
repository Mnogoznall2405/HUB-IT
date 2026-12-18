from __future__ import annotations
import conftest

import importlib
import io
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

PROJECT_ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = PROJECT_ROOT / "WEB-itinvent"

if str(WEB_ROOT) not in sys.path:
    sys.path.insert(0, str(WEB_ROOT))

from backend.api import deps
from backend.api.v1 import chat, hub
from backend.models.auth import User

hub_service_module = importlib.import_module("backend.services.hub_service")
chat_db_module = importlib.import_module("backend.chat.db")
chat_service_module = importlib.import_module("backend.chat.service")
task_discussion_module = importlib.import_module("backend.chat.task_discussion")

TASKS_READ = "tasks.read"


def _raw_user(user_id: int, username: str, full_name: str, role: str, permissions: list[str]) -> dict:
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
def discussion_api_env(temp_dir, monkeypatch):
    raw_users = {
        1: _raw_user(1, "author", "Task Author", "operator", [TASKS_READ]),
        2: _raw_user(2, "assignee", "Task Assignee", "operator", [TASKS_READ]),
        3: _raw_user(3, "controller", "Task Controller", "admin", [TASKS_READ]),
        4: _raw_user(4, "outsider", "Task Outsider", "viewer", [TASKS_READ]),
    }
    users_by_id = dict(raw_users)
    store = SimpleNamespace(
        db_path=str(Path(temp_dir) / "hub_tasks.db"),
        data_dir=str(Path(temp_dir) / "data"),
    )
    Path(store.data_dir).mkdir(parents=True, exist_ok=True)

    monkeypatch.setattr(hub_service_module, "get_local_store", lambda: store)
    monkeypatch.setattr(hub_service_module, "is_app_database_configured", lambda: False)
    monkeypatch.setattr(hub_service_module.user_service, "list_users", lambda: list(users_by_id.values()))
    monkeypatch.setattr(hub_service_module.user_service, "get_by_id", lambda user_id: users_by_id.get(int(user_id)))
    monkeypatch.setattr(chat_service_module.user_service, "list_users", lambda: list(users_by_id.values()))
    monkeypatch.setattr(chat_service_module.user_service, "get_by_id", lambda user_id: users_by_id.get(int(user_id)))
    monkeypatch.setattr(chat_service_module.user_service, "to_public_user", lambda raw: dict(raw))

    service = hub_service_module.HubService()
    monkeypatch.setattr(hub, "hub_service", service)
    monkeypatch.setattr(chat_service_module, "hub_service", service)
    monkeypatch.setattr(task_discussion_module, "hub_service", service)

    chat_db_module._engine = None
    chat_db_module._session_factory = None
    monkeypatch.setattr(chat_db_module.config.chat, "enabled", True, raising=False)
    monkeypatch.setattr(chat_db_module.config.chat, "task_discussion_enabled", True, raising=False)
    monkeypatch.setattr(
        chat_db_module.config.chat,
        "database_url",
        f"sqlite:///{Path(temp_dir) / 'chat.sqlite3'}",
        raising=False,
    )
    monkeypatch.setattr(chat_db_module.config.chat, "pool_size", 5, raising=False)
    monkeypatch.setattr(chat_db_module.config.chat, "max_overflow", 10, raising=False)
    monkeypatch.setattr(task_discussion_module.config.chat, "task_discussion_enabled", True, raising=False)

    monkeypatch.setattr(task_discussion_module.config.chat, "task_discussion_enabled", True, raising=False)

    conftest.copy_chat_schema_for_url(f"sqlite:///{Path(temp_dir) / 'chat.sqlite3'}")

    app = FastAPI()
    app.include_router(hub.router, prefix="/hub")
    current = {"user": _public_user(raw_users[1])}

    def _override_current_user() -> User:
        return current["user"]

    app.dependency_overrides[deps.get_current_active_user] = _override_current_user
    client = TestClient(app)

    def set_user(user_id: int) -> None:
        current["user"] = _public_user(raw_users[user_id])

    actor = {"id": 1, "username": "author", "full_name": "Task Author", "role": "operator"}
    project = service.create_task_project(name="API Discussion Project", code="API_DISC")
    task = service.create_task(
        title="API task discussion",
        description="Task body",
        assignee_user_id=2,
        controller_user_id=3,
        due_at="2026-03-22T10:00:00Z",
        project_id=project["id"],
        actor=actor,
    )

    yield {
        "client": client,
        "set_user": set_user,
        "task": task,
    }
    chat_db_module._engine = None
    chat_db_module._session_factory = None


def test_task_discussion_api_get_and_open(discussion_api_env):
    client = discussion_api_env["client"]
    task = discussion_api_env["task"]
    task_id = task["id"]

    get_response = client.get(f"/hub/tasks/{task_id}/discussion")
    assert get_response.status_code == 200
    assert get_response.json()["conversation_id"] is None

    open_response = client.post(f"/hub/tasks/{task_id}/discussion")
    assert open_response.status_code == 200
    payload = open_response.json()
    assert payload["created"] is True
    assert payload["conversation_id"]

    second_open = client.post(f"/hub/tasks/{task_id}/discussion")
    assert second_open.status_code == 200
    assert second_open.json()["created"] is False

    comment_response = client.post(
        f"/hub/tasks/{task_id}/comments",
        json={"body": "legacy"},
    )
    assert comment_response.status_code == 400
    assert comment_response.json()["detail"] == "use_task_discussion_chat"


def test_task_discussion_api_forbidden_for_outsider(discussion_api_env):
    client = discussion_api_env["client"]
    task_id = discussion_api_env["task"]["id"]
    discussion_api_env["set_user"](4)

    response = client.post(f"/hub/tasks/{task_id}/discussion")
    assert response.status_code == 403


def test_task_files_respect_discussion_membership(discussion_api_env, tmp_path, monkeypatch):
    client = discussion_api_env["client"]
    task_id = discussion_api_env["task"]["id"]
    client.app.include_router(chat.router, prefix="/chat")
    monkeypatch.setattr(chat_db_module.config.redis, "url", None)
    service = chat_service_module.ChatService()
    service._attachments_root = tmp_path
    monkeypatch.setattr(chat, "chat_service", service)
    lookup = f"/hub/tasks/{task_id}/discussion"
    assert client.get(lookup).json()["conversation_id"] is None
    opened = client.post(lookup).json()
    assert opened["created"]
    cid = opened["conversation_id"]
    service.send_files(
        current_user_id=1,
        conversation_id=cid,
        defer_push_notifications=True,
        uploads=[SimpleNamespace(filename="brief.txt", content_type="text/plain", file=io.BytesIO(b"brief"))],
    )
    summary = f"/chat/conversations/{cid}/assets-summary"
    listing = f"/chat/conversations/{cid}/attachments?kind=file"
    discussion_api_env["set_user"](2)
    assert client.get(lookup).json()["conversation_id"] == cid
    item = client.get(summary).json()["recent_files"][0]
    assert client.get(listing).json()["items"][0]["id"] == item["id"]
    download = f"/chat/messages/{item['message_id']}/attachments/{item['id']}/file"
    assert client.get(download).content == b"brief"
    # An unrelated reader has chat.read but isn't a member of this task's discussion.
    discussion_api_env["set_user"](4)
    outsider = client.app.dependency_overrides[deps.get_current_active_user]()
    deps.ensure_user_permission(outsider, "chat.read")  # Denial below must be due to membership, not role.
    for path in (summary, listing, download):
        denied = client.get(path)
        assert denied.status_code in (403, 404)
        assert b"brief" not in denied.content


@pytest.fixture
def message_task_env(discussion_api_env, monkeypatch):
    monkeypatch.setattr(chat_db_module.config.redis, "url", None)
    env = discussion_api_env
    client = env["client"]
    service = chat_service_module.ChatService()
    cid = client.post(f"/hub/tasks/{env['task']['id']}/discussion").json()["conversation_id"]
    msg = service.send_message(
        current_user_id=1,
        conversation_id=cid,
        body="private-source-do-not-copy",
        defer_push_notifications=True,
    )
    provision = AsyncMock()
    monkeypatch.setattr(hub, "_safe_provision_task_discussion", provision)
    payload = {
        "conversation_id": cid,
        "message_id": msg["id"],
        "project_id": env["task"]["project_id"],
        "assignee_user_id": 2,
        "title": "Проверить результат",
        "due_at": "2027-01-01T16:00:00+05:00",
        "request_id": str(uuid4()),
    }
    return env, payload, provision


def test_message_task_concurrent_retry_and_changed_payload(message_task_env):
    env, payload, provision = message_task_env
    client = env["client"]
    path = "/hub/tasks/from-message"
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: client.post(path, json=payload), range(2)))
    assert [r.status_code for r in results] == [200, 200]
    assert sorted(r.json()["created"] for r in results) == [0, 1]
    a, b = [r.json()["items"][0] for r in results]
    assert a["id"] == b["id"] and a["status"] == "new"
    assert a["description"] == (
        f"[Исходное сообщение](/chat?conversation={payload['conversation_id']}&message={payload['message_id']})"
    )
    assert not a["attachments"] and "private-source-do-not-copy" not in str(a)
    assert len(hub.hub_service.list_task_status_log(a["id"], user_id=1)) == 1
    assert client.post(path, json=payload).json()["created"] == 0
    assert a["due_at"] == "2027-01-01T11:00:00Z"
    assert client.post(path, json={**payload, "title": "Другая задача"}).status_code == 409
    with chat_db_module.chat_session() as session:
        session.get(task_discussion_module.ChatMessage, payload["message_id"]).is_deleted = True
        session.commit()
    assert client.post(path, json=payload).status_code == 404
    provision.assert_awaited_once()


def test_message_task_revalidates_source_and_permissions(message_task_env):
    env, payload, provision = message_task_env
    client = env["client"]
    path = "/hub/tasks/from-message"
    for patch in [
        {"title": " x "},
        {"assignee_user_id": 0},
        {"due_at": "2027-01-01T12:00:00"},
        {"description": "private"},
        {"request_id": "bad"},
    ]:
        assert client.post(path, json={**payload, **patch}).status_code == 422
    assert client.post(path, json={**payload, "project_id": "gone"}).status_code == 400
    env["set_user"](4)
    outsider = client.app.dependency_overrides[deps.get_current_active_user]()
    deps.ensure_user_any_permission(outsider, (hub.PERM_TASKS_CREATE, hub.PERM_TASKS_WRITE))
    deps.ensure_user_permission(outsider, hub.PERM_CHAT_READ)
    assert client.post(path, json=payload).status_code == 403
    env["set_user"](1)
    assert client.post(path, json={**payload, "message_id": str(uuid4())}).status_code == 404
    with chat_db_module.chat_session() as session:
        session.get(task_discussion_module.ChatMessage, payload["message_id"]).is_deleted = True
        session.commit()
    assert client.post(path, json=payload).status_code == 404
    provision.assert_not_awaited()
