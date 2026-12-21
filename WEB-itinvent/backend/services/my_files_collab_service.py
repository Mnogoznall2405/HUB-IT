"""Co-editing of My Files documents: collaborators, version history and saving edited content.

A version row owns one blob reference. Saving moves the file's current reference into a new
version row and gives the file a fresh reference to the edited content, so reference counts stay
balanced and the existing purge/expiry paths can release history through
``MyFilesService._release_file_collab_locked``.
"""
from __future__ import annotations

import hashlib
import logging
import uuid
from datetime import timedelta
from pathlib import Path
from typing import Any
from urllib.parse import quote

from sqlalchemy import delete, func, select
from sqlalchemy.exc import IntegrityError

from backend.appdb.db import app_session
from backend.appdb.models import (
    AppMyFile,
    AppMyFileBlob,
    AppMyFileCollaborator,
    AppMyFileFolder,
    AppMyFileFolderCollaborator,
    AppMyFileVersion,
    AppUser,
)
from backend.services import onlyoffice_service as oo
from backend.services import my_files_retention as retention
from backend.services.ooxml_validation import validate_or_raise
from backend.services.my_files_history_service import attach_history_locked, prepare_history
from backend.services.my_files_service import (
    STATUS_READY,
    STORAGE_OPTIMIZED_MEDIA,
    STORAGE_STORED,
    STORAGE_ZSTD,
    DownloadPayload,
    MyFilesNotFoundError,
    MyFilesRequestMeta,
    MyFilesValidationError,
    _coerce_utc,
    _normalize_text,
    _sha256_file,
    _utc_now,
    my_files_service,
)


logger = logging.getLogger("backend.services.my_files_collab_service")


class SavedDocumentChangedError(RuntimeError):
    pass

MAX_COLLABORATORS = 200

# A converted export must fit a single spool file; conversions run synchronously on Document Server.
EXPORT_MAX_BYTES = 200 * 1024 * 1024

# Saves of the same session merge into its version while the same editor keeps saving inside this
# window; a different author or a longer pause retires the previous content into a new version.
VERSION_MERGE_WINDOW_SEC = 600

INVITE_EVENT_TYPE = "my_files.collab_invited"
INVITE_ENTITY_TYPE = "my_file"


ROLE_LABELS = {oo.ROLE_EDIT: "правка", oo.ROLE_COMMENT: "комментарии", oo.ROLE_VIEW: "просмотр"}
_INVITE_TITLES = {
    oo.ROLE_EDIT: "Вам открыт документ для совместной правки",
    oo.ROLE_COMMENT: "Вам открыт документ для комментирования",
    oo.ROLE_VIEW: "Вам открыт документ для просмотра",
}


def _notify_invited(user_id: int, *, file_id: str, file_name: str, owner_label: str, role: str = oo.ROLE_EDIT) -> None:
    """Best effort: the access is already stored, a failed notification must not undo it."""
    try:
        from backend.services.hub_service import hub_service

        hub_service.create_user_notification(
            recipient_user_id=int(user_id),
            event_type=INVITE_EVENT_TYPE,
            title=_INVITE_TITLES.get(role, _INVITE_TITLES[oo.ROLE_EDIT]),
            body=f"{owner_label or 'Пользователь'} открыл(а) вам «{file_name}»"[:300],
            entity_type=INVITE_ENTITY_TYPE,
            entity_id=file_id,
        )
    except Exception:
        logger.warning("office.invite_notification_failed user_id=%s file_id=%s", user_id, file_id, exc_info=True)


FOLDER_INVITE_EVENT_TYPE = "my_files.folder_invited"
FOLDER_INVITE_ENTITY_TYPE = "my_file_folder"
_FOLDER_INVITE_TITLES = {
    oo.ROLE_EDIT: "Вам открыта папка для совместной правки",
    oo.ROLE_COMMENT: "Вам открыта папка для комментирования",
    oo.ROLE_VIEW: "Вам открыта папка для просмотра",
}


def _notify_folder_invited(
    user_id: int, *, folder_id: str, folder_name: str, owner_label: str, role: str = oo.ROLE_EDIT
) -> None:
    """Best effort, like :func:`_notify_invited`: the grant is already stored."""
    try:
        from backend.services.hub_service import hub_service

        hub_service.create_user_notification(
            recipient_user_id=int(user_id),
            event_type=FOLDER_INVITE_EVENT_TYPE,
            title=_FOLDER_INVITE_TITLES.get(role, _FOLDER_INVITE_TITLES[oo.ROLE_EDIT]),
            body=f"{owner_label or 'Пользователь'} открыл(а) вам папку «{folder_name}»"[:300],
            entity_type=FOLDER_INVITE_ENTITY_TYPE,
            entity_id=folder_id,
        )
    except Exception:
        logger.warning("office.folder_invite_notification_failed user_id=%s folder_id=%s", user_id, folder_id, exc_info=True)


def _size_label(value: int) -> str:
    size = float(max(0, int(value or 0)))
    for unit in ("Б", "КБ", "МБ", "ГБ"):
        if size < 1024 or unit == "ГБ":
            return f"{int(size)} {unit}" if unit == "Б" else f"{size:.1f} {unit}"
        size /= 1024
    return ""


def _user_labels(session, user_ids) -> list[str]:
    """``Full Name (login)`` for each id, ordered by name; unknown ids keep a numeric placeholder."""
    ids = sorted({int(uid) for uid in user_ids})
    if not ids:
        return []
    found = {
        int(uid): (_normalize_text(full_name), _normalize_text(username))
        for uid, username, full_name in session.execute(
            select(AppUser.id, AppUser.username, AppUser.full_name).where(AppUser.id.in_(ids))
        ).all()
    }
    labels = []
    for uid in ids:
        full_name, username = found.get(uid, ("", f"user-{uid}"))
        labels.append(f"{full_name} ({username})" if full_name and full_name != username else username)
    return sorted(labels, key=str.casefold)


