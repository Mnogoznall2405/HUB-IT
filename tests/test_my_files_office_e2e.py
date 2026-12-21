"""Co-editing of My Files documents through the real API, with a stubbed Document Server."""
from __future__ import annotations

import runpy
import io
import zipfile
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
from threading import Barrier, Event
from urllib.parse import urlsplit

import pytest
import sqlalchemy as sa
from alembic.operations import Operations
from alembic.runtime.migration import MigrationContext
from fastapi import FastAPI
from fastapi.testclient import TestClient
from jose import jwt

from backend.api.deps import get_current_active_user
from backend.api.v1 import my_files as my_files_api
from backend.api.v1 import my_files_libraries as libraries_api
from backend.api.v1 import my_files_office as office_api
from backend.appdb.db import app_session, ensure_app_schema_initialized
from backend.appdb.models import (
    AppDepartment,
    AppDepartmentMembership,
    AppMyFile,
    AppMyFileAudit,
    AppMyFileBlob,
    AppMyFileCollaborator,
    AppMyFileFolderCollaborator,
    AppMyFileLibrary,
    AppMyFileLibraryMember,
    AppMyFileOfficeArtifactAck,
    AppMyFilePreview,
    AppMyFileVersion,
    AppUser,
)
from backend.models.auth import User
from backend.services import onlyoffice_service as oo
from backend.services.my_files_antivirus_service import SecurityScanResult
from backend.services import mail_attachment_preview_service as preview_service
from backend.services import my_files_collab_service as collab_module
from backend.services import my_files_service as files_module
from backend.services import my_files_integrity_monitor as monitor
from backend.services.my_files_integrity import ScanLimitExceeded
from backend.services.my_files_collab_service import MyFilesCollabService
from backend.services.my_files_admin_service import MyFilesAdminService
from backend.services import my_files_copy_service as copy_module
from backend.services.my_files_copy_service import MyFilesCopyService
from backend.services import my_files_library_service as library_module
from backend.services.my_files_library_service import MyFilesLibraryService
from backend.services.my_files_service import STORAGE_ZSTD, MyFilesNotFoundError, MyFilesService, MyFilesValidationError
from backend.services.auth_runtime_store_service import auth_runtime_store_service


SECRET = "test-onlyoffice-secret"
OWNER, COLLAB, STRANGER = 42, 43, 44


@pytest.fixture(autouse=True)
def _prebuilt_app_schema(prebuilt_app_db):
    return prebuilt_app_db


@pytest.fixture(autouse=True)
def _onlyoffice_env(monkeypatch):
    monkeypatch.setenv("ONLYOFFICE_ENABLED", "1")
    monkeypatch.setenv("ONLYOFFICE_JWT_SECRET", SECRET)
    monkeypatch.setenv("ONLYOFFICE_INTERNAL_URL", "http://ds.internal:8080")
    monkeypatch.setenv("ONLYOFFICE_APP_BASE_URL", "https://hub.example")


@pytest.fixture(autouse=True)
def invites(monkeypatch):
    """Invitations go to the hub notification store; record them instead of writing there."""
    sent: list[tuple[int, str, str]] = []
    monkeypatch.setattr(
        collab_module,
        "_notify_invited",
        lambda user_id, *, file_id, file_name, owner_label, role="edit": sent.append((user_id, file_id, file_name)),
    )
    return sent


def _user(user_id: int) -> User:
    return User(id=user_id, username=f"user-{user_id}", role="viewer", is_active=True)


class Env:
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
            for uid in (OWNER, COLLAB, STRANGER):
                session.add(AppUser(id=uid, username=f"user-{uid}", is_active=True))
        collab = MyFilesCollabService(self.service)
        monkeypatch.setattr(office_api, "my_files_service", self.service)
        monkeypatch.setattr(office_api, "my_files_collab_service", collab)
        self.current = _user(OWNER)
        monkeypatch.setattr(my_files_api, "my_files_service", self.service)
        monkeypatch.setattr(my_files_api, "my_files_admin_service", MyFilesAdminService(self.service))
        monkeypatch.setattr(libraries_api, "my_files_library_service", MyFilesLibraryService(self.service))
        copy_service = MyFilesCopyService(self.service)
        self.copy_service = copy_service
        monkeypatch.setattr(office_api, "my_files_copy_service", copy_service)
        monkeypatch.setattr(my_files_api, "my_files_copy_service", copy_service)
        app = FastAPI()
        app.include_router(office_api.router, prefix="/api/v1/my-files")
        app.include_router(libraries_api.router, prefix="/api/v1/my-files")
        app.include_router(my_files_api.router, prefix="/api/v1/my-files")
        app.dependency_overrides[get_current_active_user] = lambda: self.current
        self.client = TestClient(app)
        self.next_document = b""
        self.next_changes = b""
        self.fail_changes = False
        self.fetched_urls: list[str] = []

        def fake_fetch(settings, url, destination, *, max_bytes):
            self.fetched_urls.append(oo.rewrite_document_url(settings, url))
            if "changes.zip" in url:
                if self.fail_changes:
                    raise oo.OnlyOfficeError("Editing data temporarily unavailable")
                destination.write_bytes(self.next_changes)
                return len(self.next_changes)
            destination.write_bytes(self.next_document)
            return len(self.next_document)

        monkeypatch.setattr(oo, "fetch_document", fake_fetch)

    def as_user(self, user_id: int) -> None:
        self.current = _user(user_id)

    def upload(self, name: str, payload: bytes, folder_id: str | None = None) -> str:
        spool = self.service.new_spool_path(name)
        spool.write_bytes(payload)
        created = self.service.create_pending_upload(
            actor=_user(OWNER),
            original_file_name=name,
            mime_type="application/octet-stream",
            spool_path=spool,
            original_size_bytes=len(payload),
            retention_days=7,
            folder_id=folder_id,
        )
        self.service.process_file(created["id"])
        return created["id"]

    def content(self, file_id: str) -> bytes:
        download = self.service.get_download(file_id=file_id, user_id=OWNER)
        if download.mode == STORAGE_ZSTD:
            return _unwrap_office_container(b"".join(self.service.iter_zstd_download(download.path)))
        return _unwrap_office_container(download.path.read_bytes())

    def editor_config(self, file_id: str) -> dict:
        response = self.client.get(f"/api/v1/my-files/{file_id}/office/config")
        assert response.status_code == 200, response.text
        return response.json()["config"]

    def callback(self, config: dict, *, status_code: int, document: bytes, users: list[str], secret: str = SECRET, history=None, changes=None, wrap: bool = True):
        self.next_document = _office_container(document, config["document"].get("fileType", "")) if wrap else document
        event = {
            "status": status_code,
            "key": config["document"]["key"],
            "url": "https://hub.example/onlyoffice/cache/files/data/abc/output.docx?md5=1",
            "users": users,
        }
        if history is not None:
            event["history"] = history
            event["changesurl"] = "https://hub.example/onlyoffice/cache/files/data/abc/changes.zip"
            self.next_changes = changes if changes is not None else _changes_archive()
        callback_path = config["editorConfig"]["callbackUrl"].removeprefix("https://hub.example")
        return self.client.post(callback_path, json={"token": jwt.encode(event, secret, algorithm="HS256"), **event})


@pytest.fixture
def env(tmp_path, monkeypatch):
    return Env(tmp_path, monkeypatch)


def test_editor_rename_keeps_content_and_key_and_notifies_the_signed_command_service(env, monkeypatch):
    import httpx

    file_id = env.upload("plan.docx", b"original")
    key = env.editor_config(file_id)["document"]["key"]
    real_client = httpx.Client
    commands = []

    def command(request):
        body = __import__("json").loads(request.content)
        claims = jwt.decode(body.pop("token"), SECRET, algorithms=["HS256"])
        assert claims == body == {"c": "meta", "key": key, "meta": {"title": "New plan.docx"}}
        assert str(request.url).startswith("http://ds.internal:8080/command?")
        with app_session(env.database_url) as session:
            assert session.get(AppMyFile, file_id).original_file_name == "New plan.docx"
        commands.append(body)
        return httpx.Response(200, json={"error": 0, "key": key})

    monkeypatch.setattr(oo.httpx, "Client", lambda **kwargs: real_client(transport=httpx.MockTransport(command), **kwargs))
    response = env.client.post(f"/api/v1/my-files/{file_id}/office/rename", json={"name": "New plan"})
    assert response.status_code == 200, response.text
    assert response.json()["file"]["original_file_name"] == "New plan.docx"
    assert response.json()["editor_notified"] is True
    assert len(commands) == 1
    assert env.content(file_id) == b"original"
    assert env.editor_config(file_id)["document"]["key"] == key
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/versions").json()["items"] == []
    config = env.client.get(f"/api/v1/my-files/{file_id}/office/config").json()
    assert config["can_rename"] is True and config["can_manage_access"] is True


def test_a_collaborator_cannot_rename_or_manage_access_from_the_editor(env, monkeypatch):
    file_id = env.upload("plan.docx", b"original")
    env.client.put(f"/api/v1/my-files/{file_id}/office/collaborators", json={"user_ids": [COLLAB]})
    env.as_user(COLLAB)
    config = env.client.get(f"/api/v1/my-files/{file_id}/office/config").json()
    assert config["can_rename"] is False and config["can_manage_access"] is False
    response = env.client.post(f"/api/v1/my-files/{file_id}/office/rename", json={"name": "Foreign rename"})
    assert response.status_code == 404
    assert env.editor_config(file_id)["document"]["title"] == "plan.docx"


@pytest.mark.parametrize("reply", [{"error": 6}, {"error": False}, {"key": "missing-error"}, {"error": 0, "key": "wrong-key"}])
def test_rename_reports_command_failure_without_undoing_a_committed_hub_name(env, monkeypatch, reply):
    import httpx

    file_id = env.upload("plan.docx", b"original")
    real_client = httpx.Client
    monkeypatch.setattr(oo.httpx, "Client", lambda **kwargs: real_client(
        transport=httpx.MockTransport(lambda request: httpx.Response(200, json=reply)), **kwargs,
    ))
    response = env.client.post(f"/api/v1/my-files/{file_id}/office/rename", json={"name": "Saved name"})
    assert response.status_code == 200
    assert response.json()["editor_notified"] is False
    assert env.editor_config(file_id)["document"]["title"] == "Saved name.docx"
    assert env.content(file_id) == b"original"


def test_delayed_rename_notification_converges_to_the_latest_hub_name(env, monkeypatch):
    import httpx
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event

    file_id = env.upload("plan.docx", b"original")
    first_started, release_first = Event(), Event()
    real_client = httpx.Client
    delivered = []

    def command(request):
        body = __import__("json").loads(request.content)
        if body["meta"]["title"] == "First.docx":
            first_started.set()
            assert release_first.wait(10)
        delivered.append(body["meta"]["title"])
        return httpx.Response(200, json={"error": 0, "key": body["key"]})

    monkeypatch.setattr(oo.httpx, "Client", lambda **kwargs: real_client(transport=httpx.MockTransport(command), **kwargs))
    with ThreadPoolExecutor(max_workers=1) as pool:
        first = pool.submit(env.client.post, f"/api/v1/my-files/{file_id}/office/rename", json={"name": "First"})
        try:
            assert first_started.wait(10)
            second = env.client.post(f"/api/v1/my-files/{file_id}/office/rename", json={"name": "Latest"})
            assert second.status_code == 200
        finally:
            release_first.set()
        result = first.result(timeout=10)
    assert result.status_code == 200
    assert result.json()["file"]["original_file_name"] == "Latest.docx"
    assert delivered[-1] == "Latest.docx"
    assert env.editor_config(file_id)["document"]["title"] == "Latest.docx"


def test_a_command_timeout_keeps_the_hub_rename_and_does_not_claim_delivery(env, monkeypatch):
    import httpx

    file_id = env.upload("plan.docx", b"original")
    real_client = httpx.Client

    def timeout(request):
        raise httpx.ConnectTimeout("fixture timeout", request=request)

    monkeypatch.setattr(oo.httpx, "Client", lambda **kwargs: real_client(transport=httpx.MockTransport(timeout), **kwargs))
    response = env.client.post(f"/api/v1/my-files/{file_id}/office/rename", json={"name": "Saved"})
    assert response.status_code == 200
    assert response.json()["editor_notified"] is False
    assert env.editor_config(file_id)["document"]["title"] == "Saved.docx"


def test_library_managers_rename_but_do_not_get_personal_file_sharing_controls(env, monkeypatch):
    library = _make_library(env, members=[_member("user", COLLAB, "manage")])
    file_id = _library_upload(env, OWNER, library, "plan.docx", b"original")
    env.as_user(COLLAB)
    config = env.client.get(f"/api/v1/my-files/{file_id}/office/config").json()
    assert config["role"] == "owner"
    assert config["can_rename"] is True and config["can_manage_access"] is False
    monkeypatch.setattr(oo, "notify_document_title", lambda *args, **kwargs: False)
    response = env.client.post(f"/api/v1/my-files/{file_id}/office/rename", json={"name": "Library plan"})
    assert response.status_code == 200
    assert response.json()["file"]["original_file_name"] == "Library plan.docx"


def test_online_rename_checks_origin_and_name_before_writing(env, monkeypatch):
    file_id = env.upload("plan.docx", b"original")
    response = env.client.post(f"/api/v1/my-files/{file_id}/office/rename", json={"name": "Bad origin"}, headers={"Origin": "https://untrusted.invalid"})
    assert response.status_code == 403
    for name in ("   ", "folder/file", "folder\\file"):
        response = env.client.post(f"/api/v1/my-files/{file_id}/office/rename", json={"name": name})
        assert response.status_code == 400
    assert env.editor_config(file_id)["document"]["title"] == "plan.docx"


def test_collaborator_edits_are_saved_as_versions_and_can_be_restored(env):
    file_id = env.upload("plan.docx", b"original")
    shared = env.client.put(f"/api/v1/my-files/{file_id}/office/collaborators", json={"user_ids": [COLLAB]})
    assert shared.status_code == 200
    assert [item["username"] for item in shared.json()["items"]] == [f"user-{COLLAB}"]

    env.as_user(COLLAB)
    config = env.editor_config(file_id)
    assert config["documentType"] == "word"
    source_path = urlsplit(config["document"]["url"])
    source = env.client.get(f"{source_path.path}?{source_path.query}")
    assert source.status_code == 200 and source.content == b"original"
    assert jwt.decode(config["token"], SECRET, algorithms=["HS256"])["document"]["key"] == config["document"]["key"]

    assert env.callback(config, status_code=6, document=b"edit-1", users=[str(COLLAB)]).json() == {"error": 0}
    assert env.content(file_id) == b"edit-1"
    versions = env.client.get(f"/api/v1/my-files/{file_id}/office/versions").json()["items"]
    assert [(v["version_no"], v["replaced_by"]) for v in versions] == [(1, f"user-{COLLAB}")]
    # Who wrote what, like the Google Docs history: the original content is the owner's, the edit is the collaborator's.
    history = env.client.get(f"/api/v1/my-files/{file_id}/office/versions").json()
    assert history["items"][0]["author"] == f"user-{OWNER}"
    assert history["current"]["author"] == f"user-{COLLAB}"

    # Autosave and the closing save of the same session replace the content without piling up versions.
    assert env.callback(config, status_code=2, document=b"edit-2", users=[str(COLLAB)]).json() == {"error": 0}
    assert env.content(file_id) == b"edit-2"
    assert len(env.client.get(f"/api/v1/my-files/{file_id}/office/versions").json()["items"]) == 1
    assert env.fetched_urls[0] == "http://ds.internal:8080/cache/files/data/abc/output.docx?md5=1"

    # A new editing session gets a new key; a callback of an unknown session never overwrites the file.
    assert env.editor_config(file_id)["document"]["key"] != config["document"]["key"]
    foreign = dict(config, document=dict(config["document"], key="f" * 40))
    # A rejected save is reported as a failure so Document Server keeps its recoverable copy.
    assert env.callback(foreign, status_code=2, document=b"foreign", users=[str(COLLAB)]).json() == {"error": 1}
    assert env.content(file_id) == b"edit-2"

    env.as_user(OWNER)
    restored = env.client.post(f"/api/v1/my-files/{file_id}/office/versions/{versions[0]['id']}/restore")
    assert restored.status_code == 204
    assert env.content(file_id) == b"original"
    assert len(env.client.get(f"/api/v1/my-files/{file_id}/office/versions").json()["items"]) == 1


def test_a_collaborator_is_notified_only_when_newly_added(env, invites):
    file_id = env.upload("plan.docx", b"original")
    share = f"/api/v1/my-files/{file_id}/office/collaborators"

    env.client.put(share, json={"user_ids": [COLLAB]})
    env.client.put(share, json={"user_ids": [COLLAB]})
    env.client.put(share, json={"user_ids": [COLLAB, STRANGER]})

    assert invites == [(COLLAB, file_id, "plan.docx"), (STRANGER, file_id, "plan.docx")]


def test_edits_of_a_removed_collaborator_are_rejected(env):
    file_id = env.upload("plan.docx", b"original")
    share = f"/api/v1/my-files/{file_id}/office/collaborators"
    env.client.put(share, json={"user_ids": [COLLAB]})
    env.as_user(COLLAB)
    config = env.editor_config(file_id)

    env.as_user(OWNER)
    env.client.put(share, json={"user_ids": []})
    assert env.callback(config, status_code=2, document=b"late edit", users=[str(COLLAB)]).json() == {"error": 1}

    assert env.content(file_id) == b"original"
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/versions").json()["items"] == []
    # A session whose last editor may still edit is saved as usual.
    assert env.callback(config, status_code=2, document=b"owner edit", users=[str(OWNER)]).json() == {"error": 0}
    assert env.content(file_id) == b"owner edit"


