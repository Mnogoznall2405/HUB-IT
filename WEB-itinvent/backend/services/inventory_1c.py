"""Inventory uses the catalog + branch identity, never an owner name or warehouse label."""
from __future__ import annotations

import asyncio
import logging
import re
from contextvars import ContextVar

logger = logging.getLogger(__name__)

# Bound only while matching equipment from one inventory source.
comparison_source = ContextVar("inventory_comparison_source", default=None)

BSBF_BRANCHES = {"OBJ-ITINVENT": (10, 25, 29, 33, 39, 40)}


def bsbf_part_no(value):
    """Strip trailing Inventory markers only on the Hub side of 3.0 lookups."""
    return re.sub(r"[+\s]+$", "", str(value or "").strip())


def migrated_branches(db_id):
    return BSBF_BRANCHES.get(str(db_id or "").strip().upper(), ())


def inventory_source(db_id, branch_no):
    return "bsbf" if int(branch_no or 0) in migrated_branches(db_id) else "buh20"


def summary_key(db_id):
    from backend.database.equipment_pg_context import current

    key = str(db_id or "default").casefold()
    branches = migrated_branches(db_id)
    if branches:
        key += "-bsbf-serial-v2-" + "-".join(map(str, branches))
    binding = current()
    if binding and binding[0].scope is not None:
        from hashlib import sha256

        scope = ",".join(map(str, sorted(binding[0].scope)))
        key += "-scope-" + sha256(scope.encode()).hexdigest()[:20]
    return key


async def split_summary(legacy, db_id, owners, counts):
    from backend.database.equipment_pg_context import current
    from backend.services.warehouse_1c_bsbf import bsbf_service

    binding = current()
    restricted = binding is not None and binding[0].scope is not None

    groups = {"buh20": [], "bsbf": []}
    owners_by_source = {"buh20": set(), "bsbf": set()}
    for row in counts:
        base = inventory_source(db_id, row.get("branch_no", row.get("BRANCH_NO")))
        groups[base].append(row)
        owners_by_source[base].add(int(row.get("owner_no") or row.get("OWNER_NO") or 0))

    def number(row):
        return int(row.get("owner_no") or row.get("OWNER_NO") or 0)

    async def build(service):
        base = service.source_base
        ids = owners_by_source[base]
        subset = [row for row in owners if number(row) in ids or (
            not restricted and base == "buh20" and number(row) not in owners_by_source["bsbf"])]
        if not subset:
            return [], None
        try:
            if base == "bsbf":
                if any("cards" in row for row in groups[base]):
                    from backend.services.inventory_1c_serial import compare_projects

                    return await compare_projects(service, subset, groups[base])
                await service.ensure_warehouses()
            result = await service._compare_inventory_rows(subset, groups[base])
            return result["items"], result["meta"]
        except Exception as exc:
            logger.warning("Inventory comparison unavailable source=%s error_type=%s", base, type(exc).__name__)
            return [{"owner_no": number(o), "employee_name": o.get("owner_display_name") or o.get("OWNER_DISPLAY_NAME"),
                     "status": "unknown", "counts": {}, "part_status": {}, "part_quantities": {}}
                    for o in subset if number(o) in ids], {"status": "unavailable"}

    results = await asyncio.gather(build(legacy), build(bsbf_service))
    by_owner = {}
    metadata = {}
    for base, (rows, meta) in zip(groups, results):
        if meta is None:
            continue
        metadata[base] = meta
        for row in rows:
            by_owner.setdefault(row["owner_no"], {})[base] = dict(row, source_base=base)
    items = []
    for owner_no, variants in by_owner.items():
        first = next(iter(variants.values()))
        if len(variants) == 1:
            item = first
        else:
            # There is no meaningful single badge for this owner without a branch.
            item = {"owner_no": owner_no, "employee_name": first["employee_name"],
                    "status": "unknown", "by_source": variants, "part_status": {}, "counts": {}}
        items.append(dict(item, bsbf_branches=migrated_branches(db_id)))
    good = [m for m in metadata.values() if m.get("status") == "ok"]
    from backend.services.warehouse_1c_service import utc_now_iso

    return {"items": items, "meta": {
        "status": "ok" if good or not metadata else "incomplete",
        "balances_status": "ok" if good or not metadata else "incomplete",
        "as_of": min((m["as_of"] for m in good if m.get("as_of")), default=utc_now_iso()),
        "sources": metadata, "owners_count": len(items),
        "partial": len(good) != len(metadata) or any(m.get("partial") for m in good),
    }}
