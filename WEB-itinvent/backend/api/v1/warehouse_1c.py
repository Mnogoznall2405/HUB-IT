# -*- coding: utf-8 -*-
from __future__ import annotations

import os
from typing import Any, Annotated

from fastapi import APIRouter, Body, Cookie, Depends, Header, HTTPException, Query, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from urllib.parse import quote

from backend.api.deps import (
    get_current_active_user,
    get_current_admin_user,
    get_current_database_id,
    require_permission,
)
from backend.models.auth import User
from backend.models.warehouse_1c import (
    EmployeeOwnerLinkRequest,
    ReconcileAiSuggestRequest,
    ReconcileApplyPartNoRequest,
    ReconcileAutoLinkRequest,
    ReconcileMarkNotIn1CRequest,
    Warehouse1CBalanceBatchRequest,
    Warehouse1CPartNoCheckRequest,
    WarehouseOwnerLinkRequest,
)
from backend.services.authorization_service import (
    PERM_DATABASE_WRITE,
    PERM_WAREHOUSE_1C_IT_REQUESTS_READ,
    PERM_WAREHOUSE_1C_READ,
    PERM_WAREHOUSE_1C_RECONCILE_WRITE,
)
from backend.services.one_c_reconcile_registry_service import OneCReconcileRegistryConflict
from backend.services.warehouse_1c_scope import (
    Warehouse1CAllScopeConfigurationError,
    allowlisted_reconcile_db_configs,
)
from backend.services.one_c_catalog_compact_flags import opaque_routing_user_key
from backend.services.warehouse_1c_service import (
    Warehouse1CCatalogUnavailableError,
    Warehouse1CQueryError,
    Warehouse1CUnavailableError,
    Warehouse1CValidationError,
    warehouse_1c_service,
)


router = APIRouter()

_SENSITIVE_FILE_HEADERS = {
    "Cache-Control": "private, no-store, max-age=0",
    "X-Content-Type-Options": "nosniff",
}


async def _run_or_raise(coro):
    try:
        return await coro
    except Warehouse1CCatalogUnavailableError as exc:
        raise HTTPException(
            status_code=503,
            detail={"code": "catalog_unavailable", "message": str(exc)},
        ) from exc
    except Warehouse1CValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except OneCReconcileRegistryConflict as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "reconcile_version_conflict",
                "message": str(exc),
            },
        ) from exc
    except Warehouse1CUnavailableError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Warehouse1CQueryError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


def _is_admin(current_user: User) -> bool:
    return str(current_user.role or "").strip().lower() == "admin"


def _reconcile_write_enabled() -> bool:
    """Return the rollout switch for every HUB-side reconcile mutation.

    The switch deliberately governs registry links, their legacy ``PART_NO``
    projection, and owner mappings together.  A permission alone must never
    accidentally re-open a write path during audit-only rollout.
    """
    # The registry/audit migration is now the normal production baseline.
    # Set the flag explicitly to 0 only for a controlled audit-only rollback.
    value = str(os.getenv("WAREHOUSE_1C_RECONCILE_REGISTRY_WRITE_ENABLED", "1")).strip().lower()
    return value in {"1", "true", "yes", "on"}


def _require_reconcile_write_enabled() -> None:
    if not _reconcile_write_enabled():
        raise HTTPException(
            status_code=409,
            detail=(
                "1C reconciliation write mode is disabled by feature flag; "
                "the current rollout is preview/audit-only"
            ),
        )


def _resolve_scoped_hub_db(
    *,
    current_user: User,
    selected_db_id: str | None,
    requested_scope: str = "current",
) -> tuple[str | None, str]:
    """Resolve one server-owned HUB database, or explicit admin-only ``all``.

    A browser header is only a hint.  In particular, an ordinary user without
    an assigned or persisted database must never turn ``None`` into a query
    across every configured HUB database.
    """
    scope = str(requested_scope or "current").strip().lower() or "current"
    if scope not in {"current", "all"}:
        raise HTTPException(status_code=422, detail="scope must be current or all")
    if scope == "all":
        if not _is_admin(current_user):
            raise HTTPException(status_code=403, detail="Cross-DB reconciliation is available to administrators only")
        from backend.api.v1.database import get_all_db_configs

        try:
            allowed = allowlisted_reconcile_db_configs(get_all_db_configs())
        except Warehouse1CAllScopeConfigurationError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        if not allowed:
            # Defensive: the helper currently raises for this case, but a
            # cross-DB aggregate must stay fail-closed if that changes.
            raise HTTPException(status_code=409, detail="No HUB databases are allowlisted for scope=all")
        return None, "all"

    from backend.api.v1.database import normalize_database_id, resolve_current_database_id

    if _is_admin(current_user):
        # ``get_current_database_id`` has already validated the selected
        # database. Fall back to a configured server default instead of an
        # accidental all-database read when the admin has not selected one.
        current = normalize_database_id(selected_db_id)
        if not current:
            current, _ = resolve_current_database_id(current_user, include_default=True)
            current = normalize_database_id(current)
    else:
        # Do not pass request headers/cookies here: a non-admin's reconcile
        # scope comes only from an assignment or persisted server-side choice.
        current, _ = resolve_current_database_id(current_user, include_default=False)
        current = normalize_database_id(current)

    if not current:
        raise HTTPException(
            status_code=409,
            detail="Select or assign a HUB database before using 1C reconciliation",
        )
    return current, "current"


async def _require_expected_part_no(
    *,
    inv_no: str,
    expected_part_no: str | None,
    db_id: str | None,
) -> None:
    """Reject a stale manual reconcile decision when the observed PART_NO changed."""
    if expected_part_no is None:
        return

    from backend.database import queries as db_queries

    equipment = await run_in_threadpool(db_queries.get_equipment_by_inv, inv_no, db_id)
    if not equipment:
        raise HTTPException(status_code=404, detail="HUB equipment was not found")

    current_part_no = str(equipment.get("part_no") or equipment.get("PART_NO") or "").strip()
    if current_part_no.casefold() != expected_part_no.strip().casefold():
        raise HTTPException(
            status_code=409,
            detail={
                "code": "reconcile_part_no_conflict",
                "message": "PART_NO changed since this reconcile decision was opened",
                "current_part_no": current_part_no,
            },
        )