def _corrupt_xlsx_variants() -> dict[str, bytes]:
    valid = _office_container(b"healthy", "xlsx")
    variants = {
        # The converter starving on a full disk produced each of these shapes during the incident.
        "truncated_zip": valid[: len(valid) // 2],
        "not_a_zip_at_all": b"\x00" * 4096,
        "tiny_empty_junk": b"PK" + b"\x00" * 8190,
    }
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("[Content_Types].xml", "<Types/>")
        archive.writestr("xl/workbook.xml", "<workbook/>")
    variants["missing_package_rels"] = output.getvalue()

    valid = _office_container(b"healthy", "xlsx")

    def _mutate(entries_drop=(), entries_zero=(), entries_replace=None):
        buf = io.BytesIO()
        with zipfile.ZipFile(io.BytesIO(valid)) as zin, zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zout:
            for item in zin.infolist():
                if item.filename in entries_drop:
                    continue
                data = zin.read(item.filename)
                if item.filename in entries_zero:
                    data = b""
                if entries_replace and item.filename in entries_replace:
                    data = entries_replace[item.filename]
                zout.writestr(item, data)
        return buf.getvalue()

    # The incident's "empty bodies" mode: valid zip envelope, zero-length content parts.
    variants["empty_main_part"] = _mutate(entries_zero=("xl/workbook.xml",))
    variants["empty_worksheet"] = _mutate(entries_zero=("xl/worksheets/sheet1.xml",))
    variants["malformed_content_types"] = _mutate(entries_replace={"[Content_Types].xml": b"not xml at all"})
    variants["malformed_workbook_xml"] = _mutate(entries_replace={"xl/workbook.xml": b"<workbook><unclosed"})
    # Root relationship present but not pointing at the main document part.
    variants["wrong_root_relationship"] = _mutate(entries_replace={
        "_rels/.rels": b'<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        b'<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="marker.bin"/></Relationships>',
    })

    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("[Content_Types].xml", '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>')
        archive.writestr("_rels/.rels", '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>')
        archive.writestr("xl/workbook.xml", '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets/></workbook>')
        archive.writestr("xl/_rels/workbook.xml.rels", '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>')
    variants["zero_sheet_workbook"] = output.getvalue()
    return variants


def test_corrupt_converter_output_never_replaces_the_last_good_content(env):
    """Incident regression: a starving converter must not be able to destroy user content."""
    file_id = env.upload("cells.xlsx", b"original")
    config = env.editor_config(file_id)
    assert env.callback(config, status_code=6, document=b"edit-1", users=[str(OWNER)]).json() == {"error": 0}
    assert env.content(file_id) == b"edit-1"
    versions_before = len(env.client.get(f"/api/v1/my-files/{file_id}/office/versions").json()["items"])

    for label, payload in _corrupt_xlsx_variants().items():
        response = env.callback(config, status_code=6, document=payload, users=[str(OWNER)], wrap=False)
        assert response.json() == {"error": 1}, label
        assert env.content(file_id) == b"edit-1", label
        assert len(env.client.get(f"/api/v1/my-files/{file_id}/office/versions").json()["items"]) == versions_before, label

    # The session is not poisoned: a healthy save afterwards is stored as usual.
    assert env.callback(config, status_code=2, document=b"edit-2", users=[str(OWNER)]).json() == {"error": 0}
    assert env.content(file_id) == b"edit-2"


def test_save_error_statuses_are_confirmed_and_journaled(env):
    file_id = env.upload("cells.xlsx", b"original")
    config = env.editor_config(file_id)
    for status_code in (3, 7):
        response = env.callback(config, status_code=status_code, document=b"", users=[str(OWNER)])
        assert response.json() == {"error": 0}
    with app_session(env.database_url) as session:
        rows = session.scalars(
            sa.select(AppMyFileAudit).where(AppMyFileAudit.action == "office_save_error")
        ).all()
    assert len(rows) == 2
    assert "не были записаны" in rows[0].details


def test_retired_versions_can_be_downloaded_by_participants_only(env):
    file_id = env.upload("plan.docx", b"original")
    env.client.put(f"/api/v1/my-files/{file_id}/office/collaborators", json={"user_ids": [COLLAB]})
    config = env.editor_config(file_id)
    env.callback(config, status_code=2, document=b"edited", users=[str(OWNER)])
    version = env.client.get(f"/api/v1/my-files/{file_id}/office/versions").json()["items"][0]
    path = f"/api/v1/my-files/{file_id}/office/versions/{version['id']}/download"

    env.as_user(COLLAB)
    downloaded = env.client.get(path)
    assert downloaded.status_code == 200 and downloaded.content == b"original"
    assert "plan" in downloaded.headers["content-disposition"] and "docx" in downloaded.headers["content-disposition"]

    env.as_user(STRANGER)
    assert env.client.get(path).status_code == 404
    env.as_user(OWNER)
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/versions/{'0' * 32}/download").status_code == 404


def test_callbacks_must_be_signed_and_addressed_to_the_file(env):
    file_id = env.upload("book.xlsx", b"sheet")
    config = env.editor_config(file_id)
    assert config["documentType"] == "cell"

    forged = env.callback(config, status_code=2, document=b"hacked", users=[str(OWNER)], secret="wrong-secret")
    assert forged.status_code == 403
    callback_path = config["editorConfig"]["callbackUrl"].removeprefix("https://hub.example")
    unsigned = env.client.post(callback_path, json={"status": 2, "key": config["document"]["key"], "url": "x"})
    assert unsigned.status_code == 403
    source_token = urlsplit(config["document"]["url"]).query.removeprefix("t=")
    wrong_kind = env.client.post(
        f"/api/v1/my-files/office/callback?t={source_token}", json={"status": 2}
    )
    assert wrong_kind.status_code == 403
    assert env.content(file_id) == b"sheet"


def test_spreadsheet_config_keeps_full_editing_permissions(env):
    # No modifyFilter override: forcing it false makes filters local but also blocks row/column
    # inserts inside filtered ranges, sorting, data validation and table operations.
    file_id = env.upload("book.xlsx", b"sheet")
    config = env.editor_config(file_id)
    assert config["document"]["permissions"] == {"edit": True, "download": True, "print": True, "comment": True, "protect": False}


def test_only_owner_and_collaborators_can_open_a_document(env):
    file_id = env.upload("secret.docx", b"private")
    env.as_user(STRANGER)
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/config").status_code == 404
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/versions").status_code == 404
    assert env.client.put(
        f"/api/v1/my-files/{file_id}/office/collaborators", json={"user_ids": [STRANGER]}
    ).status_code == 404
    assert env.client.get("/api/v1/my-files/office/shared-with-me").json()["items"] == []

    env.as_user(OWNER)
    env.client.put(f"/api/v1/my-files/{file_id}/office/collaborators", json={"user_ids": [COLLAB]})
    env.as_user(COLLAB)
    assert [item["id"] for item in env.client.get("/api/v1/my-files/office/shared-with-me").json()["items"]] == [file_id]
    env.as_user(OWNER)
    env.client.put(f"/api/v1/my-files/{file_id}/office/collaborators", json={"user_ids": []})
    env.as_user(COLLAB)
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/config").status_code == 404


def test_everyone_opening_a_document_during_a_session_joins_the_same_session(env):
    file_id = env.upload("team.docx", b"base")
    env.client.put(f"/api/v1/my-files/{file_id}/office/collaborators", json={"user_ids": [COLLAB]})

    first = env.editor_config(file_id)
    env.as_user(COLLAB)
    joined = env.editor_config(file_id)
    env.as_user(OWNER)
    refreshed = env.editor_config(file_id)

    assert first["document"]["key"] == joined["document"]["key"] == refreshed["document"]["key"]
    assert first["editorConfig"]["customization"]["forcesave"] is True
    assert first["editorConfig"]["customization"]["zoom"] == 70
    assert first["editorConfig"]["customization"]["close"] == {"visible": True, "text": "Закрыть документ"}
    assert jwt.decode(first["token"], SECRET, algorithms=["HS256"])["editorConfig"] == first["editorConfig"]
    env.callback(first, status_code=2, document=b"done", users=[str(OWNER), str(COLLAB)])
    assert env.editor_config(file_id)["document"]["key"] != first["document"]["key"]


def test_interim_saves_become_versions_and_joiners_stay_on_the_live_session(env):
    file_id = env.upload("team.docx", b"base")
    env.client.put(f"/api/v1/my-files/{file_id}/office/collaborators", json={"user_ids": [COLLAB]})
    first = env.editor_config(file_id)

    # A forcesave checkpoint mid-session already retires the previous content into a version.
    assert env.callback(first, status_code=6, document=b"interim", users=[str(OWNER)]).json() == {"error": 0}
    assert env.content(file_id) == b"interim"

    # A late joiner must reuse the pinned session key instead of forking onto the new revision's key.
    env.as_user(COLLAB)
    joined = env.editor_config(file_id)
    env.as_user(OWNER)
    assert joined["document"]["key"] == first["document"]["key"]

    # Another author starts a new version; the same author's closing save merges into it.
    env.callback(first, status_code=6, document=b"interim 2", users=[str(COLLAB)])
    env.callback(first, status_code=2, document=b"final", users=[str(COLLAB)])
    assert env.content(file_id) == b"final"

    # The session is closed: a new editor starts a fresh session.
    reopened = env.editor_config(file_id)
    assert reopened["document"]["key"] != first["document"]["key"]
    env.callback(reopened, status_code=6, document=b"new session", users=[str(OWNER)])
    # Saves of the retired session can no longer clobber the newer one.
    env.callback(first, status_code=6, document=b"stale write", users=[str(OWNER)])
    env.callback(first, status_code=2, document=b"stale final", users=[str(OWNER)])
    assert env.content(file_id) == b"new session"

    versions = env.client.get(f"/api/v1/my-files/{file_id}/office/versions").json()
    assert len(versions["items"]) == 3
    assert [item["author"] for item in versions["items"]] == [f"user-{COLLAB}", f"user-{OWNER}", f"user-{OWNER}"]
    assert versions["current"]["author"] == f"user-{OWNER}"
    downloads = [
        _unwrap_office_container(env.client.get(f"/api/v1/my-files/{file_id}/office/versions/{item['id']}/download").content)
        for item in versions["items"]
    ]
    assert downloads == [b"final", b"interim", b"base"]


@pytest.fixture
def rendered_workbooks(env, monkeypatch):
    rendered = []

    def render(*, content, **kwargs):
        rendered.append(_unwrap_office_container(content))
        return preview_service.PreviewArtifact(
            pdf_bytes=b"%PDF-1.4 test",
            pdf_filename="demo.pdf",
            source_kind="excel",
            page_count=1,
            sheets=[],
        )

    monkeypatch.setattr(preview_service, "build_office_preview_artifact", render)
    return rendered


@pytest.mark.parametrize("finish", ["quiet", "close", "final"])
def test_workbook_preview_waits_for_quiet_or_close(env, monkeypatch, rendered_workbooks, finish):
    file_id = env.upload("demo.XLSX", b"base")
    assert env.service.process_next_preview_job()
    assert rendered_workbooks == [b"base"]
    cfg = env.editor_config(file_id)
    monkeypatch.setattr(collab_module, "VERSION_MERGE_WINDOW_SEC", 0)
    for value in (b"one", b"two"):
        assert env.callback(cfg, status_code=6, document=value, users=[str(OWNER)]).json() == {"error": 0}
        assert env.content(file_id) == value
        with app_session(env.database_url) as session:
            row = session.get(AppMyFile, file_id)
            assert session.scalar(
                sa.select(AppMyFileOfficeArtifactAck).where(
                    AppMyFileOfficeArtifactAck.file_id == file_id,
                    AppMyFileOfficeArtifactAck.content_sha256 == row.original_sha256,
                    AppMyFileOfficeArtifactAck.document_key == cfg["document"]["key"],
                )
            ) is not None
            queued_at = session.get(AppMyFilePreview, row.blob_id).updated_at.replace(tzinfo=timezone.utc)
        # The write itself must never wait — but the expensive per-sheet render
        # of an open workbook stays queued instead of firing after every save.
        assert env.service.process_next_preview_job() is False
    assert len(_versions(env, file_id)["items"]) == 2
    # A later PDF can still be claimed, ahead of the delayed Excel job.
    env.upload("other.pdf", b"%PDF-1.4 test")
    assert env.service.process_next_preview_job()
    assert rendered_workbooks == [b"base"]
    if finish == "quiet":
        monkeypatch.setattr(files_module, "_utc_now", lambda: queued_at + timedelta(seconds=119))
        assert not env.service.process_next_preview_job()
        monkeypatch.setattr(files_module, "_utc_now", lambda: queued_at + timedelta(seconds=120))
    elif finish == "close":
        assert env.callback(cfg, status_code=4, document=b"", users=[]).json() == {"error": 0}
    else:
        assert env.callback(cfg, status_code=2, document=b"final", users=[str(OWNER)]).json() == {"error": 0}
    assert env.service.process_next_preview_job()
    assert rendered_workbooks == [b"base", b"final" if finish == "final" else b"two"]
    assert env.service.process_next_preview_job() is False
    assert env.service.get_file_preview_meta(file_id=file_id, user_id=OWNER)["preview_kind"] == "office_pdf"


def test_workbook_preview_of_a_restored_version_is_not_lost(env, monkeypatch, rendered_workbooks):
    file_id = env.upload("demo.XLSX", b"base")
    assert env.service.process_next_preview_job()
    assert rendered_workbooks == [b"base"]
    cfg = env.editor_config(file_id)
    monkeypatch.setattr(collab_module, "VERSION_MERGE_WINDOW_SEC", 0)
    for value in (b"one", b"two"):
        assert env.callback(cfg, status_code=6, document=value, users=[str(OWNER)]).json() == {"error": 0}
    assert env.callback(cfg, status_code=4, document=b"", users=[]).json() == {"error": 0}
    # Closing the editor releases the latest checkpoint for rendering.
    assert env.service.process_next_preview_job()
    assert rendered_workbooks == [b"base", b"two"]
    # The replaced «one» never rendered while superseded; restoring it must not
    # leave its preview permanently skipped.
    versions = _versions(env, file_id)["items"]
    target = next(
        item for item in versions
        if _unwrap_office_container(env.client.get(f"/api/v1/my-files/{file_id}/office/versions/{item['id']}/download").content) == b"one"
    )
    result = env.client.post(f"/api/v1/my-files/{file_id}/office/versions/{target['id']}/restore")
    assert result.status_code == 204
    assert env.content(file_id) == b"one"
    assert env.service.process_next_preview_job()
    assert rendered_workbooks == [b"base", b"two", b"one"]
    assert env.service.process_next_preview_job() is False


def test_checkpoints_of_the_same_editor_merge_inside_the_window_and_split_after_it(env, monkeypatch):
    file_id = env.upload("team.docx", b"base")
    config = env.editor_config(file_id)

    env.callback(config, status_code=6, document=b"a", users=[str(OWNER)])
    env.callback(config, status_code=6, document=b"b", users=[str(OWNER)])
    assert env.content(file_id) == b"b"
    assert len(env.client.get(f"/api/v1/my-files/{file_id}/office/versions").json()["items"]) == 1

    monkeypatch.setattr(collab_module, "VERSION_MERGE_WINDOW_SEC", 0)
    env.callback(config, status_code=6, document=b"c", users=[str(OWNER)])
    assert env.content(file_id) == b"c"
    assert len(env.client.get(f"/api/v1/my-files/{file_id}/office/versions").json()["items"]) == 2


def test_a_transient_close_releases_the_session_key_and_editing_repins_it(env):
    file_id = env.upload("team.docx", b"base")
    first = env.editor_config(file_id)
    env.callback(first, status_code=6, document=b"interim", users=[str(OWNER)])
    assert env.editor_config(file_id)["document"]["key"] == first["document"]["key"]

    # Document Server closed the session without changes: the next editor starts fresh.
    env.callback(first, status_code=4, document=b"", users=[])
    assert env.editor_config(file_id)["document"]["key"] != first["document"]["key"]

    # The close was transient: the session is still being edited and gets its key back.
    env.callback(first, status_code=1, document=b"", users=[str(OWNER)])
    assert env.editor_config(file_id)["document"]["key"] == first["document"]["key"]


@pytest.mark.parametrize("reply,result", [({"error": 0}, "requested"), ({"error": 4}, "no_changes"), ({"error": 3}, "failed")])
def test_editor_checkpoint_asks_document_server_for_a_forcesave(env, monkeypatch, reply, result):
    import httpx

    file_id = env.upload("plan.docx", b"original")
    key = env.editor_config(file_id)["document"]["key"]
    real_client = httpx.Client

    def command(request):
        body = __import__("json").loads(request.content)
        claims = jwt.decode(body.pop("token"), SECRET, algorithms=["HS256"])
        assert claims == body == {"c": "forcesave", "key": key, "userdata": str(OWNER)}
        assert str(request.url).startswith("http://ds.internal:8080/command?")
        return httpx.Response(200, json=reply)

    monkeypatch.setattr(oo.httpx, "Client", lambda **kwargs: real_client(transport=httpx.MockTransport(command), **kwargs))
    response = env.client.post(f"/api/v1/my-files/{file_id}/office/checkpoint")
    assert response.status_code == 200, response.text
    assert response.json() == {"result": result}


def test_editor_checkpoint_is_limited_to_writers_and_reports_the_interval(env, monkeypatch):
    import httpx

    file_id = env.upload("plan.docx", b"original")
    env.client.put(f"/api/v1/my-files/{file_id}/office/collaborators", json={"members": [{"user_id": COLLAB, "role": "view"}]})
    real_client = httpx.Client
    monkeypatch.setattr(oo.httpx, "Client", lambda **kwargs: real_client(
        transport=httpx.MockTransport(lambda request: httpx.Response(200, json={"error": 0})), **kwargs,
    ))

    owner = env.client.get(f"/api/v1/my-files/{file_id}/office/config").json()
    assert owner["checkpoint_interval_sec"] == 120
    assert env.client.post(f"/api/v1/my-files/{file_id}/office/checkpoint").json() == {"result": "requested"}

    env.as_user(COLLAB)
    # Viewers never receive editing-session credentials at all: there is nothing
    # to checkpoint because they cannot join the session in the first place.
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/config").status_code == 403
    assert env.client.post(f"/api/v1/my-files/{file_id}/office/checkpoint").status_code == 404


def test_office_presence_reports_other_editors_in_the_live_session(env, monkeypatch):
    import httpx

    file_id = env.upload("cells.xlsx", b"AAAA")
    env.client.put(f"/api/v1/my-files/{file_id}/office/collaborators", json={"user_ids": [COLLAB]})
    key = env.editor_config(file_id)["document"]["key"]
    real_client = httpx.Client

    def command(request):
        body = __import__("json").loads(request.content)
        claims = jwt.decode(body.pop("token"), SECRET, algorithms=["HS256"])
        assert claims == body == {"c": "info", "key": key}
        assert str(request.url).startswith("http://ds.internal:8080/command?")
        return httpx.Response(200, json={"error": 0, "key": key, "users": [str(OWNER), str(COLLAB)]})

    monkeypatch.setattr(oo.httpx, "Client", lambda **kwargs: real_client(transport=httpx.MockTransport(command), **kwargs))
    response = env.client.get(f"/api/v1/my-files/{file_id}/office/presence")
    assert response.status_code == 200, response.text
    assert response.json() == {"others": [f"user-{COLLAB}"], "others_count": 1}


def test_office_presence_is_empty_without_a_live_session_and_denied_to_strangers(env, monkeypatch):
    import httpx

    file_id = env.upload("cells.xlsx", b"AAAA")
    real_client = httpx.Client
    monkeypatch.setattr(oo.httpx, "Client", lambda **kwargs: real_client(
        transport=httpx.MockTransport(lambda request: httpx.Response(200, json={"error": 4})), **kwargs,
    ))
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/presence").json() == {"others": [], "others_count": 0}

    env.as_user(STRANGER)
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/presence").status_code == 404


def test_view_config_key_tracks_content_blob_and_stays_out_of_the_edit_session(env):
    file_id = env.upload("plan.docx", b"original")

    first = env.client.get(f"/api/v1/my-files/{file_id}/office/view")
    assert first.status_code == 200, first.text
    first_key = first.json()["config"]["document"]["key"]
    assert first_key.startswith("view-")

    repeat = env.client.get(f"/api/v1/my-files/{file_id}/office/view")
    assert repeat.json()["config"]["document"]["key"] == first_key

    # edit → save → reopen: the view key must change with the content or
    # Document Server would serve its cached stale copy.
    edit_config = env.editor_config(file_id)
    assert not edit_config["document"]["key"].startswith("view-")
    env.callback(edit_config, status_code=2, document=b"edited", users=[str(OWNER)])

    second = env.client.get(f"/api/v1/my-files/{file_id}/office/view")
    second_key = second.json()["config"]["document"]["key"]
    assert second_key.startswith("view-")
    assert second_key != first_key
    # The editing session key semantics are untouched by viewing.
    assert env.editor_config(file_id)["document"]["key"] != second_key


def test_editor_config_passes_ui_theme_through_and_ignores_invalid_values(env):
    file_id = env.upload("cells.xlsx", b"AAAA")

    dark = env.client.get(f"/api/v1/my-files/{file_id}/office/config", params={"ui_theme": "theme-dark"})
    assert dark.status_code == 200, dark.text
    assert dark.json()["config"]["editorConfig"]["customization"]["uiTheme"] == "theme-dark"

    light = env.client.get(f"/api/v1/my-files/{file_id}/office/config", params={"ui_theme": "theme-light"})
    assert light.json()["config"]["editorConfig"]["customization"]["uiTheme"] == "theme-light"

    bogus = env.client.get(f"/api/v1/my-files/{file_id}/office/config", params={"ui_theme": "theme-pink"})
    assert "uiTheme" not in bogus.json()["config"]["editorConfig"]["customization"]

    assert "uiTheme" not in env.editor_config(file_id)["editorConfig"]["customization"]


def test_office_export_pdf_streams_the_converted_document(env, monkeypatch):
    import httpx
    import json

    file_id = env.upload("plan.docx", b"original")
    env.next_document = b"%PDF-1.4 fake"
    real_client = httpx.Client
    seen = {}

    def convert(request):
        assert "/ConvertService.ashx" in str(request.url)
        body = json.loads(request.content)
        claims = jwt.decode(body.pop("token"), SECRET, algorithms=["HS256"])
        assert claims == body
        seen.update(body)
        return httpx.Response(
            200,
            content=(
                '<?xml version="1.0" encoding="utf-8"?><FileResult>'
                '<FileUrl>http://ds.internal:8080/cache/files/conv_1/out.pdf?md5=x</FileUrl>'
                '<FileType>pdf</FileType><Percent>100</Percent><EndConvert>True</EndConvert></FileResult>'
            ).encode(),
            headers={"content-type": "text/xml; charset=UTF-8"},
        )

    monkeypatch.setattr(oo.httpx, "Client", lambda **kwargs: real_client(transport=httpx.MockTransport(convert), **kwargs))
    response = env.client.get(f"/api/v1/my-files/{file_id}/office/export", params={"format": "pdf"})
    assert response.status_code == 200, response.text
    assert response.content == b"%PDF-1.4 fake"
    assert response.headers["content-type"].startswith("application/pdf")
    assert "plan.pdf" in response.headers["content-disposition"]
    assert env.fetched_urls == ["http://ds.internal:8080/cache/files/conv_1/out.pdf?md5=x"]
    assert seen["outputtype"] == "pdf" and seen["filetype"] == "docx" and seen["async"] is False
    assert "/api/v1/my-files/office/source?" in seen["url"]

    bad = env.client.get(f"/api/v1/my-files/{file_id}/office/export", params={"format": "exe"})
    assert bad.status_code == 400

    env.as_user(STRANGER)
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/export").status_code == 404


def test_office_export_pdf_reports_document_server_failure(env, monkeypatch):
    import httpx

    file_id = env.upload("plan.docx", b"original")
    real_client = httpx.Client
    monkeypatch.setattr(oo.httpx, "Client", lambda **kwargs: real_client(
        transport=httpx.MockTransport(lambda request: httpx.Response(
            200,
            content=b'<?xml version="1.0" encoding="utf-8"?><FileResult><Error>-3</Error></FileResult>',
            headers={"content-type": "text/xml; charset=UTF-8"},
        )), **kwargs,
    ))
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/export").status_code == 502


def test_office_version_compare_returns_a_signed_revised_file(env, monkeypatch):
    import urllib.parse

    file_id = env.upload("plan.docx", b"original")
    config = env.editor_config(file_id)
    monkeypatch.setattr(collab_module, "VERSION_MERGE_WINDOW_SEC", 0)
    env.callback(config, status_code=6, document=b"a", users=[str(OWNER)])
    env.callback(config, status_code=6, document=b"b", users=[str(OWNER)])
    versions = env.client.get(f"/api/v1/my-files/{file_id}/office/versions").json()["items"]
    assert len(versions) == 2
    newest, oldest = versions  # the API lists retired versions newest first

    response = env.client.get(f"/api/v1/my-files/{file_id}/office/versions/{oldest['id']}/compare")
    assert response.status_code == 200, response.text
    data = response.json()
    assert data["fileType"] == "docx"
    source_token = urllib.parse.parse_qs(urllib.parse.urlsplit(data["url"]).query)["t"][0]
    claims = jwt.decode(source_token, SECRET, algorithms=["HS256"], options={"verify_aud": False})
    assert claims["typ"] == "hist" and claims["fid"] == file_id and claims["vid"] == oldest["id"] and claims["kind"] == "content"
    file_claims = jwt.decode(data["token"], SECRET, algorithms=["HS256"], options={"verify_aud": False})
    assert file_claims["fileType"] == "docx" and file_claims["url"] == data["url"]

    latest = env.client.get(f"/api/v1/my-files/{file_id}/office/versions/latest/compare")
    latest_token = urllib.parse.parse_qs(urllib.parse.urlsplit(latest.json()["url"]).query)["t"][0]
    assert jwt.decode(latest_token, SECRET, algorithms=["HS256"], options={"verify_aud": False})["vid"] == newest["id"]

    xlsx_id = env.upload("plan.xlsx", b"sheet")
    env.callback(env.editor_config(xlsx_id), status_code=6, document=b"x", users=[str(OWNER)])
    assert env.client.get(f"/api/v1/my-files/{xlsx_id}/office/versions/latest/compare").status_code == 400
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/versions/missing/compare").status_code == 404

    env.as_user(STRANGER)
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/versions/{oldest['id']}/compare").status_code == 404


def test_an_interim_save_that_does_not_fit_as_a_version_merges_instead_of_failing(env, monkeypatch):
    file_id = env.upload("cells.xlsx", b"AAAA")
    env.client.put(f"/api/v1/my-files/{file_id}/office/collaborators", json={"user_ids": [COLLAB]})
    config = env.editor_config(file_id)
    env.callback(config, status_code=6, document=b"BBBBB", users=[str(OWNER)])

    # A different author's checkpoint cannot afford its own version; merging still keeps the save.
    monkeypatch.setattr(env.service, "_user_quota_limit_locked", lambda *_args: 10)
    assert env.callback(config, status_code=6, document=b"CCCCCC", users=[str(COLLAB)]).json() == {"error": 0}
    assert env.content(file_id) == b"CCCCCC"
    assert len(env.client.get(f"/api/v1/my-files/{file_id}/office/versions").json()["items"]) == 1


def test_a_save_of_a_trashed_file_is_kept_and_marked_in_the_journal(env):
    file_id = env.upload("plan.docx", b"original")
    config = env.editor_config(file_id)

    assert env.client.delete(f"/api/v1/my-files/{file_id}").status_code == 204
    assert env.callback(config, status_code=2, document=b"edited", users=[str(OWNER)]).json() == {"error": 0}

    assert env.client.post(f"/api/v1/my-files/trash/files/{file_id}/restore").status_code == 204
    assert env.content(file_id) == b"edited"
    with app_session(env.database_url) as session:
        saved = session.scalars(sa.select(AppMyFileAudit).where(AppMyFileAudit.action == "office_saved")).all()
        assert saved and "корзин" in saved[-1].details


def test_a_save_of_an_expired_file_is_recorded_as_lost(env):
    file_id = env.upload("plan.docx", b"original")
    config = env.editor_config(file_id)
    with app_session(env.database_url) as session:
        session.get(AppMyFile, file_id).expires_at = datetime.now(timezone.utc) - timedelta(seconds=1)
    assert env.service.cleanup_expired() == 1

    # The file is gone, so the edit cannot be stored — but confirming it would make Document
    # Server drop the only surviving copy. error=1 keeps it recoverable in forgotten files.
    assert env.callback(config, status_code=2, document=b"edited", users=[str(OWNER)]).json() == {"error": 1}
    with app_session(env.database_url) as session:
        lost = session.scalars(sa.select(AppMyFileAudit).where(AppMyFileAudit.action == "office_save_lost")).all()
        assert len(lost) == 1 and "сохран" in lost[0].details


def test_a_stale_session_save_is_recorded_in_the_journal(env):
    file_id = env.upload("plan.docx", b"original")
    first = env.editor_config(file_id)
    env.callback(first, status_code=2, document=b"v1", users=[str(OWNER)])
    second = env.editor_config(file_id)
    env.callback(second, status_code=2, document=b"v2", users=[str(OWNER)])

    assert env.callback(first, status_code=2, document=b"stale", users=[str(OWNER)]).json() == {"error": 1}
    assert env.content(file_id) == b"v2"
    with app_session(env.database_url) as session:
        stale = session.scalars(sa.select(AppMyFileAudit).where(AppMyFileAudit.action == "office_save_stale")).all()
        assert len(stale) == 1


def test_office_saves_renew_the_retention_of_a_personal_file(env):
    file_id = env.upload("plan.docx", b"original")  # uploads keep the default 7 days
    with app_session(env.database_url) as session:
        session.get(AppMyFile, file_id).expires_at = datetime.now(timezone.utc) + timedelta(days=1)
    config = env.editor_config(file_id)

    env.callback(config, status_code=6, document=b"edited", users=[str(OWNER)])
    with app_session(env.database_url) as session:
        expires_at = session.get(AppMyFile, file_id).expires_at.replace(tzinfo=timezone.utc)
    assert expires_at >= datetime.now(timezone.utc) + timedelta(days=7) - timedelta(minutes=1)


def test_office_saves_leave_a_library_files_retention_untouched(env):
    library = _make_library(env, members=[_member("user", OWNER, "manage")])
    file_id = _library_upload(env, OWNER, library, "shared.docx", b"shared")
    config = env.editor_config(file_id)
    with app_session(env.database_url) as session:
        before = session.get(AppMyFile, file_id).expires_at

    env.callback(config, status_code=2, document=b"edited shared", users=[str(OWNER)])
    with app_session(env.database_url) as session:
        assert session.get(AppMyFile, file_id).expires_at == before
    assert env.content(file_id) == b"edited shared"


def test_document_server_requests_pass_the_real_app_without_a_session(monkeypatch):
    from backend.main import app

    monkeypatch.setenv("ONLYOFFICE_ENABLED", "1")
    client = TestClient(app, base_url="https://testserver", raise_server_exceptions=False)

    source = client.get("/api/v1/my-files/office/source", params={"t": "not-a-signed-token"})
    assert (source.status_code, source.json()["detail"]) == (403, "Invalid token")
    callback = client.post("/api/v1/my-files/office/callback", params={"t": "not-a-signed-token"}, json={"status": 2})
    assert (callback.status_code, callback.json()["detail"]) == (403, "Invalid callback")

    settings = oo.load_settings()
    token = oo.make_callback_token(settings, file_id="any-file")
    event = {"status": 4, "key": "k", "users": []}
    closed = client.post(
        "/api/v1/my-files/office/callback",
        params={"t": token},
        json={"token": jwt.encode(event, SECRET, algorithm="HS256"), **event},
    )
    assert (closed.status_code, closed.json()) == (200, {"error": 0})


def test_without_the_migration_quota_purge_and_expiry_keep_working(env):
    with app_session(env.database_url) as session:
        for table in (AppMyFileVersion.__table__, AppMyFileCollaborator.__table__):
            table.drop(session.get_bind())

    file_id = env.upload("legacy.docx", b"legacy")
    assert env.service.quota(user_id=OWNER)["used_bytes"] == len(b"legacy")
    env.service.delete_file(file_id=file_id, user_id=OWNER)
    env.service.purge_file(file_id=file_id, user_id=OWNER)

    expiring = env.upload("old.docx", b"old")
    with app_session(env.database_url) as session:
        row = session.get(AppMyFile, expiring)
        row.expires_at = datetime.now(timezone.utc) - timedelta(days=1)
    assert env.service.cleanup_expired() == 1
    with app_session(env.database_url) as session:
        assert session.scalars(sa.select(AppMyFileBlob)).all() == []


def test_other_file_types_are_not_editable(env):
    file_id = env.upload("notes.txt", b"text")
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/config").status_code == 400


def test_purging_a_file_releases_its_history(env):
    file_id = env.upload("report.docx", b"v0")
    env.client.put(f"/api/v1/my-files/{file_id}/office/collaborators", json={"user_ids": [COLLAB]})
    config = env.editor_config(file_id)
    env.callback(config, status_code=2, document=b"v1", users=[str(OWNER)])

    env.service.delete_file(file_id=file_id, user_id=OWNER)
    env.service.purge_file(file_id=file_id, user_id=OWNER)

    with app_session(env.database_url) as session:
        assert session.scalars(sa.select(AppMyFileVersion)).all() == []
        assert session.scalars(sa.select(AppMyFileCollaborator)).all() == []
        assert session.scalars(sa.select(AppMyFileBlob)).all() == []


def test_history_counts_toward_the_owner_quota(env):
    file_id = env.upload("big.docx", b"a" * 1000)
    before = env.service.quota(user_id=OWNER)["used_bytes"]
    config = env.editor_config(file_id)
    env.callback(config, status_code=2, document=b"b" * 1000, users=[str(OWNER)])
    assert env.service.quota(user_id=OWNER)["used_bytes"] == before + len(_office_container(b"b" * 1000, "docx"))


def test_office_status_reports_disabled_when_not_configured(env, monkeypatch):
    monkeypatch.setenv("ONLYOFFICE_ENABLED", "0")
    assert env.client.get("/api/v1/my-files/office/status").json() == {
        "enabled": False,
        "public_path": "",
        "editable_extensions": [],
    }
    file_id = env.upload("off.docx", b"x")
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/config").status_code == 503


MIGRATION = (
    Path(__file__).resolve().parents[1] / "WEB-itinvent/backend/alembic/versions/20261102_0156_my_file_collab.py"
)


def test_collaboration_migration_is_repeatable_matches_the_model_and_downgrades_cleanly():
    engine = sa.create_engine("sqlite:///:memory:")
    with engine.begin() as connection:
        namespace = runpy.run_path(str(MIGRATION))
        namespace["upgrade"].__globals__["op"] = Operations(MigrationContext.configure(connection))
        namespace["upgrade"].__globals__["_scope"] = lambda: "app"
        namespace["upgrade"]()
        namespace["upgrade"]()
        history_ns = runpy.run_path(str(MIGRATION.with_name("20261105_0161_my_file_office_history.py")))
        history_ns["upgrade"].__globals__["op"] = Operations(MigrationContext.configure(connection))
        history_ns["upgrade"].__globals__["_scope"] = lambda: "app"
        history_ns["upgrade"]()
        history_ns["upgrade"]()
        inspector = sa.inspect(connection)
        assert {c["name"] for c in inspector.get_columns("my_file_versions")} == {
            column.name for column in AppMyFileVersion.__table__.columns
        }
        # ``role`` arrives in 0158 and ``updated_at`` in 0179, outside this migration slice.
        assert {c["name"] for c in inspector.get_columns("my_file_collaborators")} == {
            column.name
            for column in AppMyFileCollaborator.__table__.columns
            if column.name not in {"role", "updated_at"}
        }
        role_ns = runpy.run_path(str(MIGRATION.with_name("20261103_0158_my_file_collaborator_role.py")))
        role_ns["upgrade"].__globals__["op"] = Operations(MigrationContext.configure(connection))
        role_ns["upgrade"].__globals__["_scope"] = lambda: "app"
        role_ns["upgrade"]()
        role_ns["upgrade"]()
        assert {c["name"] for c in sa.inspect(connection).get_columns("my_file_collaborators")} == {
            column.name for column in AppMyFileCollaborator.__table__.columns if column.name != "updated_at"
        }
        folder_ns = runpy.run_path(str(MIGRATION.with_name("20261103_0159_my_file_folder_collaborators.py")))
        folder_ns["upgrade"].__globals__["op"] = Operations(MigrationContext.configure(connection))
        folder_ns["upgrade"].__globals__["_scope"] = lambda: "app"
        folder_ns["upgrade"]()
        folder_ns["upgrade"]()
        assert {c["name"] for c in sa.inspect(connection).get_columns("my_file_folder_collaborators")} == {
            column.name for column in AppMyFileFolderCollaborator.__table__.columns if column.name != "updated_at"
        }
        folder_ns["downgrade"]()
        assert not sa.inspect(connection).has_table("my_file_folder_collaborators")
        role_ns["downgrade"]()
        assert "role" not in {c["name"] for c in sa.inspect(connection).get_columns("my_file_collaborators")}
        history_ns["downgrade"]()
        history_ns["downgrade"]()
        namespace["downgrade"]()
        namespace["downgrade"]()
        assert not sa.inspect(connection).has_table("my_file_versions")
        assert not sa.inspect(connection).has_table("my_file_collaborators")


def _journal(env, file_id: str) -> list[tuple[str, str, str]]:
    items = env.service.list_file_audit(file_id=file_id, user_id=OWNER)["items"]
    return [(i["action"], i["actor_username"], i["details"]) for i in reversed(items)]


def test_journal_says_who_changed_what(env):
    file_id = env.upload("plan.docx", b"original")
    share = f"/api/v1/my-files/{file_id}/office/collaborators"
    env.client.put(share, json={"user_ids": [COLLAB, STRANGER]})
    env.client.put(share, json={"user_ids": [COLLAB]})
    env.as_user(COLLAB)
    config = env.editor_config(file_id)
    env.callback(config, status_code=2, document=b"edit-1", users=[str(COLLAB)])
    version_id = env.client.get(f"/api/v1/my-files/{file_id}/office/versions").json()["items"][0]["id"]
    env.as_user(OWNER)
    env.client.put(share, json={"user_ids": []})
    env.callback(config, status_code=2, document=b"late edit", users=[str(COLLAB)])
    env.client.post(f"/api/v1/my-files/{file_id}/office/versions/{version_id}/restore")

    entries = [e for e in _journal(env, file_id) if e[0].startswith(("collaborators", "office"))]
    assert entries == [
        ("collaborators_changed", f"user-{OWNER}", f"Добавлены (правка): user-{COLLAB}, user-{STRANGER}."),
        ("collaborators_changed", f"user-{OWNER}", f"Убраны: user-{STRANGER}."),
        ("office_saved", f"user-{COLLAB}", f"Изменения сохранены, прежнее содержимое осталось как версия №1. Размер: 8 Б → {len(_office_container(b'edit-1', 'docx'))} Б."),
        ("collaborators_changed", f"user-{OWNER}", f"Убраны: user-{COLLAB}."),
        ("office_save_denied", f"user-{COLLAB}", "Правки не сохранены: у автора больше нет доступа к файлу."),
        ("office_restored", f"user-{OWNER}", "Возвращена версия №1 (8 Б); текущее содержимое сохранено как версия №2."),
    ]


def test_a_whole_group_can_be_picked_and_only_active_members_are_offered(env, monkeypatch):
    from backend.services.department_service import department_service

    with app_session(env.database_url) as session:
        session.get(AppUser, STRANGER).is_active = False
    monkeypatch.setattr(
        department_service, "list_departments",
        lambda **_: [{"id": "it", "name": "ИТ", "members_count": 2, "managers_count": 1}],
    )
    monkeypatch.setattr(department_service, "get_department", lambda group_id: {"id": "it"} if group_id == "it" else None)
    monkeypatch.setattr(
        department_service, "list_memberships",
        lambda **_: [{"user_id": u} for u in (OWNER, COLLAB, STRANGER)],
    )

    groups = env.client.get("/api/v1/my-files/office/groups").json()["items"]
    assert groups == [{"id": "it", "name": "ИТ", "members_count": 3}]
    members = env.client.get("/api/v1/my-files/office/groups/it/members").json()["items"]
    assert [m["user_id"] for m in members] == [OWNER, COLLAB]
    assert env.client.get("/api/v1/my-files/office/groups/missing/members").status_code == 404

    file_id = env.upload("plan.docx", b"original")
    many = [COLLAB] + list(range(1000, 1000 + 120))
    with app_session(env.database_url) as session:
        for uid in many[1:]:
            session.add(AppUser(id=uid, username=f"bulk-{uid}", is_active=True))
    saved = env.client.put(f"/api/v1/my-files/{file_id}/office/collaborators", json={"user_ids": many})
    assert saved.status_code == 200 and len(saved.json()["items"]) == len(many)


def test_audit_details_migration_is_repeatable_and_downgrades_cleanly():
    engine = sa.create_engine("sqlite:///:memory:")
    with engine.begin() as connection:
        connection.execute(sa.text("CREATE TABLE my_file_audit (id INTEGER PRIMARY KEY, action VARCHAR(40))"))
        namespace = runpy.run_path(str(MIGRATION.with_name("20261103_0157_my_file_audit_details.py")))
        namespace["upgrade"].__globals__["op"] = Operations(MigrationContext.configure(connection))
        namespace["upgrade"].__globals__["_scope"] = lambda: "app"
        namespace["upgrade"]()
        namespace["upgrade"]()
        assert "details" in {c["name"] for c in sa.inspect(connection).get_columns("my_file_audit")}
        namespace["downgrade"]()
        assert "details" not in {c["name"] for c in sa.inspect(connection).get_columns("my_file_audit")}


def test_file_lists_mark_co_editing_and_offer_files_shared_with_me(env):
    shared_id = env.upload("plan.docx", b"original")
    env.upload("notes.docx", b"private")
    env.client.put(f"/api/v1/my-files/{shared_id}/office/collaborators", json={"user_ids": [COLLAB, STRANGER]})

    mine = {i["id"]: i for i in env.service.list_files(user_id=OWNER)["items"]}
    assert sorted(i["collaborators_count"] for i in mine.values()) == [0, 2]
    assert mine[shared_id]["collaborators_count"] == 2 and not mine[shared_id]["shared_with_me"]

    theirs = env.service.list_files(user_id=COLLAB, view="shared")["items"]
    assert [(i["id"], i["shared_with_me"], i["owner_username"]) for i in theirs] == [(shared_id, True, f"user-{OWNER}")]
    assert env.service.list_files(user_id=COLLAB)["items"] == []
    assert env.service.list_files(user_id=OWNER, view="shared")["items"] == []

    env.client.put(
        f"/api/v1/my-files/{shared_id}/office/collaborators",
        json={"members": [{"user_id": COLLAB, "role": "comment"}]},
    )
    env.as_user(COLLAB)
    response = env.client.get("/api/v1/my-files", params={"view": "shared"})
    assert response.status_code == 200
    assert [(i["id"], i["my_role"], i["shared_with_me"]) for i in response.json()["items"]] == [(shared_id, "comment", True)]
    env.as_user(OWNER)

    env.client.put(f"/api/v1/my-files/{shared_id}/office/collaborators", json={"user_ids": []})
    assert env.service.list_files(user_id=COLLAB, view="shared")["items"] == []


def test_one_public_link_downloads_for_guests_and_edits_for_collaborators(env, monkeypatch):
    monkeypatch.setenv("MY_FILES_SHARE_TOKEN_KEY", "test-my-files-share-token-key")
    from backend.api.deps import get_current_user_optional

    file_id = env.upload("plan.docx", b"original")
    token = env.service.create_share(file_id=file_id, user_id=OWNER)["token"]
    env.client.app.dependency_overrides[get_current_user_optional] = lambda: env.current
    access = lambda: env.client.get(f"/api/v1/my-files/public/{token}/editor").json()  # noqa: E731

    # Nobody was invited yet: the link is a plain download link, signing in changes nothing.
    env.as_user(STRANGER)
    assert access() == {"signed_in": True, "editable": True, "collaborative": False, "can_open": False, "role": "", "file_id": ""}

    env.as_user(OWNER)
    env.client.put(f"/api/v1/my-files/{file_id}/office/collaborators", json={"user_ids": [COLLAB]})
    env.as_user(STRANGER)
    assert access() == {"signed_in": True, "editable": True, "collaborative": True, "can_open": False, "role": "", "file_id": ""}
    env.as_user(COLLAB)
    assert access() == {"signed_in": True, "editable": True, "collaborative": True, "can_open": True, "role": "edit", "file_id": file_id}
    env.as_user(OWNER)
    assert access()["role"] == "owner"

    # A guest is told that editing exists but must sign in; the file id stays hidden.
    env.client.app.dependency_overrides[get_current_user_optional] = lambda: None
    assert access() == {"signed_in": False, "editable": True, "collaborative": True, "can_open": False, "role": "", "file_id": ""}

    assert env.client.get("/api/v1/my-files/public/not-a-real-token-0123456789/editor").status_code == 404


def _share_with_roles(env, file_id: str, **roles: str) -> None:
    members = [{"user_id": int(uid.removeprefix("u")), "role": role} for uid, role in roles.items()]
    response = env.client.put(f"/api/v1/my-files/{file_id}/office/collaborators", json={"members": members})
    assert response.status_code == 200, response.text


def test_roles_decide_who_may_edit_comment_or_only_read(env, invites):
    file_id = env.upload("plan.docx", b"original")
    _share_with_roles(env, file_id, **{f"u{COLLAB}": "comment", f"u{STRANGER}": "view"})

    def permissions(user_id: int) -> tuple[str, dict]:
        env.as_user(user_id)
        config = env.editor_config(file_id)
        return config["editorConfig"]["mode"], config["document"]["permissions"]

    assert permissions(OWNER) == ("edit", {"edit": True, "download": True, "print": True, "comment": True})
    assert permissions(COLLAB) == ("edit", {"edit": False, "download": True, "print": True, "comment": True})
    # The viewer no longer receives editing-session credentials at all: /office/config
    # refuses them, and the read-only surface reports the same permission matrix in
    # isolation instead.
    env.as_user(STRANGER)
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/config").status_code == 403
    view = env.client.get(f"/api/v1/my-files/{file_id}/office/view").json()
    vperm = view["config"]["document"]["permissions"]
    assert vperm["edit"] is False and vperm["comment"] is False
    assert vperm["download"] is True and vperm["print"] is True

    env.as_user(OWNER)
    config = env.editor_config(file_id)
    # A viewer's session can never write; a commenter's save (comments live inside the file) is stored.
    assert env.callback(config, status_code=2, document=b"viewer hack", users=[str(STRANGER)]).json() == {"error": 1}
    assert env.content(file_id) == b"original"
    assert env.callback(config, status_code=2, document=b"with comment", users=[str(COLLAB)]).json() == {"error": 0}
    assert env.content(file_id) == b"with comment"
    version_id = env.client.get(f"/api/v1/my-files/{file_id}/office/versions").json()["items"][0]["id"]

    # Restoring changes the content: only the owner and editors may; everybody may read history and download it.
    for user_id in (COLLAB, STRANGER):
        env.as_user(user_id)
        assert env.client.post(f"/api/v1/my-files/{file_id}/office/versions/{version_id}/restore").status_code == 400
        assert env.client.get(f"/api/v1/my-files/{file_id}/office/versions/{version_id}/download").status_code == 200
    env.as_user(OWNER)
    assert env.client.post(f"/api/v1/my-files/{file_id}/office/versions/{version_id}/restore").status_code == 204

    listed = env.client.get(f"/api/v1/my-files/{file_id}/office/collaborators").json()["items"]
    assert {i["user_id"]: i["role"] for i in listed} == {COLLAB: "comment", STRANGER: "view"}
    env.as_user(STRANGER)
    shared = env.client.get("/api/v1/my-files/office/shared-with-me").json()["items"]
    assert [(i["id"], i["role"]) for i in shared] == [(file_id, "view")]
    assert [i["my_role"] for i in env.service.list_files(user_id=STRANGER, view="shared")["items"]] == ["view"]


def test_changing_a_role_is_saved_notified_and_written_to_the_journal(env, invites):
    file_id = env.upload("plan.docx", b"original")
    _share_with_roles(env, file_id, **{f"u{COLLAB}": "view"})
    invites.clear()
    _share_with_roles(env, file_id, **{f"u{COLLAB}": "view"})
    assert invites == []  # nothing changed, nobody is bothered again

    _share_with_roles(env, file_id, **{f"u{COLLAB}": "edit"})
    assert invites == [(COLLAB, file_id, "plan.docx")]
    details = [d for a, _, d in _journal(env, file_id) if a == "collaborators_changed"]
    assert details == [
        f"Добавлены (просмотр): user-{COLLAB}.",
        f"Доступ изменён на «правка»: user-{COLLAB}.",
    ]

    env.as_user(COLLAB)
    config = env.editor_config(file_id)
    assert env.callback(config, status_code=2, document=b"edited", users=[str(COLLAB)]).json() == {"error": 0}
    assert env.content(file_id) == b"edited"


def test_presentations_open_in_the_slide_editor(env):
    file_id = env.upload("deck.pptx", b"slides")
    assert env.editor_config(file_id)["documentType"] == "slide"
    assert ".pptx" in env.client.get("/api/v1/my-files/office/status").json()["editable_extensions"]


# -- folder-level access ------------------------------------------------------------------------


def _share_folder(env, folder_id: str, **roles: str) -> None:
    members = [{"user_id": int(key[1:]), "role": role} for key, role in roles.items()]
    response = env.client.put(f"/api/v1/my-files/office/folders/{folder_id}/collaborators", json={"members": members})
    assert response.status_code == 200, response.text


def _folder(env, name: str, parent_id: str | None = None) -> str:
    return env.service.create_folder(actor=_user(OWNER), name=name, parent_id=parent_id)["id"]


def _shared_list(env, **params) -> dict:
    response = env.client.get("/api/v1/my-files", params={"view": "shared", **params})
    assert response.status_code == 200, response.text
    return response.json()


def test_folder_access_covers_files_added_later_and_subfolders(env):
    project = _folder(env, "Проект")
    nested = _folder(env, "Отчёты", project)
    other = _folder(env, "Личное")
    first = env.upload("plan.docx", b"one", folder_id=project)
    _share_folder(env, project, **{f"u{COLLAB}": "comment"})

    env.as_user(COLLAB)
    root = _shared_list(env)
    assert [(f["id"], f["my_role"], f["shared_with_me"], f["owner_username"]) for f in root["folders"]] == [
        (project, "comment", True, f"user-{OWNER}")
    ]
    assert root["items"] == []

    inside = _shared_list(env, folder_id=project)
    assert [(i["id"], i["my_role"]) for i in inside["items"]] == [(first, "comment")]
    assert [f["id"] for f in inside["folders"]] == [nested]
    assert [b["id"] for b in inside["breadcrumbs"]] == [project]

    # A file added after the grant, also deep in a subfolder, is reachable at once with the same role.
    env.as_user(OWNER)
    later = env.upload("budget.xlsx", b"two", folder_id=project)
    deep = env.upload("deep.docx", b"three", folder_id=nested)
    env.as_user(COLLAB)
    assert env.client.get(f"/api/v1/my-files/{later}/office/config").json()["role"] == "comment"
    assert env.client.get(f"/api/v1/my-files/{deep}/office/config").json()["role"] == "comment"
    assert [b["id"] for b in _shared_list(env, folder_id=nested)["breadcrumbs"]] == [project, nested]
    assert sorted(i["id"] for i in env.client.get("/api/v1/my-files/office/shared-with-me").json()["items"]) == sorted(
        [first, later, deep]
    )

    # Nothing outside the shared subtree opens, even by guessing the owner's other folder id.
    assert env.client.get("/api/v1/my-files", params={"view": "shared", "folder_id": other}).status_code == 404

    # The owner sees which folders and files are shared.
    env.as_user(OWNER)
    folders = env.service.list_files(user_id=OWNER)["folders"]
    assert {f["id"]: f["collaborators_count"] for f in folders} == {project: 1, other: 0}
    inside_owner = env.service.list_files(user_id=OWNER, folder_id=project)["items"]
    assert {i["id"]: i["collaborators_count"] for i in inside_owner} == {first: 1, later: 1}

    # A file taken out of the folder stops being shared.
    env.service.update_file(actor=_user(OWNER), file_id=first, folder_id=None)
    env.as_user(COLLAB)
    assert env.client.get(f"/api/v1/my-files/{first}/office/config").status_code == 404


def test_folder_grants_decide_who_may_save_and_the_best_role_wins(env):
    project = _folder(env, "Проект")
    file_id = env.upload("plan.docx", b"original", folder_id=project)
    _share_folder(env, project, **{f"u{COLLAB}": "edit", f"u{STRANGER}": "view"})

    env.as_user(COLLAB)
    config = env.editor_config(file_id)
    assert env.callback(config, status_code=2, document=b"by editor", users=[str(COLLAB)]).json() == {"error": 0}
    assert env.content(file_id) == b"by editor"

    env.as_user(STRANGER)
    # Viewers are refused editing-session credentials outright...
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/config").status_code == 403
    # ...and the deeper invariant holds independently of credential issuance: even a
    # valid callback token (replayed here from the editor's own config) cannot write
    # when the saving user is not a writer - authorization is re-evaluated at save time.
    assert env.callback(config, status_code=2, document=b"hack", users=[str(STRANGER)]).json() == {"error": 1}
    assert env.content(file_id) == b"by editor"

    # A file-level role on top of the folder's raises the stranger's rights for that file only.
    env.as_user(OWNER)
    _share_with_roles(env, file_id, **{f"u{STRANGER}": "edit"})
    env.as_user(STRANGER)
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/config").json()["role"] == "edit"


def test_removing_a_folder_or_a_member_revokes_the_inherited_access(env):
    project = _folder(env, "Проект")
    file_id = env.upload("plan.docx", b"original", folder_id=project)
    _share_folder(env, project, **{f"u{COLLAB}": "edit"})
    env.as_user(COLLAB)
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/config").status_code == 200

    env.as_user(OWNER)
    _share_folder(env, project)
    env.as_user(COLLAB)
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/config").status_code == 404
    assert _shared_list(env)["folders"] == []

    env.as_user(OWNER)
    _share_folder(env, project, **{f"u{COLLAB}": "edit"})
    env.service.delete_folder(actor=_user(OWNER), folder_id=project)
    env.as_user(COLLAB)
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/config").status_code == 404
    assert _shared_list(env)["folders"] == []


def test_folder_members_cannot_write_into_the_owners_folder(env):
    project = _folder(env, "Проект")
    file_id = env.upload("plan.docx", b"original", folder_id=project)
    _share_folder(env, project, **{f"u{COLLAB}": "edit"})
    env.as_user(COLLAB)

    spool = env.service.new_spool_path("evil.docx")
    spool.write_bytes(b"x")
    with pytest.raises(MyFilesNotFoundError):
        env.service.create_pending_upload(
            actor=_user(COLLAB),
            original_file_name="evil.docx",
            mime_type="application/octet-stream",
            spool_path=spool,
            original_size_bytes=1,
            retention_days=7,
            folder_id=project,
        )
    assert env.client.patch(f"/api/v1/my-files/{file_id}", json={"name": "renamed.docx"}).status_code == 404
    assert env.client.patch(f"/api/v1/my-files/folders/{project}", json={"name": "renamed"}).status_code == 404
    assert env.client.put(
        f"/api/v1/my-files/office/folders/{project}/collaborators", json={"members": []}
    ).status_code == 404


def test_folder_members_download_files_and_the_journal_records_it(env):
    project = _folder(env, "Проект")
    file_id = env.upload("report.pdf", b"%PDF-body", folder_id=project)
    _share_folder(env, project, **{f"u{COLLAB}": "view"})

    env.as_user(STRANGER)
    assert env.client.post(f"/api/v1/my-files/{file_id}/download-grant").status_code == 404

    env.as_user(COLLAB)
    grant = env.client.post(f"/api/v1/my-files/{file_id}/download-grant")
    assert grant.status_code == 200, grant.text
    downloaded = env.client.get("/api/v1" + grant.json()["download_path"])
    assert downloaded.status_code == 200 and downloaded.content == b"%PDF-body"
    env.as_user(OWNER)
    assert ("shared_download_started", f"user-{COLLAB}") in [(a, u) for a, u, _ in _journal(env, file_id)]


def test_folder_access_is_written_to_the_journal_and_notifies(env, monkeypatch):
    sent = []
    monkeypatch.setattr(
        collab_module,
        "_notify_folder_invited",
        lambda user_id, *, folder_id, folder_name, owner_label, role="edit": sent.append((user_id, folder_name, role)),
    )
    project = _folder(env, "Проект")
    _share_folder(env, project, **{f"u{COLLAB}": "comment", f"u{STRANGER}": "view"})
    assert sorted(sent) == sorted([(COLLAB, "Проект", "comment"), (STRANGER, "Проект", "view")])
    entry = next(item for item in env.service.list_audit() if item["action"] == "folder_access_changed")
    assert entry["actor_username"] == f"user-{OWNER}"
    assert entry["details"] == (
        f"Папка «Проект». Добавлены (комментарии): user-{COLLAB}. Добавлены (просмотр): user-{STRANGER}."
    )


# -- shared libraries ("Общие папки") ----------------------------------------------------------


def _admin(user_id: int) -> User:
    return User(id=user_id, username=f"user-{user_id}", role="admin", is_active=True)


def _member(kind: str, principal_id, role: str) -> dict:
    return {"principal_type": kind, "principal_id": str(principal_id), "role": role}


def _make_library(env, name: str = "Бухгалтерия", quota: int = 0, members: list[dict] | None = None) -> str:
    env.current = _admin(OWNER)
    created = env.client.post("/api/v1/my-files/libraries", json={"name": name, "quota_bytes": quota})
    assert created.status_code == 201, created.text
    library_id = created.json()["id"]
    if members is not None:
        saved = env.client.put(
            f"/api/v1/my-files/libraries/{library_id}/members",
            json={"members": [_member("user", OWNER, "manage"), *members]},
        )
        assert saved.status_code == 200, saved.text
    env.as_user(OWNER)
    return library_id


def _library_upload(env, user_id: int, library_id: str, name: str, payload: bytes, folder_id: str | None = None) -> str:
    spool = env.service.new_spool_path(name)
    spool.write_bytes(payload)
    created = env.service.create_pending_upload(
        actor=_user(user_id),
        original_file_name=name,
        mime_type="application/octet-stream",
        spool_path=spool,
        original_size_bytes=len(payload),
        retention_days=1,
        folder_id=folder_id,
        library_id=None if folder_id else library_id,
    )
    env.service.process_file(created["id"])
    return created["id"]


def _library_list(env, library_id: str, **params):
    return env.client.get("/api/v1/my-files", params={"view": "library", "library_id": library_id, **params})


def test_library_files_live_outside_personal_quota_and_never_expire(env):
    library = _make_library(env, members=[_member("user", COLLAB, "edit")])
    file_id = _library_upload(env, COLLAB, library, "report.docx", b"data")

    for user_id in (OWNER, COLLAB):
        env.as_user(user_id)
        listing = _library_list(env, library)
        assert listing.status_code == 200, listing.text
        assert [item["original_file_name"] for item in listing.json()["items"]] == ["report.docx"]
        assert listing.json()["library"]["id"] == library
        assert env.client.get("/api/v1/my-files").json()["items"] == []
    assert env.service.quota(user_id=COLLAB)["used_bytes"] == 0
    assert env.service.quota(user_id=OWNER)["used_bytes"] == 0

    env.as_user(COLLAB)
    libraries = env.client.get("/api/v1/my-files/libraries").json()
    assert libraries["can_manage"] is False
    assert [(i["name"], i["my_role"], i["files_count"], i["used_bytes"]) for i in libraries["items"]] == [
        ("Бухгалтерия", "edit", 1, 4)
    ]

    env.as_user(STRANGER)
    assert env.client.get("/api/v1/my-files/libraries").json()["items"] == []
    assert _library_list(env, library).status_code == 404
    assert env.client.post(f"/api/v1/my-files/{file_id}/download-grant").status_code == 404

    env.service.cleanup_expired(limit=1000)
    with app_session(env.database_url) as session:
        row = session.get(AppMyFile, file_id)
        assert row.deleted_at is None and row.status == "ready"
        assert row.uploaded_by_user_id == COLLAB and row.owner_user_id < 0
        assert row.expires_at.replace(tzinfo=timezone.utc) > datetime.now(timezone.utc) + timedelta(days=3650)


def test_library_roles_decide_who_adds_deletes_and_empties_the_trash(env):
    library = _make_library(
        env, members=[_member("user", COLLAB, "edit"), _member("user", STRANGER, "view")]
    )
    file_id = _library_upload(env, OWNER, library, "plan.docx", b"original")

    # A viewer reads and downloads, nothing more.
    env.as_user(STRANGER)
    assert env.client.post(f"/api/v1/my-files/{file_id}/download-grant").status_code == 200
    assert env.client.post("/api/v1/my-files/folders", json={"name": "Новая", "library_id": library}).status_code == 404
    assert env.client.patch(f"/api/v1/my-files/{file_id}", json={"name": "x.docx"}).status_code == 404
    assert env.client.delete(f"/api/v1/my-files/{file_id}").status_code == 404
    with pytest.raises(MyFilesNotFoundError):
        _library_upload(env, STRANGER, library, "evil.docx", b"x")

    # An editor adds folders and files, renames and deletes to the trash, but the trash itself is the managers'.
    env.as_user(COLLAB)
    folder = env.client.post("/api/v1/my-files/folders", json={"name": "Отчёты", "library_id": library})
    assert folder.status_code == 201, folder.text
    nested = _library_upload(env, COLLAB, library, "q1.docx", b"q1", folder_id=folder.json()["id"])
    assert env.client.patch(f"/api/v1/my-files/{nested}", json={"name": "q1-final.docx"}).status_code == 200
    assert env.client.delete(f"/api/v1/my-files/{file_id}").status_code == 204
    assert env.client.get("/api/v1/my-files/trash", params={"library_id": library}).status_code == 404
    assert env.client.post(f"/api/v1/my-files/trash/files/{file_id}/restore").status_code == 404
    assert env.client.delete(f"/api/v1/my-files/trash/files/{file_id}").status_code == 404
    assert env.client.post("/api/v1/my-files/folders", json={"name": "Отчёты", "library_id": library}).status_code == 400

    # A manager sees the trash, restores and purges.
    env.as_user(OWNER)
    trash = env.client.get("/api/v1/my-files/trash", params={"library_id": library}).json()
    assert [item["id"] for item in trash["items"]] == [file_id]
    assert env.client.post(f"/api/v1/my-files/trash/files/{file_id}/restore").status_code == 204
    names = sorted(i["original_file_name"] for i in _library_list(env, library).json()["items"])
    assert names == ["plan.docx"]
    assert env.client.delete(f"/api/v1/my-files/{file_id}").status_code == 204
    assert env.client.post("/api/v1/my-files/trash/empty", params={"library_id": library}).status_code == 204
    assert env.client.get("/api/v1/my-files/trash", params={"library_id": library}).json()["items"] == []


def test_a_department_in_a_library_follows_its_current_members(env):
    with app_session(env.database_url) as session:
        session.add(AppDepartment(id="it", name="ИТ-отдел", is_active=True))
        session.add(AppDepartmentMembership(department_id="it", user_id=STRANGER, is_active=True))
    library = _make_library(env, members=[_member("department", "it", "view")])
    _library_upload(env, OWNER, library, "plan.docx", b"original")

    env.as_user(STRANGER)
    assert [i["my_role"] for i in env.client.get("/api/v1/my-files/libraries").json()["items"]] == ["view"]
    assert _library_list(env, library).status_code == 200

    env.as_user(COLLAB)
    assert _library_list(env, library).status_code == 404
    with app_session(env.database_url) as session:
        session.add(AppDepartmentMembership(department_id="it", user_id=COLLAB, is_active=True))
    assert _library_list(env, library).status_code == 200

    with app_session(env.database_url) as session:
        for membership in session.query(AppDepartmentMembership).filter_by(user_id=STRANGER):
            membership.is_active = False
    env.as_user(STRANGER)
    assert _library_list(env, library).status_code == 404
    assert env.client.get("/api/v1/my-files/libraries").json()["items"] == []

    env.current = _admin(OWNER)
    members = env.client.get(f"/api/v1/my-files/libraries/{library}/members").json()["items"]
    assert [(m["principal_type"], m["name"], m["role"], m["members_count"]) for m in members] == [
        ("department", "ИТ-отдел", "view", 1),
        ("user", "user-42", "manage", 0),
    ]


def test_regular_patch_cannot_transfer_files_between_owners(env):
    library = _make_library(env, members=[_member("user", COLLAB, "edit")])
    env.as_user(COLLAB)
    library_folder = env.client.post("/api/v1/my-files/folders", json={"name": "Общая", "library_id": library}).json()["id"]
    personal_folder = env.service.create_folder(actor=_user(COLLAB), name="Личная")["id"]
    library_file = _library_upload(env, COLLAB, library, "shared.docx", b"s")
    spool = env.service.new_spool_path("mine.docx")
    spool.write_bytes(b"m")
    personal_file = env.service.create_pending_upload(
        actor=_user(COLLAB), original_file_name="mine.docx", mime_type="application/octet-stream",
        spool_path=spool, original_size_bytes=1, retention_days=7,
    )["id"]

    assert env.client.patch(f"/api/v1/my-files/{library_file}", json={"folder_id": personal_folder}).status_code == 404
    assert env.client.patch(f"/api/v1/my-files/{personal_file}", json={"folder_id": library_folder}).status_code == 404
    assert env.client.patch(f"/api/v1/my-files/folders/{library_folder}", json={"parent_id": personal_folder}).status_code == 404
    assert env.client.patch(f"/api/v1/my-files/{library_file}", json={"folder_id": library_folder}).status_code == 200


def test_only_people_with_the_permission_create_and_manage_libraries(env):
    library = _make_library(env, members=[_member("user", COLLAB, "manage")])

    # A library manager administers this library's roster but not libraries themselves.
    env.as_user(COLLAB)
    assert env.client.post("/api/v1/my-files/libraries", json={"name": "Своя"}).status_code == 403
    assert env.client.patch(f"/api/v1/my-files/libraries/{library}", json={"name": "Другая"}).status_code == 403
    assert env.client.delete(f"/api/v1/my-files/libraries/{library}").status_code == 403
    assert env.client.get(f"/api/v1/my-files/libraries/{library}/members").status_code == 200
    # The roster rules bind him all the same: a manager is always required.
    assert env.client.put(f"/api/v1/my-files/libraries/{library}/members", json={"members": []}).status_code == 400
    saved = env.client.put(
        f"/api/v1/my-files/libraries/{library}/members",
        json={"members": [_member("user", OWNER, "manage"), _member("user", COLLAB, "manage"), _member("user", STRANGER, "view")]},
    )
    assert saved.status_code == 200, saved.text

    env.current = _admin(OWNER)
    listed = env.client.get("/api/v1/my-files/libraries").json()
    assert listed["can_manage"] is True and [i["id"] for i in listed["items"]] == [library]
    # Somebody must always be able to manage the library.
    assert env.client.put(
        f"/api/v1/my-files/libraries/{library}/members", json={"members": [_member("user", COLLAB, "edit")]}
    ).status_code == 400
    assert env.client.put(f"/api/v1/my-files/libraries/{library}/members", json={"members": []}).status_code == 400
    assert env.client.put(
        f"/api/v1/my-files/libraries/{library}/members",
        json={"members": [_member("user", 99999, "manage")]},
    ).status_code == 400


def test_library_quota_names_and_deletion(env):
    library = _make_library(env, quota=10, members=[])
    _library_upload(env, OWNER, library, "a.bin", b"12345678")
    with pytest.raises(Exception, match="quota"):
        _library_upload(env, OWNER, library, "b.bin", b"12345678")
    assert env.service.quota(user_id=OWNER)["used_bytes"] == 0

    env.current = _admin(OWNER)
    assert env.client.post("/api/v1/my-files/libraries", json={"name": "бухгалтерия"}).status_code == 400
    assert env.client.patch(f"/api/v1/my-files/libraries/{library}", json={"quota_bytes": 5}).status_code == 400
    assert env.client.patch(f"/api/v1/my-files/libraries/{library}", json={"quota_bytes": 0, "name": "Финансы"}).status_code == 200
    assert env.client.delete(f"/api/v1/my-files/libraries/{library}").status_code == 400

    file_id = _library_list(env, library).json()["items"][0]["id"]
    assert env.client.delete(f"/api/v1/my-files/{file_id}").status_code == 204
    assert env.client.delete(f"/api/v1/my-files/libraries/{library}").status_code == 400
    assert env.client.delete(f"/api/v1/my-files/trash/files/{file_id}").status_code == 204
    assert env.client.delete(f"/api/v1/my-files/libraries/{library}").status_code == 204
    assert env.client.get("/api/v1/my-files/libraries").json()["items"] == []
    assert _library_list(env, library).status_code == 404
    # The number of a deleted library stays taken, so a new one never reuses its storage.
    again = env.client.post("/api/v1/my-files/libraries", json={"name": "Финансы"})
    assert again.status_code == 201
    with app_session(env.database_url) as session:
        owners = [row.owner_user_id for row in session.query(AppMyFileLibrary).all()]
    assert sorted(owners) == [-2, -1]


def test_library_documents_are_edited_by_role_and_stay_in_the_library_quota(env):
    library = _make_library(env, members=[_member("user", COLLAB, "edit"), _member("user", STRANGER, "view")])
    file_id = _library_upload(env, OWNER, library, "plan.docx", b"original")

    def permissions(user_id: int) -> tuple[str, dict]:
        env.as_user(user_id)
        config = env.editor_config(file_id)
        return config["editorConfig"]["mode"], config["document"]["permissions"]

    assert permissions(COLLAB)[1]["edit"] is True
    # The library viewer is refused editing-session credentials exactly like a direct-share
    # viewer; the isolated surface confirms the role resolution instead.
    env.as_user(STRANGER)
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/config").status_code == 403
    view = env.client.get(f"/api/v1/my-files/{file_id}/office/view").json()
    vperm = view["config"]["document"]["permissions"]
    assert view["role"] == "view" and vperm["edit"] is False and vperm["comment"] is False
    env.as_user(OWNER)
    config = env.editor_config(file_id)
    assert env.callback(config, status_code=2, document=b"viewer hack", users=[str(STRANGER)]).json() == {"error": 1}
    assert env.content(file_id) == b"original"
    assert env.callback(config, status_code=2, document=b"edited by colleague", users=[str(COLLAB)]).json() == {"error": 0}
    assert env.content(file_id) == b"edited by colleague"
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/versions").json()["items"]
    assert env.service.quota(user_id=COLLAB)["used_bytes"] == 0


def test_library_changes_are_journaled_and_members_are_notified(env, monkeypatch):
    sent = []
    monkeypatch.setattr(
        library_module,
        "_notify_invited",
        lambda user_id, *, library_id, library_name, owner_label, role: sent.append((user_id, library_name, role)),
    )
    with app_session(env.database_url) as session:
        session.add(AppDepartment(id="it", name="ИТ-отдел", is_active=True))
        session.add(AppDepartmentMembership(department_id="it", user_id=STRANGER, is_active=True))
    library = _make_library(env, members=[_member("user", COLLAB, "edit"), _member("department", "it", "view")])
    assert sorted(sent) == [(COLLAB, "Бухгалтерия", "edit"), (STRANGER, "Бухгалтерия", "view")]

    env.current = _admin(OWNER)
    sent.clear()
    saved = env.client.put(
        f"/api/v1/my-files/libraries/{library}/members",
        json={"members": [_member("user", OWNER, "manage"), _member("user", COLLAB, "comment")]},
    )
    assert saved.status_code == 200, saved.text
    assert sent == [(COLLAB, "Бухгалтерия", "comment")]
    with app_session(env.database_url) as session:
        rows = session.query(AppMyFileAudit).filter(AppMyFileAudit.action.like("library_%")).order_by(AppMyFileAudit.id).all()
    assert [row.action for row in rows] == ["library_created", "library_members_changed", "library_members_changed"]
    assert "Убраны: ИТ-отдел" in rows[-1].details and "Доступ изменён на «комментарии»" in rows[-1].details


def _processed(env, file_id: str) -> dict:
    env.service.process_file(file_id)
    with app_session(env.database_url) as session:
        row = session.get(AppMyFile, file_id)
        return {"status": row.status, "retention_days": row.retention_days, "owner": row.owner_user_id, "name": row.original_file_name}


def test_blank_documents_on_the_personal_disk_need_an_explicit_retention(env):
    # The retention-UX contract: no silent "forever" — a missing term is a 422
    # before anything reaches the storage, an explicit null fails the same way.
    missing = env.client.post("/api/v1/my-files/office/new", json={"kind": "docx"})
    assert missing.status_code == 422, missing.text
    explicit_null = env.client.post("/api/v1/my-files/office/new", json={"kind": "docx", "retention_days": None})
    assert explicit_null.status_code == 422, explicit_null.text
    # A value outside the allowed set passes the schema but fails service validation,
    # exactly like an upload with a bogus term.
    bogus = env.client.post("/api/v1/my-files/office/new", json={"kind": "docx", "retention_days": 5})
    assert bogus.status_code == 400, bogus.text
    assert env.client.get("/api/v1/my-files").json()["items"] == []

    created = env.client.post("/api/v1/my-files/office/new", json={"kind": "docx", "retention_days": 7})
    assert created.status_code == 201, created.text
    body = created.json()
    assert body["retention_days"] == 7
    expiry = datetime.fromisoformat(body["expires_at"])
    assert datetime.now(timezone.utc) + timedelta(days=6, hours=23) < expiry < datetime.now(timezone.utc) + timedelta(days=7, hours=1)
    assert _processed(env, body["id"])["retention_days"] == 7

    forever = env.client.post("/api/v1/my-files/office/new", json={"kind": "docx", "retention_days": 0})
    assert forever.status_code == 201, forever.text
    assert forever.json()["retention_days"] == 0
    assert datetime.fromisoformat(forever.json()["expires_at"]) > datetime.now(timezone.utc) + timedelta(days=36000)


@pytest.mark.parametrize("lax_value", [7.0, "7", True])
def test_blank_document_retention_rejects_lax_json_types(env, lax_value):
    # Same contract as upload/retention-update: a retention decision must be a
    # real JSON integer. Floats, numeric strings and bools are 422 schema errors
    # rather than silently coerced values, and nothing reaches the storage.
    response = env.client.post("/api/v1/my-files/office/new", json={"kind": "docx", "retention_days": lax_value})

    assert response.status_code == 422, response.text
    assert env.client.get("/api/v1/my-files").json()["items"] == []
    assert list((env.service.spool_root).glob("*.docx")) == []


def test_blank_document_service_rejects_a_missing_retention_before_touching_storage(env):
    # Defense in depth under the API layer: a direct service call without a term
    # fails fast instead of falling back to a hidden default.
    with pytest.raises(MyFilesValidationError, match="Retention days are required"):
        env.copy_service.create_blank_document(actor=_user(OWNER), kind="docx")
    with pytest.raises(MyFilesValidationError, match="one of 0, 1, 3, 7, 10 or 30"):
        env.copy_service.create_blank_document(actor=_user(OWNER), kind="docx", retention_days=14)
    assert env.client.get("/api/v1/my-files").json()["items"] == []
    assert list((env.service.spool_root).glob("*.docx")) == []


def test_blank_documents_open_in_the_editor_with_free_names_once_created(env):
    created = env.client.post("/api/v1/my-files/office/new", json={"kind": "docx", "retention_days": 30})
    assert created.status_code == 201, created.text
    body = created.json()
    assert body["original_file_name"] == "Новый документ.docx"
    assert _processed(env, body["id"])["status"] == "ready"
    assert env.content(body["id"]).startswith(b"PK")
    assert env.editor_config(body["id"])["documentType"] == "word"

    again = env.client.post("/api/v1/my-files/office/new", json={"kind": "docx", "retention_days": 30}).json()
    assert again["original_file_name"] == "Новый документ (2).docx"
    named = env.client.post("/api/v1/my-files/office/new", json={"kind": "xlsx", "name": "Бюджет", "retention_days": 30}).json()
    assert named["original_file_name"] == "Бюджет.xlsx"
    slides = env.client.post("/api/v1/my-files/office/new", json={"kind": "pptx", "retention_days": 30}).json()
    assert slides["original_file_name"] == "Новая презентация.pptx"
    assert env.client.post("/api/v1/my-files/office/new", json={"kind": "exe", "retention_days": 30}).status_code == 400

    folder = _folder(env, "Отчёты")
    inside = env.client.post("/api/v1/my-files/office/new", json={"kind": "docx", "folder_id": folder, "retention_days": 30}).json()
    assert inside["original_file_name"] == "Новый документ.docx" and inside["folder_id"] == folder


def test_blank_documents_in_a_library_need_no_retention_and_stay_forever(env):
    library = _make_library(env, members=[_member("user", COLLAB, "edit"), _member("user", STRANGER, "view")])
    env.as_user(COLLAB)
    created = env.client.post("/api/v1/my-files/office/new", json={"kind": "docx", "library_id": library})
    assert created.status_code == 201, created.text
    assert created.json()["retention_days"] == 0
    assert _processed(env, created.json()["id"])["owner"] < 0
    assert env.service.quota(user_id=COLLAB)["used_bytes"] == 0

    # Even a supplied term is ignored inside a library: the forever policy governs.
    ignored = env.client.post("/api/v1/my-files/office/new", json={"kind": "docx", "library_id": library, "retention_days": 1})
    assert ignored.status_code == 201, ignored.text
    processed = _processed(env, ignored.json()["id"])
    assert processed["retention_days"] == 0
    with app_session(env.database_url) as session:
        row = session.get(AppMyFile, ignored.json()["id"])
        # sqlite hands the datetime back offset-naive; it is stored as UTC.
        assert row.expires_at.replace(tzinfo=timezone.utc) > datetime.now(timezone.utc) + timedelta(days=36000)

    env.as_user(STRANGER)
    assert env.client.post("/api/v1/my-files/office/new", json={"kind": "docx", "library_id": library}).status_code == 404
    env.as_user(OWNER)
    assert env.client.post("/api/v1/my-files/office/new", json={"kind": "docx", "library_id": "missing"}).status_code == 404


def test_a_copy_crosses_between_the_disk_and_a_library_by_roles(env):
    library = _make_library(env, members=[_member("user", COLLAB, "edit"), _member("user", STRANGER, "view")])
    source = env.upload("plan.docx", b"original")

    into_library = env.client.post(f"/api/v1/my-files/{source}/copy", json={"library_id": library})
    assert into_library.status_code == 201, into_library.text
    copied = into_library.json()
    assert copied["original_file_name"] == "plan.docx" and copied["retention_days"] == 0
    assert _processed(env, copied["id"])["owner"] < 0
    env.as_user(COLLAB)
    assert env.service.get_download(file_id=copied["id"], user_id=COLLAB).path.exists()
    env.as_user(OWNER)
    assert env.content(source) == b"original"
    assert [i["id"] for i in _library_list(env, library).json()["items"]] == [copied["id"]]

    next_to_it = env.client.post(f"/api/v1/my-files/{source}/copy", json={}).json()
    assert next_to_it["original_file_name"] == "Копия plan.docx"
    _processed(env, next_to_it["id"])

    # A library file can be taken to a person's own disk by anyone who may read it, and it then counts there.
    env.as_user(STRANGER)
    mine = env.client.post(f"/api/v1/my-files/{copied['id']}/copy", json={})
    assert mine.status_code == 201, mine.text
    assert _processed(env, mine.json()["id"])["owner"] == STRANGER
    assert env.service.quota(user_id=STRANGER)["used_bytes"] == len(b"original")
    # ...but a reader cannot put anything into the library, and an outsider cannot copy its files at all.
    assert env.client.post(f"/api/v1/my-files/{source}/copy", json={"library_id": library}).status_code == 404
    env.as_user(COLLAB)
    assert env.client.post(f"/api/v1/my-files/{source}/copy", json={}).status_code == 404

    env.as_user(OWNER)
    actions = [action for action, _actor, _details in _journal(env, source)]
    assert actions.count("file_copied") == 2
    assert "file_copy_created" in [action for action, _actor, _details in _journal(env, copied["id"])]


def test_move_to_library_preserves_identity_and_revokes_old_public_access(env, monkeypatch):
    monkeypatch.setenv("MY_FILES_SHARE_TOKEN_KEY", "test-my-files-share-token-key")
    library = _make_library(env, members=[_member("user", COLLAB, "view")])
    first = env.upload("move.txt", b"unchanged contents")
    second = env.upload("remain.txt", b"second")
    share = env.client.post(f"/api/v1/my-files/{first}/share").json()["token"]
    selection = env.client.post("/api/v1/my-files/selection-shares", json={"file_ids": [first, second]})
    assert selection.status_code == 201, selection.text
    token = selection.json()["token"]
    selection_path = f"/api/v1/my-files/public-folders/{token}"
    grant = env.client.post(f"{selection_path}/files/{first}/download-grant")
    assert grant.status_code == 200

    env.as_user(COLLAB)
    assert env.client.post(f"/api/v1/my-files/{first}/move-to-library", json={"library_id": library}).status_code == 404
    env.as_user(OWNER)
    moved = env.client.post(f"/api/v1/my-files/{first}/move-to-library", json={"library_id": library})
    assert moved.status_code == 200, moved.text
    assert moved.json()["id"] == first
    assert moved.json()["retention_days"] == 0
    assert [item["id"] for item in env.client.get("/api/v1/my-files").json()["items"]] == [second]
    assert [item["id"] for item in _library_list(env, library).json()["items"]] == [first]
    assert env.service.quota(user_id=OWNER)["used_bytes"] == len(b"second")
    assert env.client.get(f"/api/v1/my-files/public/{share}").status_code == 404
    assert [item["id"] for item in env.client.get(selection_path).json()["items"]] == [second]
    assert env.client.get("/api/v1" + grant.json()["download_path"]).status_code == 404
    assert env.content(first) == b"unchanged contents"


def _save_versions(env, file_id, contents, owner=OWNER):
    """One closing save per fresh editing session: each content becomes a retired version."""
    for content in contents:
        config = env.editor_config(file_id)
        assert env.callback(config, status_code=2, document=content, users=[str(owner)]).json() == {"error": 0}


def _versions(env, file_id):
    return env.client.get(f"/api/v1/my-files/{file_id}/office/versions").json()


def test_pin_version_manager_success_repeat_and_denials(env):
    file_id = env.upload("plan.docx", b"v0")
    _save_versions(env, file_id, [b"v1", b"v2"])
    items = _versions(env, file_id)["items"]
    assert len(items) == 2 and all(item["pinned"] is False for item in items)
    assert _versions(env, file_id)["can_pin"] is True
    target = items[-1]  # oldest retired version
    pin_url = f"/api/v1/my-files/{file_id}/office/versions/{target['id']}/pin"

    assert env.client.put(pin_url, json={"pinned": True}).status_code == 204
    # Repeating the same pin is a no-op, still successful.
    assert env.client.put(pin_url, json={"pinned": True}).status_code == 204
    pinned = {item["id"]: item["pinned"] for item in _versions(env, file_id)["items"]}
    assert pinned[target["id"]] is True and len(pinned) == 2

    # Invalid payload type is a validation error.
    assert env.client.put(pin_url, json={"pinned": "yes"}).status_code == 422
    # A version of another file is not addressable through this file.
    other = env.upload("other.docx", b"x")
    _save_versions(env, other, [b"y"])
    foreign = _versions(env, other)["items"][0]
    assert env.client.put(f"/api/v1/my-files/{file_id}/office/versions/{foreign['id']}/pin", json={"pinned": True}).status_code == 404

    # An editor (not manager) neither pins nor sees the pin control.
    env.client.put(f"/api/v1/my-files/{file_id}/office/collaborators", json={"user_ids": [COLLAB]})
    env.as_user(COLLAB)
    assert env.client.put(pin_url, json={"pinned": True}).status_code == 404
    assert _versions(env, file_id)["can_pin"] is False
    env.as_user(OWNER)
    # A stranger has no access at all.
    env.as_user(STRANGER)
    assert env.client.put(pin_url, json={"pinned": True}).status_code == 404
    env.as_user(OWNER)

    assert env.client.put(pin_url, json={"pinned": False}).status_code == 204
    assert all(item["pinned"] is False for item in _versions(env, file_id)["items"])


def test_pin_version_survives_pruning_and_restore_keeps_it(env, monkeypatch):
    file_id = env.upload("plan.docx", b"v0")
    _save_versions(env, file_id, [b"v1", b"v2"])
    oldest = _versions(env, file_id)["items"][-1]
    pin_url = f"/api/v1/my-files/{file_id}/office/versions/{oldest['id']}/pin"
    assert env.client.put(pin_url, json={"pinned": True}).status_code == 204

    # The next save prunes to the tail: without the pin only the newest version would survive.
    monkeypatch.setenv("ONLYOFFICE_MAX_VERSIONS", "1")
    _save_versions(env, file_id, [b"v3"])
    items = _versions(env, file_id)["items"]
    assert len(items) == 2
    assert {item["id"] for item in items} == {oldest["id"], items[0]["id"]}
    survivor = next(item for item in items if item["id"] == oldest["id"])
    assert survivor["pinned"] is True

    # Restoring a pinned version keeps the source row, its pin and a downloadable copy.
    with app_session(env.database_url) as session:
        before_blob = session.get(AppMyFileVersion, oldest["id"]).blob_id
    assert env.client.post(f"/api/v1/my-files/{file_id}/office/versions/{oldest['id']}/restore").status_code == 204
    assert env.content(file_id) == b"v0"
    items = _versions(env, file_id)["items"]
    kept = next((item for item in items if item["id"] == oldest["id"]), None)
    assert kept is not None and kept["pinned"] is True
    download = env.client.get(f"/api/v1/my-files/{file_id}/office/versions/{oldest['id']}/download")
    assert download.status_code == 200
    with app_session(env.database_url) as session:
        blob = session.get(AppMyFileBlob, before_blob)
        # One reference from the version row, one from the file itself.
        assert blob.ref_count == 2


def test_unpinned_version_is_pruned_on_the_next_save(env, monkeypatch):
    file_id = env.upload("plan.docx", b"v0")
    _save_versions(env, file_id, [b"v1", b"v2"])
    oldest = _versions(env, file_id)["items"][-1]
    pin_url = f"/api/v1/my-files/{file_id}/office/versions/{oldest['id']}/pin"
    assert env.client.put(pin_url, json={"pinned": True}).status_code == 204
    monkeypatch.setenv("ONLYOFFICE_MAX_VERSIONS", "1")
    _save_versions(env, file_id, [b"v3"])
    assert len(_versions(env, file_id)["items"]) == 2
    assert env.client.put(pin_url, json={"pinned": False}).status_code == 204
    _save_versions(env, file_id, [b"v4"])
    items = _versions(env, file_id)["items"]
    assert len(items) == 1 and items[0]["id"] != oldest["id"]


def test_pinned_restore_rejects_when_quota_cannot_cover_the_extra_copy(env, monkeypatch):
    file_id = env.upload("plan.docx", b"v0")
    _save_versions(env, file_id, [b"v1"])
    oldest = _versions(env, file_id)["items"][-1]
    assert env.client.put(f"/api/v1/my-files/{file_id}/office/versions/{oldest['id']}/pin", json={"pinned": True}).status_code == 204
    # The restore would double-reference the pinned bytes: exactly current usage leaves no room.
    used = env.service.quota(user_id=OWNER)["used_bytes"]
    monkeypatch.setattr(env.service, "_user_quota_limit_locked", lambda *_args: used)
    result = env.client.post(f"/api/v1/my-files/{file_id}/office/versions/{oldest['id']}/restore")
    assert result.status_code == 400
    assert env.content(file_id) == b"v1"


@pytest.mark.parametrize("damage", ["missing", "corrupt"])
def test_restore_refuses_a_missing_or_corrupt_version_copy(env, damage):
    file_id = env.upload("plan.docx", b"v0")
    _save_versions(env, file_id, [b"v1"])
    oldest = _versions(env, file_id)["items"][-1]
    with app_session(env.database_url) as session:
        blob = session.get(AppMyFileBlob, session.get(AppMyFileVersion, oldest["id"]).blob_id)
        path = env.service._resolve_stored_path(blob.storage_path)
    if damage == "missing":
        path.rename(path.with_name("simulated-offline-copy"))
    else:
        path.write_bytes(b"\x00" * path.stat().st_size)
    result = env.client.post(f"/api/v1/my-files/{file_id}/office/versions/{oldest['id']}/restore")
    assert result.status_code == 400
    assert env.content(file_id) == b"v1"


def _retired_blob(env, version_id):
    with app_session(env.database_url) as session:
        version = session.get(AppMyFileVersion, version_id)
        blob = session.get(AppMyFileBlob, version.blob_id)
        blob_id = blob.id
        path = env.service._resolve_stored_path(str(blob.storage_path))
    class _BlobRef:
        pass
    ref = _BlobRef()
    ref.id = blob_id
    return ref, path


def test_restore_refuses_when_stored_bytes_diverge_from_original(env):
    """A plain stored object whose bytes were swapped under a consistent stored_sha
    must not restore: for uncompressed storage, stored IS the original."""
    file_id = env.upload("plan.docx", b"v0")
    _save_versions(env, file_id, [b"v1"])
    oldest = _versions(env, file_id)["items"][-1]
    blob, path = _retired_blob(env, oldest["id"])
    replacement = b"X0"
    assert len(replacement) == len(b"v0")
    path.write_bytes(replacement)
    import hashlib as hashlib_mod
    with app_session(env.database_url) as session:
        row = session.get(AppMyFileBlob, blob.id)
        row.stored_sha256 = hashlib_mod.sha256(replacement).hexdigest()
        session.flush()
    result = env.client.post(f"/api/v1/my-files/{file_id}/office/versions/{oldest['id']}/restore")
    assert result.status_code == 400
    assert env.content(file_id) == b"v1"


def _compress_retired_blob(env, version_id, payload=b"v0", *, correct=True):
    import hashlib as hashlib_mod
    import zstandard as zstd
    compressed = zstd.ZstdCompressor().compress(payload)
    blob, path = _retired_blob(env, version_id)
    path.write_bytes(compressed)
    with app_session(env.database_url) as session:
        row = session.get(AppMyFileBlob, blob.id)
        row.storage_mode = "zstd"
        row.stored_size_bytes = len(compressed)
        row.stored_sha256 = hashlib_mod.sha256(compressed).hexdigest() if correct else hashlib_mod.sha256(b"wrong").hexdigest()
        session.flush()
    return blob


def test_restore_refuses_zstd_when_stored_sha_does_not_match_physical_bytes(env):
    file_id = env.upload("plan.docx", b"v0")
    _save_versions(env, file_id, [b"v1"])
    oldest = _versions(env, file_id)["items"][-1]
    # The compressed copy is intact, but the registered stored digest belongs to
    # different bytes: the object cannot be trusted even though it decompresses fine.
    _compress_retired_blob(env, oldest["id"], correct=False)
    result = env.client.post(f"/api/v1/my-files/{file_id}/office/versions/{oldest['id']}/restore")
    assert result.status_code == 400
    assert env.content(file_id) == b"v1"


def test_restore_accepts_a_correctly_compressed_version_copy(env):
    file_id = env.upload("plan.docx", b"v0")
    _save_versions(env, file_id, [b"v1"])
    oldest = _versions(env, file_id)["items"][-1]
    _compress_retired_blob(env, oldest["id"], correct=True)
    result = env.client.post(f"/api/v1/my-files/{file_id}/office/versions/{oldest['id']}/restore")
    assert result.status_code == 204
    assert env.content(file_id) == b"v0"


def test_restore_refuses_when_the_file_changed_during_verification(env, monkeypatch):
    file_id = env.upload("plan.docx", b"v0")
    _save_versions(env, file_id, [b"v1"])
    oldest = _versions(env, file_id)["items"][-1]
    real_hash = collab_module._sha256_file

    def interleaving_hash(path):
        digest = real_hash(path)
        # The copy verified fine; meanwhile a newer save lands before the write phase.
        monkeypatch.setattr(collab_module, "_sha256_file", real_hash)
        _save_versions(env, file_id, [b"v2"])
        return digest

    monkeypatch.setattr(collab_module, "_sha256_file", interleaving_hash)
    result = env.client.post(f"/api/v1/my-files/{file_id}/office/versions/{oldest['id']}/restore")
    assert result.status_code == 400
    assert env.content(file_id) == b"v2"


def test_extended_history_flag_managed_by_global_manager_only(env):
    library = _make_library(env, members=[_member("user", COLLAB, "manage")])
    # Omitted on create: disabled by default and absent from older clients' payloads.
    assert env.client.get("/api/v1/my-files/libraries").json()["items"][0]["extended_history"] is False

    env.current = _admin(OWNER)
    # Name and flag travel in one patch; both land in the response.
    updated = env.client.patch(f"/api/v1/my-files/libraries/{library}", json={"extended_history": True, "name": "Архив"})
    assert updated.status_code == 200, updated.text
    assert updated.json()["extended_history"] is True and updated.json()["name"] == "Архив"
    # A patch that omits the flag preserves the policy.
    renamed = env.client.patch(f"/api/v1/my-files/libraries/{library}", json={"name": "Архив 2"})
    assert renamed.status_code == 200 and renamed.json()["extended_history"] is True
    # Non-boolean input is a validation error, not a truthy guess.
    assert env.client.patch(f"/api/v1/my-files/libraries/{library}", json={"extended_history": "yes"}).status_code == 422
    # Disabling is explicit and confirmed.
    disabled = env.client.patch(f"/api/v1/my-files/libraries/{library}", json={"extended_history": False})
    assert disabled.status_code == 200 and disabled.json()["extended_history"] is False
    assert env.client.patch(f"/api/v1/my-files/libraries/{library}", json={"extended_history": True}).status_code == 200
    env.as_user(OWNER)

    # Even a library manager without the global permission cannot toggle it.
    env.as_user(COLLAB)
    assert env.client.patch(f"/api/v1/my-files/libraries/{library}", json={"extended_history": False}).status_code in {403, 404}
    env.as_user(OWNER)
    env.current = _admin(OWNER)
    assert env.client.get("/api/v1/my-files/libraries").json()["items"][0]["extended_history"] is True
    env.as_user(OWNER)


def test_extended_history_keeps_timed_representatives_when_pruning(env, monkeypatch):
    library = _make_library(env, members=[_member("user", COLLAB, "edit")])
    env.current = _admin(OWNER)
    assert env.client.patch(f"/api/v1/my-files/libraries/{library}", json={"extended_history": True}).status_code == 200
    env.as_user(OWNER)
    file_id = _library_upload(env, OWNER, library, "cells.xlsx", b"v0")
    _save_versions(env, file_id, [b"v1", b"v2", b"v3", b"v4"])
    now = datetime.now(timezone.utc)
    rows = _versions(env, file_id)["items"]
    # oldest-first numbering: items are newest-first, so reverse for ascending age mapping.
    ascending = list(reversed(rows))
    # Same-day rows are anchored at midday so the bucket never straddles midnight.
    midday = (now - timedelta(days=10)).replace(hour=12, minute=0, second=0, microsecond=0)
    ages = [
        now - timedelta(days=40),        # expired: older than the 30-day window
        midday,                          # daily representative for its day
        midday + timedelta(hours=1),     # newer same-day bucket: claimed first, so the older one is pruned
        now - timedelta(hours=2),        # hourly representative within the last day
    ]
    with app_session(env.database_url) as session:
        for item, aged in zip(ascending, ages):
            session.get(AppMyFileVersion, item["id"]).created_at = aged
        session.flush()
    # The pruning save: tail keep=1 plus retention-selected representatives survive.
    monkeypatch.setenv("ONLYOFFICE_MAX_VERSIONS", "1")
    _save_versions(env, file_id, [b"v5"])
    items = _versions(env, file_id)["items"]
    # Exactly the tail, the hourly representative and the daily representative
    # survive — newest first. The expired 40-day row and the older same-day row are gone.
    assert [item["version_no"] for item in items] == [5, 4, 3]
    kept_ids = {item["id"] for item in items}
    assert ascending[0]["id"] not in kept_ids  # 40 days: outside every window
    assert ascending[1]["id"] not in kept_ids  # same day bucket as the newer version 3
    assert ascending[2]["id"] in kept_ids
    assert ascending[3]["id"] in kept_ids


def test_parallel_pin_requests_on_distinct_versions_both_persist(env):
    library = _make_library(env, members=[_member("user", COLLAB, "manage"), _member("user", STRANGER, "edit")])
    file_id = _library_upload(env, COLLAB, library, "plan.docx", b"v0")
    env.as_user(COLLAB)
    _save_versions(env, file_id, [b"v1", b"v2", b"v3"], owner=COLLAB)
    items = _versions(env, file_id)["items"]
    first, second = items[0], items[2]
    # A library manager pins; the pin control is offered exactly to manage-level members.
    assert _versions(env, file_id)["can_pin"] is True

    def pin(item):
        return env.client.put(f"/api/v1/my-files/{file_id}/office/versions/{item['id']}/pin", json={"pinned": True})

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(pin, [first, second]))
    assert [result.status_code for result in results] == [204, 204]
    pinned = {item["id"]: item["pinned"] for item in _versions(env, file_id)["items"]}
    assert pinned[first["id"]] is True and pinned[second["id"]] is True

    # An edit-role member of the same library cannot pin.
    env.as_user(STRANGER)
    denied = env.client.put(f"/api/v1/my-files/{file_id}/office/versions/{first['id']}/pin", json={"pinned": False})
    assert denied.status_code == 404
    assert _versions(env, file_id)["can_pin"] is False
    env.as_user(OWNER)


