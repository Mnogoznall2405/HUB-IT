"""IT reports for ai_chat: hardware changes, installed software, dismissed employees
with equipment and full mailboxes. Read-only; every tool sticks to the visibility
rules of the matching portal page.
"""
from __future__ import annotations

import logging
import time
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from typing import Any, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field, field_validator

from backend.ai_chat.fleet_audit import audit_fleet
from backend.ai_chat.report_scope import computer_catalogs
from backend.ai_chat.tools.base import AiTool, AiToolResult
from backend.ai_chat.tools.context import (
    AiToolExecutionContext,
    ITINVENT_TOOL_ACTS_PENDING,
    ITINVENT_TOOL_AUDIT_DISMISSED,
    ITINVENT_TOOL_COMPUTERS_CHANGES,
    ITINVENT_TOOL_COMPUTERS_COMPONENT_REVIEW,
    ITINVENT_TOOL_COMPUTERS_SOFTWARE,
    ITINVENT_TOOL_COMPUTERS_SUMMARY,
    OFFICE_TOOL_MAILBOX_QUOTA_REPORT,
)
from backend.ai_chat.tools.registry import ai_tool_registry
from backend.services import inventory_health
from backend.services.inventory_read import normalize_mac

logger = logging.getLogger(__name__)

MAX_ROWS = 50
_GB = 1024 ** 3


def _normalize_text(value: object) -> str:
    return str(value or "").strip()


def _iso(ts: Any) -> Optional[str]:
    try:
        value = int(float(ts))
    except (TypeError, ValueError):
        return None
    return datetime.fromtimestamp(value, tz=timezone.utc).isoformat() if value > 0 else None


def _gb(value: Any) -> Optional[float]:
    try:
        return round(int(value) / _GB, 2)
    except (TypeError, ValueError):
        return None


def _visible_computer_records(context: AiToolExecutionContext) -> list[dict[str, Any]]:
    """Computers visible to the employee — the same scope as the 'Computers' page."""
    from backend.ai_chat.tools.computers import portal_user_model
    from backend.api.v1.inventory import _collect_scoped_computer_records

    user = portal_user_model(context.user_payload)
    selected = _normalize_text(context.effective_database_id) or None
    with computer_catalogs(user, selected):
        return [
            record
            for record in _collect_scoped_computer_records(
                current_user=user, db_id_selected=selected, scope="selected",
                branch=None, status_filter=None, outlook_status=None, q=None,
            )
            if isinstance(record, dict)
        ]


