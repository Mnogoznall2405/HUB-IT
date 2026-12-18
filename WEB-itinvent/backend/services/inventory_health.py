"""Bounded, server-owned Inventory observations. No hardware identifiers in the trend."""
from __future__ import annotations

import math
import re
import statistics
from typing import Any


HOUR = 3600
DAY = 24 * HOUR
ISSUES = {
    "disk_critical": ("error", "Критически мало места", "Проверьте свободное место и согласуйте очистку диска."),
    "drive_failure": ("error", "Накопитель сообщает об отказе", "Проверьте резервную копию и состояние накопителя."),
    "drive_hot": ("warning", "Накопитель нагревается", "Проверьте охлаждение и повторите замер."),
    "drive_wear": ("warning", "Высокий износ накопителя", "Запланируйте проверку SMART и замену."),
    "drive_warning": ("warning", "Предупреждение SMART", "Проверьте состояние накопителя."),
    "disk_low": ("warning", "Заканчивается место", "Проверьте размеры профилей и архивов Outlook."),
    "disk_forecast": ("warning", "Места может не хватить в течение месяца", "Сверьте расход по дням и оцените расширение."),
    "ram_pressure": ("warning", "Устойчивая нехватка памяти", "Проверьте нагрузку и доступные слоты памяти."),
    "reboot_update": ("warning", "Windows ожидает перезагрузку", "Согласуйте время перезагрузки с пользователем."),
    "battery_wear": ("warning", "Снижена ёмкость батареи", "Проверьте автономность и возможность замены."),
    "print_stopped": ("warning", "Служба печати остановлена", "Уточните, требуется ли печать, и проверьте службу."),
    "file_operations": ("info", "Ожидаются операции с файлами", "Проверьте повторно после плановой перезагрузки."),
    "unbound": ("info", "Нет привязки к ITINVENT", "Сверьте компьютер с карточкой оборудования."),
    "monitor_shared": ("info", "Серийный номер монитора повторяется", "Проверьте возможное перемещение или дублирование номера."),
    "monitor_review": ("info", "Монитор требует сверки", "По доступным базам не найдена однозначная привязка."),
}


def _number(value: Any, maximum: float = 1e9) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (ValueError, TypeError, OverflowError):
        return None
    return number if math.isfinite(number) and 0 <= number <= maximum else None


def _rows(value: Any) -> list[dict]:
    return [row for row in value if isinstance(row, dict)] if isinstance(value, list) else []


def _block(value: Any) -> dict:
    return value if isinstance(value, dict) else {}


def _highest(disks: list[dict], field: str, maximum: float) -> float | None:
    return max((n for row in disks if (n := _number(row.get(field), maximum)) is not None), default=None)


def _history(host: dict) -> list[dict]:
    return [p for p in _rows(host.get("resource_history")) if type(p.get("at")) is int][-192:]


def observe(previous: dict | None, report: dict, timestamp: int) -> list[dict]:
    """One observation per UTC hour, from actual measurements, never the merged card."""
    history = _history(_block(previous))
    rows = [p for p in history if timestamp - 8 * DAY < p["at"] <= timestamp]
    ops = _block(report.get("ops_health"))
    disks = _rows(report.get("storage"))
    point = {
        "at": timestamp,
        "free_gb": _number(ops.get("system_drive_free_gb")),
        "used_pct": _number(ops.get("system_drive_percent"), 100),
        "ram_pct": _number(report.get("ram_used_percent"), 100),
        "cpu_pct": _number(report.get("cpu_load_percent"), 100),
        "temp_c": _highest(disks, "temperature", 150),
        "wear_pct": _highest(disks, "wear_out_percentage", 100),
    }
    if not any(v is not None for k, v in point.items() if k != "at"):
        return rows
    if rows and rows[-1]["at"] // HOUR == timestamp // HOUR:
        # Keep the first sample, except when a full report supplies disk telemetry.
        if not disks or rows[-1]["at"] == timestamp:
            return rows
        rows.pop()
    rows.append({k: v for k, v in point.items() if v is not None})
    return rows[-192:]