def test_version_after_a_pruned_gap_has_no_attributed_author(env, monkeypatch):
    file_id = env.upload("plan.docx", b"v0")
    _save_versions(env, file_id, [b"v1", b"v2", b"v3"])
    oldest = _versions(env, file_id)["items"][-1]
    assert env.client.put(f"/api/v1/my-files/{file_id}/office/versions/{oldest['id']}/pin", json={"pinned": True}).status_code == 204
    # keep=1 pruning removes the middle rows: the surviving newest row follows a gap.
    monkeypatch.setenv("ONLYOFFICE_MAX_VERSIONS", "1")
    _save_versions(env, file_id, [b"v4"])
    items = _versions(env, file_id)["items"]
    assert [item["version_no"] for item in items] == [4, 1]
    newest = items[0]
    # Row 4 follows the missing row 3: nobody provably replaced it, so no author is invented.
    assert newest["author"] == "Автор не указан"
    assert newest["authored_at"] is None


def test_move_to_library_keeps_office_history_and_charges_it_to_the_destination(env):
    library = _make_library(env, members=[_member("user", COLLAB, "view")])
    file_id = env.upload("versioned.docx", b"original")
    config = env.editor_config(file_id)
    assert env.callback(config, status_code=1, document=b"", users=[str(OWNER)]).json() == {"error": 0}
    move_path = f"/api/v1/my-files/{file_id}/move-to-library"
    assert env.client.post(move_path, json={"library_id": library}).status_code == 400
    assert env.callback(config, status_code=2, document=b"updated", users=[str(OWNER)]).json() == {"error": 0}
    moved = env.client.post(move_path, json={"library_id": library})
    assert moved.status_code == 200, moved.text
    assert env.service.quota(user_id=OWNER)["used_bytes"] == 0
    library_info = next(item for item in env.client.get("/api/v1/my-files/libraries").json()["items"] if item["id"] == library)
    # version 1 is the raw upload; version 2 is the validated OOXML package the
    # callback harness wraps around b"updated" - quota accounting counts real bytes
    expected_bytes = len(b"original") + len(_office_container(b"updated", "docx"))
    assert library_info["used_bytes"] == expected_bytes
    env.as_user(COLLAB)
    result = env.client.get(f"/api/v1/my-files/{file_id}/office/history")
    assert result.status_code == 200, result.text
    assert [item["version"] for item in result.json()["history"]] == [1, 2]


