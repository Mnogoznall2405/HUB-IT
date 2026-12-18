"""Per-drive SMART samples attached to the current Inventory disk, not the fleet timeline."""
from collections import Counter

from backend.services.inventory_health import DAY, HOUR
from backend.services.inventory_identity import serial


LIMIT = 24
MAX_DRIVES = 16
COUNTERS = ("read_errors_total", "read_errors_uncorrected", "write_errors_total", "write_errors_uncorrected")


def _serial(row):
    value = row.get("serial_number")
    return serial(value) if isinstance(value, str) else None


def _model(row):
    value = row.get("model")
    return value.strip().casefold() if isinstance(value, str) else ""


def _metrics(values):
    result = {}
    for key, limit in (("wear_pct", 100), ("temp_c", 150)):
        value = values.get(key)
        if type(value) in (int, float) and 0 <= value <= limit:
            result[key] = value
    for key in COUNTERS:
        value = values.get(key)
        if type(value) is int and 0 <= value < 2**53:
            result[key] = value
    return result


def observe(previous: dict | None, storage: list, timestamp: int) -> list[dict]:
    old = (previous or {}).get("storage")
    prior = [row for row in old if isinstance(row, dict)] if isinstance(old, list) else []
    current = [dict(row) for row in storage if isinstance(row, dict)]
    before = Counter(map(_serial, prior))
    after = Counter(map(_serial, current))
    unique = {_serial(row): row for row in prior if before[_serial(row)] == 1}
    for index, disk in enumerate(current):
        disk.pop("smart_history", None)  # Never accept a timeline supplied by the client.
        key = _serial(disk)
        if index >= MAX_DRIVES or not key or after[key] != 1 or not _model(disk):
            continue
        prior_disk = unique.get(key, {})
        history = prior_disk.get("smart_history") if _model(disk) == _model(prior_disk) else None
        buckets = {}
        for point in history[-LIMIT:] if isinstance(history, list) else []:
            at = point.get("at") if isinstance(point, dict) else None
            if type(at) is int and timestamp - 8 * DAY < at <= timestamp and (metrics := _metrics(point)):
                buckets[at // HOUR] = {"at": at, **metrics}
        extra = disk.get("extended_info")
        metrics = _metrics({**(extra if isinstance(extra, dict) else {}),
                            "wear_pct": disk.get("wear_out_percentage"), "temp_c": disk.get("temperature")})
        if metrics:
            buckets[timestamp // HOUR] = {"at": timestamp, **metrics}
        if buckets:
            disk["smart_history"] = [buckets[hour] for hour in sorted(buckets)[-LIMIT:]]
    return current
