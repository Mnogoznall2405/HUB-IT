from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Optional

from pydantic import BaseModel, Field, field_validator, model_validator

from backend.ai_chat.tools.base import AiTool, AiToolResult
from backend.ai_chat.tools.context import (
    AiToolExecutionContext,
    MFU_TOOL_DEVICES_LIST,
    MFU_TOOL_DEVICE_STATUS,
    MFU_TOOL_LOW_TONER,
    MFU_TOOL_PAGES_MONTHLY,
)
from backend.ai_chat.tools.registry import ai_tool_registry
from backend.database.equipment_db import get_all_equipment_flat
from backend.database.equipment_pg_context import equipment_backend
from backend.services.authorization_service import PERM_MFU_READ, authorization_service


DEFAULT_LIMIT = 100
MAX_LIMIT = 500

_MFU_KEYWORDS = (
    "принтер", "printer", "мфу", "плоттер", "plotter", "hp", "canon", "xerox",
    "kyocera", "ricoh", "konica", "sharp", "epson", "brother",
)


def _normalize_text(value: object, default: str = "") -> str:
    text = str(value if value is not None else "").strip()
    return text or default


def _to_int(value: object) -> int | None:
    if value in (None, "", "null"):
        return None
    try:
        return int(value)
    except Exception:
        return None


def _is_mfu_row(row: dict[str, Any]) -> bool:
    combined = " ".join([
        _normalize_text(row.get("type_name")),
        _normalize_text(row.get("model_name")),
        _normalize_text(row.get("vendor_name")),
    ]).lower()
    return any(kw in combined for kw in _MFU_KEYWORDS)




def _sanitize_mfu_runtime(runtime: Any) -> dict[str, Any]:
    """Public runtime projection: SNMP community is operational secret material."""
    if not isinstance(runtime, dict):
        return {}
    sanitized = dict(runtime)
    snmp = sanitized.get("snmp")
    if isinstance(snmp, dict):
        snmp = dict(snmp)
        snmp.pop("used_community", None)
        sanitized["snmp"] = snmp
    sanitized.pop("used_community", None)
    return sanitized


def _persisted_ping_states() -> dict[str, dict[str, Any]]:
    """Ping state of every monitored device, read from the persisted runtime table.

    The in-memory cache lives only in the process that runs the monitor; the AI worker is another
    process, so it reads what the monitor persisted.
    """
    try:
        from backend.services.mfu_monitor_service import mfu_runtime_monitor

        return mfu_runtime_monitor.read_persisted_runtime_states() or {}
    except Exception:
        return {}


def _ping_of(states: dict[str, dict[str, Any]], device_key: str | None) -> tuple[str, str | None]:
    state = states.get(str(device_key or "")) or {}
    ping = (state.get("runtime") or {}).get("ping") or {}
    status = _normalize_text(ping.get("status"), "unknown").lower()
    if status not in {"online", "offline"}:
        status = "unknown"
    return status, ping.get("checked_at") or state.get("updated_at")


def _build_device_preview(row: dict[str, Any], db_id: str | None) -> dict[str, Any]:
    return {
        "inv_no": _normalize_text(row.get("inv_no") or row.get("INV_NO")),
        "serial_no": _normalize_text(row.get("serial_no") or row.get("SERIAL_NO")),
        "type_name": _normalize_text(row.get("type_name") or row.get("TYPE_NAME")),
        "model_name": _normalize_text(row.get("model_name") or row.get("MODEL_NAME")),
        "vendor_name": _normalize_text(row.get("vendor_name") or row.get("VENDOR_NAME") or row.get("manufacturer")),
        "branch_name": _normalize_text(row.get("branch_name") or row.get("BRANCH_NAME")),
        "location_name": _normalize_text(row.get("location") or row.get("location_name") or row.get("LOCATION")),
        "ip_address": _normalize_text(row.get("ip_address") or row.get("IP_ADDRESS")),
        "mac_address": _normalize_text(row.get("mac_address") or row.get("MAC_ADDRESS")),
        "status": _normalize_text(row.get("status") or row.get("STATUS")),
        "db_id": db_id,
    }


