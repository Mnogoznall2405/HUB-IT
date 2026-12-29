#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
JSON Operations API endpoints.

Provides REST API endpoints for working with JSON data files
that are shared with the Telegram bot.
"""

import logging
from typing import Any, Dict, Optional, List
from fastapi import APIRouter, HTTPException, Depends, Query, Request, status
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse, StreamingResponse

from backend.models.json_operations import (
    # Transfers
    TransferCreate,
    TransferResponse,
    BulkTransferRequest,
    # Cartridge replacements
    CartridgeReplacementCreate,
    CartridgeReplacementResponse,
    # Battery replacements
    BatteryReplacementCreate,
    BatteryReplacementResponse,
    # Component replacements
    ComponentReplacementCreate,
    ComponentReplacementResponse,
    # PC cleanings
    PcCleaningCreate,
    PcCleaningResponse,
    PcCleaningHistoryResponse,
    PcCleaningStatisticsResponse,
    PcCleaningRemainingResponse,
    MfuStatisticsResponse,
    BatteryStatisticsResponse,
    PcComponentsStatisticsResponse,
    CartridgeReplacementHistoryResponse,
    BatteryReplacementHistoryResponse,
    ComponentReplacementHistoryResponse,
    # Cartridge database
    PrinterCompatibilityResponse,
    CartridgeColorsResponse,
    CartridgePrintersResponse,
    PrinterComponentsResponse,
    CartridgeInfoResponse,
    CartridgeDatabaseEntryUpsert,
    CartridgeDatabaseEntryResponse,
    # Bulk operations
    BulkWorkRequest,
    BulkOperationResponse,
    # Statistics
    TransferStatisticsResponse,
    WorksStatisticsResponse,
)

from backend.json_db.transfers import TransferManager
from backend.json_db.works import WorksManager
from backend.json_db.cartridges import CartridgeDatabase, CartridgeInfo
from backend.services.excel_export_service import build_statistics_excel
from backend.services.authorization_service import PERM_DATABASE_READ, PERM_DATABASE_WRITE, PERM_MFU_READ
from backend.services.equipment_recent_cards_service import equipment_recent_cards_service
from backend.models.auth import User
from backend.services.equipment_pg_worklog import journal_manager, record_work
from backend.database.equipment_pg_writes import EquipmentError

from backend.api.deps import get_current_active_user, get_request_scoped_database_id, require_permission

logger = logging.getLogger(__name__)

router = APIRouter()

# ========== Initialize Managers ==========

def _current_user_id(current_user: Any) -> int:
    try:
        return int(getattr(current_user, "id", 0) or 0)
    except (TypeError, ValueError):
        return 0


def _touch_recent_card_safely(
    *,
    current_user: Any,
    db_id: Any,
    inv_no: Any,
    action_type: str,
    snapshot: Any = None,
) -> None:
    user_id = _current_user_id(current_user)
    if user_id <= 0:
        return
    try:
        from backend.database.equipment_pg_context import equipment_backend
        if equipment_backend() == "postgresql":
            from dataclasses import replace
            from backend.database.equipment_runtime import runtime_reader
            from backend.services.it_object_branch_scope import branch_scope
            from backend.services.equipment_pg_service import auxiliary

            pg = replace(runtime_reader(db_id, branch_scope(current_user, db_id)), writable=True)
            auxiliary(pg, current_user, "cards", "touch", inv_no=inv_no,
                      action_type=action_type, snapshot=snapshot)
            return
        equipment_recent_cards_service.touch(
            user_id=user_id,
            db_id=db_id,
            inv_no=inv_no,
            action_type=action_type,
            snapshot=snapshot,
        )
    except Exception:
        logger.warning("Failed to record equipment recent card activity", exc_info=True)

def get_transfer_manager():
    """Dependency injection for TransferManager."""
    return TransferManager()

def get_works_manager(
    db_name: Optional[str] = None,
    db_id: Optional[str] = Depends(get_request_scoped_database_id),
    current_user: User = Depends(get_current_active_user),
):
    return journal_manager(WorksManager(), current_user, _resolve_scoped_db_name(db_name, db_id, current_user))

def get_cartridge_database():
    """Dependency injection for CartridgeDatabase."""
    return CartridgeDatabase()


def _resolve_scoped_db_name(
    explicit_db_name: Optional[str],
    db_id: Optional[str],
    current_user: Optional[User],
) -> Optional[str]:
    """Resolve the database an operation may touch.

    For non-admin callers the request-scoped resolution is authoritative: it
    carries the fixed assignment (or their own mutable selection) and raw
    ``db_name`` input must never expand it beyond that. Admins keep explicit
    ``db_name`` as a per-request override of their resolved selection.
    """
    role = str(getattr(current_user, "role", "") or "").strip().lower()
    if role != "admin" and db_id:
        return db_id
    return str(explicit_db_name or "").strip() or db_id


# ========== Transfer Endpoints ==========

@router.post("/transfers", response_model=TransferResponse, status_code=status.HTTP_201_CREATED)
async def add_transfer(
    data: TransferCreate,
    manager: TransferManager = Depends(get_transfer_manager),
    db_id: Optional[str] = Depends(get_request_scoped_database_id),
    current_user: User = Depends(require_permission(PERM_DATABASE_WRITE)),
):
    """Add a new equipment transfer record."""
    try:
        record = await run_in_threadpool(manager.add_transfer,
            serial_number=data.serial_number,
            new_employee=data.new_employee,
            old_employee=data.old_employee,
            inv_no=data.inv_no,
            branch=data.branch,
            location=data.location,
            db_name=_resolve_scoped_db_name(data.db_name, db_id, current_user),
            act_pdf_path=data.act_pdf_path,
            additional_data=data.additional_data,
        )
        return TransferResponse(**record)
    except ValueError as e:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(e))
    except Exception as e:
        logger.error(f"Error adding transfer: {e}")
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Internal server error")


@router.get("/transfers", response_model=List[TransferResponse])
async def get_transfers(
    db_name: Optional[str] = None,
    branch: Optional[str] = None,
    employee: Optional[str] = None,
    serial_number: Optional[str] = None,
    from_date: Optional[str] = None,
    to_date: Optional[str] = None,
    limit: Optional[int] = None,
    manager: TransferManager = Depends(get_transfer_manager),
    db_id: Optional[str] = Depends(get_request_scoped_database_id),
    current_user: User = Depends(require_permission(PERM_DATABASE_READ)),
):
    """Get equipment transfer records with optional filtering."""
    try:
        records = await run_in_threadpool(manager.get_transfers,
            db_name=_resolve_scoped_db_name(db_name, db_id, current_user),
            branch=branch,
            employee=employee,
            serial_number=serial_number,
            from_date=from_date,
            to_date=to_date,
            limit=limit,
        )
        return [TransferResponse(**r) for r in records]
    except Exception as e:
        logger.error(f"Error getting transfers: {e}")
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Internal server error")


@router.post("/transfers/bulk", response_model=BulkOperationResponse)
async def bulk_transfer(
    data: BulkTransferRequest,
    manager: TransferManager = Depends(get_transfer_manager),
    db_id: Optional[str] = Depends(get_request_scoped_database_id),
    current_user: User = Depends(require_permission(PERM_DATABASE_WRITE)),
):
    """Bulk transfer multiple items to a new employee."""
    success_count = 0
    failed_count = 0
    errors = []

    for item in data.items:
        try:
            await run_in_threadpool(manager.add_transfer,
                serial_number=item.get('serial_number', ''),
                new_employee=data.new_employee,
                old_employee=item.get('employee'),
                inv_no=item.get('inv_no'),
                branch=data.branch or item.get('branch'),
                location=data.location or item.get('location'),
                db_name=_resolve_scoped_db_name(data.db_name, db_id, current_user),
                additional_data=item.get('additional_data', {}),
            )
            success_count += 1
        except Exception as e:
            failed_count += 1
            errors.append(f"{item.get('serial_number', 'unknown')}: {str(e)}")

    return BulkOperationResponse(
        success_count=success_count,
        failed_count=failed_count,
        errors=errors,
    )


@router.get("/transfers/statistics", response_model=TransferStatisticsResponse)
async def get_transfer_statistics(
    db_name: Optional[str] = None,
    manager: TransferManager = Depends(get_transfer_manager),
    db_id: Optional[str] = Depends(get_request_scoped_database_id),
    current_user: User = Depends(require_permission(PERM_DATABASE_READ)),
):
    """Get statistics about equipment transfers."""
    try:
        stats = await run_in_threadpool(manager.get_transfer_statistics,
            db_name=_resolve_scoped_db_name(db_name, db_id, current_user),
        )
        return TransferStatisticsResponse(**stats)
    except Exception as e:
        logger.error(f"Error getting transfer statistics: {e}")
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Internal server error")


# ========== Cartridge Replacement Endpoints ==========

@router.post("/works/cartridge", response_model=CartridgeReplacementResponse, status_code=status.HTTP_201_CREATED)
async def add_cartridge_replacement(
    data: CartridgeReplacementCreate,
    manager: WorksManager = Depends(get_works_manager),
    db_id: Optional[str] = Depends(get_request_scoped_database_id),
    current_user: User = Depends(require_permission(PERM_DATABASE_WRITE)),
):
    """Add a cartridge replacement record."""
    try:
        record = await run_in_threadpool(record_work, current_user, manager.add_cartridge_replacement,
            printer_model=data.printer_model,
            cartridge_color=data.cartridge_color,
            component_type=data.component_type,
            component_color=data.component_color,
            cartridge_model=data.cartridge_model,
            detection_source=data.detection_source,
            printer_is_color=data.printer_is_color,
            branch=data.branch,
            location=data.location,
            serial_number=data.serial_number,
            inv_no=data.inv_no,
            db_name=_resolve_scoped_db_name(data.db_name, db_id, current_user),
            additional_data=data.additional_data,
            equipment_id=data.equipment_id,
            current_description=data.current_description,
            hw_serial_no=data.hw_serial_no,
            model_name=data.model_name,
            manufacturer=data.manufacturer,
            employee=data.employee,
        )
        await run_in_threadpool(_touch_recent_card_safely,
            current_user=current_user,
            db_id=_resolve_scoped_db_name(data.db_name, db_id, current_user),
            inv_no=data.inv_no,
            action_type="cartridge",
            snapshot=record,
        )
        return CartridgeReplacementResponse(**record)
    except EquipmentError as exc:
        raise HTTPException(exc.status, str(exc)) from None
    except ValueError as e:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(e))
    except Exception as e:
        logger.error(f"Error adding cartridge replacement: {e}")
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Internal server error")


@router.get("/works/cartridge", response_model=List[CartridgeReplacementResponse])
async def get_cartridge_replacements(
    db_name: Optional[str] = None,
    branch: Optional[str] = None,
    location: Optional[str] = None,
    from_date: Optional[str] = None,
    to_date: Optional[str] = None,
    limit: Optional[int] = None,
    manager: WorksManager = Depends(get_works_manager),
    db_id: Optional[str] = Depends(get_request_scoped_database_id),
    current_user: User = Depends(require_permission(PERM_DATABASE_READ)),
):
    """Get cartridge replacement records with optional filtering."""
    try:
        records = await run_in_threadpool(manager.get_cartridge_replacements,
            db_name=_resolve_scoped_db_name(db_name, db_id, current_user),
            branch=branch,
            location=location,
            from_date=from_date,
            to_date=to_date,
            limit=limit,
        )
        return [CartridgeReplacementResponse(**r) for r in records]
    except Exception as e:
        logger.error(f"Error getting cartridge replacements: {e}")
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Internal server error")


@router.get("/works/cartridge/history", response_model=CartridgeReplacementHistoryResponse)
async def get_cartridge_replacement_history(
    serial_number: Optional[str] = None,
    hw_serial_number: Optional[str] = None,
    inv_no: Optional[str] = None,
    cartridge_color: Optional[str] = None,
    cartridge_model: Optional[str] = None,
    manager: WorksManager = Depends(get_works_manager),
    db_id: Optional[str] = Depends(get_request_scoped_database_id),
    current_user: User = Depends(require_permission(PERM_DATABASE_READ)),
):
    """Get cartridge replacement history for a specific equipment item."""
    try:
        history = await run_in_threadpool(manager.get_cartridge_replacement_history,
            serial_number=serial_number,
            hw_serial_number=hw_serial_number,
            inv_no=inv_no,
            cartridge_color=cartridge_color,
            cartridge_model=cartridge_model,
            db_name=db_id,
        )
        return CartridgeReplacementHistoryResponse(**history)
    except Exception as e:
        logger.error(f"Error getting cartridge replacement history: {e}")
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Internal server error")


# ========== Battery Replacement Endpoints ==========

@router.post("/works/battery", response_model=BatteryReplacementResponse, status_code=status.HTTP_201_CREATED)
async def add_battery_replacement(
    data: BatteryReplacementCreate,
    manager: WorksManager = Depends(get_works_manager),
    db_id: Optional[str] = Depends(get_request_scoped_database_id),
    current_user: User = Depends(require_permission(PERM_DATABASE_WRITE)),
):
    """Add a battery replacement record."""
    try:
        record = await run_in_threadpool(record_work, current_user, manager.add_battery_replacement,
            serial_number=data.serial_number,
            branch=data.branch,
            location=data.location,
            inv_no=data.inv_no,
            db_name=_resolve_scoped_db_name(data.db_name, db_id, current_user),
            additional_data=data.additional_data,
            equipment_id=data.equipment_id,
            current_description=data.current_description,
            hw_serial_no=data.hw_serial_no,
            model_name=data.model_name,
            manufacturer=data.manufacturer,
            employee=data.employee,
        )
        await run_in_threadpool(_touch_recent_card_safely,
            current_user=current_user,
            db_id=_resolve_scoped_db_name(data.db_name, db_id, current_user),
            inv_no=data.inv_no,
            action_type="battery",
            snapshot=record,
        )
        return BatteryReplacementResponse(**record)
    except EquipmentError as exc:
        raise HTTPException(exc.status, str(exc)) from None
    except ValueError as e:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(e))
    except Exception as e:
        logger.error(f"Error adding battery replacement: {e}")
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Internal server error")


@router.get("/works/battery", response_model=List[BatteryReplacementResponse])
async def get_battery_replacements(
    db_name: Optional[str] = None,
    branch: Optional[str] = None,
    serial_number: Optional[str] = None,
    from_date: Optional[str] = None,
    to_date: Optional[str] = None,
    limit: Optional[int] = None,
    manager: WorksManager = Depends(get_works_manager),
    db_id: Optional[str] = Depends(get_request_scoped_database_id),
    current_user: User = Depends(require_permission(PERM_DATABASE_READ)),
):
    """Get battery replacement records with optional filtering."""
    try:
        records = await run_in_threadpool(manager.get_battery_replacements,
            db_name=_resolve_scoped_db_name(db_name, db_id, current_user),
            branch=branch,
            serial_number=serial_number,
            from_date=from_date,
            to_date=to_date,
            limit=limit,
        )
        return [BatteryReplacementResponse(**r) for r in records]
    except Exception as e:
        logger.error(f"Error getting battery replacements: {e}")
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Internal server error")


@router.get("/works/battery/history", response_model=BatteryReplacementHistoryResponse)
async def get_battery_replacement_history(
    serial_number: str,
    hw_serial_number: Optional[str] = None,
    manager: WorksManager = Depends(get_works_manager),
    db_id: Optional[str] = Depends(get_request_scoped_database_id),
    current_user: User = Depends(require_permission(PERM_DATABASE_READ)),
):
    """Get battery replacement history for a specific serial number."""
    try:
        history = await run_in_threadpool(manager.get_battery_replacement_history,
            serial_number=serial_number,
            hw_serial_number=hw_serial_number,
            db_name=db_id,
        )
        return BatteryReplacementHistoryResponse(**history)
    except Exception as e:
        logger.error(f"Error getting battery replacement history: {e}")
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Internal server error")


# ========== Component Replacement Endpoints ==========

@router.post("/works/component", response_model=ComponentReplacementResponse, status_code=status.HTTP_201_CREATED)
async def add_component_replacement(
    data: ComponentReplacementCreate,
    manager: WorksManager = Depends(get_works_manager),
    db_id: Optional[str] = Depends(get_request_scoped_database_id),
    current_user: User = Depends(require_permission(PERM_DATABASE_WRITE)),
):
    """Add a component replacement record."""
    try:
        record = await run_in_threadpool(record_work, current_user, manager.add_component_replacement,
            serial_number=data.serial_number,
            component_type=data.component_type,
            component_model=data.component_model,
            branch=data.branch,
            location=data.location,
            inv_no=data.inv_no,
            db_name=_resolve_scoped_db_name(data.db_name, db_id, current_user),
            additional_data=data.additional_data,
            equipment_id=data.equipment_id,
            current_description=data.current_description,
            hw_serial_no=data.hw_serial_no,
            model_name=data.model_name,
            manufacturer=data.manufacturer,
            employee=data.employee,
            component_name=data.component_name,
            equipment_kind=data.equipment_kind,
        )
        await run_in_threadpool(_touch_recent_card_safely,
            current_user=current_user,
            db_id=_resolve_scoped_db_name(data.db_name, db_id, current_user),
            inv_no=data.inv_no,
            action_type="component",
            snapshot=record,
        )
        return ComponentReplacementResponse(**record)
    except EquipmentError as exc:
        raise HTTPException(exc.status, str(exc)) from None
    except ValueError as e:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(e))
    except Exception as e:
        logger.error(f"Error adding component replacement: {e}")
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Internal server error")


@router.get("/works/component", response_model=List[ComponentReplacementResponse])
async def get_component_replacements(
    db_name: Optional[str] = None,
    branch: Optional[str] = None,
    component_type: Optional[str] = None,
    serial_number: Optional[str] = None,
    from_date: Optional[str] = None,
    to_date: Optional[str] = None,
    limit: Optional[int] = None,
    manager: WorksManager = Depends(get_works_manager),
    db_id: Optional[str] = Depends(get_request_scoped_database_id),
    current_user: User = Depends(require_permission(PERM_DATABASE_READ)),
):
    """Get component replacement records with optional filtering."""
    try:
        records = await run_in_threadpool(manager.get_component_replacements,
            db_name=_resolve_scoped_db_name(db_name, db_id, current_user),
            branch=branch,
            component_type=component_type,
            serial_number=serial_number,
            from_date=from_date,
            to_date=to_date,
            limit=limit,
        )
        return [ComponentReplacementResponse(**r) for r in records]
    except Exception as e:
        logger.error(f"Error getting component replacements: {e}")
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Internal server error")


@router.get("/works/component/history", response_model=ComponentReplacementHistoryResponse)
async def get_component_replacement_history(
    serial_number: str,
    hw_serial_number: Optional[str] = None,
    component_type: Optional[str] = None,
    component_name: Optional[str] = None,
    manager: WorksManager = Depends(get_works_manager),
    db_id: Optional[str] = Depends(get_request_scoped_database_id),
    current_user: User = Depends(require_permission(PERM_DATABASE_READ)),
):
    """Get component replacement history for a specific serial number and component."""
    try:
        history = await run_in_threadpool(manager.get_component_replacement_history,
            serial_number=serial_number,
            hw_serial_number=hw_serial_number,
            component_type=component_type,
            component_name=component_name,
            db_name=db_id,
        )
        return ComponentReplacementHistoryResponse(**history)
    except Exception as e:
        logger.error(f"Error getting component replacement history: {e}")
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Internal server error")


# ========== PC Cleaning Endpoints ==========

@router.post("/works/cleaning", response_model=PcCleaningResponse, status_code=status.HTTP_201_CREATED)
async def add_pc_cleaning(
    data: PcCleaningCreate,
    manager: WorksManager = Depends(get_works_manager),
    db_id: Optional[str] = Depends(get_request_scoped_database_id),
    current_user: User = Depends(require_permission(PERM_DATABASE_WRITE)),
):
    """Add a PC cleaning record."""
    try:
        record = await run_in_threadpool(record_work, current_user, manager.add_pc_cleaning,
            serial_number=data.serial_number,
            employee=data.employee,
            branch=data.branch,
            location=data.location,
            inv_no=data.inv_no,
            db_name=_resolve_scoped_db_name(data.db_name, db_id, current_user),
            additional_data=data.additional_data,
            equipment_id=data.equipment_id,
            current_description=data.current_description,
            hw_serial_no=data.hw_serial_no,
            model_name=data.model_name,
            manufacturer=data.manufacturer,
        )
        await run_in_threadpool(_touch_recent_card_safely,
            current_user=current_user,
            db_id=_resolve_scoped_db_name(data.db_name, db_id, current_user),
            inv_no=data.inv_no,
            action_type="cleaning",
            snapshot=record,
        )
        return PcCleaningResponse(**record)
    except EquipmentError as exc:
        raise HTTPException(exc.status, str(exc)) from None
    except ValueError as e:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(e))
    except Exception as e:
        logger.error(f"Error adding PC cleaning: {e}")
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Internal server error")


@router.get("/works/cleaning", response_model=List[PcCleaningResponse])
async def get_pc_cleanings(
    db_name: Optional[str] = None,
    branch: Optional[str] = None,
    employee: Optional[str] = None,
    serial_number: Optional[str] = None,
    from_date: Optional[str] = None,
    to_date: Optional[str] = None,
    limit: Optional[int] = None,
    manager: WorksManager = Depends(get_works_manager),
    db_id: Optional[str] = Depends(get_request_scoped_database_id),
    current_user: User = Depends(require_permission(PERM_DATABASE_READ)),
):
    """Get PC cleaning records with optional filtering."""
    try:
        records = await run_in_threadpool(manager.get_pc_cleanings,
            db_name=_resolve_scoped_db_name(db_name, db_id, current_user),
            branch=branch,
            employee=employee,
            serial_number=serial_number,
            from_date=from_date,
            to_date=to_date,
            limit=limit,
        )
        return [PcCleaningResponse(**r) for r in records]
    except Exception as e:
        logger.error(f"Error getting PC cleanings: {e}")
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Internal server error")


async def _cleaning_inventory_scope(
    request: Request,
    db_name: Optional[str] = None,
    db_id: Optional[str] = Depends(get_request_scoped_database_id),
    current_user: User = Depends(require_permission(PERM_DATABASE_READ)),
):
    from contextlib import asynccontextmanager
    from backend.api.v1.equipment import postgres_catalog_scope
    from backend.database.equipment_pg_context import equipment_backend
    from backend.services.database_catalog import get_all_db_configs

    if equipment_backend() == "sqlserver":
        yield
        return
    if not db_id and current_user.role != "admin":
        raise HTTPException(400, "Не выбрана база оборудования")
    catalog = _resolve_scoped_db_name(db_name, db_id, current_user)
    if catalog not in {row["id"] for row in get_all_db_configs()}:
        raise HTTPException(403, "Каталог недоступен")
    async with asynccontextmanager(postgres_catalog_scope)(request, catalog, current_user):
        yield


@router.get("/works/cleaning/statistics", response_model=PcCleaningStatisticsResponse,
            dependencies=[Depends(_cleaning_inventory_scope)])
async def get_pc_cleaning_statistics(
    period_days: int = Query(90, ge=1, le=3650),
    db_name: Optional[str] = None,
    manager: WorksManager = Depends(get_works_manager),
    db_id: Optional[str] = Depends(get_request_scoped_database_id),
    current_user: User = Depends(require_permission(PERM_DATABASE_READ)),
):
    """Get PC cleaning coverage statistics by branch."""
    try:
        resolved_db = _resolve_scoped_db_name(db_name, db_id, current_user)
        stats = await run_in_threadpool(manager.get_pc_cleaning_statistics,
            period_days=period_days,
            db_name=resolved_db,
        )
        return PcCleaningStatisticsResponse(**stats)
    except Exception as e:
        logger.error(f"Error getting PC cleaning statistics: {e}")
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Internal server error")


@router.get("/works/cleaning/statistics/remaining", response_model=PcCleaningRemainingResponse,
            dependencies=[Depends(_cleaning_inventory_scope)])
async def get_pc_cleaning_remaining(
    period_days: int = Query(90, ge=1, le=3650),
    branch: str = Query(..., min_length=1),
    db_name: Optional[str] = None,
    manager: WorksManager = Depends(get_works_manager),
    db_id: Optional[str] = Depends(get_request_scoped_database_id),
    current_user: User = Depends(require_permission(PERM_DATABASE_READ)),
):
    """Get uncleaned PCs for one branch in the selected period."""
    try:
        resolved_db = _resolve_scoped_db_name(db_name, db_id, current_user)
        payload = await run_in_threadpool(manager.get_pc_cleaning_remaining,
            period_days=period_days,
            db_name=resolved_db,
            branch=branch,
        )
        return PcCleaningRemainingResponse(**payload)
    except Exception as e:
        logger.error(f"Error getting remaining PC cleaning list: {e}")
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Internal server error")


@router.get("/works/mfu/statistics", response_model=MfuStatisticsResponse)
async def get_mfu_statistics(
    period_days: int = Query(90, ge=1, le=3650),
    db_name: Optional[str] = None,
    manager: WorksManager = Depends(get_works_manager),
    db_id: Optional[str] = Depends(get_request_scoped_database_id),
    current_user: User = Depends(require_permission(PERM_MFU_READ)),
):
    """Get MFU/printer/plotter maintenance statistics by branch."""
    try:
        resolved_db = _resolve_scoped_db_name(db_name, db_id, current_user)
        stats = await run_in_threadpool(manager.get_mfu_statistics,
            period_days=period_days,
            db_name=resolved_db,
        )
        return MfuStatisticsResponse(**stats)
    except Exception as e:
        logger.error(f"Error getting MFU statistics: {e}")
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Internal server error")


@router.get("/works/battery/statistics", response_model=BatteryStatisticsResponse)
async def get_battery_statistics(
    period_days: int = Query(90, ge=1, le=3650),
    db_name: Optional[str] = None,
    manager: WorksManager = Depends(get_works_manager),
    db_id: Optional[str] = Depends(get_request_scoped_database_id),
    current_user: User = Depends(require_permission(PERM_DATABASE_READ)),
):
    """Get UPS battery replacement statistics from JSON records."""
    try:
        resolved_db = _resolve_scoped_db_name(db_name, db_id, current_user)
        stats = await run_in_threadpool(manager.get_battery_statistics,
            period_days=period_days,
            db_name=resolved_db,
        )
        return BatteryStatisticsResponse(**stats)
    except Exception as e:
        logger.error(f"Error getting battery statistics: {e}")
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Internal server error")


@router.get("/works/pc-components/statistics", response_model=PcComponentsStatisticsResponse)
async def get_pc_components_statistics(
    period_days: int = Query(90, ge=1, le=3650),
    db_name: Optional[str] = None,
    manager: WorksManager = Depends(get_works_manager),
    db_id: Optional[str] = Depends(get_request_scoped_database_id),
    current_user: User = Depends(require_permission(PERM_DATABASE_READ)),
):
    """Get PC component replacement statistics from JSON records."""
    try:
        resolved_db = _resolve_scoped_db_name(db_name, db_id, current_user)
        stats = await run_in_threadpool(manager.get_pc_components_statistics,
            period_days=period_days,
            db_name=resolved_db,
        )
        return PcComponentsStatisticsResponse(**stats)
    except Exception as e:
        logger.error(f"Error getting PC components statistics: {e}")
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Internal server error")


@router.get("/works/statistics/export")
async def export_statistics_excel(
    tab: str = Query(..., pattern="^(pc|mfu|battery|pc_components)$"),
    period_days: int = Query(90, ge=1, le=3650),
    db_name: Optional[str] = None,
    manager: WorksManager = Depends(get_works_manager),
    db_id: Optional[str] = Depends(get_request_scoped_database_id),
    current_user: User = Depends(require_permission(PERM_DATABASE_READ)),
):
    """Export selected statistics tab as a single Excel list."""
    try:
        # Keep export global by default for admins; restricted users are scoped
        # to their resolved database so cross-DB data cannot be pulled by name.
        resolved_db = _resolve_scoped_db_name(db_name, db_id, current_user)
        file_bytes, filename = build_statistics_excel(
            manager=manager,
            tab=tab,
            period_days=period_days,
            db_name=resolved_db,
        )
        headers = {
            "Content-Disposition": f'attachment; filename="{filename}"'
        }
        return StreamingResponse(
            iter([file_bytes]),
            media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            headers=headers,
        )
    except ValueError as e:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(e))
    except Exception as e:
        logger.error(f"Error exporting statistics excel: {e}")
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Internal server error")


@router.get("/works/cleaning/history", response_model=PcCleaningHistoryResponse)
async def get_pc_cleaning_history(
    serial_number: str,
    hw_serial_number: Optional[str] = None,
    inv_no: Optional[str] = None,
    equipment_id: Optional[int] = None,
    manager: WorksManager = Depends(get_works_manager),
    db_id: Optional[str] = Depends(get_request_scoped_database_id),
    current_user: User = Depends(require_permission(PERM_DATABASE_READ)),
):
    """Get PC cleaning history for a specific equipment item."""
    try:
        history = await run_in_threadpool(manager.get_pc_cleaning_history,
            serial_number=serial_number,
            hw_serial_number=hw_serial_number,
            inv_no=inv_no,
            equipment_id=equipment_id,
            db_name=db_id,
        )
        return PcCleaningHistoryResponse(**history)
    except Exception as e:
        logger.error(f"Error getting PC cleaning history: {e}")
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Internal server error")


# ========== All Works Endpoints ==========

@router.get("/works", response_model=WorksStatisticsResponse)
async def get_all_works(
    work_type: Optional[str] = None,
    db_name: Optional[str] = None,
    from_date: Optional[str] = None,
    to_date: Optional[str] = None,
    limit: Optional[int] = None,
    manager: WorksManager = Depends(get_works_manager),
    db_id: Optional[str] = Depends(get_request_scoped_database_id),
    current_user: User = Depends(require_permission(PERM_DATABASE_READ)),
):
    """Get all works with optional filtering."""
    try:
        works = await run_in_threadpool(manager.get_all_works,
            work_type=work_type,
            db_name=_resolve_scoped_db_name(db_name, db_id, current_user),
            from_date=from_date,
            to_date=to_date,
            limit=limit,
        )
        return WorksStatisticsResponse(
            cartridge={'total': len(works.get('cartridge', [])), 'by_branch': {}},
            battery={'total': len(works.get('battery', [])), 'by_branch': {}},
            component={'total': len(works.get('component', [])), 'by_type': {}, 'by_branch': {}},
            cleaning={'total': len(works.get('cleaning', [])), 'by_branch': {}},
            total_all=sum(len(v) for v in works.values()),
        )
    except Exception as e:
        logger.error(f"Error getting all works: {e}")
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Internal server error")


@router.post("/works/bulk", response_model=BulkOperationResponse)
async def bulk_work(
    data: BulkWorkRequest,
    manager: WorksManager = Depends(get_works_manager),
    db_id: Optional[str] = Depends(get_request_scoped_database_id),
    current_user: User = Depends(require_permission(PERM_DATABASE_WRITE)),
):
    """Bulk work operation for multiple items."""
    success_count = 0
    failed_count = 0
    errors = []
    resolved_db = _resolve_scoped_db_name(data.db_name, db_id, current_user)

    for item in data.items:
        try:
            if data.work_type == 'cartridge':
                printer_model = item.get('model_name', item.get('printer_model', ''))
                await run_in_threadpool(record_work, current_user, manager.add_cartridge_replacement,
                    printer_model=printer_model,
                    cartridge_color=data.cartridge_color or '',
                    component_type=item.get('component_type', 'cartridge'),
                    component_color=item.get('component_color'),
                    cartridge_model=item.get('cartridge_model'),
                    detection_source=item.get('detection_source'),
                    printer_is_color=item.get('printer_is_color'),
                    branch=data.branch,
                    location=data.location,
                    serial_number=item.get('serial_number') or item.get('serial_no'),
                    inv_no=item.get('inv_no'),
                    db_name=resolved_db,
                    equipment_id=item.get('equipment_id'),
                    current_description=item.get('current_description'),
                    hw_serial_no=item.get('hw_serial_no'),
                    model_name=item.get('model_name'),
                    manufacturer=item.get('manufacturer'),
                    employee=item.get('employee'),
                )
            elif data.work_type == 'battery':
                await run_in_threadpool(record_work, current_user, manager.add_battery_replacement,
                    serial_number=item.get('serial_number') or item.get('serial_no', ''),
                    branch=data.branch,
                    location=data.location,
                    inv_no=item.get('inv_no'),
                    db_name=resolved_db,
                    equipment_id=item.get('equipment_id'),
                    current_description=item.get('current_description'),
                    hw_serial_no=item.get('hw_serial_no'),
                    model_name=item.get('model_name'),
                    manufacturer=item.get('manufacturer'),
                    employee=item.get('employee'),
                )
            elif data.work_type == 'component':
                await run_in_threadpool(record_work, current_user, manager.add_component_replacement,
                    serial_number=item.get('serial_number') or item.get('serial_no', ''),
                    component_type=data.component_type or '',
                    component_model=data.component_model or '',
                    branch=data.branch,
                    location=data.location,
                    inv_no=item.get('inv_no'),
                    db_name=resolved_db,
                    equipment_id=item.get('equipment_id'),
                    current_description=item.get('current_description'),
                    hw_serial_no=item.get('hw_serial_no'),
                    model_name=item.get('model_name'),
                    manufacturer=item.get('manufacturer'),
                    employee=item.get('employee'),
                    component_name=item.get('component_name'),
                    equipment_kind=item.get('equipment_kind'),
                )
            elif data.work_type == 'cleaning':
                await run_in_threadpool(record_work, current_user, manager.add_pc_cleaning,
                    serial_number=item.get('serial_number') or item.get('serial_no', ''),
                    employee=data.employee or item.get('employee', ''),
                    branch=data.branch,
                    location=data.location,
                    inv_no=item.get('inv_no'),
                    db_name=resolved_db,
                    equipment_id=item.get('equipment_id'),
                    current_description=item.get('current_description'),
                    hw_serial_no=item.get('hw_serial_no'),
                    model_name=item.get('model_name'),
                    manufacturer=item.get('manufacturer'),
                )
            success_count += 1
        except Exception as e:
            failed_count += 1
            errors.append(f"{item.get('serial_number', 'unknown')}: {str(e)}")

    return BulkOperationResponse(
        success_count=success_count,
        failed_count=failed_count,
        errors=errors,
    )


# ========== Cartridge Database Endpoints ==========

@router.get("/cartridges/compatibility/{printer_model}", response_model=PrinterCompatibilityResponse)
async def get_printer_compatibility(
    printer_model: str,
    cartridge_db: CartridgeDatabase = Depends(get_cartridge_database),
    current_user: User = Depends(get_current_active_user),
):
    """Get cartridge compatibility information for a printer model."""
    try:
        compatibility = await run_in_threadpool(cartridge_db.find_printer_compatibility, printer_model)

        if compatibility is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"No compatibility information found for printer: {printer_model}"
            )

        compatible_models = [
            CartridgeInfoResponse(
                model=c.model,
                description=c.description,
                color=c.color,
                page_yield=c.page_yield,
                oem_part=c.oem_part,
            )
            for c in compatibility.compatible_models
        ]

        return PrinterCompatibilityResponse(
            printer_model=printer_model,
            oem_cartridge=compatibility.oem_cartridge,
            compatible_models=compatible_models,
            is_color=compatibility.is_color,
            components=compatibility.components,
            fuser_models=compatibility.fuser_models or [],
            photoconductor_models=compatibility.photoconductor_models or [],
            waste_toner_models=compatibility.waste_toner_models or [],
            transfer_belt_models=compatibility.transfer_belt_models or [],
        )
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Error getting printer compatibility: {e}")
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Internal server error")


@router.get("/cartridges/printers-for/{cartridge_model}", response_model=CartridgePrintersResponse)
async def get_printers_for_cartridge(
    cartridge_model: str,
    cartridge_db: CartridgeDatabase = Depends(get_cartridge_database),
    current_user: User = Depends(get_current_active_user),
):
    """List printer models compatible with the given cartridge model."""
    try:
        return CartridgePrintersResponse(
            cartridge_model=cartridge_model,
            printer_models=await run_in_threadpool(cartridge_db.get_printers_for_cartridge, cartridge_model),
        )
    except Exception as e:
        logger.error(f"Error getting printers for cartridge: {e}")
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Internal server error")


@router.get("/cartridges/colors/{printer_model}", response_model=CartridgeColorsResponse)
async def get_cartridge_colors(
    printer_model: str,
    cartridge_db: CartridgeDatabase = Depends(get_cartridge_database),
    current_user: User = Depends(get_current_active_user),
):
    """Get available cartridge colors for a printer model."""
    try:
        colors = await run_in_threadpool(cartridge_db.get_cartridge_colors, printer_model)
        return CartridgeColorsResponse(printer_model=printer_model, colors=colors)
    except Exception as e:
        logger.error(f"Error getting cartridge colors: {e}")
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Internal server error")


@router.get("/cartridges/components/{printer_model}", response_model=PrinterComponentsResponse)
async def get_printer_components(
    printer_model: str,
    cartridge_db: CartridgeDatabase = Depends(get_cartridge_database),
    current_user: User = Depends(get_current_active_user),
):
    """Get available component types for a printer model."""
    try:
        components = await run_in_threadpool(cartridge_db.get_printer_components, printer_model)
        return PrinterComponentsResponse(printer_model=printer_model, components=components)
    except Exception as e:
        logger.error(f"Error getting printer components: {e}")
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Internal server error")


@router.get("/cartridges/is-color/{printer_model}")
async def is_color_printer(
    printer_model: str,
    cartridge_db: CartridgeDatabase = Depends(get_cartridge_database),
    current_user: User = Depends(get_current_active_user),
):
    """Check if a printer model is color."""
    try:
        is_color = await run_in_threadpool(cartridge_db.is_color_printer, printer_model)
        return {"printer_model": printer_model, "is_color": is_color}
    except Exception as e:
        logger.error(f"Error checking if printer is color: {e}")
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Internal server error")


def _cartridge_entry_response(printer_model: str, entry: Dict[str, Any]) -> CartridgeDatabaseEntryResponse:
    compatible_models = [
        CartridgeInfoResponse(
            model=str(item.get('model') or ''),
            description=str(item.get('description') or ''),
            color=str(item.get('color') or 'Черный'),
            page_yield=item.get('page_yield'),
            oem_part=item.get('oem_part'),
        )
        for item in entry.get('compatible_models') or []
        if isinstance(item, dict) and str(item.get('model') or '').strip()
    ]
    return CartridgeDatabaseEntryResponse(
        printer_model=printer_model,
        oem_cartridge=str(entry.get('oem_cartridge') or ''),
        compatible_models=compatible_models,
        is_color=bool(entry.get('is_color')),
    )


@router.get("/cartridges/database", response_model=List[CartridgeDatabaseEntryResponse])
async def list_cartridge_database(
    cartridge_db: CartridgeDatabase = Depends(get_cartridge_database),
    current_user: User = Depends(get_current_active_user),
):
    """List the full cartridge compatibility table (printer -> cartridges)."""
    try:
        return [
            _cartridge_entry_response(entry['printer_model'], entry)
            for entry in await run_in_threadpool(cartridge_db.list_entries)
        ]
    except Exception as e:
        logger.error(f"Error listing cartridge database: {e}")
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Internal server error")


@router.put("/cartridges/database/{printer_model}", response_model=CartridgeDatabaseEntryResponse)
async def upsert_cartridge_database_entry(
    printer_model: str,
    data: CartridgeDatabaseEntryUpsert,
    cartridge_db: CartridgeDatabase = Depends(get_cartridge_database),
    current_user: User = Depends(require_permission(PERM_DATABASE_WRITE)),
):
    """Create or update one printer compatibility entry (merge-preserving)."""
    try:
        entry = await run_in_threadpool(
            cartridge_db.upsert_entry,
            printer_model,
            oem_cartridge=data.oem_cartridge,
            compatible_models=(
                [model.model_dump(exclude_none=False) for model in data.compatible_models]
                if data.compatible_models is not None else None
            ),
            is_color=data.is_color,
        )
        return _cartridge_entry_response(
            cartridge_db._normalize_printer_name(printer_model), entry
        )
    except ValueError as e:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(e))
    except Exception as e:
        logger.error(f"Error upserting cartridge database entry: {e}")
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Internal server error")


@router.delete("/cartridges/database/{printer_model}")
async def delete_cartridge_database_entry(
    printer_model: str,
    cartridge_db: CartridgeDatabase = Depends(get_cartridge_database),
    current_user: User = Depends(require_permission(PERM_DATABASE_WRITE)),
):
    """Delete one printer compatibility entry."""
    try:
        if not await run_in_threadpool(cartridge_db.delete_entry, printer_model):
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"No compatibility entry for printer: {printer_model}"
            )
        return {"status": "deleted", "printer_model": printer_model}
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Error deleting cartridge database entry: {e}")
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="Internal server error")