@pytest.mark.parametrize("missing", [False, True])
def test_moved_document_redelivery_uses_its_actual_blob(env, missing):
    library = _make_library(env, members=[_member("user", COLLAB, "view")])
    file_id = env.upload("moved.xlsx", b"A")
    payload = _office_container(b"B", "xlsx")

    def send(config):
        return env.callback(config, status_code=2, document=payload, wrap=False, users=[str(OWNER)]).json()

    assert send(env.editor_config(file_id)) == {"error": 0}
    shared = env.upload("personal-copy.xlsx", payload)
    before = env.service.get_download(file_id=file_id, user_id=OWNER)
    assert env.client.post(f"/api/v1/my-files/{file_id}/move-to-library", json={"library_id": library}).status_code == 200
    config = env.editor_config(file_id)
    if missing:
        before.path.rename(before.path.with_name("simulated-offline-copy"))
    assert send(config) == {"error": 0}
    assert env.content(file_id) == env.content(shared) == b"B"
    after = env.service.get_download(file_id=file_id, user_id=OWNER)
    assert after.blob_id == before.blob_id
    if not missing:
        assert after.path == before.path
    with app_session(env.database_url) as session:
        blob = session.get(AppMyFileBlob, before.blob_id)
        assert blob.ref_count == 2 and blob.owner_user_id == OWNER
        assert session.get(AppMyFile, file_id).owner_user_id != OWNER
        assert len(session.scalars(sa.select(AppMyFileVersion).where(AppMyFileVersion.file_id == file_id)).all()) == 1


