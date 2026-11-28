from __future__ import annotations

import copy

from backend.services.kb_service import KnowledgeBaseService
from local_store import SQLiteLocalStore


class VersionedKbManager:
    def __init__(self, data_dir, rows):
        self.data_dir = data_dir
        self.rows = copy.deepcopy(rows)
        self.version = "v1"
        self.load_count = 0
        self.probe_count = 0
        self.probe_error = None

    def load_json(self, filename, default_content=None):
        self.load_count += 1
        return copy.deepcopy(self.rows)

    def save_json(self, filename, rows):
        self.rows = copy.deepcopy(rows)
        self.version += "+"
        return True

    def get_document_version(self, filename):
        self.probe_count += 1
        if self.probe_error is not None:
            raise self.probe_error
        return self.version


def _rows():
    return [
        {
            "id": "kb-1",
            "title": "Инструкция VPN",
            "summary": "Первичная версия",
            "category": "network",
            "article_type": "runbook",
            "status": "published",
            "visibility_scope": "global",
            "owner_user_id": 1,
            "created_by": "admin",
            "department_id": "",
            "tags": [],
            "content": {"overview": "Первичный текст"},
            "attachments": [],
        }
    ]


def test_kb_batch_cache_uses_version_probe_and_reloads_external_change(tmp_path):
    manager = VersionedKbManager(tmp_path, _rows())
    service = KnowledgeBaseService(data_manager=manager)
    user = {"id": 1, "username": "admin", "role": "admin", "permissions": []}

    first = service.get_articles_by_ids(["kb-1"], current_user=user)
    second = service.get_articles_by_ids(["kb-1"], current_user=user)
    assert first["kb-1"]["summary"] == "Первичная версия"
    assert second["kb-1"]["summary"] == "Первичная версия"
    assert manager.load_count == 1
    assert manager.probe_count == 2

    manager.rows[0]["summary"] = "Изменено другим процессом"
    manager.version = "v2"
    third = service.get_articles_by_ids(["kb-1"], current_user=user)
    assert third["kb-1"]["summary"] == "Изменено другим процессом"
    assert manager.load_count == 2


def test_kb_batch_cache_probe_failure_bypasses_cache(tmp_path):
    manager = VersionedKbManager(tmp_path, _rows())
    service = KnowledgeBaseService(data_manager=manager)
    user = {"id": 1, "username": "admin", "role": "admin", "permissions": []}

    service.get_articles_by_ids(["kb-1"], current_user=user)
    assert manager.load_count == 1
    manager.probe_error = RuntimeError("probe failed")
    service.get_articles_by_ids(["kb-1"], current_user=user)
    assert manager.load_count == 2


def test_kb_batch_result_mutation_does_not_poison_cached_article(tmp_path):
    manager = VersionedKbManager(tmp_path, _rows())
    service = KnowledgeBaseService(data_manager=manager)
    user = {"id": 1, "username": "admin", "role": "admin", "permissions": []}

    first = service.get_articles_by_ids(["kb-1"], current_user=user)
    first["kb-1"]["content"]["overview"] = "mutated by caller"
    first["kb-1"]["summary"] = "mutated by caller"

    second = service.get_articles_by_ids(["kb-1"], current_user=user)
    assert second["kb-1"]["content"]["overview"] == "Первичный текст"
    assert second["kb-1"]["summary"] == "Первичная версия"
    assert manager.load_count == 1


def test_sqlite_document_version_changes_for_identical_list_rewrite(tmp_path):
    store = SQLiteLocalStore(data_dir=tmp_path / "data", db_path=tmp_path / "local.sqlite3")
    rows = _rows()

    assert store.save_json("kb_articles.json", rows)
    version_one = store.get_document_version("kb_articles.json")
    assert store.save_json("kb_articles.json", rows)
    version_two = store.get_document_version("kb_articles.json")

    assert version_one
    assert version_two
    assert version_one != version_two