def _forecast(history: list[dict], free: float | None, now: int) -> dict | None:
    if free is None or free <= 0:
        return None
    buckets: dict[int, list[float]] = {}
    for point in history:
        value = _number(point.get("free_gb"))
        if value is not None and 0 <= now - point["at"] < 8 * DAY:
            buckets.setdefault(point["at"] // DAY, []).append(value)
    days = sorted(buckets)
    if len(days) < 7 or days[-1] < now // DAY - 1:
        return None
    medians = [statistics.median(buckets[d]) for d in days]
    # A single large download is not evidence of a sustained consumption rate.
    rates = [(medians[i - 1] - medians[i]) / (days[i] - days[i - 1]) for i in range(1, len(days))]
    rate = statistics.median(rates)
    if rate < 0.1 or medians[0] <= medians[-1] or sum(r > 0 for r in rates) < 5:
        return None
    return {"days_left": math.ceil(free / rate), "gb_per_day": round(rate, 2), "days_observed": len(days)}


def _pressure(point: dict) -> str | None:
    free = _number(point.get("free_gb"))
    used = _number(point.get("used_pct"), 100)
    if (free is not None and free < 5) or (used is not None and used >= 98):
        return "disk_critical"
    if (free is not None and free < 10) or (used is not None and used >= 95):
        return "disk_low"
    return None


SCAN_OBSERVATION_SECONDS = 30 * 60


def scan_observation(runtime: dict, now: int) -> dict:
    scan = _block(_block(runtime.get("sidecars")).get("scan"))
    alive = scan.get("alive")
    sample = _block(scan.get("heartbeat"))
    at, accepted, last_ok = sample.get("at"), sample.get("accepted"), sample.get("last_ok_at")
    version = sample.get("version")
    result = {"alive": alive if type(alive) is bool else None, "state": "unknown",
              "at": None, "last_ok_at": None, "version": None}
    if (type(at) is not int or not 0 < at <= now or type(accepted) is not bool
            or not isinstance(version, str) or not re.fullmatch(r"[0-9]{1,5}(?:\.[0-9]{1,5}){2,3}", version)
            or (last_ok is not None and (type(last_ok) is not int or not 0 < last_ok <= at))
            or (accepted and last_ok != at)):
        return result
    state = "stale" if now - at > SCAN_OBSERVATION_SECONDS else ("acknowledged" if accepted else "unconfirmed")
    return {**result, "at": at, "last_ok_at": last_ok, "state": state, "version": version}


_COLLECTION_STAGES = (
    'health', 'network', 'host', 'outlook', 'profiles', 'system_serial', 'logical_disks', 'cpu_model',
    'monitors', 'storage', 'os_info', 'windows_stability', 'security', 'updates', 'software', 'software_inventory',
    'usb_devices', 'ops_health', 'hardware_passport',
)
_SECURITY_STAGES = ('antivirus', 'bitlocker', 'firewall', 'defender', 'tpm', 'local_admins')


def full_collection(runtime: Any, at: int) -> dict | None:
    """Keep the last full collection separate from later heartbeat timings."""
    runtime = _block(runtime)
    summary = {}
    for field, names in (('collector_ms', _COLLECTION_STAGES), ('security_ms', _SECURITY_STAGES)):
        raw = _block(runtime.get(field))
        timings = {k: raw[k] for k in names if type(raw.get(k)) is int and 0 <= raw[k] <= DAY * 1000}
        if timings:
            summary[field] = timings
    duration = runtime.get('collection_ms')
    if type(duration) is int and 0 <= duration <= DAY * 1000:
        summary['collection_ms'] = duration
    pending = runtime.get('security_pending')
    if pending in _SECURITY_STAGES:
        summary['security_pending'] = pending
    skipped = _block(runtime.get('collector_skipped'))
    reasons = {}
    for key in _COLLECTION_STAGES:
        if key in skipped:
            reason = skipped[key]
            if isinstance(reason, dict):
                reason = reason.get('reason')
            reasons[key] = reason if reason in ('timeout', 'busy', 'unavailable', 'UnauthorizedAccessException') else 'failed'
    if reasons:
        summary['collector_skipped'] = reasons
    return {'at': at, **summary} if summary else None


def _delivery_state(runtime: dict) -> tuple:
    delivery = _block(runtime.get('inventory_delivery'))
    depth = runtime.get('inventory_queue_depth')
    pending = type(depth) is int and depth > 0
    return delivery.get('outcome'), delivery.get('reason'), pending


def channel_changed(previous: Any, current: Any, now: int) -> bool:
    """Persist channel transitions promptly; changing only the heartbeat time can wait."""
    if not isinstance(current, dict):
        return False
    old = _block(previous)
    before, after = scan_observation(old, now), scan_observation(current, now)
    return (
        any(before[k] != after[k] for k in ("alive", "state", "version"))
        or _delivery_state(old) != _delivery_state(current)
        or old.get("agent_version") != current.get("agent_version")
        or old.get("inventory_ws_connected") is not current.get("inventory_ws_connected")
        or any(old.get(k) != current.get(k) for k in ("inventory_dead_letter_depth", "scan_dead_letter_depth"))
        or any(
            _block(old.get("hub_desktop")).get(k) != _block(current.get("hub_desktop")).get(k)
            for k in ("state", "version")
        )
    )


def diagnostics(host: dict, now: int, *, reconcile: bool = False) -> dict:
    ops = _block(host.get("ops_health"))
    passport = _block(host.get("hardware_passport"))
    disks = _rows(host.get("storage"))
    history = _history(host)
    free = _number(ops.get("system_drive_free_gb"))
    latest = {"free_gb": free, "used_pct": ops.get("system_drive_percent")}
    forecast = _forecast(history, free, now)
    flags = set()
    pressure = _pressure(latest)
    if pressure:
        flags.add(pressure)
    if forecast and forecast["days_left"] <= 30:
        flags.add("disk_forecast")
    statuses = {str(d.get("health_status") or "").casefold() for d in disks}
    if statuses & {"unhealthy", "critical", "failed", "failure"}:
        flags.add("drive_failure")
    elif "warning" in statuses:
        flags.add("drive_warning")
    if (_highest(disks, "temperature", 150) or 0) >= 65:
        flags.add("drive_hot")
    if (_highest(disks, "wear_out_percentage", 100) or 0) >= 90:
        flags.add("drive_wear")
    recent = [p for p in history if 0 <= now - p["at"] <= 4 * HOUR][-3:]
    if (len(recent) == 3 and (_number(host.get("ram_used_percent"), 100) or 0) >= 90
            and all((_number(p.get("ram_pct"), 100) or 0) >= 90 for p in recent)):
        flags.add("ram_pressure")
    battery = _number(passport.get("battery_health_percent"), 100)
    if battery is not None and 0 < battery < 70:
        flags.add("battery_wear")
    if passport.get("printers") and str(passport.get("spooler_state")).lower() == "stopped":
        flags.add("print_stopped")
    reasons = ops.get("pending_reboot_reasons")
    if isinstance(reasons, list):
        if "windows_update_reboot_required" in reasons or "cbs_reboot_pending" in reasons:
            flags.add("reboot_update")
        elif reasons and all(r == "pending_file_rename" for r in reasons):
            flags.add("file_operations")
    if reconcile:
        if host.get("is_unassigned") is True:
            flags.add("unbound")
        if any(m.get("serial_number") and not m.get("inventory_inv_no") for m in _rows(host.get("monitors"))):
            flags.add("monitor_review")
    confirmed = set()
    if len(recent) == 3:
        if pressure and all(_pressure(p) == pressure for p in recent):
            confirmed.add(pressure)
        if "ram_pressure" in flags:
            confirmed.add("ram_pressure")
    return {
        "issues": [
            {"code": key, "severity": severity, "title": title, "action": action, "confirmed": key in confirmed}
            for key, (severity, title, action) in ISSUES.items() if key in flags
        ],
        "disk_forecast": forecast,
        "observations": len(history),
    }


def incident_states(host: dict, now: int) -> dict[str, bool]:
    """Only consecutive independent samples open/clear incidents. Missing data cannot clear one."""
    recent = [p for p in _history(host) if 0 <= now - p["at"] <= 4 * HOUR][-3:]
    if len({p["at"] // HOUR for p in recent}) < 3 or now - recent[-1]["at"] > HOUR:
        return {}
    states = {}
    ops = _block(host.get("ops_health"))
    current = {"free_gb": ops.get("system_drive_free_gb"), "used_pct": ops.get("system_drive_percent"),
               "ram_pct": host.get("ram_used_percent")}
    points = [*recent, current]
    if all(_pressure(p) for p in points):
        states["disk"] = True
    elif all(_number(p.get("free_gb")) is not None and _number(p.get("used_pct"), 100) is not None
             and not _pressure(p) for p in points):
        states["disk"] = False
    ram = [_number(p.get("ram_pct"), 100) for p in points]
    if None not in ram:
        if min(ram) >= 90:
            states["ram"] = True
        elif max(ram) < 85:
            states["ram"] = False
    return states


def shared_monitors(hosts: list[dict], now: int) -> set[str]:
    """Only compare recently reporting machines already inside the caller's scope."""
    seen: dict[str, set[str]] = {}
    for host in hosts:
        at = _number(host.get("last_full_snapshot_at"), 1e11)
        mac = host.get("mac_address")
        if not mac or not at or not 0 <= now - at <= DAY:
            continue
        for monitor in _rows(host.get("monitors")):
            serial = re.sub("[^A-Z0-9]", "", str(monitor.get("serial_number") or "").upper())
            if len(serial) < 5 or len(set(serial)) < 2 or serial in {"UNKNOWN", "DEFAULT", "NOSERIAL", "12345678"}:
                continue
            seen.setdefault(serial, set()).add(mac)
    return {mac for owners in seen.values() if len(owners) > 1 for mac in owners}


def _version(value: Any) -> tuple[int, ...] | None:
    text = str(value or "").strip()
    if not re.fullmatch(r"[vV]?[0-9]{1,9}(?:\.[0-9]{1,9}){0,7}", text):
        return None
    parts = [int(piece) for piece in text.lstrip("vV").split(".")]
    return tuple(parts + [0] * (8 - len(parts)))


def software_status(software: dict, name: str, minimum: str) -> dict:
    """An unknown version or a portable copy is never proof of compliant installation."""
    inventory = _block(software)
    target = name.strip().casefold()
    installed = [item for item in _rows(inventory.get("items"))
                 if str(item.get("display_name") or "").strip().casefold() == target]
    portable = any(str(item.get("display_name") or "").strip().casefold() == target
                   for item in _rows(_block(inventory.get("portable")).get("items")))
    floor = _version(minimum)
    versions = [(_version(item.get("display_version")), str(item.get("display_version") or "")[:80])
                for item in installed]
    best = max((pair for pair in versions if pair[0] is not None), default=None)
    if not installed:
        status = "missing" if isinstance(inventory.get("items"), list) and not inventory.get("truncated") else "unknown"
    elif not best or not floor:
        status = "unverified"
    elif best[0] >= floor:
        status = "compliant"
    else:
        status = "unverified" if any(v is None for v, _ in versions) else "outdated"
    return {"status": status, "installed_version": best[1] if best else None, "portable": portable}
