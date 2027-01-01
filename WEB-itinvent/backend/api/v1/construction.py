from __future__ import annotations

import logging
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.concurrency import run_in_threadpool
from sqlalchemy.exc import IntegrityError, SQLAlchemyError

from backend.api.deps import require_permission
from backend.api.v1.construction_work import router as work_router
from backend.appdb.db import AppDatabaseConfigurationError
from backend.models.auth import User
from backend.models.company_structure import CompanyStructureLeaderCandidatesResponse
from backend.models.construction import (
    ConstructionDirectionDetail,
    ConstructionManagedObject,
    ConstructionManagementResponse,
    ConstructionObjectDetail,
    ConstructionObjectRequestsResponse,
    ConstructionObjectSaveRequest,
    ConstructionObjectsResponse,
)
from backend.services.address_book_service import address_book_service
from backend.services.authorization_service import PERM_CONSTRUCTION_READ, PERM_CONSTRUCTION_WRITE
from backend.services.company_structure_service import get_company_structure_service
from backend.services.construction_management_service import (
    ConstructionObjectConflict,
    SITE_ROLE_KEYS,
    get_construction_management_service,
    normalize_construction_group_ref,
)
from backend.services.warehouse_1c_service import (
    Warehouse1CCatalogUnavailableError,
    Warehouse1CQueryError,
    Warehouse1CValidationError,
)
from backend.services.construction_bsbf import ConstructionScopeNotFound, construction_bsbf, current_sites, project_groups


router = APIRouter()


def _only_bsbf(object_id: str):
    if not object_id.startswith("bsbf-"):
        raise HTTPException(404, "Площадка не найдена")


router.include_router(work_router, dependencies=[Depends(_only_bsbf)])
logger = logging.getLogger(__name__)


def _management_service():
    try:
        return get_construction_management_service()
    except (RuntimeError, AppDatabaseConfigurationError) as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


def _raise_data_error(exc: ValueError) -> None:
    status = 404 if "не найден" in str(exc).casefold() else 409 if "уже привязана" in str(exc).casefold() else 400
    raise HTTPException(status_code=status, detail=str(exc)) from exc


def _sites():
    try:
        return current_sites()
    except Warehouse1CQueryError as exc:
        raise HTTPException(502, str(exc)) from exc


def _resolve_object_detail(object_id: str) -> ConstructionObjectDetail:
    _only_bsbf(object_id)
    site = _sites().get(object_id)
    if not site:
        raise HTTPException(404, "Площадка не найдена")
    try:
        managed = get_construction_management_service().get_object(object_id, include_history=True)
    except ValueError:
        managed = {}
    except (RuntimeError, AppDatabaseConfigurationError, SQLAlchemyError):
        logger.warning("Construction team unavailable")
        managed = {}
    return ConstructionObjectDetail.model_validate({
        **managed, "id": object_id, "name": site["name"], "managed": bool(managed),
        "groups": project_groups(site["source_groups"], managed),
        "work_group_refs": [g["group_ref"] for g in managed.get("groups", [])],
    })


def _resolve_direction(object_id: str, group_ref: str) -> tuple[ConstructionObjectDetail, str]:
    detail = _resolve_object_detail(object_id)
    try:
        normalized_group = normalize_construction_group_ref(group_ref)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    owned = {item.group_ref for item in detail.groups}
    if normalized_group not in owned:
        raise HTTPException(status_code=404, detail="Направление не найдено в объекте")
    return detail, normalized_group


def _direction_detail(detail: ConstructionObjectDetail, group_ref: str) -> ConstructionDirectionDetail:
    group = next(item for item in detail.groups if item.group_ref == group_ref)
    history = [
        item for item in detail.role_history
        if item.group_ref == group_ref or (not item.group_ref and item.role_key in SITE_ROLE_KEYS)
    ]
    return ConstructionDirectionDetail(
        object_id=detail.id,
        object_name=detail.name,
        group_ref=group.group_ref,
        group_name=group.group_name,
        managed=detail.managed and group_ref in detail.work_group_refs,
        object_team=detail.team,
        role_history=history,
        chief_engineer=group.chief_engineer,
        handed_over=group.handed_over,
    )


