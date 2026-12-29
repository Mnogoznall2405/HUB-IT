"""Synthetic handoff through the real My Files queue and HTTP download permissions."""
from __future__ import annotations

import asyncio
import hashlib
import json
from datetime import datetime, timedelta, timezone
from io import BytesIO
from urllib.parse import quote
from types import SimpleNamespace
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import select

from backend.api.deps import get_current_active_user
from backend.api.v1 import my_files as routes
from backend.appdb.db import app_session
from backend.appdb.models import AppMyFile, AppMyFileSelectionShare, AppUser
from backend.assistant_gateway import server_work, work_files
from backend.models.auth import User
from backend.services.authorization_service import PERM_MY_FILES_READ, PERM_MY_FILES_WRITE
from backend.services.my_files_antivirus_service import SecurityScanResult
from backend.services.my_files_service import MyFilesService

DATA = b"sku,count\nA17,42\n"
DIGEST = hashlib.sha256(DATA).hexdigest()


def employee(uid=7, *, write=True):
    permissions = [PERM_MY_FILES_READ] + ([PERM_MY_FILES_WRITE] if write else [])
    return User(id=uid, username=f"user-{uid}", role="viewer", is_active=True,
                permissions=permissions, use_custom_permissions=True, custom_permissions=permissions)


@pytest.fixture()
def archive(prebuilt_app_db, monkeypatch):
    monkeypatch.setenv("MY_FILES_STORAGE_V2_ENABLED", "0")
    monkeypatch.setenv("HUB_SHARED_OPENCODE_FILE_DAYS", "30")
    root = prebuilt_app_db.parent / "test-files"

    def scanner(path):
        assert path.resolve().is_relative_to(root.resolve())
        return SecurityScanResult(status="clean", engine="test")

    service = MyFilesService(database_url=f"sqlite:///{prebuilt_app_db.as_posix()}",
                             storage_root=root, antivirus_scanner=scanner)
    monkeypatch.setattr(work_files, "my_files_service", service)
    monkeypatch.setattr(routes, "my_files_service", service)
    monkeypatch.setattr(routes, "enforce_download_grant_mint_limits", lambda *args, **kwargs: None)
    monkeypatch.setattr(routes, "enforce_download_grant_consume_limits", lambda *args, **kwargs: None)
    return service


def client(uid):
    app = FastAPI()
    app.include_router(routes.router, prefix="/my-files")
    app.dependency_overrides[get_current_active_user] = lambda: employee(uid)
    return TestClient(app)


def test_archive_rejoin_deduplicates_before_and_after_scan_and_is_owner_only(archive):
    def save(_):
        return work_files.save_result(employee(), "Report.csv", DATA, DIGEST)

    with ThreadPoolExecutor(max_workers=4) as pool:
        ids = list(pool.map(save, range(4)))
    saved = ids[0]
    assert saved and ids == [saved] * 4
    assert archive.quota(user_id=7)["used_bytes"] == len(DATA)
    endpoint = f"/my-files/{saved}/download-grant"
    with client(7) as first:
        assert first.post(endpoint).status_code == 400  # scan still pending
    assert archive.claim_next_job() == saved
    archive.process_file(saved)
    with client(7) as second:
        grant = second.post(endpoint)
        assert grant.status_code == 200
        assert second.get(grant.json()["download_path"]).content == DATA
    with client(8) as stranger:
        assert stranger.post(endpoint).status_code == 404
    assert work_files.save_result(employee(), "Report.csv", DATA, DIGEST) == saved
    with app_session(archive._database_url) as db:
        row = db.scalars(select(AppMyFile)).one()
        assert row.retention_days == 30 and row.share_token_hash is None and row.folder_id is None
        assert row.original_file_name == "Report.csv" and row.security_scan_status == "clean"
    assert work_files.save_result(employee(8), "Report.csv", DATA, DIGEST) not in (None, saved)


