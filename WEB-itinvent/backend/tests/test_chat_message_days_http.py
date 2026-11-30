"""Conversation message-days endpoint through the real HTTP router.

The calendar popup marks the days that have messages, and the day boundary is the
viewer's local one — so the endpoint must bucket ``created_at`` in SQL shifted by the
client tz offset. Covers the shift itself, soft-delete exclusion and member-only access
on a temp SQLite chat DB, like test_chat_sticker_security_http.py.
"""
from __future__ import annotations

import importlib
import sys
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest
import sqlalchemy as sa
from fastapi import FastAPI
from fastapi.testclient import TestClient

PROJECT_ROOT = Path(__file__).resolve().parents[3]
WEB_ROOT = PROJECT_ROOT / "WEB-itinvent"

if str(WEB_ROOT) not in sys.path:
    sys.path.insert(0, str(WEB_ROOT))

from backend.api import deps  # noqa: E402
from backend.api.v1 import chat  # noqa: E402
from backend.models.auth import User  # noqa: E402

chat_db_module = importlib.import_module("backend.chat.db")
chat_models = importlib.import_module("backend.chat.models")
chat_service_module = importlib.import_module("backend.chat.service")
hub_service_module = importlib.import_module("backend.services.hub_service")


def _raw_user(user_id: int, username: str, full_name: str, role: str, permissions=None) -> dict:
    return {
        "id": user_id,
        "username": username,
        "full_name": full_name,
        "role": role,
        "is_active": True,
        "use_custom_permissions": False,
        "custom_permissions": [],
        "permissions": list(permissions) if permissions is not None else ["chat.read", "chat.write"],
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
def message_days_env(tmp_path, monkeypatch):
    raw_users = {
        1: _raw_user(1, "alice", "Alice Sender", "operator"),
        2: _raw_user(2, "bob", "Bob Peer", "operator"),
        3: _raw_user(3, "mallory", "Mallory Outsider", "viewer"),
    }
    users_by_id = dict(raw_users)
    store = SimpleNamespace(
        db_path=str(Path(tmp_path) / "hub.sqlite3"),
        data_dir=str(Path(tmp_path) / "hub-data"),
    )
    Path(store.data_dir).mkdir(parents=True, exist_ok=True)

    monkeypatch.setattr(hub_service_module, "get_local_store", lambda: store)
    monkeypatch.setattr(hub_service_module, "is_app_database_configured", lambda: False)
    monkeypatch.setattr(hub_service_module.user_service, "list_users", lambda: list(users_by_id.values()))
    monkeypatch.setattr(hub_service_module.user_service, "get_by_id", lambda user_id: users_by_id.get(int(user_id)))
    monkeypatch.setattr(chat_service_module.user_service, "list_users", lambda: list(users_by_id.values()))
    monkeypatch.setattr(chat_service_module.user_service, "get_by_id", lambda user_id: users_by_id.get(int(user_id)))
    monkeypatch.setattr(chat_service_module.user_service, "get_users_map_by_ids", lambda user_ids: {
        int(user_id): users_by_id[int(user_id)]
        for user_id in set(user_ids or [])
        if int(user_id) in users_by_id
    })
    monkeypatch.setattr(chat_service_module.user_service, "to_public_user", lambda raw: dict(raw))

    monkeypatch.setattr(chat_db_module.config.chat, "enabled", True, raising=False)
    monkeypatch.setattr(
        chat_db_module.config.chat,
        "database_url",
        f"sqlite:///{Path(tmp_path) / 'chat.sqlite3'}",
        raising=False,
    )
    monkeypatch.setattr(chat_db_module.config.redis, "url", None)
    redis_read_cache = importlib.import_module("backend.chat.chat_read_cache_redis").chat_read_cache_redis
    monkeypatch.setattr(redis_read_cache, "_client", None)

    for _attr in ("_engine", "_session_factory", "_read_engine", "_read_session_factory"):
        monkeypatch.setattr(chat_db_module, _attr, None, raising=False)

    chat_db_module.initialize_chat_schema()
    service = chat_service_module.ChatService()
    monkeypatch.setattr(chat, "chat_service", service)

    def _drop_background_task(coro, *, label):  # noqa: ARG001
        try:
            coro.close()
        except Exception:
            pass

    monkeypatch.setattr(chat, "_schedule_chat_background_task", _drop_background_task)

    app = FastAPI()
    app.include_router(chat.router, prefix="/chat")
    current = {"user": _public_user(raw_users[1])}
    app.dependency_overrides[deps.get_current_active_user] = lambda: current["user"]
    client = TestClient(app)

    yield SimpleNamespace(
        client=client,
        set_user=lambda user_id: current.update({"user": _public_user(users_by_id[user_id])}),
    )


def _insert_message(*, conversation_id: str, sender_user_id: int, created_at: datetime, is_deleted: bool = False) -> None:
    with chat_db_module.chat_write_session() as session:
        last_seq = session.execute(
            sa.select(sa.func.max(chat_models.ChatMessage.conversation_seq)).where(
                chat_models.ChatMessage.conversation_id == conversation_id,
            )
        ).scalar() or 0
        session.add(chat_models.ChatMessage(
            id=str(uuid4()),
            conversation_id=conversation_id,
            sender_user_id=int(sender_user_id),
            kind="text",
            body_format="plain",
            body="marker",
            conversation_seq=int(last_seq) + 1,
            created_at=created_at,
            is_deleted=is_deleted,
        ))


def _direct_conversation(client) -> str:
    response = client.post("/chat/conversations/direct", json={"peer_user_id": 2})
    assert response.status_code == 200, response.text
    return response.json()["id"]


def test_message_days_shift_into_viewer_timezone(message_days_env):
    client = message_days_env.client
    conversation_id = _direct_conversation(client)
    # 22:30 UTC on Jan 15 is already Jan 16 for a viewer at UTC+5.
    _insert_message(
        conversation_id=conversation_id,
        sender_user_id=1,
        created_at=datetime(2026, 1, 15, 22, 30, tzinfo=timezone.utc),
    )

    utc_view = client.get(f"/chat/conversations/{conversation_id}/message-days")
    assert utc_view.status_code == 200, utc_view.text
    assert utc_view.json()["days"] == ["2026-01-15"]

    local_view = client.get(f"/chat/conversations/{conversation_id}/message-days", params={"tz_offset": 300})
    assert local_view.status_code == 200, local_view.text
    assert local_view.json()["days"] == ["2026-01-16"]

    negative_view = client.get(f"/chat/conversations/{conversation_id}/message-days", params={"tz_offset": -300})
    assert negative_view.status_code == 200, negative_view.text
    assert negative_view.json()["days"] == ["2026-01-15"]


def test_message_days_skip_deleted_and_empty_conversations(message_days_env):
    client = message_days_env.client
    conversation_id = _direct_conversation(client)

    empty = client.get(f"/chat/conversations/{conversation_id}/message-days")
    assert empty.status_code == 200, empty.text
    assert empty.json()["days"] == []

    _insert_message(
        conversation_id=conversation_id,
        sender_user_id=2,
        created_at=datetime(2026, 2, 10, 12, 0, tzinfo=timezone.utc),
        is_deleted=True,
    )
    deleted_only = client.get(f"/chat/conversations/{conversation_id}/message-days")
    assert deleted_only.status_code == 200, deleted_only.text
    assert deleted_only.json()["days"] == []

    _insert_message(
        conversation_id=conversation_id,
        sender_user_id=1,
        created_at=datetime(2026, 2, 11, 12, 0, tzinfo=timezone.utc),
    )
    live = client.get(f"/chat/conversations/{conversation_id}/message-days")
    assert live.json()["days"] == ["2026-02-11"]


def test_message_days_require_membership(message_days_env):
    client, set_user = message_days_env.client, message_days_env.set_user
    conversation_id = _direct_conversation(client)

    set_user(3)  # Mallory is not a member of Alice and Bob's direct conversation.
    denied = client.get(f"/chat/conversations/{conversation_id}/message-days")
    assert denied.status_code == 403, denied.text


def test_message_days_reject_out_of_range_tz_offset(message_days_env):
    client = message_days_env.client
    conversation_id = _direct_conversation(client)

    rejected = client.get(f"/chat/conversations/{conversation_id}/message-days", params={"tz_offset": 900})
    assert rejected.status_code == 422, rejected.text
