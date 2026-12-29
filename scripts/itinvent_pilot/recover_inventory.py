"""Reconcile APP inventory metadata into an existing inventory schema. Read only by default."""
from collections import defaultdict
from datetime import datetime
import hashlib
import json
from pathlib import Path
from urllib.parse import urlencode
from uuid import UUID

from sqlalchemy import text

# Explicit projections omit APP-local sequences. Never overwrite post-cutover changes.
TABLES = {
    "equipment_one_c_marks": "db_id inv_no marked_by marked_at note kind part_no_snapshot model_snapshot",
    "equipment_photo_checks": ("db_id item_id file_no file_created_at uploaded_by_user_id uploaded_by_name "
                               "verified_by_user_id verified_by_name verified_at rejected_by_user_id "
                               "rejected_by_name rejected_at reject_reason created_at"),
    "equipment_photo_ocr": "db_id item_id file_no file_created_at photo_type serials_json model tokens_in tokens_out analyzed_at",
    "equipment_recent_acts": "db_id user_id doc_no doc_number last_action last_action_label snapshot_json activity_count created_at last_activity_at",
    "equipment_recent_cards": "db_id user_id inv_no last_action last_action_label snapshot_json activity_count created_at last_activity_at",
}


def _encode(obj):
    return json.dumps(obj, default=str, sort_keys=True, ensure_ascii=False)


def _rows(conn, query):
    return [dict(row) for row in conn.execute(text(query)).mappings()]


def _snapshot(engine):
    with engine.connect() as conn:
        conn.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"))
        cards = {(db, inv): branch for db, inv, branch in conn.execute(text(
            "SELECT db_id,inv_no::text,branch_no FROM pilot_import.items WHERE ci_type=1"))}
        docs = set(conn.execute(text("SELECT db_id,doc_no FROM pilot_import.docs")))
        photos = {(db, item, file): str(stamp or "") for db, item, file, stamp in conn.execute(text(
            "SELECT db_id,item_id,file_no,create_date FROM pilot_import.files WHERE ci_type=1 AND file_type=0"))}
        return cards, docs, photos


def _original(folder, task, act, attachments, direct):
    for rel, size in attachments.get((task, act), []):
        path = (folder / rel).resolve()
        if path.is_relative_to(folder / "hub_task_attachments" / task) and path.is_file() and path.stat().st_size == size:
            data = path.read_bytes()
            if data.startswith(b"%PDF-"):
                return data
    paths = direct.get(act, [])
    if len(paths) == 1:
        data = paths[0].read_bytes()
        if data.startswith(b"%PDF-"):
            return data
    return None


