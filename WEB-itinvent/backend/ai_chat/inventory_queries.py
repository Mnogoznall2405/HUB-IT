"""Assistant inventory adapter. A PostgreSQL error never dispatches to a legacy pool."""
from functools import wraps

from backend.ai_chat.inventory_scope import catalog
from backend.database import queries as legacy
from backend.database.equipment_pg_context import equipment_backend
from backend.database.equipment_pg_integrations import InventoryQueries
from backend.database.equipment_pg_reads import _CARD, _ITEMS, _SEARCH, _STOCK


def _route(handler):
    @wraps(handler)
    def dispatch(*args, **kwargs):
        if equipment_backend() == "sqlserver":
            return getattr(legacy, handler.__name__)(*args, **kwargs)
        return handler(*args, **kwargs)
    return dispatch


def __getattr__(name):
    # Pure snapshot helpers are shared by both stores. Legacy writes are never a fallback.
    if name in {"equipment_change_snapshot", "transfer_owner_snapshot", "work_equipment_snapshot",
                "consumable_snapshot", "_is_usable_hub_part_no", "_normalize_hub_part_no_text"}:
        return getattr(legacy, name)
    if name in {"update_reviewed_work_note", "consume_consumable_stock", "set_consumable_stock_qty"}:
        if equipment_backend() == "sqlserver":
            return getattr(legacy, name)
    raise AttributeError(name)


@_route
def search_equipment_by_serial(search_term, db_id=None):
    return catalog(db_id).serial(search_term)


@_route
def search_equipment_universal(search_term, page=1, limit=50, db_id=None, type_no=None, field=None):
    return catalog(db_id).universal(search_term, page, limit, type_no, field)


@_route
def search_equipment_universal_terms(search_terms, *, limit_per_term=250, db_id=None, type_no=None):
    pg = catalog(db_id)
    rows = {}
    for term in dict.fromkeys(search_terms):
        if term.strip():
            for item in pg.universal(term, 1, limit_per_term, type_no, None)["equipment"]:
                rows.setdefault(item["id"], item)
    return list(rows.values())


@_route
def get_equipment_by_inv(inv_no, db_id=None):
    return catalog(db_id).card(str(inv_no))


@_route
def get_equipment_by_owner(owner_no, db_id=None):
    return catalog(db_id).assigned(owner_no)


@_route
def get_all_equipment(page=1, limit=50, db_id=None):
    return catalog(db_id).equipment(page, limit)


def printer_candidates(db_id, keywords):
    pg = catalog(db_id)
    return pg._rows(f"""
        SELECT {_SEARCH} {_ITEMS} {pg._scope()}
        AND concat_ws(' ', t.type_name, m.model_name, v.vendor_name) ILIKE ANY(CAST(:patterns AS text[]))
        ORDER BY i.inv_no, i.id
    """, patterns=[f"%{word}%" for word in keywords])


@_route
def resolve_pc_context_by_mac_or_hostname(mac_address, hostname, db_id=None):
    return InventoryQueries(catalog(db_id), None).resolve_pc_context_by_mac_or_hostname(mac_address, hostname)


@_route
def get_all_branches(db_id=None):
    return catalog(db_id).branches()


@_route
def get_branch_by_no(branch_no, db_id=None):
    return next((dict(branch_no=x["id"], branch_name=x["name"]) for x in get_all_branches(db_id)
                 if x["id"] == int(branch_no)), None)


@_route
def get_all_locations(db_id=None, branch_no=None, only_branch=False):
    return catalog(db_id).rooms(branch_no, only_branch=only_branch or branch_no is not None)


@_route
def get_location_by_no(loc_no, db_id=None):
    return next((x for x in get_all_locations(db_id) if x["loc_no"] == int(loc_no)), None)


@_route
def is_location_in_branch(loc_no, branch_no, db_id=None):
    if loc_no is None or branch_no is None:
        return False
    pg = catalog(db_id)
    return bool(pg._rows(f"""
        SELECT 1 FROM pilot_import.loc_branch j WHERE j.db_id=:db AND j.branch_no=:branch
        AND j.loc_no=:room {pg._scope("j.branch_no")} LIMIT 1
    """, branch=int(branch_no), room=int(loc_no)))


@_route
def get_all_statuses(db_id=None):
    return catalog(db_id).statuses()


@_route
def get_status_by_no(status_no, db_id=None):
    return next((x for x in get_all_statuses(db_id) if x["status_no"] == int(status_no)), None)


@_route
def get_all_equipment_types(db_id=None):
    pg = catalog(db_id)
    if pg.scope is None:
        return pg.types()
    return pg._rows(f"""
        SELECT t.ci_type, t.type_no, t.type_name FROM pilot_import.ci_types t
        WHERE t.db_id=:db AND EXISTS (SELECT 1 FROM pilot_import.items i WHERE i.db_id=t.db_id
            AND i.ci_type=t.ci_type AND i.type_no=t.type_no {pg._scope()})
        ORDER BY t.type_name, t.ci_type, t.type_no
    """)


@_route
def get_work_equipment_candidates(*, inv_no, serial, db_id):
    if not inv_no and not serial:
        return []
    pg = catalog(db_id)
    selector = "i.inv_no=:key" if inv_no else "lower(i.serial_no)=lower(:key)"
    return pg._rows(f"""
        SELECT {_CARD}, i.inv_no, o.owner_display_name, l.descr AS location_name
        {_ITEMS} {pg._scope()} AND {selector} LIMIT 2
    """, key=float(inv_no) if inv_no else serial)


