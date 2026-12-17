"""Bound Scan download and one-step controller for the 1.4.26 self-update."""
import hashlib
import json
import time
from collections import Counter
from pathlib import Path

from fastapi import HTTPException
from sqlalchemy import text

from . import auto_telemetry as telemetry
from .agent_package import package_payload, resolve_agent_package
from .auto_release import DIGEST, FILENAME, SCOPE_SHA


ROOT = Path("C:/ProgramData/HUB-IT/ScanAuto-1437/approved")
URL = "auto-update/package"
VERSION = "1.4.37"
SOURCE = "1.4.26"
KEY = "auto-1437-" + DIGEST[:16]
ACTIVE = {"queued", "delivered", "acknowledged"}

TASKS = text("""
SELECT upper(agent_id) AS host, id, command, created_at, completed_at, status, dedupe_key,
       payload_json::jsonb AS payload,
       result_json::jsonb->'verified' AS verified, result_json::jsonb->'msi_exit_code' AS code,
       result_json::jsonb->>'previous_version' AS previous,
       result_json::jsonb->>'current_version' AS current_version,
       result_json::jsonb->>'expected_version' AS expected,
       result_json::jsonb->>'msi_sha256' AS digest
FROM scan.scan_tasks WHERE agent_id=ANY(:names)
AND (dedupe_key=:key OR (command='self_update' AND payload_json::jsonb->>'msi_sha256'=:digest))
ORDER BY created_at, id
""")
BOUND = text("SELECT lower(agent_id) FROM app.agent_api_keys WHERE agent_id=ANY(:names)")


def scope_from(path):
    raw = path.read_bytes()
    if hashlib.sha256(raw).hexdigest() != SCOPE_SHA:
        raise ValueError("Unexpected scope")
    return json.loads(raw)


def payload():
    return {"msi_url": URL, "filename": FILENAME, "msi_sha256": DIGEST, "expected_version": VERSION}


def released():
    try:
        path = ROOT / FILENAME
        if path.resolve(strict=True) != path or (ROOT / "scope.json").resolve(strict=True) != ROOT / "scope.json":
            raise ValueError
        info = resolve_agent_package(package_path=str(path), package_sha256=DIGEST, package_version=VERSION,
                                     automatic=True)
        if info.local_path != path or {**package_payload(info), "msi_url": URL} != payload():
            raise ValueError
        return info, scope_from(ROOT / "scope.json")
    except (OSError, ValueError, RuntimeError):
        raise HTTPException(503, "Automatic release unavailable") from None