def _signed_without_task(app_conn, engine, timestamps):
    """Only explicitly reviewed, undelivered transfers with one exact signed document."""
    from backend.database.queries import to_short_fio

    with engine.connect() as conn:
        conn.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"))
        rows = conn.execute(text("""
            SELECT * FROM pilot_ops.reminders r
            WHERE details->>'status'='pending' AND details->>'created_at'=ANY(CAST(:timestamps AS text[]))
              AND NOT EXISTS (SELECT FROM pilot_ops.task_events t WHERE t.task_id=r.task_id)
            ORDER BY r.id"""), dict(timestamps=list(timestamps))).mappings()
        for row in rows:
            info = row["details"]
            if len(info["pending_groups"]) != 1 or info["completed_groups"]:
                continue
            if app_conn.scalar(text("""SELECT count(*) FROM app.hub_tasks WHERE id=:uid
                    OR position(:rid in description)>0 OR position(:uid in description)>0"""),
                    dict(uid=row["task_id"], rid=row["id"])):
                continue
            group = info["pending_groups"][0]
            nums = list(map(int, group["inv_nos"]))
            issuer, recipient = to_short_fio(group["old_employee_name"]), to_short_fio(info["new_employee_name"])
            if not issuer or not recipient or not nums or len(set(nums)) != len(nums):
                continue
            found = conn.execute(text("""
                SELECT d.doc_no,d.doc_number,d.create_date,d.empl_no=:owner AS same_owner,
                 (SELECT count(*) FROM pilot_import.docs_list l WHERE l.db_id=:db AND l.doc_no=d.doc_no AND l.ci_type=1) AS doc_count,
                 count(distinct i.inv_no) AS overlap,
                 EXISTS(SELECT 1 FROM pilot_ops.drafts dr WHERE dr.db_id=:db AND dr.doc_no=d.doc_no AND dr.actor=:actor) AS saved_draft,
                 EXISTS(SELECT 1 FROM pilot_import.files f WHERE f.db_id=:db AND f.item_id=d.doc_no AND f.ci_type=10 AND octet_length(f.file_data)>0) AS has_file,
                 COALESCE(position(lower(:recipient) in lower(d.addinfo))>0,false) AS named,
                 COALESCE(position(lower(:issuer) in lower(d.addinfo))>0,false) AS issuer
                 FROM pilot_import.items i JOIN pilot_import.docs_list dl ON dl.db_id=i.db_id AND dl.item_id=i.id AND dl.ci_type=1
                 JOIN pilot_import.docs d ON d.db_id=dl.db_id AND d.doc_no=dl.doc_no AND d.create_date>=CAST(:stamp AS timestamptz)::timestamp
                 WHERE i.db_id=:db AND i.ci_type=1 AND i.inv_no=ANY(CAST(:nums AS bigint[]))
                 GROUP BY d.doc_no,d.doc_number,d.create_date,d.empl_no,d.addinfo
            """), dict(db=row["db_id"], nums=nums, stamp=info["created_at"], actor=row["actor"],
                       owner=int(info["new_employee_no"]), recipient=recipient, issuer=issuer)).all()
            if len(found) != 1:
                continue
            doc, number, date, same, total, overlap, draft, file, named, sender = found[0]
            if not (same and total == overlap == len(nums) and draft and file and named and sender):
                continue
            stamp = date.isoformat()
            done = dict(group, matched_doc_no=doc, matched_doc_number=str(number or doc), completed_at=stamp)
            after = dict(info, pending_groups=[], completed_groups=[done], completed_groups_total=1,
                         pending_groups_total=0, updated_at=stamp, completed_at=stamp, status="completed")
            yield dict(db_id=row["db_id"], id=row["id"], actor=row["actor"], task_id=row["task_id"],
                       before=_encode(info), after=_encode(after))


