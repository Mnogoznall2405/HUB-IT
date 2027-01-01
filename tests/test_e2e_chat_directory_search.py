"""Directory and direct-dialog search through the isolated FastAPI chat router."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from copy import copy, deepcopy
from importlib import import_module
import json
from threading import Event
from types import SimpleNamespace

import pytest

from test_e2e_chat_flow import chat_env, chat_service_module  # noqa: F401


class _MemoryStore:
    """Keep persisted rows separate from drafts, cached identities and loaded snapshots."""

    def __init__(self):
        self.files = {}

    def save_json(self, name, rows):
        self.files[name] = json.dumps(rows)

    def load_json(self, name, default_content):
        return json.loads(self.files[name]) if name in self.files else default_content


def _save(directory, *, writer=None):
    service = writer or chat_service_module.user_service
    assert not service._use_app_database and isinstance(service.store, _MemoryStore)
    service._save_users(list(directory.values()))


@pytest.fixture
def directory(chat_env, monkeypatch):
    service = chat_service_module.user_service
    records = deepcopy(service.list_users())
    monkeypatch.setattr(service, "_use_app_database", False)
    monkeypatch.setattr(service, "store", _MemoryStore())
    monkeypatch.setattr(service, "_users_cache", None)
    monkeypatch.setattr(service, "_identity_cache_by_id", {})
    monkeypatch.setattr(service, "_identity_cache_by_username", {})
    monkeypatch.setattr(service, "_directory_revision", 0)
    # Undo chat_env's instance stubs only for this test. Use the real UserService
    # for directory selection, mailbox defaults, profile lookups and invalidation.
    for method in ("_load_users", "list_users", "get_by_id", "get_users_map_by_ids",
                   "get_user_names_by_ids", "to_public_user"):
        if method in vars(service):
            monkeypatch.delattr(service, method)
    monkeypatch.setenv("EMAIL_ADDRESS", "support@example.com")
    rows = {user["id"]: user for user in records}
    _save(rows)
    return rows


def _ids(client, path, q, *, limit=50):
    response = client.get(path, params={"q": q, "limit": limit})
    assert response.status_code == 200, response.text
    return [item["id"] for item in response.json()["items"]]


def _direct(client, peer):
    response = client.post("/chat/conversations/direct", json={"peer_user_id": peer})
    assert response.status_code == 200, response.text
    return response.json()["id"]


@pytest.mark.parametrize("chat_env", [(4, 5, 6, 7, 8)], indirect=True)
def test_directory_search_matches_visible_people_and_combined_fields(chat_env, directory):
    client, set_user, _ = chat_env
    directory[2].update(username="zeta", full_name="Петров Пётр", email="p@example.com",
                        mailbox_email="box@example.com", mailbox_login="person_10%")
    directory[3].update(username="alpha", full_name="Петров Пётр")
    directory[4].update(username=r"CORP\anna_s", full_name="", auth_source="ldap")
    directory[5].update(username=r"CORP\SvC_robot", full_name="Петров Сервис")
    directory[6].update(username="adm-robot@example.com", full_name="Петров Админ")
    directory[7].update(username="__ai_bot__helper", full_name="Петров Бот")
    directory[8].update(full_name="Петров Бывший", is_active=False)
    _save(directory)
    path = "/chat/users"
    assert _ids(client, path, "") == [4, 3, 2]
    assert _ids(client, path, "  пЕтРоВ  ", limit=1) == [3]
    assert _ids(client, path, "ПЁТР") == [3, 2]
    assert _ids(client, path, "ZETA петр") == [2]
    assert _ids(client, path, "Пётр p@example") == [2]
    assert _ids(client, path, "p@example.com BOX@") == [2]
    assert _ids(client, path, "box@example.com PERSON_10%") == [2]
    assert _ids(client, path, "person_1%") == []
    assert _ids(client, path, "anna.s@example.com") == [4]
    set_user(2)
    assert _ids(client, path, "ПЁТР") == [3]
    assert _ids(client, path, "alice") == [1]


@pytest.mark.parametrize("chat_env", [(4,)], indirect=True)
def test_direct_search_follows_current_peer_and_directory_changes(chat_env, directory):
    client, set_user, drain = chat_env
    directory[2].update(username="beta", full_name="Семёнов Пётр", mailbox_login="person_10%")
    directory[3].update(full_name="Семёнов Иван")
    directory[4].update(full_name="Семёнов Андрей")
    _save(directory)
    direct = _direct(client, 2)
    others = [_direct(client, peer) for peer in (3, 4)]
    drain()
    path = "/chat/conversations"
    assert _ids(client, path, "СЕМЁНОВ") == sorted([direct, *others], reverse=True)
    assert _ids(client, "/chat/users", "СЕМЁНОВ") == [4, 3, 2]
    directory[3]["is_active"] = False
    directory[4]["username"] = r"CORP\svc_helper"
    _save(directory)
    assert _ids(client, path, "СЕМЁНОВ") == [direct]
    assert _ids(client, "/chat/users", "СЕМЁНОВ") == [2]
    assert _ids(client, path, "beta семён") == [direct]
    assert _ids(client, path, "person_10%") == [direct]
    assert _ids(client, path, "person_1%") == []
    assert _ids(client, path, "alice") == []
    assert _ids(client, path, "") == sorted([direct, *others], reverse=True)
    set_user(2)
    assert _ids(client, path, "alice") == [direct]
    assert _ids(client, path, "beta семён") == []


@pytest.mark.parametrize("chat_env", [range(4, 203)], indirect=True)
def test_direct_search_caps_directory_matches_before_intersecting_chats(chat_env, directory):
    client, set_user, drain = chat_env
    # Only peers 200 and 201 have dialogs. Insert both before the other matches.
    directory[1].update(username="peer-000", full_name="Монтаж")
    for rank, uid in enumerate([*range(4, 203), 3, 2], start=1):
        directory[uid].update(username=f"peer-{rank:03d}", full_name="Монтаж")
    _save(directory)
    outside = _direct(client, 2)
    inside = _direct(client, 3)
    drain()
    assert _ids(client, "/chat/users", "монтаж", limit=200) == [*range(4, 203), 3]
    assert _ids(client, "/chat/conversations", "монтаж") == [inside]
    assert _ids(client, "/chat/conversations", "peer-201") == [outside]
    set_user(2)
    assert _ids(client, "/chat/conversations", "монтаж") == [outside]


def test_directory_picks_up_another_writers_new_user_after_expiry(chat_env, directory, monkeypatch):
    client, _, _ = chat_env
    service = chat_service_module.user_service
    # Advance only the user service clock, without changing HTTP timeouts.
    now = 100.0
    monkeypatch.setattr(import_module(type(service).__module__), "time", SimpleNamespace(monotonic=lambda: now))
    path = "/chat/users"
    assert _ids(client, path, "Иванова") == []
    assert _ids(client, path, "") == [2, 3]

    # Independent caches, same persisted JSON. The reader receives no invalidation.
    writer = copy(service)
    writer._users_cache = None
    writer._identity_cache_by_id = {}
    writer._identity_cache_by_username = {}
    directory[4] = dict(directory[2], id=4, username="anna", full_name="Иванова Анна")
    _save(directory, writer=writer)
    now += service._users_cache_ttl_sec - 1
    assert _ids(client, path, "Иванова") == []
    now += 2
    assert _ids(client, path, "Иванова") == [4]


def test_late_directory_build_does_not_restore_deactivated_peer(chat_env, directory, monkeypatch):
    client, _, drain = chat_env
    direct = _direct(client, 2)
    drain()
    service = chat_service_module.user_service
    path = "/chat/users"
    assert _ids(client, "/chat/conversations", "bob") == [direct]
    directory[2]["full_name"] = "Bob Updated"
    _save(directory)
    snapshot = service.list_users
    snapshot()  # A separate reader has already loaded the new revision.
    captured, release = Event(), Event()

    def delayed_read():
        rows = snapshot()
        if not captured.is_set():
            captured.set()
            assert release.wait(timeout=5), "directory reader was not released"
        return rows

    monkeypatch.setattr(service, "list_users", delayed_read)
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(_ids, client, path, "bob")
        try:
            assert captured.wait(timeout=5), "directory rebuild did not begin"
            directory[2]["is_active"] = False
            _save(directory)
            snapshot()  # Publish a newer revision while the old rows are in flight.
            second = pool.submit(_ids, client, "/chat/conversations", "bob")
        finally:
            release.set()
        # A request already in flight may finish with either consistent snapshot.
        assert first.result(timeout=5) in ([2], [])
        assert second.result(timeout=5) == []
    assert _ids(client, path, "bob") == []
