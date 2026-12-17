"""Server-owned incident transitions, independent of Hub task delivery/retries."""
from __future__ import annotations

from uuid import uuid4


def configure(state: dict, *, enabled: bool, actor_id: int, assignment: dict | None, now: int) -> None:
    rule = state.setdefault("automation", {})
    if enabled and not assignment:
        raise ValueError("Нет однозначной привязки к ответственному специалисту.")
    if enabled and rule.get("assignment") != assignment:
        rule["incidents"] = {}
    rule.update(enabled=enabled, actor_id=actor_id, configured_at=now, revision=uuid4().hex)
    if enabled:
        rule["assignment"] = assignment


def advance(state: dict, *, revision: str, timestamp: int, signals: dict[str, bool]) -> list[tuple[str, str]]:
    """Call under the per-PC row lock. One stable Hub primary key per confirmed episode."""
    rule = state.get("automation") or {}
    if (not rule.get("enabled") or revision != rule.get("revision")
            or timestamp < max(rule["configured_at"], rule.get("last_sample", 0))):
        return []
    rule["last_sample"] = timestamp
    incidents = rule.setdefault("incidents", {})
    pending = []
    for code, active in signals.items():
        entry = incidents.get(code)
        if not active:
            if entry and not entry.get("recovered_at"):
                entry["recovered_at"] = timestamp
            continue
        if not entry or entry.get("recovered_at"):
            entry = {"task_id": str(uuid4()), "since": timestamp, "delivered": False}
            incidents[code] = entry
        if not entry["delivered"]:
            pending.append((code, entry["task_id"]))
    return pending


def delivered(state: dict, code: str, task_id: str) -> None:
    entry = state.get("automation", {}).get("incidents", {}).get(code)
    if entry and entry.get("task_id") == task_id:
        entry["delivered"] = True


def public_rule(state: dict) -> dict:
    rule = state.get("automation") or {}
    return {
        "enabled": bool(rule.get("enabled")),
        "incidents": [
            {"code": code, "task_id": item["task_id"], "since": item["since"],
             "recovered_at": item.get("recovered_at")}
            for code, item in rule.get("incidents", {}).items() if item.get("delivered")
        ],
    }