def prepare(app, engine, *, data_dir, acts_dir, archive_dirs=(), signed_timestamps=()):
    cards, docs, photos = _snapshot(engine)
    plan, skipped = {}, {}
    with app.connect() as conn:
        conn.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"))
        for table, columns in TABLES.items():
            rows = _rows(conn, f"SELECT {','.join(columns.split())} FROM app.{table} ORDER BY id")
            selected = []
            for row in rows:
                db = row["db_id"]
                if "file_no" in row:
                    if photos.get((db, row["item_id"], row["file_no"])) != row["file_created_at"]:
                        continue
                elif "doc_no" in row:
                    if (db, row["doc_no"]) not in docs:
                        continue
                elif (db, row["inv_no"]) not in cards:
                    continue
                selected.append(row)
            plan[table] = selected
            skipped[table] = len(rows) - len(selected)
        plan["matched"] = list(_signed_without_task(conn, engine, signed_timestamps)) if signed_timestamps else []
        groups = defaultdict(list)
        for group in _rows(conn, "SELECT * FROM app.equipment_transfer_act_reminder_groups ORDER BY id"):
            group["inv_nos"] = list(map(str, json.loads(group.pop("inv_nos_json"))))
            groups[group.pop("reminder_id")].append(group)
        reminders = _rows(conn, """SELECT r.*, t.status AS task_status, t.assignee_user_id AS task_actor
            FROM app.equipment_transfer_act_reminders r JOIN app.hub_tasks t ON t.id=r.task_id
            ORDER BY r.reminder_id""")
        files = _rows(conn, """SELECT task_id,file_name,file_path,file_size
            FROM app.hub_task_attachments WHERE scope='transfer_act_generated' AND file_mime='application/pdf'""")
        standalone = _rows(conn, """SELECT j.db_id,j.user_id,j.created_at,rec,
                j.result_json::jsonb->'transferred' AS moved
            FROM app.transfer_act_jobs j CROSS JOIN LATERAL
                jsonb_array_elements(j.result_json::jsonb->'_act_records') rec
            WHERE rec->>'file_type'='pdf' AND rec->>'db_id'=j.db_id AND j.user_id>0
                AND NOT EXISTS (SELECT FROM app.equipment_transfer_act_reminder_groups g
                                WHERE g.generated_act_id=rec->>'act_id')
            ORDER BY j.id,rec->>'act_id'""")
    attachments, direct = defaultdict(list), defaultdict(list)
    for row in files:
        attachments[row["task_id"]].append(row)
    by_act = defaultdict(list)
    for r in reminders:
        for g in groups[r["reminder_id"]]:
            for f in attachments[r["task_id"]]:
                single = len(groups[r["reminder_id"]]) == 1 and len(attachments[r["task_id"]]) == 1
                if g["generated_act_id"] and (g["generated_act_id"] in f["file_name"] or single):
                    by_act[r["task_id"], g["generated_act_id"]].append((f["file_path"], f["file_size"]))
    folder, source = Path(data_dir).resolve(), Path(acts_dir).resolve()
    for path in source.glob("transfer_act_*.pdf"):
        if path.resolve().is_relative_to(source):
            direct[path.name[13:49]].append(path)
    plan.update(reminders=[], task_events=[], acts=[])
    for r in reminders:
        rid, task, db, uid = r["reminder_id"], r["task_id"], r["db_id"], r["assignee_user_id"]
        if str(UUID(task)) != task or r.pop("task_actor") != uid or uid != r["created_by_user_id"]:
            raise ValueError("Check reminder ownership")
        status = r.pop("task_status")
        pending, completed, branches = [], [], set()
        for g in groups[rid]:
            (completed if g["completed_at"] else pending).append(g)
            items = [dict(inv_no=n, branch_no=cards.get((db, n))) for n in g["inv_nos"]]
            branches.update(item["branch_no"] for item in items)
            key = g["generated_act_id"]
            if not key:
                continue
            if str(UUID(key)) != key:
                raise ValueError("Invalid generated document ID")
            pdf = _original(folder, task, key, by_act, direct)
            for archive in archive_dirs:
                if pdf:
                    break
                pdf = _original(Path(archive).resolve(), task, key, by_act, {})
            details = dict(act_id=key, historical=True, old_employee=g["old_employee_name"],
                           new_employee=r["new_employee_name"], items=items, equipment_count=len(items),
                           file_name=f"transfer_{key}.pdf", file_type="pdf")
            plan["acts"].append(dict(id=key, db_id=db, actor=uid, details=_encode(details),
                                     created_at=r["created_at"], pdf=pdf))
        active = r["status"] == "open" and status in ("new", "in_progress") and bool(pending)
        if r["status"] == "open" and not active:
            raise ValueError("Reconcile open task before importing")
        r.update(status="pending" if active else "completed", pending_groups=pending, completed_groups=completed,
                 pending_groups_total=len(pending), completed_groups_total=len(completed),
                 branches=sorted(branches, key=str), historical=True,
                 upload_url="/database?" + urlencode(dict(upload_act=1, reminder_id=rid, source_task_id=task, db_id=db)))
        plan["reminders"].append(dict(id=rid, db_id=db, actor=uid, task_id=task, details=_encode(r)))
        if active:
            plan["task_events"].append(dict(task_id=task, action="create", actor=uid, db_id=db,
                                            payload=_encode({"historical": True}), state="done"))
    for job in standalone:
        record, db = job["rec"], job["db_id"]
        key = record["act_id"]
        if str(UUID(key)) != key or key not in direct:
            continue
        pdf = _original(folder, None, key, {}, direct)
        if not pdf:
            continue
        items = [dict(inv_no=str(row["inv_no"]), branch_no=cards.get((db, str(row["inv_no"]))))
                 for row in job["moved"] or [] if row.get("inv_no")]
        if not items or len(items) != record["equipment_count"]:
            # Without complete evidence only the original actor with full branch access may download.
            items = [dict(inv_no="", branch_no=None)]
        details = dict(act_id=key, historical=True, old_employee=record["old_employee_name"],
                       new_employee=record["new_employee_name"], items=items,
                       equipment_count=record["equipment_count"], file_name=f"transfer_{key}.pdf", file_type="pdf")
        plan["acts"].append(dict(id=key, db_id=db, actor=job["user_id"], details=_encode(details),
                                 created_at=job["created_at"], pdf=pdf))
    return plan, skipped