class MfuDevicesListArgs(BaseModel):
    query: Optional[str] = Field(default=None, max_length=120)
    branch: Optional[str] = Field(default=None, max_length=180)
    limit: int = Field(default=DEFAULT_LIMIT, ge=1, le=MAX_LIMIT)
    database_id: Optional[str] = Field(default=None, max_length=128)

    @field_validator("query", "branch", "database_id", mode="before")
    @classmethod
    def _normalize(cls, value):
        text = _normalize_text(value)
        return text or None


class MfuDeviceStatusArgs(BaseModel):
    inv_no: Optional[str] = Field(default=None, max_length=120)
    ip_address: Optional[str] = Field(default=None, max_length=80)
    database_id: Optional[str] = Field(default=None, max_length=128)

    @field_validator("inv_no", "ip_address", "database_id", mode="before")
    @classmethod
    def _normalize(cls, value):
        text = _normalize_text(value)
        return text or None

    @model_validator(mode="after")
    def _require_device_identifier(self):
        if not self.inv_no and not self.ip_address:
            raise ValueError("Provide inv_no or ip_address.")
        return self


class MfuPagesMonthlyArgs(BaseModel):
    inv_no: Optional[str] = Field(default=None, max_length=120)
    ip_address: Optional[str] = Field(default=None, max_length=80)
    months: int = Field(default=6, ge=1, le=36)
    database_id: Optional[str] = Field(default=None, max_length=128)

    @field_validator("inv_no", "ip_address", "database_id", mode="before")
    @classmethod
    def _normalize(cls, value):
        text = _normalize_text(value)
        return text or None

    @model_validator(mode="after")
    def _require_device_identifier(self):
        if not self.inv_no and not self.ip_address:
            raise ValueError("Provide inv_no or ip_address.")
        return self


def _resolve_db(context: AiToolExecutionContext, database_id: str | None) -> str | None:
    # Access-checked resolution (same as tools/itinvent.py): a model-supplied database_id
    # the user may not use resolves to None instead of being passed through.
    return context.resolve_tool_database_id(database_id) or None


def _inventory_devices(database_id):
    if equipment_backend() == "sqlserver":
        return get_all_equipment_flat(db_id=database_id, limit=5000) or []
    from backend.ai_chat.inventory_queries import printer_candidates
    return printer_candidates(database_id, _MFU_KEYWORDS)


def _resolve_device_reference(
    *,
    inv_no: str,
    ip_address: str,
    database_id: str | None,
) -> tuple[str | None, dict[str, Any], str | None]:
    """Resolve inventory identity to the monitor device key.

    Monitor rows are keyed by ``db_id|ITEMS.ID``.  Falling straight back to the
    IP address made valid inventory devices look unmonitored when the model used
    the documented ``ip_address`` argument.  The raw-IP fallback remains only as
    a compatibility path for legacy/manual monitor keys.
    """
    device_key: str | None = None
    device_info: dict[str, Any] = {}
    try:
        from backend.ai_chat import inventory_queries as queries
        from backend.services.mfu_device_rows import normalize_device_row as _normalize_device_row

        if inv_no and database_id:
            try:
                row = queries.get_equipment_by_inv(inv_no, database_id)
            except Exception:
                row = None
            if isinstance(row, dict) and (equipment_backend() == "sqlserver" or _is_mfu_row(row)):
                device_info = _build_device_preview(row, database_id)
                device_key = _normalize_device_row(row, database_id).get("key")

        if not device_key and ip_address and database_id:
            try:
                payload = queries.search_equipment_universal(
                    ip_address,
                    page=1,
                    limit=20,
                    db_id=database_id,
                    field="ip",
                )
                rows = list((payload or {}).get("equipment") or [])
            except Exception:
                rows = []
            exact_rows = [
                row
                for row in rows
                if isinstance(row, dict)
                and _normalize_text(row.get("ip_address") or row.get("IP_ADDRESS")) == ip_address
                and _is_mfu_row(row)
            ]
            if len(exact_rows) > 1:
                return None, {}, "IP address matches multiple MFU/printer records; use inv_no."
            if exact_rows:
                row = exact_rows[0]
                device_info = _build_device_preview(row, database_id)
                device_key = _normalize_device_row(row, database_id).get("key")
    except Exception:
        # Keep the legacy raw-IP path available even if the inventory lookup is degraded.
        pass

    if not device_key and equipment_backend() != "sqlserver":
        return None, device_info, "Устройство не найдено в доступном инвентаре."
    if not device_key and ip_address:
        device_key = ip_address
    if not device_key and inv_no and not ip_address:
        return None, device_info, "MFU/printer was not found in inventory for the supplied inv_no."
    return device_key, device_info, None


