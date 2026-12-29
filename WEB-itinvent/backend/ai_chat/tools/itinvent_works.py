"""Maintenance reports and draft tools for the shared works journals."""
from __future__ import annotations

from collections import Counter
from datetime import date, datetime, time, timedelta
from typing import Literal, Optional

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from backend.ai_chat.tools.base import AiTool, AiToolResult
from backend.ai_chat.tools.context import (
    AiToolExecutionContext,
    ITINVENT_TOOL_ACTION_BATTERY_REPLACEMENT_DRAFT,
    ITINVENT_TOOL_ACTION_CARTRIDGE_REPLACEMENT_DRAFT,
    ITINVENT_TOOL_ACTION_COMPONENT_REPLACEMENT_DRAFT,
    ITINVENT_TOOL_ACTION_PC_CLEANING_DRAFT,
    ITINVENT_TOOL_WORKS_STATISTICS,
    MFU_TOOL_MAINTENANCE_STATISTICS,
)
from backend.ai_chat.tools.registry import ai_tool_registry
from backend.json_db.works import WorksManager


def _normalize_text(value: object) -> str:
    return str(value or "").strip()


def _build_source(database_id: object) -> dict:
    return {"type": "itinvent", "database_id": _normalize_text(database_id)}


def _resolve_tool_database_id(context: AiToolExecutionContext, args: BaseModel) -> str:
    # Same access check as tools/itinvent.py: the model-supplied database_id is honoured only
    # if the user may use it (non-admin: only the effective database; admin: per multi-db mode).
    requested = getattr(args, "database_id", None)
    return _normalize_text(context.resolve_tool_database_id(requested))


def _database_error(tool_id: str, database_id: object) -> AiToolResult:
    return AiToolResult(
        tool_id=tool_id,
        ok=False,
        database_id=_normalize_text(database_id) or None,
        error="ITinvent database is not resolved. Ask the user which database to use.",
        sources=[_build_source(database_id)],
    )