def test_archive_same_name_never_overwrites_a_previous_revision(archive):
    first = work_files.save_result(employee(), "Report.csv", DATA, DIGEST)
    changed = DATA.replace(b"42", b"43")
    second = work_files.save_result(employee(), "Report.csv", changed, hashlib.sha256(changed).hexdigest())
    assert first and second and first != second
    for file_id, expected in ((first, DATA), (second, changed)):
        archive.process_file(file_id)
        download = archive.get_download(file_id=file_id, user_id=7, owner_only=True)
        assert archive.read_bounded_download(download, limit=1024) == expected


def test_archive_never_serves_a_file_rejected_by_the_scanner(archive, monkeypatch):
    monkeypatch.setattr(archive, "_antivirus_scanner", lambda _: SecurityScanResult(status="blocked", engine="test"))
    saved = work_files.save_result(employee(), "Report.csv", DATA, DIGEST)
    assert saved and archive.claim_next_job() == saved
    assert archive.process_file(saved) is None
    with app_session(archive._database_url) as db:
        row = db.get(AppMyFile, saved)
        assert row.status == "failed" and row.security_scan_status == "blocked" and not row.blob_id
    with client(7) as owner:
        assert owner.post(f"/my-files/{saved}/download-grant").status_code == 400
    assert not list(archive.spool_root.glob("*"))


def test_archive_operator_gate_permissions_quota_and_receipt_fail_closed(archive, monkeypatch):
    for days in (None, "", "0", "2", "31", "forever"):
        if days is None:
            monkeypatch.delenv("HUB_SHARED_OPENCODE_FILE_DAYS", raising=False)
        else:
            monkeypatch.setenv("HUB_SHARED_OPENCODE_FILE_DAYS", days)
        assert work_files.save_result(employee(), "Report.csv", DATA, DIGEST) is None
    monkeypatch.setenv("HUB_SHARED_OPENCODE_FILE_DAYS", "7")
    assert work_files.save_result(employee(write=False), "Report.csv", DATA, DIGEST) is None
    assert work_files.save_result(employee(), "Report.csv", DATA, "0" * 64) is None
    for name in ("../Report.csv", "Report.exe", "CON.csv"):
        assert work_files.save_result(employee(), name, DATA, DIGEST) is None
    with app_session(archive._database_url) as db:
        db.add(AppUser(id=7, username="user-7", my_files_quota_bytes=len(DATA) - 1))
    assert work_files.save_result(employee(), "Report.csv", DATA, DIGEST) is None
    assert archive.quota(user_id=7)["used_bytes"] == 0
    assert not list(archive.spool_root.glob("*"))


def _document(tool, name, data, source=None):
    artifact = {"path": "output/" + name, "valid": True, "reopenedOk": True,
                "download": {"type": "file", "name": name}, "sizeBytes": len(data),
                "sha256": hashlib.sha256(data).hexdigest()}
    payload = {"valid": True, "committed": True, "artifact": artifact} if source else artifact
    return {"type": "tool", "executed": False, "id": tool, "name": "docs_edit_xlsx" if source else "docs_create_xlsx",
            "state": {"status": "completed", "input": {"path": source, "outputPath": artifact["path"]},
                      "content": [{"type": "text", "text": json.dumps(payload)}]}}


def _receipts(steps, reply="Готово", outcome="succeeded", prompt="Подготовь отчёты", metadata=None):
    turn = SimpleNamespace(input_id="msg_input", prompt=prompt, reply_id="msg_answer")
    rows = [{"type": "idle", "outcome": outcome, "id": "msg_end"},
            {"type": "assistant", "id": turn.reply_id, "content": [{"type": "text", "text": reply}]},
            *[{"type": "assistant", "id": f"msg_step{i}", "content": [step]}
              for i, step in reversed(list(enumerate(steps)))],
            {"type": "user", "id": turn.input_id, "text": turn.prompt, "metadata": metadata}]
    if outcome != "succeeded":
        turn.reply_id = "msg_end"
    return server_work._verify(rows, turn, latest=False)