async def _hub_catalogs(
    request: Request,
    db_id: str | None = Depends(get_current_database_id),
    user: User = Depends(get_current_active_user),
):
    from contextlib import AsyncExitStack, asynccontextmanager
    from dataclasses import replace
    from backend.api.v1.database import get_all_db_configs
    from backend.api.v1.equipment import _postgres_reads, postgres_catalog_scope
    from backend.database.equipment_pg_context import bind_report_catalogs, equipment_backend

    if equipment_backend() == "sqlserver":
        yield
        return
    scope = request.query_params.get("scope", "current") if request.method == "GET" else "current"
    target, mode = _resolve_scoped_hub_db(
        current_user=user, selected_db_id=db_id, requested_scope=scope)
    if mode == "current":
        async with asynccontextmanager(postgres_catalog_scope)(request, target, user):
            yield
        return
    async with AsyncExitStack() as stack:
        catalogs = {}
        for row in allowlisted_reconcile_db_configs(get_all_db_configs()):
            catalog = row["id"]
            pg = await stack.enter_async_context(asynccontextmanager(_postgres_reads)(request, catalog, user))
            if pg is None:
                raise HTTPException(503, "База оборудования недоступна")
            catalogs[catalog] = replace(pg, writable=False)
        with bind_report_catalogs(catalogs, user):
            yield


async def _inventory_service(
    branch_no: int | None = Query(None, ge=1),
    db_id: str | None = Depends(get_current_database_id),
    user: User = Depends(get_current_active_user),
):
    """Only a validated HUB catalog + branch can select the secondary read service."""
    if branch_no is None:
        return warehouse_1c_service
    from backend.services.inventory_1c import inventory_source

    target, _ = _resolve_scoped_hub_db(current_user=user, selected_db_id=db_id)
    from backend.api.v1.equipment import _branch_scope

    allowed = await _branch_scope(user, target)
    if allowed is not None and branch_no not in allowed:
        raise HTTPException(403, "Филиал недоступен")
    if inventory_source(target, branch_no) == "bsbf":
        from backend.services.warehouse_1c_bsbf import bsbf_service

        return bsbf_service
    return warehouse_1c_service


InventoryService = Annotated[Any, Depends(_inventory_service)]


async def _inventory_comparison(
    request: Request,
    inventory: InventoryService = warehouse_1c_service,
    _=Depends(_hub_catalogs),
):
    from backend.services.inventory_1c import comparison_source

    if "branch_no" not in request.query_params:
        yield
        return
    if request.query_params.get("scope", "current").strip().lower() != "current":
        raise HTTPException(422, "Филиал можно сравнивать только в текущем каталоге")
    token = comparison_source.set(inventory.source_base)
    try:
        yield
    finally:
        comparison_source.reset(token)


@router.get("/nomenclature/search")
async def search_nomenclature(
    q: str = Query("", min_length=0, max_length=200),
    limit: int = Query(20, ge=1, le=50),
    current_user: User = Depends(require_permission(PERM_WAREHOUSE_1C_READ)),
    inventory: InventoryService = warehouse_1c_service,
):
    routing_key = opaque_routing_user_key(
        getattr(current_user, "id", None),
        username=getattr(current_user, "username", None),
    )
    return await _run_or_raise(
        inventory.search_nomenclature(
            q, limit, routing_user_key=routing_key or None
        )
    )


@router.get("/warehouses/search")
async def search_warehouses(
    q: str = Query("", min_length=0, max_length=200),
    limit: int = Query(20, ge=1, le=100),
    inventory: InventoryService = warehouse_1c_service,
    current_user: User = Depends(require_permission(PERM_WAREHOUSE_1C_READ)),
):
    routing_key = opaque_routing_user_key(
        getattr(current_user, "id", None),
        username=getattr(current_user, "username", None),
    )
    return await _run_or_raise(
        inventory.search_warehouses(
            q, limit, routing_user_key=routing_key or None
        )
    )


@router.get("/nomenclature/suggest")
async def suggest_nomenclature(
    text: str = Query("", min_length=0, max_length=500),
    limit: int = Query(20, ge=1, le=50),
    current_user: User = Depends(require_permission(PERM_WAREHOUSE_1C_READ)),
    inventory: InventoryService = warehouse_1c_service,
):
    routing_key = opaque_routing_user_key(
        getattr(current_user, "id", None),
        username=getattr(current_user, "username", None),
    )
    return await _run_or_raise(
        inventory.suggest_nomenclature(
            text, limit, routing_user_key=routing_key or None
        )
    )


@router.get("/employee-warehouse")
async def get_employee_warehouse(
    employee_name: str = Query("", max_length=200),
    branch_no: int | None = Query(None, ge=1),
    warehouse_ref: str = Query("", max_length=64),
    load_balances: bool = Query(True),
    limit: int = Query(200, ge=1, le=500),
    _: User = Depends(require_permission(PERM_WAREHOUSE_1C_READ)),
    inventory: InventoryService = warehouse_1c_service,
):
    result = await _run_or_raise(
        inventory.get_employee_warehouse(
            **({"branch_no": branch_no} if inventory.source_base == "bsbf" else {}),
            employee_name=employee_name,
            warehouse_ref=warehouse_ref,
            load_balances=load_balances,
            balances_limit=limit,
        )
    )
    return {**result, "source_base": inventory.source_base}


@router.get("/dismissed-warehouses")
async def get_dismissed_employee_warehouses(
    limit: int = Query(1000, ge=1, le=5000),
    _: User = Depends(require_permission(PERM_WAREHOUSE_1C_READ)),
):
    return await _run_or_raise(
        warehouse_1c_service.get_dismissed_employee_warehouses(limit=limit)
    )


@router.get("/employee-compare-summary", dependencies=[Depends(_hub_catalogs)])
async def get_employee_compare_summary(
    refresh: bool = Query(False),
    current_user: User = Depends(require_permission(PERM_WAREHOUSE_1C_READ)),
    db_id: str | None = Depends(get_current_database_id),
):
    target_db_id, _ = _resolve_scoped_hub_db(
        current_user=current_user,
        selected_db_id=db_id,
        requested_scope="current",
    )
    return await _run_or_raise(
        warehouse_1c_service.get_employee_compare_summary(db_id=target_db_id, refresh=refresh)
    )


