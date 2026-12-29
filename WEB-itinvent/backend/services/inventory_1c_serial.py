"""One-to-one serials across a project, then residual quantities on employee warehouses."""
from __future__ import annotations

import asyncio
from collections import Counter, defaultdict
import logging
import math

from backend.database.queries import _is_not_in_1c_hub_part_no, _is_usable_hub_part_no, _normalize_hub_part_no_text
from backend.services.inventory_1c import bsbf_part_no
from backend.services.warehouse_1c_service import EMPLOYEE_WAREHOUSE_MATCH_LIMIT, utc_now_iso

logger = logging.getLogger(__name__)

# Warehouse group codes in bsbf, including their descendants. The initial С is Cyrillic.
PROJECT_ROOTS = {
    10: ("С00005795",),
    25: ("С00005336", "С00005337", "С00005338", "С00005339", "С00005342", "С00004791"),
    29: ("С00004777",),
    33: ("С00005797",),
    39: ("С00004771", "С00004772", "С00004773"),
    40: ("С00006645",),
}
_PLACEHOLDERS = {"", "0", "-", "—", "Б/Н", "НЕТ", "Б/С", "БЕЗ НОМЕРА", "БН", "Н/Д", "N/A",
                 "Б/СН", "Б/Н.", "Б/С/Н", "NONE", "UNKNOWN", "НЕ УКАЗАН", "НЕТ СЕРИЙНОГО НОМЕРА",
                 "DEFAULT STRING", "TO BE FILLED BY O.E.M."}


def _serial(value):
    key = str(value or "").strip().upper()
    return "" if key in _PLACEHOLDERS else key


def _compare_project(service, branch, names, buckets, balances, directory):
    cards = defaultdict(list)
    by_serial = defaultdict(list)
    for bucket in buckets:
        if len(bucket["cards"]) != bucket["item_count"]:
            raise ValueError("Incomplete inventory card list")
        code = bsbf_part_no(bucket["part_no"])
        for card in bucket["cards"]:
            entry = {"id": str(card["id"]), "serial": _serial(card["serial"]),
                     "raw_serial": str(card["serial"] or "").strip().upper(),
                     "part_no": str(bucket["part_no"] or "").strip(),
                     "key": _normalize_hub_part_no_text(code) if _is_usable_hub_part_no(code) else ""}
            # Unassigned cards reserve their serial but have no employee summary.
            if (bucket["owner_no"] or 0) > 0 and bucket["owner_no"] in names:
                cards[bucket["owner_no"]].append(entry)
            if entry["serial"]:
                by_serial[entry["serial"]].append(entry)

    warehouses = {w["ref"]: w for w in directory}
    stock = defaultdict(list)
    serial_stock = defaultdict(list)
    for row in balances:
        qty = float(row["qty_balance"])
        if not math.isfinite(qty) or qty <= 0 or not row["warehouse_ref"]:
            raise ValueError("Invalid project balance")
        ref = row["warehouse_ref"]
        warehouses[ref] = {"ref": ref, "name": row["warehouse_name"]}
        unit = dict(row, serial=_serial(row["series_number"]), qty=qty,
                    key=_normalize_hub_part_no_text(row["nomenclature_code"]))
        stock[ref].append(unit)
        if unit["serial"]:
            serial_stock[unit["serial"]].append(unit)

    refs = {}
    for owner in cards:
        match = service._match_employee_warehouse_entries(names.get(owner, ""), list(warehouses.values()))
        candidates = match.get("candidates") or []
        if match.get("warehouse"):
            candidates = [match["warehouse"]]
        refs[owner] = {w["ref"] for w in candidates} if len(candidates) < EMPLOYEE_WAREHOUSE_MATCH_LIMIT else set()
    claims = Counter(ref for owned in refs.values() for ref in owned)

    # Reserve every serial claimed anywhere in the branch BEFORE evaluating any code.
    # A duplicate or a non-unit balance cannot be reassigned to a different card.
    def blocked(unit):
        sn = unit["serial"]
        return bool(sn and (sn in by_serial or len(serial_stock[sn]) != 1 or unit["qty"] != 1))

    results = []
    for owner, items in cards.items():
        owned = {ref for ref in refs[owner] if claims[ref] == 1}
        local = [r for ref in owned for r in stock[ref]]
        by_code = defaultdict(list)
        remaining = defaultdict(list)
        verdicts = {}
        for unit in local:
            if unit["key"] and not blocked(unit):
                by_code[unit["key"]].append(unit)
        for card in items:
            sn = card["serial"]
            verdict = {"serial": card["raw_serial"], "part_no": card["part_no"], "status": "unknown"}
            verdicts[card["id"]] = verdict
            hits = serial_stock.get(sn, [])
            if sn and (len(by_serial[sn]) > 1 or len(hits) > 1 or (hits and hits[0]["qty"] != 1)):
                verdict.update(status="diff", reason="duplicate")
            elif hits:
                hit = hits[0]
                verdict.update(status="match", method="serial", code_1c=hit["nomenclature_code"],
                               code_changed=bool(card["key"] and card["key"] != hit["key"]),
                               warehouse_name=hit["warehouse_name"], warehouse_ref=hit["warehouse_ref"],
                               owner_match=hit["warehouse_ref"] in owned)
            elif card["key"]:
                remaining[card["key"]].append(card)
            elif sn:
                verdict.update(status="only_hub", reason="serial_missing")

        quantities = {}
        part_status = {}
        for key, group in remaining.items():
            available = by_code[key]
            qty = sum(r["qty"] for r in available)
            unnamed = sum(r["qty"] for r in available if not r["serial"])
            numbered = sum(bool(c["serial"]) for c in group)
            conflict = numbered > unnamed and qty > unnamed
            quantities[key] = {"hub_count": len(group), "qty_1c": qty}
            status = "match" if qty == len(group) and not conflict else "diff"
            if not qty:
                status = "only_hub" if owned else "no_warehouse"
            part_status[key] = status
            for card in group:
                verdict = verdicts[card["id"]]
                verdict.update(method="code", status=status, **quantities[key])
                if conflict and card["serial"]:
                    verdict["reason"] = "serial_conflict"

        counts = Counter(v["status"] for v in verdicts.values())
        counts["hub_items"] = len(items)
        counts["no_part"] = sum(not c["key"] and not _is_not_in_1c_hub_part_no(c["part_no"])
                                and verdicts[c["id"]]["status"] != "match" for c in items)
        counts["not_in_1c"] = sum(_is_not_in_1c_hub_part_no(c["part_no"]) for c in items)
        local_serials = {card["serial"] for card in items}
        balance_results = []
        for unit in local:
            sn = unit["serial"]
            if blocked(unit):
                matched = len(by_serial.get(sn, [])) == len(serial_stock[sn]) == 1 and unit["qty"] == 1
                row_status = "match" if matched else "diff"
                if not matched and sn not in local_serials:
                    counts["diff"] += 1
            else:
                row_status = part_status.get(unit["key"], "only_1c")
            balance_results.append({
                "warehouse_ref": unit["warehouse_ref"], "code": unit["key"],
                "serial": str(unit["series_number"] or "").strip().upper(),
                "qty": unit["qty"], "status": row_status,
            })
        counts["only_1c"] = sum(key not in remaining for key in by_code)
        status = next((s for s in ("diff", "only_hub", "no_warehouse", "unknown", "only_1c")
                       if counts[s]), "match")
        results.append({
            "owner_no": owner, "employee_name": names.get(owner, ""), "branch_no": branch,
            "source_base": "bsbf", "status": status, "counts": dict(counts),
            "item_results": verdicts, "part_quantities": quantities, "part_status": part_status,
            "warehouse_name": "; ".join(warehouses[r]["name"] for r in sorted(owned)),
            "warehouse_count": len(owned),
            "balance_results": balance_results,
            "warehouse_refs": sorted(owned),
        })
    return results