def snapshot(engine, scope, configured_names=()):
    names = [h.lower() for h in scope["targets"]]
    with engine.connect() as conn:
        conn.exec_driver_sql("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        conn.exec_driver_sql("SET LOCAL statement_timeout='12s'")
        if conn.exec_driver_sql("SHOW transaction_read_only").scalar() != "on":
            raise RuntimeError("Read-only observation required")
        now = conn.execute(text("SELECT floor(extract(epoch FROM now()))::bigint")).scalar_one()
        raw = conn.execute(telemetry.QUERY, dict(names=[*names, telemetry.PILOT.lower()], source=SOURCE,
                           source_sha=telemetry.SOURCE_SHA, root=r"c:\programdata\hub-it\agent")).mappings().all()
        tasks = [dict(t) for t in conn.execute(TASKS, dict(names=names, key=KEY, digest=DIGEST)).mappings()]
        bound = set(conn.execute(BOUND, {"names": names}).scalars())
        bound.update(h.lower() for h in configured_names)
    counts = Counter(x["host"] for x in raw)
    rows = {}
    for record in raw:
        host = record["host"]
        if counts[host] != 1:
            continue
        row = telemetry.normalize(record, now)
        row["mac"] = record["mac"]  # Only passed in memory to the atomic ScanStore guard.
        row["key_bound"] = host.lower() in bound
        rows[host] = row
    return now, rows, tasks


def bound_to(row, pin):
    return bool(row and row["bound"] and row["anchor"] == pin["anchor"]
                and row["binding"] == pin["binding"] and row["key_bound"]
                and hashlib.sha256((row["host"] + "|" + row["mac"]).encode("ascii")).hexdigest().upper() == pin["pin"])


def source(row):
    return (row["healthy"] and row["source_ok"] is True and row["enrolled"] is False
            and row["scan_version"] == row["inventory_version"] == SOURCE)


def confirmed(row, now, task):
    since = task["completed_at"]
    return bool(row and row["healthy"] and row["identity_ok"] and row["enrolled"] and row["bound"]
                and row["scan_version"] == row["inventory_version"] == VERSION
                and row["delivery"] == "ack" and type(row["ack"]) is int
                and since < row["full"] < row["seen"] <= now and since < row["scan"] <= now
                and row["full"] <= row["ack"] <= row["seen"] and now - row["ack"] <= 1440
                and (row["last_failure"] is None or row["last_failure"] < task["created_at"]))


def plan(scope, now, rows, tasks, history=None):
    """Reconstruct progress from Scan; a crash never authorizes a second attempt."""
    targets, first = scope["targets"], scope["first"]
    seen, verified = set(), []
    history = history if history is not None else {}
    if set(history) - {t["host"] for t in tasks}:
        return {"state": "HOLD_LOST_TASK"}
    pilot = rows.get(telemetry.PILOT)
    if not (pilot and pilot["healthy"] and pilot["identity_ok"] and pilot["bound"]
            and pilot["scan_version"] == pilot["inventory_version"] == VERSION
            and pilot["delivery"] == "ack" and type(pilot["ack"]) is int
            and 0 <= now - pilot["ack"] <= 1440 and pilot["ack"] <= pilot["seen"]
            and (pilot["last_failure"] is None or pilot["last_failure"] < pilot["ack"])):
        return {"state": "WAIT_PILOT"}
    previous_finish = 0
    for task in tasks:
        h = task["host"]
        if (h not in targets or h in seen or task["command"] != "self_update" or task["dedupe_key"] != KEY
                or task["payload"] != payload() or not scope["observed"] <= task["created_at"] <= now):
            return {"state": "HOLD_HISTORY", "host": h}
        if len(seen) < len(first) and h != first[len(seen)]:
            return {"state": "HOLD_ORDER", "host": h}
        if task["created_at"] <= previous_finish:
            return {"state": "HOLD_OVERLAP", "host": h}
        seen.add(h)
        entry = history.setdefault(h, {"task": task["id"]})
        if entry["task"] != task["id"]:
            return {"state": "HOLD_REPLACED_TASK", "host": h}
        if task["status"] in ACTIVE:
            if len(seen) != len(tasks):
                return {"state": "HOLD_OVERLAP", "host": h}
            if "identity" in entry:
                return {"state": "HOLD_REGRESSION", "host": h}
            if now - task["created_at"] > (900 if task["status"] == "queued" else 2700):
                return {"state": "HOLD_TIMEOUT", "host": h}
            return {"state": "WAIT_RESULT", "host": h, "verified": len(verified)}
        if not (task["status"] == "completed" and task["verified"] is True
                and type(task["code"]) is int and task["code"] == 0 and task["previous"] == SOURCE
                and task["current_version"] == task["expected"] == VERSION and task["digest"] == DIGEST
                and type(task["completed_at"]) is int and task["created_at"] <= task["completed_at"] <= now):
            return {"state": "HOLD_RESULT", "host": h}
        row = rows.get(h)
        if not bound_to(row, targets[h]):
            return {"state": "HOLD_BINDING", "host": h}
        previous_finish = task["completed_at"]
        if row["last_failure"] is not None and row["last_failure"] >= task["created_at"]:
            return {"state": "HOLD_DELIVERY", "host": h}
        if "identity" in entry:
            if not (row["identity_ok"] and entry["identity"] == row["identity"]
                    and row["inventory_version"] == row["scan_version"] == VERSION
                    and row["delivery"] == "ack" and row["empty_queues"] is True
                    and (row["last_failure"] is None or row["last_failure"] < task["created_at"])):
                return {"state": "HOLD_REGRESSION", "host": h}
            verified.append(h)
            continue
        if not confirmed(row, now, task):
            # A full inventory can take one hour, plus the next heartbeat carrying its ACK.
            if now - task["completed_at"] > 4500:
                return {"state": "HOLD_TELEMETRY", "host": h}
            return {"state": "WAIT_RESULT", "host": h, "verified": len(verified)}
        else:
            entry["identity"] = row["identity"]
            verified.append(h)
    if len(verified) == len(targets):
        return {"state": "COMPLETE", "verified": len(verified)}
    # Keep exactly one installation outstanding, even after the original five.
    pending = [h for h in first if h not in seen]
    if pending:
        candidates = pending[:1]
    else:
        candidates = sorted(set(targets) - seen)
    for h in candidates:
        row = rows.get(h)
        if row and bound_to(row, targets[h]) and source(row):
            return {"state": "READY", "next": [h], "verified": len(verified)}
    return {"state": "WAIT_SOURCE", "remaining": len(targets) - len(seen), "verified": len(verified),
            "next_required": pending[0] if pending else None}


def queue_one(store, host, row):
    task = store.create_task(agent_id=host.lower(), command="self_update", payload=payload(), ttl_days=1,
                             dedupe_key=KEY, require_idle=True,
                             computer_guard=(host.lower(), row["mac"], SOURCE))
    if not (task.get("id") and task.get("agent_id") == host.lower()
            and task.get("command") == "self_update" and task.get("status") == "queued"):
        raise RuntimeError("Scan did not reserve the expected task")
    return task["id"]


def delivery(store, host):
    info, scope = released()
    name = host.upper()
    if name not in scope["targets"]:
        raise HTTPException(403, "Not a release target")
    active = store.list_tasks(agent_id=name.lower(), status="active", limit=2)
    if active["total"] != 1 or len(active["items"]) != 1 or store.has_active_scan_job(name.lower()):
        raise HTTPException(409, "No unique idle delivery")
    task = active["items"][0]
    if store.is_postgres:
        # Recheck binding and inventory state at download, not just at queue time.
        with store._pg_engine.connect() as conn:
            conn.exec_driver_sql("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            conn.exec_driver_sql("SET LOCAL statement_timeout='12s'")
            current = conn.execute(telemetry.QUERY, dict(names=[name.lower()], source=SOURCE,
                                   source_sha=telemetry.SOURCE_SHA, root=r"c:\programdata\hub-it\agent")).mappings().all()
        if len(current) != 1:
            raise HTTPException(409, "Ambiguous automatic update")
        checked = telemetry.normalize(current[0], int(time.time()))
        checked.update(mac=current[0]["mac"], key_bound=True)
        # The current self_update itself makes 'idle' and 'source_ok' false.
        if not (bound_to(checked, scope["targets"][name]) and not set(checked["reasons"]) - {"idle"}
                and checked["enrolled"] is False and checked["inventory_version"] == checked["scan_version"] == SOURCE):
            raise HTTPException(409, "Automatic update source changed")
    status = store.list_agents_table(q=name.lower(), limit=2, use_cache=False)
    if status["total"] != 1 or len(status["items"]) != 1:
        raise HTTPException(409, "Ambiguous agent")
    agent = status["items"][0]
    now = int(time.time())
    if not (task.get("agent_id") == name.lower() and task.get("command") == "self_update"
            and task.get("status") in {"delivered", "acknowledged"} and task.get("is_active") is True
            and task.get("dedupe_key") == KEY and task.get("payload") == payload()
            and 0 <= now - int(task.get("created_at") or 0) <= 900
            and agent.get("agent_id") == name.lower() and agent.get("version") == SOURCE
            and str(agent.get("hostname") or "").upper() == name and agent.get("is_online") is True
            and agent.get("outbox_depth") == agent.get("dead_letter_depth") == 0):
        raise HTTPException(409, "No current automatic update")
    return info
