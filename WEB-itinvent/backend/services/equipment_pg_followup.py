"""Scoped reminders and explicit delivery transports for PostgreSQL equipment."""
import asyncio
import hashlib
from datetime import datetime, timezone
import json
from pathlib import PureWindowsPath
import re
from urllib.parse import urlencode
from uuid import uuid4

from fastapi.concurrency import run_in_threadpool

from backend.database.equipment_pg_writes import EquipmentError
from backend.services.transfer_act_reminder_service import _normalize_name


def _now():
    return datetime.now(timezone.utc).isoformat()


def create_reminder(tx, acts, moved):
    from backend.services.equipment_pg_tasks import queue, reminder_payload
    key, task, stamp = uuid4().hex, str(uuid4()), _now()
    groups = []
    for act in acts:
        details = tx.query("SELECT details FROM pilot_ops.acts WHERE db_id=:db AND actor=:actor AND id=:id",
                           id=act["act_id"]).scalar_one()
        groups.append(dict(id=uuid4().hex, generated_act_id=act["act_id"],
                           old_employee_name=act["old_employee"],
                           inv_nos=[item["inv_no"] for item in details["items"]],
                           equipment_count=act["equipment_count"]))
    uid = tx.params["actor"]
    url = "/database?" + urlencode(dict(upload_act=1, reminder_id=key, source_task_id=task, db_id=tx.pg.db_id))
    controller = int((tx.pg.task_controller or {}).get("id") or 0)
    if controller > 0:
        queue(tx, task, "create", reminder_payload(uid, controller, len(moved), url))
    details = dict(reminder_id=key, task_id=task, db_id=tx.pg.db_id, assignee_user_id=uid,
                   controller_user_id=controller, created_by_user_id=uid, created_at=stamp, updated_at=stamp,
                   new_employee_no=str(moved[0]["new_employee_no"]), new_employee_name=moved[0]["new_employee_name"],
                   status="pending", pending_groups=groups, pending_groups_total=len(groups), completed_groups=[],
                   completed_groups_total=0, upload_url=url, branches=[r["branch_no"] for r in moved])
    tx.query("""INSERT INTO pilot_ops.reminders(id,db_id,actor,task_id,details)
                VALUES(:id,:db,:actor,:task,CAST(:info AS jsonb))""",
             id=key, task=task, info=json.dumps(details))
    warning = ("Передача выполнена. Задача не создана, так как не назначен контролёр."
               if controller <= 0 else None)
    return dict(upload_reminder_id=key, upload_reminder_task_id=task,
                upload_reminder_created=False, upload_reminder_warning=warning)


def _visible(pg, data):
    if not data or (pg.scope is not None and not set(data["branches"]).issubset(pg.scope)):
        raise EquipmentError(404, "Напоминание не найдено")
    return data


def reminder(pg, user, key):
    rows = pg._rows("SELECT details FROM pilot_ops.reminders WHERE db_id=:db AND actor=:actor AND id=:id",
                    actor=user.id, id=key)
    data = _visible(pg, rows[0]["details"] if rows else None)
    if pg.scope is not None:
        numbers = [n for g in data["pending_groups"] + data["completed_groups"] for n in g["inv_nos"]]
        if len(pg.cards(numbers)) != len(numbers):
            raise EquipmentError(404, "Напоминание не найдено")
    return data


