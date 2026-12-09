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


def test_kb_article_attachment_get_text_chain_uses_configured_hub_data_dir(monkeypatch, tmp_path):
    """Article metadata may be shared through app-db while files live in HUB_DATA_DIR."""
    article_id = "aedfc0df-b97c-414d-aa19-21ca3ec3463a"
    attachment_id = "8592cbed-27d5-4180-b6e5-1bc7a1c57455"
    storage_name = f"{attachment_id}_instruction.txt"
    checkout_data = tmp_path / "checkout-data"
    runtime_data = tmp_path / "runtime-data"
    payload_text = "Текст инструкции из вложения"
    file_dir = runtime_data / "kb_attachments" / article_id
    file_dir.mkdir(parents=True)
    (file_dir / storage_name).write_text(payload_text, encoding="utf-8")

    manager = _VersionedJsonManager(
        checkout_data,
        [
            {
                "id": article_id,
                "title": "Инструкция",
                "status": "published",
                "article_type": "runbook",
                "visibility_scope": "global",
                "content": {"overview": "Инструкция"},
                "attachments": [
                    {
                        "id": attachment_id,
                        "file_name": "instruction.txt",
                        "content_type": "text/plain",
                        "size": len(payload_text.encode("utf-8")),
                        "storage_name": storage_name,
                    }
                ],
            }
        ],
    )

    monkeypatch.delenv("HUB_DATA_DIR", raising=False)
    checkout_local_service = KnowledgeBaseService(data_manager=manager)
    assert checkout_local_service.get_article(article_id) is not None
    assert checkout_local_service.get_attachment(article_id=article_id, attachment_id=attachment_id) is None

    monkeypatch.setenv("HUB_DATA_DIR", str(runtime_data))
    service = KnowledgeBaseService(data_manager=manager)

    from backend.ai_chat.tools import kb as kb_module
    from backend.ai_chat.tools.context import AiToolExecutionContext

    monkeypatch.setattr(kb_module, "kb_service", service)
    monkeypatch.setattr(kb_module.user_service, "get_by_id", lambda uid: {"id": uid, "role": "viewer"})
    context = AiToolExecutionContext(
        bot_id="bot-test",
        bot_title="AI Ассистент",
        conversation_id="ai-conv-test",
        run_id="run-test",
        user_id=5,
        user_payload={"id": 5, "role": "viewer", "username": "operator"},
        effective_database_id="ITINVENT",
        enabled_tools=[],
        tool_settings={"multi_db_mode": "single", "allowed_databases": []},
    )

    opened = kb_module.KbArticlesGetTool().execute(
        context=context,
        args=kb_module.KbArticlesGetArgs(article_id=article_id),
    )
    assert opened.ok is True
    returned_attachment_id = opened.data["attachments"][0]["id"]
    assert returned_attachment_id == attachment_id

    extracted = kb_module.KbAttachmentGetTextTool().execute(
        context=context,
        args=kb_module.KbAttachmentGetTextArgs(article_id=article_id, attachment_id=returned_attachment_id),
    )
    assert extracted.ok is True, extracted.error
    assert extracted.data["text"] == payload_text
