"""Maintenance reports and draft tools for the shared works journals."""
from __future__ import annotations

from collections import Counter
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
    branch: Optional[str] = Field(None, min_length=1, max_length=220, description="Точное название филиала")
    offset: int = Field(0, ge=0, strict=True, description="Смещение по филиалам, в плане чистки — по ПК")


class WorksStatisticsArgs(MaintenanceArgs):
    kind: Literal["pc_cleaning", "pc_cleaning_plan", "battery", "pc_components"]


def _visible_branches(context: AiToolExecutionContext, database_id: str) -> set[str] | None:
    from backend.ai_chat.tools.computers import portal_user_model
    from backend.database import queries
    from backend.services import it_object_branch_scope

    scope = it_object_branch_scope.branch_scope(portal_user_model(context.user_payload), database_id)
    if scope is None:
        return None
    # The journals store names, not IDs. An ambiguous name cannot establish ownership.
    directory = queries.get_all_branches(database_id)
    names = Counter(_normalize_text(row.get("name")).casefold() for row in directory)
    return {
        name for row in it_object_branch_scope.filter_branch_directory(directory, scope)
        if (name := _normalize_text(row.get("name")).casefold()) and names[name] == 1
    }


def _report_rows(manager: WorksManager, kind: str, days: int, database_id: str):
    if kind in ("pc_cleaning", "pc_cleaning_plan"):
        report = manager.get_pc_cleaning_statistics(period_days=days, db_name=database_id)
        fields = ("total_pc", "cleaned_pc", "remaining_pc", "cleanings_period")
        rows = [{"branch": row["branch"], **{key: row[key] for key in fields}} for row in report["branches"]]
    else:
        load = {"battery": manager.get_battery_statistics, "pc_components": manager.get_pc_components_statistics,
                "mfu": manager.get_mfu_statistics}[kind]
        report = load(period_days=days, db_name=database_id, max_recent=0)
        fields = ("total_operations",)
        rows = [{"branch": branch, "total_operations": count}
                for branch, count in report["by_branch_period"].items()]
        if kind == "mfu":
            # All locations, not the bounded recent-events list or the total for all printer parts.
            label = manager._map_component_type_label("cartridge")
            cartridges = Counter()
            for location in report["by_location_period"]:
                cartridges[location["branch"]] += location["by_type"].get(label, 0)
            fields += ("cartridge_replacements",)
            for row in rows:
                row["cartridge_replacements"] = cartridges[row["branch"]]
    return report, fields, rows


def _cleaning_plan(report: dict, branches: set[str], totals: dict) -> list[dict]:
    # Only project rows from the already scoped branch set; never expose the raw stock card.
    pending = [
        {"branch": row["branch"], "inv_no": pc["inv_no"], "model": pc["model_name"],
         "location": pc["location"], "equipment_id": pc["equipment_id"],
         "last_cleaned_at": pc["last_cleaned_at"] or None}
        for row in report["branches"] if row["branch"] in branches
        for pc in row["remaining_pcs"]
    ]
    missing = sum(pc["last_cleaned_at"] is None for pc in pending)
    totals.update(no_cleaning_record=missing, last_cleaned_before_period=len(pending) - missing)
    # Known dates first (oldest to newest); missing dates need verification, not an invented age.
    pending.sort(key=lambda pc: (pc["last_cleaned_at"] or "z", pc["branch"], pc["inv_no"], pc["equipment_id"] or 0))
    return pending


class WorksStatisticsTool(AiTool):
    tool_id = ITINVENT_TOOL_WORKS_STATISTICS
    input_model = WorksStatisticsArgs
    description = (
        "Статистика выполненных работ за последние N суток по филиалам: pc_cleaning — сколько ПК почистили "
        "(cleaned_pc — уникальные ПК текущего инвентаря, cleanings_period — все записи о чистках), "
        "pc_cleaning_plan — отчёт по профилактике и список ПК без чистки за период с последней известной датой, "
        "battery — замены батарей ИБП, pc_components — замены комплектующих ПК. totals — все страницы."
    )

    def execute(self, *, context: AiToolExecutionContext, args: MaintenanceArgs) -> AiToolResult:
        database_id = context.resolve_tool_database_id()
        if not database_id:
            return _database_error(self.tool_id, None)
        allowed = _visible_branches(context, database_id)
        branch = args.branch.casefold() if args.branch else None
        kind = args.kind if isinstance(args, WorksStatisticsArgs) else "mfu"
        context.raise_if_cancelled()
        report, fields, rows = _report_rows(WorksManager(strict_inventory=True), kind, args.period_days, database_id)
        rows = [row for row in rows if (allowed is None or row["branch"].casefold() in allowed)
                and (branch is None or row["branch"].casefold() == branch)]
        if (branch is not None or allowed is not None) and not rows:
            return AiToolResult(tool_id=self.tool_id, ok=False, error="По доступным филиалам нет данных за период.")
        totals = {field: sum(row[field] for row in rows) for field in fields}
        if kind in ("pc_cleaning", "pc_cleaning_plan"):
            total = totals["total_pc"]
            totals["coverage_percent"] = round(totals["cleaned_pc"] / total * 100, 1) if total else 0.0
        plan = kind == "pc_cleaning_plan"
        entries = _cleaning_plan(report, {row["branch"] for row in rows}, totals) if plan else rows
        items = entries[args.offset:args.offset + (10 if plan else 20)]
        next_offset = args.offset + len(items)
        return AiToolResult(
            tool_id=self.tool_id, ok=True, database_id=database_id, sources=[_build_source(database_id)],
            data={"kind": kind, "period_days": report["period_days"], "generated_at": report["generated_at"],
                  "start_date": report["start_date"], "end_date": report["end_date"], "totals": totals,
                  "branch": args.branch, "branch_count": len(rows), "items": items, "count": len(items),
                  "offset": args.offset, "next_offset": next_offset if next_offset < len(entries) else None,
                  "has_more": next_offset < len(entries)},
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
