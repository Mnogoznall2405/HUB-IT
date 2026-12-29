"""Explicit, task-local binding for isolated Inventory and warehouse consumers."""
from contextlib import contextmanager
from contextvars import ContextVar
from functools import wraps
from inspect import signature
import os

_current = ContextVar("equipment_pg_binding", default=None)
_reports = ContextVar("equipment_pg_report_catalogs", default=None)


@contextmanager
def bind_report_catalogs(catalogs, actor):
    """Only explicit, server-allowlisted catalogs can participate in a combined report."""
    if not catalogs or any(pg.db_id != db or pg.writable for db, pg in catalogs.items()):
        raise ValueError("Invalid report catalogs")
    token = _reports.set((dict(catalogs), actor))
    try:
        yield
    finally:
        _reports.reset(token)


@contextmanager
def bind(pg, actor=None):
    """Bind one vetted catalog. Never derive engine or branch scope from client input."""
    if not pg.db_id:
        raise ValueError("A catalog is required")
    token = _current.set((pg, actor))
    try:
        yield
    finally:
        _current.reset(token)


def current():
    return _current.get()


def equipment_backend():
    mode = os.getenv("HUBIT_EQUIPMENT_BACKEND", "sqlserver").strip().lower()
    if mode not in {"sqlserver", "postgresql-readonly", "postgresql"}:
        raise RuntimeError("Неверный режим базы оборудования")
    return mode


def ensure_legacy_allowed():
    if _current.get() is not None or equipment_backend() != "sqlserver":
        raise RuntimeError("SQL Server is disabled in this equipment scope")


def routed(function):
    """Keep the original call signature and legacy behavior outside the opt-in context."""
    spec = signature(function)

    @wraps(function)
    def dispatch(*args, **kwargs):
        binding = _current.get()
        report = _reports.get()
        if binding is None and report is None:
            return function(*args, **kwargs)
        from backend.database.equipment_pg_integrations import InventoryQueries

        params = spec.bind(*args, **kwargs)
        params.apply_defaults()
        catalog = params.arguments.pop("db_id")
        if binding is None:
            catalogs, actor = report
            if catalog not in catalogs or function.__name__.startswith("update_"):
                raise PermissionError("Inventory catalog is outside the report scope")
            pg = catalogs[catalog]
        else:
            pg, actor = binding
        if catalog and catalog != pg.db_id:
            raise PermissionError("Inventory catalog is outside the bound scope")
        handler = getattr(InventoryQueries(pg, actor), function.__name__)
        return handler(**params.arguments)
    return dispatch
