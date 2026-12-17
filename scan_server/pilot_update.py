"""Single-host, opt-in Scan pilot. Staging by itself never authorizes delivery."""
from __future__ import annotations

import time
from pathlib import Path

from fastapi import HTTPException

from .agent_package import PILOT_FILENAME, PILOT_SHA256, AgentPackageInfo, package_payload, resolve_agent_package
from .database import ScanStore

TARGET = "tmn-it-0009"
VERSION = "1.4.37"
DIGEST = PILOT_SHA256
FILENAME = PILOT_FILENAME
ROOT = Path("C:/ProgramData/HUB-IT/ScanPilot-1437")
URL = "pilot-update/package"
DEDUPE = "pilot-1437-" + DIGEST[:16]


def released_package() -> AgentPackageInfo:
    # Place the verified package in approved/ only after Windows rollback acceptance.
    path = ROOT / "approved" / FILENAME
    try:
        if not path.is_file() or path.resolve(strict=True) != path:
            raise ValueError
        info = resolve_agent_package(package_path=str(path), package_sha256=DIGEST, package_version=VERSION, pilot=True)
        if info.local_path != path or info.filename != FILENAME:
            raise ValueError
        return info
    except (OSError, ValueError, RuntimeError):
        raise HTTPException(status_code=503, detail="Pilot release unavailable") from None


def pilot_payload(info: AgentPackageInfo) -> dict:
    return {**package_payload(info), "msi_url": URL}


def require_source(store: ScanStore) -> None:
    rows = store.list_agents_table(q=TARGET, limit=2, use_cache=False)
    if rows.get("total") != 1 or len(rows["items"]) != 1:
        raise HTTPException(status_code=409, detail="Pilot identity is ambiguous")
    agent = rows["items"][0]
    if not (agent.get("agent_id") == TARGET and str(agent.get("hostname") or "").casefold() == TARGET
            and agent.get("version") == "1.4.36" and agent.get("is_online") is True
            and 0 <= int(time.time()) - int(agent.get("last_seen_at") or 0) <= 720
            and agent.get("outbox_depth") == 0 and agent.get("dead_letter_depth") == 0):
        raise HTTPException(status_code=409, detail="Pilot agent not ready")


def queue_pilot(store: ScanStore) -> dict:
    info = released_package()
    require_source(store)
    created = store.create_task(agent_id=TARGET, command="self_update", payload=pilot_payload(info),
                                ttl_days=1, dedupe_key=DEDUPE, require_idle=True)
    if created.get("agent_id") != TARGET or created.get("command") != "self_update" or created.get("status") != "queued":
        raise HTTPException(status_code=409, detail="Pilot not queued")
    return created


def delivery(store: ScanStore) -> AgentPackageInfo:
    info = released_package()
    require_source(store)
    if store.has_active_scan_job(TARGET):
        raise HTTPException(status_code=409, detail="Pilot has active jobs")
    tasks = store.list_tasks(agent_id=TARGET, status="active", limit=2)
    if tasks["total"] != 1 or len(tasks["items"]) != 1:
        raise HTTPException(status_code=409, detail="No unique pilot task")
    task = tasks["items"][0]
    now = int(time.time())
    if not (task.get("agent_id") == TARGET and task.get("command") == "self_update"
            and task.get("dedupe_key") == DEDUPE and task.get("status") in {"delivered", "acknowledged"}
            and task.get("is_active") is True and 0 <= now - int(task.get("created_at") or 0) <= 900):
        raise HTTPException(status_code=409, detail="No current pilot delivery")
    if task.get("payload") != pilot_payload(info):
        raise HTTPException(status_code=409, detail="Pilot package does not match task")
    return info
