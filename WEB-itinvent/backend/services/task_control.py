"""Projection for the live task dashboard. No descriptions, messages or file data."""
from datetime import datetime, timedelta, timezone
from uuid import uuid4

LOG = "hub_task_deadline_log"


def record_deadline(conn, task, due, actor, reason):
    before = task.get("due_at") or None
    if before == due:
        return
    conn.execute(
        f"""INSERT INTO {LOG}
        (id, task_id, previous_due, next_due, actor_id, actor_name, reason, changed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
        (str(uuid4()), task["id"], before, due, int(actor["id"]),
         actor.get("full_name") or actor.get("username") or "",
         str(reason or "").strip()[:500], datetime.now(timezone.utc).isoformat()),
    )


def projection(service, viewer, manage_all, visibility_columns, users):
    # The control reports are a bounded snapshot independent of the paged UI list.
    limit = 5000
    now = datetime.now(timezone.utc)
    since = (now - timedelta(days=16)).isoformat()
    columns = ", ".join(visibility_columns)
    items, events, states = [], [], []
    clauses, params, delegates = [], [], {}
    viewer_id = int(viewer["id"])
    if not manage_all:
        service._append_department_scope_visibility_clause(
            user=viewer, user_id=viewer_id, where_clauses=clauses, params=params,
            delegate_owner_ids=users.get_delegate_owner_ids(viewer_id),
        )
    if clauses:
        clauses = ["(" + " AND ".join(clauses) + " OR visibility_scope = 'global')"]
    where = service._analytics_where_sql(clauses)
    with service._db_conn() as conn:
        if service._uses_postgresql():
            conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        rows = conn.execute(
            f"""SELECT {columns}, title, status, created_at, due_at, completed_at, project_id
            FROM hub_tasks {where} ORDER BY updated_at DESC, id DESC LIMIT ?""", (*params, limit + 1)
        ).fetchall()
        projects = {r["id"]: r["name"] for r in conn.execute("SELECT id, name FROM hub_task_projects").fetchall()}
        for raw in rows[:limit]:
            task = dict(raw)
            if not manage_all and not service._task_user_can_view(
                task, viewer=viewer, user_id=viewer_id, delegate_user_ids_by_assignee=delegates
            ):
                continue
            items.append({
                **{k: task.get(k) for k in ("id", "title", "status", "created_at", "due_at", "completed_at",
                                            "project_id", "created_by_user_id", "controller_user_id")},
                "project_name": projects.get(task.get("project_id")),
                "assignee_user_ids": sorted(service._task_assignee_user_ids(task)),
            })
        coverage = None
        if service._use_app_db:
            marker = conn.execute(f"SELECT changed_at FROM {LOG} WHERE id = ?", ("coverage",)).fetchone()
            coverage = marker["changed_at"] if marker else None
            for offset in range(0, len(items), 350):
                ids = [t["id"] for t in items[offset:offset + 350]]
                params = (*ids, since)
                predicate = "task_id IN (" + ", ".join("?" for _ in ids) + ") AND changed_at >= ?"
                for table, fields, target in (
                    (LOG, "previous_due, next_due, actor_id, actor_name, reason", events),
                    ("hub_task_status_log", "old_status, new_status", states),
                ):
                    records = conn.execute(
                        f"SELECT task_id, changed_at, {fields} FROM {table} WHERE {predicate}", params
                    ).fetchall()
                    target.extend(dict(r) for r in records)
    ids = {int(i) for t in items for i in [*t["assignee_user_ids"], t["created_by_user_id"]] if i}
    names = users.get_user_names_by_ids(sorted(ids)) if ids else {}
    return {"items": items, "changes": events, "transitions": states,
            "people": {str(uid): full or login for uid, (login, full) in names.items()},
            "viewer": int(viewer["id"]), "coverage": coverage, "as_of": now.isoformat(),
            "truncated": len(rows) > limit}