async def _resolve_person(employee_code: str) -> dict[str, str]:
    person = await run_in_threadpool(address_book_service.get_person_by_code, employee_code)
    if person is None:
        raise HTTPException(
            status_code=400,
            detail=f"Сотрудник с кодом ЗУП {employee_code} не найден",
        )
    return {
        "employee_code": str(person.get("employee_code") or "").strip(),
        "full_name": str(person.get("full_name") or "").strip(),
        "position": str(person.get("position") or "").strip(),
        "department": str(person.get("department") or "").strip(),
        "department_location": str(person.get("department_location") or "").strip(),
    }


async def _resolve_role_candidates(
    payload: ConstructionObjectSaveRequest,
) -> dict[str, dict | None] | None:
    if payload.roles is None:
        return None
    requested: dict[str, str | None] = {}
    for item in payload.roles:
        if item.role_key in requested:
            raise HTTPException(status_code=400, detail="Одна роль не может быть указана дважды")
        if item.role_key not in SITE_ROLE_KEYS:
            raise HTTPException(status_code=400, detail=f"Недопустимая роль: {item.role_key}")
        code = str(item.employee_code or "").strip()
        requested[item.role_key] = code or None

    result: dict[str, dict | None] = {}
    for role_key, employee_code in requested.items():
        if not employee_code:
            result[role_key] = None
            continue
        result[role_key] = await _resolve_person(employee_code)
    return result


async def _fetch_object_requests(
    *,
    whole_site: bool,
    site_id: str,
    group_refs: list[str],
    view: str,
    q: str,
    stage: str,
    overdue: bool | None,
    warehouse_ref: str,
    buyer: str,
    responsible: str,
    limit: int,
    cursor: str,
    refresh: bool,
) -> ConstructionObjectRequestsResponse:
    _only_bsbf(site_id)
    try:
        result = await construction_bsbf.get_construction_object_requests(
            whole_site=whole_site,
            site_id=site_id,
            group_refs=group_refs,
            view=view,
            search=q,
            stage=stage,
            overdue=overdue,
            warehouse_ref=warehouse_ref,
            buyer=buyer,
            responsible=responsible,
            limit=limit,
            cursor=cursor or None,
            refresh=refresh,
        )
        return ConstructionObjectRequestsResponse.model_validate(result)
    except ConstructionScopeNotFound as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except Warehouse1CCatalogUnavailableError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Warehouse1CValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Warehouse1CQueryError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@router.get("/objects", response_model=ConstructionObjectsResponse)
async def list_construction_objects(
    q: str = Query("", min_length=0, max_length=200),
    kind: str = Query("all", pattern="^(all|project|general|unassigned)$"),
    limit: int = Query(24, ge=1, le=48),
    cursor: str = Query("", max_length=512),
    refresh: bool = Query(False),
    _current_user: User = Depends(require_permission(PERM_CONSTRUCTION_READ)),
) -> ConstructionObjectsResponse:
    try:
        managed_objects: list[dict] = []
        management_available = False
        try:
            management_service = get_construction_management_service()
            managed_objects = await run_in_threadpool(management_service.get_snapshot_definitions)
            management_available = True
        except (RuntimeError, AppDatabaseConfigurationError, SQLAlchemyError) as exc:
            logger.warning("Construction management overlay unavailable: %s", exc)
        result = await construction_bsbf.get_construction_objects(
            search=q,
            kind=kind,
            limit=limit,
            cursor=cursor or None,
            refresh=refresh,
            managed_objects=managed_objects,
        )
        result["management_available"] = management_available
        return ConstructionObjectsResponse.model_validate(result)
    except Warehouse1CCatalogUnavailableError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Warehouse1CValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Warehouse1CQueryError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@router.get("/objects/{object_id}", response_model=ConstructionObjectDetail)
async def get_construction_object(
    object_id: str,
    _current_user: User = Depends(require_permission(PERM_CONSTRUCTION_READ)),
) -> ConstructionObjectDetail:
    return await run_in_threadpool(_resolve_object_detail, object_id)