def test_archive_keeps_independent_workbook_and_final_revision_after_many_edits(archive, monkeypatch):
    from openpyxl import Workbook

    def book(value):
        buffer = BytesIO()
        workbook = Workbook()
        workbook.active["A1"] = value
        workbook.save(buffer)
        return buffer.getvalue()

    documents = {"independent.xlsx": book("Other"), "base.xlsx": book("Base")}
    steps = [_document("tool1", "independent.xlsx", documents["independent.xlsx"]),
             _document("tool2", "base.xlsx", documents["base.xlsx"])]
    previous = "base.xlsx"
    for i in range(9):
        name = "final.xlsx" if i == 8 else f"layout-{i}.xlsx"
        documents[name] = book(i)
        steps.append(_document(f"edit{i}", name, documents[name], "output/" + previous))
        previous = name

    exports = []

    class Channel:
        async def export(self, session, message, tool, file):
            exports.append(file.name)
            return documents[file.name]

    monkeypatch.setattr(server_work, "_authorize", lambda claims: employee())
    receipts = _receipts(steps, "Готов output/final.xlsx")
    assert asyncio.run(server_work._archive(Channel(), SimpleNamespace(session_id="test"), None, receipts))
    assert exports == ["independent.xlsx", "final.xlsx"]
    with app_session(archive._database_url) as db:
        saved = {r.original_file_name: r.id for r in db.scalars(select(AppMyFile))}
    assert set(saved) == set(exports)
    for name, file_id in saved.items():
        archive.process_file(file_id)
        with client(7) as owner:
            grant = owner.post(f"/my-files/{file_id}/download-grant")
            assert grant.status_code == 200
            assert owner.get(grant.json()["download_path"]).content == documents[name]


def test_archive_requires_verified_chain_and_successful_turn():
    base = _document("t1", "base.xlsx", b"v1")
    edit = _document("t2", "final.xlsx", b"v2", "output/base.xlsx")
    assert _receipts([base, edit], outcome="failed") is server_work._FAILED_TURN
    assert len(_receipts([base, edit], "Сохранил base.xlsx и final.xlsx")) == 2
    assert len(_receipts([base, edit], "not-base.xlsx")) == 1
    assert len(_receipts([base, _document("t3", "other.xlsx", b"v3", "input/base.xlsx")])) == 2
    edit["state"]["input"]["outputPath"] = "output/different.xlsx"
    assert len(_receipts([base, edit])) == 2
    edit["state"]["status"] = "error"
    assert [file.name for _, _, file in _receipts([base, edit])] == ["base.xlsx"]


def test_archive_one_named_creation_is_a_chain_not_two_deliverables():
    steps = [_document("one", "HUB69.xlsx", b"v1"),
             _document("two", "layout.xlsx", b"v2", "output/HUB69.xlsx"),
             _document("three", "HUB69_final.xlsx", b"v3", "output/layout.xlsx")]
    prompt = "Создай файл Excel HUB69.xlsx с формулой C2=A2*B2 и числом 3.14."
    reply = "Готово: output/HUB69_final.xlsx"
    assert [f.name for _, _, f in _receipts(steps, reply, prompt=prompt)] == ["HUB69_final.xlsx"]
    assert len(_receipts(steps, reply, prompt=prompt + " Без промежуточных версий.")) == 1
    assert len(_receipts(steps, reply + " и HUB69.xlsx", prompt=prompt)) == 2
    for other in ("Отредактируй HUB69.xlsx", prompt + " Оставь исходник.",
                  prompt + " Нужны обе версии.", prompt + " Создай также второй файл K.xlsx."):
        assert len(_receipts(steps, reply, prompt=other)) == 2
    assert len(_receipts(steps, reply, prompt=prompt, metadata={"attachments": [{"name": "a.csv"}]})) == 2
    branch = _document("branch", "second.xlsx", b"v4", "output/HUB69.xlsx")
    assert len(_receipts(steps + [branch], reply, prompt=prompt)) == 3
    steps[0]["name"] = "docs_edit_xlsx"
    assert len(_receipts(steps, reply, prompt=prompt)) == 2