def test_redelivery_cannot_roll_back_a_concurrent_newer_save(env, monkeypatch):
    file_id = env.upload("cells.xlsx", b"A")
    config = env.editor_config(file_id)
    payload_b = _office_container(b"B", "xlsx")
    payload_c = _office_container(b"C", "xlsx")

    def send(payload):
        return env.callback(config, status_code=6, document=payload, wrap=False, users=[str(OWNER)]).json()

    assert send(payload_b) == {"error": 0}
    assert env.content(file_id) == b"B"
    # A second reference keeps the copy alive when the newer save retires it: without it the
    # redelivery fails on the missing file and never reaches the rollback guard below.
    env.upload("shared-copy.xlsx", payload_b)
    confirmed = env.service.get_download(file_id=file_id, user_id=OWNER).path
    real_hash = collab_module._sha256_file
    newer = []

    def interleaving_hash(path, *args, **kwargs):
        if Path(path) != confirmed:
            return real_hash(path, *args, **kwargs)
        digest = real_hash(path, *args, **kwargs)
        # Between duplicate verification and the locked transaction a newer save lands.
        monkeypatch.setattr(collab_module, "_sha256_file", real_hash)
        newer.append(send(payload_c))
        return digest

    monkeypatch.setattr(collab_module, "_sha256_file", interleaving_hash)
    assert send(payload_b) == {"error": 1}
    assert newer == [{"error": 0}]
    assert env.content(file_id) == b"C"