@router.get(
    "/objects/{object_id}/directions/{group_ref}",
    response_model=ConstructionDirectionDetail,
)
async def get_construction_direction(
    object_id: str,
    group_ref: str,
    _current_user: User = Depends(require_permission(PERM_CONSTRUCTION_READ)),
) -> ConstructionDirectionDetail:
    detail, normalized_group = await run_in_threadpool(_resolve_direction, object_id, group_ref)
    return _direction_detail(detail, normalized_group)


@router.get(
    "/objects/{object_id}/requests",
    response_model=ConstructionObjectRequestsResponse,
)
async def list_construction_object_requests(
    object_id: str,
    view: str = Query("active", max_length=16),
    q: str = Query("", max_length=200),
    stage: str = Query("", max_length=32),
    overdue: bool | None = Query(None),
    warehouse_ref: str = Query("", max_length=64),
    buyer: str = Query("", max_length=255),
    responsible: str = Query("", max_length=255),
    limit: int = Query(25, ge=1, le=100),
    cursor: str = Query("", max_length=512),
    refresh: bool = Query(False),
    _current_user: User = Depends(require_permission(PERM_CONSTRUCTION_READ)),
) -> ConstructionObjectRequestsResponse:
    return await _fetch_object_requests(
        whole_site=True,
        site_id=object_id,
        group_refs=[],
        view=view,
        q=q,
        stage=stage,
        overdue=overdue,
        warehouse_ref=warehouse_ref,
        buyer=buyer,
        responsible=responsible,
        limit=limit,
        cursor=cursor,
        refresh=refresh,
    )


@router.get(
    "/objects/{object_id}/directions/{group_ref}/requests",
    response_model=ConstructionObjectRequestsResponse,
)
async def list_construction_direction_requests(
    object_id: str,
    group_ref: str,
    view: str = Query("active", max_length=16),
    q: str = Query("", max_length=200),
    stage: str = Query("", max_length=32),
    overdue: bool | None = Query(None),
    warehouse_ref: str = Query("", max_length=64),
    buyer: str = Query("", max_length=255),
    responsible: str = Query("", max_length=255),
    limit: int = Query(25, ge=1, le=100),
    cursor: str = Query("", max_length=512),
    refresh: bool = Query(False),
    _current_user: User = Depends(require_permission(PERM_CONSTRUCTION_READ)),
) -> ConstructionObjectRequestsResponse:
    return await _fetch_object_requests(
        whole_site=False,
        site_id=object_id,
        group_refs=[group_ref],
        view=view,
        q=q,
        stage=stage,
        overdue=overdue,
        warehouse_ref=warehouse_ref,
        buyer=buyer,
        responsible=responsible,
        limit=limit,
        cursor=cursor,
        refresh=refresh,
    )


async def _fetch_request_detail(object_id: str, request_ref: str, group_ref: str | None = None) -> dict[str, Any]:
    _only_bsbf(object_id)
    try:
        result = await construction_bsbf.get_construction_object_request_detail(
            site_id=object_id,
            group_refs=[] if group_ref is None else [group_ref],
            whole_site=group_ref is None,
            request_ref=request_ref,
        )
    except ConstructionScopeNotFound as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except Warehouse1CCatalogUnavailableError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Warehouse1CValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Warehouse1CQueryError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    if result is None:
        message = "Заявка объекта не найдена" if group_ref is None else "Заявка направления не найдена"
        raise HTTPException(status_code=404, detail=message)
    return result


@router.get("/objects/{object_id}/requests/{request_ref}", response_model=dict[str, Any])
async def get_construction_object_request(
    object_id: str,
    request_ref: str,
    _current_user: User = Depends(require_permission(PERM_CONSTRUCTION_READ)),
) -> dict[str, Any]:
    return await _fetch_request_detail(object_id, request_ref)


