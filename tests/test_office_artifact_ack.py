"""Acknowledgement ledger for ONLYOFFICE save artifacts: write path, idempotency,
crash recovery through the reconciler, and the janitor-facing manifest endpoint.

The ledger is the proof chain that lets the cache janitor ever delete ``<key>_<N>``
artifacts: a row may exist only when the exact bytes were durably persisted, so these
tests mostly try to produce FALSE acknowledgements - every path must refuse.
"""
from __future__ import annotations

import io
import zipfile
from pathlib import Path

import pytest
import sqlalchemy as sa
from fastapi import FastAPI
from fastapi.testclient import TestClient
from jose import jwt

from backend.api.deps import get_current_active_user
from backend.api.v1 import my_files as my_files_api
from backend.api.v1 import my_files_office as office_api
from backend.api.v1 import onlyoffice_monitor as monitor_api
from backend.appdb.db import app_session, ensure_app_schema_initialized
from backend.appdb.models import AppMyFileOfficeArtifactAck, AppUser
from backend.models.auth import User
from backend.services import onlyoffice_service as oo
from backend.services.my_files_antivirus_service import SecurityScanResult
from backend.services import my_files_collab_service as collab_module
from backend.services.my_files_collab_service import MyFilesCollabService
from backend.services.my_files_artifact_ack_service import (
    list_artifact_acks,
    reconcile_artifact_acks,
    record_artifact_ack,
)
from backend.services.my_files_service import MyFilesService
from backend.services.auth_runtime_store_service import auth_runtime_store_service

SECRET = "test-onlyoffice-secret"
MONITOR_TOKEN = "test-monitor-token"
OWNER = 42


@pytest.fixture(autouse=True)
def _prebuilt_app_schema(prebuilt_app_db):
    return prebuilt_app_db


@pytest.fixture(autouse=True)
def _onlyoffice_env(monkeypatch):
    monkeypatch.setenv("ONLYOFFICE_ENABLED", "1")
    monkeypatch.setenv("ONLYOFFICE_JWT_SECRET", SECRET)
    monkeypatch.setenv("ONLYOFFICE_INTERNAL_URL", "http://ds.internal:8080")
    monkeypatch.setenv("ONLYOFFICE_APP_BASE_URL", "https://hub.example")
    monkeypatch.setenv("ONLYOFFICE_MONITOR_TOKEN", MONITOR_TOKEN)