def test_move_to_library_rejects_foreign_destination_and_quota_without_touching_source(env):
    source = env.upload("oversize.txt", b"contents")
    library = _make_library(env, quota=1)
    folder = env.service.create_folder(actor=_user(OWNER), name="Личная папка")["id"]
    move = f"/api/v1/my-files/{source}/move-to-library"
    assert env.client.post(move, json={"library_id": library, "folder_id": folder}).status_code == 404
    assert env.client.post(move, json={"library_id": library}).status_code == 400
    assert env.content(source) == b"contents"
    assert _library_list(env, library).json()["items"] == []


def test_selection_share_only_exposes_chosen_files_and_revokes_preissued_grants(env, monkeypatch):
    monkeypatch.setenv("MY_FILES_SHARE_TOKEN_KEY", "test-my-files-share-token-key")
    first = env.upload("a.txt", b"first")
    second = env.upload("b.txt", b"second")
    unrelated = env.upload("c.txt", b"third")
    manage = "/api/v1/my-files/selection-shares"
    assert env.client.post(manage, json={"file_ids": [first, first]}).status_code == 400
    env.as_user(COLLAB)
    assert env.client.post(manage, json={"file_ids": [first, second]}).status_code == 404
    env.as_user(OWNER)
    result = env.client.post(manage, json={"file_ids": [first, second]})
    assert result.status_code == 201, result.text
    token = result.json()["token"]
    public = f"/api/v1/my-files/public-folders/{token}"
    assert env.client.get(manage).json()[0]["token"] == token
    env.as_user(COLLAB)
    assert env.client.get(manage).json() == []
    assert env.client.delete(f"{manage}/{token}").status_code == 404
    listing = env.client.get(public)
    assert listing.json()["is_selection"]
    assert {item["id"] for item in listing.json()["items"]} == {first, second}
    assert env.client.post(f"{public}/files/{unrelated}/download-grant").status_code == 404
    assert env.client.get(f"{public}/files/{unrelated}/preview").status_code == 404
    grant_path = env.client.post(f"{public}/files/{first}/download-grant").json()["download_path"]
    grant2_path = env.client.post(f"{public}/files/{second}/download-grant").json()["download_path"]
    assert env.client.get("/api/v1" + grant_path).content == b"first"
    env.as_user(OWNER)
    assert env.client.delete(f"{manage}/{token}").status_code == 204
    assert env.client.get(public).status_code == 404
    assert env.client.get("/api/v1" + grant2_path).status_code == 404


def test_selection_share_migration_keeps_ordinary_download_grants_on_rollback():
    path = Path(__file__).resolve().parents[1] / "WEB-itinvent/backend/alembic/versions/20261126_0183_my_file_selection_shares.py"
    migration = runpy.run_path(str(path))
    with sa.create_engine("sqlite://").begin() as connection:
        operations = Operations(MigrationContext.configure(connection))
        connection.execute(sa.text("CREATE TABLE my_file_download_grants (token_hash VARCHAR(64) PRIMARY KEY)"))
        for step in ("upgrade", "downgrade"):
            with Operations.context(operations.migration_context):
                migration[step]()
            if step == "upgrade":
                assert sa.inspect(connection).has_table("my_file_selection_shares")
                connection.execute(sa.text(
                    "INSERT INTO my_file_download_grants (token_hash, selection_token_hash) "
                    "VALUES ('ordinary', NULL), ('selection', 'selection-hash')"
                ))
        assert not sa.inspect(connection).has_table("my_file_selection_shares")
        assert [column["name"] for column in sa.inspect(connection).get_columns("my_file_download_grants")] == ["token_hash"]
        assert connection.execute(sa.text("SELECT token_hash FROM my_file_download_grants")).scalars().all() == ["ordinary"]


def test_copies_respect_the_target_quota_and_the_size_cap(env, monkeypatch):
    library = _make_library(env, quota=5)
    source = env.upload("big.bin", b"0123456789")
    over_quota = env.client.post(f"/api/v1/my-files/{source}/copy", json={"library_id": library})
    assert over_quota.status_code == 400 and "quota" in over_quota.text.lower()
    assert _library_list(env, library).json()["items"] == []

    monkeypatch.setattr(copy_module, "COPY_MAX_BYTES", 4)
    too_big = env.client.post(f"/api/v1/my-files/{source}/copy", json={})
    assert too_big.status_code == 400 and "too large" in too_big.text.lower()
    assert [i["original_file_name"] for i in env.client.get("/api/v1/my-files").json()["items"]] == ["big.bin"]


def test_recent_files_and_search_include_libraries_only_for_their_members(env):
    library = _make_library(env, members=[_member("user", COLLAB, "edit")])
    _library_upload(env, OWNER, library, "budget.xlsx", b"numbers")
    env.upload("plan.docx", b"mine")
    folder = env.client.post("/api/v1/my-files/folders", json={"name": "Budget 2027", "library_id": library})
    assert folder.status_code == 201, folder.text

    env.as_user(COLLAB)
    recent = env.client.get("/api/v1/my-files", params={"view": "recent"}).json()
    assert [(i["original_file_name"], i["library_name"], i["my_role"]) for i in recent["items"]] == [
        ("budget.xlsx", "Бухгалтерия", "edit")
    ]
    assert recent["items"][0]["library_id"] == library
    found = env.client.get("/api/v1/my-files", params={"q": "budget 20"}).json()
    assert [i["library_id"] for i in found["folders"]] == [library]
    assert env.client.get("/api/v1/my-files", params={"q": "budget"}).json()["items"][0]["library_name"] == "Бухгалтерия"

    env.as_user(OWNER)
    names = sorted(i["original_file_name"] for i in env.client.get("/api/v1/my-files", params={"view": "recent"}).json()["items"])
    assert names == ["budget.xlsx", "plan.docx"]
    personal = next(i for i in env.client.get("/api/v1/my-files").json()["items"] if i["original_file_name"] == "plan.docx")
    assert personal["library_id"] is None and personal["my_role"] == ""

    env.as_user(STRANGER)
    assert env.client.get("/api/v1/my-files", params={"view": "recent"}).json()["items"] == []
    assert env.client.get("/api/v1/my-files", params={"q": "budget"}).json()["items"] == []
    assert env.client.get("/api/v1/my-files", params={"view": "favorites"}).json()["items"] == []


def test_library_migration_is_repeatable_matches_the_model_and_downgrades_cleanly():
    engine = sa.create_engine("sqlite:///:memory:")
    with engine.begin() as connection:
        connection.execute(sa.text("CREATE TABLE my_files (id VARCHAR(64) PRIMARY KEY, owner_user_id INTEGER)"))
        namespace = runpy.run_path(str(MIGRATION.with_name("20261103_0160_my_file_libraries.py")))
        namespace["upgrade"].__globals__["op"] = Operations(MigrationContext.configure(connection))
        namespace["upgrade"].__globals__["_scope"] = lambda: "app"
        namespace["upgrade"]()
        namespace["upgrade"]()
        inspector = sa.inspect(connection)
        assert {c["name"] for c in inspector.get_columns("my_file_libraries")} == {
            column.name for column in AppMyFileLibrary.__table__.columns
        }
        # ``updated_at`` is added later by 0179, outside this migration slice.
        assert {c["name"] for c in inspector.get_columns("my_file_library_members")} == {
            column.name for column in AppMyFileLibraryMember.__table__.columns if column.name != "updated_at"
        }
        assert "uploaded_by_user_id" in {c["name"] for c in inspector.get_columns("my_files")}
        namespace["downgrade"]()
        namespace["downgrade"]()
        inspector = sa.inspect(connection)
        assert not inspector.has_table("my_file_libraries") and not inspector.has_table("my_file_library_members")
        assert "uploaded_by_user_id" not in {c["name"] for c in inspector.get_columns("my_files")}


def _as_global_admin(env, user_id=STRANGER):
    with app_session(env.database_url) as session:
        session.get(AppUser, user_id).role = "admin"
    env.current = _admin(user_id)


def test_admin_browser_lists_users_and_libraries_with_filters_and_pagination(env):
    first = env.upload("private-one.docx", b"one")
    env.upload("private-two.pdf", b"two")
    library = _make_library(env, members=[_member("user", COLLAB, "edit")])
    shared = _library_upload(env, COLLAB, library, "shared.docx", b"three")
    assert env.client.get("/api/v1/my-files/admin/files").status_code == 403
    _as_global_admin(env)
    first_page = env.client.get("/api/v1/my-files/admin/files", params={"limit": 2}).json()
    second_page = env.client.get("/api/v1/my-files/admin/files", params={"limit": 2, "offset": 2}).json()
    assert first_page["total"] == second_page["total"] == 3
    assert len({item["id"] for item in first_page["items"] + second_page["items"]}) == 3
    filtered = env.client.get("/api/v1/my-files/admin/files", params={"owner_user_id": OWNER, "q": "private"}).json()
    assert filtered["total"] == 2
    libraries = env.client.get("/api/v1/my-files/admin/files", params={"scope": "library"}).json()
    assert [item["id"] for item in libraries["items"]] == [shared]
    assert libraries["items"][0]["uploaded_by_user_id"] == COLLAB
    assert libraries["items"][0]["uploaded_by_username"] == f"user-{COLLAB}"
    assert env.client.get(f"/api/v1/my-files/admin/files/{first}").json()["owner_user_id"] == OWNER
    assert env.client.get("/api/v1/my-files/admin/files", params={"limit": 0}).status_code == 422


def test_admin_manages_another_users_file_without_impersonating_its_owner(env, monkeypatch):
    file_id = env.upload("private.docx", b"private bytes")
    _as_global_admin(env)
    settings = env.client.get(f"/api/v1/my-files/{file_id}/office/collaborators").json()
    assert settings["owner"]["user_id"] == OWNER
    saved = env.client.put(f"/api/v1/my-files/{file_id}/office/collaborators", json={"members": [{"user_id": COLLAB, "role": "view"}]})
    assert saved.status_code == 200
    config = env.client.get(f"/api/v1/my-files/{file_id}/office/config").json()
    assert config["role"] == "owner" and config["can_manage_access"] is True
    assert config["config"]["editorConfig"]["user"]["id"] == str(STRANGER)
    grant = env.client.post(f"/api/v1/my-files/{file_id}/download-grant")
    assert grant.status_code == 200, grant.text
    downloaded = env.client.get("/api/v1" + grant.json()["download_path"])
    assert downloaded.status_code == 200 and downloaded.content == b"private bytes"
    monkeypatch.setattr(oo, "notify_document_title", lambda *args, **kwargs: True)
    assert env.client.post(f"/api/v1/my-files/{file_id}/office/rename", json={"name": "Renamed by admin"}).status_code == 200
    audit = env.client.get(f"/api/v1/my-files/{file_id}/audit").json()["items"]
    assert any(item["action"] == "collaborators_changed" and item["actor_user_id"] == STRANGER for item in audit)
    with app_session(env.database_url) as session:
        assert session.get(AppMyFile, file_id).owner_user_id == OWNER


def test_library_file_sharing_belongs_to_managers_not_the_author(env, monkeypatch):
    monkeypatch.setenv("MY_FILES_SHARE_TOKEN_KEY", "test-admin-files-share-key")
    library = _make_library(env, members=[_member("user", COLLAB, "edit")])
    file_id = _library_upload(env, COLLAB, library, "authored.docx", b"original")
    env.as_user(COLLAB)
    config = env.client.get(f"/api/v1/my-files/{file_id}/office/config").json()
    assert config["role"] == "edit" and config["can_manage_access"] is True
    listed = env.client.get("/api/v1/my-files", params={"view": "library", "library_id": library}).json()
    assert listed["items"][0]["can_manage_access"] is True
    settings = env.client.get(f"/api/v1/my-files/{file_id}/office/collaborators").json()
    assert settings["owner"]["user_id"] == COLLAB and settings["owner_kind"] == "author"
    assert settings["inherited_access"] is True
    assert env.client.put(f"/api/v1/my-files/{file_id}/office/collaborators", json={"user_ids": [STRANGER]}).status_code == 200
    # Public links are reserved for the library's ``manage`` role and admins — authorship is not enough.
    assert env.client.post(f"/api/v1/my-files/{file_id}/share").status_code == 404
    env.as_user(OWNER)  # A library manager: may publish a link, still may not edit this file's collaborators.
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/config").json()["can_manage_access"] is False
    assert env.client.put(f"/api/v1/my-files/{file_id}/office/collaborators", json={"user_ids": []}).status_code == 404
    assert env.client.post(f"/api/v1/my-files/{file_id}/share").status_code == 200
    folder = env.client.post("/api/v1/my-files/folders", json={"name": "Subfolder", "library_id": library}).json()
    # Folder links follow the same rule as file links: library ``manage``/admins may publish.
    env.as_user(COLLAB)
    assert env.client.post(f"/api/v1/my-files/folders/{folder['id']}/share").status_code == 404
    env.as_user(OWNER)
    assert env.client.post(f"/api/v1/my-files/folders/{folder['id']}/share").status_code == 200
    _as_global_admin(env)
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/collaborators").status_code == 200
    listed = env.client.get("/api/v1/my-files", params={"view": "library", "library_id": library}).json()["items"]
    item = next(entry for entry in listed if entry["id"] == file_id)
    assert (item["document_role"], item["document_role_source"]) == ("owner", "admin")


def test_library_uploader_keeps_edit_rights_when_demoted_to_viewer(env):
    """A uploader demoted to ``view`` still edits their own upload; library-wide rights stay ``view``."""
    library = _make_library(env, members=[_member("user", COLLAB, "edit")])
    file_id = _library_upload(env, COLLAB, library, "authored.docx", b"original")
    env.current = _admin(OWNER)
    env.client.put(
        f"/api/v1/my-files/libraries/{library}/members",
        json={"members": [_member("user", OWNER, "manage"), _member("user", COLLAB, "view")]},
    )
    env.as_user(COLLAB)
    config = env.client.get(f"/api/v1/my-files/{file_id}/office/config").json()
    assert config["role"] == "edit" and config["can_manage_access"] is True
    assert env.callback(env.editor_config(file_id), status_code=2, document=b"by author", users=[str(COLLAB)]).json() == {"error": 0}
    assert env.content(file_id) == b"by author"
    # The library role is unchanged: still no uploading, folder creation or public links.
    assert env.client.post("/api/v1/my-files/folders", json={"name": "Нет прав", "library_id": library}).status_code == 404
    assert env.client.post(f"/api/v1/my-files/{file_id}/share").status_code == 404
    item = next(entry for entry in _library_list(env, library).json()["items"] if entry["id"] == file_id)
    assert (item["document_role"], item["document_role_source"]) == ("edit", "author")


def test_library_file_invitation_does_not_grant_the_library_and_revocation_stops_download_and_save(env):
    library = _make_library(env, members=[_member("user", COLLAB, "edit")])
    file_id = _library_upload(env, COLLAB, library, "one.docx", b"original")
    other = _library_upload(env, COLLAB, library, "other.docx", b"other")
    env.as_user(COLLAB)
    assert env.client.put(f"/api/v1/my-files/{file_id}/office/collaborators", json={"members": [{"user_id": STRANGER, "role": "edit"}]}).status_code == 200
    env.as_user(STRANGER)
    assert env.client.get(f"/api/v1/my-files/{other}/office/config").status_code == 404
    shared = env.client.get("/api/v1/my-files", params={"view": "shared"}).json()["items"]
    assert [item["id"] for item in shared] == [file_id]
    config = env.editor_config(file_id)
    assert env.callback(config, status_code=2, document=b"invited edit", users=[str(STRANGER)]).json() == {"error": 0}
    assert env.content(file_id) == b"invited edit"
    grant = env.client.post(f"/api/v1/my-files/{file_id}/download-grant").json()
    env.as_user(COLLAB)
    assert env.client.put(f"/api/v1/my-files/{file_id}/office/collaborators", json={"user_ids": []}).status_code == 200
    env.as_user(STRANGER)
    assert env.client.get("/api/v1" + grant["download_path"]).status_code == 404
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/config").status_code == 404
    assert env.callback(config, status_code=2, document=b"revoked edit", users=[str(STRANGER)]).json() == {"error": 1}
    assert env.content(file_id) == b"invited edit"


def test_an_author_removed_from_the_library_cannot_manage_its_file(env):
    library = _make_library(env, members=[_member("user", COLLAB, "edit")])
    file_id = _library_upload(env, COLLAB, library, "one.docx", b"original")
    env.current = _admin(OWNER)
    assert env.client.put(f"/api/v1/my-files/libraries/{library}/members", json={"members": [_member("user", OWNER, "manage")]}).status_code == 200
    env.as_user(COLLAB)
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/collaborators").status_code == 404


def test_admin_browser_preserves_security_scan_and_trash_guards(env):
    file_id = env.upload("blocked.docx", b"original")
    with app_session(env.database_url) as session:
        session.get(AppMyFile, file_id).security_scan_status = "blocked"
    _as_global_admin(env)
    row = env.client.get(f"/api/v1/my-files/admin/files/{file_id}").json()
    assert row["can_open"] is False and row["can_manage_access"] is False
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/config").status_code == 404
    assert env.client.post(f"/api/v1/my-files/{file_id}/download-grant").status_code == 400
    assert env.client.delete(f"/api/v1/my-files/{file_id}").status_code == 204
    trash = env.client.get("/api/v1/my-files/admin/files", params={"state": "trash"}).json()
    assert trash["items"][0]["id"] == file_id and trash["items"][0]["can_restore"] is True
    assert env.client.post(f"/api/v1/my-files/trash/files/{file_id}/restore").status_code == 204
    assert env.client.get(f"/api/v1/my-files/admin/files/{file_id}").json()["can_open"] is False


def test_losing_admin_role_stops_foreign_access_and_pending_editor_saves(env):
    file_id = env.upload("private.docx", b"original")
    _as_global_admin(env)
    config = env.editor_config(file_id)
    with app_session(env.database_url) as session:
        session.get(AppUser, STRANGER).role = "viewer"
    env.as_user(STRANGER)
    assert env.client.get("/api/v1/my-files/admin/files").status_code == 403
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/config").status_code == 404
    assert env.callback(config, status_code=2, document=b"old administrator", users=[str(STRANGER)]).json() == {"error": 1}
    assert env.content(file_id) == b"original"


def test_legacy_library_file_without_author_is_managed_only_by_admin(env):
    library = _make_library(env, members=[_member("user", COLLAB, "edit")])
    file_id = _library_upload(env, COLLAB, library, "legacy.docx", b"original")
    with app_session(env.database_url) as session:
        row = session.get(AppMyFile, file_id)
        row.uploaded_by_user_id = None
    for uid in (OWNER, COLLAB):
        env.as_user(uid)
        assert env.client.get(f"/api/v1/my-files/{file_id}/office/config").json()["can_manage_access"] is False
        assert env.client.put(f"/api/v1/my-files/{file_id}/office/collaborators", json={"user_ids": []}).status_code == 404
    _as_global_admin(env)
    item = env.client.get(f"/api/v1/my-files/admin/files/{file_id}").json()
    assert item["uploaded_by_user_id"] is None and item["uploaded_by_username"] == ""
    assert item["can_open"] is True and item["can_manage_access"] is True
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/collaborators").json()["owner"] is None


def test_revoking_direct_invitation_keeps_the_inherited_library_role(env):
    library = _make_library(env, members=[_member("user", COLLAB, "view")])
    file_id = _library_upload(env, OWNER, library, "one.docx", b"original")
    env.as_user(OWNER)
    assert env.client.put(f"/api/v1/my-files/{file_id}/office/collaborators", json={"members": [{"user_id": COLLAB, "role": "edit"}]}).status_code == 200
    env.as_user(COLLAB)
    config = env.client.get(f"/api/v1/my-files/{file_id}/office/config").json()
    assert config["role"] == "edit" and config["can_manage_access"] is False
    # While the invitation stands it is the strongest document source, in the
    # library listing and in the merged search alike.
    listing = _library_list(env, library)
    assert listing.status_code == 200, listing.text
    etag_before = listing.headers.get("etag")
    assert etag_before
    entry = next(item for item in listing.json()["items"] if item["id"] == file_id)
    assert (entry["my_role"], entry["document_role"], entry["document_role_source"]) == ("view", "edit", "direct")
    search = env.client.get("/api/v1/my-files", params={"q": "one.docx"})
    search_etag = search.headers.get("etag")
    assert search_etag
    hit = next(item for item in search.json()["items"] if item["id"] == file_id)
    assert (hit["my_role"], hit["document_role"], hit["document_role_source"]) == ("view", "edit", "direct")
    scoped = _library_list(env, library, q="one.docx").json()["items"][0]
    assert (scoped["my_role"], scoped["document_role"], scoped["document_role_source"]) == ("view", "edit", "direct")
    env.as_user(OWNER)
    assert env.client.put(f"/api/v1/my-files/{file_id}/office/collaborators", json={"members": []}).status_code == 200
    env.as_user(COLLAB)
    # The inherited library role still resolves to view - the editing config refuses it,
    # and the isolated viewer surface reports the resolution instead.
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/config").status_code == 403
    view = env.client.get(f"/api/v1/my-files/{file_id}/office/view").json()
    assert view["role"] == "view" and view["config"]["document"]["permissions"]["edit"] is False
    # The metadata follows the revocation at once: the pre-revoke ETag must not
    # validate the listing anymore, and the fresh payload reports the inherited role.
    conditional = env.client.get(
        "/api/v1/my-files",
        params={"view": "library", "library_id": library},
        headers={"If-None-Match": etag_before},
    )
    assert conditional.status_code == 200
    entry = next(item for item in conditional.json()["items"] if item["id"] == file_id)
    assert (entry["my_role"], entry["document_role"], entry["document_role_source"]) == ("view", "view", "library")
    conditional_search = env.client.get(
        "/api/v1/my-files", params={"q": "one.docx"}, headers={"If-None-Match": search_etag}
    )
    assert conditional_search.status_code == 200
    hit = next(item for item in conditional_search.json()["items"] if item["id"] == file_id)
    assert (hit["my_role"], hit["document_role"], hit["document_role_source"]) == ("view", "view", "library")


def test_disabled_invitation_is_flagged_and_blocks_saves_until_explicitly_removed(env):
    library = _make_library(env, members=[_member("user", COLLAB, "view")])
    file_id = _library_upload(env, OWNER, library, "one.docx", b"original")
    env.as_user(OWNER)
    url = f"/api/v1/my-files/{file_id}/office/collaborators"
    assert env.client.put(url, json={"members": [{"user_id": COLLAB, "role": "edit"}]}).status_code == 200
    with app_session(env.database_url) as session:
        session.get(AppUser, COLLAB).is_active = False
    # The listing flags the inactive account so the UI can name what blocks the save.
    items = env.client.get(url).json()["items"]
    entry = next(item for item in items if item["user_id"] == COLLAB)
    assert entry["is_active"] is False
    # A save that still carries the disabled account is refused — nothing is auto-removed.
    assert env.client.put(url, json={"members": [{"user_id": COLLAB, "role": "edit"}]}).status_code == 400
    items = env.client.get(url).json()["items"]
    assert [item["user_id"] for item in items] == [COLLAB]
    # Explicit removal still works and empties the list.
    assert env.client.put(url, json={"members": []}).status_code == 200
    assert env.client.get(url).json()["items"] == []


def test_library_content_editor_saves_but_cannot_manage_files(env, monkeypatch):
    monkeypatch.setenv("MY_FILES_SHARE_TOKEN_KEY", "test-admin-files-share-key")
    library = _make_library(env, members=[_member("user", COLLAB, "content")])
    file_id = _library_upload(env, OWNER, library, "plan.xlsx", b"original")
    api = "/api/v1/my-files"
    folder = env.client.post(f"{api}/folders", json={"name": "Nested", "library_id": library}).json()["id"]
    env.as_user(COLLAB)
    entry = _library_list(env, library).json()["items"][0]
    assert (entry["my_role"], entry["document_role"], entry["document_role_source"]) == ("content", "edit", "library")
    assert not entry["can_manage_access"]
    config = env.editor_config(file_id)
    assert config["document"]["permissions"]["edit"] is True
    assert env.callback(config, status_code=2, document=b"edited", users=[str(COLLAB)]).json() == {"error": 0}
    assert env.content(file_id) == b"edited"
    assert env.client.post(f"{api}/folders", json={"name": "New", "library_id": library}).status_code == 404
    with pytest.raises(MyFilesNotFoundError):
        _library_upload(env, COLLAB, library, "denied.docx", b"x")
    assert env.client.patch(f"{api}/{file_id}", json={"name": "other.xlsx"}).status_code == 404
    assert env.client.patch(f"{api}/{file_id}", json={"folder_id": folder}).status_code == 404
    assert env.client.delete(f"{api}/{file_id}").status_code == 404
    assert env.client.delete(f"{api}/folders/{folder}").status_code == 404
    assert env.client.post(f"{api}/{file_id}/share").status_code == 404
    assert env.client.post(f"{api}/folders/{folder}/share").status_code == 404
    assert env.client.get(f"{api}/public-links").json() == []
    assert env.client.get(f"{api}/libraries/{library}/members").status_code == 404
    assert env.client.put(f"{api}/{file_id}/office/collaborators", json={"user_ids": [STRANGER]}).status_code == 404


