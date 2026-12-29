"""IT objects: ITINVENT-backed objects with an assigned IT owner and per-section grants.

The object list itself lives in the objects inventory catalog (a branch is one object). This
service stores only who is responsible for an object and who else may open its sections.
"""
from __future__ import annotations

import base64 as _base64
import binascii as _binascii
from datetime import datetime, timezone
import html as _html
import os
import re
import threading
import time
from typing import Any, Callable
from urllib.parse import unquote as _unquote
import uuid
import xml.etree.ElementTree as ET
import zlib as _zlib

from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError

from backend.appdb.db import app_session, initialize_app_schema, is_app_database_configured
from backend.appdb.models import (
    AppItObject,
    AppItObjectAudit,
    AppItObjectGrant,
    AppItObjectNetmap,
    AppItObjectNetmapVersion,
    AppItObjectOwner,
    AppItObjectRoleAssignment,
)
from backend.services.it_object_owner_access import invalidate as invalidate_owner_cache
from backend.services.construction_management_service import (
    OBJECT_ROLE_KEYS,
    _apply_role_updates,
    _normalize_role_updates,
    _serialize_role,
)


SOURCE_TYPE_BRANCH = "itinvent_branch"
SOURCE_TYPE_CUSTOM = "hub_custom"
CUSTOM_REF_PREFIX = "OBJ-HUB:"
SECTIONS = ("passwords", "computers", "inventory", "monitoring", "netmap")
LEVELS = ("view", "manage")
_LEVEL_RANK = {"view": 1, "manage": 2}
_SOURCE_CACHE_TTL_SEC = 60.0