def _office_container(payload: bytes, file_type: str = "docx") -> bytes:
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("marker.bin", payload)
        archive.writestr("[Content_Types].xml", '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>')
        archive.writestr("_rels/.rels", '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
        archive.writestr("word/document.xml", '<?xml version="1.0"?><document xmlns="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><body><p>x</p></body></document>')
    return output.getvalue()


def _user(user_id: int) -> User:
    return User(id=user_id, username=f"user-{user_id}", role="viewer", is_active=True)


class Env:
    """Slim copy of the office e2e harness: upload + editor config + signed callbacks."""

    def __init__(self, tmp_path: Path, monkeypatch) -> None:
        monkeypatch.setenv("MY_FILES_STORAGE_V2_ENABLED", "0")
        monkeypatch.delenv("HUBIT_STORAGE_UNC", raising=False)
        monkeypatch.setattr(auth_runtime_store_service, "_redis_client", None)
        monkeypatch.setattr(auth_runtime_store_service, "_backend", "memory")
        self.database_url = f"sqlite:///{(tmp_path / 'app.db').as_posix()}"
        self.service = MyFilesService(
            database_url=self.database_url,
            storage_root=tmp_path / "my-files",
            antivirus_scanner=lambda _path: SecurityScanResult(status="clean", engine="test"),
        )
        ensure_app_schema_initialized(self.database_url)
        with app_session(self.database_url) as session:
            session.add(AppUser(id=OWNER, username=f"user-{OWNER}", is_active=True))
        collab = MyFilesCollabService(self.service)
        monkeypatch.setattr(office_api, "my_files_service", self.service)
        monkeypatch.setattr(office_api, "my_files_collab_service", collab)
        monkeypatch.setattr(my_files_api, "my_files_service", self.service)
        monkeypatch.setattr(collab_module, "_notify_invited", lambda *a, **k: None)
        # The manifest endpoint resolves the database through the process-wide singleton.
        from backend.services.my_files_service import my_files_service as singleton_service
        monkeypatch.setattr(singleton_service, "_database_url", self.database_url)
        app = FastAPI()
        app.include_router(office_api.router, prefix="/api/v1/my-files")
        app.include_router(monitor_api.router, prefix="/api/v1/onlyoffice-monitor")
        app.dependency_overrides[get_current_active_user] = lambda: _user(OWNER)
        self.client = TestClient(app)
        self.next_document = b""

        def fake_fetch(settings, url, destination, *, max_bytes):
            destination.write_bytes(self.next_document)
            return len(self.next_document)

        monkeypatch.setattr(oo, "fetch_document", fake_fetch)

    def upload(self, name: str, payload: bytes) -> str:
        spool = self.service.new_spool_path(name)
        spool.write_bytes(payload)
        created = self.service.create_pending_upload(
            actor=_user(OWNER),
            original_file_name=name,
            mime_type="application/octet-stream",
            spool_path=spool,
            original_size_bytes=len(payload),
            retention_days=7,
        )
        self.service.process_file(created["id"])
        return created["id"]

    def editor_config(self, file_id: str) -> dict:
        response = self.client.get(f"/api/v1/my-files/{file_id}/office/config")
        assert response.status_code == 200, response.text
        return response.json()["config"]

    def callback(self, config: dict, *, status_code: int, document: bytes, artifact_key: str = "") -> object:
        self.next_document = _office_container(document, config["document"].get("fileType", ""))
        key = artifact_key or "abc"
        event = {
            "status": status_code,
            "key": config["document"]["key"],
            "url": f"https://hub.example/onlyoffice/cache/files/data/{key}/output.docx?md5=1",
            "users": [str(OWNER)],
        }
        callback_path = config["editorConfig"]["callbackUrl"].removeprefix("https://hub.example")
        return self.client.post(callback_path, json={"token": jwt.encode(event, SECRET, algorithm="HS256"), **event})

    def acks(self) -> list:
        with app_session(self.database_url) as session:
            return session.scalars(sa.select(AppMyFileOfficeArtifactAck)).all()


@pytest.fixture
def env(tmp_path, monkeypatch):
    return Env(tmp_path, monkeypatch)


def test_successful_save_writes_ack_with_exact_key_and_content_hash(env):
    file_id = env.upload("plan.docx", b"original")
    config = env.editor_config(file_id)
    key40 = config["document"]["key"]
    artifact = f"{key40}_7"
    response = env.callback(config, status_code=2, document=b"edited", artifact_key=artifact)
    assert response.json() == {"error": 0}

    rows = env.acks()
    assert len(rows) == 1
    row = rows[0]
    assert row.document_key == key40
    assert row.artifact_key == artifact
    assert row.file_id == file_id
    # The hash must be of the very bytes the callback delivered (the wrapped container).
    import hashlib
    assert row.content_sha256 == hashlib.sha256(env.next_document).hexdigest()


def test_duplicate_callback_does_not_duplicate_the_ack(env):
    file_id = env.upload("plan.docx", b"original")
    config = env.editor_config(file_id)
    first = env.callback(config, status_code=6, document=b"edit", artifact_key=f"{config['document']['key']}_3")
    assert first.json() == {"error": 0}
    # Document Server redelivers callbacks until it sees error:0 twice in a row sometimes.
    second = env.callback(config, status_code=6, document=b"edit", artifact_key=f"{config['document']['key']}_3")
    assert second.json() == {"error": 0}
    assert len(env.acks()) == 1


def test_rejected_save_writes_no_ack(env):
    file_id = env.upload("plan.docx", b"original")
    config = env.editor_config(file_id)
    # Corrupted document: the OOXML validation rejects the save - nothing may be acked.
    env.next_document = b"\x00" * 4096
    event = {
        "status": 2,
        "key": config["document"]["key"],
        "url": "https://hub.example/onlyoffice/cache/files/data/abc/output.docx?md5=1",
        "users": [str(OWNER)],
    }
    callback_path = config["editorConfig"]["callbackUrl"].removeprefix("https://hub.example")
    # bypass the wrapping helper: raw corrupt bytes must reach the save path
    env.client.post(callback_path, json={"token": jwt.encode(event, SECRET, algorithm="HS256"), **event})
    assert env.acks() == []


def test_stale_session_save_writes_no_ack(env):
    file_id = env.upload("plan.docx", b"original")
    first = env.editor_config(file_id)
    env.callback(first, status_code=2, document=b"v1")
    second = env.editor_config(file_id)
    env.callback(second, status_code=2, document=b"v2")
    assert len(env.acks()) == 2

    # A late callback of the retired session must never be persisted - or acked.
    stale = env.callback(first, status_code=2, document=b"stale")
    assert stale.json() == {"error": 1}
    assert len(env.acks()) == 2


def test_reconciler_repairs_an_ack_lost_to_a_crash(env, monkeypatch):
    file_id = env.upload("plan.docx", b"original")
    config = env.editor_config(file_id)
    # Simulate the crash window: the save commits but the ack write dies with the process.
    monkeypatch.setattr(office_api, "_acknowledge_artifact", lambda *a, **k: None)
    assert env.callback(config, status_code=2, document=b"edited").json() == {"error": 0}
    assert env.acks() == []

    result = reconcile_artifact_acks(env.database_url)
    assert result["ensured"] >= 1
    rows = env.acks()
    assert rows, "reconciler must rebuild the crashed ack"
    assert all(row.document_key == config["document"]["key"] for row in rows)
    # The reconciled hashes cover the durably persisted content - including the exact
    # bytes the crashed ack write would have recorded (the current content). Extra rows
    # pairing the key with older persisted versions are sound: the janitor's byte-exact
    # check only ever matches content that truly survived.
    import hashlib
    assert hashlib.sha256(env.next_document).hexdigest() in {row.content_sha256 for row in rows}


def test_record_ack_rejects_malformed_input(env):
    assert record_artifact_ack(env.database_url, document_key="", file_id="f", content_sha256="a" * 64) is False
    assert record_artifact_ack(env.database_url, document_key="k", file_id="f", content_sha256="short") is False
    assert env.acks() == []


def test_manifest_endpoint_requires_the_monitor_token(env):
    assert env.client.get("/api/v1/onlyoffice-monitor/artifact-acks").status_code == 403
    assert env.client.get(
        "/api/v1/onlyoffice-monitor/artifact-acks", headers={"Authorization": "Bearer wrong"}
    ).status_code == 403

    file_id = env.upload("plan.docx", b"original")
    config = env.editor_config(file_id)
    assert env.callback(config, status_code=2, document=b"edited").json() == {"error": 0}
    response = env.client.get(
        "/api/v1/onlyoffice-monitor/artifact-acks", headers={"Authorization": f"Bearer {MONITOR_TOKEN}"}
    )
    assert response.status_code == 200, response.text
    items = response.json()["items"]
    assert items, "manifest must serve the committed ack"
    # The exact-bytes write-path ack is present; lazy reconciliation may add sound
    # pairings of the same key with older persisted content - all byte-verified downstream.
    exact = [item for item in items if item["document_key"] == config["document"]["key"]]
    assert exact
    assert all(len(item["content_sha256"]) == 64 for item in items)


def test_artifact_key_extraction_from_callback_urls():
    from backend.api.v1.my_files_office import _artifact_key_from_url

    key = "a" * 40
    assert _artifact_key_from_url(f"http://ds/cache/files/data/{key}_12/output.xlsx/dld?md5=1") == f"{key}_12"
    assert _artifact_key_from_url("http://ds/cache/files/data/abc/output.docx?md5=1") == ""
    assert _artifact_key_from_url("") == ""
    # conv conversion entries must never be mistaken for save artifacts
    assert _artifact_key_from_url("http://ds/cache/files/data/conv_abcd1234_1/output.pdf") == ""


def test_concurrent_ack_writes_collapse_to_one_row(env):
    """Racing duplicate callbacks must not duplicate the ledger row or raise.

    Unit-level race coverage (justified per repo rules: a concurrency invariant that
    cannot be exercised deterministically through the HTTP boundary): the unique
    constraint on (document_key, content_sha256) is the mechanism, and every caller
    must observe the pair as proven. sqlite serializes the writers, so the losers hit
    exactly the IntegrityError path a retried Document Server callback would hit.
    """
    import threading

    file_id = env.upload("plan.docx", b"original")
    key = "a" * 40
    sha = "b" * 64

    from backend.services.my_files_artifact_ack_service import record_artifact_ack

    errors = []
    results = []

    def write_ack():
        try:
            results.append(record_artifact_ack(
                env.database_url,
                document_key=key,
                file_id=file_id,
                content_sha256=sha,
                artifact_key=key + "_3",
            ))
        except Exception as exc:  # failure capture, asserted below
            errors.append(exc)

    threads = [threading.Thread(target=write_ack) for _ in range(4)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=15)

    assert not errors
    assert len(results) == 4 and all(results)  # every racer sees the pair as proven
    rows = [row for row in env.acks() if row.document_key == key and row.content_sha256 == sha]
    assert len(rows) == 1


def test_concurrent_distinct_acks_all_survive(env):
    """Different artifacts racing in parallel must each land exactly once."""
    import threading

    file_id = env.upload("plan.docx", b"original")
    from backend.services.my_files_artifact_ack_service import record_artifact_ack

    errors = []

    def write_ack(n):
        try:
            record_artifact_ack(
                env.database_url,
                document_key="c" * 40,
                file_id=file_id,
                content_sha256=(format(n, "x") * 64)[:64],
                artifact_key="c" * 40 + "_" + str(n),
            )
        except Exception as exc:
            errors.append(exc)

    threads = [threading.Thread(target=write_ack, args=(n,)) for n in range(1, 5)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=15)

    assert not errors
    rows = [row for row in env.acks() if row.document_key == "c" * 40]
    assert len({row.content_sha256 for row in rows}) == 4