def complete(tx, data, doc, numbers, recipient):
    key, task = data.get("reminder_id"), data.get("source_task_id")
    if not key and not task:
        # Standalone upload: only one exact match to a delivered task may be closed.
        # The enclosing upload holds the catalog write lock.
        if tx.pg.tasks is None or not _normalize_name(recipient) or not _normalize_name(data.get("from_employee")):
            return {}
        candidates = tx.query("""
            SELECT r.details FROM pilot_ops.reminders r
            JOIN pilot_ops.task_events t USING (db_id, actor, task_id)
            WHERE r.db_id=:db AND r.actor=:actor AND r.details->>'status'='pending'
              AND t.action='create' AND t.state='done'
        """).scalars()
        matches = [
            row["reminder_id"] for row in candidates
            if (tx.pg.scope is None or set(row["branches"]).issubset(tx.pg.scope))
            and _normalize_name(recipient) == _normalize_name(row["new_employee_name"])
            and any(set(g["inv_nos"]) == set(map(str, numbers))
                    and _normalize_name(data.get("from_employee")) == _normalize_name(g["old_employee_name"])
                    for g in row["pending_groups"])
        ]
        if not matches:
            return {}
        if len(matches) > 1:
            return dict(reminder_warning="Подходят несколько задач. Автоматическое закрытие не выполнено.")
        key = matches[0]
    info = _visible(tx.pg, tx.query("""
        SELECT details FROM pilot_ops.reminders WHERE db_id=:db AND actor=:actor
          AND id=coalesce(:id,id) AND task_id=coalesce(:task,task_id) FOR UPDATE
    """, id=key or None, task=task or None).scalar())
    group = next((g for g in info["pending_groups"] if set(g["inv_nos"]) == set(map(str, numbers))), None)
    if (not group or _normalize_name(recipient) != _normalize_name(info["new_employee_name"])
            or _normalize_name(data.get("from_employee")) != _normalize_name(group["old_employee_name"])):
        raise EquipmentError(409, "Состав акта или участники не совпадают с напоминанием")
    stamp = _now()
    info["pending_groups"].remove(group)
    info["completed_groups"].append(dict(group, matched_doc_no=doc, matched_doc_number=str(doc), completed_at=stamp))
    left = len(info["pending_groups"])
    info.update(updated_at=stamp, pending_groups_total=left, completed_groups_total=len(info["completed_groups"]))
    if not left:
        from backend.services.equipment_pg_tasks import queue
        info.update(status="completed", completed_at=stamp)
        queue(tx, info["task_id"], "complete", dict(comment="Подписанные акты загружены."))
    tx.query("UPDATE pilot_ops.reminders SET details=CAST(:data AS jsonb) WHERE db_id=:db AND actor=:actor AND id=:id",
             id=info["reminder_id"], data=json.dumps(info))
    return dict(reminder_id=info["reminder_id"], reminder_task_id=info["task_id"],
                reminder_pending_groups=left, reminder_status=info["status"])


def _owner(pg, number=None, name=None):
    if not number and not (name or "").strip():
        return None
    expr = "owner_no=:value" if number else "lower(trim(owner_display_name))=lower(:value)"
    rows = pg._rows(f"""SELECT owner_no,owner_display_name AS employee_name,owner_email AS email
                        FROM pilot_import.owners WHERE db_id=:db AND {expr} LIMIT 2""",
                    value=number or name.strip())
    if len(rows) > 1:
        raise EquipmentError(409, "Выберите сотрудника по идентификатору")
    return rows[0] if rows else None


def _require_sender(pg):
    if not callable(pg.mail_sender):
        raise EquipmentError(409, "Для этой базы не подключён почтовый транспорт")


async def deliver(pg, address, name, content, subject, body):
    _require_sender(pg)
    if not re.fullmatch(r"[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+", address or ""):
        return False
    if any(c in str(subject) + str(name) for c in "\r\n\x00") or not content.startswith(b"%PDF-"):
        return False
    try:
        return bool(await asyncio.wait_for(pg.mail_sender(
            recipient_email=address, file_name=PureWindowsPath(name).name, file_bytes=content,
            subject=subject, body=body), timeout=60))
    except Exception:
        return False


def _prepare_generated(pg, user, payload):
    from backend.services.equipment_pg_service import download

    entries = []
    for key in dict.fromkeys(payload.act_ids):
        pdf = download(pg, user, key)
        act = pg._rows("SELECT details FROM pilot_ops.acts WHERE db_id=:db AND id=:id AND actor=:actor",
                       id=key, actor=user.id)[0]["details"]
        if payload.mode == "manual":
            address = payload.manual_email
        else:
            if payload.mode == "employee":
                if not payload.owner_no:
                    raise EquipmentError(400, "Выберите сотрудника")
                person = _owner(pg, payload.owner_no)
            else:
                person = _owner(pg, act.get(payload.mode + "_owner_no"), act[payload.mode + "_employee"])
            address = (person or {}).get("email")
        entries.append((address, act["file_name"], pdf))
    return entries


async def generated(pg, user, payload):
    _require_sender(pg)
    entries = await run_in_threadpool(_prepare_generated, pg, user, payload)
    errors = []
    for address, name, content in entries:
        if not await deliver(pg, address, name, content, "Акт передачи техники", "Акт передачи во вложении."):
            errors.append("Проверьте адрес и доставку акта")
    return dict(success_count=len(entries)-len(errors), failed_count=len(errors), errors=errors)