class ItObjectError(Exception):
    """Business-rule failure; ``status`` is the HTTP status the router maps it to."""

    def __init__(self, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.status = status


class ItObjectSourceError(RuntimeError):
    """The objects database could not be read."""


def objects_database_id() -> str:
    return str(os.getenv("IT_OBJECTS_DB_ID") or "OBJ-ITINVENT").strip() or "OBJ-ITINVENT"


def _read_branches(db_id: str) -> list[dict[str, Any]]:
    from backend.database.equipment_pg_context import current, equipment_backend

    mode = equipment_backend()
    if mode != "sqlserver":
        from backend.database.equipment_pg_reads import PostgresEquipmentReads
        from backend.database.equipment_runtime import _open_engine

        # Object ACLs are evaluated against the server's catalog, independently of
        # the caller's preferred equipment database. Other services also read this list.
        binding = current()
        if binding:
            return PostgresEquipmentReads(binding[0].engine, db_id, None).branches()
        engine = _open_engine(mode == "postgresql", application_name="hubit-object-directory")
        try:
            return PostgresEquipmentReads(engine, db_id, None).branches()
        finally:
            engine.dispose()

    from backend.database.equipment_directory_reads import get_all_branches

    return get_all_branches(db_id)


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(value: datetime | None) -> str | None:
    return value.isoformat() if isinstance(value, datetime) else None


def _text(value: Any, *, max_length: int = 255) -> str:
    return " ".join(str(value or "").strip().split())[:max_length]


def _person_name(user: dict[str, Any]) -> str:
    return _text(user.get("full_name") or user.get("username"))


class ItObjectsService:
    def __init__(
        self,
        database_url: str | None = None,
        *,
        source_db_id: str | None = None,
        branch_reader: Callable[[str], list[dict[str, Any]]] | None = None,
    ) -> None:
        self._database_url = str(database_url or "").strip() or None
        if not (self._database_url or is_app_database_configured()):
            raise RuntimeError("APP_DATABASE_URL is required for IT objects")
        initialize_app_schema(self._database_url)
        self._source_db_id = str(source_db_id or "").strip() or objects_database_id()
        self._branch_reader = branch_reader or _read_branches
        self._source_cache: tuple[float, list[dict[str, str]]] | None = None
        self._source_lock = threading.Lock()

    # ----- source (objects database) -----

    @property
    def source_db_id(self) -> str:
        return self._source_db_id

    def _source_objects(self) -> list[dict[str, str]]:
        with self._source_lock:
            cached = self._source_cache
            if cached is not None and cached[0] > time.monotonic():
                return cached[1]
        try:
            rows = self._branch_reader(self._source_db_id)
        except Exception as exc:  # noqa: BLE001 - any driver/config failure means "source unavailable"
            raise ItObjectSourceError("База объектов недоступна") from exc
        items: list[dict[str, str]] = []
        for row in rows or []:
            branch_no = row.get("id", row.get("BRANCH_NO"))
            if branch_no in (None, ""):
                continue
            name = _text(row.get("name", row.get("BRANCH_NAME"))) or f"Объект {branch_no}"
            # branch_name — как в ITINVENT, без нормализации пробелов: по нему фильтруется «Инвентарь».
            branch_name = str(row.get("name", row.get("BRANCH_NAME")) or "").strip() or name
            items.append(
                {"object_ref": f"{self._source_db_id}:{branch_no}", "branch_no": str(branch_no), "name": name, "branch_name": branch_name}
            )
        with self._source_lock:
            self._source_cache = (time.monotonic() + _SOURCE_CACHE_TTL_SEC, items)
        return items

    def _custom_object(self, ref: str) -> dict[str, str]:
        with app_session(self._database_url) as session:
            row = self._registry_row(session, ref)
            if row is None or row.source_type != SOURCE_TYPE_CUSTOM:
                raise ItObjectError("РћР±СЉРµРєС‚ РЅРµ РЅР°Р№РґРµРЅ", 404)
            return {
                "object_ref": row.source_ref,
                "name": row.name,
                "branch_no": "",
                "branch_name": "",
                "source_type": SOURCE_TYPE_CUSTOM,
                "linked_ref": row.linked_ref or "",
            }

    def _find_source_object(self, object_ref: str) -> dict[str, str]:
        ref = _text(object_ref, max_length=128)
        if ref.startswith(CUSTOM_REF_PREFIX):
            return self._custom_object(ref)
        for item in self._source_objects():
            if item["object_ref"] == ref:
                return item
        raise ItObjectError("Объект не найден", 404)

    def source_binding(self, object_ref: str) -> dict[str, str]:
        """Where the object lives in ITINVENT: its database and branch number."""
        item = self._find_source_object(object_ref)
        if item.get("source_type") == SOURCE_TYPE_CUSTOM:
            if not item.get("linked_ref"):
                raise ItObjectError("РћР±СЉРµРєС‚ РЅРµ РїСЂРёРІСЏР·Р°РЅ Рє С„РёР»РёР°Р»Сѓ ITINVENT", 409)
            branch = self._find_source_object(item["linked_ref"])
            return {
                "database_id": self._source_db_id,
                "branch_no": branch["branch_no"],
                "name": item["name"],
                "branch_name": branch["branch_name"],
            }
        return {
            "database_id": self._source_db_id,
            "branch_no": item["branch_no"],
            "name": item["name"],
            "branch_name": item["branch_name"],
        }

    # ----- reads -----

    @staticmethod
    def _sections_for(is_owner: bool, grants: list[AppItObjectGrant]) -> dict[str, str]:
        if is_owner:
            return {section: "manage" for section in SECTIONS}
        return {item.section: item.level for item in grants if item.section in SECTIONS}

    def list_objects(
        self,
        *,
        user_id: int,
        query: str = "",
        only_mine: bool = False,
        only_hidden: bool = False,
        limit: int = 500,
        see_all: bool = True,
    ) -> list[dict[str, Any]]:
        """``see_all=False``: only objects the user owns or has a section grant on."""
        needle = _text(query).casefold()
        source = self._source_objects()
        with app_session(self._database_url) as session:
            registry_rows = session.scalars(select(AppItObject)).all()
            registry = {row.source_ref: row for row in registry_rows}
            owners = {
                row.object_id: row
                for row in session.scalars(select(AppItObjectOwner).where(AppItObjectOwner.valid_to.is_(None))).all()
            }
            my_grants: dict[str, list[AppItObjectGrant]] = {}
            for grant in session.scalars(
                select(AppItObjectGrant).where(
                    AppItObjectGrant.user_id == int(user_id), AppItObjectGrant.revoked_at.is_(None)
                )
            ).all():
                my_grants.setdefault(grant.object_id, []).append(grant)

            candidates: list[tuple[str, str, AppItObject | None, bool, bool]] = [
                (item["object_ref"], item["name"], registry.get(item["object_ref"]), False, True) for item in source
            ]
            candidates += [
                (row.source_ref, row.name, row, True, bool(row.linked_ref))
                for row in registry_rows
                if row.source_type == SOURCE_TYPE_CUSTOM
            ]

            result: list[dict[str, Any]] = []
            for object_ref, name, entry, custom, linked in candidates:
                hidden = entry is not None and not entry.is_active
                if hidden != only_hidden:
                    continue
                if needle and needle not in name.casefold():
                    continue
                owner = owners.get(entry.id) if entry is not None else None
                is_owner = owner is not None and int(owner.user_id) == int(user_id)
                sections = self._sections_for(is_owner, my_grants.get(entry.id, []) if entry is not None else [])
                if (only_mine or not see_all) and not sections:
                    continue
                result.append(
                    {
                        "object_ref": object_ref,
                        "name": name,
                        "owner": self._owner_dict(owner),
                        "my_access": {"is_owner": is_owner, "sections": sections},
                        "custom": custom,
                        "linked": linked,
                        "hidden": hidden,
                    }
                )
                if len(result) >= limit:
                    break
        return sorted(result, key=lambda row: (row["name"].casefold(), row["object_ref"]))

    @staticmethod
    def _owner_dict(owner: AppItObjectOwner | None) -> dict[str, Any] | None:
        if owner is None:
            return None
        return {"user_id": int(owner.user_id), "user_name": owner.user_name, "valid_from": _iso(owner.valid_from)}

    def get_object(self, object_ref: str, *, user_id: int, can_manage_owner: bool) -> dict[str, Any]:
        item = self._find_source_object(object_ref)
        with app_session(self._database_url) as session:
            entry = self._registry_row(session, item["object_ref"])
            hidden = entry is not None and not entry.is_active
            if hidden and not can_manage_owner:
                raise ItObjectError("РћР±СЉРµРєС‚ РЅРµ РЅР°Р№РґРµРЅ", 404)
            owner = self._active_owner(session, entry.id) if entry is not None else None
            is_owner = owner is not None and int(owner.user_id) == int(user_id)
            grants = (
                session.scalars(
                    select(AppItObjectGrant)
                    .where(AppItObjectGrant.object_id == entry.id, AppItObjectGrant.revoked_at.is_(None))
                    .order_by(AppItObjectGrant.user_name, AppItObjectGrant.section)
                ).all()
                if entry is not None
                else []
            )
            my_grants = [grant for grant in grants if int(grant.user_id) == int(user_id)]
            can_manage_grants = bool(can_manage_owner or is_owner)
            if not can_manage_owner and not is_owner and not my_grants:
                raise ItObjectError("Объект не найден", 404)
            team_rows = (
                session.scalars(
                    select(AppItObjectRoleAssignment)
                    .where(AppItObjectRoleAssignment.object_id == entry.id)
                    .order_by(AppItObjectRoleAssignment.valid_from.desc(), AppItObjectRoleAssignment.id.desc())
                ).all()
                if entry is not None
                else []
            )
            return {
                "object_ref": item["object_ref"],
                "name": item["name"],
                "source_db_id": self._source_db_id,
                "custom": item.get("source_type") == SOURCE_TYPE_CUSTOM,
                "linked": item.get("source_type") != SOURCE_TYPE_CUSTOM or bool(item.get("linked_ref")),
                "hidden": hidden,
                "owner": self._owner_dict(owner),
                "my_access": {"is_owner": is_owner, "sections": self._sections_for(is_owner, my_grants)},
                "can_manage_owner": bool(can_manage_owner),
                "can_manage_grants": can_manage_grants,
                "grants": [self._grant_dict(grant) for grant in grants] if can_manage_grants else [],
                "team": [_serialize_role(row) for row in team_rows if row.valid_to is None],
                "team_history": [_serialize_role(row) for row in team_rows if row.valid_to is not None] if can_manage_owner else [],
            }

    @staticmethod
    def _grant_dict(grant: AppItObjectGrant) -> dict[str, Any]:
        return {
            "user_id": int(grant.user_id),
            "user_name": grant.user_name,
            "section": grant.section,
            "level": grant.level,
            "created_at": _iso(grant.created_at),
        }

    def can_access(self, object_ref: str, *, user_id: int, section: str, level: str = "view") -> bool:
        """Authoritative check for section endpoints: IT owner always, otherwise an active grant."""
        if section not in SECTIONS or level not in _LEVEL_RANK:
            return False
        with app_session(self._database_url) as session:
            entry = self._registry_row(session, _text(object_ref, max_length=128))
            if entry is None or not entry.is_active:
                return False
            owner = self._active_owner(session, entry.id)
            if owner is not None and int(owner.user_id) == int(user_id):
                return True
            grant = session.scalar(
                select(AppItObjectGrant).where(
                    AppItObjectGrant.object_id == entry.id,
                    AppItObjectGrant.user_id == int(user_id),
                    AppItObjectGrant.section == section,
                    AppItObjectGrant.revoked_at.is_(None),
                )
            )
            return grant is not None and _LEVEL_RANK[grant.level] >= _LEVEL_RANK[level]

    def accessible_object_refs(self, *, user_id: int, section: str, level: str = "view") -> set[str]:
        """Objects whose ``section`` the user may open: the IT owner's objects plus active grants."""
        if section not in SECTIONS or level not in _LEVEL_RANK:
            return set()
        with app_session(self._database_url) as session:
            refs = set(
                session.scalars(
                    select(AppItObject.source_ref)
                    .join(AppItObjectOwner, AppItObjectOwner.object_id == AppItObject.id)
                    .where(
                        AppItObjectOwner.user_id == int(user_id),
                        AppItObjectOwner.valid_to.is_(None),
                        AppItObject.is_active.is_(True),
                    )
                ).all()
            )
            granted = session.execute(
                select(AppItObject.source_ref, AppItObjectGrant.level)
                .join(AppItObjectGrant, AppItObjectGrant.object_id == AppItObject.id)
                .where(
                    AppItObjectGrant.user_id == int(user_id),
                    AppItObjectGrant.section == section,
                    AppItObjectGrant.revoked_at.is_(None),
                    AppItObject.is_active.is_(True),
                )
            ).all()
            refs.update(ref for ref, grant_level in granted if _LEVEL_RANK.get(grant_level, 0) >= _LEVEL_RANK[level])
        return refs

    def object_names(self, object_refs: set[str] | list[str]) -> dict[str, str]:
        refs = sorted({str(ref) for ref in object_refs if ref})
        if not refs:
            return {}
        with app_session(self._database_url) as session:
            rows = session.execute(
                select(AppItObject.source_ref, AppItObject.name).where(AppItObject.source_ref.in_(refs))
            ).all()
        return {ref: name for ref, name in rows}

    # ----- writes -----

    @staticmethod
    def _registry_row(session, object_ref: str, *, for_update: bool = False) -> AppItObject | None:
        query = select(AppItObject).where(AppItObject.source_ref == object_ref)
        if for_update:
            query = query.with_for_update()
        return session.scalar(query)

    @staticmethod
    def _active_owner(session, object_id: str) -> AppItObjectOwner | None:
        return session.scalar(
            select(AppItObjectOwner).where(AppItObjectOwner.object_id == object_id, AppItObjectOwner.valid_to.is_(None))
        )

    def _ensure_registry(self, session, item: dict[str, str], *, allow_hidden: bool = False) -> AppItObject:
        entry = self._registry_row(session, item["object_ref"], for_update=True)
        now = _utc_now()
        if entry is None and item.get("source_type") == SOURCE_TYPE_CUSTOM:
            raise ItObjectError("РћР±СЉРµРєС‚ РЅРµ РЅР°Р№РґРµРЅ", 404)
        if entry is not None and not entry.is_active and not allow_hidden:
            raise ItObjectError("РћР±СЉРµРєС‚ СѓРґР°Р»С‘РЅ. РЎРЅР°С‡Р°Р»Р° РІРµСЂРЅРёС‚Рµ РµРіРѕ", 409)
        if entry is None:
            entry = AppItObject(
                id=f"it-{uuid.uuid4().hex[:20]}",
                source_type=SOURCE_TYPE_BRANCH,
                source_ref=item["object_ref"],
                name=item["name"],
                is_active=True,
                created_at=now,
                updated_at=now,
            )
            session.add(entry)
            session.flush()
        elif entry.name != item["name"]:
            entry.name = item["name"]
            entry.updated_at = now
        return entry

    @staticmethod
    def _audit(
        session,
        *,
        object_id: str,
        action: str,
        actor_id: int,
        target_id: int | None = None,
        section: str | None = None,
        level: str | None = None,
    ) -> None:
        session.add(
            AppItObjectAudit(
                object_id=object_id,
                action=action,
                actor_user_id=actor_id,
                target_user_id=target_id,
                section=section,
                level=level,
                created_at=_utc_now(),
            )
        )

    @staticmethod
    def _retry_once(operation: Callable[[], Any]) -> Any:
        # The unique indexes (registry source, active owner, active grant) turn a lost race into
        # IntegrityError; the retry then sees the winner's row and resolves it deterministically.
        try:
            return operation()
        except IntegrityError:
            return operation()

    def assign_owner(self, object_ref: str, *, target: dict[str, Any], actor_id: int) -> dict[str, Any]:
        target_id = int(target.get("id") or 0)
        if target_id <= 0 or not bool(target.get("is_active", True)):
            raise ItObjectError("Пользователь не найден или отключён", 400)
        item = self._find_source_object(object_ref)

        def _write() -> None:
            with app_session(self._database_url) as session:
                entry = self._ensure_registry(session, item)
                current = self._active_owner(session, entry.id)
                if current is not None and int(current.user_id) == target_id:
                    return
                now = _utc_now()
                if current is not None:
                    current.valid_to = now
                    session.flush()
                session.add(
                    AppItObjectOwner(
                        object_id=entry.id,
                        user_id=target_id,
                        user_name=_person_name(target),
                        valid_from=now,
                        assigned_by_user_id=int(actor_id),
                    )
                )
                self._audit(session, object_id=entry.id, action="owner_assigned", actor_id=int(actor_id), target_id=target_id)

        self._retry_once(_write)
        invalidate_owner_cache()
        return {"object_ref": item["object_ref"]}

    def clear_owner(self, object_ref: str, *, actor_id: int) -> dict[str, Any]:
        item = self._find_source_object(object_ref)
        with app_session(self._database_url) as session:
            entry = self._registry_row(session, item["object_ref"], for_update=True)
            current = self._active_owner(session, entry.id) if entry is not None else None
            if current is None:
                return {"object_ref": item["object_ref"]}
            current.valid_to = _utc_now()
            self._audit(
                session, object_id=entry.id, action="owner_cleared", actor_id=int(actor_id), target_id=int(current.user_id)
            )
        invalidate_owner_cache()
        return {"object_ref": item["object_ref"]}

    def set_team(
        self, object_ref: str, *, candidates: dict[str, dict[str, Any] | None], actor_id: int
    ) -> dict[str, Any]:
        """Assign (or clear with ``None``) project roles; only the listed roles change, history is kept."""
        try:
            updates = _normalize_role_updates(candidates, allowed_keys=OBJECT_ROLE_KEYS)
        except ValueError as exc:
            raise ItObjectError(str(exc), 400) from exc
        if not updates:
            raise ItObjectError("Не указана ни одна должность", 400)
        item = self._find_source_object(object_ref)

        def _write() -> None:
            with app_session(self._database_url) as session:
                entry = self._ensure_registry(session, item)
                _apply_role_updates(
                    session=session,
                    model=AppItObjectRoleAssignment,
                    scope_filter=(AppItObjectRoleAssignment.object_id == entry.id,),
                    role_updates=updates,
                    actor_id=int(actor_id),
                    now=_utc_now(),
                    extra_fields={"object_id": entry.id},
                )
                for role_key, candidate in updates.items():
                    self._audit(
                        session,
                        object_id=entry.id,
                        action="team_assigned" if candidate else "team_cleared",
                        actor_id=int(actor_id),
                        section=role_key,
                    )

        self._retry_once(_write)
        return {"object_ref": item["object_ref"]}

    def _require_grant_manager(self, session, entry: AppItObject | None, *, actor_id: int, can_manage_owner: bool) -> None:
        if can_manage_owner:
            return
        owner = self._active_owner(session, entry.id) if entry is not None else None
        if owner is None or int(owner.user_id) != int(actor_id):
            raise ItObjectError("Выдавать доступ может администратор или айтишник этого объекта", 403)

    def grant(
        self,
        object_ref: str,
        *,
        target: dict[str, Any],
        section: str,
        level: str,
        actor_id: int,
        can_manage_owner: bool,
    ) -> dict[str, Any]:
        if section not in SECTIONS:
            raise ItObjectError("Неизвестный раздел", 400)
        if level not in _LEVEL_RANK:
            raise ItObjectError("Неизвестный уровень доступа", 400)
        target_id = int(target.get("id") or 0)
        if target_id <= 0 or not bool(target.get("is_active", True)):
            raise ItObjectError("Пользователь не найден или отключён", 400)
        if target_id == int(actor_id) and not can_manage_owner:
            raise ItObjectError("Нельзя выдать доступ самому себе", 403)
        item = self._find_source_object(object_ref)

        def _write() -> None:
            with app_session(self._database_url) as session:
                entry = self._registry_row(session, item["object_ref"], for_update=True)
                self._require_grant_manager(session, entry, actor_id=actor_id, can_manage_owner=can_manage_owner)
                entry = self._ensure_registry(session, item)
                existing = session.scalar(
                    select(AppItObjectGrant).where(
                        AppItObjectGrant.object_id == entry.id,
                        AppItObjectGrant.user_id == target_id,
                        AppItObjectGrant.section == section,
                        AppItObjectGrant.revoked_at.is_(None),
                    )
                )
                if existing is not None:
                    if existing.level == level:
                        return
                    existing.level = level
                    existing.granted_by_user_id = int(actor_id)
                else:
                    session.add(
                        AppItObjectGrant(
                            object_id=entry.id,
                            user_id=target_id,
                            user_name=_person_name(target),
                            section=section,
                            level=level,
                            granted_by_user_id=int(actor_id),
                            created_at=_utc_now(),
                        )
                    )
                self._audit(
                    session,
                    object_id=entry.id,
                    action="grant_set",
                    actor_id=int(actor_id),
                    target_id=target_id,
                    section=section,
                    level=level,
                )

        self._retry_once(_write)
        return {"object_ref": item["object_ref"]}

    def revoke(
        self,
        object_ref: str,
        *,
        target_user_id: int,
        section: str,
        actor_id: int,
        can_manage_owner: bool,
    ) -> dict[str, Any]:
        if section not in SECTIONS:
            raise ItObjectError("Неизвестный раздел", 400)
        item = self._find_source_object(object_ref)
        with app_session(self._database_url) as session:
            entry = self._registry_row(session, item["object_ref"], for_update=True)
            self._require_grant_manager(session, entry, actor_id=actor_id, can_manage_owner=can_manage_owner)
            if entry is None:
                return {"object_ref": item["object_ref"]}
            grant = session.scalar(
                select(AppItObjectGrant).where(
                    AppItObjectGrant.object_id == entry.id,
                    AppItObjectGrant.user_id == int(target_user_id),
                    AppItObjectGrant.section == section,
                    AppItObjectGrant.revoked_at.is_(None),
                )
            )
            if grant is None:
                return {"object_ref": item["object_ref"]}
            grant.revoked_at = _utc_now()
            grant.revoked_by_user_id = int(actor_id)
            self._audit(
                session,
                object_id=entry.id,
                action="grant_revoked",
                actor_id=int(actor_id),
                target_id=int(target_user_id),
                section=section,
                level=grant.level,
            )
        return {"object_ref": item["object_ref"]}

    def set_user_access(
        self,
        object_ref: str,
        *,
        target: dict[str, Any],
        sections: dict[str, str | None],
        actor_id: int,
        can_manage_owner: bool,
    ) -> dict[str, Any]:
        """Set one person's level per section in a single transaction; ``None`` takes the section away.

        Sections missing from ``sections`` stay as they are; only real changes are audited.
        """
        wanted: dict[str, str | None] = {}
        for section, level in (sections or {}).items():
            if section not in SECTIONS:
                raise ItObjectError("Неизвестный раздел", 400)
            if level is not None and level not in _LEVEL_RANK:
                raise ItObjectError("Неизвестный уровень доступа", 400)
            wanted[section] = level
        if not wanted:
            raise ItObjectError("Не указаны разделы", 400)
        target_id = int(target.get("id") or 0)
        if target_id <= 0 or not bool(target.get("is_active", True)):
            raise ItObjectError("Пользователь не найден или отключён", 400)
        if target_id == int(actor_id) and not can_manage_owner:
            raise ItObjectError("Нельзя выдать доступ самому себе", 403)
        item = self._find_source_object(object_ref)

        def _write() -> None:
            with app_session(self._database_url) as session:
                entry = self._registry_row(session, item["object_ref"], for_update=True)
                self._require_grant_manager(session, entry, actor_id=actor_id, can_manage_owner=can_manage_owner)
                if entry is None and all(level is None for level in wanted.values()):
                    return
                entry = self._ensure_registry(session, item)
                current = {
                    grant.section: grant
                    for grant in session.scalars(
                        select(AppItObjectGrant).where(
                            AppItObjectGrant.object_id == entry.id,
                            AppItObjectGrant.user_id == target_id,
                            AppItObjectGrant.revoked_at.is_(None),
                        )
                    ).all()
                }
                for section, level in wanted.items():
                    existing = current.get(section)
                    if level is None:
                        if existing is None:
                            continue
                        existing.revoked_at = _utc_now()
                        existing.revoked_by_user_id = int(actor_id)
                        self._audit(
                            session,
                            object_id=entry.id,
                            action="grant_revoked",
                            actor_id=int(actor_id),
                            target_id=target_id,
                            section=section,
                            level=existing.level,
                        )
                        continue
                    if existing is not None:
                        if existing.level == level:
                            continue
                        existing.level = level
                        existing.granted_by_user_id = int(actor_id)
                    else:
                        session.add(
                            AppItObjectGrant(
                                object_id=entry.id,
                                user_id=target_id,
                                user_name=_person_name(target),
                                section=section,
                                level=level,
                                granted_by_user_id=int(actor_id),
                                created_at=_utc_now(),
                            )
                        )
                    self._audit(
                        session,
                        object_id=entry.id,
                        action="grant_set",
                        actor_id=int(actor_id),
                        target_id=target_id,
                        section=section,
                        level=level,
                    )

        self._retry_once(_write)
        return {"object_ref": item["object_ref"]}

    # ----- objects list: create, delete (hide), restore -----

    def create_object(self, *, name: str, linked_ref: str | None, actor_id: int) -> dict[str, Any]:
        title = _text(name)
        if len(title) < 2:
            raise ItObjectError("РЈРєР°Р¶РёС‚Рµ РЅР°Р·РІР°РЅРёРµ РѕР±СЉРµРєС‚Р°", 400)
        linked = _text(linked_ref, max_length=128) or None
        if linked is not None:
            if linked.startswith(CUSTOM_REF_PREFIX):
                raise ItObjectError("РџСЂРёРІСЏР·Р°С‚СЊ РјРѕР¶РЅРѕ С‚РѕР»СЊРєРѕ С„РёР»РёР°Р» ITINVENT", 400)
            try:
                self._find_source_object(linked)
            except ItObjectError as exc:
                raise ItObjectError("Р¤РёР»РёР°Р» ITINVENT РЅРµ РЅР°Р№РґРµРЅ", 400) from exc
        object_ref = f"{CUSTOM_REF_PREFIX}{uuid.uuid4().hex[:16]}"
        with app_session(self._database_url) as session:
            taken = {
                _text(row.name).casefold()
                for row in session.scalars(
                    select(AppItObject).where(AppItObject.source_type == SOURCE_TYPE_CUSTOM, AppItObject.is_active.is_(True))
                ).all()
            }
            if title.casefold() in taken:
                raise ItObjectError("РћР±СЉРµРєС‚ СЃ С‚Р°РєРёРј РЅР°Р·РІР°РЅРёРµРј СѓР¶Рµ РµСЃС‚СЊ", 409)
            now = _utc_now()
            entry = AppItObject(
                id=f"it-{uuid.uuid4().hex[:20]}",
                source_type=SOURCE_TYPE_CUSTOM,
                source_ref=object_ref,
                name=title,
                is_active=True,
                linked_ref=linked,
                created_at=now,
                updated_at=now,
            )
            session.add(entry)
            session.flush()
            self._audit(session, object_id=entry.id, action="object_created", actor_id=int(actor_id))
        return {"object_ref": object_ref, "name": title}

    def set_object_hidden(self, object_ref: str, *, hidden: bool, actor_id: int) -> dict[str, Any]:
        """В«РЈРґР°Р»РёС‚СЊВ» РѕР±СЉРµРєС‚ = СЃРєСЂС‹С‚СЊ: РІР»Р°РґРµР»РµС†, РґРѕСЃС‚СѓРїС‹, РїР°СЂРѕР»Рё Рё Р¶СѓСЂРЅР°Р» РѕСЃС‚Р°СЋС‚СЃСЏ, РѕР±СЉРµРєС‚ РјРѕР¶РЅРѕ РІРµСЂРЅСѓС‚СЊ."""
        item = self._find_source_object(object_ref)

        def _write() -> None:
            with app_session(self._database_url) as session:
                entry = self._ensure_registry(session, item, allow_hidden=True)
                if entry.is_active == (not hidden):
                    return
                entry.is_active = not hidden
                entry.updated_at = _utc_now()
                self._audit(
                    session,
                    object_id=entry.id,
                    action="object_hidden" if hidden else "object_restored",
                    actor_id=int(actor_id),
                )

        self._retry_once(_write)
        invalidate_owner_cache()
        return {"object_ref": item["object_ref"]}

    # ----- network map (drawio) -----

    _NETMAP_VERSIONS_KEEP = 25
    _NETMAP_LABEL_MAX = 200
    _NETMAP_PREVIEW_MAX_BYTES = 4 * 1024 * 1024

    @staticmethod
    def _netmap_dict(row: AppItObjectNetmap | None) -> dict[str, Any] | None:
        if row is None:
            return None
        return {
            "file_name": row.file_name,
            "xml": row.xml,
            "version": int(row.version),
            "has_preview": bool(row.preview_png),
            "updated_at": _iso(row.updated_at),
            "updated_by": row.updated_by_name,
            "updated_by_user_id": int(row.updated_by_user_id),
        }

    @classmethod
    def _drawio_labels(cls, xml_text: str) -> list[str]:
        """Vertex labels from mxfile XML: strip drawio's escaped HTML, dedupe, cap.

        ``<diagram>`` bodies arrive as nested ``<mxGraphModel>`` markup or as drawio's
        base64 + raw-deflate(URI-encoded) blob; both are handled. stdlib expat does not
        resolve external entities, so untrusted XML only risks a ParseError, which we
        swallow into an empty list.
        """
        labels: list[str] = []
        seen: set[str] = set()

        def _push(raw: str | None) -> None:
            text = _html.unescape(re.sub(r"<[^>]+>", " ", str(raw or "")))
            text = re.sub(r"\s+", " ", text).strip()[:120]
            key = text.casefold()
            if text and key not in seen:
                seen.add(key)
                labels.append(text)

        def _walk(node: ET.Element) -> None:
            for el in node.iter():
                tag = el.tag.rsplit("}", 1)[-1]
                if tag == "object":
                    _push(el.get("label"))
                elif tag == "mxCell" and str(el.get("vertex") or "") == "1":
                    _push(el.get("value"))
                if len(labels) >= cls._NETMAP_LABEL_MAX:
                    return

        def _inner_xml(diagram: ET.Element) -> ET.Element | None:
            if any(child.tag.rsplit("}", 1)[-1] == "mxGraphModel" for child in diagram):
                return None  # uncompressed body: already covered by _walk(root)
            packed = str(diagram.text or "").strip()
            if not packed:
                return None
            try:
                raw = _zlib.decompress(_base64.b64decode(packed), -15)
                return ET.fromstring(_unquote(raw.decode("utf-8")))
            except (_binascii.Error, UnicodeDecodeError, _zlib.error, ET.ParseError):
                return None

        try:
            root = ET.fromstring(xml_text)
        except (ET.ParseError, ValueError):
            return []
        _walk(root)
        for node in root.iter():
            if len(labels) >= cls._NETMAP_LABEL_MAX:
                break
            if node.tag.rsplit("}", 1)[-1] != "diagram":
                continue
            inner = _inner_xml(node)
            if inner is not None:
                _walk(inner)
        return labels[: cls._NETMAP_LABEL_MAX]

    def get_netmap(self, object_ref: str) -> dict[str, Any]:
        with app_session(self._database_url) as session:
            entry = self._registry_row(session, _text(object_ref, max_length=128))
            row = (
                session.scalar(select(AppItObjectNetmap).where(AppItObjectNetmap.object_id == entry.id))
                if entry is not None
                else None
            )
        payload = {"object_ref": object_ref, "map": self._netmap_dict(row)}
        payload["labels"] = self._drawio_labels(row.xml) if row is not None and row.xml else []
        return payload

    def save_netmap(
        self,
        object_ref: str,
        *,
        file_name: str,
        xml: str,
        actor: dict[str, Any],
        expected_version: int | None = None,
        preview_png: bytes | None = None,
    ) -> dict[str, Any]:
        item = self._find_source_object(object_ref)
        title = _text(file_name) or "network-map.drawio"
        body = str(xml or "")
        probe = body.lstrip()
        if probe.startswith("<?xml"):
            end = probe.find("?>")
            probe = probe[end + 2:].lstrip() if end != -1 else ""
        if not probe.startswith(("<mxfile", "<mxGraphModel")):
            raise ItObjectError("Файл не похож на диаграмму drawio", 400)
        if preview_png is not None:
            if not preview_png.startswith(b"\x89PNG"):
                raise ItObjectError("Превью должно быть PNG", 400)
            if len(preview_png) > self._NETMAP_PREVIEW_MAX_BYTES:
                raise ItObjectError("Превью слишком большое", 400)
        actor_id = int(actor.get("id") or 0)
        actor_name = _person_name(actor)

        def _write() -> dict[str, Any] | None:
            with app_session(self._database_url) as session:
                entry = self._ensure_registry(session, item)
                row = session.scalar(
                    select(AppItObjectNetmap).where(AppItObjectNetmap.object_id == entry.id).with_for_update()
                )
                if row is not None and expected_version is not None and int(row.version) != int(expected_version):
                    raise ItObjectError("Карту уже изменил другой пользователь. Обновите карту", 409)
                now = _utc_now()
                if row is None:
                    row = AppItObjectNetmap(object_id=entry.id, version=0, created_at=now)
                    session.add(row)
                row.version += 1
                row.file_name = title
                row.xml = body
                if preview_png is not None:
                    row.preview_png = preview_png
                row.updated_at = now
                row.updated_by_user_id = actor_id
                row.updated_by_name = actor_name
                session.add(
                    AppItObjectNetmapVersion(
                        object_id=entry.id,
                        version=row.version,
                        file_name=title,
                        xml=body,
                        saved_by_user_id=actor_id,
                        saved_by_name=actor_name,
                        created_at=now,
                    )
                )
                # Keep only the newest N revisions per object.
                session.execute(
                    delete(AppItObjectNetmapVersion).where(
                        AppItObjectNetmapVersion.object_id == entry.id,
                        AppItObjectNetmapVersion.version <= row.version - self._NETMAP_VERSIONS_KEEP,
                    )
                )
                self._audit(session, object_id=entry.id, action="netmap_saved", actor_id=actor_id)
                session.flush()
                return self._netmap_dict(row)

        saved = self._retry_once(_write)
        return {"object_ref": item["object_ref"], "map": saved, "labels": self._drawio_labels(body)}

    def save_netmap_preview(self, object_ref: str, *, png: bytes, actor_id: int) -> dict[str, Any]:
        """Store the editor-exported PNG thumbnail without touching xml/version."""
        item = self._find_source_object(object_ref)
        if not png or not png.startswith(b"\x89PNG"):
            raise ItObjectError("Превью должно быть PNG", 400)
        if len(png) > self._NETMAP_PREVIEW_MAX_BYTES:
            raise ItObjectError("Превью слишком большое", 400)
        with app_session(self._database_url) as session:
            entry = self._registry_row(session, item["object_ref"], for_update=True)
            row = (
                session.scalar(select(AppItObjectNetmap).where(AppItObjectNetmap.object_id == entry.id))
                if entry is not None
                else None
            )
            if row is None:
                raise ItObjectError("Сначала сохраните карту", 404)
            row.preview_png = png
        return {"object_ref": item["object_ref"], "has_preview": True}

    def get_netmap_preview(self, object_ref: str) -> bytes | None:
        with app_session(self._database_url) as session:
            entry = self._registry_row(session, _text(object_ref, max_length=128))
            row = (
                session.scalar(select(AppItObjectNetmap).where(AppItObjectNetmap.object_id == entry.id))
                if entry is not None
                else None
            )
        return bytes(row.preview_png) if row is not None and row.preview_png else None

    def list_netmap_versions(self, object_ref: str) -> dict[str, Any]:
        item = self._find_source_object(object_ref)
        with app_session(self._database_url) as session:
            entry = self._registry_row(session, item["object_ref"])
            rows = (
                session.scalars(
                    select(AppItObjectNetmapVersion)
                    .where(AppItObjectNetmapVersion.object_id == entry.id)
                    .order_by(AppItObjectNetmapVersion.version.desc())
                ).all()
                if entry is not None
                else []
            )
        return {
            "object_ref": item["object_ref"],
            "items": [
                {
                    "version": int(row.version),
                    "file_name": row.file_name,
                    "saved_at": _iso(row.created_at),
                    "saved_by": row.saved_by_name,
                    "saved_by_user_id": int(row.saved_by_user_id),
                }
                for row in rows
            ],
        }

    def get_netmap_version(self, object_ref: str, version: int) -> dict[str, Any]:
        item = self._find_source_object(object_ref)
        with app_session(self._database_url) as session:
            entry = self._registry_row(session, item["object_ref"])
            row = (
                session.scalar(
                    select(AppItObjectNetmapVersion).where(
                        AppItObjectNetmapVersion.object_id == entry.id,
                        AppItObjectNetmapVersion.version == int(version),
                    )
                )
                if entry is not None
                else None
            )
        if row is None:
            raise ItObjectError("Такой версии карты нет", 404)
        return {
            "object_ref": item["object_ref"],
            "map": {
                "version": int(row.version),
                "file_name": row.file_name,
                "xml": row.xml,
                "saved_at": _iso(row.created_at),
                "saved_by": row.saved_by_name,
                "saved_by_user_id": int(row.saved_by_user_id),
            },
        }

    def delete_netmap(self, object_ref: str, *, actor_id: int) -> dict[str, Any]:
        item = self._find_source_object(object_ref)
        with app_session(self._database_url) as session:
            entry = self._registry_row(session, item["object_ref"], for_update=True)
            row = (
                session.scalar(select(AppItObjectNetmap).where(AppItObjectNetmap.object_id == entry.id))
                if entry is not None
                else None
            )
            if row is not None:
                session.delete(row)
                session.execute(
                    delete(AppItObjectNetmapVersion).where(
                        AppItObjectNetmapVersion.object_id == entry.id
                    )
                )
                self._audit(session, object_id=entry.id, action="netmap_removed", actor_id=int(actor_id))
        return {"object_ref": item["object_ref"], "map": None}


_default_service: ItObjectsService | None = None
_default_lock = threading.Lock()


def get_it_objects_service(database_url: str | None = None) -> ItObjectsService:
    global _default_service
    if database_url:
        return ItObjectsService(database_url=database_url)
    with _default_lock:
        if _default_service is None:
            _default_service = ItObjectsService()
        return _default_service