def _has_permission(context: AiToolExecutionContext, permission: str) -> bool:
    payload = context.user_payload if isinstance(context.user_payload, dict) else {}
    return authorization_service.has_permission(
        payload.get("role"),
        permission,
        use_custom_permissions=bool(payload.get("use_custom_permissions", False)),
        custom_permissions=payload.get("custom_permissions") or [],
    )


def _require_permission(context: AiToolExecutionContext, permission: str) -> None:
    if not _has_permission(context, permission):
        raise PermissionError(f"Permission required: {permission}")


class MfuDevicesListTool(AiTool):
    tool_id = MFU_TOOL_DEVICES_LIST
    description = (
        "List MFU/printer devices from the ITinvent equipment database with their ping status (online/offline) "
        "from the monitoring. To count or list ALL printers/MFUs call it WITHOUT query; the result has the "
        "totals total, ping_online, ping_offline, ping_unknown. Use query only for a specific model, vendor, "
        "location or inventory number, and branch to limit to one branch."
    )
    input_model = MfuDevicesListArgs
    stage = "checking_mfu"

    def execute(self, *, context: AiToolExecutionContext, args: MfuDevicesListArgs) -> AiToolResult:
        try:
            _require_permission(context, PERM_MFU_READ)
        except PermissionError as exc:
            return AiToolResult(tool_id=self.tool_id, ok=False, error=str(exc))
        database_id = _resolve_db(context, args.database_id)
        if not database_id:
            return AiToolResult(tool_id=self.tool_id, ok=False, error="ITinvent database is not configured.")
        try:
            rows = _inventory_devices(database_id)
        except Exception as exc:
            return AiToolResult(tool_id=self.tool_id, ok=False, error=str(exc))

        query_text = _normalize_text(args.query).lower()
        branch_text = _normalize_text(args.branch).lower()

        filtered: list[dict[str, Any]] = []
        for row in rows:
            if not isinstance(row, dict):
                continue
            if not _is_mfu_row(row):
                continue
            if branch_text and branch_text not in _normalize_text(
                row.get("branch_name") or row.get("BRANCH_NAME")
            ).lower():
                continue
            if query_text:
                haystack = " ".join([
                    _normalize_text(row.get("inv_no") or row.get("INV_NO")),
                    _normalize_text(row.get("type_name") or row.get("TYPE_NAME")),
                    _normalize_text(row.get("model_name") or row.get("MODEL_NAME")),
                    _normalize_text(row.get("vendor_name") or row.get("VENDOR_NAME") or row.get("manufacturer")),
                    _normalize_text(row.get("branch_name") or row.get("BRANCH_NAME")),
                    _normalize_text(row.get("location") or row.get("location_name") or row.get("LOCATION")),
                    _normalize_text(row.get("ip_address") or row.get("IP_ADDRESS")),
                ]).lower()
                if query_text not in haystack:
                    continue
            filtered.append(row)

        total = len(filtered)
        items = [_build_device_preview(row, database_id) for row in filtered[: max(1, min(args.limit, MAX_LIMIT))]]
        states = _persisted_ping_states()
        counts = {"online": 0, "offline": 0, "unknown": 0}
        from backend.services.mfu_device_rows import normalize_device_row as _normalize_device_row

        by_preview: list[tuple[dict[str, Any], dict[str, Any]]] = list(zip(items, filtered[: len(items)]))
        for row in filtered:
            try:
                key = _normalize_device_row(row, database_id).get("key")
            except Exception:
                key = None
            status, _checked = _ping_of(states, key)
            counts[status] += 1
        for preview, row in by_preview:
            try:
                key = _normalize_device_row(row, database_id).get("key")
            except Exception:
                key = None
            preview["ping"], preview["ping_checked_at"] = _ping_of(states, key)
        return AiToolResult(
            tool_id=self.tool_id,
            ok=True,
            database_id=database_id,
            data={
                "query": args.query,
                "branch": args.branch,
                "count": len(items),
                "total": total,
                "truncated": total > len(items),
                "ping_online": counts["online"],
                "ping_offline": counts["offline"],
                "ping_unknown": counts["unknown"],
                "items": items,
            },
        )


