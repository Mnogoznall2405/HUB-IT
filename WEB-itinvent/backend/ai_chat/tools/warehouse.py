"""1C warehouse tools for ai_chat (group "warehouse", read-only).

The warehouse service is asynchronous; its 1C work runs in a thread pool or in the
killable COM child process, so a coroutine can be driven from the tool thread with
its own short-lived event loop.
"""
from __future__ import annotations

import asyncio
import concurrent.futures
import logging
import math
import threading
from typing import Any, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field, field_validator

from backend.ai_chat.tools.base import AiTool, AiToolResult
from backend.ai_chat.tools.context import (
    AiToolExecutionContext,
    SELF_TOOL_IT_REQUESTS,
    WAREHOUSE_TOOL_BALANCES_SEARCH,
    WAREHOUSE_TOOL_IT_REQUEST_GET,
    WAREHOUSE_TOOL_IT_REQUESTS_SEARCH,
)
from backend.ai_chat.tools.registry import ai_tool_registry

logger = logging.getLogger(__name__)

MAX_ROWS = 30


def _normalize_text(value: object) -> str:
    return str(value or "").strip()


def run_coroutine(coro, timeout_override: float | None = None) -> Any:
    """Run a coroutine from synchronous tool code, also when this thread already runs a loop.

    A1: bounded wait — the inner 1C call has its own ~45s budget, this is the
    outer backstop so a wedged bridge call returns a controlled error instead
    of blocking the tool thread forever.
    """
    from backend.ai_chat.timeouts import ai_warehouse_call_timeout_sec

    timeout = ai_warehouse_call_timeout_sec()
    if timeout_override is not None:
        timeout = max(0.05, min(timeout, float(timeout_override)))
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        # The normal production path: AiToolRegistry already runs this sync tool
        # inside its dedicated worker thread. Driving the coroutine there avoids a
        # third one-shot thread per 1C call. Unlike the old outer-thread timeout,
        # wait_for propagates real cooperative cancellation into the coroutine.
        async def _bounded():
            return await asyncio.wait_for(coro, timeout=timeout)

        return asyncio.run(_bounded())
    executor = concurrent.futures.ThreadPoolExecutor(max_workers=1)
    try:
        return executor.submit(asyncio.run, coro).result(timeout=timeout)
    except concurrent.futures.TimeoutError as exc:
        raise TimeoutError(
            f"Сервис 1С не ответил за {int(timeout)} с — операция могла не выполниться."
        ) from exc
    finally:
        # Do not wait for a still-running inner call: it has its own internal
        # deadline and the daemon thread may finish on its own.
        executor.shutdown(wait=False, cancel_futures=True)


def _deadline_timeout_override(context: AiToolExecutionContext) -> float | None:
    remaining = context.deadline_remaining_sec()
    return remaining if remaining is not None else None


def _warehouse_service():
    from backend.services.warehouse_1c_service import warehouse_1c_service

    return warehouse_1c_service


def _warehouse_error(exc: Exception) -> str:
    name = type(exc).__name__
    if name == "Warehouse1CCatalogUnavailableError":
        return f"Справочник 1С недоступен: {exc}"
    if name == "Warehouse1CValidationError":
        return f"Некорректный запрос к складу 1С: {exc}"
    return f"Склад 1С не ответил: {exc}"


def _preview_text(value: Any) -> Optional[str]:
    if isinstance(value, list):
        names = []
        for entry in value[:5]:
            if isinstance(entry, dict):
                name = _normalize_text(entry.get("name") or entry.get("nomenclature_name"))
                qty = entry.get("quantity") or entry.get("qty_requested")
                unit = _normalize_text(entry.get("unit"))
                names.append(f"{name} × {qty}{(' ' + unit) if unit else ''}" if name and qty else name)
            else:
                names.append(_normalize_text(entry))
        text = "; ".join(name for name in names if name)
        return text or None
    return _normalize_text(value) or None


def _request_summary(item: dict[str, Any]) -> dict[str, Any]:
    stage = item.get("stage") if isinstance(item.get("stage"), dict) else {}
    return {
        "request_ref": _normalize_text(item.get("request_ref")) or None,
        "number": _normalize_text(item.get("request_number")) or None,
        "date": _normalize_text(item.get("date"))[:10] or None,
        "required_date": _normalize_text(item.get("required_date"))[:10] or None,
        "stage": _normalize_text(stage.get("label") or stage.get("key")) or None,
        "progress": _normalize_text(item.get("progress_label")) or None,
        "overdue": bool(item.get("overdue")),
        "attention_required": bool(item.get("attention_required")),
        "initiator": _normalize_text(item.get("initiator_name")) or None,
        "responsible": _normalize_text(item.get("responsible_name")) or None,
        "department": _normalize_text(item.get("department_name")) or None,
        "warehouse": _normalize_text(item.get("warehouse_name")) or None,
        "items_preview": _preview_text(item.get("nomenclature_preview")),
        "positions_total": item.get("positions_total"),
        "positions_completed": item.get("positions_completed"),
    }


