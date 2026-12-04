"""Critical cache-correctness tests for the KB parsed-document cache."""
from __future__ import annotations

import sys
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = PROJECT_ROOT / "WEB-itinvent"
if str(WEB_ROOT) not in sys.path:
    sys.path.insert(0, str(WEB_ROOT))

from backend.services.kb_service import KnowledgeBaseService


class _VersionedJsonManager:
    def __init__(self, data_dir: Path, rows: list[dict]):
        self.data_dir = data_dir
        self.rows = rows
        self.version = "1"
        self.loads = 0
        self.saves = 0

    def load_json(self, _filename: str, default_content=None):
        self.loads += 1
        return self.rows

    def save_json(self, _filename: str, data):
        self.saves += 1
        self.rows = data
        self.version = str(int(self.version) + 1)
        return True

    def get_document_version(self, _filename: str):
        return self.version


def _service(tmp_path, manager):
    return KnowledgeBaseService(data_manager=manager)


def test_kb_articles_cache_reuses_same_document_version(tmp_path):
    manager = _VersionedJsonManager(tmp_path, [{"id": "a1", "title": "VPN", "content": {"overview": "x"}}])
    service = _service(tmp_path, manager)

    first = service._load_articles()
    second = service._load_articles()

    assert manager.loads == 1
    assert first == second


def test_kb_articles_cache_returns_shallow_copy_and_reloads_new_version(tmp_path):
    manager = _VersionedJsonManager(tmp_path, [{"id": "a1", "title": "VPN", "content": {"overview": "x"}}])
    service = _service(tmp_path, manager)

    loaded = service._load_articles()
    loaded[0]["title"] = "mutated"
    assert service._load_articles()[0]["title"] == "VPN"

    manager.rows = [{"id": "a2", "title": "Mail", "content": {"overview": "new"}}]
    manager.version = "2"
    assert service._load_articles()[0]["id"] == "a2"
    assert manager.loads == 2


def test_kb_articles_cache_invalidated_after_service_save(tmp_path):
    manager = _VersionedJsonManager(tmp_path, [{"id": "a1", "title": "VPN"}])
    service = _service(tmp_path, manager)

    assert service._load_articles()[0]["id"] == "a1"
    service._save_articles([{"id": "a2", "title": "Mail"}])

    assert service._load_articles()[0]["id"] == "a2"
    assert manager.loads == 2


class _UnversionedJsonManager:
    def __init__(self, data_dir: Path, rows: list[dict]):
        self.data_dir = data_dir
        self.rows = rows
        self.loads = 0

    def load_json(self, _filename: str, default_content=None):
        self.loads += 1
        return self.rows

    def save_json(self, _filename: str, data):
        self.rows = data
        return True


def test_kb_articles_cache_disabled_without_atomic_version_probe(tmp_path):
    manager = _UnversionedJsonManager(tmp_path, [{"id": "a1", "title": "VPN"}])
    service = _service(tmp_path, manager)

    assert service._load_articles()[0]["id"] == "a1"
    assert service._load_articles()[0]["id"] == "a1"

    assert manager.loads == 2
