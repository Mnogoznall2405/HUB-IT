"""Opt-in Inventory incident delivery through the existing Hub task service."""
from __future__ import annotations

import logging
import math
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor

from backend.appdb import inventory_assignment
from backend.appdb.inventory_control import read_control, update_control
from backend.services import inventory_health, inventory_incidents

logger = logging.getLogger(__name__)
_executor = ThreadPoolExecutor(max_workers=2, thread_name_prefix="inventory-tasks")
_capacity = threading.BoundedSemaphore(64)


def _objects_database_id() -> str:
    from backend.services.it_objects_service import objects_database_id
    return objects_database_id()


def _reload_active_user(user_id: int):
    from backend.api.deps import reload_active_user
    return reload_active_user(user_id)


def _hub(database_url: str):
    from backend.services.hub_service import HubService
    return HubService(database_url=database_url)


def _current_pending(state: dict, revision: str, assignment: dict, code: str, task_id: str) -> bool:
    rule = state.get("automation") or {}
    entry = (rule.get("incidents") or {}).get(code) or {}
    return bool(
        rule.get("enabled") is True and rule.get("revision") == revision
        and rule.get("assignment") == assignment and entry.get("task_id") == task_id
        and not entry.get("recovered_at") and not entry.get("delivered")
    )


def _number(value: object) -> str:
    if isinstance(value, bool):
        return "нет данных"
    try:
        number = float(value)
    except (TypeError, ValueError):
        return "нет данных"
    return f"{number:g}" if math.isfinite(number) and 0 <= number <= 1e9 else "нет данных"


def _description(host: dict, assignment: dict) -> str:
    ops = host.get("ops_health") if isinstance(host.get("ops_health"), dict) else {}
    hostname = re.sub(r"[^0-9A-Za-zА-Яа-яЁё_.-]", "_", str(assignment["hostname"]))[:64]
    branch = " ".join(str(assignment["branch_ref"]).split())[:120]
    number = " ".join(str(assignment["inventory_number"]).split())[:120]
    return (
        f"Компьютер: {hostname}\nОбъект: {branch}\nИнвентарный номер: {number}\n"
        f"Свободно на системном диске, ГиБ: {_number(ops.get('system_drive_free_gb'))}\n"
        f"Заполнение системного диска, %: {_number(ops.get('system_drive_percent'))}\n"
        f"Использование памяти, %: {_number(host.get('ram_used_percent'))}"
    )


def _matching_task(hub, task_id: str, actor_id: int) -> bool:
    try:
        existing = hub.get_task(task_id, user_id=actor_id, is_admin=True)
    except LookupError:
        return False
    return isinstance(existing, dict) and str(existing.get("id") or "") == task_id


def _deliver(store, host: dict, assignment: dict, revision: str, actor_id: int, pending: list[tuple[str, str]]) -> None:
    url, mac = store.database_url, host["mac_address"]
    now = int(time.time())
    if not 0 <= now - int(host["timestamp"]) <= 600:
        return
    latest = store.get_host(mac)
    if not latest or latest.get("is_hidden") or latest.get("timestamp") != host["timestamp"] or latest.get("hostname") != host.get("hostname"):
        return
    actor = _reload_active_user(actor_id)
    if not actor or not actor.is_active or actor.role != "admin":
        return
    hub = None
    for code, task_id in pending:
        if not _current_pending(read_control(url, mac), revision, assignment, code, task_id):
            continue
        if inventory_assignment.resolve_assignment(url, mac, _objects_database_id()) != assignment:
            continue
        if hub is None:
            hub = _hub(url)
        try:
            exists = _matching_task(hub, task_id, actor.id)
            if not exists:
                if not _current_pending(read_control(url, mac), revision, assignment, code, task_id):
                    continue
                if inventory_assignment.resolve_assignment(url, mac, _objects_database_id()) != assignment:
                    continue
                latest = store.get_host(mac)
                if not latest or latest.get("is_hidden") or latest.get("timestamp") != host["timestamp"] or latest.get("hostname") != host.get("hostname"):
                    continue
                actor = _reload_active_user(actor_id)
                if not actor or not actor.is_active or actor.role != "admin":
                    continue
                title = "Проверить системный диск" if code == "disk" else "Проверить загрузку памяти"
                hostname = re.sub(r"[^0-9A-Za-zА-Яа-яЁё_.-]", "_", str(assignment["hostname"]))[:64]
                try:
                    created = hub.create_task(
                        inventory_task_id=task_id, title=f"{title} — {hostname}",
                        description=_description(host, assignment), assignee_user_id=assignment["owner_id"],
                        controller_user_id=0, due_at=None, project_id="general-tasks",
                        priority="high" if code == "disk" else "normal", visibility_scope="private",
                        actor={"id": actor.id, "username": actor.username, "role": actor.role,
                               "full_name": actor.full_name or "", "permissions": list(actor.permissions or [])},
                    )
                    exists = isinstance(created, dict) and str(created.get("id") or "") == task_id
                except Exception as exc:
                    exists = _matching_task(hub, task_id, actor.id)
                    if not exists:
                        logger.warning("Inventory task creation failed: %s", type(exc).__name__)
            if exists:
                def mark(state: dict) -> None:
                    if _current_pending(state, revision, assignment, code, task_id):
                        inventory_incidents.delivered(state, code, task_id)
                update_control(url, mac, mark)
        except Exception as exc:
            logger.warning("Inventory task delivery failed: %s", type(exc).__name__)


def _schedule_delivery(store, host: dict, assignment: dict, revision: str, actor_id: int, pending: list[tuple[str, str]]) -> None:
    if not _capacity.acquire(blocking=False):
        logger.warning("Inventory task delivery queue is full")
        return

    def run() -> None:
        try:
            _deliver(store, host, assignment, revision, actor_id, pending)
        except Exception as exc:
            logger.warning("Inventory task delivery failed: %s", type(exc).__name__)
        finally:
            _capacity.release()

    try:
        _executor.submit(run)
    except Exception:
        _capacity.release()
        raise


def process_full(store, host: dict, now: int) -> None:
    url, mac = store.database_url, host["mac_address"]
    if not url:
        return
    state = read_control(url, mac)
    rule = state.get("automation") or {}
    if rule.get("enabled") is not True or not 0 <= now - int(host["timestamp"]) <= 600:
        return
    latest = store.get_host(mac)
    if not latest or latest.get("is_hidden") or latest.get("timestamp") != host["timestamp"] or latest.get("hostname") != host.get("hostname"):
        return
    assignment = inventory_assignment.resolve_assignment(url, mac, _objects_database_id())
    if not assignment or rule.get("assignment") != assignment or assignment.get("hostname") != host.get("hostname"):
        return
    actor = _reload_active_user(int(rule["actor_id"]))
    if not actor or not actor.is_active or actor.role != "admin":
        return
    latest["ops_health"] = host.get("ops_health")
    latest["ram_used_percent"] = host.get("ram_used_percent")
    signals = inventory_health.incident_states(latest, now)
    if not signals:
        return
    revision = rule["revision"]
    pending = update_control(
        url, mac, lambda state: inventory_incidents.advance(
            state, revision=revision, timestamp=host["timestamp"], signals=signals
        )
    )
    if pending:
        _schedule_delivery(store, host, assignment, revision, actor.id, pending)
