"""Inventory reporting follows portal visibility, independently of the active tab."""
from __future__ import annotations

from collections import Counter
from contextlib import contextmanager, nullcontext

from fastapi import HTTPException

from backend.api.deps import ensure_user_permission
from backend.services.authorization_service import PERM_COMPUTERS_READ_ALL


class ReportUnavailable(ValueError):
    """One database of an all-scope report could not be read — never a silent partial."""


@contextmanager
def computer_catalogs(user, selected, scope="selected"):
    """Keep nested portal inventory lookups inside the approved report catalogs."""
    from backend.database.equipment_pg_context import bind_report_catalogs, equipment_backend

    if equipment_backend() == "sqlserver":
        yield
        return
    from backend.ai_chat import inventory_scope

    targets = report_databases(user, selected, scope)
    if scope == "selected":
        with inventory_scope.bound(selected):
            yield
        return
    catalogs = {db: inventory_scope.catalog(db, report=True) for db in targets}
    with bind_report_catalogs(catalogs, user):
        yield


def report_databases(user, selected: str, scope: str) -> tuple[str, ...]:
    from backend.ai_chat.tools import context as tool_context

    if scope == "selected" and selected:
        return (selected,)
    if scope != "all":
        raise ValueError("Не выбрана база инвентаризации.")
    from backend.api.v1.inventory import _get_accessible_db_ids

    if not getattr(user, "is_active", False):
        raise PermissionError("Доступ к инвентаризации закрыт.")
    try:
        ensure_user_permission(user, PERM_COMPUTERS_READ_ALL)
    except HTTPException as exc:
        raise PermissionError("Нет права на просмотр всех баз инвентаризации.") from exc
    targets = sorted(set(_get_accessible_db_ids(user)) & tool_context.get_available_database_ids())
    if not targets or selected not in targets:
        raise PermissionError("Нет доступа к указанной области инвентаризации.")
    return tuple(targets)


def database_breakdown(rows, targets):
    counts = Counter(row.get("database_id") or "" for row in rows)
    return [{"database_id": db, "visible_pc": counts[db]} for db in targets] + (
        [{"database_id": None, "visible_pc": counts[""]}] if counts[""] else []
    )


def work_period(manager, kind, targets, user, args, now, first, last, checkpoint):
    from backend.ai_chat import inventory_scope
    from backend.ai_chat.tools import context as tool_context
    from backend.ai_chat.tools.itinvent_works import _report_rows, permitted_branches
    from backend.database.equipment_pg_context import equipment_backend

    if not targets:
        raise ValueError("Не выбрана база инвентаризации.")
    rows, branches, per_db = [], [], []
    branch_count = 0
    for db in targets:
        checkpoint()
        try:
            journal = (nullcontext(manager) if equipment_backend() == "sqlserver" else
                       inventory_scope.works_manager(db, report=args.scope == "all"))
            with journal as scoped_manager:
                allowed = permitted_branches(user, db)
                if args.branch:
                    requested = {args.branch.casefold()}
                    allowed = requested if allowed is None else allowed & requested
                report, fields, groups = _report_rows(scoped_manager, kind, db, args, allowed, now, first, last)
        except (tool_context.AiToolCancelledError, PermissionError):
            raise
        except Exception:
            if args.scope == "selected":
                raise
            raise ReportUnavailable(f"Нет полной статистики: не удалось получить данные из базы {db}.") from None
        by_db = args.scope == "all"
        branch_count += report.get("branch_count", len(groups))
        rows.extend(({**row, "database_id": db} if by_db else row) for row in groups)
        branches.extend(({**row, "database_id": db} if by_db else row) for row in report.get("branches", []))
        per_db.append({"database_id": db, **{key: sum(row[key] for row in groups) for key in fields}})
    # All periods share a single anchor; aggregate before pagination and never
    # average percentages of differently sized databases.
    totals = {key: sum(item[key] for item in per_db) for key in fields}
    if "total_pc" in totals:
        for item in [totals, *per_db]:
            n = item["total_pc"]
            item["coverage_percent"] = round(item["cleaned_pc"] * 100 / n, 1) if n else 0.0
    meta = {key: report[key] for key in ("period_days", "generated_at", "start_date", "end_date", "through")}
    return {**meta, "branches": branches, "branch_count": branch_count, "by_database": per_db,
            "restricted": args.scope == "all" or allowed is not None}, rows, totals


def combine_cleaning_reports(reports: dict) -> dict:
    # Match inventory to its own journal BEFORE combining. Inventory numbers,
    # equipment IDs and branch names need not be unique across databases.
    if not reports:
        raise ValueError("Нет доступных отчётов по профилактике.")
    first = next(iter(reports.values()))
    totals = {key: sum(report["totals"][key] for report in reports.values())
              for key in ("total_pc", "cleaned_pc", "remaining_pc", "cleanings_period")}
    totals["coverage_percent"] = (
        round(100 * totals["cleaned_pc"] / totals["total_pc"], 1) if totals["total_pc"] else 0.0
    )
    return {
        **{key: first[key] for key in ("generated_at", "period_days", "start_date", "end_date")},
        "totals": totals,
        **{key: [dict(row, database_id=db) for db, report in reports.items() for row in report[key]]
           for key in ("branches", "inventory")},
    }