def signature(plan):
    digest = hashlib.sha256()
    for table, rows in plan.items():
        digest.update(table.encode())
        for row in rows:
            digest.update(_encode({k: v for k, v in row.items() if k != "pdf"}).encode())
            digest.update(row.get("pdf") or b"")
    return digest.hexdigest()


def apply_plan(engine, plan, *, approved_digest=None, save_receipt=None):
    if not approved_digest or signature(plan) != approved_digest:
        raise ValueError("Review an unchanged dry run before applying")
    counts, receipt = {}, {"matched": plan.get("matched", [])}
    with engine.begin() as conn:
        conn.execute(text("SET LOCAL lock_timeout='5s'"))
        for db in sorted({row["db_id"] for records in plan.values() for row in records}):
            conn.execute(text("SELECT pg_advisory_xact_lock(hashtextextended(:db,712561))"), {"db": db})
        for table in (*TABLES, "reminders", "task_events", "acts"):
            rows = plan[table]
            counts[table] = 0
            receipt[table] = []
            if not rows:
                continue
            fields = (TABLES[table].split() if table in TABLES else {
                "reminders": ["id","db_id","actor","task_id","details"],
                "task_events": ["task_id","action","db_id","actor","payload","state"],
                "acts": ["id","db_id","actor","details","pdf","created_at"],
            }[table])
            for i in range(0, len(rows), 100):
                batch = rows[i:i+100]
                params = {f"{k}{j}": row[k] for j, row in enumerate(batch) for k in fields}
                values = ",".join("(" + ",".join(
                    f"CAST(:{k}{j} AS jsonb)" if k in {"details","payload"} else f":{k}{j}"
                    for k in fields) + ")" for j in range(len(batch)))
                keys = "task_id,action" if table == "task_events" else "id"
                inserted = conn.execute(text(
                    f"INSERT INTO pilot_ops.{table} ({','.join(fields)}) VALUES {values} "
                    f"ON CONFLICT DO NOTHING RETURNING {keys},xmin::text AS version"), params)
                ids = [dict(row) for row in inserted.mappings()]
                receipt[table].extend(ids)
                counts[table] += len(ids)
        counts["matched"] = 0
        for match in plan.get("matched", []):
            result = conn.execute(text("""
                UPDATE pilot_ops.reminders r SET details=CAST(:after AS jsonb)
                WHERE db_id=:db_id AND id=:id AND actor=:actor AND task_id=:task_id
                  AND details=CAST(:before AS jsonb)
                  AND NOT EXISTS (SELECT FROM pilot_ops.task_events t WHERE t.task_id=r.task_id)
            """), match)
            if result.rowcount != 1:
                raise ValueError("Reminder changed since review")
            counts["matched"] += 1
        if save_receipt:
            save_receipt(receipt)
    return counts
