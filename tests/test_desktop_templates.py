"""Authenticated Desktop host -> published KB templates -> exact private copy."""
from hashlib import sha256

import pytest
from docx import Document

from test_desktop_source_mail import PERMISSIONS, SESSION, _binding, _portal_user, _strip_viewer_baseline, act_runtime, desktop
from backend.services.kb_service import kb_service


URL = "/api/v1/chat/ai/desktop/template"
ACCESS = (*PERMISSIONS[:3], "kb.read")
PARAMS = {"binding_id": _binding(SESSION), "article_id": "forms", "attachment_id": "doc"}


@pytest.fixture
def catalog(desktop, monkeypatch, tmp_path):
    desktop.user = _portal_user(perms=ACCESS)
    root = tmp_path / "kb"
    (root / "forms").mkdir(parents=True)
    source = root / "forms" / "stored.docx"
    Document().save(source)
    article = {
        "id": "forms", "title": "Заявление на отпуск", "category": "forms", "status": "published",
        "visibility_scope": "global", "attachments": [
            {"id": "doc", "file_name": "Отпуск.docx", "storage_name": source.name, "size": source.stat().st_size},
            {"id": "img", "file_name": "logo.png", "storage_name": "logo.png"},
        ],
    }
    monkeypatch.setattr(kb_service, "_load_articles", lambda: [article])
    monkeypatch.setattr(kb_service, "_attachments_root", root)
    return article, source


def test_template_selection_and_pinned_download(desktop, catalog):
    _, source = catalog
    expected = source.read_bytes()
    results = desktop.client.get(URL + "s", params={"binding_id": _binding(SESSION), "q": "отпуск"})
    assert results.status_code == 200
    card, = results.json()["items"]
    assert card["attachment_id"] == "doc" and card["title"] == "Заявление на отпуск"
    assert "storage_name" not in card and "sha256" not in card
    preview = desktop.client.get(URL, params=PARAMS)
    assert preview.status_code == 200
    assert preview.json()["sha256"] == sha256(expected).hexdigest()
    assert "path" not in preview.json()
    result = desktop.client.get(URL, params={**PARAMS, "revision": preview.json()["revision"]})
    assert result.status_code == 200 and result.content == expected == source.read_bytes()
    for response in (results, preview, result):
        assert "no-store" in response.headers["cache-control"]


@pytest.mark.parametrize("change", ["bytes", "title", "private", "draft", "not-template", "removed", "oversized", "session"])
def test_template_change_after_selection_denies_copy(desktop, catalog, change):
    row, source = catalog
    revision = desktop.client.get(URL, params=PARAMS).json()["revision"]
    if change == "bytes":
        data = source.read_bytes()
        source.write_bytes(data[:-1] + bytes([data[-1] ^ 1]))
    elif change == "title":
        row["title"] = "Другой бланк"
    elif change == "private":
        row.update(visibility_scope="private", created_by="someone-else")
    elif change == "draft":
        row["status"] = "draft"
    elif change == "not-template":
        row["category"] = "news"
    elif change == "removed":
        row["attachments"] = []
    elif change == "oversized":
        source.write_bytes(b"x" * (8 * 1024 * 1024 + 1))
    else:
        desktop.session = "new-login"
    response = desktop.client.get(URL, params={**PARAMS, "revision": revision})
    assert response.status_code == (409 if change in ("session", "title", "bytes") else 404)
    assert "stored.docx" not in response.text


@pytest.mark.parametrize("missing", [*ACCESS, "session"])
def test_template_checks_grants_before_kb_lookup(desktop, monkeypatch, missing):
    if missing == "session":
        desktop.session = None
    else:
        _strip_viewer_baseline(monkeypatch, missing)
    desktop.user = _portal_user(perms=[p for p in ACCESS if p != missing])
    monkeypatch.setattr(kb_service, "_load_articles", lambda: pytest.fail("unexpected KB read"))
    for path in (URL, URL + "s"):
        assert desktop.client.get(path, params=PARAMS).status_code == (401 if missing == "session" else 403)