@router.get("/balances")
async def get_balances(
    nomenclature_ref: str = Query("", max_length=64),
    warehouse_ref: str = Query("", max_length=64),
    q: str = Query("", max_length=200),
    limit: int = Query(200, ge=1, le=500),
    include_meta: bool = Query(False),
    _: User = Depends(require_permission(PERM_WAREHOUSE_1C_READ)),
    inventory: InventoryService = warehouse_1c_service,
):
    return await _run_or_raise(
        inventory.get_balances(
            nomenclature_ref=nomenclature_ref,
            warehouse_ref=warehouse_ref,
            text=q,
            limit=limit,
            include_meta=include_meta,
        )
    )


@router.get("/balances-with-hub", dependencies=[Depends(_inventory_comparison)])
async def get_balances_with_hub(
    nomenclature_ref: str = Query(..., max_length=64),
    part_no: str = Query("", max_length=200),
    nomenclature_code: str = Query("", max_length=200),
    model_name: str = Query("", max_length=500),
    hub_query: str = Query("", max_length=500),
    hub_query_source: str = Query("model", max_length=32),
    limit: int = Query(200, ge=1, le=500),
    scope: str = Query("current", max_length=16),
    db_id: str | None = Depends(get_current_database_id),
    current_user: User = Depends(require_permission(PERM_WAREHOUSE_1C_READ)),
    inventory: InventoryService = warehouse_1c_service,
):
    target_db_id, resolved_scope = _resolve_scoped_hub_db(
        current_user=current_user,
        selected_db_id=db_id,
        requested_scope=scope,
    )
    return await _run_or_raise(
        inventory.get_balances_with_hub(
            nomenclature_ref=nomenclature_ref,
            part_no=part_no,
            nomenclature_code=nomenclature_code,
            model_name=model_name,
            hub_query=hub_query,
            hub_query_source=hub_query_source,
            limit=limit,
            db_id=target_db_id,
            scope=resolved_scope,
            include_meta=True,
        )
    )


_CYR_TO_LAT = str.maketrans("авекмнорстухАВЕКМНОРСТУХ", "abekmhopctyxABEKMHOPCTYX")
_LAT_TO_CYR = str.maketrans("abcehkmoptxyABCEHKMOPTXY", "авсенкмортхуАВСЕНКМОРТХУ")


def _code_search_variants(code: str) -> list[str]:
    """Текстовые варианты кода для поиска в 1С.

    В базах встречаются коды, записанные латинскими буквами-двойниками
    (CB-00159398 вместо ЦБ-00159398) — текстовый ПОДОБНО такие не ловит,
    поэтому ищем оба написания.
    """
    base = str(code or "").strip()
    if not base:
        return []
    variants = [base]
    swapped = base.translate(_CYR_TO_LAT)
    if swapped != base:
        variants.append(swapped)
    return variants


def _loose_part_no_key(code: str) -> str:
    """Ключ сравнения кодов с фолдингом латинских двойников в кириллицу."""
    from backend.database import queries as db_queries

    return db_queries._normalize_hub_part_no_text(code).translate(_LAT_TO_CYR)