class BalancesSearchArgs(BaseModel):
    query: str = Field(..., min_length=2, max_length=200, description="Nomenclature name or code, e.g. 'CF259A', 'картридж HP'")
    warehouse: Optional[str] = Field(default=None, max_length=200, description="Part of the warehouse name to narrow results")
    limit: int = Field(default=20, ge=1, le=MAX_ROWS)
    required_units: int | None = Field(None, ge=1, le=1000000, strict=True,
                                       description="Потребность в штуках для точного кода query. Свободный остаток подтверждается только при сверке с резервами.")

    @field_validator("query", "warehouse", mode="before")
    @classmethod
    def _normalize(cls, value):
        return _normalize_text(value) or None


class ItRequestsSearchArgs(BaseModel):
    request_number: Optional[str] = Field(
        default=None, min_length=1, max_length=200,
        description="Exact purchase request number. Includes closed requests unless view is explicit. Omit query.",
    )
    query: Optional[str] = Field(default=None, max_length=200, description="Request number, initiator, department or item")
    view: Literal["active", "history", "all"] = "active"
    overdue_only: bool = False
    limit: int = Field(default=15, ge=1, le=MAX_ROWS)
    cursor: Optional[str] = Field(default=None, max_length=1000, description="Opaque next_cursor returned by the previous page")

    @field_validator("query", "request_number", mode="before")
    @classmethod
    def _normalize(cls, value):
        return _normalize_text(value) or None


class ItRequestGetArgs(BaseModel):
    request_ref: str = Field(..., min_length=8, max_length=64)

    @field_validator("request_ref", mode="before")
    @classmethod
    def _normalize(cls, value):
        return _normalize_text(value)


def _availability(rows, meta):
    """Count a warehouse/product aggregate once even if multiple batches are shown."""
    if meta.get("status") != "ok" or meta.get("truncated") is not False or not meta.get("as_of"):
        return None, None
    variants = {
        (row.get("nomenclature_ref"), row.get("characteristic_ref") or row.get("characteristic_name"))
        for row in rows
    }
    if len(variants) != 1:
        return None, None
    expected = {}
    for row in rows:
        key = (row.get("nomenclature_ref"), row.get("warehouse_ref"))
        if not all(key):
            return None, None
        expected[key] = expected.get(key, 0) + float(row["qty_balance"])
    if not expected or not isinstance(meta.get("aggregates"), list):
        return None, None
    reserved = available = 0.0
    seen = set()
    for group in meta["aggregates"]:
        if not isinstance(group, dict):
            return None, None
        key = (group.get("nomenclature_ref"), group.get("warehouse_ref"))
        if key not in expected:
            continue
        held, free = group.get("qty_reserved"), group.get("qty_available")
        if (key in seen or not all(type(q) in (float, int) and math.isfinite(q) and q >= 0 for q in (held, free))
                or not math.isclose(held + free, expected[key], abs_tol=1e-6, rel_tol=0)):
            return None, None
        seen.add(key)
        reserved += held
        available += free
    if seen != expected.keys():
        return None, None
    return round(reserved, 6), round(available, 6)