def _prepare_upload(pg, user, payload):
    # A DOC_NO alone cannot authorize forwarding a file, even in a visible branch.
    rows = pg._rows(f"""
        SELECT op.result, f.file_name, f.file_data
        FROM pilot_ops.drafts dr
        JOIN pilot_ops.operations op ON op.db_id=dr.db_id AND op.actor=dr.actor
             AND op.request_id='draft:' || dr.id
        JOIN pilot_import.docs d ON d.db_id=dr.db_id AND d.doc_no=dr.doc_no
        JOIN pilot_import.files f ON f.db_id=d.db_id AND f.item_id=d.doc_no AND f.ci_type=10
             AND f.file_no=CAST(op.result->>'file_no' AS integer)
        WHERE dr.db_id=:db AND dr.actor=:actor AND dr.doc_no=:doc
          AND coalesce(d.addinfo,'') NOT ILIKE '%аннулир%' {pg._scope('d.branch_no')}
    """, actor=user.id, doc=payload.doc_no)
    if len(rows) != 1:
        raise EquipmentError(404, "Вложение акта не найдено")
    row = rows[0]
    receipt = row["result"]
    delivery = receipt.get("_delivery") or {}
    content = bytes(row["file_data"] or b"")
    if receipt.get("doc_no") != payload.doc_no or delivery.get("digest") != hashlib.sha256(content).hexdigest():
        raise EquipmentError(409, "Не удалось подтвердить сохранённую версию акта")
    ids = receipt["linked_item_ids"]
    visible = pg._rows(f"""SELECT id FROM pilot_import.items i WHERE i.db_id=:db AND i.ci_type=1
                           AND i.id=ANY(CAST(:ids AS integer[])) {pg._scope()}""", ids=ids)
    if not ids or len(visible) != len(ids):
        raise EquipmentError(404, "Вложение акта не найдено")
    people = delivery["people"]
    if payload.mode == "auto":
        selected = {number for field, (_, number) in people.items() if number and getattr(payload, field)}
    else:
        selected = set(payload.owner_nos)
    if pg.scope is not None and selected:
        # Only a matched server reminder verifies both parties after equipment has moved.
        allowed = {number for _, number in people.values() if number} if receipt.get("reminder_id") else set()
        allowed.update(r["empl_no"] for r in pg._rows(f"""
            SELECT DISTINCT i.empl_no FROM pilot_import.items i WHERE i.db_id=:db AND i.ci_type=1
            AND i.empl_no=ANY(CAST(:ids AS integer[])) {pg._scope()}
        """, ids=list(selected)))
        if selected - allowed:
            raise EquipmentError(403, "Получатель за пределами доступных филиалов")
    recipients = {}
    if payload.mode == "auto":
        for field in ("from_employee", "to_employee"):
            name, number = people[field]
            value = getattr(payload, field)
            if not (value or "").strip():
                continue
            if _normalize_name(value) != _normalize_name(name):
                raise EquipmentError(409, "Участники не совпадают с сохранённым актом")
            person = _owner(pg, number=number) if number else None
            if not person or _normalize_name(person["employee_name"]) != _normalize_name(name):
                recipients[name] = dict(employee_name=name, status="not_found")
            else:
                recipients[number] = person
    else:
        rows = pg._rows("""
            SELECT owner_no, owner_display_name AS employee_name, owner_email AS email
            FROM pilot_import.owners WHERE db_id=:db AND owner_no=ANY(CAST(:ids AS integer[]))
        """, ids=list(selected))
        by_id = {person["owner_no"]: person for person in rows}
        if len(by_id) != len(rows):
            raise EquipmentError(409, "Неоднозначный получатель")
        for number in dict.fromkeys(payload.owner_nos):
            recipients[number] = by_id.get(number) or dict(employee_name=str(number), status="not_found")
    if not recipients:
        raise EquipmentError(400, "Укажите получателей")
    return dict(file_name=row["file_name"], file_bytes=content), list(recipients.values())


async def uploaded(pg, payload, *, user):
    _require_sender(pg)
    file, recipients = await run_in_threadpool(_prepare_upload, pg, user, payload)
    subject = payload.subject or f"Акт №{payload.doc_no}"
    count = 0
    for person in recipients:
        if person.get("status"):
            continue
        if not person["email"]:
            person["status"] = "missing_email"
            continue
        ok = await deliver(pg, person["email"], file["file_name"] or "act.pdf", file["file_bytes"],
                           subject, payload.body or "Акт передачи во вложении.")
        count += int(ok)
        person["status"] = "sent" if ok else "error"
    return dict(doc_no=payload.doc_no, subject=subject, recipients=recipients,
                success_count=count, failed_count=len(recipients)-count)
