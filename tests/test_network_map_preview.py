from __future__ import annotations

import hashlib
import importlib
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

PROJECT_ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = PROJECT_ROOT / "WEB-itinvent"

if str(WEB_ROOT) not in sys.path:
    sys.path.insert(0, str(WEB_ROOT))

from backend.api import deps
from backend.api.v1 import networks
from backend.models.auth import User

try:
    import fitz  # type: ignore
except Exception:  # pragma: no cover
    fitz = None


def _make_user(permissions=None) -> User:
    perms = permissions if permissions is not None else ["networks.read", "networks.write"]
    return User(
        id=7,
        username="networks_operator",
        email=None,
        full_name="Networks Operator",
        role="operator",
        is_active=True,
        permissions=perms,
        use_custom_permissions=True,
        custom_permissions=list(perms),
        auth_source="local",
        telegram_id=None,
        assigned_database=None,
        mailbox_email=None,
        mailbox_login=None,
        mail_profile_mode="manual",
        mail_signature_html=None,
        mail_is_configured=False,
    )


def _make_pdf_bytes(label: str = "Network map") -> bytes:
    if fitz is None:  # pragma: no cover
        pytest.skip("PyMuPDF is required for network map preview tests")
    doc = fitz.open()
    try:
        page = doc.new_page(width=640, height=420)
        page.insert_text(fitz.Point(24, 36), label, fontsize=20, color=(0.1, 0.1, 0.1))
        return doc.tobytes()
    finally:
        doc.close()


@pytest.fixture
def isolated_network_service(temp_dir, monkeypatch):
    network_service_module = importlib.import_module("backend.services.network_service")
    monkeypatch.setattr(
        network_service_module,
        "get_local_store",
        lambda: SimpleNamespace(db_path=str(Path(temp_dir) / "network_preview.db")),
    )
    monkeypatch.setattr(
        network_service_module,
        "is_app_database_configured",
        lambda: False,
    )
    service = network_service_module.NetworkService()
    assert service.db_path == Path(temp_dir) / "network_preview.db"
    now = "2026-03-13T00:00:00+00:00"
    with service._connect() as conn:
        conn.execute(
            """
            INSERT INTO network_branches(city_code, branch_code, name, is_active, created_at, updated_at)
            VALUES (?, ?, ?, 1, ?, ?)
            """,
            ("tmn", "tmn-p19", "Тюмень", now, now),
        )
        branch_id = int(conn.execute("SELECT last_insert_rowid()").fetchone()[0])
        conn.execute(
            """
            INSERT INTO network_sites(branch_id, site_code, name, sort_order, created_at, updated_at)
            VALUES (?, ?, ?, 0, ?, ?)
            """,
            (branch_id, "p19", "Первомайская 19", now, now),
        )
        site_id = int(conn.execute("SELECT last_insert_rowid()").fetchone()[0])
        conn.commit()
    return service, branch_id, site_id