def _stock_estimate(rows, args, meta, incomplete):
    estimate = {"code": args.query, "required_units": args.required_units, "stock_qty": None,
                "as_of": meta.get("as_of"), "available_qty": None, "minimum_shortfall": None,
                "purchase_qty": None, "accounting_unit_value": None, "indicative_shortfall_value": None,
                "status": "incomplete" if incomplete else "unknown",
                "limits": "Не проверены совместимость и резервы. Учётная стоимость не является ценой закупки."}
    if incomplete or meta.get("status") != "ok" or meta.get("truncated") is not False or not estimate["as_of"]:
        return estimate
    selected = [r for r in rows if _normalize_text(r.get("nomenclature_code")).casefold() == args.query.casefold()
                and (not args.warehouse or args.warehouse.casefold() in _normalize_text(r.get("warehouse_name")).casefold())]
    refs = {_normalize_text(r.get("nomenclature_ref")) for r in selected}
    if len(refs) != 1 or "" in refs or len({_normalize_text(r.get("characteristic_name")) for r in selected}) > 1:
        return estimate
    quantities = [r.get("qty_balance") for r in selected]
    if not all(type(q) in (int, float) and math.isfinite(q) and q >= 0 and float(q).is_integer() for q in quantities):
        return estimate
    stock = int(sum(quantities))
    held, free = _availability(selected, meta)
    if free is not None:
        estimate.update(available_qty=free, reserved_qty=held,
                        limits="Свободно после резервов 1С. Совместимость не проверена. Учётная стоимость не является ценой закупки.")
    gap = max(0, args.required_units - (stock if free is None else free))
    estimate.update(status="estimated", stock_qty=stock, minimum_shortfall=gap)
    costs = [r.get("cost_accounting_balance") for r in selected]
    if stock and all(type(c) in (int, float) and math.isfinite(c) and c > 0 for c in costs):
        unit = sum(costs) / stock
        estimate.update(accounting_unit_value=round(unit, 2), indicative_shortfall_value=round(unit * gap, 2))
    return estimate


class BalancesSearchTool(AiTool):
    tool_id = WAREHOUSE_TOOL_BALANCES_SEARCH
    description = (
        "1C stock. total_qty is stock before reservations. Only available_qty is free after reservations "
        "(null means unknown). Check exact code and warehouse before promising availability. Use for "
        "'сколько CF259A на складе', 'есть ли мониторы Dell на складе', 'остатки картриджей'."
    )
    input_model = BalancesSearchArgs
    stage = "checking_itinvent"

    def execute(self, *, context: AiToolExecutionContext, args: BalancesSearchArgs) -> AiToolResult:
        try:
            payload = run_coroutine(
                _warehouse_service().get_balances(text=args.query, limit=200, include_meta=True),
                timeout_override=_deadline_timeout_override(context),
            )
        except Exception as exc:
            logger.warning("ai warehouse.balances failed: %s", type(exc).__name__)
            return AiToolResult(tool_id=self.tool_id, ok=False, error=_warehouse_error(exc))
        payload_dict = payload if isinstance(payload, dict) else {}
        source_truncated = bool(
            payload_dict.get("truncated")
            or payload_dict.get("has_more")
            or _normalize_text(payload_dict.get("status")).lower() == "incomplete"
        )
        rows = payload.get("items") if isinstance(payload, dict) else payload
        if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
            return AiToolResult(tool_id=self.tool_id, ok=False, error="Склад 1С не подтвердил остатки.")
        items = []
        selected = []
        for row in rows:
            warehouse_name = _normalize_text(row.get("warehouse_name"))
            if args.warehouse and args.warehouse.lower() not in warehouse_name.lower():
                continue
            selected.append(row)
            items.append(
                {
                    "nomenclature": _normalize_text(row.get("nomenclature_name")) or None,
                    "code": _normalize_text(row.get("nomenclature_code")) or None,
                    "warehouse": warehouse_name or None,
                    "qty": row.get("qty_balance"),
                }
            )
        for item in items:
            try:
                qty = float(item["qty"])
            except (TypeError, ValueError, OverflowError):
                qty = math.nan
            if isinstance(item["qty"], bool) or not math.isfinite(qty):
                return AiToolResult(tool_id=self.tool_id, ok=False, error="Склад 1С вернул неполное количество.")
        items.sort(key=lambda item: (-float(item["qty"]), item.get("warehouse") or ""))
        returned_qty = round(sum(float(item["qty"]) for item in items), 3)
        held, free = (None, None) if source_truncated else _availability(selected, payload_dict)
        return AiToolResult(
            tool_id=self.tool_id,
            ok=True,
            data={
                "query": args.query,
                **({"estimate": _stock_estimate(rows, args, payload_dict, source_truncated)}
                   if args.required_units is not None else {}),
                "total": None if source_truncated else len(items),
                "total_qty": None if source_truncated else returned_qty,
                "reserved_qty": held,
                "available_qty": free,
                "as_of": payload_dict.get("as_of"),
                "count": min(len(items), args.limit),
                "returned": len(items),
                "returned_qty": returned_qty,
                "truncated": bool(source_truncated or len(items) > args.limit),
                "has_more": bool(source_truncated),
                "incomplete_reason": (
                    (_normalize_text(payload_dict.get("incomplete_reason")) or "limit_cap")
                    if source_truncated
                    else None
                ),
                "items": items[: args.limit],
            },
        )