@_route
def get_consumables_lookup(db_id=None, *, type_no=None, model_name=None, branch_no=None, loc_no=None,
                           only_positive_qty=True, limit=300, item_id=None, inv_no=None, search_text=None):
    pg = catalog(db_id)
    source = _STOCK + pg._scope()
    params = {"limit": max(1, min(int(limit or 300), 1000))}
    for key, value in (("id", item_id), ("type_no", type_no), ("branch_no", branch_no), ("loc_no", loc_no)):
        if value not in (None, ""):
            source += f" AND i.{key}=:{key}"
            params[key] = int(value)
    if only_positive_qty:
        source += " AND i.qty>0"
    if inv_no:
        source += " AND i.inv_no=:inv"
        params["inv"] = float(inv_no)
    if model_name:
        source += " AND strpos(lower(m.model_name), lower(:model))>0"
        params["model"] = model_name.strip()
    if search_text:
        cols = ("i.id", "i.inv_no", "i.part_no", "i.descr", "t.type_name", "m.model_name", "b.branch_name", "l.descr")
        source += " AND (" + " OR ".join(f"strpos(lower({col}::text),lower(:q))>0" for col in cols) + ")"
        params["q"] = search_text
    return pg._rows(f"""
        SELECT i.id, i.inv_no::text AS inv_no, i.type_no, t.type_name, i.model_no, m.model_name,
               coalesce(i.qty,0) AS qty, i.branch_no, b.branch_name, i.loc_no, l.descr AS location_name,
               i.part_no, i.descr AS description
        {source} ORDER BY m.model_name, b.branch_name, l.descr, i.id LIMIT :limit
    """, **params)


def _visible_owner(pg):
    if pg.scope is None:
        return "TRUE"
    return f"""EXISTS (SELECT 1 FROM pilot_import.items i WHERE i.db_id=o.db_id
        AND i.empl_no=o.owner_no AND i.ci_type=1 {pg._scope()})"""


@_route
def search_employees(search_term, page=1, limit=50, db_id=None):
    pg = catalog(db_id)
    if pg.scope is None:
        return pg.employees(search_term, page, limit)
    return pg._page(
        "o.owner_no, o.owner_display_name AS name, o.owner_dept AS department, count(i.inv_no) AS equipment_count",
        f"""FROM pilot_import.owners o JOIN pilot_import.items i ON i.db_id=o.db_id AND i.empl_no=o.owner_no
            AND i.ci_type=1 {pg._scope()} WHERE o.db_id=:db
            AND (o.owner_display_name ILIKE :q OR o.owner_dept ILIKE :q)
            GROUP BY o.owner_no, o.owner_display_name, o.owner_dept""",
        "o.owner_display_name, o.owner_no", page, limit, {"q": f"%{search_term}%"}, "employees",
    )


@_route
def get_owner_by_no(owner_no, db_id=None):
    pg = catalog(db_id)
    rows = pg._rows(f"""
        SELECT o.owner_no AS "OWNER_NO", o.owner_display_name AS "OWNER_DISPLAY_NAME",
               o.owner_dept AS "OWNER_DEPT", o.owner_email AS "OWNER_EMAIL", to_jsonb(o)->>'owner_login' AS "OWNER_LOGIN"
        FROM pilot_import.owners o WHERE o.db_id=:db AND o.owner_no=:owner AND {_visible_owner(pg)}
    """, owner=owner_no)
    return rows[0] if rows else None


@_route
def get_owner_email_by_no(owner_no, db_id=None):
    return (get_owner_by_no(owner_no, db_id) or {}).get("OWNER_EMAIL")


@_route
def find_owner_nos_by_identity(*, email=None, display_name=None, db_id=None, limit=3):
    pg = catalog(db_id)
    result = {"email": [], "name": []}
    for key, col, term in (("email", "owner_email", email), ("name", "owner_display_name", display_name)):
        if not (term or "").strip() or (key == "email" and "@" not in term):
            continue
        # A hidden namesake must never turn an ambiguous identity into a unique match.
        rows = pg._rows(f"""
            SELECT o.owner_no, {_visible_owner(pg)} AS visible FROM pilot_import.owners o
            WHERE o.db_id=:db AND lower(trim(o.{col}))=lower(:term) ORDER BY o.owner_no LIMIT :limit
        """, term=term.strip(), limit=max(2, min(int(limit), 10)))
        if key == "email" and any(not x["visible"] for x in rows):
            result["restricted_email"] = True
        if all(x["visible"] for x in rows):
            result[key] = [x["owner_no"] for x in rows]
    return result


@_route
def get_unique_owner_no_by_name(employee_name, db_id):
    rows = find_owner_nos_by_identity(display_name=employee_name, db_id=db_id)["name"]
    return rows[0] if len(rows) == 1 else None


@_route
def get_owner_no_by_name(employee_name, strict=True, db_id=None):
    return get_unique_owner_no_by_name(employee_name, db_id)


@_route
def get_owner_departments(limit=500, db_id=None):
    pg = catalog(db_id)
    return [x["dept"] for x in pg._rows(f"""
        SELECT DISTINCT trim(o.owner_dept) AS dept FROM pilot_import.owners o
        WHERE o.db_id=:db AND trim(o.owner_dept)<>'' AND {_visible_owner(pg)} ORDER BY dept LIMIT :limit
    """, limit=limit)]