class MfuDeviceStatusTool(AiTool):
    tool_id = MFU_TOOL_DEVICE_STATUS
    description = (
        "Get runtime SNMP/ping status for a specific MFU/printer device. "
        "Provide inv_no or ip_address to identify the device. "
        "Returns ping status, supplies (toner/drum levels), page counter."
    )
    input_model = MfuDeviceStatusArgs
    stage = "checking_mfu"

    def execute(self, *, context: AiToolExecutionContext, args: MfuDeviceStatusArgs) -> AiToolResult:
        try:
            _require_permission(context, PERM_MFU_READ)
        except PermissionError as exc:
            return AiToolResult(tool_id=self.tool_id, ok=False, error=str(exc))
        import asyncio

        inv_no = _normalize_text(args.inv_no)
        ip_address = _normalize_text(args.ip_address)
        if not inv_no and not ip_address:
            return AiToolResult(tool_id=self.tool_id, ok=False, error="Provide inv_no or ip_address.")

        database_id = _resolve_db(context, args.database_id)

        device_key, device_info, resolution_error = _resolve_device_reference(
            inv_no=inv_no,
            ip_address=ip_address,
            database_id=database_id,
        )
        if resolution_error:
            return AiToolResult(tool_id=self.tool_id, ok=False, error=resolution_error)

        runtime: dict[str, Any] = {}
        if device_key:
            try:
                from backend.ai_chat.timeouts import ai_mfu_snapshot_timeout_sec
                from backend.services.mfu_monitor_service import mfu_runtime_monitor
                loop = asyncio.new_event_loop()
                try:
                    runtime = loop.run_until_complete(
                        asyncio.wait_for(
                            mfu_runtime_monitor.get_snapshot(device_key),
                            timeout=ai_mfu_snapshot_timeout_sec(),
                        )
                    )
                finally:
                    loop.close()
            except Exception:
                runtime = {}

        ping_state = (runtime or {}).get("ping") or {}
        if device_key and _normalize_text(ping_state.get("status"), "unknown").lower() == "unknown":
            persisted = _persisted_ping_states().get(device_key) or {}
            if persisted.get("runtime"):
                runtime = persisted["runtime"]
        return AiToolResult(
            tool_id=self.tool_id,
            ok=True,
            database_id=database_id,
            data={
                "inv_no": inv_no or None,
                "ip_address": ip_address or None,
                "device_key": device_key,
                "device_info": device_info or None,
                "runtime": _sanitize_mfu_runtime(runtime),
            },
        )


class MfuPagesMonthlyTool(AiTool):
    tool_id = MFU_TOOL_PAGES_MONTHLY
    description = (
        "Get monthly page count history for a specific MFU/printer device. "
        "Requires inv_no or ip_address. Returns monthly totals for the last N months."
    )
    input_model = MfuPagesMonthlyArgs
    stage = "checking_mfu"

    def execute(self, *, context: AiToolExecutionContext, args: MfuPagesMonthlyArgs) -> AiToolResult:
        try:
            _require_permission(context, PERM_MFU_READ)
        except PermissionError as exc:
            return AiToolResult(tool_id=self.tool_id, ok=False, error=str(exc))
        import asyncio

        inv_no = _normalize_text(args.inv_no)
        ip_address = _normalize_text(args.ip_address)
        if not inv_no and not ip_address:
            return AiToolResult(tool_id=self.tool_id, ok=False, error="Provide inv_no or ip_address.")

        database_id = _resolve_db(context, args.database_id)
        device_key, device_info, resolution_error = _resolve_device_reference(
            inv_no=inv_no,
            ip_address=ip_address,
            database_id=database_id,
        )
        if resolution_error:
            return AiToolResult(tool_id=self.tool_id, ok=False, error=resolution_error)

        if not device_key:
            return AiToolResult(tool_id=self.tool_id, ok=False, error="Could not resolve device key.")

        try:
            from backend.services.mfu_monitor_service import mfu_runtime_monitor
            summary = mfu_runtime_monitor.get_monthly_page_summary(device_key=device_key, months=args.months)
        except Exception as exc:
            return AiToolResult(tool_id=self.tool_id, ok=False, error=str(exc))

        return AiToolResult(
            tool_id=self.tool_id,
            ok=True,
            database_id=database_id,
            data={
                "inv_no": inv_no or None,
                "ip_address": ip_address or None,
                "device_key": device_key,
                "months": args.months,
                "summary": summary,
            },
        )