@router.get("/missing-warehouse-hints", dependencies=[Depends(_inventory_comparison)])
async def get_missing_warehouse_hints(
    codes: str = Query("", max_length=2000),
    inv_nos: str = Query("", max_length=4000),
    employee_name: str = Query("", max_length=300),
    db_id: str | None = Depends(get_current_database_id),
    current_user: User = Depends(require_permission(PERM_WAREHOUSE_1C_READ)),
    inventory: InventoryService = warehouse_1c_service,
):
    """Hints for a task when the employee has no matched 1C warehouse.

    Per usable part_no: all warehouses holding a balance of that code (with the
    resolved hub owner + whether that owner already has the same code in Hub)
    and every Hub owner holding the code. Per inv_no: previous owners from
    CI_HISTORY so the task can suggest where the equipment actually sits.
    """
    from backend.database import queries as db_queries
    from backend.services.warehouse_1c_service import (
        fio_person_match_score,
        normalize_match_key,
        person_name_tokens,
    )

    code_list: list[str] = []
    seen_codes: set[str] = set()
    for raw in str(codes or "").split(","):
        code = str(raw or "").strip()
        key = code.casefold()
        if not code or not db_queries._is_usable_hub_part_no(code) or key in seen_codes:
            continue
        seen_codes.add(key)
        code_list.append(code)
        if len(code_list) >= 30:
            break

    inv_list: list[str] = []
    seen_invs: set[str] = set()
    for raw in str(inv_nos or "").split(","):
        inv_no = str(raw or "").strip()
        if not inv_no or inv_no in seen_invs:
            continue
        seen_invs.add(inv_no)
        inv_list.append(inv_no)
        if len(inv_list) >= 40:
            break

    current_employee_key = str(employee_name or "").strip().casefold()

    async def _resolve_warehouse_owner(warehouse_name: str):
        """Best hub owner for a person-named 1C warehouse, or None."""
        tokens = person_name_tokens(warehouse_name) or []
        best = None
        best_score = 0
        for token in tokens[:3]:
            try:
                candidates = await run_in_threadpool(
                    db_queries.search_owners, token, 10, db_id
                )
            except Exception:
                continue
            for row in candidates or []:
                name = str(
                    row.get("OWNER_DISPLAY_NAME") or row.get("owner_display_name") or ""
                ).strip()
                score = fio_person_match_score(warehouse_name, name)
                if score > best_score:
                    best_score = score
                    best = row
            if best_score >= 100:
                break
        if best_score < 50 or not isinstance(best, dict):
            return None
        try:
            owner_no = int(best.get("OWNER_NO") or best.get("owner_no") or 0)
        except (TypeError, ValueError):
            owner_no = 0
        return {
            "owner_no": owner_no,
            "employee_name": str(
                best.get("OWNER_DISPLAY_NAME") or best.get("owner_display_name") or ""
            ).strip(),
        }

    code_hints: list[dict[str, Any]] = []
    for code in code_list:
        code_key = _loose_part_no_key(code)
        hint: dict[str, Any] = {"code": code, "warehouses": [], "hub_holders": []}
        balance_rows: list[dict[str, Any]] = []
        balance_error = ""
        # Сначала резолвим номенклатуру по коду → остатки по ref: текстовый
        # поиск склеивает «ЦБ-00159398» в токен без дефиса и теряет такие коды.
        try:
            nom_results = await inventory.search_nomenclature(code, limit=10)
        except Exception:
            nom_results = []
        for nom in nom_results or []:
            if _loose_part_no_key(nom.get("code")) != code_key:
                continue
            ref = str(nom.get("ref") or "").strip()
            if not ref:
                continue
            try:
                rows = await inventory.get_balances(nomenclature_ref=ref, limit=200)
                balance_rows.extend(rows or [])
            except Exception as exc:
                balance_error = str(exc)[:200]
        if not balance_rows:
            for variant in _code_search_variants(code):
                try:
                    rows = await inventory.get_balances(text=variant, limit=200)
                    balance_rows.extend(rows or [])
                except Exception as exc:
                    balance_error = str(exc)[:200]
        if balance_error and not balance_rows:
            hint["balances_error"] = balance_error
        by_warehouse: dict[str, dict[str, Any]] = {}
        for row in balance_rows or []:
            row_code = _loose_part_no_key(row.get("nomenclature_code"))
            if row_code != code_key:
                continue
            qty = float(row.get("qty_balance") or 0)
            if qty <= 0:
                continue
            warehouse_name = str(row.get("warehouse_name") or "").strip()
            if not warehouse_name:
                continue
            bucket = by_warehouse.setdefault(
                warehouse_name,
                {
                    "warehouse_name": warehouse_name,
                    "warehouse_ref": str(row.get("warehouse_ref") or "").strip(),
                    "qty": 0.0,
                },
            )
            bucket["qty"] += qty
        try:
            hub_rows = await run_in_threadpool(
                db_queries.count_all_owners_by_hub_query,
                part_nos=_code_search_variants(code),
                db_id=db_id,
            )
        except Exception:
            hub_rows = []
        holder_by_owner: dict[int, dict[str, Any]] = {}
        holder_name_keys: set[str] = set()
        for row in hub_rows or []:
            try:
                owner_no = int(row.get("owner_no") or 0)
            except (TypeError, ValueError):
                continue
            if owner_no <= 0:
                continue
            holder = {
                "owner_no": owner_no,
                "employee_name": str(row.get("owner_display_name") or "").strip(),
                "count": int(row.get("hub_count") or 0),
            }
            holder_by_owner[owner_no] = holder
            name_key = normalize_match_key(holder["employee_name"])
            if name_key:
                holder_name_keys.add(name_key)
            if holder["employee_name"].casefold() != current_employee_key:
                hint["hub_holders"].append(holder)
        warehouses = list(by_warehouse.values())
        warehouses.sort(key=lambda item: -item["qty"])
        for entry in warehouses[:8]:
            owner = await _resolve_warehouse_owner(entry["warehouse_name"])
            if owner:
                entry["employee_name"] = owner["employee_name"]
                entry["owner_no"] = owner["owner_no"]
                # В OWNERS бывают дубли ФИО с разными owner_no — сверяем и по
                # номеру, и по нормализованному имени.
                entry["has_in_hub"] = (
                    owner["owner_no"] in holder_by_owner
                    or normalize_match_key(owner["employee_name"]) in holder_name_keys
                )
            else:
                entry["employee_name"] = ""
                entry["has_in_hub"] = False
        hint["warehouses"] = warehouses[:8]
        code_hints.append(hint)

    previous_owners: dict[str, list[str]] = {}
    for inv_no in inv_list:
        try:
            payload = await run_in_threadpool(
                db_queries.get_equipment_history_by_inv, inv_no, db_id
            )
        except Exception:
            continue
        names: list[str] = []
        for row in (payload or {}).get("history") or []:
            for key in ("old_employee_name", "new_employee_name"):
                name = str(row.get(key) or "").strip()
                if (
                    name
                    and name.casefold() != current_employee_key
                    and name not in names
                ):
                    names.append(name)
        if names:
            previous_owners[inv_no] = names[:3]

    return {
        "codes": code_hints,
        "previous_owners": previous_owners,
    }


@router.get("/nomenclature/match-to-hub", dependencies=[Depends(_inventory_comparison)])
async def match_nomenclature_to_hub(
    inventory: InventoryService = warehouse_1c_service,
    nomenclature_code: str = Query("", max_length=200),
    nomenclature_name: str = Query("", max_length=500),
    nomenclature_ref: str = Query("", max_length=64),
    owner_no: int | None = Query(None, ge=1),
    warehouse_name: str = Query("", max_length=200),
    employee_name: str = Query("", max_length=200),
    qty_balance: float | None = Query(None),
    limit: int = Query(50, ge=1, le=200),
    scope: str = Query("current", max_length=16),
    db_id: str | None = Depends(get_current_database_id),
    current_user: User = Depends(require_permission(PERM_WAREHOUSE_1C_READ)),
):
    target_db_id, resolved_scope = _resolve_scoped_hub_db(
        current_user=current_user,
        selected_db_id=db_id,
        requested_scope=scope,
    )
    return await _run_or_raise(
        inventory.match_nomenclature_to_hub(
            nomenclature_code=nomenclature_code,
            nomenclature_name=nomenclature_name,
            nomenclature_ref=nomenclature_ref,
            owner_no=owner_no,
            warehouse_name=warehouse_name,
            employee_name=employee_name,
            qty_balance=qty_balance,
            limit=limit,
            db_id=target_db_id,
            scope=resolved_scope,
        )
    )


@router.get("/it-requests")
async def get_it_requests(
    view: str = Query("active", max_length=16),
    q: str = Query("", max_length=200),
    stage: str = Query("", max_length=32),
    overdue: bool | None = Query(None),
    warehouse_ref: str = Query("", max_length=64),
    limit: int = Query(25, ge=1, le=100),
    cursor: str = Query("", max_length=512),
    refresh: bool = Query(False),
    _: User = Depends(require_permission(PERM_WAREHOUSE_1C_IT_REQUESTS_READ)),
):
    return await _run_or_raise(
        warehouse_1c_service.get_it_requests(
            view=view,
            search=q,
            stage=stage,
            overdue=overdue,
            warehouse_ref=warehouse_ref,
            limit=limit,
            cursor=cursor or None,
            refresh=refresh,
        )
    )


