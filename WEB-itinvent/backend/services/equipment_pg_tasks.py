"""Transactional task intent and post-commit Hub task delivery on an explicitly bound copy."""
import json
import logging
from uuid import uuid4

from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from backend.database.equipment_pg_writes import EquipmentError


logger = logging.getLogger(__name__)


def reminder_payload(uid, controller, count, url):
    return dict(title="Загрузить подписанный акт передачи",
                description=f"Передано единиц оборудования — {count}. {url}",
                assignee_user_id=uid, controller_user_id=controller, due_at=None, initial_status="in_progress")


def queue(tx, task_id, action, payload):
    if tx.pg.tasks is None:
        return
    tx.query("""INSERT INTO pilot_ops.task_events(task_id,action,db_id,actor,payload,state)
                VALUES(:id,:action,:db,:actor,CAST(:payload AS jsonb),'pending')""",
             id=task_id, action=action, payload=json.dumps(payload))


def visible_uploads(rows, user):
    """Check current catalog and branch assignments before exposing an upload."""
    from backend.ai_chat import inventory_scope

    for db_id in {row["db_id"] for row in rows}:
        try:
            with inventory_scope.action_scope(user):
                pg = inventory_scope.catalog(db_id)
            candidates = [r for r in rows if r["db_id"] == db_id]
            if pg.scope is None:
                yield from candidates
                continue
            numbers = {}
            for row in candidates:
                if set(row["branches"]).issubset(pg.scope):
                    numbers[row["task_id"]] = {n for group in row["equipment"] for n in group["inv_nos"]}
            requested = set().union(*numbers.values())
            visible = {card["inv_no"] for card in pg.cards(requested)} if requested else set()
            for row in candidates:
                required = numbers.get(row["task_id"])
                if required and required.issubset(visible):
                    yield row
        except (PermissionError, RuntimeError, SQLAlchemyError):
            continue


def for_signed_act(pg, user, data):
    """Only reconnect Hub for an acknowledged task on this actor's own reminder."""
    reminder, task = data.get("reminder_id"), data.get("source_task_id")
    if not reminder and not task:
        return pg
    verified = pg._rows("""
        SELECT 1 FROM pilot_ops.reminders r
        JOIN pilot_ops.task_events e USING (db_id, actor, task_id)
        WHERE r.db_id=:db AND r.actor=:actor AND e.action='create' AND e.state='done'
          AND r.id=coalesce(:reminder,r.id) AND r.task_id=coalesce(:task,r.task_id)
    """, actor=user.id, reminder=reminder or None, task=task or None)
    if not verified:
        return pg
    from dataclasses import replace
    from backend.services.hub_service import hub_service
    return replace(pg, tasks=hub_service)


def acceptance(tx, data, report):
    ids = list(dict.fromkeys(data.get("task_assignee_user_ids") or []))
    if not ids:
        return None
    if tx.pg.tasks is None or any(n <= 0 for n in ids):
        raise EquipmentError(409, "Проверьте подключение задач и исполнителей приёмки")
    task = dict(id=str(uuid4()), title=f"Принять технику в базе {report['target_db']}")
    numbers = ", ".join(str(entry["inv_no_new"]) for entry in report["items"])
    queue(tx, task["id"], "create", dict(
        title=task["title"], assignee_user_id=ids[0], assignee_user_ids=ids, controller_user_id=0,
        description=(f"Передача из {report['source_db']}. Акт № {report['act_doc_no']}. "
                     f"Инвентарные номера {numbers}. {data.get('comment') or ''}")[:4000],
        due_at=data.get("task_due_at") or None))
    return task


def _perform(service, user, key, action, payload):
    actor = {k: getattr(user, k, None) for k in (
        "id", "username", "full_name", "role", "department", "permissions",
        "custom_permissions", "use_custom_permissions")}
    if action == "create":
        project = service.ensure_transfer_act_reminder_task_project()
        result = service.create_task(**payload, project_id=project["id"], inventory_task_id=key, actor=actor)
    else:
        result = service.complete_task_direct(task_id=key, actor=actor, require_inventory_actor=True, **payload)
    return bool(result and str(result.get("id")) == key)


def _confirmed(service, user, key, action, payload):
    """Reconcile a lost acknowledgement with an actor-scoped read, never a repeated write."""
    try:
        task = service.get_task(key, user_id=user.id)
        if not task or task["id"] != key or task["created_by_user_id"] != user.id:
            return False
        if action == "complete":
            return task["status"] == "done" and task.get("assignee_user_id") == user.id
        return all(task.get(field) == payload[field] for field in (
            "title", "description", "assignee_user_id", "controller_user_id"))
    except Exception:
        return False


def deliver(pg, user, key, action):
    """A lost response must never turn into an unguarded second task or notification."""
    params = dict(db=pg.db_id, actor=user.id, id=key, action=action)
    predicate = "db_id=:db AND actor=:actor AND task_id=:id AND action=:action"
    try:
        with pg.engine.begin() as conn:
            if pg.tasks is None:
                return conn.execute(text(f"SELECT state FROM pilot_ops.task_events WHERE {predicate}"),
                                    params).scalar() == "done"
            if action == "complete" and not conn.execute(text("""
                SELECT 1 FROM pilot_ops.task_events
                WHERE db_id=:db AND actor=:actor AND task_id=:id AND action='create' AND state='done'
            """), params).scalar():
                return False
            payload = conn.execute(text(f"""
                UPDATE pilot_ops.task_events SET state='sending',changed=now()
                WHERE {predicate} AND state='pending' RETURNING payload
            """), params).scalar()
            claimed = payload is not None
            if not claimed:
                event = conn.execute(text(f"SELECT state,payload FROM pilot_ops.task_events WHERE {predicate}"),
                                     params).first()
                if not event or event.state == "done":
                    return bool(event)
                payload = event.payload
        # Do not keep a transaction open while contacting the Hub task service.
        ok = False
        if claimed:
            try:
                ok = _perform(pg.tasks, user, key, action, payload)
            except Exception as exc:
                logger.warning("Transfer task %s failed task=%s error=%s", action, key, type(exc).__name__)
        if not ok:
            ok = _confirmed(pg.tasks, user, key, action, payload)
        if not claimed and not ok:
            return False
        with pg.engine.begin() as conn:
            conn.execute(text(f"""UPDATE pilot_ops.task_events SET state=:state,changed=now()
                                  WHERE {predicate} AND state IN ('sending','unknown')"""),
                         {**params, "state": "done" if ok else "unknown"})
        return ok
    except SQLAlchemyError as exc:
        logger.warning("Transfer task event %s failed task=%s error=%s", action, key, type(exc).__name__)
        # The equipment commit is final. A human must reconcile ambiguous side effects.
        return False