class MaintenanceArgs(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    period_days: int = Field(90, ge=1, le=3650, strict=True, description="Последние N суток, как в Статистике HUB")
    date_from: date | None = Field(None, description="Начало календарного периода YYYY-MM-DD вместо period_days")
    date_to: date | None = Field(None, description="Последний день включительно по времени портала")
    compare_from: date | None = None
    compare_to: date | None = None
    group_by: Literal["branch", "location", "month", "component", "model"] = "branch"
    branch: Optional[str] = Field(None, min_length=1, max_length=220, description="Точное название филиала")
    scope: Literal["selected", "all"] = Field("selected", description="all: only if explicitly requested across all accessible inventory databases")
    offset: int = Field(0, ge=0, strict=True, description="Смещение по филиалам, в плане чистки — по ПК")

    @field_validator("date_from", "date_to", "compare_from", "compare_to", mode="before")
    @classmethod
    def _calendar_day(cls, value):
        if value is not None and (not isinstance(value, str) or len(value) != 10 or value[4] != "-" or value[7] != "-"):
            raise ValueError("Укажите дату в формате YYYY-MM-DD.")
        return value

    @model_validator(mode="after")
    def _periods(self):
        for first, last in ((self.date_from, self.date_to), (self.compare_from, self.compare_to)):
            if first is None and last is None:
                continue
            if not first or not last or not 0 <= (last - first).days < 3650 or last == date.max or first > date.today():
                raise ValueError("Укажите обе границы периода от 1 до 3650 дней.")
        if self.date_from and "period_days" in self.model_fields_set:
            raise ValueError("Выберите календарный период или последние N суток.")
        if self.compare_from and not self.date_from:
            raise ValueError("Укажите оба календарных периода для сравнения.")
        return self


class WorksStatisticsArgs(MaintenanceArgs):
    kind: Literal["pc_cleaning", "pc_cleaning_plan", "battery", "pc_components"]

    @model_validator(mode="after")
    def _coverage_group(self):
        if self.kind.startswith("pc_cleaning") and self.group_by != "branch":
            raise ValueError("Охват ПК рассчитывается по филиалам; кабинеты доступны в плане чистки.")
        return self


def _visible_branches(context: AiToolExecutionContext, database_id: str) -> set[str] | None:
    from backend.ai_chat.tools.computers import portal_user_model

    return permitted_branches(portal_user_model(context.user_payload), database_id)


def permitted_branches(user, database_id: str) -> set[str] | None:
    from backend.database import queries
    from backend.services import it_object_branch_scope

    from backend.database.equipment_pg_context import current, equipment_backend
    if equipment_backend() == "sqlserver":
        scope = it_object_branch_scope.branch_scope(user, database_id)
        if scope is None:
            return None
        directory = queries.get_all_branches(database_id)
    else:
        # Count collisions across the directory before applying the vetted catalog's scope.
        pg, _ = current()
        if pg.db_id != database_id:
            raise PermissionError("Недоступная база журнала.")
        scope = pg.scope
        if scope is None:
            return None
        directory = pg._rows("SELECT branch_no AS id, branch_name AS name FROM pilot_import.branches WHERE db_id=:db")
    names = Counter(_normalize_text(row.get("name")).casefold() for row in directory)
    return {
        name for row in it_object_branch_scope.filter_branch_directory(directory, scope)
        if (name := _normalize_text(row.get("name")).casefold()) and names[name] == 1
    }


def _report_rows(manager, kind, database_id, args, allowed, now, first, last):
    start = datetime.combine(first, time.min) if first else now - timedelta(days=args.period_days)
    until = min(datetime.combine(last + timedelta(days=1), time.min), now) if last else now
    if start >= until:
        raise ValueError("Период ещё не начался.")
    days = (last - first).days + 1 if first else args.period_days
    meta = {"period_days": days, "generated_at": now.isoformat(), "start_date": start.date().isoformat(),
            "end_date": (last or now.date()).isoformat(), "through": until.isoformat()}
    if kind in ("pc_cleaning", "pc_cleaning_plan"):
        report = manager.get_pc_cleaning_statistics(period_days=days, db_name=database_id,
                                                    start_at=start, until=until, visible_branches=allowed)
        report.update(meta)
        fields = ("total_pc", "cleaned_pc", "remaining_pc", "cleanings_period")
        rows = [{"branch": row["branch"], **{key: row[key] for key in fields}} for row in report["branches"]]
        return report, fields, rows
    if kind == "battery":
        events = manager.get_battery_replacements(db_name=database_id)
    elif kind == "pc_components":
        events = [r for r in manager._get_component_records_from_component_file(database_id)
                  if manager._is_pc_component_record(r)]
    else:
        events = [r for r in manager.get_cartridge_replacements(db_name=database_id)
                  if manager._is_printer_mfu_operation_record(r)]
        events.extend(r for r in manager._get_component_records_from_component_file(database_id)
                      if manager._is_printer_component_record(r))
    fields = ("total_operations", "cartridge_replacements") if kind == "mfu" else ("total_operations",)
    groups = {}
    branches = set()
    for event in events:
        branch = manager._normalize_branch_name(event.get("branch"))
        if allowed is not None and branch.casefold() not in allowed:
            continue
        at = manager._parse_timestamp(event.get("timestamp"))
        if not at or not start <= at < until:
            continue
        branches.add(branch)
        component = _normalize_text(event.get("component_type")).lower() or ("cartridge" if kind == "mfu" else kind)
        key = {"branch": branch, "month": at.strftime("%Y-%m"), "component": component,
               "location": manager._normalize_location_name(event.get("location")),
               "model": _normalize_text(event.get("printer_model") or event.get("model_name")) or "Не указано"}[args.group_by]
        group = (branch if args.group_by == "location" else "", key)
        row = groups.setdefault(group, {args.group_by: key, **dict.fromkeys(fields, 0)})
        if args.group_by == "location":
            row["branch"] = branch
        row["total_operations"] += 1
        if kind == "mfu" and component == "cartridge":
            row["cartridge_replacements"] += 1
    meta["branch_count"] = len(branches)
    return meta, fields, [groups[key] for key in sorted(groups)]


def _cleaning_plan(report: dict, branches: set, totals: dict) -> list[dict]:
    # Only project rows from the already scoped branch set; never expose the raw stock card.
    # Branch names repeat across databases: the composite key keeps each database's
    # rows in its own group instead of merging them into one phantom branch.
    pending = [
        {**({"database_id": row["database_id"]} if row.get("database_id") else {}),
         "branch": row["branch"], "inv_no": pc["inv_no"], "model": pc["model_name"],
         "location": pc["location"], "equipment_id": pc["equipment_id"],
         "last_cleaned_at": pc["last_cleaned_at"] or None}
        for row in report["branches"] if (row.get("database_id"), row["branch"]) in branches
        for pc in row["remaining_pcs"]
    ]
    missing = sum(pc["last_cleaned_at"] is None for pc in pending)
    totals.update(no_cleaning_record=missing, last_cleaned_before_period=len(pending) - missing)
    # Known dates first (oldest to newest); missing dates need verification, not an invented age.
    pending.sort(key=lambda pc: (pc["last_cleaned_at"] or "z", pc.get("database_id") or "", pc["branch"], pc["inv_no"], pc["equipment_id"] or 0))
    return pending


class WorksStatisticsTool(AiTool):
    tool_id = ITINVENT_TOOL_WORKS_STATISTICS
    input_model = WorksStatisticsArgs
    description = (
        "Статистика работ за N суток или date_from/date_to, сравнение compare_from/compare_to. "
        "Для замен: group_by=month, location, component, model или branch. pc_cleaning — сколько ПК почистили "
        "(cleaned_pc — уникальные ПК текущего инвентаря, cleanings_period — все записи о чистках), "
        "pc_cleaning_plan — отчёт по профилактике и список ПК без чистки за период с последней известной датой, "
        "battery — замены батарей ИБП, pc_components — замены комплектующих ПК. totals — все страницы."
    )

    def execute(self, *, context: AiToolExecutionContext, args: MaintenanceArgs) -> AiToolResult:
        from backend.ai_chat.report_scope import ReportUnavailable, report_databases, work_period
        from backend.ai_chat.tools.computers import portal_user_model

        database_id = context.resolve_tool_database_id()
        if not database_id:
            return _database_error(self.tool_id, None)
        if args.scope == "all" and context.bot_id != "hub-assistant-mcp":
            return AiToolResult(tool_id=self.tool_id, ok=False, error="Сводка по всем базам недоступна в этом контексте.")
        user = portal_user_model(context.user_payload)
        try:
            targets = report_databases(user, database_id, args.scope)
        except PermissionError:
            return AiToolResult(tool_id=self.tool_id, ok=False, error="Нет доступа к полной статистике по всем базам инвентаризации.")
        kind = args.kind if isinstance(args, WorksStatisticsArgs) else "mfu"
        context.raise_if_cancelled()
        from backend.database.equipment_pg_context import equipment_backend
        manager = WorksManager(strict_inventory=True) if equipment_backend() == "sqlserver" else None
        now = datetime.now()

        def period(first, last):
            return work_period(manager, kind, targets, user, args, now, first, last, context.raise_if_cancelled)

        try:
            report, rows, totals = period(args.date_from, args.date_to)
            comparison = {}
            prior_rows = []
            if args.compare_from:
                context.raise_if_cancelled()
                previous, prior_rows, prior = period(args.compare_from, args.compare_to)
                comparison = {"comparison": {"start_date": previous["start_date"], "end_date": previous["end_date"],
                                             "through": previous["through"], "totals": prior,
                                             "delta": {key: round(totals[key] - value, 1) for key, value in prior.items()}}}
        except ReportUnavailable as exc:
            # An all-scope read that cannot cover every database is refused whole:
            # a silently narrowed answer is never a substitute for the full one.
            return AiToolResult(tool_id=self.tool_id, ok=False, error=str(exc))
        if report["restricted"] and not rows and not prior_rows:
            return AiToolResult(tool_id=self.tool_id, ok=False, error="По доступным филиалам нет данных за период.")
        plan = kind == "pc_cleaning_plan"
        entries = _cleaning_plan(report, {(row.get("database_id"), row["branch"]) for row in rows}, totals) if plan else rows
        items = entries[args.offset:args.offset + (10 if plan else 20)]
        next_offset = args.offset + len(items)
        downloads = {}
        if (context.bot_id == "hub-assistant-mcp" and kind in ("pc_cleaning", "pc_cleaning_plan")
                and not args.date_from and not comparison):
            # Only the plain last-N-days view maps exactly onto the standalone
            # report endpoint — never substitute a calendar or comparison period.
            from backend.ai_chat.report_bundle import report_download_links

            params = {"period_days": report["period_days"]}
            if args.branch:
                params["branch"] = args.branch
            if args.scope == "all":
                params["scope"] = "all"
            downloads = {"report_downloads": report_download_links([("cleaning.xlsx", params)])}
        data = {"kind": kind, "period_days": report["period_days"], "generated_at": report["generated_at"],
                "start_date": report["start_date"], "end_date": report["end_date"], "totals": totals,
                "branch": args.branch, "branch_count": report.get("branch_count", len(rows)),
                "through": report["through"], "group_by": args.group_by, "scope": args.scope,
                **comparison, **downloads, "items": items, "count": len(items),
                "offset": args.offset, "next_offset": next_offset if next_offset < len(entries) else None,
                "has_more": next_offset < len(entries)}
        if args.scope == "all":
            data["by_database"] = report.get("by_database", [])
        return AiToolResult(
            tool_id=self.tool_id, ok=True, database_id=None if args.scope == "all" else database_id,
            sources=[_build_source(db) for db in targets],
            data=data,
        )


class MfuMaintenanceStatisticsTool(WorksStatisticsTool):
    tool_id = MFU_TOOL_MAINTENANCE_STATISTICS
    input_model = MaintenanceArgs
    description = (
        "Статистика обслуживания МФУ и принтеров по филиалам за последние N суток. "
        "Сколько заменили картриджей — totals.cartridge_replacements, не total_operations "
        "(все работы, включая печки и барабаны). Не остаток тонера. Итоги по всем страницам."
    )


class WorksDraftArgs(BaseModel):
    model_config = ConfigDict(
        json_schema_extra={"anyOf": [{"required": ["inv_no"]}, {"required": ["serial_number"]}]}
    )

    inv_no: Optional[str] = Field(default=None, max_length=120)
    serial_number: Optional[str] = Field(default=None, max_length=200)
    comment: Optional[str] = Field(default=None, max_length=1000)
    database_id: Optional[str] = Field(default=None, max_length=128)

    @field_validator("inv_no", "serial_number", "comment", "database_id", mode="before")
    @classmethod
    def _normalize(cls, value):
        text = _normalize_text(value)
        return text or None

    @model_validator(mode="after")
    def _require_identifier(self):
        if not self.inv_no and not self.serial_number:
            raise ValueError("inv_no or serial_number is required")
        return self


class CartridgeReplacementDraftArgs(WorksDraftArgs):
    cartridge_color: Optional[str] = Field(default=None, max_length=60)
    component_type: Optional[str] = Field(default=None, max_length=120)
    component_color: Optional[str] = Field(default=None, max_length=60)
    cartridge_model: Optional[str] = Field(default=None, max_length=200)

    @field_validator("cartridge_color", "component_type", "component_color", "cartridge_model", mode="before")
    @classmethod
    def _normalize(cls, value):
        text = _normalize_text(value)
        return text or None


class ComponentReplacementDraftArgs(WorksDraftArgs):
    component_type: str = Field(..., min_length=1, max_length=120)
    component_model: Optional[str] = Field(default=None, max_length=200)
    component_name: Optional[str] = Field(default=None, max_length=200)

    @field_validator("component_type", "component_model", "component_name", mode="before")
    @classmethod
    def _normalize(cls, value):
        text = _normalize_text(value)
        return text or None


class BatteryReplacementDraftArgs(WorksDraftArgs):
    pass


class PcCleaningDraftArgs(WorksDraftArgs):
    pass


class _WorksDraftToolBase(AiTool):
    stage = "checking_itinvent"
    works_action_type: str = ""

    def execute(self, *, context: AiToolExecutionContext, args: WorksDraftArgs) -> AiToolResult:
        database_id = _resolve_tool_database_id(context, args)
        if not database_id:
            return _database_error(self.tool_id, getattr(args, "database_id", None))
        try:
            from backend.ai_chat.action_cards import build_works_draft

            card = build_works_draft(
                action_type=self.works_action_type,
                equipment_matches=getattr(context.draft_policy, "equipment_matches", None),
                conversation_id=context.conversation_id,
                run_id=context.run_id,
                requester_user_id=int(context.user_id),
                database_id=database_id,
                payload=args.model_dump(),
            )
            return AiToolResult(
                tool_id=self.tool_id,
                ok=True,
                database_id=database_id,
                data={"action_card": card, "requires_confirmation": True},
                sources=[_build_source(database_id)],
            )
        except Exception as exc:
            return AiToolResult(
                tool_id=self.tool_id,
                ok=False,
                database_id=database_id,
                error=str(exc),
                sources=[_build_source(database_id)],
            )


class CartridgeReplacementDraftTool(_WorksDraftToolBase):
    tool_id = ITINVENT_TOOL_ACTION_CARTRIDGE_REPLACEMENT_DRAFT
    description = (
        "Create a pending action card to record a cartridge/toner replacement on a printer or MFU. "
        "Does not write anything until the user confirms the card."
    )
    input_model = CartridgeReplacementDraftArgs
    works_action_type = "itinvent.works.cartridge"


class BatteryReplacementDraftTool(_WorksDraftToolBase):
    tool_id = ITINVENT_TOOL_ACTION_BATTERY_REPLACEMENT_DRAFT
    description = (
        "Create a pending action card to record a motherboard battery replacement on equipment. "
        "Does not write anything until the user confirms the card."
    )
    input_model = BatteryReplacementDraftArgs
    works_action_type = "itinvent.works.battery"


class ComponentReplacementDraftTool(_WorksDraftToolBase):
    tool_id = ITINVENT_TOOL_ACTION_COMPONENT_REPLACEMENT_DRAFT
    description = (
        "Create a pending action card to record a component replacement (fuser, drum, roller, PC part). "
        "Does not write anything until the user confirms the card."
    )
    input_model = ComponentReplacementDraftArgs
    works_action_type = "itinvent.works.component"


class PcCleaningDraftTool(_WorksDraftToolBase):
    tool_id = ITINVENT_TOOL_ACTION_PC_CLEANING_DRAFT
    description = (
        "Create a pending action card to record a PC/workstation cleaning. "
        "Does not write anything until the user confirms the card."
    )
    input_model = PcCleaningDraftArgs
    works_action_type = "itinvent.works.pc_cleaning"


for tool in [
    WorksStatisticsTool(),
    MfuMaintenanceStatisticsTool(),
    CartridgeReplacementDraftTool(),
    BatteryReplacementDraftTool(),
    ComponentReplacementDraftTool(),
    PcCleaningDraftTool(),
]:
    ai_tool_registry.register(tool)