def _it_snapshot_info(payload: dict[str, Any]) -> dict[str, Any]:
    """Expose the age, never the connection error or private cache details."""
    cache = payload.get("cache") if isinstance(payload.get("cache"), dict) else {}
    age = payload.get("age_seconds", cache.get("age_seconds"))
    ttl = cache.get("ttl_seconds")
    as_of = payload.get("as_of") or cache.get("last_success_at") or payload.get("last_success_at")
    stale = bool(payload.get("stale") or cache.get("stale") or (
        type(age) in (float, int) and type(ttl) in (float, int) and age >= ttl
    ))
    info = {"as_of": as_of, "stale": stale if as_of or stale else None}
    if stale:
        info["notice"] = "Данные 1С устарели. Укажите дату снимка, текущий статус требует проверки."
    elif not as_of:
        info["notice"] = "Время обновления данных 1С неизвестно."
    return info


class ItRequestsSearchTool(AiTool):
    tool_id = WAREHOUSE_TOOL_IT_REQUESTS_SEARCH
    description = (
        "1C IT purchase requests (заявки на ИТ-оборудование): stage, progress, required date, overdue, initiator, "
        "warehouse and items. For a known number use request_number, including closed requests. "
        "Check notice, stale, truncated and the date before reporting status. A draft is not a purchase request."
    )
    input_model = ItRequestsSearchArgs
    stage = "checking_itinvent"

    def execute(self, *, context: AiToolExecutionContext, args: ItRequestsSearchArgs) -> AiToolResult:
        if args.query and args.request_number:
            return AiToolResult(tool_id=self.tool_id, ok=False, error="Укажите номер заявки или строку поиска.")
        view = "all" if args.request_number and "view" not in args.model_fields_set else args.view
        try:
            payload = run_coroutine(
                _warehouse_service().get_it_requests(
                    view=view,
                    search=args.request_number or args.query or "",
                    overdue=True if args.overdue_only else None,
                    limit=args.limit,
                    cursor=args.cursor,
                ),
                timeout_override=_deadline_timeout_override(context),
            )
        except Exception as exc:
            logger.warning("ai warehouse.it_requests failed: %s", type(exc).__name__)
            return AiToolResult(tool_id=self.tool_id, ok=False, error=_warehouse_error(exc))
        if not isinstance(payload, dict) or not isinstance(payload.get("items"), list) or any(
            not isinstance(row, dict) or not row.get("request_ref") for row in payload["items"]
        ):
            return AiToolResult(tool_id=self.tool_id, ok=False, error="Не удалось проверить список заявок 1С.")
        rows = payload["items"]
        if args.request_number:
            rows = [row for row in rows
                    if _normalize_text(row.get("request_number")).casefold() == args.request_number.casefold()]
        items = [_request_summary(row) for row in rows]
        cursor = payload.get("next_cursor") or None
        more = bool(cursor or payload.get("has_more"))
        changed = bool(payload.get("snapshot_changed"))
        incomplete = bool(payload.get("truncated") or changed or (more and not cursor))
        info = _it_snapshot_info(payload)
        if incomplete or (args.request_number and (more or args.cursor)):
            info["notice"] = (info.get("notice", "") + " Видна только часть списка 1С. Проверьте остальные записи.").strip()
        total = len(items) if args.request_number else payload.get("total", len(items))
        return AiToolResult(
            tool_id=self.tool_id,
            ok=True,
            data={
                **info,
                "view": view,
                "total": None if incomplete or (args.request_number and (more or args.cursor)) else total,
                "count": len(items),
                "has_more": more,
                "next_cursor": cursor,
                "truncated": incomplete or more,
                "snapshot_changed": changed,
                "items": items,
            },
        )