@router.get("/it-requests/{request_ref}")
async def get_it_request_detail(
    request_ref: str,
    _: User = Depends(require_permission(PERM_WAREHOUSE_1C_IT_REQUESTS_READ)),
):
    result = await _run_or_raise(warehouse_1c_service.get_it_request_detail(request_ref))
    if result is None:
        raise HTTPException(status_code=404, detail="ИТ-заявка не найдена")
    return result


@router.get("/movements")
async def get_movements(
    nomenclature_ref: str = Query(..., max_length=64),
    warehouse_ref: str = Query("", max_length=64),
    series_ref: str = Query("", max_length=64),
    date_from: str = Query("", max_length=10),
    date_to: str = Query("", max_length=10),
    limit: int = Query(500, ge=1, le=2000),
    cursor: str = Query("", max_length=512),
    include_meta: bool = Query(False),
    _: User = Depends(require_permission(PERM_WAREHOUSE_1C_READ)),
    inventory: InventoryService = warehouse_1c_service,
):
    return await _run_or_raise(
        inventory.get_movements(
            nomenclature_ref=nomenclature_ref,
            warehouse_ref=warehouse_ref,
            series_ref=series_ref,
            date_from=date_from or None,
            date_to=date_to or None,
            limit=limit,
            cursor=cursor or None,
            include_meta=include_meta,
        )
    )


@router.get("/warehouse-movements")
async def get_warehouse_movements(
    warehouse_ref: str = Query(..., max_length=64),
    date_from: str = Query("", max_length=10),
    date_to: str = Query("", max_length=10),
    limit: int = Query(100, ge=1, le=500),
    cursor: str = Query("", max_length=512),
    _: User = Depends(require_permission(PERM_WAREHOUSE_1C_READ)),
    inventory: InventoryService = warehouse_1c_service,
):
    return await _run_or_raise(
        inventory.get_warehouse_movements(
            warehouse_ref=warehouse_ref,
            date_from=date_from or None,
            date_to=date_to or None,
            limit=limit,
            cursor=cursor or None,
        )
    )


@router.get("/movements/detail")
async def get_movement_detail(
    registrar_ref: str = Query(..., max_length=64),
    _: User = Depends(require_permission(PERM_WAREHOUSE_1C_READ)),
    inventory: InventoryService = warehouse_1c_service,
):
    return await _run_or_raise(inventory.get_movement_detail(registrar_ref))


@router.get("/movements/files/{file_ref}")
async def download_movement_file(
    file_ref: str,
    registrar_ref: str = Query(..., max_length=64),
    _: User = Depends(require_permission(PERM_WAREHOUSE_1C_READ)),
    inventory: InventoryService = warehouse_1c_service,
):
    payload = await _run_or_raise(
        inventory.get_movement_file(registrar_ref, file_ref)
    )
    filename = str(payload.get("name") or "file.bin")
    ascii_name = filename.encode("ascii", "ignore").decode("ascii") or "file.bin"
    utf8_name = quote(filename)
    return StreamingResponse(
        iter((payload["content"],)),
        media_type=str(payload.get("content_type") or "application/octet-stream"),
        headers={
            "Content-Disposition": (
                f'attachment; filename="{ascii_name}"; '
                f"filename*=UTF-8''{utf8_name}"
            ),
            "Content-Length": str(int(payload.get("size") or len(payload["content"]))),
            **_SENSITIVE_FILE_HEADERS,
        },
    )