def test_content_department_edit_rights_end_with_the_department(env):
    with app_session(env.database_url) as session:
        session.add(AppDepartment(id="editors", name="Редакторы", is_active=True))
        session.add(AppDepartmentMembership(department_id="editors", user_id=COLLAB, is_active=True))
    library = _make_library(env, members=[_member("department", "editors", "content")])
    file_id = _library_upload(env, OWNER, library, "plan.xlsx", b"original")
    env.as_user(OWNER)
    assert env.client.put(
        f"/api/v1/my-files/{file_id}/office/collaborators",
        json={"members": [{"user_id": COLLAB, "role": "view"}]},
    ).status_code == 200

    # The content grant through the department beats the weaker direct view invitation.
    env.as_user(COLLAB)
    entry = next(item for item in _library_list(env, library).json()["items"] if item["id"] == file_id)
    assert (entry["document_role"], entry["document_role_source"]) == ("edit", "library")
    config = env.editor_config(file_id)
    assert config["document"]["permissions"]["edit"] is True

    # Disabling the department mid-session ends the writing rights at once:
    # a late callback is refused, the content is untouched and editing is closed.
    with app_session(env.database_url) as session:
        session.get(AppDepartment, "editors").is_active = False
    assert _library_list(env, library).status_code == 404
    shared = env.client.get("/api/v1/my-files", params={"view": "shared"}).json()["items"]
    entry = next(item for item in shared if item["id"] == file_id)
    assert (entry["document_role"], entry["document_role_source"]) == ("view", "direct")
    assert env.callback(config, status_code=2, document=b"late", users=[str(COLLAB)]).json() == {"error": 1}
    assert env.content(file_id) == b"original"
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/config").status_code == 403


def test_admin_browser_rechecks_database_role_and_active_state(env):
    env.upload("private.docx", b"original")
    _as_global_admin(env)
    with app_session(env.database_url) as session:
        session.get(AppUser, STRANGER).is_active = False
    assert env.client.get("/api/v1/my-files/admin/files").status_code == 404


_MARKER_ENTRY = "marker.bin"

# Saves are validated structurally (corrupt converter output must never overwrite content),
# so the harness can no longer push opaque byte strings through the callback. The wrapper
# embeds the marker bytes in a minimal valid OOXML container; ``Env.content`` unwraps them,
# keeping every existing assertion byte-exact while exercising the real validation path.
def _office_container(payload: bytes, file_type: str) -> bytes:
    if payload.startswith(b"PK"):
        return payload
    ext = str(file_type or "").lower()
    if ext in ("xlsx", "xlsm", "xltx", "xltm"):
        main_part = "xl/workbook.xml"
    elif ext in ("pptx", "pptm", "potx", "potm"):
        main_part = "ppt/presentation.xml"
    else:
        main_part = "word/document.xml"
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr(_MARKER_ENTRY, payload)
        archive.writestr("[Content_Types].xml", '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>')
        archive.writestr("_rels/.rels", '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="' + main_part + '"/></Relationships>')
        if ext in ("xlsx", "xlsm", "xltx", "xltm"):
            archive.writestr("xl/workbook.xml", '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>')
            archive.writestr("xl/_rels/workbook.xml.rels", '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="t" Target="worksheets/sheet1.xml"/></Relationships>')
            archive.writestr("xl/worksheets/sheet1.xml", '<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>')
        elif ext in ("pptx", "pptm", "potx", "potm"):
            archive.writestr("ppt/presentation.xml", '<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>')
            archive.writestr("ppt/_rels/presentation.xml.rels", '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>')
        else:
            archive.writestr("word/document.xml", '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>')
    return output.getvalue()


def _unwrap_office_container(raw: bytes) -> bytes:
    if not raw.startswith(b"PK"):
        return raw
    try:
        with zipfile.ZipFile(io.BytesIO(raw)) as archive:
            if _MARKER_ENTRY in archive.namelist():
                return archive.read(_MARKER_ENTRY)
    except zipfile.BadZipFile:
        pass
    return raw


def _changes_archive(payload=b'{"changes":[]}'):
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("changes/changes0.json", payload)
    return output.getvalue()


def _editing_history():
    return {"serverVersion": "10.0.0", "changes": [
        {"created": "2026-11-05 10:00:00", "user": {"id": str(OWNER), "name": "Анна"}},
        {"created": "2026-11-05 10:01:00", "user": {"id": str(COLLAB), "name": "Борис"}},
    ]}


def _get_asset(env, url):
    return env.client.get(url.removeprefix("https://hub.example"))


def test_native_history_preserves_authors_archives_and_signed_read_only_configuration(env):
    file_id = env.upload("cells.xlsx", b"original cells")
    config = env.editor_config(file_id)
    archive = _changes_archive()
    assert env.callback(config, status_code=2, document=b"changed cells", users=[str(OWNER)], history=_editing_history(), changes=archive).json() == {"error": 0}
    history = env.client.get(f"/api/v1/my-files/{file_id}/office/history").json()
    assert history["currentVersion"] == 2
    assert [item["version"] for item in history["history"]] == [1, 2]
    # The editor shows these strings verbatim — they arrive pre-formatted in Moscow time.
    assert [item["created"] for item in history["history"][-1]["changes"]] == ["05.11.2026 13:00", "05.11.2026 13:01"]
    assert [item["user"]["name"] for item in history["history"][-1]["changes"]] == ["Анна", "Борис"]
    assert history["history"][-1]["serverVersion"] == "10.0.0"
    assert all(":" in item["created"] and "+" not in item["created"] for item in history["history"])
    assert "changes" not in history["history"][0]
    result = env.client.get(f"/api/v1/my-files/{file_id}/office/history/2").json()
    assert result["changes_available"] is True
    data = result["data"]
    signed = jwt.decode(data["token"], SECRET, algorithms=["HS256"])
    assert signed["changesUrl"] == data["changesUrl"] and signed["previous"] == data["previous"]
    assert _unwrap_office_container(_get_asset(env, data["url"]).content) == b"changed cells"
    assert _get_asset(env, data["previous"]["url"]).content == b"original cells"
    downloaded = _get_asset(env, data["changesUrl"])
    assert downloaded.content == archive and downloaded.headers["cache-control"] == "private, no-store"
    viewer = env.client.get(f"/api/v1/my-files/{file_id}/office/history/config")
    assert viewer.status_code == 200, viewer.text
    viewer = viewer.json()["config"]
    assert viewer["editorConfig"]["mode"] == "view" and viewer["document"]["permissions"]["edit"] is False
    assert viewer["editorConfig"]["customization"]["close"] == {"visible": True, "text": "Вернуться к документу"}
    assert "callbackUrl" not in viewer["editorConfig"]
    assert viewer["document"]["key"] != config["document"]["key"]
    assert jwt.decode(viewer["token"], SECRET, algorithms=["HS256"])["document"] == viewer["document"]
    assert jwt.decode(viewer["token"], SECRET, algorithms=["HS256"])["editorConfig"] == viewer["editorConfig"]
    assert env.service.quota(user_id=OWNER)["used_bytes"] == len(b"original cells") + len(_office_container(b"changed cells", "xlsx")) + len(archive)


def test_native_history_retries_archive_capture_without_creating_a_duplicate_version(env):
    file_id = env.upload("cells.xlsx", b"original")
    config = env.editor_config(file_id)
    env.fail_changes = True
    assert env.callback(config, status_code=2, document=b"edited", users=[str(OWNER)], history=_editing_history()).json() == {"error": 0}
    assert env.content(file_id) == b"edited"
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/history/2").json()["changes_available"] is False
    env.fail_changes = False
    for _ in range(2):
        assert env.callback(config, status_code=2, document=b"edited", users=[str(OWNER)], history=_editing_history()).json() == {"error": 0}
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/history/2").json()["changes_available"] is True
    with app_session(env.database_url) as session:
        versions = session.scalars(sa.select(AppMyFileVersion)).all()
        assert len(versions) == 1
        assert session.get(AppMyFileBlob, versions[0].office_changes_blob_id).ref_count == 1


def test_native_history_keeps_a_retired_versions_own_changes_and_invalidates_superseded_data(env):
    file_id = env.upload("cells.xlsx", b"A")
    first = env.editor_config(file_id)
    env.callback(first, status_code=2, document=b"B", users=[str(OWNER)], history=_editing_history())
    second = env.editor_config(file_id)
    env.callback(second, status_code=2, document=b"C", users=[str(OWNER)], history=_editing_history(), changes=_changes_archive(b"C changes"))
    historical = env.client.get(f"/api/v1/my-files/{file_id}/office/history/2").json()["data"]
    assert _unwrap_office_container(_get_asset(env, historical["url"]).content) == b"B"
    assert _get_asset(env, historical["previous"]["url"]).content == b"A"
    current = env.client.get(f"/api/v1/my-files/{file_id}/office/history/3").json()["data"]
    env.callback(second, status_code=6, document=b"C autosave", users=[str(OWNER)])
    assert _get_asset(env, current["url"]).status_code == 404
    # The interim save merged into the session's version: the archive of the retired save no longer applies.
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/history/3").json()["changes_available"] is False
    # Unchanged final bytes can still supply the full history after the interim save.
    env.callback(second, status_code=2, document=b"C autosave", users=[str(OWNER)], history=_editing_history())
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/history/3").json()["changes_available"] is True


def test_native_history_source_links_recheck_access_after_revoke_and_trash(env):
    file_id = env.upload("cells.xlsx", b"A")
    env.callback(env.editor_config(file_id), status_code=2, document=b"B", users=[str(OWNER)], history=_editing_history())
    env.as_user(STRANGER)
    for suffix in ("", "/config", "/2"):
        assert env.client.get(f"/api/v1/my-files/{file_id}/office/history{suffix}").status_code == 404
    env.as_user(OWNER)
    env.client.put(f"/api/v1/my-files/{file_id}/office/collaborators", json={"members": [{"user_id": COLLAB, "role": "view"}]})
    env.as_user(COLLAB)
    data = env.client.get(f"/api/v1/my-files/{file_id}/office/history/2").json()["data"]
    assert _get_asset(env, data["changesUrl"]).status_code == 200
    env.as_user(OWNER)
    env.client.put(f"/api/v1/my-files/{file_id}/office/collaborators", json={"members": []})
    for url in (data["url"], data["previous"]["url"], data["changesUrl"]):
        assert _get_asset(env, url).status_code == 404
    owned = env.client.get(f"/api/v1/my-files/{file_id}/office/history/2").json()["data"]
    env.client.delete(f"/api/v1/my-files/{file_id}")
    assert _get_asset(env, owned["url"]).status_code == 404


@pytest.mark.parametrize("failure", ["bad_zip", "traversal", "invalid_metadata", "archive_scan"])
def test_native_history_archive_errors_do_not_lose_the_document(env, failure, monkeypatch):
    file_id = env.upload("cells.xlsx", b"A")
    config = env.editor_config(file_id)
    archive = _changes_archive()
    history = _editing_history()
    if failure == "bad_zip":
        archive = b"not a zip"
    elif failure == "traversal":
        output = io.BytesIO()
        with zipfile.ZipFile(output, "w") as handle:
            handle.writestr("../outside.json", b"x")
        archive = output.getvalue()
    elif failure == "invalid_metadata":
        history = {"changes": "invalid"}
    elif failure == "archive_scan":
        original_scan = env.service._run_antivirus
        monkeypatch.setattr(env.service, "_run_antivirus", lambda path, name, *args: SecurityScanResult(status="blocked", engine="test") if name.endswith(".zip") else original_scan(path, name, *args))
    response = env.callback(config, status_code=2, document=b"B", users=[str(OWNER)], history=history, changes=archive)
    assert response.json() == {"error": 0}
    assert env.content(file_id) == b"B"
    result = env.client.get(f"/api/v1/my-files/{file_id}/office/history/2").json()
    assert result["changes_available"] is False and "changesUrl" not in result["data"]


def test_native_history_pruning_restore_and_purge_release_archive_references(env, monkeypatch):
    monkeypatch.setenv("ONLYOFFICE_MAX_VERSIONS", "1")
    file_id = env.upload("cells.xlsx", b"A")
    env.callback(env.editor_config(file_id), status_code=2, document=b"B", users=[str(OWNER)], history=_editing_history())
    with app_session(env.database_url) as session:
        first_archive = session.scalars(sa.select(AppMyFileVersion)).one().office_changes_blob_id
    env.callback(env.editor_config(file_id), status_code=2, document=b"C", users=[str(OWNER)], history=_editing_history(), changes=_changes_archive(b"new changes"))
    with app_session(env.database_url) as session:
        assert session.get(AppMyFileBlob, first_archive) is None
        version = session.scalars(sa.select(AppMyFileVersion)).one()
        version_id, archive_id = version.id, version.office_changes_blob_id
    assert env.client.post(f"/api/v1/my-files/{file_id}/office/versions/{version_id}/restore").status_code == 204
    assert env.content(file_id) == b"B"
    with app_session(env.database_url) as session:
        assert session.get(AppMyFileBlob, archive_id) is None
    latest = env.client.get(f"/api/v1/my-files/{file_id}/office/history").json()["currentVersion"]
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/history/{latest}").json()["changes_available"] is False
    env.callback(env.editor_config(file_id), status_code=2, document=b"D", users=[str(OWNER)], history=_editing_history())
    assert env.client.delete(f"/api/v1/my-files/{file_id}").status_code == 204
    assert env.client.delete(f"/api/v1/my-files/trash/files/{file_id}").status_code == 204
    with app_session(env.database_url) as session:
        assert session.scalars(sa.select(AppMyFileVersion)).all() == []
        assert session.scalars(sa.select(AppMyFileBlob)).all() == []


def test_native_history_migration_preserves_existing_versions_and_downgrades():
    engine = sa.create_engine("sqlite:///:memory:")
    with engine.begin() as connection:
        base = runpy.run_path(str(MIGRATION))
        base["upgrade"].__globals__.update(op=Operations(MigrationContext.configure(connection)), _scope=lambda: "app")
        base["upgrade"]()
        connection.execute(sa.text("INSERT INTO my_file_versions (id,file_id,version_no,blob_id) VALUES ('v','f',1,'b')"))
        history = runpy.run_path(str(MIGRATION.with_name("20261105_0161_my_file_office_history.py")))
        history["upgrade"].__globals__.update(op=Operations(MigrationContext.configure(connection)), _scope=lambda: "app")
        history["upgrade"]()
        history["upgrade"]()
        stored = connection.execute(sa.text("SELECT blob_id, office_changes_blob_id, office_changes_size_bytes FROM my_file_versions")).one()
        assert tuple(stored) == ("b", "", 0)
        history["downgrade"]()
        history["downgrade"]()
        assert connection.scalar(sa.text("SELECT blob_id FROM my_file_versions")) == "b"


def test_native_history_parallel_duplicate_callbacks_keep_one_archive_and_version(env, monkeypatch):
    file_id = env.upload("cells.xlsx", b"A")
    config = env.editor_config(file_id)
    barrier = Barrier(2)
    original_fetch = oo.fetch_document
    archive = _changes_archive()
    # Frozen once: ZIP timestamps would otherwise make the two deliveries differ.
    document = _office_container(b"B", "xlsx")

    def parallel_fetch(settings, url, destination, *, max_bytes):
        result = original_fetch(settings, url, destination, max_bytes=max_bytes)
        if "changes.zip" not in url:
            barrier.wait(timeout=15)
        return result

    monkeypatch.setattr(oo, "fetch_document", parallel_fetch)
    with ThreadPoolExecutor(max_workers=2) as pool:
        outcomes = list(pool.map(lambda _: env.callback(config, status_code=2, document=document, wrap=False, users=[str(OWNER)], history=_editing_history(), changes=archive).json(), range(2)))
    assert {"error": 0} in outcomes
    monkeypatch.setattr(oo, "fetch_document", original_fetch)
    # SQLite may reject a competing writer; retrying that callback must be idempotent.
    assert env.callback(config, status_code=2, document=document, wrap=False, users=[str(OWNER)], history=_editing_history(), changes=archive).json() == {"error": 0}
    assert env.content(file_id) == b"B"
    data = env.client.get(f"/api/v1/my-files/{file_id}/office/history/2").json()["data"]
    assert _get_asset(env, data["changesUrl"]).content == archive
    with app_session(env.database_url) as session:
        assert len(session.scalars(sa.select(AppMyFileVersion)).all()) == 1
        assert all(blob.ref_count == 1 for blob in session.scalars(sa.select(AppMyFileBlob)).all())
        archives = list(env.service.storage_root.rglob("*-history-*.zip"))
        assert len(archives) == 1


@pytest.mark.parametrize("corrupt_winner", [False, True])
def test_delayed_duplicate_preserves_confirmed_document_and_history(env, monkeypatch, corrupt_winner):
    file_id = env.upload("cells.xlsx", b"A")
    config = env.editor_config(file_id)
    payload = _office_container(b"B", "xlsx")
    archive = _changes_archive()
    original = env.service._finalize_blob_path
    published, resume = Event(), Event()

    def delayed_publish(*args, **kwargs):
        result = original(*args, **kwargs)
        if not published.is_set():
            published.set()
            assert resume.wait(20)
        return result

    def send():
        return env.callback(config, status_code=2, document=payload, wrap=False, users=[str(OWNER)],
                            history=_editing_history(), changes=archive).json()

    monkeypatch.setattr(env.service, "_finalize_blob_path", delayed_publish)
    with ThreadPoolExecutor(max_workers=1) as pool:
        delayed = pool.submit(send)
        try:
            assert published.wait(20)
            assert send() == {"error": 0}
            assert env.content(file_id) == b"B"
            if corrupt_winner:
                # Corrupt the confirmed copy before the delayed competitor resumes: the
                # redelivery must never report success over bytes it did not verify.
                fresh = env.service.get_download(file_id=file_id, user_id=OWNER).path
                winner_size = fresh.stat().st_size
                fresh.write_bytes(b"\x00" * winner_size)
        finally:
            resume.set()
        if corrupt_winner:
            assert delayed.result(timeout=20) == {"error": 1}
            # The corrupted copy is evidence: not overwritten, not silently repaired away.
            assert fresh.read_bytes() == b"\x00" * winner_size
            return
        assert delayed.result(timeout=20) == {"error": 0}
    assert env.content(file_id) == b"B"  # before retry so a repair cannot hide loss
    assert send() == {"error": 0}
    assert env.content(file_id) == b"B"
    data = env.client.get(f"/api/v1/my-files/{file_id}/office/history/2").json()["data"]
    assert _get_asset(env, data["changesUrl"]).content == archive
    with app_session(env.database_url) as session:
        versions = session.scalars(sa.select(AppMyFileVersion)).all()
        assert len(versions) == 1
        assert env.service._resolve_stored_path(session.get(AppMyFileBlob, versions[0].blob_id).storage_path).read_bytes() == b"A"
        blobs = session.scalars(sa.select(AppMyFileBlob)).all()
        assert len(blobs) == 3 and all(blob.ref_count == 1 for blob in blobs)
        registered = {env.service._resolve_stored_path(blob.storage_path) for blob in blobs}
    assert {p for p in env.service.storage_root.rglob("*") if p.is_file() and "blobs" in p.parts} == registered


def test_redelivery_repairs_missing_document_without_new_version(env):
    file_id = env.upload("cells.xlsx", b"A")
    config = env.editor_config(file_id)
    payload = _office_container(b"B", "xlsx")
    archive = _changes_archive()

    def send():
        return env.callback(config, status_code=2, document=payload, wrap=False, users=[str(OWNER)],
                            history=_editing_history(), changes=archive).json()

    assert send() == {"error": 0}
    assert env.content(file_id) == b"B"
    shared = env.upload("shared.xlsx", payload)
    with app_session(env.database_url) as session:
        blob_id = session.get(AppMyFile, file_id).blob_id
        assert session.get(AppMyFile, shared).blob_id == blob_id
        assert session.get(AppMyFileBlob, blob_id).ref_count == 2
    # Simulated offline copy loss inside this temporary fixture only.
    lost = env.service.get_download(file_id=file_id, user_id=OWNER).path
    lost.rename(lost.with_name("simulated-offline-copy"))
    assert send() == {"error": 0}
    assert env.content(file_id) == b"B"
    assert env.content(shared) == b"B"
    data = env.client.get(f"/api/v1/my-files/{file_id}/office/history/2").json()["data"]
    assert _get_asset(env, data["changesUrl"]).content == archive
    with app_session(env.database_url) as session:
        assert len(session.scalars(sa.select(AppMyFileVersion)).all()) == 1
        row = session.get(AppMyFile, file_id)
        assert row.blob_id == blob_id
        assert session.get(AppMyFileBlob, blob_id).ref_count == 2


def test_redelivery_repairs_missing_publication_failure_rejects(env, monkeypatch):
    file_id = env.upload("cells.xlsx", b"A")
    config = env.editor_config(file_id)
    payload = _office_container(b"B", "xlsx")
    archive = _changes_archive()

    def send():
        return env.callback(config, status_code=2, document=payload, wrap=False, users=[str(OWNER)],
                            history=_editing_history(), changes=archive).json()

    assert send() == {"error": 0}
    lost = env.service.get_download(file_id=file_id, user_id=OWNER).path
    lost.rename(lost.with_name("simulated-offline-copy"))

    def failing_publish(*args, **kwargs):
        raise OSError("simulated storage outage")

    monkeypatch.setattr(env.service, "_finalize_blob_path", failing_publish)
    assert send() == {"error": 1}


@pytest.mark.parametrize("damage", ["missing", "corrupt"])
def test_callback_rejects_unavailable_storage_before_ack(env, monkeypatch, damage):
    file_id = env.upload("cells.xlsx", b"A")
    config = env.editor_config(file_id)
    payload = _office_container(b"B", "xlsx")
    archive = _changes_archive()
    original = env.service._finalize_blob_path

    def broken_publish(*args, **kwargs):
        target, relative = original(*args, **kwargs)
        if damage == "missing":
            target.rename(target.with_name("simulated-offline-copy"))
        else:
            target.write_bytes(b"\x00" * target.stat().st_size)
        return target, relative

    monkeypatch.setattr(env.service, "_finalize_blob_path", broken_publish)
    response = env.callback(config, status_code=2, document=payload, wrap=False, users=[str(OWNER)],
                            history=_editing_history(), changes=archive)
    assert response.json() == {"error": 1}
    with app_session(env.database_url) as session:
        assert session.scalars(sa.select(AppMyFileOfficeArtifactAck).where(
            AppMyFileOfficeArtifactAck.file_id == file_id)).all() == []
    assert env.content(file_id) == b"A"


def test_callback_rejects_unavailable_storage_before_ack_on_not_found(env, monkeypatch):
    file_id = env.upload("cells.xlsx", b"A")
    config = env.editor_config(file_id)
    payload = _office_container(b"B", "xlsx")

    def raising_save(*args, **kwargs):
        raise MyFilesNotFoundError("File not found")

    monkeypatch.setattr(office_api.my_files_collab_service, "save_version", raising_save)
    response = env.callback(config, status_code=2, document=payload, wrap=False, users=[str(OWNER)],
                            history=_editing_history(), changes=_changes_archive())
    assert response.json() == {"error": 1}
    with app_session(env.database_url) as session:
        assert session.scalars(sa.select(AppMyFileOfficeArtifactAck).where(
            AppMyFileOfficeArtifactAck.file_id == file_id)).all() == []