def _insert_map(service, *, branch_id: int, site_id: int, file_name: str, mime_type: str, file_blob: bytes, title: str) -> int:
    now = "2026-03-13T00:00:00+00:00"
    checksum = hashlib.sha256(file_blob).hexdigest()
    with service._connect() as conn:
        conn.execute(
            """
            INSERT INTO network_maps(
                branch_id, site_id, title, floor_label, file_name, mime_type,
                file_blob, file_size, checksum_sha256, source_path, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                branch_id,
                site_id,
                title,
                "1 этаж",
                file_name,
                mime_type,
                file_blob,
                len(file_blob),
                checksum,
                None,
                now,
                now,
            ),
        )
        map_id = int(conn.execute("SELECT last_insert_rowid()").fetchone()[0])
        conn.commit()
    return map_id


def _replace_map_blob(service, map_id: int, file_blob: bytes) -> None:
    checksum = hashlib.sha256(file_blob).hexdigest()
    with service._connect() as conn:
        conn.execute(
            "UPDATE network_maps SET file_blob=?, file_size=?, checksum_sha256=? WHERE id=?",
            (file_blob, len(file_blob), checksum, int(map_id)),
        )
        conn.commit()


def _insert_pdf_map(service, branch_id: int, site_id: int, label: str = "Network map") -> tuple[int, bytes]:
    pdf = _make_pdf_bytes(label)
    map_id = _insert_map(
        service,
        branch_id=branch_id,
        site_id=site_id,
        file_name=f"{label.replace(' ', '-')}.pdf",
        mime_type="application/pdf",
        file_blob=pdf,
        title=label,
    )
    return map_id, pdf


def _counting_render_spy(service, monkeypatch):
    calls = []
    original = service._render_pdf_first_page_to_png

    def spy(file_blob):
        calls.append(len(file_blob))
        return original(file_blob)

    monkeypatch.setattr(service, "_render_pdf_first_page_to_png", spy)
    return calls


def test_first_and_warm_preview_render_only_once(isolated_network_service, monkeypatch):
    service, branch_id, site_id = isolated_network_service
    map_id, _pdf = _insert_pdf_map(service, branch_id, site_id)
    renders = _counting_render_spy(service, monkeypatch)

    first = service.get_map_file_for_view(map_id, render_mode="auto")
    assert first is not None
    assert first["rendered_from"] == "pdf"
    assert first["mime_type"] == "image/png"
    assert bytes(first["file_blob"]).startswith(b"\x89PNG")
    assert len(renders) == 1

    warm = service.get_map_file_for_view(map_id, render_mode="auto")
    assert warm is not None
    assert bytes(warm["file_blob"]) == bytes(first["file_blob"])
    assert len(renders) == 1, "warm hit must not re-render"


def test_checksum_replacement_invalidates_cached_preview(isolated_network_service, monkeypatch):
    service, branch_id, site_id = isolated_network_service
    map_id, _pdf = _insert_pdf_map(service, branch_id, site_id, label="rev one")
    renders = _counting_render_spy(service, monkeypatch)

    first = service.get_map_file_for_view(map_id, render_mode="auto")
    assert len(renders) == 1

    _replace_map_blob(service, map_id, _make_pdf_bytes("rev two"))
    second = service.get_map_file_for_view(map_id, render_mode="auto")
    assert len(renders) == 2, "new checksum must re-render"
    assert bytes(second["file_blob"]) != bytes(first["file_blob"]) or len(renders) == 2


def test_original_mode_bypasses_cache_and_render(isolated_network_service, monkeypatch):
    service, branch_id, site_id = isolated_network_service
    map_id, pdf = _insert_pdf_map(service, branch_id, site_id)
    renders = _counting_render_spy(service, monkeypatch)

    data = service.get_map_file_for_view(map_id, render_mode="original")
    assert data is not None
    assert bytes(data["file_blob"]) == pdf
    assert data["mime_type"] == "application/pdf"
    assert data["rendered_from"] == ""
    assert renders == []
    assert len(service._map_preview_cache) == 0


def test_non_pdf_map_never_renders_or_caches(isolated_network_service, monkeypatch):
    service, branch_id, site_id = isolated_network_service
    pdf = _make_pdf_bytes()
    png_bytes = service._render_pdf_first_page_to_png(pdf)
    assert png_bytes
    map_id = _insert_map(
        service,
        branch_id=branch_id,
        site_id=site_id,
        file_name="plan.png",
        mime_type="image/png",
        file_blob=png_bytes,
        title="План",
    )
    renders = _counting_render_spy(service, monkeypatch)

    data = service.get_map_file_for_view(map_id, render_mode="auto")
    assert data is not None
    assert bytes(data["file_blob"]) == png_bytes
    assert data["rendered_from"] == ""
    assert renders == []
    assert len(service._map_preview_cache) == 0


def test_failed_render_falls_back_without_caching(isolated_network_service, monkeypatch):
    service, branch_id, site_id = isolated_network_service
    map_id, pdf = _insert_pdf_map(service, branch_id, site_id)
    monkeypatch.setattr(service, "_render_pdf_first_page_to_png", lambda blob: None)

    fallback = service.get_map_file_for_view(map_id, render_mode="auto")
    assert fallback is not None
    assert fallback["rendered_from"] == ""
    assert bytes(fallback["file_blob"]) == pdf, "auto mode falls back to the original PDF"
    assert len(service._map_preview_cache) == 0

    with pytest.raises(ValueError):
        service.get_map_file_for_view(map_id, render_mode="image")
    assert len(service._map_preview_cache) == 0


def test_preview_cache_evicts_oldest_entries(isolated_network_service, monkeypatch):
    service, branch_id, site_id = isolated_network_service
    module = importlib.import_module("backend.services.network_service")
    monkeypatch.setattr(module, "MAP_PREVIEW_CACHE_MAX_ENTRIES", 2)

    ids = []
    for idx in range(3):
        map_id, _ = _insert_pdf_map(service, branch_id, site_id, label=f"map {idx}")
        ids.append(map_id)
        service.get_map_file_for_view(map_id, render_mode="auto")

    assert len(service._map_preview_cache) == 2
    keys = list(service._map_preview_cache.keys())
    assert all(key[0] in {ids[1], ids[2]} for key in keys), "oldest entry must be evicted"
    assert service._map_preview_cache_bytes == sum(len(v) for v in service._map_preview_cache.values())


def test_missing_map_returns_none(isolated_network_service):
    service, _, _ = isolated_network_service
    assert service.get_map_file_for_view(9999, render_mode="auto") is None
    assert service.get_map_file_for_view(9999, render_mode="original") is None


def _build_client(service, user_factory):
    app = FastAPI()
    app.include_router(networks.router, prefix="/api/v1/networks")
    app.dependency_overrides[deps.get_current_active_user] = user_factory
    original_service = networks.network_service
    networks.network_service = service
    client = TestClient(app)
    return client, original_service


def test_file_route_serves_rendered_preview_once(isolated_network_service, monkeypatch):
    service, branch_id, site_id = isolated_network_service
    map_id, _pdf = _insert_pdf_map(service, branch_id, site_id)
    renders = _counting_render_spy(service, monkeypatch)
    client, original_service = _build_client(service, _make_user)
    try:
        first = client.get(f"/api/v1/networks/maps/{map_id}/file")
        second = client.get(f"/api/v1/networks/maps/{map_id}/file")
    finally:
        networks.network_service = original_service

    assert first.status_code == 200, first.text
    assert first.headers["content-type"].startswith("image/png")
    assert first.headers.get("x-map-rendered-from") == "pdf"
    assert first.content.startswith(b"\x89PNG")
    assert second.status_code == 200
    assert second.content == first.content
    assert len(renders) == 1, "route warm hit must not re-render"


def test_file_route_original_mode_returns_attachment_bytes(isolated_network_service, monkeypatch):
    service, branch_id, site_id = isolated_network_service
    map_id, pdf = _insert_pdf_map(service, branch_id, site_id)
    renders = _counting_render_spy(service, monkeypatch)
    client, original_service = _build_client(service, _make_user)
    try:
        response = client.get(f"/api/v1/networks/maps/{map_id}/file", params={"render": "original"})
    finally:
        networks.network_service = original_service

    assert response.status_code == 200, response.text
    assert response.content == pdf
    assert response.headers["content-type"].startswith("application/pdf")
    assert "x-map-rendered-from" not in response.headers
    assert renders == []


def test_file_route_requires_read_permission(isolated_network_service):
    service, branch_id, site_id = isolated_network_service
    map_id, _pdf = _insert_pdf_map(service, branch_id, site_id)

    def no_perms_user():
        return _make_user(permissions=["equipment.read"])

    client, original_service = _build_client(service, no_perms_user)
    try:
        response = client.get(f"/api/v1/networks/maps/{map_id}/file")
    finally:
        networks.network_service = original_service

    assert response.status_code == 403, response.text
