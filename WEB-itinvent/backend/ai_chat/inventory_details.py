"""Catalog-bound reads used specifically by the assistant's ITinvent tools."""
from backend.ai_chat.inventory_scope import catalog
from backend.database import connection, equipment_pg_documents
from backend.database.equipment_pg_context import equipment_backend
from backend.database.equipment_pg_reads import PostgresEquipmentReads, _ITEMS, _ORDER, _SEARCH, _STOCK


def reader(database_id: str) -> PostgresEquipmentReads | None:
    if equipment_backend() == "sqlserver":
        return None
    pg = catalog(database_id)
    if pg is None or pg.db_id != database_id:
        raise PermissionError("Inventory catalog not available")
    return pg


def accessible(database_id: str) -> bool:
    try:
        pg = reader(database_id)
        return pg is None or pg.scope is None or bool(pg.scope)
    except PermissionError:
        return False


def wake_target(database_id: str, identifier: str) -> dict | None:
    """Resolve one exact visible item without exposing its owner or accepting an address."""
    pg = reader(database_id)
    key = str(identifier or "").strip()
    if pg is None or not key:
        return None
    rows = pg._rows(
        "SELECT i.id, i.inv_no, i.netbios_name, i.mac_address, i.branch_no "
        "FROM pilot_import.items i WHERE i.db_id=:db AND i.ci_type=1" + pg._scope()
        + " AND (upper(i.netbios_name)=upper(:key) OR upper(i.domain_name)=upper(:key) "
          "OR CAST(i.inv_no AS text)=:key) LIMIT 2", key=key,
    )
    if len(rows) != 1 or not rows[0].get("id"):
        return None
    return rows[0]


def equipment_page(pg, limit, *, branch=None, model=None, offset=0, stock=False, positive=False):
    """Count and page in one snapshot, after both catalog and branch checks."""
    source = (_STOCK if stock else _ITEMS) + pg._scope()
    params = {}
    if branch is not None:
        source += " AND lower(b.branch_name)=lower(:branch)"
        params["branch"] = branch
    if model is not None:
        source += " AND lower(trim(m.model_name))=lower(:model)"
        params["model"] = model
    if positive:
        source += " AND i.qty>0"
    columns = _SEARCH + ", i.descr AS description, i.qty, o.owner_email AS employee_email"
    return pg._page(columns, source, _ORDER, 1, limit, params, offset=offset)


def legacy_branch_model(database_id, branch, model, offset, limit):
    """Same field projection and paging order as the SQL Server branch list."""
    connection_db = connection.get_db(database_id)
    from backend.database.queries_new import QUERY_GET_EQUIPMENT_BY_BRANCH
    select, order, paging = QUERY_GET_EQUIPMENT_BY_BRANCH.partition("ORDER BY")
    if not order:
        raise RuntimeError("Branch projection has no page order")
    params = (branch, model) if model else (branch,)
    filtered = select + (" AND m.MODEL_NAME = ? " if model else "")
    total = connection_db.execute_query("SELECT COUNT(*) AS total FROM (" + filtered + ") rows_found", params)
    rows = connection_db.execute_query(filtered + order + paging, (*params, offset, limit))
    return {"equipment": rows, "total": total[0]["total"]}


def linked(database_id, inv_no, *, acts=False):
    pg = reader(database_id)
    if pg is None:
        from backend.database import equipment_act_history_reads as legacy

        read = legacy.get_equipment_acts_by_inv if acts else legacy.get_equipment_history_by_inv
        return read(inv_no, database_id) or {}

    key = "acts" if acts else "history"
    item = pg.card(str(inv_no))
    if item is None:
        return {"item_id": None, key: []}
    read = equipment_pg_documents.linked_documents if acts else equipment_pg_documents.history
    rows = read(pg, item["id"])
    if pg.scope is not None:
        # A visible card can have a document or past transfer from a different
        # branch. Do not expose that event's staff, text, or counts.
        fields = ("branch_no",) if acts else ("old_branch_no", "new_branch_no")
        rows = [row for row in rows if all(row[k] is None or row[k] in pg.scope for k in fields)]
    return {"item_id": item["id"], key: rows}


