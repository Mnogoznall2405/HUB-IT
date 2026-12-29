"""Admin CRUD for ITINVENT reference data (vendors, branches, statuses, locations, types, models)."""
from __future__ import annotations

from contextlib import asynccontextmanager
from typing import Any, Dict, Optional

from fastapi import APIRouter, Body, Depends, HTTPException, Query, Request, status
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, ConfigDict, Field, StrictBool

from backend.api.deps import get_request_scoped_database_id, require_permission
from backend.models.auth import User
from backend.services import itinvent_reference_service as service
from backend.services.authorization_service import PERM_DATABASE_REFERENCES_MANAGE, PERM_DATABASE_WRITE


async def _reference_scope(
    request: Request,
    db_id: Optional[str] = Depends(get_request_scoped_database_id),
    user: User = Depends(require_permission(PERM_DATABASE_REFERENCES_MANAGE)),
):
    from backend.database.equipment_pg_context import current, equipment_backend

    if equipment_backend() == "sqlserver" and not getattr(request.app.state, "equipment_read_engine", None):
        yield
        return
    from backend.api.v1.equipment import postgres_catalog_scope
    if not db_id:
        from backend.config import config
        db_id = config.database.database
    async with asynccontextmanager(postgres_catalog_scope)(request, db_id, user):
        pg, _ = current()
        if pg.scope is not None:
            raise HTTPException(403, "Для управления общими справочниками нужен доступ ко всем филиалам")
        yield


router = APIRouter(dependencies=[Depends(_reference_scope)])

_STATUS_BY_CODE = {
    "invalid": status.HTTP_400_BAD_REQUEST,
    "not_found": status.HTTP_404_NOT_FOUND,
    "duplicate": status.HTTP_409_CONFLICT,
    "in_use": status.HTTP_409_CONFLICT,
}


def _raise(error: service.ReferenceDataError) -> None:
    detail: Any = error.message
    if error.extra.get("usage"):
        detail = {"message": error.message, "usage": error.extra["usage"]}
    raise HTTPException(status_code=_STATUS_BY_CODE.get(error.code, status.HTTP_400_BAD_REQUEST), detail=detail)


class ModelPair(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    source_id: int = Field(ge=0, le=2147483647)
    target_id: int = Field(ge=0, le=2147483647)
    ci_type: int


class ModelConfirmation(ModelPair):
    preview_token: str = Field(pattern=r"^[a-f0-9]{64}$")
    confirm: StrictBool
    accept_vendor_change: StrictBool = False


@router.post("/models/merge/preview")
async def preview_model_merge(pair: ModelPair, _: User = Depends(require_permission(PERM_DATABASE_WRITE))):
    try:
        return await run_in_threadpool(service.merge_models, pair.model_dump(), preview=True)
    except service.ReferenceDataError as error:
        _raise(error)


@router.post("/models/merge/confirm")
async def confirm_model_merge(pair: ModelConfirmation, _: User = Depends(require_permission(PERM_DATABASE_WRITE))):
    try:
        return await run_in_threadpool(service.merge_models, pair.model_dump(), preview=False)
    except service.ReferenceDataError as error:
        _raise(error)


@router.get("/meta")
async def get_meta(
    _: User = Depends(require_permission(PERM_DATABASE_REFERENCES_MANAGE)),
):
    return {
        "kinds": list(service.KINDS),
        "ci_types": [
            {"value": 1, "label": "Оборудование"},
            {"value": 4, "label": "Расходники"},
        ],
    }


@router.get("/{kind}")
async def list_references(
    kind: str,
    ci_type: Optional[int] = Query(None),
    type_no: Optional[int] = Query(None),
    branch_no: Optional[int] = Query(None),
    q: Optional[str] = Query(None, max_length=100),
    db_id: Optional[str] = Depends(get_request_scoped_database_id),
    _: User = Depends(require_permission(PERM_DATABASE_REFERENCES_MANAGE)),
):
    try:
        items = await run_in_threadpool(
            service.list_references, kind, db_id, ci_type=ci_type, type_no=type_no, branch_no=branch_no, q=q
        )
    except service.ReferenceDataError as error:
        _raise(error)
    return {"items": items, "writable": service.writable()}


@router.get("/{kind}/{ref_id}/usage")
async def get_reference_usage(
    kind: str,
    ref_id: int,
    ci_type: Optional[int] = Query(None),
    db_id: Optional[str] = Depends(get_request_scoped_database_id),
    _: User = Depends(require_permission(PERM_DATABASE_REFERENCES_MANAGE)),
):
    try:
        return await run_in_threadpool(service.get_usage, kind, ref_id, db_id, ci_type=ci_type)
    except service.ReferenceDataError as error:
        _raise(error)


@router.post("/{kind}", status_code=status.HTTP_201_CREATED)
async def create_reference(
    kind: str,
    payload: Dict[str, Any] = Body(...),
    db_id: Optional[str] = Depends(get_request_scoped_database_id),
    current_user: User = Depends(require_permission(PERM_DATABASE_REFERENCES_MANAGE)),
):
    try:
        return await run_in_threadpool(service.create, kind, payload, db_id, actor=current_user.username)
    except service.ReferenceDataError as error:
        _raise(error)


@router.patch("/{kind}/{ref_id}")
async def update_reference(
    kind: str,
    ref_id: int,
    payload: Dict[str, Any] = Body(...),
    ci_type: Optional[int] = Query(None),
    db_id: Optional[str] = Depends(get_request_scoped_database_id),
    current_user: User = Depends(require_permission(PERM_DATABASE_REFERENCES_MANAGE)),
):
    try:
        return await run_in_threadpool(
            service.update, kind, ref_id, payload, db_id, actor=current_user.username, ci_type=ci_type
        )
    except service.ReferenceDataError as error:
        _raise(error)


@router.delete("/{kind}/{ref_id}")
async def delete_reference(
    kind: str,
    ref_id: int,
    ci_type: Optional[int] = Query(None),
    db_id: Optional[str] = Depends(get_request_scoped_database_id),
    current_user: User = Depends(require_permission(PERM_DATABASE_REFERENCES_MANAGE)),
):
    try:
        row = await run_in_threadpool(
            service.delete, kind, ref_id, db_id, actor=current_user.username, ci_type=ci_type
        )
    except service.ReferenceDataError as error:
        _raise(error)
    return {"success": True, "deleted": row}