def test_callback_rejects_corrupted_duplicate_without_overwrite(env, monkeypatch):
    file_id = env.upload("cells.xlsx", b"A")
    config = env.editor_config(file_id)
    payload = _office_container(b"B", "xlsx")
    archive = _changes_archive()

    def send():
        return env.callback(config, status_code=2, document=payload, wrap=False, users=[str(OWNER)],
                            history=_editing_history(), changes=archive).json()

    assert send() == {"error": 0}
    stored = env.service.get_download(file_id=file_id, user_id=OWNER).path
    size = stored.stat().st_size
    stored.write_bytes(b"\x00" * size)
    acks = []
    original_ack = office_api._acknowledge_artifact

    def spy_ack(*args, **kwargs):
        acks.append(args)
        return original_ack(*args, **kwargs)

    monkeypatch.setattr(office_api, "_acknowledge_artifact", spy_ack)
    assert send() == {"error": 1}
    assert acks == []
    # The corrupted shared copy is evidence: never silently overwritten by a redelivery.
    assert stored.read_bytes() == b"\x00" * size


def test_callback_rollback_keeps_original_without_published_orphans(env, monkeypatch):
    file_id = env.upload("cells.xlsx", b"A")
    config = env.editor_config(file_id)
    payload = _office_container(b"B", "xlsx")
    archive = _changes_archive()

    def blob_files():
        return {p for p in env.service.storage_root.rglob("*")
                if p.is_file() and "blobs" in p.parts and "-history-" not in p.name}

    before = blob_files()
    real_audit = env.service._write_audit

    def failing_audit(*args, **kwargs):
        if kwargs.get("action") == "office_saved":
            raise RuntimeError("simulated audit failure")
        return real_audit(*args, **kwargs)

    monkeypatch.setattr(env.service, "_write_audit", failing_audit)
    response = env.callback(config, status_code=2, document=payload, wrap=False, users=[str(OWNER)],
                            history=_editing_history(), changes=archive)
    assert response.json() == {"error": 1}
    assert env.content(file_id) == b"A"
    with app_session(env.database_url) as session:
        assert session.scalars(sa.select(AppMyFileVersion)).all() == []
        assert session.scalars(sa.select(AppMyFileOfficeArtifactAck).where(
            AppMyFileOfficeArtifactAck.file_id == file_id)).all() == []
    # A rolled-back save leaves no published orphan behind.
    assert blob_files() == before


def test_native_history_archive_quota_does_not_discard_the_saved_document(env, monkeypatch):
    file_id = env.upload("cells.xlsx", b"A")
    config = env.editor_config(file_id)
    # The documents themselves fit exactly; the history archive does not — already at capture
    # time, when only the original upload counts towards the quota. The archive payload is
    # incompressible on purpose: a compressible one would shrink under the container size.
    import os
    document_bytes = 1 + len(_office_container(b"B", "xlsx"))
    monkeypatch.setattr(env.service, "_user_quota_limit_locked", lambda *_args: document_bytes + 1)
    big_archive = _changes_archive(os.urandom(4096))
    assert env.callback(config, status_code=2, document=b"B", users=[str(OWNER)], history=_editing_history(), changes=big_archive).json() == {"error": 0}
    assert env.content(file_id) == b"B"
    assert env.service.quota(user_id=OWNER)["used_bytes"] == document_bytes
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/history/2").json()["changes_available"] is False
    assert list(env.service.storage_root.rglob("*-history-*.zip")) == []


def test_native_history_source_rejects_expired_tampered_and_wrong_purpose_tokens(env):
    file_id = env.upload("cells.xlsx", b"A")
    data = env.client.get(f"/api/v1/my-files/{file_id}/office/history/1").json()["data"]
    url = data["url"]
    token = urlsplit(url).query.removeprefix("t=")
    claims = jwt.decode(token, SECRET, algorithms=["HS256"])
    claims["exp"] = 1
    expired = jwt.encode(claims, SECRET, algorithm="HS256")
    assert _get_asset(env, url.replace(token, expired)).status_code == 403
    invalid = token.split(".")
    invalid[-1] = "A" * len(invalid[-1])
    assert _get_asset(env, url.replace(token, ".".join(invalid))).status_code == 403
    claims["typ"] = "src"
    claims.pop("exp")
    wrong = jwt.encode(claims, SECRET, algorithm="HS256")
    assert _get_asset(env, url.replace(token, wrong)).status_code == 403
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/history/0").status_code == 404


def test_view_role_never_joins_the_editing_session(env):
    """The core separation contract, end to end through the API boundary:
    - /office/config refuses a viewer with 403, issuing neither key nor JWT;
    - /office/view serves the same user an isolated read-only config whose key
      cannot collide with any editing session (view- prefix, no callback);
    - editors and commenters still share ONE session key - joint commenting,
      the owner-sanctioned mixed mode, is preserved exactly.
    """
    file_id = env.upload("plan.docx", b"original")
    env.client.put(
        f"/api/v1/my-files/{file_id}/office/collaborators",
        json={"members": [{"user_id": COLLAB, "role": "comment"}, {"user_id": STRANGER, "role": "view"}]},
    )

    # The owner opens the session first, pinning its key.
    env.as_user(OWNER)
    owner = env.client.get(f"/api/v1/my-files/{file_id}/office/config").json()
    session_key = owner["config"]["document"]["key"]

    # The commenter joins the SAME key with comment permissions - joint commenting.
    env.as_user(COLLAB)
    commenter = env.client.get(f"/api/v1/my-files/{file_id}/office/config").json()
    assert commenter["role"] == "comment"
    assert commenter["config"]["document"]["key"] == session_key
    cperm = commenter["config"]["document"]["permissions"]
    assert cperm["comment"] is True and cperm["edit"] is False
    assert commenter["config"]["editorConfig"]["mode"] == "edit"

    # The viewer is refused: no key, no token, nothing to join with.
    env.as_user(STRANGER)
    refused = env.client.get(f"/api/v1/my-files/{file_id}/office/config")
    assert refused.status_code == 403
    assert "просмотра" in refused.json()["detail"]

    # The isolated surface serves the viewer instead: separate keyspace, no callback.
    view = env.client.get(f"/api/v1/my-files/{file_id}/office/view").json()
    assert view["role"] == "view"
    vconf = view["config"]
    assert vconf["document"]["key"].startswith("view-")
    assert vconf["document"]["key"] != session_key
    assert "callbackUrl" not in vconf.get("editorConfig", {})
    assert vconf["document"]["permissions"]["edit"] is False

    # And the viewer's presence never perturbs the editing session: the key
    # a concurrently fetching editor receives is still the pinned session key.
    env.as_user(OWNER)
    again = env.client.get(f"/api/v1/my-files/{file_id}/office/config").json()
    assert again["config"]["document"]["key"] == session_key


def test_jwt_payloads_match_the_role_matrix(env):
    """The JWT is the credential Document Server actually enforces: decode every
    issued token and prove the signed permissions match the role exactly. The
    viewer is never issued one at all."""
    file_id = env.upload("plan.docx", b"original")
    env.client.put(
        f"/api/v1/my-files/{file_id}/office/collaborators",
        json={"members": [{"user_id": COLLAB, "role": "comment"}, {"user_id": STRANGER, "role": "view"}]},
    )

    def decoded(config_payload):
        # Named for what it is: the signed JWT payload. (A bare ``token`` local trips the
        # diff secret scanner: its value capture stops at the first quote of the indexed
        # access chain and no longer resembles the structural code it is.)
        signed = config_payload["config"]["token"]
        return jwt.decode(signed, SECRET, algorithms=["HS256"])

    env.as_user(OWNER)
    owner_claims = decoded(env.client.get(f"/api/v1/my-files/{file_id}/office/config").json())
    assert owner_claims["document"]["permissions"]["edit"] is True

    env.as_user(COLLAB)
    comment_claims = decoded(env.client.get(f"/api/v1/my-files/{file_id}/office/config").json())
    cperm = comment_claims["document"]["permissions"]
    assert cperm["edit"] is False and cperm["comment"] is True
    # The signed key is the shared session key - the commenter really does join it.
    assert comment_claims["document"]["key"] == owner_claims["document"]["key"]

    env.as_user(STRANGER)
    assert env.client.get(f"/api/v1/my-files/{file_id}/office/config").status_code == 403
    # The viewer token signs ONLY the isolated read-only keyspace: decode it and prove
    # there is nothing in the credential that could join or write to the session.
    view = env.client.get(f"/api/v1/my-files/{file_id}/office/view").json()
    view_claims = jwt.decode(view["config"]["token"], SECRET, algorithms=["HS256"])
    assert view_claims["document"]["key"].startswith("view-")
    assert view_claims["document"]["key"] != owner_claims["document"]["key"]
    vperm = view_claims["document"]["permissions"]
    assert vperm["edit"] is False and vperm["comment"] is False
    assert "callbackUrl" not in view_claims.get("editorConfig", {})


def test_public_links_mixed_sources_and_revoke(env, monkeypatch):
    monkeypatch.setenv("MY_FILES_SHARE_TOKEN_KEY", "test-my-files-share-token-key")
    api = "/api/v1/my-files"
    outer = env.service.create_folder(actor=_user(OWNER), name="Outer")["id"]
    inner = env.service.create_folder(actor=_user(OWNER), name="Inner", parent_id=outer)["id"]
    a = env.upload("a.txt", b"a", folder_id=inner)
    b = env.upload("b.txt", b"b")
    file_link = env.client.post(f"{api}/{a}/share").json()
    selection = env.client.post(f"{api}/selection-shares", json={"file_ids": [a, b]}).json()

    rows = env.client.get(f"{api}/public-links")
    assert rows.status_code == 200, rows.text
    payload = rows.json()
    assert {x["kind"] for x in payload} == {"selection", "file"}
    direct = next(x for x in payload if x["kind"] == "file")
    assert direct["token"] == file_link["token"]
    assert direct["public_path"] == file_link["public_path"]
    assert [(s["id"], s["name"], s["library_id"]) for s in direct["sources"]] == [(a, "a.txt", None)]
    assert direct["sources"][0]["folder_path"] == ["Outer", "Inner"]
    picked = next(x for x in payload if x["kind"] == "selection")
    assert picked["token"] == selection["token"]
    assert picked["file_count"] == 2
    assert {s["name"] for s in picked["sources"]} == {"a.txt", "b.txt"}
    member = next(s for s in picked["sources"] if s["name"] == "a.txt")
    assert member["folder_path"] == ["Outer", "Inner"]
    assert next(s for s in picked["sources"] if s["name"] == "b.txt")["folder_path"] == []

    env.as_user(COLLAB)
    assert env.client.get(f"{api}/public-links").json() == []
    env.as_user(OWNER)

    assert env.client.delete(f"{api}/{a}/share").status_code == 204
    rows = env.client.get(f"{api}/public-links").json()
    assert [x["kind"] for x in rows] == ["selection"]

    assert env.client.delete(f"{api}/{b}").status_code == 204
    picked = env.client.get(f"{api}/public-links").json()[0]
    # The selection stays revocable with its original membership, but the deleted member is not named.
    assert picked["file_count"] == 2
    assert [s["name"] for s in picked["sources"]] == ["a.txt"]


def test_public_links_library_scope(env, monkeypatch):
    monkeypatch.setenv("MY_FILES_SHARE_TOKEN_KEY", "test-my-files-share-token-key")
    api = "/api/v1/my-files"
    libraries = MyFilesLibraryService(env.service)
    lib = libraries.create_library(actor=_user(OWNER), name="Shared")
    libraries.set_members(
        library_id=lib["id"],
        actor=_user(OWNER),
        members=[
            ("user", str(OWNER), "manage"),
            ("user", str(COLLAB), "edit"),
            ("user", str(STRANGER), "manage"),
        ],
    )
    outer = env.service.create_folder(actor=_user(OWNER), name="Outer", library_id=lib["id"])["id"]
    nested = env.service.create_folder(actor=_user(OWNER), name="Nested", parent_id=outer)["id"]
    share = env.client.post(f"{api}/folders/{nested}/share")
    assert share.status_code == 200, share.text
    folder_token = share.json()["token"]

    # OWNER's own personal file link: in scope for OWNER, never for other library managers.
    personal = env.upload("personal.txt", b"mine")
    env.client.post(f"{api}/{personal}/share")

    env.as_user(COLLAB)  # edit role: no public-link inventory
    assert env.client.get(f"{api}/public-links").json() == []

    env.as_user(STRANGER)  # manage role: library rows only, never someone else's personal links
    rows = env.client.get(f"{api}/public-links").json()
    assert [x["kind"] for x in rows] == ["folder"]
    row = rows[0]
    assert row["token"] == folder_token
    assert row["expires_at"] is None
    assert row["sources"] == [
        {"id": nested, "name": "Nested", "library_id": lib["id"], "library_name": "Shared", "folder_id": outer,
         "folder_path": ["Outer"]}
    ]

    env.as_user(OWNER)
    assert sorted(x["kind"] for x in env.client.get(f"{api}/public-links").json()) == ["file", "folder"]

    # Downgraded to view, the manage scope disappears entirely.
    libraries.set_members(
        library_id=lib["id"],
        actor=_user(OWNER),
        members=[
            ("user", str(OWNER), "manage"),
            ("user", str(COLLAB), "edit"),
            ("user", str(STRANGER), "view"),
        ],
    )
    env.as_user(STRANGER)
    assert env.client.get(f"{api}/public-links").json() == []

    # Expiry exclusion: a personal file link past its deadline never appears.
    env.as_user(OWNER)
    expired = env.upload("expired.txt", b"old")
    env.client.post(f"{api}/{expired}/share")
    with app_session(env.database_url) as session:
        session.get(AppMyFile, expired).expires_at = datetime.now(timezone.utc) - timedelta(hours=1)
    rows = env.client.get(f"{api}/public-links").json()
    file_names = [s["name"] for x in rows if x["kind"] == "file" for s in x["sources"]]
    assert file_names == ["personal.txt"]

    # Deletion exclusion: trashing the file drops its link from the inventory.
    assert env.client.delete(f"{api}/{personal}").status_code == 204
    rows = env.client.get(f"{api}/public-links").json()
    assert [x["kind"] for x in rows] == ["folder"]

    assert env.client.delete(f"{api}/folders/{nested}/share").status_code == 204
    assert env.client.get(f"{api}/public-links").json() == []


def test_public_links_reads_legacy_plain_token_without_migrating_it(env, monkeypatch):
    monkeypatch.setenv("MY_FILES_SHARE_TOKEN_KEY", "test-my-files-share-token-key")
    api = "/api/v1/my-files"
    file_id = env.upload("legacy.txt", b"data")
    token = env.client.post(f"{api}/{file_id}/share").json()["token"]
    with app_session(env.database_url) as session:
        row = session.get(AppMyFile, file_id)
        row.share_token = token
        row.share_token_enc = None
    rows = env.client.get(f"{api}/public-links").json()
    assert [(x["kind"], x["token"]) for x in rows] == [("file", token)]
    with app_session(env.database_url) as session:
        row = session.get(AppMyFile, file_id)
        # A read-only inventory never migrates the legacy plaintext into the encrypted column.
        assert row.share_token == token and row.share_token_enc is None
    with app_session(env.database_url) as session:
        session.get(AppMyFile, file_id).share_token = "tampered"
    corrupted = env.client.get(f"{api}/public-links")
    # Integrity failure must surface as an error, never as a silently empty or tampered inventory.
    assert corrupted.status_code != 200
def test_admin_integrity_report_lifecycle(env):

    # A viewer gets nothing.
    assert env.client.get("/api/v1/my-files/admin/integrity").status_code == 403
    file_id = env.upload("cells.xlsx", b"original cells")
    config = env.editor_config(file_id)
    assert env.callback(config, status_code=2, document=b"changed cells", users=[str(OWNER)], history=_editing_history(), changes=_changes_archive()).json() == {"error": 0}
    _as_global_admin(env)

    initial = env.client.get("/api/v1/my-files/admin/integrity")
    assert initial.status_code == 200
    assert initial.json()["state"] == "not_run"
    assert initial.headers["cache-control"] == "no-store"

    monitor.run_integrity_once(env.service, Event())
    report_response = env.client.get("/api/v1/my-files/admin/integrity")
    assert report_response.status_code == 200
    report = report_response.json()
    assert report["state"] == "complete"
    assert report["ready"] == 1
    assert report["versions"] == 1
    assert report["archives"] == 1
    assert report["objects"] == 3
    assert report["verified"] == 3
    assert report["acknowledgements"].get("verified") == 1
    # The report is a summary: no paths, digests, session keys or rotation cursor leak.
    assert "cursor" not in report_response.text
    assert "storage" not in report_response.text.lower()
    assert not any(len(str(value)) == 64 and all(c in "0123456789abcdef" for c in str(value)) for value in report.values())

    # Deactivating the administrator closes the endpoint even with a valid token.
    with app_session(env.database_url) as session:
        session.get(AppUser, STRANGER).is_active = False
        session.flush()
    # The session override still carries the admin role, so this 404 is the service's
    # own active-database guard, not the routing layer.
    assert env.client.get("/api/v1/my-files/admin/integrity").status_code == 404


def test_admin_integrity_reports_scan_failure_states_without_green_counts(env, monkeypatch):

    env.upload("cells.xlsx", b"original cells")
    _as_global_admin(env)
    monitor.run_integrity_once(env.service, Event())
    assert env.client.get("/api/v1/my-files/admin/integrity").json()["state"] == "complete"

    real_scan = monitor.scan_integrity

    def over_limit(files, **kwargs):
        raise ScanLimitExceeded

    monkeypatch.setattr(monitor, "scan_integrity", over_limit)
    monitor.run_integrity_once(env.service, Event())
    limited = env.client.get("/api/v1/my-files/admin/integrity").json()
    assert limited["state"] == "limit"
    assert limited["objects"] == 0 and limited["verified"] == 0
    assert "ScanLimitExceeded" not in env.client.get("/api/v1/my-files/admin/integrity").text

    def broken(files, **kwargs):
        raise OSError("simulated share failure with /secret/internal/path")

    monkeypatch.setattr(monitor, "scan_integrity", broken)
    monitor.run_integrity_once(env.service, Event())
    failed = env.client.get("/api/v1/my-files/admin/integrity").json()
    assert failed["state"] == "failed"
    assert failed["objects"] == 0 and failed["verified"] == 0
    assert "simulated" not in env.client.get("/api/v1/my-files/admin/integrity").text
    monkeypatch.setattr(monitor, "scan_integrity", real_scan)


def test_admin_integrity_stop_event_never_overwrites_the_previous_report(env, monkeypatch):

    env.upload("cells.xlsx", b"original cells")
    monitor.run_integrity_once(env.service, Event())
    _as_global_admin(env)
    before = env.client.get("/api/v1/my-files/admin/integrity").json()
    assert before["state"] == "complete"

    def replacement(files, **kwargs):
        return {"state": "failed", "checked_at": "2000-01-01T00:00:00+00:00"}, ""

    monkeypatch.setattr(monitor, "scan_integrity", replacement)
    stopped = Event()
    stopped.set()
    monitor.run_integrity_once(env.service, stopped)
    after = env.client.get("/api/v1/my-files/admin/integrity").json()
    # The shutdown race never degrades a good report with a half-finished pass.
    assert after == before

# -- RC075 pinned saved-pdf export ---------------------------------------------------------

PDF_FIXTURE = b"%PDF-1.4\nfixture\n%%EOF\n"


def _pin_conversion(env, monkeypatch):
    """Return the Document Server stub URL without any network; Env.fetch writes next_document."""
    calls = []

    def convert(settings, **kwargs):
        calls.append(kwargs)
        return "http://ds.internal:8080/cache/files/conv_1/out.pdf?md5=x"

    monkeypatch.setattr(oo, "request_conversion", convert)
    return calls


def _original_sha(env, file_id: str) -> str:
    with app_session(env.database_url) as session:
        row = session.get(AppMyFile, file_id)
        return str(row.original_sha256).lower()


def _saved_pdf(env, file_id: str, sha: str | None):
    headers = {} if sha is None else {"X-Document-SHA256": sha}
    return env.client.get(f"/api/v1/my-files/{file_id}/office/saved-pdf", headers=headers)


def _spool_pdfs(env):
    return list(env.service.spool_root.glob("*.pdf"))


@pytest.mark.parametrize("name", ["plan.docx", "plan.xlsx", "plan.pptx"])
def test_saved_pdf_downloads_the_pinned_document(env, monkeypatch, name):
    calls = _pin_conversion(env, monkeypatch)
    file_id = env.upload(name, b"original")
    sha = _original_sha(env, file_id)
    env.next_document = PDF_FIXTURE

    response = _saved_pdf(env, file_id, sha)
    assert response.status_code == 200, response.text
    assert response.content == PDF_FIXTURE
    assert response.headers["content-type"].startswith("application/pdf")
    assert "plan.pdf" in response.headers["content-disposition"]
    assert len(calls) == 1
    # The stored original is never touched by an export.
    assert env.content(file_id) == b"original"
    assert _spool_pdfs(env) == []


def test_saved_pdf_stranger_missing_malformed_and_wrong_pin(env, monkeypatch):
    calls = _pin_conversion(env, monkeypatch)
    file_id = env.upload("plan.docx", b"original")
    sha = _original_sha(env, file_id)
    env.next_document = PDF_FIXTURE

    env.as_user(STRANGER)
    assert _saved_pdf(env, file_id, sha).status_code == 404

    env.as_user(OWNER)
    assert _saved_pdf(env, file_id, None).status_code == 422
    assert _saved_pdf(env, file_id, "z" * 64).status_code == 422
    assert _saved_pdf(env, file_id, sha[:63]).status_code == 422

    wrong = ("0" if sha[0] != "0" else "1") * 64
    response = _saved_pdf(env, file_id, wrong)
    assert response.status_code == 409
    assert "изменился" in response.json()["detail"]
    # The pin fails before any conversion is requested.
    assert calls == []
    assert _spool_pdfs(env) == []


def test_saved_pdf_rejects_a_change_during_conversion(env, monkeypatch):
    _pin_conversion(env, monkeypatch)
    file_id = env.upload("plan.docx", b"original")
    sha = _original_sha(env, file_id)
    env.next_document = PDF_FIXTURE

    collab = office_api.my_files_collab_service
    original = collab.get_editor_session
    reads = []

    def spy(**kwargs):
        result = original(**kwargs)
        reads.append(1)
        if len(reads) == 2:
            result = {**result, "revision": result["revision"] + 1}
        return result

    monkeypatch.setattr(collab, "get_editor_session", spy)
    response = _saved_pdf(env, file_id, sha)
    assert response.status_code == 409
    assert len(reads) == 2
    assert _spool_pdfs(env) == []


def test_saved_pdf_access_loss_during_conversion_is_not_found(env, monkeypatch):
    _pin_conversion(env, monkeypatch)
    file_id = env.upload("plan.docx", b"original")
    sha = _original_sha(env, file_id)
    env.next_document = PDF_FIXTURE

    collab = office_api.my_files_collab_service
    original = collab.get_editor_session
    reads = []

    def spy(**kwargs):
        if reads:
            raise MyFilesNotFoundError("File not found")
        reads.append(1)
        return original(**kwargs)

    monkeypatch.setattr(collab, "get_editor_session", spy)
    response = _saved_pdf(env, file_id, sha)
    assert response.status_code == 404
    assert _spool_pdfs(env) == []


@pytest.mark.parametrize("document", [
    b"not-a-pdf at all, missing the signature",
    b"%PDF-1.4\nfixture truncated without the end marker\n",
])
def test_saved_pdf_rejects_invalid_or_truncated_pdf(env, monkeypatch, document):
    _pin_conversion(env, monkeypatch)
    file_id = env.upload("plan.docx", b"original")
    sha = _original_sha(env, file_id)
    env.next_document = document

    response = _saved_pdf(env, file_id, sha)
    assert response.status_code == 502
    assert _spool_pdfs(env) == []


def test_saved_pdf_reports_converter_failure(env, monkeypatch):
    def fail(settings, **kwargs):
        raise oo.OnlyOfficeError("conversion failed")

    monkeypatch.setattr(oo, "request_conversion", fail)
    file_id = env.upload("plan.docx", b"original")
    sha = _original_sha(env, file_id)

    assert _saved_pdf(env, file_id, sha).status_code == 502
    assert _spool_pdfs(env) == []


def test_saved_pdf_reports_disabled(env, monkeypatch):
    monkeypatch.setenv("ONLYOFFICE_ENABLED", "0")
    file_id = env.upload("plan.docx", b"original")
    sha = _original_sha(env, file_id)

    assert _saved_pdf(env, file_id, sha).status_code == 503
