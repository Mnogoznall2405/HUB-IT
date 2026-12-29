"""Service layer for ITINVENT reference data: store calls, audit log, cache invalidation."""
from __future__ import annotations

import logging
from typing import Any, Dict, List, Optional

from backend.database import itinvent_reference_writes as store
from backend.database.equipment_db import invalidate_equipment_cache

logger = logging.getLogger(__name__)

ReferenceDataError = store.ReferenceDataError
KINDS = store.KINDS
MANAGED_CI_TYPES = store.MANAGED_CI_TYPES


def _store():
    from backend.database.equipment_pg_context import current
    binding = current()
    if binding is None:
        return store
    from backend.database.itinvent_reference_pg import PostgresReferences
    return PostgresReferences(*binding)


def writable() -> bool:
    from backend.database.equipment_pg_context import current
    binding = current()
    return binding is None or binding[0].writable


def _audit(action: str, *, actor: str, db_id: Optional[str], kind: str, **details: Any) -> None:
    # Secret-free audit trail: who changed which reference row in which database.
    logger.info(
        "itinvent_reference_%s actor=%s db=%s kind=%s details=%s",
        action,
        actor,
        db_id or "default",
        kind,
        details,
    )


def merge_models(data: dict, *, preview: bool) -> dict:
    from backend.database.equipment_pg_context import current
    from backend.database.itinvent_model_merge import merge

    binding = current()
    if not binding:
        raise ReferenceDataError("invalid", "Объединение доступно только в PostgreSQL")
    pg, actor = binding
    result = merge(pg, actor, data, preview=preview)
    if not preview:
        invalidate_equipment_cache(pg.db_id)
        _audit("merged", actor=actor.username, db_id=pg.db_id, kind="models",
               source=data["source_id"], target=data["target_id"], category=data["ci_type"], moved=result["moved"])
    return result


def list_references(kind: str, db_id: Optional[str], **filters: Any) -> List[dict]:
    return _store().list_references(kind, db_id, **filters)


def get_usage(kind: str, ref_id: Any, db_id: Optional[str], *, ci_type: Any = None) -> dict:
    return _store().get_reference_usage(kind, ref_id, db_id, ci_type=ci_type)


def create(kind: str, payload: Dict[str, Any], db_id: Optional[str], *, actor: str) -> dict:
    row = _store().create_reference(kind, payload, db_id)
    invalidate_equipment_cache(db_id)
    _audit("created", actor=actor, db_id=db_id, kind=kind, row=row)
    return row


def update(kind: str, ref_id: Any, payload: Dict[str, Any], db_id: Optional[str], *, actor: str, ci_type: Any = None) -> dict:
    changed = _store().update_reference(kind, ref_id, payload, db_id, ci_type=ci_type)
    invalidate_equipment_cache(db_id)
    _audit("updated", actor=actor, db_id=db_id, kind=kind, before=changed["before"], after=changed["after"])
    return changed["after"]


def delete(kind: str, ref_id: Any, db_id: Optional[str], *, actor: str, ci_type: Any = None) -> dict:
    row = _store().delete_reference(kind, ref_id, db_id, ci_type=ci_type)
    invalidate_equipment_cache(db_id)
    _audit("deleted", actor=actor, db_id=db_id, kind=kind, row=row)
    return row