class ComputersSummaryArgs(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    branch: Optional[str] = Field(None, min_length=1, max_length=220)
    status: Optional[Literal["online", "offline", "stale", "unknown"]] = None
    offset: int = Field(0, ge=0, strict=True)
    limit: int = Field(10, ge=1, le=20, strict=True)
    scope: Literal["selected", "all"] = Field("selected", description="all: only if explicitly requested across all accessible inventory databases")


class ComputersSummaryTool(AiTool):
    tool_id = ITINVENT_TOOL_COMPUTERS_SUMMARY
    input_model = ComputersSummaryArgs
    description = (
        "Сводка и список доступных компьютеров HUB: сколько ПК в сети, не в сети или давно не "
        "отвечают. Статусы по данным агентов, не живая проверка. total и statuses по всей выборке, "
        "items — страница. Для диагностики одного ПК используй itinvent.computers.get по MAC."
    )

    def execute(self, *, context: AiToolExecutionContext, args: ComputersSummaryArgs) -> AiToolResult:
        from backend.ai_chat.report_scope import database_breakdown, report_databases
        from backend.ai_chat.tools.computers import portal_user_model
        from backend.api.v1.inventory import _collect_scoped_computer_records, _computer_summary

        database_id = context.resolve_tool_database_id()
        if not database_id:
            return AiToolResult(tool_id=self.tool_id, ok=False, error="Не выбрана доступная база инвентаризации.")
        if args.scope == "all" and context.bot_id != "hub-assistant-mcp":
            return AiToolResult(tool_id=self.tool_id, ok=False, error="Сводка по всем базам недоступна в этом контексте.")
        user = portal_user_model(context.user_payload)
        try:
            targets = report_databases(user, database_id, args.scope)
        except PermissionError:
            return AiToolResult(tool_id=self.tool_id, ok=False, error="Нет доступа к полной инвентаризации по всем базам.")
        with computer_catalogs(user, database_id, args.scope):
            records = [
                row for row in _collect_scoped_computer_records(
                    current_user=user, db_id_selected=database_id,
                    scope=args.scope, branch=args.branch, status_filter=args.status, outlook_status=None, q=None,
                )
                if not _normalize_text(row.get("database_id")) or _normalize_text(row.get("database_id")) in targets
            ]
        summary = _computer_summary(records)
        items = [{
            "hostname": row.get("hostname"), "mac_address": row.get("mac_address"),
            "branch": row.get("branch_name"), "status": row.get("status") or "unknown",
            "last_seen": _iso(row.get("last_seen_at")),
            **({"database_id": row.get("database_id")} if args.scope == "all" else {}),
        } for row in records[args.offset:args.offset + args.limit]]
        next_offset = args.offset + len(items)
        return AiToolResult(
            tool_id=self.tool_id, ok=True, database_id=None if args.scope == "all" else database_id,
            data={"total": summary["total"], "statuses": summary["statuses"], "unassigned": summary["unassigned"],
                  "branch": args.branch, "status": args.status, "scope": args.scope,
                  "by_database": database_breakdown(records, targets),
                  "items": items, "count": len(items),
                  "offset": args.offset, "next_offset": next_offset if next_offset < len(records) else None,
                  "has_more": next_offset < len(records)},
        )


class ComponentReviewArgs(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    view: Literal["findings", "fleet"] = Field("findings", description="fleet: аудит всех ПК, CPU, ОЗУ, HDD и план поддержки")
    branch: Optional[str] = Field(None, min_length=1, max_length=220, description="Точное название филиала")
    offset: int = Field(0, ge=0, strict=True)
    limit: int = Field(8, ge=1, le=8, strict=True)
    scope: Literal["selected", "all"] = Field("selected", description="all: only if explicitly requested across all accessible inventory databases")
    focus: Optional[Literal["cpu", "ram", "replace_disk", "expand_disk"]] = Field(
        None, description="Только для view=fleet: страница из ПК с конкретной рекомендацией")


_REVIEW_ORDER = ("urgent", "replacement", "upgrade", "diagnostics")
_DRIVE_SIGNALS = {"drive_wear", "drive_failure", "drive_warning", "drive_hot"}


def _component_findings(host: dict, now: int) -> dict | None:
    # Reuse the portal's thresholds. Free space and one-off RAM peaks are not hardware faults.
    signals = _DRIVE_SIGNALS | {"ram_pressure", "battery_wear"}
    issues = [issue for issue in inventory_health.diagnostics(host, now)["issues"] if issue["code"] in signals]
    if not issues:
        return None
    codes = {issue["code"] for issue in issues}
    if "drive_failure" in codes:
        priority = "urgent"
    elif codes & {"drive_wear", "battery_wear"}:
        priority = "replacement"
    elif "ram_pressure" in codes:
        priority = "upgrade"
    else:
        priority = "diagnostics"
    result = {"priority": priority, "issues": issues}
    if "ram_pressure" in codes:
        result["ram_gb"] = inventory_health._number(host.get("ram_gb"))
        result["ram_used_percent"] = inventory_health._number(host.get("ram_used_percent"), 100)
    if "battery_wear" in codes:
        result["battery_health_percent"] = inventory_health._number(host["hardware_passport"]["battery_health_percent"], 100)
    if codes & _DRIVE_SIGNALS:
        # A failure on one physical drive must not be attributed to every disk in the PC.
        drives = []
        for index, disk in enumerate(host["storage"]):
            flags = inventory_health.diagnostics({"storage": [disk]}, now)["issues"]
            if flags:
                drives.append({
                    "position": index + 1, "model": _normalize_text(disk.get("model") or disk.get("name"))[:100],
                    "signals": [flag["code"] for flag in flags],
                    "wear_pct": inventory_health._number(disk.get("wear_out_percentage"), 100),
                    "temperature_c": inventory_health._number(disk.get("temperature"), 150),
                })
        result.update(drives=drives[:4], flagged_drives=len(drives))
    return result


def fleet_population(user, database_id, branch, scope="selected"):
    from backend.ai_chat.report_scope import report_databases
    from backend.api.v1.inventory import _visible_host_payloads

    targets = frozenset(report_databases(user, database_id, scope))
    with computer_catalogs(user, database_id, scope):
        hosts, visible = _visible_host_payloads(current_user=user, db_id_selected=database_id, scope=scope)
    records = {
        key: row for key, row in visible.items()
        if (not _normalize_text(row.get("database_id"))
            or _normalize_text(row.get("database_id")) in targets)
        and (not branch or _normalize_text(row.get("branch_name")).casefold() == branch.casefold())
    }
    return hosts, records


class ComponentReviewTool(AiTool):
    tool_id = ITINVENT_TOOL_COMPUTERS_COMPONENT_REVIEW
    input_model = ComponentReviewArgs
    description = (
        "Для полного анализа парка и плана развития техподдержки используй view=fleet: все ПК, старые CPU, "
        "мало памяти, HDD, потребность, этапы работ. Итоги по всему парку, items — страница. "
        "view=findings — отказы и износ дисков, "
        "батареи, устойчивая нехватка ОЗУ, проверка охлаждения и SMART. Только полные отчёты за сутки. "
        "totals — ПК, не штуки деталей; категории пересекаются. Это рекомендации, не выполненные работы."
    )

    def execute(self, *, context: AiToolExecutionContext, args: ComponentReviewArgs) -> AiToolResult:
        from backend.ai_chat.report_scope import database_breakdown, report_databases
        from backend.ai_chat.tools.computers import portal_user_model

        database_id = context.resolve_tool_database_id()
        if not database_id:
            return AiToolResult(tool_id=self.tool_id, ok=False, error="Не выбрана доступная база инвентаризации.")
        if args.scope == "all" and context.bot_id != "hub-assistant-mcp":
            return AiToolResult(tool_id=self.tool_id, ok=False, error="Сводка по всем базам недоступна в этом контексте.")
        if args.focus is not None and args.view != "fleet":
            return AiToolResult(tool_id=self.tool_id, ok=False, error="focus применим только к view=fleet.")
        user = portal_user_model(context.user_payload)
        try:
            targets = report_databases(user, database_id, args.scope)
        except PermissionError:
            return AiToolResult(tool_id=self.tool_id, ok=False, error="Нет доступа к полной инвентаризации по всем базам.")
        hosts, records = fleet_population(user, database_id, args.branch, args.scope)
        if not records:
            return AiToolResult(tool_id=self.tool_id, ok=False, error="Нет доступных ПК для отчёта.")
        now = int(time.time())
        if args.view == "fleet":
            data = audit_fleet(hosts, records, now, context.raise_if_cancelled)
            rows = data.pop("items")

            def _focus_match(row):
                if args.focus == "cpu":
                    return any(item.get("component") == "Процессор" for item in row.get("upgrades") or [])
                if args.focus == "ram":
                    return any(item.get("component") == "ОЗУ" for item in row.get("upgrades") or [])
                if args.focus == "replace_disk":
                    return any(set(disk.get("signals") or []) & {"drive_failure", "drive_wear"} for disk in row.get("disks") or [])
                if args.focus == "expand_disk":
                    return any(volume.get("expand_gb") for volume in row.get("volumes") or [])
                return True

            matching = 0
            if args.focus is not None:
                rows = [row for row in rows if _focus_match(row)]
                matching = len(rows)
            # Upgrade rows carry whole decision lists; the MCP shaper must not
            # truncate them mid-row, so fleet pages stay small. Totals, notes and
            # links always describe the whole fleet — the full file has every row.
            per_page = min(args.limit, 3)
            items = rows[args.offset:args.offset + per_page]
            end = args.offset + len(items)
            data.update(branch=args.branch, items=items, count=len(items), offset=args.offset,
                        has_more=end < len(rows), next_offset=end if end < len(rows) else None,
                        scope=args.scope, by_database=database_breakdown(records.values(), targets))
            if args.focus is not None:
                data.update(focus=args.focus, matching_pc=matching)
            if context.bot_id == "hub-assistant-mcp":
                from backend.ai_chat.report_bundle import report_download_links

                params = {"branch": args.branch} if args.branch else {}
                if args.scope == "all":
                    params["scope"] = "all"
                data["report_downloads"] = report_download_links([
                    ("fleet.xlsx", params), ("support.docx", params),
                ])
            return AiToolResult(tool_id=self.tool_id, ok=True,
                                database_id=None if args.scope == "all" else database_id, data=data)
        by_key = {(_normalize_text(h.get("host_key")) or normalize_mac(h.get("mac_address"))): h for h in hosts}
        counts = Counter()
        flagged = []
        for key, row in records.items():
            context.raise_if_cancelled()
            host = by_key.get(key, {})
            snapshot = host.get("last_full_snapshot_at")
            # A recent heartbeat may still contain a hardware passport from months ago.
            if type(snapshot) is not int or not 0 <= now - snapshot <= inventory_health.DAY:
                continue
            counts["fresh_reports"] += 1
            findings = _component_findings(host, now)
            if not findings:
                continue
            codes = {issue["code"] for issue in findings["issues"]}
            counts["drive_review_pc"] += bool(codes & {"drive_failure", "drive_wear"})
            counts["battery_review_pc"] += "battery_wear" in codes
            counts["ram_upgrade_pc"] += "ram_pressure" in codes
            counts["replacement_review_pc"] += findings["priority"] in ("urgent", "replacement")
            counts["diagnostics_only_pc"] += findings["priority"] == "diagnostics"
            flagged.append({
                "hostname": row.get("hostname"), "inv_no": row.get("inventory_inv_no"),
                "branch": row.get("branch_name"), "location": row.get("location_name"),
                "snapshot_at": _iso(snapshot),
                **({"database_id": row.get("database_id")} if args.scope == "all" else {}),
                **findings,
            })
        flagged.sort(key=lambda pc: (_REVIEW_ORDER.index(pc["priority"]), _normalize_text(pc["hostname"]),
                                     _normalize_text(pc["inv_no"])))
        items = flagged[args.offset:args.offset + args.limit]
        end = args.offset + len(items)
        totals = {key: counts[key] for key in ("fresh_reports", "replacement_review_pc", "drive_review_pc",
                                              "battery_review_pc", "ram_upgrade_pc", "diagnostics_only_pc")}
        totals.update(visible_pc=len(records), needs_refresh=len(records) - counts["fresh_reports"], flagged_pc=len(flagged))
        return AiToolResult(
            tool_id=self.tool_id, ok=True, database_id=None if args.scope == "all" else database_id,
            data={"generated_at": _iso(now), "branch": args.branch, "totals": totals,
                  "scope": args.scope, "by_database": database_breakdown(records.values(), targets),
                  "items": items, "count": len(items), "offset": args.offset, "has_more": end < len(flagged),
                  "next_offset": end if end < len(flagged) else None},
        )


# ---------------------------------------------------------------- hardware changes


def _token_label(token: str) -> str:
    parts = [part for part in str(token or "").split("|") if part]
    return " ".join(reversed(parts)) if parts else ""


def _change_view(event: dict[str, Any]) -> dict[str, Any]:
    diff = event.get("diff") if isinstance(event.get("diff"), dict) else {}
    changes: dict[str, Any] = {}
    system = diff.get("system") if isinstance(diff.get("system"), dict) else None
    if system:
        before = system.get("before") if isinstance(system.get("before"), dict) else {}
        after = system.get("after") if isinstance(system.get("after"), dict) else {}
        changes["system"] = {
            key: {"before": before.get(key), "after": after.get(key)}
            for key in sorted(set(before) | set(after))
            if before.get(key) != after.get(key)
        }
    for key in ("monitors", "storage"):
        part = diff.get(key) if isinstance(diff.get(key), dict) else None
        if not part:
            continue
        before = set(part.get("before") or [])
        after = set(part.get("after") or [])
        changes[key] = {
            "removed": sorted(_token_label(item) for item in before - after),
            "added": sorted(_token_label(item) for item in after - before),
        }
    return {
        "detected_at": _iso(event.get("detected_at")),
        "hostname": _normalize_text(event.get("hostname")) or None,
        "mac_address": _normalize_text(event.get("mac_address")) or None,
        "change_types": list(event.get("change_types") or []),
        "changes": changes,
    }


class ComputersChangesArgs(BaseModel):
    days: int = Field(default=7, ge=1, le=30)
    hostname: Optional[str] = Field(default=None, max_length=160)
    change_type: Optional[Literal["system", "monitors", "storage"]] = None
    limit: int = Field(default=20, ge=1, le=MAX_ROWS)

    @field_validator("hostname", mode="before")
    @classmethod
    def _normalize(cls, value):
        return _normalize_text(value) or None


class ComputersChangesTool(AiTool):
    tool_id = ITINVENT_TOOL_COMPUTERS_CHANGES
    description = (
        "Hardware changes detected by the HUB inventory agent over the last N days (max 30): CPU/RAM/system serial, "
        "monitors and disks added or removed per computer. Use for 'что поменялось в железе за неделю', "
        "'у кого сняли монитор', 'менялся ли диск на WS-042'."
    )
    input_model = ComputersChangesArgs
    stage = "checking_itinvent"

    def execute(self, *, context: AiToolExecutionContext, args: ComputersChangesArgs) -> AiToolResult:
        from backend.ai_chat.tools.computers import portal_user_model
        from backend.api.v1.inventory import (
            _event_host_key,
            _inventory_event_key_for_host_key,
            _load_changes,
            _software_visibility_records,
        )
        from backend.services.inventory_read import get_inventory_app_store as _get_inventory_app_store, normalize_mac as _normalize_mac

        since_ts = int(time.time()) - int(args.days) * 86400
        try:
            user_model = portal_user_model(context.user_payload)
            db_id_selected = _normalize_text(context.effective_database_id) or None
            with computer_catalogs(user_model, db_id_selected):
                visible_records = _software_visibility_records(
                    current_user=user_model,
                    db_id_selected=db_id_selected,
                    scope="selected",
                )
            if visible_records is None:
                visible_records = {}
                for record in _visible_computer_records(context):
                    host_key = (
                        _normalize_text(record.get("host_key"))
                        or _normalize_mac(record.get("mac_address"))
                        or _normalize_text(record.get("hostname")).lower()
                    )
                    if host_key:
                        visible_records[host_key] = record
            allowed_event_keys = {
                _inventory_event_key_for_host_key(host_key)
                for host_key in visible_records
                if _normalize_text(host_key)
            }
            app_store = _get_inventory_app_store()
            events = (
                app_store.list_change_event_index_rows(since_ts=since_ts)
                if app_store is not None
                else _load_changes(since_ts=since_ts)
            )
        except Exception as exc:
            logger.warning("ai computers.changes failed: %s", type(exc).__name__)
            return AiToolResult(tool_id=self.tool_id, ok=False, error="Данные об изменениях недоступны.")
        rows = []
        for event in events:
            event_key = _event_host_key(_normalize_text(event.get("mac_address")), _normalize_text(event.get("hostname")))
            if event_key not in allowed_event_keys:
                continue
            if args.hostname and _normalize_text(event.get("hostname")).lower() != args.hostname.lower():
                continue
            if args.change_type and args.change_type not in list(event.get("change_types") or []):
                continue
            rows.append(event)
        rows.sort(key=lambda item: -int(float(item.get("detected_at") or 0)))
        page_rows = rows[: args.limit]
        if app_store is not None and page_rows:
            try:
                event_ids = [str(event.get("event_id") or "") for event in page_rows if str(event.get("event_id") or "")]
                hydrated = {
                    str(event.get("event_id") or ""): event
                    for event in app_store.list_change_events(event_ids=event_ids)
                }
                page_rows = [hydrated.get(str(event.get("event_id") or ""), event) for event in page_rows]
            except Exception as exc:
                logger.warning("ai computers.changes hydration failed: %s", type(exc).__name__)
                return AiToolResult(tool_id=self.tool_id, ok=False, error="Данные об изменениях недоступны.")
        items = [_change_view(event) for event in page_rows]
        return AiToolResult(
            tool_id=self.tool_id,
            ok=True,
            data={"days": args.days, "total": len(rows), "count": len(items), "truncated": len(rows) > len(items), "items": items},
        )


# ---------------------------------------------------------------- software


class SoftwareSearchArgs(BaseModel):
    query: str = Field(..., min_length=2, max_length=120, description="Program name or part of it, e.g. AnyDesk, 7-Zip")
    version_below: Optional[str] = Field(default=None, max_length=40, description="Only installs with an older version")
    limit: int = Field(default=30, ge=1, le=MAX_ROWS)

    @field_validator("query", "version_below", mode="before")
    @classmethod
    def _normalize(cls, value):
        return _normalize_text(value) or None


def _version_key(value: str) -> tuple:
    parts = []
    for piece in str(value or "").replace("-", ".").split("."):
        digits = "".join(ch for ch in piece if ch.isdigit())
        parts.append(int(digits) if digits else 0)
    return tuple(parts)


class SoftwareSearchTool(AiTool):
    tool_id = ITINVENT_TOOL_COMPUTERS_SOFTWARE
    description = (
        "Find computers with a program installed (software inventory of the HUB inventory agent): name, version, "
        "publisher, install date, computer and user. Use for 'у кого стоит AnyDesk', 'где старый 7-Zip' "
        "(version_below), 'сколько установок Office'."
    )
    input_model = SoftwareSearchArgs
    stage = "checking_itinvent"

    def execute(self, *, context: AiToolExecutionContext, args: SoftwareSearchArgs) -> AiToolResult:
        from backend.ai_chat.tools.computers import portal_user_model
        from backend.api.v1.inventory import _visible_software_projection

        needle = args.query.lower()
        try:
            user = portal_user_model(context.user_payload)
            selected = _normalize_text(context.effective_database_id) or None
            with computer_catalogs(user, selected):
                hosts, matched_items, _visible = _visible_software_projection(
                    current_user=user, db_id_selected=selected, scope="selected", needle=needle,
                )
        except Exception as exc:
            logger.warning("ai computers.software_search failed: %s", type(exc).__name__)
            return AiToolResult(tool_id=self.tool_id, ok=False, error="Данные о программах недоступны.")
        installs = []
        hosts_with_inventory = sum(1 for host in hosts if host.get("has_software_inventory"))
        for item in matched_items:
            name = _normalize_text(item.get("display_name"))
            version = _normalize_text(item.get("display_version"))
            if args.version_below and _version_key(version) >= _version_key(args.version_below):
                continue
            installs.append(
                {
                    "program": name,
                    "version": version or None,
                    "publisher": _normalize_text(item.get("publisher")) or None,
                    "install_date": _normalize_text(item.get("install_date")) or None,
                    "hostname": _normalize_text(item.get("hostname")) or None,
                    "user_login": _normalize_text(item.get("user_login")) or None,
                    "collected_at": _iso(item.get("collected_at")),
                }
            )
        installs.sort(key=lambda row: (row["program"].lower(), _version_key(row.get("version") or ""), row.get("hostname") or ""))
        return AiToolResult(
            tool_id=self.tool_id,
            ok=True,
            data={
                "query": args.query,
                "computers_checked": len(hosts),
                "computers_with_software_inventory": hosts_with_inventory,
                "total": len(installs),
                "count": min(len(installs), args.limit),
                "truncated": len(installs) > args.limit,
                "items": installs[: args.limit],
            },
        )


# ---------------------------------------------------------------- dismissed with equipment


class DismissedWithEquipmentArgs(BaseModel):
    days: int = Field(default=90, ge=1, le=730, description="Dismissed within the last N days")
    limit: int = Field(default=30, ge=1, le=MAX_ROWS)


class DismissedWithEquipmentTool(AiTool):
    tool_id = ITINVENT_TOOL_AUDIT_DISMISSED
    description = (
        "Audit: employees dismissed in 1C ZUP within the last N days who still have equipment registered in ITinvent "
        "(matched by exact e-mail or exact full name). Namesakes of working employees are flagged as needs_check. "
        "Use for 'кто из уволенных не сдал технику', 'уволенные с техникой за квартал'."
    )
    input_model = DismissedWithEquipmentArgs
    stage = "checking_itinvent"

    def execute(self, *, context: AiToolExecutionContext, args: DismissedWithEquipmentArgs) -> AiToolResult:
        from backend.ai_chat.tools.itinvent import _normalize_equipment_item
        from backend.ai_chat import inventory_queries as queries
        from backend.services.address_book_service import address_book_service, normalize_search_text

        database_id = _normalize_text(context.effective_database_id)
        if not database_id:
            return AiToolResult(tool_id=self.tool_id, ok=False, error="Не выбрана база ITinvent.")
        cutoff = date.today() - timedelta(days=int(args.days))
        try:
            cache = address_book_service.load_cache()
        except Exception as exc:
            logger.warning("ai dismissed directory failed: %s", type(exc).__name__)
            return AiToolResult(tool_id=self.tool_id, ok=False, error="Справочник сотрудников недоступен.")
        active_names = {
            normalize_search_text(item.get("full_name"))
            for item in list(cache.get("items") or [])
            if isinstance(item, dict)
        }
        dismissed = []
        for item in list(cache.get("dismissed_items") or []):
            if not isinstance(item, dict):
                continue
            try:
                dismissed_on = date.fromisoformat(_normalize_text(item.get("dismissal_date"))[:10])
            except ValueError:
                continue
            if dismissed_on >= cutoff:
                dismissed.append((dismissed_on, item))
        dismissed.sort(key=lambda pair: pair[0], reverse=True)

        rows = []
        checked = 0
        for dismissed_on, item in dismissed:
            full_name = " ".join(_normalize_text(item.get("full_name")).split())
            if not full_name:
                continue
            emails = [
                _normalize_text(contact.get("value") if isinstance(contact, dict) else contact).lower()
                for contact in list(item.get("work_emails") or [])
            ]
            emails = [email for email in emails if "@" in email]
            checked += 1
            try:
                owner_nos: set[int] = set()
                match = "name"
                restricted = False
                for email in emails:
                    found = queries.find_owner_nos_by_identity(email=email, db_id=database_id)
                    if found.get("restricted_email"):
                        restricted = True
                        break
                    owner_nos.update(found.get("email") or [])
                if restricted:
                    # The exact identity is outside our scope. Never guess by full name.
                    continue
                if owner_nos:
                    match = "email"
                else:
                    owner_nos.update(
                        queries.find_owner_nos_by_identity(display_name=full_name, db_id=database_id).get("name") or []
                    )
                equipment = []
                for owner_no in sorted(owner_nos):
                    equipment.extend(queries.get_equipment_by_owner(int(owner_no), database_id) or [])
            except Exception as exc:
                logger.warning("ai dismissed equipment failed: %s", type(exc).__name__)
                return AiToolResult(tool_id=self.tool_id, ok=False, error="ITinvent недоступен.")
            if not equipment:
                continue
            namesake_active = normalize_search_text(full_name) in active_names
            rows.append(
                {
                    "full_name": full_name,
                    "dismissal_date": dismissed_on.isoformat(),
                    "department": _normalize_text(item.get("department")) or None,
                    "position": _normalize_text(item.get("position")) or None,
                    "matched_by": match,
                    "needs_check": bool(match == "name" and (namesake_active or len(owner_nos) > 1)),
                    "equipment_count": len(equipment),
                    "equipment": [
                        {
                            key: value
                            for key, value in _normalize_equipment_item(row, database_id=database_id).items()
                            if key in {"inv_no", "type_name", "model_name", "serial_no", "status", "location"}
                        }
                        for row in equipment[:10]
                    ],
                }
            )
        return AiToolResult(
            tool_id=self.tool_id,
            ok=True,
            database_id=database_id,
            data={
                "days": args.days,
                "dismissed_checked": checked,
                "total": len(rows),
                "count": min(len(rows), args.limit),
                "truncated": len(rows) > args.limit,
                "items": rows[: args.limit],
            },
        )


# ---------------------------------------------------------------- mailbox quotas


class MailboxQuotaReportArgs(BaseModel):
    filter: Literal["over_quota", "warning_90", "top"] = Field(
        default="warning_90", description="over_quota=100%+, warning_90=90-99%, top=largest by usage"
    )
    search: Optional[str] = Field(default=None, max_length=200)
    limit: int = Field(default=20, ge=1, le=MAX_ROWS)

    @field_validator("search", mode="before")
    @classmethod
    def _normalize(cls, value):
        return _normalize_text(value) or None


class MailboxQuotaReportTool(AiTool):
    tool_id = OFFICE_TOOL_MAILBOX_QUOTA_REPORT
    description = (
        "Exchange mailbox quota report from the latest snapshot: mailboxes over quota, 90-99% full or the largest "
        "ones, with used/quota/free GB. Use for 'у кого переполнены ящики', 'ящики больше 90%'."
    )
    input_model = MailboxQuotaReportArgs
    stage = "checking_office"

    def execute(self, *, context: AiToolExecutionContext, args: MailboxQuotaReportArgs) -> AiToolResult:
        from backend.services.mailbox_quota_service import mailbox_quota_service

        try:
            snapshot = mailbox_quota_service.get_latest_snapshot()
            if snapshot is None:
                return AiToolResult(tool_id=self.tool_id, ok=False, error="Данные о квотах почтовых ящиков ещё не загружены.")
            page = mailbox_quota_service.list_rows(
                int(snapshot.id),
                search=args.search or "",
                over_quota=args.filter == "over_quota",
                warning_90=args.filter == "warning_90",
                limit=args.limit,
            )
        except Exception as exc:
            logger.warning("ai mailbox quota failed: %s", type(exc).__name__)
            return AiToolResult(tool_id=self.tool_id, ok=False, error="Данные о квотах недоступны.")
        items = [
            {
                "email": row.email,
                "display_name": row.display_name or None,
                "used_gb": _gb(row.used_bytes),
                "quota_gb": _gb(row.quota_bytes),
                "free_gb": _gb(row.free_bytes),
                "used_percent": row.used_percent,
            }
            for row in page.items
        ]
        snapshot_payload = snapshot.model_dump(mode="json") if hasattr(snapshot, "model_dump") else {}
        return AiToolResult(
            tool_id=self.tool_id,
            ok=True,
            data={
                "filter": args.filter,
                "snapshot_at": snapshot_payload.get("collected_at") or snapshot_payload.get("imported_at"),
                "total": int(page.total),
                "count": len(items),
                "truncated": int(page.total) > len(items),
                "items": items,
            },
        )


# ---------------------------------------------------------------- unsigned transfer acts


class ActsPendingArgs(BaseModel):
    mine_only: bool = Field(default=False, description="Only reminders assigned to the asking employee")
    older_than_days: int = Field(default=0, ge=0, le=365, description="Only reminders open longer than N days")
    limit: int = Field(default=20, ge=1, le=MAX_ROWS)


def _age_days(value: Any) -> Optional[int]:
    text = _normalize_text(value)
    if not text:
        return None
    try:
        created = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None
    if created.tzinfo is None:
        created = created.replace(tzinfo=timezone.utc)
    return max(0, (datetime.now(timezone.utc) - created).days)


def _pending_reminders(context, database_id, assignee_user_id):
    from backend.database.equipment_pg_context import equipment_backend

    if not database_id:
        raise PermissionError("Не выбрана доступная база инвентаризации.")
    if equipment_backend() == "sqlserver":
        from backend.services.transfer_act_reminder_service import transfer_act_reminder_service

        return transfer_act_reminder_service.list_open_reminders(
            db_id=database_id, assignee_user_id=assignee_user_id, limit=200,
        )
    from backend.ai_chat.inventory_scope import catalog
    pg = catalog(database_id)
    visible = []
    after = None
    while True:
        rows = pg._rows("""
            SELECT id,details FROM pilot_ops.reminders
            WHERE db_id=:db AND actor=:actor AND details->>'status'='pending'
              AND (CAST(:after AS text) IS NULL OR CAST(id AS text)>:after)
            ORDER BY CAST(id AS text) LIMIT 200
        """, actor=context.user_id, after=after)
        visible.extend(_visible_reminders(pg, rows, assignee_user_id))
        if len(rows) < 200:
            return sorted(visible, key=lambda data: data.get("created_at") or "")
        after = str(rows[-1]["id"])
        context.raise_if_cancelled()


def _visible_reminders(pg, rows, assignee_user_id):
    from backend.utils.inv_no import normalize_inv_no_token

    # Like equipment_pg_followup.reminder, require both the original branches
    # and today's cards. Never disclose a partial group or another actor's act.
    candidates = []
    numbers = set()
    for row in rows:
        data = row["details"]
        if assignee_user_id and data.get("assignee_user_id") != assignee_user_id:
            continue
        required = set()
        if pg.scope is not None:
            if not data.get("branches") or not set(data["branches"]).issubset(pg.scope):
                continue
            groups = data["pending_groups"] + data["completed_groups"]
            required = {normalize_inv_no_token(n, strict_digits=True)
                        for group in groups for n in group["inv_nos"]}
            if not required or None in required:
                continue
            numbers.update(required)
        candidates.append((data, required))
    available = Counter(normalize_inv_no_token(row["inv_no"], strict_digits=True)
                        for row in pg.cards(numbers)) if numbers else {}
    return [data for data, required in candidates if all(available.get(n) == 1 for n in required)]


class ActsPendingTool(AiTool):
    tool_id = ITINVENT_TOOL_ACTS_PENDING
    description = (
        "Equipment transfers whose signed act has not been uploaded yet (open act reminders of the selected ITinvent "
        "database): new owner, previous owners, inventory numbers, responsible IT employee and days open. "
        "Use for 'какие акты не подписаны', 'мои незакрытые акты', 'акты висят больше недели'."
    )
    input_model = ActsPendingArgs
    stage = "checking_itinvent"

    def execute(self, *, context: AiToolExecutionContext, args: ActsPendingArgs) -> AiToolResult:
        from backend.services.user_service import user_service

        database_id = _normalize_text(context.effective_database_id) or None
        assignee_user_id = int(context.user_id or 0) if args.mine_only else None
        if args.mine_only and not assignee_user_id:
            return AiToolResult(tool_id=self.tool_id, ok=False, error="Не удалось определить пользователя портала.")
        try:
            reminders = _pending_reminders(context, database_id, assignee_user_id)
        except Exception as exc:
            context.raise_if_cancelled()
            logger.warning("ai pending reminders unavailable: %s", type(exc).__name__)
            return AiToolResult(tool_id=self.tool_id, ok=False, error="Напоминания об актах недоступны.")

        names: dict[int, Optional[str]] = {}

        def _assignee_name(user_id: int) -> Optional[str]:
            if user_id not in names:
                try:
                    user = user_service.get_by_id(user_id) or {}
                except Exception:
                    user = {}
                names[user_id] = _normalize_text(user.get("full_name") or user.get("username")) or None
            return names[user_id]

        rows = []
        for reminder in reminders:
            groups = list(reminder.get("pending_groups") or [])
            if not groups:
                continue
            age = _age_days(reminder.get("created_at"))
            if args.older_than_days and (age is None or age < args.older_than_days):
                continue
            rows.append(
                {
                    "new_employee": reminder.get("new_employee_name") or None,
                    "responsible": _assignee_name(int(reminder.get("assignee_user_id") or 0)),
                    "created_at": reminder.get("created_at"),
                    "days_open": age,
                    "previous_owners": sorted({group.get("old_employee_name") for group in groups if group.get("old_employee_name")}),
                    "inv_nos": [inv for group in groups for inv in list(group.get("inv_nos") or [])][:20],
                    "equipment_count": sum(int(group.get("equipment_count") or 0) for group in groups),
                }
            )
        return AiToolResult(
            tool_id=self.tool_id,
            ok=True,
            database_id=database_id,
            data={
                "mine_only": args.mine_only,
                "total": len(rows),
                "count": min(len(rows), args.limit),
                "truncated": len(rows) > args.limit,
                "items": rows[: args.limit],
            },
        )


for tool in [ComputersSummaryTool(), ComponentReviewTool(), ComputersChangesTool(), SoftwareSearchTool(),
             DismissedWithEquipmentTool(), MailboxQuotaReportTool(), ActsPendingTool()]:
    ai_tool_registry.register(tool)