class ItRequestGetTool(AiTool):
    tool_id = WAREHOUSE_TOOL_IT_REQUEST_GET
    description = "Open one 1C IT purchase request by request_ref (from warehouse.it_requests.search): positions with their stage."
    input_model = ItRequestGetArgs
    stage = "checking_itinvent"

    def execute(self, *, context: AiToolExecutionContext, args: ItRequestGetArgs) -> AiToolResult:
        try:
            detail = run_coroutine(
                _warehouse_service().get_it_request_detail(args.request_ref),
                timeout_override=_deadline_timeout_override(context),
            )
        except Exception as exc:
            return AiToolResult(tool_id=self.tool_id, ok=False, error=_warehouse_error(exc))
        if not isinstance(detail, dict) or _normalize_text(detail.get("request_ref")).casefold() != args.request_ref.casefold():
            return AiToolResult(tool_id=self.tool_id, ok=False, error="ИТ-заявка не найдена.")
        positions = []
        unknown_reserve = "unmatched_reserve" in (detail.get("diagnostics") or [])
        for position in list(detail.get("positions") or [])[:30]:
            if not isinstance(position, dict):
                continue
            stage = position.get("stage") if isinstance(position.get("stage"), dict) else {}
            positions.append(
                {
                    "item": _normalize_text(position.get("nomenclature_name") or position.get("name")) or None,
                    "qty": position.get("qty_requested") or position.get("qty"),
                    **({"other_reservations": position["other_reservations"]}
                       if position.get("other_reservations") else {}),
                    **({"reserved_qty": position["quantities"]["reserved"]}
                       if not unknown_reserve and isinstance(position.get("quantities"), dict)
                       and "reserved" in position["quantities"] else {}),
                    "stage": _normalize_text(stage.get("label") or stage.get("key")) or None,
                    "overdue": bool(position.get("overdue")),
                }
            )
        summary = _request_summary(detail)
        summary.update(_it_snapshot_info(detail))
        if unknown_reserve:
            summary["reserve_notice"] = "Часть резервов 1С не удалось сопоставить с позициями. Требуется сверка."
        summary["positions"] = positions
        summary["positions_returned"] = len(positions)
        summary["positions_truncated"] = len(detail.get("positions") or []) > 30
        return AiToolResult(tool_id=self.tool_id, ok=True, data=summary)


class _NoArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")


class MyItRequestsTool(AiTool):
    tool_id = SELF_TOOL_IT_REQUESTS
    description = (
        "1C IT purchase requests matching the portal user's full name as initiator. No arguments. "
        "Only for users with access to the full 1C request list. Always explain the name match and "
        "possible namesakes. Identity is not verified. Check stale, as_of and truncated."
    )
    input_model = _NoArgs
    stage = "checking_itinvent"

    def execute(self, *, context: AiToolExecutionContext, args: BaseModel) -> AiToolResult:
        from backend.ai_chat.self_identity import resolve_self_identity
        from backend.ai_chat.tool_permissions import user_can_use_tool

        # The 1C snapshot supplies a display name only. The caller must be
        # entitled to every result even if the initiator is a namesake.
        if not user_can_use_tool(WAREHOUSE_TOOL_IT_REQUESTS_SEARCH, context.user_payload):
            return AiToolResult(tool_id=self.tool_id, ok=False, error="Нет доступа к заявкам 1С.")
        identity = resolve_self_identity(context, lookup_owner=False)
        name = " ".join(_normalize_text(identity.full_name).split())
        if not name:
            return AiToolResult(tool_id=self.tool_id, ok=False, error="В учётной записи портала не указано ФИО.")
        try:
            payload = run_coroutine(
                _warehouse_service().get_it_requests(view="all", search=name, limit=50),
                timeout_override=_deadline_timeout_override(context),
            )
        except Exception as exc:
            logger.warning("ai me.it_requests failed: %s", type(exc).__name__)
            return AiToolResult(tool_id=self.tool_id, ok=False, error="Не удалось получить заявки 1С.")
        if not isinstance(payload, dict) or not isinstance(payload.get("items"), list) or any(
            not isinstance(row, dict) or not row.get("request_ref") for row in payload["items"]
        ):
            return AiToolResult(tool_id=self.tool_id, ok=False, error="Не удалось проверить список заявок 1С.")
        items = []
        for row in payload["items"]:
            if " ".join(_normalize_text(row.get("initiator_name")).split()).casefold() == name.casefold():
                summary = _request_summary(row)
                summary.pop("responsible", None)
                summary.pop("initiator", None)
                items.append(summary)
        has_more = bool(payload.get("next_cursor") or payload.get("has_more"))
        truncated = bool(len(items) > 15 or has_more or payload.get("truncated") or payload.get("snapshot_changed"))
        info = _it_snapshot_info(payload)
        notice = "Заявки отобраны по ФИО инициатора. Возможны полные тёзки."
        if truncated:
            notice += " Показана только часть выборки."
        return AiToolResult(
            tool_id=self.tool_id,
            ok=True,
            data={
                **info,
                "notice": (notice + " " + info.get("notice", "")).strip(),
                "identity_verified": False,
                "count": min(len(items), 15),
                "items": items[:15],
                "truncated": truncated,
                "has_more": has_more,
            },
        )


for tool in [BalancesSearchTool(), ItRequestsSearchTool(), ItRequestGetTool(), MyItRequestsTool()]:
    ai_tool_registry.register(tool)