def test_archive_branching_edits_keep_both_leaf_documents_and_coalesce_duplicate_bytes():
    steps = [
        _document("one", "base.xlsx", b"v1"),
        _document("two", "north.xlsx", b"north", "output/base.xlsx"),
        _document("three", "south.xlsx", b"south", "output/base.xlsx"),
        _document("four", "extra.xlsx", b"north"),
        _document("five", "layout.xlsx", b"other"),
    ]
    assert [f.name for _, _, f in _receipts(steps)] == ["north.xlsx", "south.xlsx", "layout.xlsx"]
    steps.insert(1, _document("six", "base.xlsx", b"separate"))
    assert [f.name for _, _, f in _receipts(steps)][:2] == ["base.xlsx", "base.xlsx"]


def test_archive_keeps_distinct_formats_with_identical_bytes_across_scan(archive):
    csv = work_files.save_result(employee(), "report.csv", DATA, DIGEST)
    txt = work_files.save_result(employee(), "report.txt", DATA, DIGEST)
    assert csv and txt and csv != txt
    for key in (csv, txt):
        archive.process_file(key)
    assert work_files.save_result(employee(), "report.csv", DATA, DIGEST) == csv
    assert work_files.save_result(employee(), "report.txt", DATA, DIGEST) == txt
    assert work_files.save_result(employee(), "copy.csv", DATA, DIGEST) not in (None, csv, txt)


@pytest.fixture()
def copies(archive, monkeypatch):
    from backend.services.authorization_service import PERM_CHAT_READ, PERM_CHAT_AI_SANDBOX, PERM_CHAT_AI_USE
    from backend.services import my_files_storage_layout

    monkeypatch.setenv("HUB_SHARED_OPENCODE_ACTIONS", "1")
    monkeypatch.setattr(my_files_storage_layout, "hubit_storage_configured", lambda: False)
    monkeypatch.setattr(routes, "enforce_upload_limits", lambda *args, **kwargs: None)
    actor = employee()
    actor.permissions = [*actor.permissions, PERM_CHAT_READ, PERM_CHAT_AI_SANDBOX, PERM_CHAT_AI_USE]
    actor.custom_permissions = actor.permissions
    app = FastAPI()
    app.include_router(routes.router, prefix="/my-files")
    app.dependency_overrides[get_current_active_user] = lambda: actor
    with TestClient(app) as browser:
        def post(*, probe=False, name="Report.csv", body=DATA, digest=DIGEST, origin=None):
            headers = {"Content-Type": "application/octet-stream", "X-File-Name": quote(name),
                       "X-Content-SHA256": digest}
            if origin:
                headers["Origin"] = origin
            return browser.post("/my-files/assistant-copy", headers=headers, content=b"" if probe else body,
                                params={"file_size": len(DATA), "retention_days": 7, "probe_only": probe})

        yield post, actor


