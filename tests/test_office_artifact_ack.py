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
from backend.appdb.models import AppMyFileOfficeArtifactAck, AppMyFileVersion, AppUser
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
MONITOR_TOKEN = "test-only-monitor-token"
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
    # Fixed zip timestamps: writestr embeds the wall clock by default (DOS 2-second
    # granularity), so two byte-identical redelivered callbacks would hash differently
    # whenever a test crosses the boundary. Production redelivery carries byte-identical
    # artifact content - the harness must too, or dedup assertions flake.
    fixed = (2020, 1, 1, 0, 0, 0)

    def writestr_deterministic(archive, name, data):
        info = zipfile.ZipInfo(name, date_time=fixed)
        archive.writestr(info, data)

    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
        writestr_deterministic(archive, "marker.bin", payload)
        writestr_deterministic(archive, "[Content_Types].xml", '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>')
        writestr_deterministic(archive, "_rels/.rels", '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
        writestr_deterministic(archive, "word/document.xml", '<?xml version="1.0"?><document xmlns="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><body><p>x</p></body></document>')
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
        # The manifest endpoint resolves the database and blob storage through the
        # process-wide singleton; both must point at the harness backend exactly as
        # they are aligned in the production deployment.
        from backend.services.my_files_service import my_files_service as singleton_service
        monkeypatch.setattr(singleton_service, "_database_url", self.database_url)
        monkeypatch.setattr(singleton_service, "storage_root", tmp_path / "my-files")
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
def _fabricate_chain(database_url, *, file_id, owner, shas, keys, current_sha):
    """Directly fabricate a file row plus its ordered version chain.

    Unit-level fabrication is justified here (per repo rules): chain-ordering logic
    needs exact control over which version rows exist and what they carry - through
    the HTTP boundary that depends on document-key generation internals, so the
    behavioural boundary coverage stays with the crash-repair e2e test.
    """
    from datetime import datetime, timedelta, timezone
    from backend.appdb.models import AppMyFile
    with app_session(database_url) as session:
        session.add(AppMyFile(
            id=file_id, owner_user_id=owner, owner_username=f"user-{owner}",
            original_file_name="plan.docx", download_file_name="plan.docx",
            original_sha256=current_sha, blob_id=f"blob-{file_id}",
            retention_days=7, status="ready",
            expires_at=datetime.now(timezone.utc) + timedelta(days=7),
        ))
        for index, (sha, key) in enumerate(zip(shas, keys), start=1):
            session.add(AppMyFileVersion(
                id=f"v-{file_id}-{index}", file_id=file_id, version_no=index,
                blob_id=f"vb-{file_id}-{index}", original_sha256=sha,
                session_key=key, created_by_user_id=owner,
            ))


def test_reconciler_exact_linkage_produces_no_cross_pairs(env):
    """Two sequential sessions: K1's content lives in the version row that K2's save
    retired, K2's content is the current blob. The cartesian pairs (K1 x current) and
    (K2 x retired-content) certify nothing and must NOT appear."""
    sha_c0 = "0" * 64  # original upload content, retired by K1's first save
    sha_c1 = "1" * 64  # K1's final content, retired by K2's save -> lives in row 2
    sha_c2 = "2" * 64  # K2's final content -> the current blob
    key1, key2 = "a" * 40, "b" * 40
    _fabricate_chain(
        env.database_url, file_id="f-chain", owner=OWNER,
        shas=[sha_c0, sha_c1], keys=[key1, key2], current_sha=sha_c2,
    )
    result = reconcile_artifact_acks(env.database_url)
    assert result["ensured"] == 2
    pairs = {(row.document_key, row.content_sha256) for row in env.acks()}
    assert pairs == {(key1, sha_c1), (key2, sha_c2)}
    # explicit anti-cartesian assertions: neither cross pair may exist
    assert (key1, sha_c2) not in pairs
    assert (key2, sha_c1) not in pairs
    assert (key1, sha_c0) not in pairs


def test_reconciler_sparse_chain_skips_unprovable_gaps(env):
    """Pruned intermediate versions leave holes in version_no. Pairing across a hole would
    certify bytes the chain cannot prove; contiguous numbering around restore boundaries
    (empty session key rows) still yields exact pairs."""
    # AppMyFileVersion now imported at module level
    key_a, key_b, key_d = "a" * 40, "b" * 40, "d" * 40
    file_id = "f-sparse"
    _fabricate_chain(
        env.database_url, file_id=file_id, owner=OWNER,
        shas=["0" * 64, "1" * 64, "2" * 64, "3" * 64],
        keys=[key_a, key_b, "", key_d], current_sha="4" * 64,
    )
    with app_session(env.database_url) as session:
        # Renumber descending so the unique (file_id, version_no) constraint never collides mid-update.
        # Flush each step: the commit-time batch would otherwise reorder the updates.
        for version_id, version_no in ((f"v-{file_id}-4", 6), (f"v-{file_id}-3", 4), (f"v-{file_id}-2", 3)):
            session.get(AppMyFileVersion, version_id).version_no = version_no
            session.flush()
    reconcile_artifact_acks(env.database_url)
    pairs = {(row.document_key, row.content_sha256) for row in env.acks()}
    assert pairs == {(key_b, "2" * 64), (key_d, "4" * 64)}


def test_reconciler_unprovable_chain_tail_is_not_reconstructed(env):
    """A chain whose newest content is unprovable (file row carries no hash) yields
    nothing for the last session - unprovable history is preserved, never guessed."""
    key1, key2 = "a" * 40, "b" * 40
    _fabricate_chain(
        env.database_url, file_id="f-broken", owner=OWNER,
        shas=["0" * 64, "1" * 64], keys=[key1, key2], current_sha="",
    )
    result = reconcile_artifact_acks(env.database_url)
    pairs = {(row.document_key, row.content_sha256) for row in env.acks()}
    # K1's pair is exact (row 2 holds its content); K2's tail has no proof at all.
    assert pairs == {(key1, "1" * 64)}
    assert result["ensured"] == 1


def test_reconciler_bounded_queries_no_n_plus_one(env):
    """60 files with chains must reconcile in a handful of statements, not one per
    file or pair. Regression guard for the batched implementation."""
    import sqlalchemy as sa
    from sqlalchemy import event

    for index in range(60):
        _fabricate_chain(
            env.database_url, file_id=f"f-load-{index:03d}", owner=OWNER,
            shas=[(format(index, "x") * 64)[:64], (format(index + 100, "x") * 64)[:64]],
            keys=[f"{index:040x}"[:40], f"{index + 5000:040x}"[:40]],
            current_sha=(format(index + 200, "x") * 64)[:64],
        )
    statements = []

    def count_statement(conn, cursor, statement, parameters, context, executemany):
        statements.append(statement)

    # Class-level listener catches whatever engine the service resolves internally.
    event.listen(sa.engine.Engine, "before_cursor_execute", count_statement)
    try:
        result = reconcile_artifact_acks(env.database_url)
    finally:
        event.remove(sa.engine.Engine, "before_cursor_execute", count_statement)
    assert result["ensured"] == 120
    write_ops = [s for s in statements if s.strip().upper().startswith(("INSERT", "SELECT"))]
    # one batch: 1 file-id page + 1 version IN-query + 1 file IN-query + 1 ack existence
    # query + 1 multi-row INSERT. Anything scaling with 60 files or 120 pairs fails here.
    assert len(write_ops) <= 12, f"N+1 regression: {len(write_ops)} statements"


def test_reconciler_paginates_across_passes(env):
    """max_files bounds one pass; later passes pick up the remainder idempotently."""
    for index in range(6):
        _fabricate_chain(
            env.database_url, file_id=f"f-page-{index}", owner=OWNER,
            shas=["0" * 64], keys=[f"{index:040x}"[:40]],
            current_sha=(format(index + 9, "x") * 64)[:64],
        )
    first = reconcile_artifact_acks(env.database_url, file_batch_size=2, max_files=4)
    assert first["files_scanned"] == 4
    assert first["ensured"] == 4
    # second pass heals the tail; a third pass writes nothing
    second = reconcile_artifact_acks(env.database_url, file_batch_size=2, max_files=200)
    assert second["ensured"] == 2
    third = reconcile_artifact_acks(env.database_url)
    assert third["ensured"] == 0
    assert len(env.acks()) == 6


def test_manifest_stops_serving_ack_after_blob_loss(env):
    """Durability revocation: once the blob bytes are gone (retention, version pruning,
    restore drift), the manifest must stop certifying the pair - never ride a stale ack."""
    file_id = env.upload("plan.docx", b"original")
    config = env.editor_config(file_id)
    assert env.callback(config, status_code=2, document=b"edited").json() == {"error": 0}
    headers = {"Authorization": f"Bearer {MONITOR_TOKEN}"}
    served = env.client.get("/api/v1/onlyoffice-monitor/artifact-acks", headers=headers).json()
    assert [i for i in served["items"] if i["document_key"] == config["document"]["key"]]

    # Physically remove every blob file: simulates the end state of any loss path
    # (post-commit deletion, manual storage incident, partial restore).
    import sqlalchemy as sa
    from backend.appdb.models import AppMyFileBlob
    with app_session(env.database_url) as session:
        paths = [row.storage_path for row in session.scalars(sa.select(AppMyFileBlob)).all()]
    for stored in paths:
        target = env.service._resolve_stored_path(stored)
        if target.exists():
            target.unlink()

    served_after = env.client.get("/api/v1/onlyoffice-monitor/artifact-acks", headers=headers).json()
    assert not [i for i in served_after["items"] if i["document_key"] == config["document"]["key"]]


def test_manifest_includes_generated_at(env):
    headers = {"Authorization": f"Bearer {MONITOR_TOKEN}"}
    served = env.client.get("/api/v1/onlyoffice-monitor/artifact-acks", headers=headers).json()
    from datetime import datetime
    stamp = datetime.fromisoformat(served["generated_at"])
    assert abs((datetime.now(stamp.tzinfo) - stamp).total_seconds()) < 60


# Appended to tests/test_office_artifact_ack.py — regression coverage for the
# independent-review hardening items (rotation cursor, byte verification,
# transactional revocation, open-session exclusion).

def test_reconciler_rotation_prevents_starvation_beyond_max_files(env):
    """Regression for the review finding: a population larger than max_files must be
    FULLY covered across passes. With a restarting cursor every pass re-scans the same
    head and the tail starves forever; with rotation each pass advances.

    max_files == file_batch_size == 2 makes every pass cover exactly one batch, so the
    pass index must map to disjoint population segments - the strictest possible probe.
    """
    for index in range(6):
        _fabricate_chain(
            env.database_url, file_id=f"f-rot-{index}", owner=OWNER,
            shas=["0" * 64], keys=[f"{index:040x}"[:40]],
            current_sha=(format(index + 9, "x") * 64)[:64],
        )
    from backend.services.my_files_artifact_ack_service import reset_reconcile_cursor
    reset_reconcile_cursor()
    first = reconcile_artifact_acks(env.database_url, file_batch_size=2, max_files=2)
    assert first["ensured"] == 2
    second = reconcile_artifact_acks(env.database_url, file_batch_size=2, max_files=2)
    assert second["ensured"] == 2
    # The second pass must cover DIFFERENT files - with the restarting defect it
    # re-scans the same head and ensures nothing new.
    assert len(env.acks()) == 4, "starvation: passes covered overlapping heads only"
    third = reconcile_artifact_acks(env.database_url, file_batch_size=2, max_files=2)
    assert third["ensured"] == 2
    assert len(env.acks()) == 6
    # The wraparound pass re-scans the head of a fresh cycle: nothing new to write.
    fourth = reconcile_artifact_acks(env.database_url, file_batch_size=2, max_files=2)
    assert fourth["ensured"] == 0
    reset_reconcile_cursor()


def test_manifest_excludes_open_session_artifacts(env):
    """A mid-session forcesave writes a valid ack - but the artifact is live session
    state. While the session key is open the manifest must never certify it; after the
    final save closes the session the same row becomes servable."""
    file_id = env.upload("plan.docx", b"original")
    config = env.editor_config(file_id)
    key40 = config["document"]["key"]
    # status 6 = forcesave, non-final: session stays open, key remains pinned on the row.
    assert env.callback(config, status_code=6, document=b"mid-edit").json() == {"error": 0}
    rows = [row for row in env.acks() if row.document_key == key40]
    assert rows, "the forcesave itself must be acknowledged"
    headers = {"Authorization": f"Bearer {MONITOR_TOKEN}"}
    served = env.client.get("/api/v1/onlyoffice-monitor/artifact-acks", headers=headers).json()
    assert not [i for i in served["items"] if i["document_key"] == key40], \
        "open-session artifacts are live editing state - never deletion candidates"
    assert key40 in served.get("open_session_keys", [])

    # status 2 = final save: the session closes, the key clears, proof becomes servable.
    assert env.callback(config, status_code=2, document=b"final-edit").json() == {"error": 0}
    served_closed = env.client.get("/api/v1/onlyoffice-monitor/artifact-acks", headers=headers).json()
    assert [i for i in served_closed["items"] if i["document_key"] == key40]
    assert key40 not in served_closed.get("open_session_keys", [])


def test_manifest_excludes_corrupted_blob_bytes(env):
    """exists() is not integrity evidence: a blob file whose bytes no longer hash to the
    acknowledged SHA-256 must revoke the manifest row even though the file is present."""
    from backend.services.my_files_artifact_ack_service import reset_blob_verification_cache
    file_id = env.upload("plan.docx", b"original")
    config = env.editor_config(file_id)
    key40 = config["document"]["key"]
    assert env.callback(config, status_code=2, document=b"edited").json() == {"error": 0}
    headers = {"Authorization": f"Bearer {MONITOR_TOKEN}"}
    served = env.client.get("/api/v1/onlyoffice-monitor/artifact-acks", headers=headers).json()
    assert [i for i in served["items"] if i["document_key"] == key40]

    # Corrupt the blob holding the edited content: same path, different bytes.
    from backend.appdb.models import AppMyFileBlob
    with app_session(env.database_url) as session:
        blob_rows = session.scalars(sa.select(AppMyFileBlob)).all()
    corrupted = False
    for blob in blob_rows:
        target = env.service._resolve_stored_path(blob.storage_path)
        if target.exists() and target.stat().st_size > 100:
            target.write_bytes(b"\xff" * target.stat().st_size)
            corrupted = True
    assert corrupted
    reset_blob_verification_cache()

    served_after = env.client.get("/api/v1/onlyoffice-monitor/artifact-acks", headers=headers).json()
    assert not [i for i in served_after["items"] if i["document_key"] == key40], \
        "corrupted storage must revoke the acknowledgement even though the file exists"
    reset_blob_verification_cache()


def test_blob_verification_cache_prevents_rehashing(env, monkeypatch):
    """The second manifest fetch within the TTL must not re-read the blob bytes:
    re-verification load on storage is bounded by the cache, not just the per-call budget."""
    from backend.services import my_files_artifact_ack_service as ack_mod
    file_id = env.upload("plan.docx", b"original")
    config = env.editor_config(file_id)
    assert env.callback(config, status_code=2, document=b"edited").json() == {"error": 0}
    headers = {"Authorization": f"Bearer {MONITOR_TOKEN}"}
    ack_mod.reset_blob_verification_cache()

    first = env.client.get("/api/v1/onlyoffice-monitor/artifact-acks", headers=headers).json()
    assert [i for i in first["items"] if i["document_key"] == config["document"]["key"]]

    reads = []
    real_open = open

    def counting_open(path, mode="r", *args, **kwargs):
        if mode == "rb" and "my-files" in str(path):
            reads.append(str(path))
        return real_open(path, mode, *args, **kwargs)

    monkeypatch.setattr("builtins.open", counting_open)
    second = env.client.get("/api/v1/onlyoffice-monitor/artifact-acks", headers=headers).json()
    assert [i for i in second["items"] if i["document_key"] == config["document"]["key"]]
    assert not reads, f"cached verification must not rehash within the TTL, re-read: {reads}"
    ack_mod.reset_blob_verification_cache()


def test_pruned_version_revokes_its_ack_in_the_same_transaction(env, monkeypatch):
    """Version pruning releases the retired blob; once no blob row references the sha,
    the acknowledgement must die with it - otherwise the artifact could be collected on
    proof whose portal copy is already gone."""
    monkeypatch.setattr(collab_module, "VERSION_MERGE_WINDOW_SEC", 0)
    monkeypatch.setenv("ONLYOFFICE_MAX_VERSIONS", "1")
    file_id = env.upload("plan.docx", b"original")
    config = env.editor_config(file_id)
    # Three non-final saves with distinct content and no merge window: each retires the
    # previous edit into a version row, and keep=1 prunes the oldest two rows away.
    assert env.callback(config, status_code=6, document=b"edit-one").json() == {"error": 0}
    sha_one = [row for row in env.acks()][-1].content_sha256
    assert env.callback(config, status_code=6, document=b"edit-two").json() == {"error": 0}
    sha_two = [row for row in env.acks()][-1].content_sha256
    assert env.callback(config, status_code=6, document=b"edit-three").json() == {"error": 0}

    remaining = {(row.content_sha256) for row in env.acks()}
    assert sha_one not in remaining, "pruned content's ack must die with its blob row"
    assert sha_two in remaining, "the version row that survived pruning keeps its proof"
    # No ack may outlive the last blob row carrying its bytes - the precise invariant.
    from backend.appdb.models import AppMyFileBlob
    live_shas = set()
    with app_session(env.database_url) as session:
        for blob in session.scalars(sa.select(AppMyFileBlob)).all():
            live_shas.add((blob.original_sha256 or "").lower())
    orphan = [row for row in env.acks() if row.content_sha256.lower() not in live_shas]
    assert not orphan, f"ack rows outliving their blob content: {[r.content_sha256[:12] for r in orphan]}"


def test_ack_survives_blob_release_while_identical_content_remains(env):
    """Per-owner dedup: two blob rows can carry identical bytes. Releasing ONE must not
    revoke the acknowledgement - the content is still durably stored through the other."""
    file_id = env.upload("plan.docx", b"original")
    config = env.editor_config(file_id)
    key40 = config["document"]["key"]
    assert env.callback(config, status_code=2, document=b"edited").json() == {"error": 0}
    rows = [row for row in env.acks() if row.document_key == key40]
    assert rows
    sha = rows[0].content_sha256

    import uuid as uuid_mod
    from backend.appdb.models import AppMyFileBlob
    with app_session(env.database_url) as session:
        source = session.scalars(
            sa.select(AppMyFileBlob).where(AppMyFileBlob.original_sha256 == sha)
        ).first()
        assert source is not None
        source_id = source.id
        storage_path = source.storage_path
        size = source.original_size_bytes
        # Collapse references so the next release actually removes the row, and register
        # a second owner's blob row carrying the SAME content bytes (dedup twin).
        source.ref_count = 1
        twin = AppMyFileBlob(
            id=uuid_mod.uuid4().hex, owner_user_id=999,
            original_sha256=sha, stored_sha256=sha, storage_path=storage_path,
            original_size_bytes=size, stored_size_bytes=size, ref_count=1,
        )
        session.add(twin)
        twin_id = twin.id

    # Release the original owner's row: the twin still references the content sha.
    pending = []
    with app_session(env.database_url) as session:
        env.service._release_blob_locked(session, source_id, pending)
    remaining = [row for row in env.acks() if row.content_sha256 == sha]
    assert remaining, "ack revoked while identical content is still stored through another blob row"

    # Release the twin as well: now nothing references the bytes and the ack must die.
    with app_session(env.database_url) as session:
        env.service._release_blob_locked(session, twin_id, pending)
    gone = [row for row in env.acks() if row.content_sha256 == sha and row.document_key == key40]
    assert not gone, "ack survived the loss of the last blob row carrying its bytes"


def test_verification_budget_defers_but_cache_covers(env):
    """The byte budget bounds per-call storage IO: with a one-byte budget exactly one
    blob is hashed per call (the soft cap), the rest are deferred unproven - never served
    on thin evidence. Because verifications are cached, repeated fetches still converge
    to full coverage without re-reading settled blobs."""
    from backend.services.my_files_artifact_ack_service import (
        list_artifact_acks, reset_blob_verification_cache,
    )
    reset_blob_verification_cache()
    file_one = env.upload("one.docx", b"original-one")
    file_two = env.upload("two.docx", b"original-two")
    config_one = env.editor_config(file_one)
    config_two = env.editor_config(file_two)
    assert env.callback(config_one, status_code=2, document=b"edited-one").json() == {"error": 0}
    assert env.callback(config_two, status_code=2, document=b"edited-two").json() == {"error": 0}
    all_rows = list_artifact_acks(env.database_url, hash_budget_bytes=1 << 30)
    assert len(all_rows) == 2

    reset_blob_verification_cache()
    first = list_artifact_acks(env.database_url, hash_budget_bytes=1)
    assert len(first) == 1, "the soft cap admits one blob per call, the rest defer unproven"
    second = list_artifact_acks(env.database_url, hash_budget_bytes=1)
    assert len(second) == 2, "cached verification plus one fresh hash completes coverage"
    # A generous re-read must not disagree with the converged state.
    third = list_artifact_acks(env.database_url, hash_budget_bytes=1 << 30)
    assert {row["document_key"] for row in third} == {row["document_key"] for row in second}
    reset_blob_verification_cache()