@router.get(
    "/objects/{object_id}/directions/{group_ref}/requests/{request_ref}",
    response_model=dict[str, Any],
)
async def get_construction_direction_request(
    object_id: str,
    group_ref: str,
    request_ref: str,
    _current_user: User = Depends(require_permission(PERM_CONSTRUCTION_READ)),
) -> dict[str, Any]:
    return await _fetch_request_detail(object_id, request_ref, group_ref)


@router.get("/employee-candidates", response_model=CompanyStructureLeaderCandidatesResponse)
async def list_construction_employee_candidates(
    q: str = Query("", max_length=200),
    limit: int = Query(30, ge=1, le=100),
    _: User = Depends(require_permission(PERM_CONSTRUCTION_WRITE)),
):
    try:
        directory = get_company_structure_service()
        return await run_in_threadpool(directory.list_leader_candidates, q, limit=int(limit))
    except (RuntimeError, AppDatabaseConfigurationError) as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@router.get("/management", response_model=ConstructionManagementResponse)
async def get_construction_management_context(
    _: User = Depends(require_permission(PERM_CONSTRUCTION_WRITE)),
) -> ConstructionManagementResponse:
    service = _management_service()
    objects = await run_in_threadpool(
        service.list_objects,
        include_inactive=False,
        include_history=True,
    )
    sites = await run_in_threadpool(_sites)
    managed = []
    for obj in objects:
        site = sites.get(obj["id"])
        if site:
            managed.append({**obj, "name": site["name"], "groups": project_groups(site["source_groups"], obj)})
    return ConstructionManagementResponse.model_validate({
        "objects": managed,
        "available_groups": [group for site in sites.values() for group in site["source_groups"]],
    })


async def _save_managed_object(
    *,
    object_id: str | None,
    payload: ConstructionObjectSaveRequest,
    current_user: User,
) -> ConstructionManagedObject:
    service = _management_service()
    sites = await run_in_threadpool(_sites)
    refs = sorted(group.group_ref for group in payload.groups)
    matches = [site for key, site in sites.items() if (not object_id or key == object_id)
               and sorted(g["group_ref"] for g in site["source_groups"]) == refs]
    if len(matches) != 1 or payload.name.strip() != matches[0]["name"]:
        raise HTTPException(409, "Название и проекты задаёт 1С 3.0. Обновите площадку.")
    site = matches[0]
    role_candidates = await _resolve_role_candidates(payload)
    project_updates = {}
    people = {}
    for group in payload.groups:
        update = {}
        if "handed_over" in group.model_fields_set:
            update["handed_over"] = group.handed_over
        if "chief_engineer_code" in group.model_fields_set:
            code = (group.chief_engineer_code or "").strip()
            if code and code not in people:
                people[code] = await _resolve_person(code)
            update["chief_engineer"] = people.get(code)
        if update:
            project_updates[group.group_ref] = update
    try:
        result = await run_in_threadpool(
            service.save_object,
            object_id=object_id,
            create_id=None if object_id else site["object_ref"],
            name=site["name"],
            groups=site["source_groups"],
            role_candidates=role_candidates,
            project_updates=project_updates,
            actor_user_id=current_user.id,
            expected_updated_at=payload.expected_updated_at,
        )
    except IntegrityError as exc:
        raise HTTPException(409, "Настройки площадки уже изменены. Обновите карточку.") from exc
    except ConstructionObjectConflict as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ValueError as exc:
        _raise_data_error(exc)
    return ConstructionManagedObject.model_validate(result)


@router.post("/management/objects", response_model=ConstructionManagedObject, status_code=201)
async def create_managed_construction_object(
    payload: ConstructionObjectSaveRequest,
    current_user: User = Depends(require_permission(PERM_CONSTRUCTION_WRITE)),
) -> ConstructionManagedObject:
    return await _save_managed_object(object_id=None, payload=payload, current_user=current_user)


@router.put("/management/objects/{object_id}", response_model=ConstructionManagedObject)
async def update_managed_construction_object(
    object_id: str,
    payload: ConstructionObjectSaveRequest,
    current_user: User = Depends(require_permission(PERM_CONSTRUCTION_WRITE)),
) -> ConstructionManagedObject:
    return await _save_managed_object(object_id=object_id, payload=payload, current_user=current_user)