class MfuLowTonerArgs(BaseModel):
    threshold_percent: int = Field(default=15, ge=1, le=60, description="Supply level at or below this percent is low")
    branch: Optional[str] = Field(default=None, max_length=200)
    database_id: Optional[str] = Field(default=None, max_length=128)
    limit: int = Field(default=30, ge=1, le=100)

    @field_validator("branch", "database_id", mode="before")
    @classmethod
    def _normalize(cls, value):
        return _normalize_text(value) or None


def _known(value: object) -> str | None:
    text = _normalize_text(value)
    return None if not text or text == "Не указано" else text


def _runtime_supplies(runtime: dict[str, Any]) -> list[dict[str, Any]]:
    snmp = runtime.get("snmp") if isinstance(runtime.get("snmp"), dict) else runtime
    return [item for item in list((snmp or {}).get("supplies") or []) if isinstance(item, dict)]


class MfuLowTonerTool(AiTool):
    tool_id = MFU_TOOL_LOW_TONER
    description = (
        "Printers/MFU whose toner, drum or other supplies are at or below a threshold (default 15%) by the last SNMP "
        "poll: device, location, IP and low supplies with percent. Use for 'где заканчивается тонер', "
        "'какие картриджи скоро менять'; then itinvent.action.cartridge_replacement_draft for a replacement."
    )
    input_model = MfuLowTonerArgs
    stage = "checking_mfu"

    def execute(self, *, context: AiToolExecutionContext, args: MfuLowTonerArgs) -> AiToolResult:
        try:
            _require_permission(context, PERM_MFU_READ)
        except PermissionError as exc:
            return AiToolResult(tool_id=self.tool_id, ok=False, error=str(exc))
        database_id = _resolve_db(context, args.database_id)
        if not database_id:
            return AiToolResult(tool_id=self.tool_id, ok=False, error="ITinvent database is not configured.")
        try:
            from backend.services.mfu_device_rows import normalize_device_row as _normalize_device_row
            from backend.services.mfu_monitor_service import mfu_runtime_monitor

            rows = _inventory_devices(database_id)
            states = mfu_runtime_monitor.read_persisted_runtime_states()
        except Exception as exc:
            return AiToolResult(tool_id=self.tool_id, ok=False, error=str(exc))
        branch_text = _normalize_text(args.branch).lower()
        low_devices: list[dict[str, Any]] = []
        for row in rows:
            if not isinstance(row, dict) or not _is_mfu_row(row):
                continue
            device = _normalize_device_row(row, database_id)
            state = states.get(_normalize_text(device.get("key")))
            if not state:
                continue
            if branch_text and branch_text not in _normalize_text(device.get("branch_name")).lower():
                continue
            low = []
            for supply in _runtime_supplies(state.get("runtime") or {}):
                percent = _to_int(supply.get("percent"))
                if percent is not None and percent <= args.threshold_percent:
                    low.append({"name": _normalize_text(supply.get("name")) or None, "percent": percent})
            if not low:
                continue
            low.sort(key=lambda item: item["percent"])
            low_devices.append(
                {
                    "inv_no": device.get("inv_no") or None,
                    "model": _known(device.get("model_name")),
                    "branch": _known(device.get("branch_name")),
                    "location": _known(device.get("location_name")),
                    "ip_address": device.get("ip_address") or state.get("ip_address") or None,
                    "low_supplies": low,
                    "checked_at": state.get("updated_at"),
                }
            )
        low_devices.sort(key=lambda item: item["low_supplies"][0]["percent"])
        return AiToolResult(
            tool_id=self.tool_id,
            ok=True,
            database_id=database_id,
            data={
                "threshold_percent": args.threshold_percent,
                "devices_with_snmp": len(states),
                "total": len(low_devices),
                "count": min(len(low_devices), args.limit),
                "truncated": len(low_devices) > args.limit,
                "items": low_devices[: args.limit],
            },
        )


for _tool in [
    MfuDevicesListTool(),
    MfuDeviceStatusTool(),
    MfuPagesMonthlyTool(),
    MfuLowTonerTool(),
]:
    ai_tool_registry.register(_tool)