async def compare_projects(service, owners, buckets):
    names = {int(o.get("owner_no") or o.get("OWNER_NO")):
             o.get("owner_display_name") or o.get("OWNER_DISPLAY_NAME") or "" for o in owners}
    grouped = defaultdict(list)
    for row in buckets:
        grouped[row["branch_no"]].append(row)

    async def compare(branch):
        try:
            requested = (bsbf_part_no(r["part_no"]) for r in grouped[branch] if (r["owner_no"] or 0) > 0)
            codes = sorted({code for code in requested if _is_usable_hub_part_no(code)})
            directory = await service.project_warehouses(branch)
            balances = await service.project_balances(branch, codes)
            return await asyncio.to_thread(_compare_project, service, branch, names, grouped[branch], balances, directory)
        except Exception as exc:
            logger.warning("Inventory project unavailable branch=%s error_type=%s", branch, type(exc).__name__)
            return None

    per_owner = defaultdict(dict)
    failed = []
    # The isolated COM worker serves one request at a time. Avoid filling its queue.
    for branch in sorted(grouped):
        rows = await compare(branch)
        if rows is None:
            failed.append(branch)
            rows = [{"owner_no": no, "branch_no": branch, "employee_name": names.get(no, ""),
                     "source_base": "bsbf", "status": "unknown", "item_results": {}}
                    for no in {r["owner_no"] for r in grouped[branch]} if no in names]
        for row in rows:
            per_owner[row["owner_no"]][str(branch)] = row
    items = [next(iter(variants.values())) if len(variants) == 1 else
             {"owner_no": owner, "employee_name": names.get(owner, ""), "status": "unknown",
              "by_branch": variants}
             for owner, variants in per_owner.items()]
    return items, {"status": "ok" if len(failed) < len(grouped) else "unavailable",
                   "partial": bool(failed), "unavailable_branches": failed, "as_of": utc_now_iso()}