def models(database_id, query, limit):
    pg = reader(database_id)
    if pg is None:
        db = connection.get_db(database_id)
        query_param = f"%{query}%"
        sql = """
            SELECT TOP 100
                m.MODEL_NO as model_no,
                m.MODEL_NAME as model_name,
                t.TYPE_NAME as type_name,
                v.VENDOR_NAME as vendor_name
            FROM CI_MODELS m
            LEFT JOIN CI_TYPES t ON t.TYPE_NO = m.TYPE_NO AND t.CI_TYPE = m.CI_TYPE
            LEFT JOIN VENDORS v ON v.VENDOR_NO = m.VENDOR_NO
            WHERE m.CI_TYPE = 1
              AND (m.MODEL_NAME LIKE ? OR v.VENDOR_NAME LIKE ? OR t.TYPE_NAME LIKE ?)
            ORDER BY m.MODEL_NAME
        """
        rows = db.execute_query(sql, (query_param, query_param, query_param)) or []
        return rows, len(rows)

    source = """
        FROM pilot_import.ci_models m
        LEFT JOIN pilot_import.ci_types t ON t.db_id=m.db_id AND t.type_no=m.type_no AND t.ci_type=m.ci_type
        LEFT JOIN pilot_import.vendors v ON v.db_id=m.db_id AND v.vendor_no=m.vendor_no
        WHERE m.db_id=:db AND m.ci_type=1
        AND (m.model_name ILIKE :q OR v.vendor_name ILIKE :q OR t.type_name ILIKE :q)
    """
    if pg.scope is not None:
        source += f""" AND EXISTS (SELECT 1 FROM pilot_import.items i
            WHERE i.db_id=m.db_id AND i.ci_type=m.ci_type AND i.model_no=m.model_no {pg._scope()})"""
    page = pg._page("m.model_no, m.model_name, t.type_name, v.vendor_name", source,
                    "m.model_name, m.model_no", 1, limit, {"q": f"%{query}%"})
    return page["equipment"], page["total"]


def vendors(database_id, query, limit):
    pg = reader(database_id)
    if pg is None:
        sql = "SELECT TOP 500 v.VENDOR_NO as vendor_no, v.VENDOR_NAME as vendor_name FROM VENDORS v ORDER BY v.VENDOR_NAME"
        rows = connection.get_db(database_id).execute_query(sql, ()) or []
        rows = [r for r in rows if isinstance(r, dict) and query in str(r.get("vendor_name") or "").lower()]
        return rows, len(rows)

    source = """
        FROM pilot_import.vendors v WHERE v.db_id=:db
        AND strpos(lower(coalesce(v.vendor_name,'')), lower(:q))>0
    """
    if pg.scope is not None:
        source += f""" AND EXISTS (
            SELECT 1 FROM pilot_import.ci_models m JOIN pilot_import.items i
            ON i.db_id=m.db_id AND i.ci_type=m.ci_type AND i.model_no=m.model_no
            WHERE m.db_id=v.db_id AND m.vendor_no=v.vendor_no AND i.ci_type IN (1,4) {pg._scope()})"""
    page = pg._page("v.vendor_no, v.vendor_name", source, "v.vendor_name, v.vendor_no", 1, limit, {"q": query})
    return page["equipment"], page["total"]


