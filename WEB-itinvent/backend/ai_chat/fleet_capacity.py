"""Capacity estimates for logical volumes, never a physical drive purchase order."""
from __future__ import annotations

import re
from decimal import ROUND_CEILING, Decimal

from backend.services import inventory_health as health


RESERVE = Decimal("0.20")
CAPACITY_RULE = (
    "Ориентир: 20% свободного места на каждом логическом томе. Освободить место ИЛИ расширить том "
    "при текущем объёме данных. Расширение округлено вверх до целого ГиБ, это не заявка на закупку. "
    "Итоги только по измеренным томам свежих отчётов. 1 ГиБ = 1024³ байт."
)


def volume_usage(host: dict, *, fresh: bool) -> list[dict]:
    skipped = health._block(health._block(host.get("last_full_collection")).get("collector_skipped"))
    if "logical_disks" in skipped:
        return []
    volumes = {}
    for disk in health._rows(host.get("logical_disks")):
        device = str(disk.get("device") or disk.get("mountpoint") or "").strip().rstrip("\\/").upper()
        if not device or device.startswith(("\\\\", "//")):
            continue
        total = health._number(disk.get("total_gb", disk.get("size_gb")))
        free = health._number(disk.get("free_gb"))
        if not total or free is None or free > total:
            continue
        # The agent rounds total and free independently; use their difference so
        # the balance always reconciles. A conflicting duplicate is not a second disk.
        pair = (Decimal(str(total)), Decimal(str(free)))
        if device in volumes and volumes[device] != pair:
            volumes[device] = None
        else:
            volumes[device] = pair

    result = []
    for device, pair in volumes.items():
        if pair is None:
            continue
        total, free = pair
        used = total - free
        gap = max(Decimal(0), total * RESERVE - free)
        # New free space must cover the reserve on the *expanded* capacity.
        expand = (gap / (1 - RESERVE)).to_integral_value(rounding=ROUND_CEILING)
        label = device if re.fullmatch("[A-Z]:", device) else f"Том {len(result) + 1}"
        result.append({
            "volume": label, "total_gb": float(total), "used_gb": float(used), "free_gb": float(free),
            "used_pct": round(float(used * 100 / total), 2),
            "cleanup_gb": float(gap.quantize(Decimal("0.01"), rounding=ROUND_CEILING)) if fresh else None,
            "expand_gb": int(expand) if fresh else None,
        })
    return result


def capacity_totals(rows: list[dict]) -> dict:
    measured = [pc for pc in rows if pc["status"] == "fresh" and pc["volumes"]]
    volumes = [v for pc in measured for v in pc["volumes"]]
    return {
        "measured_pc": len(measured), "unassessed_pc": len(rows) - len(measured),
        "volume_count": len(volumes),
        "below_reserve_pc": sum(any(v["expand_gb"] for v in pc["volumes"]) for pc in measured),
        "below_reserve_volumes": sum(v["expand_gb"] > 0 for v in volumes),
        **{key: round(sum(v[key] for v in volumes), 2) if volumes else None
           for key in ("total_gb", "used_gb", "free_gb", "cleanup_gb", "expand_gb")},
    }