class MyFilesCollabService:
    def __init__(self, files: Any = None) -> None:
        self._files_override = files

    @property
    def files(self):
        return self._files_override or my_files_service

    # -- access -----------------------------------------------------------------------------

    def _live_row_locked(self, session, file_id: str, *, for_update: bool = False) -> AppMyFile:
        row = session.get(AppMyFile, _normalize_text(file_id), with_for_update=for_update)
        now = _utc_now()
        if (
            row is None
            or row.deleted_at is not None
            or row.status != STATUS_READY
            or not self.files._security_scan_allows_access(row)
            or (_coerce_utc(row.expires_at) or now) <= now
        ):
            raise MyFilesNotFoundError("File not found")
        return row

    def _save_row_locked(self, session, file_id: str) -> AppMyFile:
        """A row that may still accept an editor save: trash keeps the blob until expiry or purge."""
        row = session.get(AppMyFile, _normalize_text(file_id))
        now = _utc_now()
        if (
            row is None
            or row.status != STATUS_READY
            or not self.files._security_scan_allows_access(row)
            or (_coerce_utc(row.expires_at) or now) <= now
        ):
            raise MyFilesNotFoundError("File not found")
        return row

    def _access_locked(self, session, file_id: str, user_id: int) -> tuple[AppMyFile, str]:
        """The live file and the caller's role: ``owner`` or the collaborator's ``edit``/``comment``/``view``."""
        row = self._live_row_locked(session, file_id)
        role = self.files.effective_role_locked(session, row, user_id)
        if not role:
            raise MyFilesNotFoundError("File not found")
        return row, role

    @staticmethod
    def _revision(session, file_id: str) -> int:
        return int(
            session.execute(
                select(func.coalesce(func.max(AppMyFileVersion.version_no), 0)).where(
                    AppMyFileVersion.file_id == file_id
                )
            ).scalar()
            or 0
        )

    def _session_mode(self, session, row: AppMyFile, document_key: str) -> str:
        """``new`` = first save of the editing session, ``same`` = later save of that session, else ``stale``."""
        if oo.build_document_key(row.id, self._revision(session, row.id)) == document_key:
            return "new"
        latest = session.scalars(
            select(AppMyFileVersion)
            .where(AppMyFileVersion.file_id == row.id)
            .order_by(AppMyFileVersion.version_no.desc())
            .limit(1)
        ).first()
        if latest is not None and _normalize_text(latest.session_key) == document_key:
            return "same"
        return "stale"

    # -- editor session ---------------------------------------------------------------------

    def get_editor_session(self, *, file_id: str, user_id: int, for_view: bool = False) -> dict[str, Any]:
        database_url = self.files._database_url_or_raise()
        with app_session(database_url) as session:
            row, role = self._access_locked(session, file_id, user_id)
            supported = oo.document_type_for(row.original_file_name) or (
                for_view and oo.viewable_document_type(row.original_file_name)
            )
            if not supported:
                raise MyFilesValidationError("This file type cannot be edited online")
            revision = self._revision(session, row.id)
            return {
                "file_id": row.id,
                "file_name": _normalize_text(row.original_file_name),
                "blob_id": _normalize_text(row.blob_id),
                "original_sha256": _normalize_text(row.original_sha256).lower(),
                "revision": revision,
                # Reuse the running session's key so this editor joins it instead of forking.
                "document_key": _normalize_text(row.office_session_key) or oo.build_document_key(file_id, revision),
                "role": role,
                "is_owner": int(row.owner_user_id) == int(user_id),
                "can_manage_access": self.files.may_manage_file_access_locked(session, row, user_id),
            }

    def rename_document(self, *, settings: oo.OnlyOfficeSettings, file_id: str, name: str,
                        actor: Any, meta: MyFilesRequestMeta | None = None) -> dict[str, Any]:
        user_id = int(actor.id)
        current = self.get_editor_session(file_id=file_id, user_id=user_id)
        if current["role"] != oo.ROLE_OWNER:
            raise MyFilesNotFoundError("File not found")
        suffix = Path(current["file_name"]).suffix
        title = str(name or "").strip()
        if title.lower().endswith(suffix.lower()):
            title = title[:-len(suffix)].strip()
        if not title or any(char in title for char in ("/", "\\", "\x00")):
            raise MyFilesValidationError("Укажите имя файла без пути")
        updated = self.files.update_file(actor=actor, file_id=file_id, name=title + suffix, meta=meta)
        # Each DB transaction has ended before any HTTP request. Re-read after delivery so a delayed
        # notification cannot leave the old title behind a concurrent rename in HUB.
        notified = False
        for _ in range(3):
            try:
                latest = self.get_editor_session(file_id=file_id, user_id=user_id)
                key = latest["document_key"]
                notified = oo.notify_document_title(settings, key=key, title=latest["file_name"])
                after = self.get_editor_session(file_id=file_id, user_id=user_id)
            except MyFilesNotFoundError:
                notified = False
                break
            updated["original_file_name"] = after["file_name"]
            updated["download_file_name"] = after["file_name"]
            if (latest["file_name"], latest["revision"]) == (after["file_name"], after["revision"]):
                break
            notified = False
        return {"file": updated, "editor_notified": notified}

    def resolve_source(self, *, file_id: str, blob_id: str) -> DownloadPayload:
        """Current content for Document Server; a token for superseded content stops working."""
        database_url = self.files._database_url_or_raise()
        with app_session(database_url) as session:
            row = self._live_row_locked(session, file_id)
            if _normalize_text(row.blob_id) != _normalize_text(blob_id):
                raise MyFilesNotFoundError("File not found")
            return self.files._download_payload_for_row_locked(session, row)

    def export_document(self, *, settings: oo.OnlyOfficeSettings, file_id: str, user_id: int,
                        output_format: str, expected_sha256: str | None = None) -> DownloadPayload:
        """Convert the HUB-saved content via ConvertService; the payload streams a spool file once."""
        output = str(output_format or "").strip().lower()
        if output not in oo.EXPORT_OUTPUT_TYPES:
            raise MyFilesValidationError("Этот формат экспорта не поддерживается")
        session = self.get_editor_session(file_id=file_id, user_id=user_id)
        if expected_sha256 is not None:
            if not session["is_owner"]:
                raise MyFilesNotFoundError("File not found")
            if not expected_sha256 or session["original_sha256"] != expected_sha256.lower():
                raise SavedDocumentChangedError()
        file_name = session["file_name"]
        output_ext, media_type = oo.EXPORT_OUTPUT_TYPES[output]
        source_token = oo.make_source_token(settings, file_id=file_id, blob_id=session["blob_id"])
        source_url = f"{settings.app_base_url}/api/v1/my-files/office/source?t={quote(source_token)}"
        key = hashlib.sha256(f"{file_id}:{session['revision']}:export:{output}".encode()).hexdigest()[:40]
        if expected_sha256 is not None:
            # A revision can coalesce while content changes; pin the cache key to the exact bytes.
            key = hashlib.sha256(f"{key}:{session['blob_id']}:{session['original_sha256']}".encode()).hexdigest()[:40]
        result_url = oo.request_conversion(
            settings,
            filetype=oo.editable_extension(file_name).lstrip("."),
            key=key,
            outputtype=output_ext,
            title=f"{Path(file_name).stem}.{output_ext}",
            url=source_url,
        )
        target = self.files.new_spool_path(f"export.{output_ext}")
        try:
            written = oo.fetch_document(settings, result_url, target, max_bytes=EXPORT_MAX_BYTES)
            if expected_sha256 is not None:
                with target.open("rb") as pdf:
                    if pdf.read(5) != b"%PDF-":
                        raise oo.OnlyOfficeError("Invalid PDF response")
                    pdf.seek(max(0, written - 1024))
                    if not pdf.read().rstrip().endswith(b"%%EOF"):
                        raise oo.OnlyOfficeError("Incomplete PDF response")
                latest = self.get_editor_session(file_id=file_id, user_id=user_id)
                if not latest["is_owner"]:
                    raise MyFilesNotFoundError("File not found")
                if any(latest[k] != session[k] for k in ("original_sha256", "file_name", "blob_id", "revision")):
                    raise SavedDocumentChangedError()
        except Exception:
            target.unlink(missing_ok=True)
            raise
        stem = Path(file_name).stem or "document"
        return DownloadPayload(
            path=target,
            mode=STORAGE_STORED,
            file_name=f"{stem}.{output_ext}",
            media_type=media_type,
            download_size_bytes=written,
            file_id=file_id,
            cleanup_after=True,
        )

    def note_save_error(self, *, file_id: str, document_key: str, event_status: int,
                        editor_user_ids: list[int], meta: MyFilesRequestMeta | None = None) -> None:
        """Journal a Document Server save failure (callback status 3/7).

        These events are the earliest signal of a degraded converter or full cache disk;
        during the 2026-12 incident they were silently swallowed. They belong in the file's
        audit feed so administrators can see the failure without parsing backend logs.
        """
        with app_session(self.files._database_url_or_raise()) as session:
            row = session.get(AppMyFile, _normalize_text(file_id))
            if row is None:
                return
            editor_id, editor_name, _authorised = self._resolve_editor(session, row, editor_user_ids)
            kind = "ошибка промежуточного сохранения" if event_status == oo.STATUS_FORCE_SAVE_ERROR else "ошибка сохранения"
            self.files._write_audit(
                session,
                action="office_save_error",
                row=row,
                actor_user_id=editor_id,
                actor_username=editor_name,
                meta=meta,
                details=(
                    f"Document Server сообщил об {kind}: правки сессии не были записаны на сервере редактирования. "
                    "Если ошибка повторяется, проверьте состояние Document Server."
                ),
            )

    def close_session(self, *, file_id: str, document_key: str) -> None:
        """Status 4: the session closed without saving; release the pinned key for the next editor."""
        database_url = self.files._database_url_or_raise()
        with app_session(database_url) as session:
            row = session.scalars(
                select(AppMyFile).where(AppMyFile.id == _normalize_text(file_id)).with_for_update()
            ).first()
            if row is not None and _normalize_text(row.office_session_key) == document_key:
                row.office_session_key = ""

    def resume_session(self, *, file_id: str, document_key: str) -> None:
        """Status 1: a session still alive on Document Server pins its key back after a transient close."""
        database_url = self.files._database_url_or_raise()
        with app_session(database_url) as session:
            row = session.scalars(
                select(AppMyFile).where(AppMyFile.id == _normalize_text(file_id)).with_for_update()
            ).first()
            if (
                row is None
                or row.deleted_at is not None
                or row.status != STATUS_READY
                or _normalize_text(row.office_session_key)
                or self._session_mode(session, row, document_key) == "stale"
            ):
                return
            row.office_session_key = document_key

    def request_checkpoint(self, *, settings: oo.OnlyOfficeSettings, file_id: str, user_id: int) -> str:
        """Browser heartbeat: ask Document Server to forcesave the live session. No transaction spans the HTTP call."""
        editor_session = self.get_editor_session(file_id=file_id, user_id=user_id)
        if editor_session["role"] not in oo.WRITING_ROLES:
            raise MyFilesNotFoundError("File not found")
        return oo.request_forcesave(settings, key=editor_session["document_key"], userdata=str(int(user_id)))

    def session_editors(self, *, settings: oo.OnlyOfficeSettings, file_id: str, user_id: int) -> dict[str, Any]:
        """Other people inside the live editor session; feeds the co-editing warning banner."""
        editor_session = self.get_editor_session(file_id=file_id, user_id=user_id)
        others = {
            uid
            for uid in oo.request_session_info(settings, key=editor_session["document_key"])
            if uid != str(int(user_id))
        }
        names: list[str] = []
        ids = sorted(int(uid) for uid in others if str(uid).isdigit())
        if ids:
            database_url = self.files._database_url_or_raise()
            with app_session(database_url) as session:
                names = _user_labels(session, ids)
        return {"others": names, "others_count": len(others)}

    # -- saving -----------------------------------------------------------------------------

    @staticmethod
    def _point_row_at_blob(row: AppMyFile, blob: AppMyFileBlob, *, size: int) -> None:
        row.blob_id = blob.id
        row.original_sha256 = blob.original_sha256
        row.original_size_bytes = int(size)
        row.storage_mode = blob.storage_mode
        row.stored_size_bytes = int(blob.stored_size_bytes or 0)
        row.download_mime_type = _normalize_text(blob.output_mime_type) or row.mime_type
        row.updated_at = _utc_now()

    def _prune_versions_locked(self, session, file_id: str, pending_deletes: list[Path]) -> None:
        keep = oo.load_settings().max_versions
        versions = session.scalars(
            select(AppMyFileVersion)
            .where(AppMyFileVersion.file_id == file_id)
            .order_by(AppMyFileVersion.version_no.asc())
        ).all()
        if len(versions) <= keep:
            return
        row = session.get(AppMyFile, file_id)
        library = self.files._library_by_owner_locked(session, row.owner_user_id) if row is not None else None
        pinned = retention.pins(session, file_id)
        expanded = retention.extended(session, library.id) if library is not None else False
        selected = retention.retained_ids(versions, keep=keep, pinned=pinned, expanded=expanded, now=_utc_now())
        for version in versions:
            if version.id in selected:
                continue
            self.files._release_blob_locked(session, version.blob_id, pending_deletes)
            if version.office_changes_blob_id:
                self.files._release_blob_locked(session, version.office_changes_blob_id, pending_deletes)
            session.delete(version)

    def _resolve_editor(self, session, row: AppMyFile, editor_user_ids: list[int]) -> tuple[int, str, bool]:
        """Editor to credit and whether the save is allowed.

        Document Server reports the last editor of the session; when it names users and none of them
        may edit the file any more (a collaborator removed mid-session), the save is rejected.
        """
        # a viewer cannot change the file; folder grants count like the file's own collaborators
        allowed = self.files.writer_ids_locked(session, row, oo.WRITING_ROLES)
        editor_id = next((uid for uid in reversed(editor_user_ids) if uid in allowed), int(row.owner_user_id))
        authorised = not editor_user_ids or any(uid in allowed for uid in editor_user_ids)
        user = session.get(AppUser, editor_id)
        return editor_id, _normalize_text(getattr(user, "username", "")) or f"user-{editor_id}", authorised

    def _save_lost(self, session, *, row: AppMyFile, editor_user_ids: list[int],
                   meta: MyFilesRequestMeta | None, file_id: str) -> str:
        """The file exists but can no longer take the save: record it instead of dropping it silently."""
        editor_id, editor_name, _authorised = self._resolve_editor(session, row, editor_user_ids)
        self.files._write_audit(
            session,
            action="office_save_lost",
            row=row,
            actor_user_id=editor_id,
            actor_username=editor_name,
            meta=meta,
            details="Правки не сохранены: файл удалён по сроку хранения или недоступен.",
        )
        logger.warning("office.save_lost file_id=%s", file_id)
        return "lost"

    def _save_stale(self, session, *, row: AppMyFile, editor_user_ids: list[int],
                    meta: MyFilesRequestMeta | None, file_id: str) -> str:
        editor_id, editor_name, _authorised = self._resolve_editor(session, row, editor_user_ids)
        self.files._write_audit(
            session,
            action="office_save_stale",
            row=row,
            actor_user_id=editor_id,
            actor_username=editor_name,
            meta=meta,
            details="Правки устаревшей сессии редактирования не применены к текущей версии.",
        )
        logger.warning("office.save_stale file_id=%s", file_id)
        return "stale"

    @staticmethod
    def _lock_save_row(session, file_id: str):
        # SQLite ignores FOR UPDATE and otherwise begins the transaction only on first DML.
        if session.get_bind().dialect.name == "sqlite":
            session.connection().exec_driver_sql("BEGIN IMMEDIATE")
        return session.get(AppMyFile, file_id, with_for_update=True)

    def save_version(
        self, *, file_id: str, document_key: str, spool_path: Path, editor_user_ids: list[int],
        meta: MyFilesRequestMeta | None = None, history=None, changes_path: Path | None = None,
        final: bool = True, content_sha256: str = "",
    ) -> str:
        content_sha256 = content_sha256 or _sha256_file(spool_path)[0]
        prepared = None
        owner_id = 0
        try:
            if history and changes_path:
                with app_session(self.files._database_url_or_raise()) as session:
                    try:
                        row = self._save_row_locked(session, file_id)
                    except MyFilesNotFoundError:
                        row = None
                    owner_id = int(row.owner_user_id) if row is not None else 0
                    eligible = (row is not None
                                and self._session_mode(session, row, document_key) != "stale"
                                and self._resolve_editor(session, row, editor_user_ids)[2])
                if eligible:
                    try:
                        prepared = prepare_history(self.files, owner_id=owner_id, history=history, changes_path=changes_path)
                    except Exception as exc:
                        # The edited document remains more important than optional editing data.
                        logger.warning("office.history_archive_unavailable file_id=%s reason=%s", file_id, type(exc).__name__)
            result, competing_copy = self._save_version(file_id=file_id, document_key=document_key,
                spool_path=spool_path, editor_user_ids=editor_user_ids, meta=meta,
                prepared_history=prepared, final=final, content_sha256=content_sha256)
            if result in ("saved", "unchanged") and competing_copy is not None:
                # A racing publication won the same content: this save now acknowledges those
                # bytes, so they are re-hashed once outside the transaction before any ack.
                winner_path, winner_digest, winner_size = competing_copy
                if _sha256_file(self.files._resolve_stored_path(winner_path)) != (winner_digest, winner_size):
                    raise MyFilesValidationError("Stored content failed integrity check")
            if result == "unchanged":
                pending = []
                with app_session(self.files._database_url_or_raise()) as session:
                    self._lock_save_row(session, file_id)
                    row = self._save_row_locked(session, file_id)
                    # A concurrent newer save may already have moved the row past this artifact:
                    # session bookkeeping and history belong only to the bytes they were made of.
                    if (self._session_mode(session, row, document_key) == "same"
                            and _normalize_text(row.original_sha256).lower() == content_sha256.lower()
                            and self._resolve_editor(session, row, editor_user_ids)[2]):
                        if final and _normalize_text(row.office_session_key) == document_key:
                            row.office_session_key = ""
                        session_versions = session.scalars(select(AppMyFileVersion).where(
                            AppMyFileVersion.file_id == file_id, AppMyFileVersion.session_key == document_key)
                            .order_by(AppMyFileVersion.version_no.desc())).all()
                        if session_versions:
                            attach_history_locked(self.files, session, row=row, transition=session_versions[0],
                                prepared=prepared if len(session_versions) == 1 else None,
                                pending_deletes=pending)
                self.files._delete_physical_files(pending)
            return result
        finally:
            if prepared:
                prepared.cleanup(self.files, owner_id)

    def _save_version(
        self,
        *,
        file_id: str,
        document_key: str,
        spool_path: Path,
        editor_user_ids: list[int],
        content_sha256: str,
        meta: MyFilesRequestMeta | None = None,
        prepared_history=None,
        final: bool = True,
    ) -> tuple[str, tuple[str, str, int] | None]:
        """Return the save status and, if another write won, its path, digest and size for verification.

        ``final`` marks the session-closing save. Every save retires the previous content into a
        restorable version, unless the same editor keeps saving inside ``VERSION_MERGE_WINDOW_SEC``:
        then the session's latest version is updated in place instead. A save that arrives for a
        missing row still raises ``MyFilesNotFoundError``; a row that can no longer take it (expired,
        purged, scan-blocked) is journaled as ``lost`` instead of dropping the edits silently.
        """
        files = self.files
        database_url = files._database_url_or_raise()
        normalized_id = _normalize_text(file_id)
        with app_session(database_url) as session:
            row = session.get(AppMyFile, normalized_id)
            if row is None:
                raise MyFilesNotFoundError("File not found")
            try:
                self._save_row_locked(session, normalized_id)
            except MyFilesNotFoundError:
                return self._save_lost(session, row=row, editor_user_ids=editor_user_ids,
                    meta=meta, file_id=normalized_id), None
            if self._session_mode(session, row, document_key) == "stale":
                return self._save_stale(session, row=row, editor_user_ids=editor_user_ids,
                    meta=meta, file_id=normalized_id), None
            owner_user_id = int(row.owner_user_id)
            file_name = _normalize_text(row.original_file_name)
            mime_type = _normalize_text(row.mime_type) or "application/octet-stream"
            current_sha = _normalize_text(row.original_sha256).lower()
            current_blob_id = _normalize_text(row.blob_id)
            current_size_bytes = int(row.original_size_bytes or 0)
            editor_id, editor_name, authorised = self._resolve_editor(session, row, editor_user_ids)
        if not authorised:
            logger.warning("office.save_forbidden file_id=%s users=%s", normalized_id, editor_user_ids)
            with app_session(database_url) as session:
                row = session.get(AppMyFile, normalized_id)
                if row is not None:
                    files._write_audit(
                        session,
                        action="office_save_denied",
                        row=row,
                        actor_user_id=int(editor_user_ids[-1]),
                        actor_username=", ".join(_user_labels(session, editor_user_ids))[:50],
                        meta=meta,
                        details="Правки не сохранены: у автора больше нет доступа к файлу.",
                    )
            return "forbidden", None

        new_sha, new_size = content_sha256.lower(), spool_path.stat().st_size
        # A starving converter emits structurally corrupt documents (truncated ZIP, missing
        # relationships, zero sheets). They must never replace the current content: rejecting
        # here propagates to the callback as {"error": 1} and Document Server keeps its copy.
        # An identical redelivery is trusted without revalidation unless a missing physical
        # copy forces the spool to become the repair payload (checked below).
        if new_sha != current_sha:
            validate_or_raise(spool_path, file_name=file_name, file_id=normalized_id)
        if current_size_bytes > 102400 and new_size * 10 < current_size_bytes:
            logger.warning(
                "office.save_shrunk_drastically file_id=%s old_size=%s new_size=%s",
                normalized_id, current_size_bytes, new_size,
            )
        files._scan_spool_payload(normalized_id, spool_path, file_name)

        final_path: Path | None = None
        relative_path = ""
        payload = None
        with app_session(database_url) as session:
            # A move to a library changes the file owner, not the blob or its other references.
            # A duplicate must verify the exact copy already linked to the file.
            if new_sha == current_sha:
                existing = session.get(AppMyFileBlob, current_blob_id) if current_blob_id else None
                if existing is None or _normalize_text(existing.original_sha256).lower() != new_sha:
                    raise MyFilesValidationError("Stored content is unavailable")
            else:
                existing = files._find_owner_blob(session, owner_user_id=owner_user_id, original_sha256=new_sha)
            publication_owner = int(existing.owner_user_id) if existing is not None else owner_user_id
            stored_path = _normalize_text(existing.storage_path) if existing is not None else ""
            stored_digest = _normalize_text(existing.stored_sha256) if existing is not None else ""
            stored_size = int(existing.stored_size_bytes or 0) if existing is not None else 0
            stored_mode = _normalize_text(existing.storage_mode) if existing is not None else ""
        usable = False
        resolved = None
        if stored_path:
            try:
                resolved = files._resolve_stored_path(stored_path)
            except MyFilesNotFoundError as exc:
                raise MyFilesValidationError("Stored content is unavailable") from exc
            if resolved.is_file():
                # A committed copy is trusted only byte-for-byte: a present but mismatched
                # digest is evidence of corruption and fails closed instead of overwriting.
                if _sha256_file(resolved) != (stored_digest, stored_size):
                    raise MyFilesValidationError("Stored content failed integrity check")
                if stored_mode == STORAGE_OPTIMIZED_MEDIA:
                    raise MyFilesValidationError("Stored content is unavailable")
                if stored_mode == STORAGE_STORED and (stored_digest != new_sha or stored_size != new_size):
                    raise MyFilesValidationError("Stored content failed integrity check")
                usable = True
        if not usable:
            if new_sha == current_sha:
                # The redelivered bytes become the repaired physical copy: validate them too.
                validate_or_raise(spool_path, file_name=file_name, file_id=normalized_id)
            payload = files._build_stored_payload(spool_path, file_name, mime_type, new_sha, new_size)
            final_path, relative_path = files._finalize_blob_path(
                payload, owner_user_id=publication_owner, original_sha256=new_sha
            )

        pending_deletes: list[Path] = []
        persisted_new_blob = False
        competing_copy: tuple[str, str, int] | None = None
        try:
            # publish_local_to_blob verifies the copy it writes; this single extra read covers
            # a destination that is corrupted or removed right after publication, before commit.
            if final_path is not None and _sha256_file(final_path) != (
                payload.stored_sha256, int(payload.stored_size_bytes or 0)
            ):
                raise MyFilesValidationError("Stored content failed integrity check")
            with app_session(database_url) as session:
                row = self._lock_save_row(session, normalized_id)
                if row is None:
                    raise MyFilesNotFoundError("File not found")
                try:
                    self._save_row_locked(session, normalized_id)
                except MyFilesNotFoundError:
                    return self._save_lost(session, row=row, editor_user_ids=editor_user_ids,
                        meta=meta, file_id=normalized_id), None
                if int(row.owner_user_id) != owner_user_id:
                    raise MyFilesValidationError("File owner changed during save")
                editor_id, editor_name, authorised = self._resolve_editor(session, row, editor_user_ids)
                if not authorised:
                    return "forbidden", None
                mode = self._session_mode(session, row, document_key)
                if mode == "stale":
                    return self._save_stale(session, row=row, editor_user_ids=editor_user_ids,
                        meta=meta, file_id=normalized_id), None
                unchanged = _normalize_text(row.original_sha256).lower() == new_sha
                if unchanged:
                    blob = session.get(AppMyFileBlob, row.blob_id, with_for_update=True) if row.blob_id else None
                    if (blob is None or _normalize_text(blob.original_sha256).lower() != new_sha
                            or int(blob.owner_user_id) != publication_owner):
                        raise MyFilesValidationError("Stored content is unavailable")
                else:
                    if new_sha == current_sha:
                        # An unchanged redelivery cannot roll a newer save back while verification runs.
                        raise MyFilesValidationError("Document changed during redelivery")
                    blob = files._find_owner_blob(
                        session, owner_user_id=owner_user_id, original_sha256=new_sha, for_update=True
                    )
                if blob is not None:
                    if final_path is not None and payload is not None:
                        # Published because the committed copy was missing: repair it with the
                        # identical candidate under the row lock, never touching a live copy.
                        adopted = files._adopt_missing_blob_locked(blob, payload, relative_path)
                        if adopted:
                            session.flush()
                            persisted_new_blob = True
                        else:
                            # A racing publication already holds the same content: only bytes
                            # verified before acknowledgement may be reported as stored.
                            if blob.storage_mode == STORAGE_STORED and (
                                _normalize_text(blob.stored_sha256) != new_sha
                                or int(blob.stored_size_bytes or 0) != new_size
                            ):
                                raise MyFilesValidationError("Stored content failed integrity check")
                            competing_copy = (
                                _normalize_text(blob.storage_path),
                                _normalize_text(blob.stored_sha256),
                                int(blob.stored_size_bytes or 0),
                            )
                    elif (_normalize_text(blob.storage_path) != stored_path
                            or resolved is None or not resolved.is_file()):
                        # The verified path drifted or disappeared under us: nothing was re-hashed
                        # inside this transaction, so fail closed and let the redelivery re-verify.
                        raise MyFilesValidationError("Stored content is unavailable")
                # Another callback may have saved the same content before we acquired the lock.
                if unchanged:
                    if final and _normalize_text(row.office_session_key) == document_key:
                        row.office_session_key = ""
                    return "unchanged", competing_copy
                revision = self._revision(session, normalized_id)
                session_versions = (
                    session.scalars(
                        select(AppMyFileVersion)
                        .where(AppMyFileVersion.file_id == normalized_id, AppMyFileVersion.session_key == document_key)
                        .order_by(AppMyFileVersion.version_no.desc())
                    ).all()
                    if mode == "same"
                    else []
                )
                latest_session = session_versions[0] if session_versions else None
                now = _utc_now()
                # The same editor saving inside the merge window extends the session's version in place;
                # another author or a long pause retires the previous content into a restorable version.
                create = mode == "new" or not (
                    latest_session is not None
                    and int(latest_session.created_by_user_id or 0) == editor_id
                    and latest_session.created_at is not None
                    and now - _coerce_utc(latest_session.created_at) < timedelta(seconds=VERSION_MERGE_WINDOW_SEC)
                )
                old_size = int(row.original_size_bytes or 0)
                growth = new_size if create else new_size - old_size
                if create and mode == "same" and growth > 0 and (
                    files._quota_used_locked(session, owner_user_id) + growth
                    > files._user_quota_limit_locked(session, owner_user_id)
                ):
                    # A checkpoint that does not fit as its own version still merges into the session's one.
                    create = False
                    growth = new_size - old_size
                    logger.warning("office.version_skipped_quota file_id=%s", normalized_id)
                if growth > 0 and (
                    files._quota_used_locked(session, owner_user_id) + growth
                    > files._user_quota_limit_locked(session, owner_user_id)
                ):
                    raise MyFilesValidationError("User storage quota exceeded")
                if blob is not None:
                    files._add_blob_reference_locked(session, blob)
                else:
                    if payload is None or final_path is None:
                        raise MyFilesValidationError("Stored content is unavailable")
                    blob = AppMyFileBlob(
                        id=uuid.uuid4().hex,
                        owner_user_id=owner_user_id,
                        original_sha256=new_sha.lower(),
                        storage_path=relative_path,
                        storage_mode=payload.mode,
                        stored_sha256=payload.stored_sha256,
                        original_size_bytes=new_size,
                        stored_size_bytes=payload.stored_size_bytes,
                        output_mime_type=payload.output_mime_type,
                        output_extension=payload.output_extension,
                        ref_count=1,
                        created_at=now,
                        updated_at=now,
                        last_used_at=now,
                    )
                    try:
                        with session.begin_nested():
                            session.add(blob)
                            session.flush()
                        persisted_new_blob = True
                    except IntegrityError as exc:
                        raise MyFilesValidationError("Failed to persist the edited content") from exc
                previous_blob_id = _normalize_text(row.blob_id)
                if create:
                    # The file's reference to the old content moves into the history row.
                    transition = AppMyFileVersion(
                            id=uuid.uuid4().hex,
                            file_id=normalized_id,
                            version_no=revision + 1,
                            blob_id=previous_blob_id,
                            original_sha256=_normalize_text(row.original_sha256),
                            original_size_bytes=int(row.original_size_bytes or 0),
                            session_key=document_key,
                            created_by_user_id=editor_id,
                            created_by_username=editor_name[:50],
                            created_at=now,
                    )
                    session.add(transition)
                    session.flush()
                    self._point_row_at_blob(row, blob, size=new_size)
                    detail = (
                        f"Изменения сохранены, прежнее содержимое осталось как версия №{revision + 1}. "
                        f"Размер: {_size_label(old_size)} → {_size_label(new_size)}."
                        if final else
                        f"Промежуточное сохранение, прежнее содержимое осталось как версия №{revision + 1}. "
                        f"Размер: {_size_label(old_size)} → {_size_label(new_size)}."
                    )
                else:
                    transition = latest_session
                    # Autosave of an open session: replace the content saved earlier in that session.
                    self._point_row_at_blob(row, blob, size=new_size)
                    files._release_blob_locked(session, previous_blob_id, pending_deletes)
                    detail = (
                        f"Дополнены изменения той же сессии редактирования. "
                        f"Размер: {_size_label(old_size)} → {_size_label(new_size)}."
                    )
                if int(row.owner_user_id) > 0 and int(row.retention_days or 0) > 0:
                    # An open editing session keeps a personal file alive: each save renews its window.
                    extended = now + timedelta(days=int(row.retention_days))
                    row.expires_at = max(_coerce_utc(row.expires_at) or extended, extended)
                if not final:
                    row.office_session_key = document_key
                elif _normalize_text(row.office_session_key) == document_key:
                    row.office_session_key = ""
                if transition:
                    # The whole-session archive explains the transition only when the session produced
                    # a single version; sharing it with a mid-session checkpoint would misattribute it.
                    attach_history_locked(files, session, row=row, transition=transition,
                        prepared=prepared_history if len(session_versions) + int(create) == 1 else None,
                        pending_deletes=pending_deletes)
                self._prune_versions_locked(session, normalized_id, pending_deletes)
                files._queue_preview_for_row_locked(session, row)
                if row.deleted_at is not None:
                    detail += " Файл в корзине: правки сохранены, восстановите файл, чтобы продолжить работу."
                files._write_audit(
                    session,
                    action="office_saved",
                    row=row,
                    actor_user_id=editor_id,
                    actor_username=editor_name,
                    meta=meta,
                    details=detail,
                )
        except Exception:
            if persisted_new_blob and final_path is not None:
                # The commit may have succeeded even if the response was lost. Never
                # remove an adopted path unless a fresh transaction proves it unused.
                with app_session(database_url) as check:
                    persisted_new_blob = check.scalar(select(AppMyFileBlob.id).where(
                        AppMyFileBlob.owner_user_id == publication_owner,
                        AppMyFileBlob.storage_path == relative_path,
                    ).limit(1)) is not None
            raise
        finally:
            if final_path is not None and not persisted_new_blob:
                files._delete_physical_file(final_path)
        files._delete_physical_files(pending_deletes)
        return "saved", competing_copy

    # -- version history --------------------------------------------------------------------

    def list_versions(self, *, file_id: str, user_id: int) -> dict[str, Any]:
        """Retired versions (newest first) with who wrote each one, plus the current content.

        A version row stores the editor whose save retired it, so the author of a version is the editor
        recorded on the previous row (the uploader for the first one) and the author of the current
        content is the editor on the newest row.
        """
        database_url = self.files._database_url_or_raise()
        with app_session(database_url) as session:
            row, _role = self._access_locked(session, file_id, user_id)
            versions = session.scalars(
                select(AppMyFileVersion)
                .where(AppMyFileVersion.file_id == row.id)
                .order_by(AppMyFileVersion.version_no.asc())
            ).all()
            uploader = _normalize_text(row.owner_username)
            if row.uploaded_by_user_id:
                uploader_user = session.get(AppUser, int(row.uploaded_by_user_id))
                uploader = _normalize_text(getattr(uploader_user, "username", "")) or uploader
            created_at = _coerce_utc(row.created_at)
            author, authored_at = uploader, created_at
            can_pin = self.files.may_act_locked(session, user_id, row.owner_user_id, "manage")
            pinned_ids = retention.pins(session, row.id)
            items: list[dict[str, Any]] = []
            previous_no = 0  # the upload itself is the synthetic version 0
            for version in versions:
                # Attribution chains through the previous row; a numbering gap (pruned rows)
                # means the author of this content is unprovable — never inherit across it.
                if int(version.version_no) != previous_no + 1:
                    item_author, item_authored_at = "Автор не указан", None
                else:
                    item_author, item_authored_at = author, authored_at
                items.append(
                    {
                        "id": version.id,
                        "version_no": int(version.version_no),
                        "size_bytes": int(version.original_size_bytes or 0),
                        "replaced_by": _normalize_text(version.created_by_username),
                        "replaced_at": _coerce_utc(version.created_at),
                        "author": item_author,
                        "authored_at": item_authored_at,
                        "pinned": version.id in pinned_ids,
                    }
                )
                author = _normalize_text(version.created_by_username) or author
                authored_at = _coerce_utc(version.created_at)
                previous_no = int(version.version_no)
            items.reverse()
            current = {
                "author": author,
                "authored_at": _coerce_utc(row.updated_at) or authored_at,
                "size_bytes": int(row.original_size_bytes or 0),
            }
            return {"items": items, "current": current, "can_pin": can_pin}

    def set_version_pin(
        self,
        *,
        file_id: str,
        version_id: str,
        pinned: bool,
        user_id: int,
        actor: Any = None,
        meta: MyFilesRequestMeta | None = None,
    ) -> None:
        """Pin or unpin a retired version against pruning. Manage-level access only; the pins
        document is keyed by the immutable file id, so it survives renames and moves."""
        file_id = _normalize_text(file_id)
        with app_session(self.files._database_url_or_raise()) as session:
            self._lock_save_row(session, file_id)
            row, _role = self._access_locked(session, file_id, user_id)
            if not self.files.may_act_locked(session, user_id, row.owner_user_id, "manage"):
                raise MyFilesNotFoundError("Version not found")
            version = session.get(AppMyFileVersion, _normalize_text(version_id))
            if version is None or version.file_id != row.id:
                raise MyFilesNotFoundError("Version not found")
            ids = retention.pins(session, row.id)
            if bool(pinned) == (version.id in ids):
                return
            if pinned:
                ids.add(version.id)
            else:
                ids.discard(version.id)
            retention.save_option(session, retention.pins_key(row.id), {"ids": sorted(ids)} if ids else None)
            self.files._write_audit(
                session,
                action="office_pinned" if pinned else "office_unpinned",
                row=row,
                actor=actor,
                meta=meta,
                details=f"Версия №{int(version.version_no)}",
            )

    def get_version_download(self, *, file_id: str, version_id: str, user_id: int) -> DownloadPayload:
        """Content of a retired version for the owner or a collaborator."""
        files = self.files
        database_url = files._database_url_or_raise()
        with app_session(database_url) as session:
            row, _role = self._access_locked(session, file_id, user_id)
            version = session.get(AppMyFileVersion, _normalize_text(version_id))
            if version is None or version.file_id != row.id:
                raise MyFilesNotFoundError("Version not found")
            blob = session.get(AppMyFileBlob, _normalize_text(version.blob_id))
            if blob is None:
                raise MyFilesNotFoundError("Version not found")
            path = files._resolve_stored_path(blob.storage_path)
            if not path.exists() or not path.is_file():
                raise MyFilesNotFoundError("Version not found")
            download_size = int(version.original_size_bytes or 0)
            if blob.storage_mode == STORAGE_OPTIMIZED_MEDIA:
                download_size = int(blob.stored_size_bytes or 0)
            base_name = _normalize_text(row.download_file_name) or _normalize_text(row.original_file_name) or "file"
            stem, dot, extension = base_name.rpartition(".")
            versioned_name = f"{stem} (версия {int(version.version_no)}).{extension}" if dot and stem else f"{base_name} (версия {int(version.version_no)})"
            return DownloadPayload(
                path=path,
                mode=_normalize_text(blob.storage_mode) or STORAGE_STORED,
                file_name=versioned_name,
                media_type=_normalize_text(row.download_mime_type) or "application/octet-stream",
                download_size_bytes=download_size,
                file_id=row.id,
            )

    def restore_version(
        self,
        *,
        file_id: str,
        version_id: str,
        user_id: int,
        actor: Any = None,
        meta: MyFilesRequestMeta | None = None,
    ) -> None:
        def identity(blob, version):
            return (
                blob.id, blob.storage_path, blob.stored_sha256, blob.stored_size_bytes,
                blob.storage_mode, blob.original_sha256, blob.original_size_bytes,
                version.original_sha256, version.original_size_bytes,
            )

        files = self.files
        file_id = _normalize_text(file_id)
        database_url = files._database_url_or_raise()
        pending_deletes: list[Path] = []
        # Phase 1 — short authorized read: capture the version's storage identity, then prove
        # the physical copy byte-for-byte OUTSIDE the write lock. Fail closed on corruption.
        with app_session(database_url) as session:
            row, role = self._access_locked(session, file_id, user_id)
            if role not in oo.EDITING_ROLES:
                raise MyFilesValidationError("Your access level does not allow restoring versions")
            # A restore verified against this exact file state; the write phase must
            # prove nothing moved underneath while hashing happened outside the lock.
            row_state = (
                _normalize_text(row.blob_id),
                _normalize_text(row.original_sha256),
                _normalize_text(row.office_session_key),
                self._revision(session, row.id),
            )
            version = session.get(AppMyFileVersion, _normalize_text(version_id))
            if version is None or version.file_id != row.id:
                raise MyFilesNotFoundError("Version not found")
            blob = session.get(AppMyFileBlob, version.blob_id)
            if blob is None:
                raise MyFilesNotFoundError("Version not found")
            snapshot = identity(blob, version)
            stored_path = _normalize_text(blob.storage_path)
            stored_sha = _normalize_text(blob.stored_sha256).lower()
            stored_size = int(blob.stored_size_bytes or 0)
            stored_mode = _normalize_text(blob.storage_mode)
            blob_original_sha = _normalize_text(blob.original_sha256).lower()
            blob_original_size = int(blob.original_size_bytes or 0)
            version_sha = _normalize_text(version.original_sha256).lower()
            version_size = int(version.original_size_bytes or 0)
        # The version row and its blob must agree on the original content, and only
        # representations we can verify byte-for-byte are restorable at all.
        if blob_original_sha != version_sha or blob_original_size != version_size:
            raise MyFilesValidationError("Stored content failed integrity check")
        if stored_mode not in (STORAGE_STORED, STORAGE_ZSTD):
            raise MyFilesValidationError("Stored content failed integrity check")
        # Uncompressed storage keeps the original bytes: the stored representation
        # must BE the original, otherwise a byte swap hidden under a consistent
        # stored digest would restore corrupted content.
        if stored_mode == STORAGE_STORED and (stored_sha, stored_size) != (version_sha, version_size):
            raise MyFilesValidationError("Stored content failed integrity check")
        try:
            path = files._resolve_stored_path(stored_path)
            # Every restorable object first proves its stored bytes against the
            # registered stored digest — compressed copies included.
            if not path.is_file() or _sha256_file(path) != (stored_sha, stored_size):
                raise MyFilesValidationError("Stored content failed integrity check")
            if stored_mode == STORAGE_ZSTD:
                # Stored bytes are compressed: the proof runs over the decompressed
                # original stream, bounded at one byte past the expected size.
                digest = hashlib.sha256()
                read = 0
                for chunk in files.iter_zstd_download(path, end=version_size + 1):
                    digest.update(chunk)
                    read += len(chunk)
                if read != version_size or digest.hexdigest() != version_sha:
                    raise MyFilesValidationError("Stored content failed integrity check")
        except MyFilesValidationError:
            raise
        except Exception:
            # Decode failures, missing shares and invalid paths all mean the same
            # thing to the caller: this copy cannot be proven. No internal paths leak.
            raise MyFilesValidationError("Stored content failed integrity check") from None
        with app_session(database_url) as session:
            row = self._lock_save_row(session, file_id)
            if row is None:
                raise MyFilesNotFoundError("File not found")
            row, role = self._access_locked(session, file_id, user_id)
            if role not in oo.EDITING_ROLES:
                raise MyFilesValidationError("Your access level does not allow restoring versions")
            if (
                _normalize_text(row.blob_id),
                _normalize_text(row.original_sha256),
                _normalize_text(row.office_session_key),
                self._revision(session, row.id),
            ) != row_state:
                # A concurrent save or session moved the file while verification ran
                # outside the lock: restoring now would roll that work back.
                raise MyFilesValidationError("Document changed during restore")
            version = session.get(AppMyFileVersion, _normalize_text(version_id))
            if version is None or version.file_id != row.id:
                raise MyFilesNotFoundError("Version not found")
            blob = session.get(AppMyFileBlob, version.blob_id)
            if blob is None:
                raise MyFilesNotFoundError("Version not found")
            if identity(blob, version) != snapshot:
                # The verified copy changed identity under us: nothing was re-hashed inside
                # this transaction, so fail closed and let the retry re-verify.
                raise MyFilesValidationError("Stored content changed during restore")
            if _normalize_text(version.blob_id) == _normalize_text(row.blob_id):
                raise MyFilesValidationError("This version is already current")
            editor_id = int(user_id)
            user = session.get(AppUser, editor_id)
            editor_name = _normalize_text(getattr(user, "username", "")) or f"user-{editor_id}"
            revision = self._revision(session, row.id)
            library = files._library_by_owner_locked(session, row.owner_user_id)
            keep_source = version.id in retention.pins(session, row.id) or (
                library is not None and retention.extended(session, library.id)
            )
            if keep_source:
                # A pinned or retention-covered version survives the restore: the row now
                # references the same bytes twice, so usage grows by its size. Quota is
                # checked before the retired-current version joins the accounting.
                files._lock_reservation_locked(session, row.owner_user_id)
                if (
                    files._quota_used_locked(session, row.owner_user_id) + int(version.original_size_bytes or 0)
                    > files._user_quota_limit_locked(session, row.owner_user_id)
                ):
                    raise MyFilesValidationError("User storage quota exceeded")
            session.add(
                AppMyFileVersion(
                    id=uuid.uuid4().hex,
                    file_id=row.id,
                    version_no=revision + 1,
                    blob_id=_normalize_text(row.blob_id),
                    original_sha256=_normalize_text(row.original_sha256),
                    original_size_bytes=int(row.original_size_bytes or 0),
                    session_key="",
                    created_by_user_id=editor_id,
                    created_by_username=editor_name[:50],
                    created_at=_utc_now(),
                )
            )
            session.flush()
            restored_size = int(version.original_size_bytes or 0)
            restored_no = int(version.version_no)
            if keep_source:
                files._add_blob_reference_locked(session, blob)
            else:
                if version.office_changes_blob_id:
                    files._release_blob_locked(session, version.office_changes_blob_id, pending_deletes)
                session.delete(version)
                session.flush()
            row.office_session_key = ""
            self._point_row_at_blob(row, blob, size=restored_size)
            self._prune_versions_locked(session, row.id, pending_deletes)
            files._queue_preview_for_row_locked(session, row)
            files._write_audit(
                session,
                action="office_restored",
                row=row,
                actor=actor,
                meta=meta,
                details=(
                    f"Возвращена версия №{restored_no} ({_size_label(restored_size)}); "
                    f"текущее содержимое сохранено как версия №{revision + 1}."
                ),
            )
        files._delete_physical_files(pending_deletes)

    # -- collaborators ----------------------------------------------------------------------

    def _owned_row_locked(self, session, file_id: str, owner_user_id: int, *, for_update: bool = False) -> AppMyFile:
        row = self._live_row_locked(session, file_id, for_update=for_update)
        if not self.files.may_manage_file_access_locked(session, row, owner_user_id):
            raise MyFilesNotFoundError("File not found")
        return row

    def collaborator_settings(self, *, file_id: str, user_id: int) -> dict[str, Any]:
        with app_session(self.files._database_url_or_raise()) as session:
            row = self._owned_row_locked(session, file_id, user_id)
            library = self.files._library_by_owner_locked(session, row.owner_user_id)
            owner_id = int(row.uploaded_by_user_id or 0) if library else int(row.owner_user_id)
            owner = session.get(AppUser, owner_id) if owner_id > 0 else None
            chain = self.files._folder_chain_locked(session, row.folder_id, row.owner_user_id)
            inherited = bool(library)
            if chain and self.files._folder_shares_present(session):
                inherited = inherited or bool(session.scalar(select(AppMyFileFolderCollaborator.user_id)
                    .where(AppMyFileFolderCollaborator.folder_id.in_(chain)).limit(1)))
            return {
                "items": self._collaborators_locked(session, row.id),
                "owner": {"user_id": owner_id, "username": owner.username, "full_name": owner.full_name or "", "role": "owner"} if owner else None,
                "owner_kind": "author" if library else "owner",
                "inherited_access": inherited,
                "library_name": _normalize_text(library.name) if library else "",
            }

    def list_collaborators(self, *, file_id: str, owner_user_id: int) -> list[dict[str, Any]]:
        database_url = self.files._database_url_or_raise()
        with app_session(database_url) as session:
            row = self._owned_row_locked(session, file_id, owner_user_id)
            return self._collaborators_locked(session, row.id)

    @staticmethod
    def _collaborators_locked(session, file_id: str) -> list[dict[str, Any]]:
        rows = session.execute(
            select(
                AppMyFileCollaborator.user_id,
                AppUser.username,
                AppUser.full_name,
                AppMyFileCollaborator.role,
                AppUser.is_active,
            )
            .join(AppUser, AppUser.id == AppMyFileCollaborator.user_id)
            .where(AppMyFileCollaborator.file_id == file_id)
            .order_by(AppUser.username.asc())
        ).all()
        return [
            {
                "user_id": int(user_id),
                "username": _normalize_text(username),
                "full_name": _normalize_text(full_name),
                "role": oo.normalize_role(role),
                "is_active": bool(is_active),
            }
            for user_id, username, full_name, role, is_active in rows
        ]

    @staticmethod
    def _change_details(session, wanted: dict[int, str], added, changed, removed) -> str:
        """Journal text: who got which role, whose role changed, who lost access."""
        parts = []
        for role in oo.COLLABORATOR_ROLES:
            names = _user_labels(session, [uid for uid in added if wanted[uid] == role])
            if names:
                parts.append(f"Добавлены ({ROLE_LABELS[role]}): " + ", ".join(names))
        for role in oo.COLLABORATOR_ROLES:
            names = _user_labels(session, [uid for uid in changed if wanted[uid] == role])
            if names:
                parts.append(f"Доступ изменён на «{ROLE_LABELS[role]}»: " + ", ".join(names))
        if removed:
            parts.append("Убраны: " + ", ".join(_user_labels(session, removed)))
        return ". ".join(parts) + "."

    def _wanted_members(self, members: list[tuple[int, str]], owner_user_id: int) -> dict[int, str]:
        wanted: dict[int, str] = {}
        for raw_id, raw_role in members:
            uid = int(raw_id)
            if uid != int(owner_user_id):
                wanted[uid] = oo.normalize_role(raw_role)
        if len(wanted) > MAX_COLLABORATORS:
            raise MyFilesValidationError(f"At most {MAX_COLLABORATORS} collaborators are allowed")
        return wanted

    @staticmethod
    def _require_active_users(session, wanted: dict[int, str]) -> None:
        if not wanted:
            return
        active = set(
            session.scalars(select(AppUser.id).where(AppUser.id.in_(list(wanted)), AppUser.is_active.is_(True))).all()
        )
        if active != set(wanted):
            raise MyFilesValidationError("Unknown or inactive user")

    # -- folder access ----------------------------------------------------------------------

    def _owned_folder_locked(self, session, folder_id: str, owner_user_id: int) -> AppMyFileFolder:
        folder = session.get(AppMyFileFolder, _normalize_text(folder_id))
        if (folder is None or folder.deleted_at is not None or int(folder.owner_user_id) < 0
                or (int(folder.owner_user_id) != int(owner_user_id) and not self.files.is_admin_locked(session, owner_user_id))):
            raise MyFilesNotFoundError("Folder not found")
        return folder

    @staticmethod
    def _folder_members_locked(session, folder_id: str) -> list[dict[str, Any]]:
        rows = session.execute(
            select(
                AppMyFileFolderCollaborator.user_id,
                AppUser.username,
                AppUser.full_name,
                AppMyFileFolderCollaborator.role,
                AppUser.is_active,
            )
            .join(AppUser, AppUser.id == AppMyFileFolderCollaborator.user_id)
            .where(AppMyFileFolderCollaborator.folder_id == folder_id)
            .order_by(AppUser.username.asc())
        ).all()
        return [
            {
                "user_id": int(user_id),
                "username": _normalize_text(username),
                "full_name": _normalize_text(full_name),
                "role": oo.normalize_role(role),
                "is_active": bool(is_active),
            }
            for user_id, username, full_name, role, is_active in rows
        ]

    def list_folder_collaborators(self, *, folder_id: str, owner_user_id: int) -> list[dict[str, Any]]:
        database_url = self.files._database_url_or_raise()
        with app_session(database_url) as session:
            folder = self._owned_folder_locked(session, folder_id, owner_user_id)
            if not self.files._folder_shares_present(session):
                return []
            return self._folder_members_locked(session, folder.id)

    def set_folder_collaborators(
        self,
        *,
        folder_id: str,
        owner_user_id: int,
        members: list[tuple[int, str]],
        actor: Any = None,
        meta: MyFilesRequestMeta | None = None,
    ) -> list[dict[str, Any]]:
        """Replace the access list of a folder: every file inside, now and later, gets the member's role."""
        database_url = self.files._database_url_or_raise()
        with app_session(database_url) as session:
            folder = self._owned_folder_locked(session, folder_id, owner_user_id)
            wanted = self._wanted_members(members, int(folder.owner_user_id))
            if not self.files._folder_shares_present(session):
                raise MyFilesValidationError("Folder sharing is not available yet")
            self._require_active_users(session, wanted)
            current = {
                int(item.user_id): item
                for item in session.scalars(
                    select(AppMyFileFolderCollaborator).where(AppMyFileFolderCollaborator.folder_id == folder.id)
                ).all()
            }
            removed = [uid for uid in current if uid not in wanted]
            if removed:
                session.execute(
                    delete(AppMyFileFolderCollaborator).where(
                        AppMyFileFolderCollaborator.folder_id == folder.id,
                        AppMyFileFolderCollaborator.user_id.in_(removed),
                    )
                )
            added = [uid for uid in wanted if uid not in current]
            changed = [
                uid for uid, item in current.items() if uid in wanted and oo.normalize_role(item.role) != wanted[uid]
            ]
            now = _utc_now()
            for uid in changed:
                current[uid].role = wanted[uid]
                current[uid].updated_at = now
            for uid in added:
                session.add(
                    AppMyFileFolderCollaborator(
                        folder_id=folder.id,
                        user_id=uid,
                        added_by_user_id=int(owner_user_id),
                        role=wanted[uid],
                        created_at=now,
                    )
                )
            session.flush()
            folder_name = _normalize_text(folder.name)
            if removed or added or changed:
                self.files._write_audit(
                    session,
                    action="folder_access_changed",
                    row=None,
                    actor=actor,
                    meta=meta,
                    details=f"Папка «{folder_name}». " + self._change_details(session, wanted, added, changed, removed),
                )
            result = self._folder_members_locked(session, folder.id)
            owner_label = (
                _normalize_text(getattr(actor, "full_name", ""))
                or _normalize_text(getattr(actor, "username", ""))
                or _normalize_text(session.scalar(select(AppUser.username).where(AppUser.id == int(owner_user_id))))
            )
            shared_folder_id = folder.id
            to_notify = [(uid, wanted[uid]) for uid in added + changed]
        for uid, role in to_notify:
            _notify_folder_invited(
                uid, folder_id=shared_folder_id, folder_name=folder_name, owner_label=owner_label, role=role
            )
        return result

    def set_collaborators(
        self,
        *,
        file_id: str,
        owner_user_id: int,
        members: list[tuple[int, str]],
        actor: Any = None,
        meta: MyFilesRequestMeta | None = None,
    ) -> list[dict[str, Any]]:
        """Replace the whole list: ``members`` are ``(user_id, role)`` pairs, the last pair of a user wins."""
        database_url = self.files._database_url_or_raise()
        with app_session(database_url) as session:
            row = self._owned_row_locked(session, file_id, owner_user_id, for_update=True)
            principal = int(row.owner_user_id) if int(row.owner_user_id) > 0 else int(row.uploaded_by_user_id or 0)
            wanted = self._wanted_members(members, principal)
            self._require_active_users(session, wanted)
            current = {
                int(item.user_id): item
                for item in session.scalars(
                    select(AppMyFileCollaborator).where(AppMyFileCollaborator.file_id == row.id)
                ).all()
            }
            removed = [uid for uid in current if uid not in wanted]
            if removed:
                session.execute(
                    delete(AppMyFileCollaborator).where(
                        AppMyFileCollaborator.file_id == row.id,
                        AppMyFileCollaborator.user_id.in_(removed),
                    )
                )
            now = _utc_now()
            added = [uid for uid in wanted if uid not in current]
            changed = [
                uid for uid, item in current.items()
                if uid in wanted and oo.normalize_role(item.role) != wanted[uid]
            ]
            previous_roles = {uid: oo.normalize_role(current[uid].role) for uid in changed}
            for uid in changed:
                current[uid].role = wanted[uid]
                current[uid].updated_at = now
            for uid in added:
                session.add(
                    AppMyFileCollaborator(
                        file_id=row.id,
                        user_id=uid,
                        added_by_user_id=int(owner_user_id),
                        role=wanted[uid],
                        created_at=now,
                    )
                )
            session.flush()
            if removed or added or changed:
                self.files._write_audit(
                    session,
                    action="collaborators_changed",
                    row=row,
                    actor=actor,
                    meta=meta,
                    details=self._change_details(session, wanted, added, changed, removed),
                )
            result = self._collaborators_locked(session, row.id)
            file_name = _normalize_text(row.original_file_name)
            owner_label = (
                _normalize_text(getattr(actor, "full_name", ""))
                or _normalize_text(getattr(actor, "username", ""))
                or _normalize_text(row.owner_username)
            )
            shared_file_id = row.id
            to_notify = [(uid, wanted[uid]) for uid in added + changed]
        for uid, role in to_notify:
            _notify_invited(uid, file_id=shared_file_id, file_name=file_name, owner_label=owner_label, role=role)
        return result

    # -- one link ---------------------------------------------------------------------------

    def public_editor_access(self, *, token: str, user_id: int | None) -> dict[str, Any]:
        """What the visitor of a public link may do besides downloading.

        Guests (and users who are not on the list) only download; a collaborator or the owner who
        is signed in gets ``can_open`` with the file id and the role.
        """
        database_url = self.files._database_url_or_raise()
        settings = oo.load_settings()
        ready = bool(settings.enabled and settings.jwt_secret and settings.internal_url and settings.app_base_url)
        with app_session(database_url) as session:
            row = self.files._public_row_locked(session, token)
            editable = ready and bool(oo.document_type_for(row.original_file_name))
            collaborative = False
            role = ""
            if editable and self.files._collab_tables_present(session):
                collaborative = session.execute(
                    select(AppMyFileCollaborator.user_id).where(AppMyFileCollaborator.file_id == row.id).limit(1)
                ).first() is not None or bool(
                    self.files.folder_grant_user_ids_locked(session, row.folder_id, row.owner_user_id)
                )
                if user_id:
                    role = self.files.effective_role_locked(session, row, int(user_id))
            return {
                "signed_in": bool(user_id),
                "editable": editable,
                "collaborative": collaborative,
                "can_open": bool(role),
                "role": role,
                "file_id": row.id if role else "",
            }

    # -- groups -----------------------------------------------------------------------------

    @staticmethod
    def list_groups() -> list[dict[str, Any]]:
        """Departments that can be added to a file at once (members are copied, not linked)."""
        from backend.services.department_service import department_service

        return [
            {
                "id": str(item.get("id") or ""),
                "name": _normalize_text(item.get("name")),
                "members_count": int(item.get("members_count") or 0) + int(item.get("managers_count") or 0),
            }
            for item in department_service.list_departments()
            if str(item.get("id") or "")
        ]

    def list_group_members(self, *, group_id: str) -> list[dict[str, Any]]:
        from backend.services.department_service import department_service

        if not department_service.get_department(group_id):
            raise MyFilesNotFoundError("Group not found")
        member_ids = {int(item["user_id"]) for item in department_service.list_memberships(department_id=group_id)}
        if not member_ids:
            return []
        database_url = self.files._database_url_or_raise()
        with app_session(database_url) as session:
            rows = session.execute(
                select(AppUser.id, AppUser.username, AppUser.full_name)
                .where(AppUser.id.in_(member_ids), AppUser.is_active.is_(True))
                .order_by(AppUser.username.asc())
            ).all()
        return [
            {"user_id": int(uid), "username": _normalize_text(username), "full_name": _normalize_text(full_name)}
            for uid, username, full_name in rows
        ]

    def list_shared_with_me(self, *, user_id: int) -> list[dict[str, Any]]:
        database_url = self.files._database_url_or_raise()
        now = _utc_now()
        with app_session(database_url) as session:
            shared = self.files.shared_rows_locked(session, int(user_id), now)
            owners = {
                int(uid): _normalize_text(username)
                for uid, username in session.execute(
                    select(AppUser.id, AppUser.username).where(
                        AppUser.id.in_({int(file_row.owner_user_id) for file_row, _role in shared} or {0})
                    )
                ).all()
            }
            return [
                {
                    "id": file_row.id,
                    "file_name": _normalize_text(file_row.original_file_name),
                    "owner_username": owners.get(int(file_row.owner_user_id)) or _normalize_text(file_row.owner_username),
                    "size_bytes": int(file_row.original_size_bytes or 0),
                    "updated_at": _coerce_utc(file_row.updated_at),
                    "editable": bool(oo.document_type_for(file_row.original_file_name)),
                    "role": oo.normalize_role(role),
                }
                for file_row, role in shared
            ]


my_files_collab_service = MyFilesCollabService()
