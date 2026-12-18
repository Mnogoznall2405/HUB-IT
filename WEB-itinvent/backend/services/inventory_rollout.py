"""Read-only planning by last report. A Windows maintenance preflight is still required."""
from __future__ import annotations

from collections import Counter

from backend.services.inventory_read import normalize_mac


TARGET = "1.4.31"
CHANNELS = {"1.4.26": "migration", "1.4.28": "upgrade", "1.4.29": "upgrade", "1.4.30": "upgrade", TARGET: "current"}
COUNTERS = ("inventory_queue_depth", "inventory_dead_letter_depth", "scan_outbox_depth", "scan_dead_letter_depth")
REASONS = {
    "unsupported": "Версия не поддерживается этими пакетами",
    "ambiguous": "Нет однозначного имени или адреса ПК",
    "offline": "Нет свежей связи с агентом",
    "snapshot": "Нет полного отчёта за сутки",
    "queues": "В очередях остались данные или ошибки",
    "unknown": "Нет всех показателей очередей",
    "scan": "Работа Scan не подтверждена",
    "disk": "Мало места или нет данных о системном диске",
    "identity": "Несколько записей или конфликт идентификаторов: сверить вручную",
}


def _int(value):
    if type(value) is int and value >= 0:
        return value
    if isinstance(value, str) and value.isascii() and value.isdecimal() and len(value) <= 12:
        return int(value)
    return None


def _dict(value):
    return value if isinstance(value, dict) else {}


def _name(host):
    return str(host.get("hostname") or "").strip().rstrip(".").split(".")[0].casefold()


def planning_report(hosts: list[dict], now: int, online_age: int, limit: int, *, visible: dict | None = None) -> dict:
    names = Counter(map(_name, hosts))
    macs = Counter(normalize_mac(host.get("mac_address")) for host in hosts)
    channels, holds = Counter(), Counter()
    items = []
    for host in hosts:
        runtime = _dict(host.get("agent_runtime"))
        version = str(runtime.get("agent_version") or "").strip()
        channel = CHANNELS.get(version, "unsupported")
        channels[channel] += 1
        if channel == "current":
            continue
        reasons = []
        mac = normalize_mac(host.get("mac_address"))
        visible_host = _dict((visible or {}).get(str(host.get("host_key") or mac)))
        if any(
            row.get("identity_conflict") or (_int(row.get("merged_hosts_count")) or 0) > 1 or row.get("alias_macs")
            for row in (host, visible_host)
        ):
            reasons.append("identity")
        if channel == "unsupported":
            reasons.append("unsupported")
        if not _name(host) or names[_name(host)] != 1 or len(mac) != 12 or macs[mac] != 1:
            reasons.append("ambiguous")
        for key, max_age, code in (("last_seen_at", online_age, "offline"), ("last_full_snapshot_at", 86400, "snapshot")):
            at = _int(host.get(key))
            if not at or not 0 <= now - at <= max_age:
                reasons.append(code)
        depths = [_int(runtime.get(key)) for key in COUNTERS]
        if any(depths):
            reasons.append("queues")
        if None in depths:
            reasons.append("unknown")
        if _dict(_dict(runtime.get("sidecars")).get("scan")).get("alive") is not True:
            reasons.append("scan")
        free = _dict(host.get("ops_health")).get("system_drive_free_gb")
        if type(free) not in (int, float) or not 5 <= free < 1e9:
            reasons.append("disk")
        holds.update(reasons)
        items.append({"hostname": host.get("hostname"), "mac_address": mac, "version": version,
                      "branch_name": str(visible_host.get("branch_name") or "").strip(),
                      "channel": channel, "holds": reasons})
    items.sort(key=lambda row: (bool(row["holds"]), row["channel"], str(row["hostname"]).casefold(), row["mac_address"]))
    return {"target": TARGET, "channels": dict(channels), "hold_counts": dict(holds), "labels": REASONS,
            "needs_preflight": sum(not item["holds"] for item in items), "total": len(items),
            "items": items[:limit], "truncated": len(items) > limit}