@pytest.mark.parametrize("storage", ["0", "1"])
def test_assistant_copy_reuses_private_ready_file_and_server_spool(archive, copies, monkeypatch, storage):
    monkeypatch.setenv("MY_FILES_STORAGE_V2_ENABLED", storage)
    post, actor = copies
    assert post(probe=True).status_code == 204
    key = work_files.save_result(actor, "Report.csv", DATA, DIGEST)
    assert key
    pending = post(probe=True)
    assert pending.status_code == 200 and pending.json()["status"] == "queued"
    assert pending.json()["id"] == key
    with client(7) as owner:
        assert owner.post(f"/my-files/{key}/download-grant").status_code == 400
    archive.process_file(key)
    response = post(probe=True)
    assert response.status_code == 200 and response.headers["cache-control"].startswith("no-store")
    assert response.json() == {"id": key, "status": "ready", "sha256": DIGEST, "retention_days": 30,
                               "original_file_name": "Report.csv", "original_size_bytes": len(DATA)}
    assert post().json()["id"] == key
    assert post(name="Renamed.csv", probe=True).status_code == 204
    assert post(name="report.csv", probe=True).status_code == 204
    actor.id = 8
    assert post(probe=True).status_code == 204
    actor.id = 7
    assert archive.quota(user_id=7)["used_bytes"] == len(DATA)
    payload = archive.get_download(file_id=key, user_id=7, owner_only=True)
    payload.path.write_bytes(b"bad")
    assert post(probe=True).status_code == 204


def test_assistant_copy_concurrent_reservations_then_archive(archive, copies):
    post, actor = copies
    with ThreadPoolExecutor(max_workers=4) as pool:
        replies = list(pool.map(lambda _: post(), range(4)))
    assert all(r.status_code == 200 for r in replies)
    ids = {r.json()["id"] for r in replies}
    assert len(ids) == 1
    key = ids.pop()
    assert work_files.save_result(actor, "Report.csv", DATA, DIGEST) == key
    archive.process_file(key)
    assert post(probe=True).json()["id"] == key
    assert work_files.save_result(actor, "Report.csv", DATA, DIGEST) == key
    with app_session(archive._database_url) as db:
        row = db.scalars(select(AppMyFile)).one()
        assert row.id == key and row.retention_days == 7


def test_assistant_copy_excludes_shared_expiring_or_ineligible_copies(archive, copies):
    post, _ = copies
    key = post().json()["id"]
    archive.process_file(key)
    now = datetime.now(timezone.utc)
    with app_session(archive._database_url) as db:
        db.add(AppMyFileSelectionShare(token_hash="a" * 64, token_enc="test", created_by_user_id=7,
                                       members_json=json.dumps({key: 7}), created_at=now,
                                       expires_at=now + timedelta(days=1)))
    assert post(probe=True).status_code == 204
    with app_session(archive._database_url) as db:
        db.get(AppMyFileSelectionShare, "a" * 64).expires_at = now - timedelta(seconds=1)
    assert post(probe=True).status_code == 200
    for field, value in (("share_token_hash", "a" * 64), ("office_session_key", "live"),
                         ("deleted_at", now), ("security_scan_status", "blocked"),
                         ("expires_at", now + timedelta(hours=4)), ("original_size_bytes", len(DATA) - 1)):
        with app_session(archive._database_url) as db:
            row = db.get(AppMyFile, key)
            before = getattr(row, field)
            setattr(row, field, value)
        assert post(probe=True).status_code == 204, field
        with app_session(archive._database_url) as db:
            setattr(db.get(AppMyFile, key), field, before)


def test_assistant_copy_requires_hash_rights_origin_and_rate_limit(archive, copies, monkeypatch):
    from fastapi import HTTPException
    post, actor = copies
    assert post(name="../report.csv").status_code == 422
    assert post(name="run.exe").status_code == 422
    assert post(digest="0" * 64).status_code == 422
    assert post(body=DATA[:-1]).status_code == 422
    assert post(origin="https://invalid.example").status_code == 403
    with monkeypatch.context() as gates:
        gates.setenv("HUB_SHARED_OPENCODE_ACTIONS", "0")
        assert post().status_code == 403
    permissions = actor.permissions
    actor.permissions = [p for p in permissions if p != PERM_MY_FILES_READ]
    assert post(probe=True).status_code == 403
    actor.permissions = permissions

    def limited(*args, **kwargs):
        raise HTTPException(429)

    monkeypatch.setattr(routes, "enforce_upload_limits", limited)
    assert post(probe=True).status_code == post().status_code == 429
    assert archive.quota(user_id=7)["used_bytes"] == 0
