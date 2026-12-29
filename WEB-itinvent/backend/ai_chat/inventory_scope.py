"""Bind inventory access at the tool/confirmation boundary, including worker threads."""
from contextlib import contextmanager
from contextvars import ContextVar
from functools import lru_cache
from threading import Lock

from sqlalchemy.exc import SQLAlchemyError

from backend.database.equipment_pg_context import bind, equipment_backend
from backend.database.equipment_pg_reads import PostgresEquipmentReads
from backend.services import database_catalog, it_object_branch_scope

_access = ContextVar("assistant_inventory_access", default=(None, None))
_pool_lock = Lock()


@contextmanager
def _access_scope(context, user):
    token = _access.set((context, user))
    try:
        yield
    finally:
        _access.reset(token)


def tool_scope(context):
    return _access_scope(context, None)


def action_scope(current_user):
    return _access_scope(None, current_user)


@lru_cache(maxsize=2)
def _engine(*, writable):
    from backend.database.equipment_runtime import _open_engine
    return _open_engine(writable=writable)


def _actor():
    context, user = _access.get()
    if context is not None:
        from backend.ai_chat.tools.computers import portal_user_model
        user = portal_user_model(context.user_payload)
        if user.id != context.user_id:
            raise PermissionError("Не совпадает пользователь инвентаризации.")
    if not getattr(user, "is_active", False) or user.id <= 0:
        raise PermissionError("Недоступен пользователь инвентаризации.")
    return user


class _AssistantCatalog(PostgresEquipmentReads):
    def _rows(self, sql, **params):
        try:
            return super()._rows(sql, **params)
        except SQLAlchemyError:
            raise RuntimeError("Не удалось прочитать данные инвентаризации.") from None


def _branches(user, db):
    scope = it_object_branch_scope.branch_scope(user, db)
    objects_db = it_object_branch_scope._objects_db_id()
    if user.role == "admin" or db.upper() != objects_db.upper():
        return scope
    # The portal's owner cache may be stale or empty after a storage failure.
    # Shared computer reports use that cache too, so require agreement before binding.
    from sqlalchemy import select
    from backend.appdb.db import app_session, is_app_database_configured
    from backend.appdb.models import AppItObject, AppItObjectOwner
    if not is_app_database_configured():
        raise PermissionError("Не удалось проверить доступ к филиалам.")
    with app_session() as session:
        assignments = list(session.execute(
            select(AppItObject.source_ref, AppItObject.linked_ref)
            .join(AppItObjectOwner, AppItObject.id == AppItObjectOwner.object_id)
            .where(AppItObjectOwner.user_id == user.id, AppItObjectOwner.valid_to.is_(None),
                   AppItObject.is_active.is_(True))
        ))
    actual = frozenset(
        n for source, linked in assignments
        if (n := it_object_branch_scope._branch_no_of(linked or source, objects_db)) is not None
    ) if assignments else None
    if actual != scope:
        raise PermissionError("Изменились права на филиалы.")
    return scope


def catalog(database_id, *, write=False, request_id=None, report=False):
    mode = equipment_backend()
    context, _ = _access.get()
    user = _actor()
    db = str(database_id or "").strip()
    if mode == "sqlserver" or not db or not any(
        item.get("id") == db for item in database_catalog.get_all_db_configs()
    ):
        raise PermissionError("Недоступная база инвентаризации.")
    if write and (mode != "postgresql" or context is not None or not request_id or report):
        raise PermissionError("Изменение инвентаря недоступно.")
    if report:
        from backend.ai_chat.report_scope import report_databases
        report_databases(user, db, "all")
    else:
        if context is not None and context.resolve_tool_database_id(db) != db:
            raise PermissionError("Недоступная база инструмента.")
        assigned = str(user.assigned_database or "").strip()
        if user.role != "admin" and assigned and db != assigned:
            raise PermissionError("Доступ к другой базе закрыт.")
    try:
        scope = _branches(user, db)
        with _pool_lock:
            engine = _engine(writable=mode == "postgresql")
    except Exception:
        raise RuntimeError("Не удалось проверить доступ к базе инвентаризации.") from None
    return _AssistantCatalog(engine, db, scope, writable=write, request_id=request_id)


@contextmanager
def bound(database_id, *, report=False):
    if equipment_backend() == "sqlserver":
        yield None
        return
    pg = catalog(database_id, report=report)
    with bind(pg, _actor()):
        yield pg


class _Journal:
    def __init__(self, pg):
        self.pg = pg

    def load_json(self, filename, default_content=None):
        visible = ""
        if self.pg.scope is not None:
            visible = f""" AND EXISTS (SELECT 1 FROM pilot_import.items i
                WHERE i.db_id=w.db_id AND i.ci_type=1 {self.pg._scope()}
                AND i.id::text=coalesce(w.record->'additional_data'->>'equipment_id', w.record->>'equipment_id'))"""
        rows = self.pg._rows(
            "SELECT w.record FROM pilot_ops.works w WHERE w.db_id=:db AND w.journal=:journal" + visible,
            journal=filename,
        )
        return [row["record"] for row in rows]


@contextmanager
def works_manager(database_id, *, report=False):
    from backend.json_db.works import WorksManager
    with bound(database_id, report=report) as pg:
        if pg is None:
            yield WorksManager(strict_inventory=True)
        else:
            yield WorksManager(_Journal(pg), strict_inventory=True)