def exact_owners(database_id, normalized, is_localpart):
    pg = reader(database_id)
    if pg is None:
        return connection.get_db(database_id).execute_query(
            """
            SELECT TOP 20
                o.OWNER_NO,
                o.OWNER_DISPLAY_NAME,
                o.OWNER_DEPT,
                o.OWNER_EMAIL,
                o.OWNER_LOGIN
            FROM OWNERS o
            WHERE LOWER(LTRIM(RTRIM(COALESCE(o.OWNER_LOGIN, '')))) = LOWER(?)
               OR LOWER(LTRIM(RTRIM(COALESCE(o.OWNER_EMAIL, '')))) = LOWER(?)
               OR (? = '1' AND LOWER(LTRIM(RTRIM(COALESCE(o.OWNER_EMAIL, '')))) LIKE LOWER(? + '@%'))
            ORDER BY o.OWNER_NO
            """,
            (normalized, normalized, "1" if is_localpart else "0", normalized if is_localpart else ""),
        )

    # Establish precedence and uniqueness over the entire catalog before
    # applying visibility. No field of a hidden namesake leaves PostgreSQL.
    from backend.ai_chat.inventory_queries import _visible_owner

    return pg._rows(f"""
        WITH candidates AS (
            SELECT o.owner_no, o.owner_display_name, o.owner_dept, o.owner_email,
                   to_jsonb(o)->>'owner_login' AS owner_login, {_visible_owner(pg)} AS visible,
                   CASE WHEN lower(trim(to_jsonb(o)->>'owner_login'))=lower(:q) THEN 1
                        WHEN lower(trim(o.owner_email))=lower(:q) THEN 2
                        WHEN :localpart AND strpos(o.owner_email, '@')>1
                             AND lower(split_part(trim(o.owner_email),'@',1))=lower(:q) THEN 3 END AS strength
            FROM pilot_import.owners o WHERE o.db_id=:db
        ), ranked AS (
            SELECT *, min(strength) OVER () AS best, count(*) OVER (PARTITION BY strength)>1 AS ambiguous
            FROM candidates WHERE strength IS NOT NULL
        )
        SELECT owner_no, owner_display_name, owner_dept, owner_email, owner_login, ambiguous
        FROM ranked WHERE visible AND strength=best ORDER BY owner_no LIMIT 20
    """, q=normalized, localpart=is_localpart)


async def compare_uncached(pg, service):
    # The portal's summary and persisted snapshots are keyed by database
    # alone. Build under the vetted catalog in the actual event-loop thread,
    # including when run_coroutine() had to start a new worker.
    from backend.database.equipment_pg_context import bind

    if pg.scope is not None or pg.writable:
        raise PermissionError("An unrestricted read catalog is required")
    with bind(pg):
        return await service._build_employee_compare_summary(db_id=pg.db_id)


def employee_hosts(context, database_id, *, login="", hostname="", mac=""):
    """Use only the portal's scoped projection, never unscoped host snapshots."""
    from dataclasses import replace
    from backend.ai_chat.tools.computers import MAX_SEARCH_LIMIT, search_computers
    from backend.services.inventory_read import normalize_mac

    normalized_mac = normalize_mac(mac)
    if mac and len(normalized_mac) != 12:
        return []
    term = login or normalized_mac or hostname
    if not term:
        return []
    payload = search_computers(
        context=replace(context, effective_database_id=database_id),
        query=term, fields="user" if login else "identity", limit=MAX_SEARCH_LIMIT,
    )
    items = list(payload.get("items") or [])
    if not login and (payload.get("has_more") or payload.get("truncated")
                      or int(payload.get("total") or 0) > len(items)):
        return []
    matches = []
    for item in items:
        if not isinstance(item, dict) or item.get("database_id") != database_id or item.get("is_unassigned"):
            continue
        if login:
            accounts = {str(item.get(key) or "").strip().casefold() for key in ("current_user", "user_login")} - {""}
            if accounts != {login.casefold()}:
                continue
        elif normalized_mac:
            if normalize_mac(item.get("mac_address")) != normalized_mac:
                continue
        elif str(item.get("hostname") or "").strip().casefold() != hostname.casefold():
            continue
        matches.append(item)
    return matches if login or len(matches) == 1 else []