@router.get("/movements/files/{file_ref}/preview")
async def get_movement_file_preview(
    file_ref: str,
    registrar_ref: str = Query(..., max_length=64),
    current_user: User = Depends(require_permission(PERM_WAREHOUSE_1C_READ)),
    inventory: InventoryService = warehouse_1c_service,
    branch_no: Annotated[int | None, Query(ge=1)] = None,
):
    preview = await run_in_threadpool(
        inventory.get_movement_file_preview_state,
        user_id=int(current_user.id),
        registrar_ref=registrar_ref,
        file_ref=file_ref,
        **({"branch_no": branch_no} if branch_no else {}),
    )
    preview_status = str(preview.get("status") or "queued").strip().lower()
    if preview_status == "ready":
        return preview
    if preview_status == "failed":
        return JSONResponse(content=preview, status_code=422)
    retry_after_ms = max(100, int(preview.get("retry_after_ms") or 500))
    return JSONResponse(
        content=preview,
        status_code=202,
        headers={"Retry-After": str(max(1, (retry_after_ms + 999) // 1000))},
    )


@router.get("/movements/files/{file_ref}/preview/pdf")
async def download_movement_file_preview_pdf(
    file_ref: str,
    registrar_ref: str = Query(..., max_length=64),
    current_user: User = Depends(require_permission(PERM_WAREHOUSE_1C_READ)),
    inventory: InventoryService = warehouse_1c_service,
    branch_no: Annotated[int | None, Query(ge=1)] = None,
):
    preview = await run_in_threadpool(
        inventory.get_movement_file_preview_artifact,
        user_id=int(current_user.id),
        registrar_ref=registrar_ref,
        file_ref=file_ref,
        **({"branch_no": branch_no} if branch_no else {}),
    )
    preview_status = str(preview.get("status") or "queued").strip().lower()
    if preview_status != "ready":
        status_code = 422 if preview_status == "failed" else 202
        headers = {}
        if status_code == 202:
            retry_after_ms = max(100, int(preview.get("retry_after_ms") or 500))
            headers["Retry-After"] = str(max(1, (retry_after_ms + 999) // 1000))
        return JSONResponse(content=preview, status_code=status_code, headers=headers)
    return FileResponse(
        path=str(preview["path"]),
        filename=str(preview.get("pdf_filename") or "preview.pdf"),
        media_type="application/pdf",
        content_disposition_type="inline",
        headers={
            **_SENSITIVE_FILE_HEADERS,
            "X-Warehouse-Preview-Source-Kind": str(preview.get("source_kind") or ""),
            "X-Warehouse-Preview-Page-Count": str(int(preview.get("page_count") or 0)),
        },
    )


async def _catalog_service(
    branch_no: int | None = Query(None, ge=1),
    x_database_id: str | None = Header(None, alias="X-Database-ID"),
    selected_database: str | None = Cookie(None),
    user: User = Depends(get_current_active_user),
):
    # The original shared catalog has no dependency on a HUB assignment.
    if branch_no is None:
        return warehouse_1c_service
    db_id = await get_current_database_id(
        x_database_id=x_database_id, selected_database=selected_database, current_user=user,
    )
    # A branch number can point to different 1C versions in different catalogs.
    requested = (x_database_id or "").strip()
    if _is_admin(user) and requested and requested != db_id:
        raise HTTPException(status_code=409, detail="Выбранный каталог изменился. Обновите страницу")
    return await _inventory_service(branch_no=branch_no, db_id=db_id, user=user)


CatalogService = Annotated[Any, Depends(_catalog_service)]


@router.get("/catalog/status")
async def get_catalog_status(
    current_user: User = Depends(require_permission(PERM_WAREHOUSE_1C_READ)),
    inventory: CatalogService = warehouse_1c_service,
    branch_no: Annotated[int | None, Query(ge=1)] = None,
):
    if inventory.source_base == "bsbf":
        return {"source_base": "bsbf", "sync_supported": False}
    status = dict(await run_in_threadpool(inventory.get_catalog_status))
    if not _is_admin(current_user):
        status.pop("last_error", None)
        snapshot = status.get("app_snapshot")
        if isinstance(snapshot, dict):
            status["app_snapshot"] = {key: value for key, value in snapshot.items() if key != "last_error"}
    if branch_no is not None:
        status.update(source_base=inventory.source_base, sync_supported=True)
    return status


@router.get("/status")
async def get_warehouse_1c_status(
    current_user: User = Depends(require_permission(PERM_WAREHOUSE_1C_READ)),
):
    status = await run_in_threadpool(warehouse_1c_service.get_runtime_status)
    status["reconcile"] = {
        "write_enabled": _reconcile_write_enabled(),
        "mode": "write_enabled" if _reconcile_write_enabled() else "audit_only",
    }
    if str(current_user.role or "").strip().lower() != "admin":
        status.get("catalog", {}).pop("last_error", None)
        status.get("bridge", {}).pop("last_error", None)
    return status


@router.post("/catalog/sync")
async def sync_catalog(
    _: User = Depends(get_current_admin_user),
    inventory: CatalogService = warehouse_1c_service,
    branch_no: Annotated[int | None, Query(ge=1)] = None,
):
    if inventory.source_base == "bsbf":
        raise HTTPException(status_code=409, detail="Справочники 1С 3.0 загружаются по запросу")
    try:
        status = await run_in_threadpool(inventory.sync_catalog_from_1c_as_leader)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    if branch_no is not None:
        return {**status, "source_base": inventory.source_base, "sync_supported": True}
    return status


@router.get("/reconcile/coverage", dependencies=[Depends(_hub_catalogs)])
async def reconcile_coverage(
    scope: str = Query("current", max_length=16),
    db_id: str | None = Depends(get_current_database_id),
    current_user: User = Depends(require_permission(PERM_WAREHOUSE_1C_READ)),
):
    from backend.services import warehouse_1c_reconcile as reconcile

    target_db, _ = _resolve_scoped_hub_db(
        current_user=current_user,
        selected_db_id=db_id,
        requested_scope=scope,
    )
    return await _run_or_raise(
        run_in_threadpool(reconcile.get_reconcile_coverage, target_db)
    )


@router.post("/reconcile/migrate-legacy", dependencies=[Depends(_hub_catalogs)])
async def reconcile_migrate_legacy_projection(
    dry_run: bool = Query(True),
    confirm: bool = Query(False),
    limit: int = Query(500, ge=1, le=2000),
    offset: int = Query(0, ge=0),
    db_id: str | None = Depends(get_current_database_id),
    current_user: User = Depends(get_current_admin_user),
    _: User = Depends(require_permission(PERM_WAREHOUSE_1C_RECONCILE_WRITE)),
    __: User = Depends(require_permission(PERM_DATABASE_WRITE)),
):
    """Opt-in audit-only migration from legacy PART_NO to app-owned links."""
    if not dry_run:
        _require_reconcile_write_enabled()
        if not confirm:
            raise HTTPException(status_code=409, detail="Migration commit requires confirm=true")
    from backend.services import warehouse_1c_reconcile as reconcile
    target_db, _ = _resolve_scoped_hub_db(
        current_user=current_user,
        selected_db_id=db_id,
    )

    return await _run_or_raise(
        run_in_threadpool(
            reconcile.migrate_legacy_part_no_candidates,
            db_id=target_db,
            limit=limit,
            offset=offset,
            dry_run=dry_run,
            actor=getattr(current_user, "username", None) or "IT-WEB",
        )
    )


@router.post("/reconcile/warehouse-owner-links", dependencies=[Depends(_hub_catalogs)])
async def reconcile_set_warehouse_owner_link(
    payload: WarehouseOwnerLinkRequest = Body(...),
    db_id: str | None = Depends(get_current_database_id),
    current_user: User = Depends(get_current_admin_user),
    _: User = Depends(require_permission(PERM_WAREHOUSE_1C_RECONCILE_WRITE)),
    __: User = Depends(require_permission(PERM_DATABASE_WRITE)),
):
    """Confirm or deactivate a 1C warehouse-to-HUB-owner mapping."""
    if not payload.confirm:
        raise HTTPException(status_code=409, detail="Warehouse-owner mapping requires confirm=true")
    _require_reconcile_write_enabled()
    target_db, _ = _resolve_scoped_hub_db(
        current_user=current_user,
        selected_db_id=db_id,
    )
    from backend.database import queries as db_queries
    from backend.services.one_c_reconcile_registry_service import one_c_reconcile_registry_service

    owner = await run_in_threadpool(db_queries.get_owner_by_no, payload.owner_no, target_db)
    if not owner:
        raise HTTPException(status_code=404, detail="HUB owner was not found in the selected database")
    try:
        link = await run_in_threadpool(
            one_c_reconcile_registry_service.upsert_warehouse_owner_link,
            warehouse_ref=payload.warehouse_ref,
            hub_db_id=str(target_db or "default"),
            owner_no=payload.owner_no,
            actor=getattr(current_user, "username", None) or "IT-WEB",
            reason=payload.reason,
            status=payload.status,
            expected_version=payload.expected_version,
        )
    except OneCReconcileRegistryConflict as exc:
        raise HTTPException(
            status_code=409,
            detail={"code": "reconcile_version_conflict", "message": str(exc)},
        ) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    if link is None:
        raise HTTPException(status_code=503, detail="App-owned reconcile registry is unavailable")
    return {"hub_db_id": target_db or "", "link": link}


@router.post("/reconcile/employee-owner-links", dependencies=[Depends(_hub_catalogs)])
async def reconcile_set_employee_owner_link(
    payload: EmployeeOwnerLinkRequest = Body(...),
    db_id: str | None = Depends(get_current_database_id),
    current_user: User = Depends(get_current_admin_user),
    _: User = Depends(require_permission(PERM_WAREHOUSE_1C_RECONCILE_WRITE)),
    __: User = Depends(require_permission(PERM_DATABASE_WRITE)),
):
    """Confirm or deactivate a ZUP employee-code-to-HUB-owner mapping."""
    if not payload.confirm:
        raise HTTPException(status_code=409, detail="Employee-owner mapping requires confirm=true")
    _require_reconcile_write_enabled()
    target_db, _ = _resolve_scoped_hub_db(
        current_user=current_user,
        selected_db_id=db_id,
    )
    from backend.database import queries as db_queries
    from backend.services.one_c_reconcile_registry_service import one_c_reconcile_registry_service

    owner = await run_in_threadpool(db_queries.get_owner_by_no, payload.owner_no, target_db)
    if not owner:
        raise HTTPException(status_code=404, detail="HUB owner was not found in the selected database")
    try:
        link = await run_in_threadpool(
            one_c_reconcile_registry_service.upsert_employee_owner_link,
            employee_code=payload.employee_code,
            hub_db_id=str(target_db or "default"),
            owner_no=payload.owner_no,
            actor=getattr(current_user, "username", None) or "IT-WEB",
            reason=payload.reason,
            status=payload.status,
            expected_version=payload.expected_version,
        )
    except OneCReconcileRegistryConflict as exc:
        raise HTTPException(
            status_code=409,
            detail={"code": "reconcile_version_conflict", "message": str(exc)},
        ) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    if link is None:
        raise HTTPException(status_code=503, detail="App-owned reconcile registry is unavailable")
    return {"hub_db_id": target_db or "", "link": link}


@router.get("/reconcile/queue", dependencies=[Depends(_hub_catalogs)])
async def reconcile_queue(
    queue: str = Query("pending", max_length=32),
    q: str = Query("", max_length=200),
    has_owner: str = Query("with", max_length=16),
    scope: str = Query("current", max_length=16),
    limit: int = Query(100, ge=1, le=500),
    offset: int = Query(0, ge=0),
    db_id: str | None = Depends(get_current_database_id),
    current_user: User = Depends(require_permission(PERM_WAREHOUSE_1C_READ)),
):
    from backend.services import warehouse_1c_reconcile as reconcile
    target_db, _ = _resolve_scoped_hub_db(
        current_user=current_user,
        selected_db_id=db_id,
        requested_scope=scope,
    )

    return await _run_or_raise(
        run_in_threadpool(
            reconcile.list_reconcile_queue,
            queue=queue,
            limit=limit,
            offset=offset,
            q=q,
            has_owner=has_owner,
            db_id=target_db,
        )
    )


@router.get("/reconcile/owner-mismatches", dependencies=[Depends(_hub_catalogs)])
async def reconcile_owner_mismatches(
    employee_name: str = Query("", max_length=200),
    warehouse_ref: str = Query("", max_length=64),
    limit: int = Query(100, ge=1, le=500),
    scope: str = Query("current", max_length=16),
    db_id: str | None = Depends(get_current_database_id),
    current_user: User = Depends(require_permission(PERM_WAREHOUSE_1C_READ)),
):
    from backend.services import warehouse_1c_reconcile as reconcile
    target_db, _ = _resolve_scoped_hub_db(
        current_user=current_user,
        selected_db_id=db_id,
        requested_scope=scope,
    )

    return await _run_or_raise(
        reconcile.list_owner_mismatches(
            employee_name=employee_name,
            warehouse_ref=warehouse_ref,
            limit=limit,
            db_id=target_db,
        )
    )


@router.get("/reconcile/hub-over-1c", dependencies=[Depends(_hub_catalogs)])
async def reconcile_hub_over_1c(
    limit: int = Query(50, ge=1, le=200),
    cursor: str = Query("", max_length=512),
    scope: str = Query("current", max_length=16),
    db_id: str | None = Depends(get_current_database_id),
    current_user: User = Depends(require_permission(PERM_WAREHOUSE_1C_READ)),
):
    from backend.services import warehouse_1c_reconcile as reconcile
    target_db, _ = _resolve_scoped_hub_db(
        current_user=current_user,
        selected_db_id=db_id,
        requested_scope=scope,
    )

    return await _run_or_raise(
        reconcile.list_hub_over_1c(limit=limit, cursor=cursor or None, db_id=target_db)
    )


@router.get("/reconcile/item-suggestions", dependencies=[Depends(_hub_catalogs)])
async def reconcile_item_suggestions(
    inv_no: str = Query("", max_length=64),
    model_name: str = Query("", max_length=500),
    serial_no: str = Query("", max_length=200),
    employee_name: str = Query("", max_length=200),
    owner_no: int | None = Query(None, ge=1),
    limit: int = Query(8, ge=1, le=15),
    db_id: str | None = Depends(get_current_database_id),
    current_user: User = Depends(require_permission(PERM_WAREHOUSE_1C_READ)),
):
    from backend.services import warehouse_1c_reconcile as reconcile

    target_db_id, _ = _resolve_scoped_hub_db(
        current_user=current_user,
        selected_db_id=db_id,
    )
    return await _run_or_raise(
        reconcile.suggest_for_hub_item(
            inv_no=inv_no,
            model_name=model_name,
            serial_no=serial_no,
            employee_name=employee_name,
            owner_no=owner_no,
            limit=limit,
            db_id=target_db_id,
        )
    )


@router.post("/part-no-check")
async def check_part_nos(
    payload: Warehouse1CPartNoCheckRequest = Body(...),
    _: User = Depends(require_permission(PERM_WAREHOUSE_1C_READ)),
    inventory: InventoryService = warehouse_1c_service,
):
    if inventory.source_base == "bsbf":
        return await _run_or_raise(inventory.check_inventory_codes(payload.codes))
    return await run_in_threadpool(inventory.check_nomenclature_codes, payload.codes)


@router.post("/balances/batch")
async def get_balances_batch(
    payload: Warehouse1CBalanceBatchRequest = Body(...),
    _: User = Depends(require_permission(PERM_WAREHOUSE_1C_READ)),
    inventory: InventoryService = warehouse_1c_service,
):
    """Fetch up to 50 nomenclature balances in one bounded 1C query."""
    return await _run_or_raise(
        inventory.get_balances_batch(
            nomenclature_refs=payload.nomenclature_refs,
            warehouse_ref=payload.warehouse_ref or "",
            limit_per_nomenclature=payload.limit_per_nomenclature,
        )
    )


@router.post("/reconcile/apply-part-no", dependencies=[Depends(_hub_catalogs)])
async def reconcile_apply_part_no(
    payload: ReconcileApplyPartNoRequest = Body(...),
    db_id: str | None = Depends(get_current_database_id),
    current_user: User = Depends(require_permission(PERM_WAREHOUSE_1C_RECONCILE_WRITE)),
    _: User = Depends(require_permission(PERM_DATABASE_WRITE)),
):
    from backend.services import warehouse_1c_reconcile as reconcile

    if not payload.confirm:
        raise HTTPException(
            status_code=409,
            detail="Reconcile apply requires confirm=true after reviewing the preview",
        )
    if payload.expected_part_no is None:
        raise HTTPException(
            status_code=422,
            detail="expected_part_no is required for an optimistic reconcile apply",
        )

    target_db, _ = _resolve_scoped_hub_db(
        current_user=current_user,
        selected_db_id=db_id,
    )
    await _require_expected_part_no(
        inv_no=payload.inv_no,
        expected_part_no=payload.expected_part_no,
        db_id=target_db,
    )
    _require_reconcile_write_enabled()
    return await _run_or_raise(
        run_in_threadpool(
            reconcile.apply_part_no,
            inv_no=payload.inv_no,
            part_no=payload.part_no,
            nomenclature_ref=payload.nomenclature_ref,
            reason=payload.reason,
            expected_version=payload.expected_version,
            expected_part_no=payload.expected_part_no,
            db_id=target_db,
            changed_by=getattr(current_user, "username", None) or "IT-WEB",
        )
    )


@router.post("/reconcile/mark-not-in-1c", dependencies=[Depends(_hub_catalogs)])
async def reconcile_mark_not_in_1c(
    payload: ReconcileMarkNotIn1CRequest = Body(...),
    db_id: str | None = Depends(get_current_database_id),
    current_user: User = Depends(require_permission(PERM_WAREHOUSE_1C_RECONCILE_WRITE)),
    _: User = Depends(require_permission(PERM_DATABASE_WRITE)),
):
    from backend.services import warehouse_1c_reconcile as reconcile

    if not payload.confirm:
        raise HTTPException(
            status_code=409,
            detail="Reconcile exclusion requires confirm=true after reviewing the preview",
        )
    if payload.expected_part_no is None:
        raise HTTPException(
            status_code=422,
            detail="expected_part_no is required for an optimistic reconcile exclusion",
        )

    target_db, _ = _resolve_scoped_hub_db(
        current_user=current_user,
        selected_db_id=db_id,
    )
    await _require_expected_part_no(
        inv_no=payload.inv_no,
        expected_part_no=payload.expected_part_no,
        db_id=target_db,
    )
    _require_reconcile_write_enabled()
    return await _run_or_raise(
        run_in_threadpool(
            reconcile.mark_not_in_1c,
            inv_no=payload.inv_no,
            reason=payload.reason,
            expected_version=payload.expected_version,
            expected_part_no=payload.expected_part_no,
            db_id=target_db,
            changed_by=getattr(current_user, "username", None) or "IT-WEB",
        )
    )


@router.post("/reconcile/auto-link", dependencies=[Depends(_hub_catalogs)])
async def reconcile_auto_link(
    payload: ReconcileAutoLinkRequest | None = Body(default=None),
    db_id: str | None = Depends(get_current_database_id),
    current_user: User = Depends(require_permission(PERM_WAREHOUSE_1C_READ)),
):
    from backend.services import warehouse_1c_reconcile as reconcile

    body = payload or ReconcileAutoLinkRequest()
    target_db, _ = _resolve_scoped_hub_db(
        current_user=current_user,
        selected_db_id=db_id,
    )
    if not body.dry_run:
        # A fuzzy catalogue suggestion is evidence for a preview, never a
        # blanket write authority.  Applying a link remains the individual
        # typed/CAS `/apply-part-no` confirmation for one exact item.
        raise HTTPException(
            status_code=422,
            detail=(
                "Automatic reconcile is preview-only; confirm one exact "
                "candidate through /reconcile/apply-part-no"
            ),
        )
    return await _run_or_raise(
        reconcile.auto_link_pending(
            limit=body.limit,
            dry_run=True,
            db_id=target_db,
            changed_by=getattr(current_user, "username", None) or "IT-WEB",
            reason=body.reason or "",
        )
    )


@router.post("/reconcile/ai-suggest", dependencies=[Depends(_hub_catalogs)])
async def reconcile_ai_suggest(
    payload: ReconcileAiSuggestRequest | None = Body(default=None),
    db_id: str | None = Depends(get_current_database_id),
    current_user: User = Depends(require_permission(PERM_WAREHOUSE_1C_READ)),
):
    from backend.services import warehouse_1c_reconcile as reconcile

    body = payload or ReconcileAiSuggestRequest()
    target_db, _ = _resolve_scoped_hub_db(
        current_user=current_user,
        selected_db_id=db_id,
    )
    return await _run_or_raise(
        reconcile.ai_suggest_part_no(
            inv_no=body.inv_no,
            model_name=body.model_name,
            serial_no=body.serial_no,
            limit=body.limit,
            db_id=target_db,
        )
    )
