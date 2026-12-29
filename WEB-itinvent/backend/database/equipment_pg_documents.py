"""Documents, change history and attachments of the read-only IT Invent snapshot."""
from datetime import timedelta

from backend.database.equipment_act_history_reads import _group_act_rows
from backend.database.equipment_pg_reads import PostgresEquipmentReads
from backend.utils.inv_no import normalize_inv_no_token


def _history_side(side):
    # Only the two fixed suffixes of CI_HISTORY are used to construct identifiers.
    return f"""
        h.empl_no_{side} AS {side}_employee_no, o_{side}.owner_display_name AS {side}_employee_name,
        h.branch_no_{side} AS {side}_branch_no, b_{side}.branch_name AS {side}_branch_name,
        h.loc_no_{side} AS {side}_loc_no, l_{side}.descr AS {side}_location_name,
        h.status_no_{side} AS {side}_status_no, s_{side}.descr AS {side}_status_name,
        h.serial_no_{side} AS {side}_serial_no, h.inv_no_{side} AS {side}_inv_no,
        h.type_no_{side} AS {side}_type_no, t_{side}.type_name AS {side}_type_name,
        h.model_no_{side} AS {side}_model_no, m_{side}.model_name AS {side}_model_name
    """


def _history_joins(side):
    return f"""
        LEFT JOIN pilot_import.owners o_{side} ON o_{side}.db_id=h.db_id AND o_{side}.owner_no=h.empl_no_{side}
        LEFT JOIN pilot_import.branches b_{side} ON b_{side}.db_id=h.db_id AND b_{side}.branch_no=h.branch_no_{side}
        LEFT JOIN pilot_import.locations l_{side} ON l_{side}.db_id=h.db_id AND l_{side}.loc_no=h.loc_no_{side}
        LEFT JOIN pilot_import.status s_{side} ON s_{side}.db_id=h.db_id AND s_{side}.status_no=h.status_no_{side}
        LEFT JOIN pilot_import.ci_types t_{side} ON t_{side}.db_id=h.db_id
            AND t_{side}.ci_type=1 AND t_{side}.type_no=h.type_no_{side}
        LEFT JOIN pilot_import.ci_models m_{side} ON m_{side}.db_id=h.db_id
            AND m_{side}.ci_type=1 AND m_{side}.model_no=h.model_no_{side}
    """


_HISTORY = f"""
    SELECT h.hist_id, h.item_id, h.ch_date, h.ch_user, h.ch_comment,
           {_history_side('old')}, {_history_side('new')}
    FROM pilot_import.ci_history h
    {_history_joins('old')}
    {_history_joins('new')}
"""


def history(pg: PostgresEquipmentReads, item_id, *, include_archive=False):
    if include_archive and pg.writable and pg.scope is None:
        # Only the unrestricted administrator path may traverse old catalogs.
        return pg._rows(f"""
            WITH RECURSIVE chain(db_id,id) AS (
                SELECT db_id,id FROM pilot_import.items WHERE db_id=:db AND id=:item AND ci_type=1
                UNION
                SELECT r.db_id,r.id FROM pilot_import.item_records r JOIN chain c
                  ON r.archive_target=c.db_id AND r.archive_item=c.id WHERE r.ci_type=1
            )
            {_HISTORY}
            JOIN chain c ON c.db_id=h.db_id AND c.id=h.item_id
            ORDER BY h.ch_date DESC NULLS LAST,h.hist_id DESC
        """, item=item_id)
    return pg._rows(f"""
        {_HISTORY}
        JOIN pilot_import.items i ON i.db_id=h.db_id AND i.id=h.item_id AND i.ci_type=1
        WHERE h.db_id=:db AND h.item_id=:item {pg._scope()}
        ORDER BY h.ch_date DESC NULLS LAST, h.hist_id DESC
    """, item=item_id)


def employee_history(pg, owner_no, date_from, date_to, direction, q, page, limit):
    conditions = ["h.db_id=:db", "h.empl_no_old IS DISTINCT FROM h.empl_no_new"]
    params = {"owner": owner_no}
    if direction == "incoming":
        conditions.append("h.empl_no_new=:owner")
    elif direction == "outgoing":
        conditions.append("h.empl_no_old=:owner")
    else:
        conditions.append(":owner IN (h.empl_no_new, h.empl_no_old)")
    if date_from:
        conditions.append("h.ch_date>=:start")
        params["start"] = date_from
    if date_to:
        conditions.append("h.ch_date<:end_date")
        params["end_date"] = date_to + timedelta(days=1)
    events = f"""
        SELECT h.hist_id, h.item_id, h.ch_date, h.ch_user, h.ch_comment,
               CASE WHEN incoming THEN 'incoming' ELSE 'outgoing' END AS direction,
               old_employee_no, old_employee_name, new_employee_no, new_employee_name,
               coalesce(CASE WHEN incoming THEN new_inv_no ELSE old_inv_no END, i.inv_no) AS inv_no,
               coalesce(nullif(trim(CASE WHEN incoming THEN new_serial_no ELSE old_serial_no END), ''),
                        i.serial_no) AS serial_no,
               coalesce(nullif(CASE WHEN incoming THEN new_model_name ELSE old_model_name END, ''),
                        m.model_name) AS model_name,
               coalesce(nullif(CASE WHEN incoming THEN new_type_name ELSE old_type_name END, ''),
                        t.type_name) AS type_name,
               i.inv_no AS current_inv_no,
               CASE WHEN incoming THEN new_branch_name ELSE old_branch_name END AS branch_name,
               CASE WHEN incoming THEN new_location_name ELSE old_location_name END AS location_name
        FROM (
            SELECT event.*, event.new_employee_no=:owner AS incoming
            FROM ({_HISTORY} WHERE {' AND '.join(conditions)}) event
        ) h
        LEFT JOIN pilot_import.items i ON i.db_id=:db AND i.id=h.item_id
        LEFT JOIN pilot_import.ci_models m ON m.db_id=i.db_id AND m.ci_type=i.ci_type AND m.model_no=i.model_no
        LEFT JOIN pilot_import.ci_types t ON t.db_id=i.db_id AND t.ci_type=i.ci_type AND t.type_no=i.type_no
        WHERE true {pg._scope()}
    """
    search = ""
    if q.strip():
        search = """WHERE model_name ILIKE :q ESCAPE '~' OR CAST(inv_no AS text) ILIKE :q ESCAPE '~'
                    OR serial_no ILIKE :q ESCAPE '~'"""
        params["q"] = "%" + q.strip().replace("~", "~~").replace("%", "~%").replace("_", "~_") + "%"
    result = pg._page("*", f"FROM ({events}) events {search}", "ch_date DESC NULLS LAST, hist_id DESC",
                      page, limit, params, key="history")
    result.pop("pages")
    return {**result, "owner_no": owner_no, "limit": limit}


_DOC = """
    d.doc_no, d.doc_number, d.doc_date, d.type_no, coalesce(t.type_name,'') AS type_name,
    b.branch_name, l.descr AS location_name, o.owner_display_name AS employee_name
"""
_DIMENSIONS = """
    LEFT JOIN pilot_import.branches b ON b.db_id=d.db_id AND b.branch_no=d.branch_no
    LEFT JOIN pilot_import.locations l ON l.db_id=d.db_id AND l.loc_no=d.loc_no
    LEFT JOIN pilot_import.owners o ON o.db_id=d.db_id AND o.owner_no=d.empl_no
    LEFT JOIN pilot_import.ci_types t ON t.db_id=d.db_id AND t.ci_type=10 AND t.type_no=d.type_no
"""
_LINKS = """
    FROM pilot_import.docs_list dl
    JOIN pilot_import.items i ON i.db_id=dl.db_id AND i.id=dl.item_id AND i.ci_type=1
    WHERE dl.db_id=d.db_id AND dl.doc_no=d.doc_no AND (dl.ci_type=1 OR dl.ci_type IS NULL)
"""
_FILE = "f.db_id=d.db_id AND f.ci_type=10 AND f.item_id=d.doc_no AND octet_length(f.file_data)>0"
_HAS_FILE = f"EXISTS (SELECT 1 FROM pilot_import.files f WHERE {_FILE})"
_ACT = """(d.doc_number ILIKE '%акт%' OR d.addinfo ILIKE '%акт%'
           OR d.doc_number ILIKE '%перемещ%' OR d.addinfo ILIKE '%перемещ%')"""
_LATEST = "d.doc_date DESC NULLS LAST, d.create_date DESC NULLS LAST, d.doc_no DESC"


def _doc_scope(pg):
    if pg.scope is None:
        return ""
    return f"""AND (d.branch_no=ANY(CAST(:allowed AS integer[]))
                   OR EXISTS (SELECT 1 {_LINKS} {pg._scope()}))"""


def linked_documents(pg, item_id):
    return pg._rows(f"""
        SELECT {_DOC}, d.db_id, dl.item_id, dl.ci_type, d.comp_no, d.branch_no, d.loc_no, d.empl_no,
               d.suppl_no, d.doc_summ, d.addinfo AS add_info, d.create_date, d.create_user_name,
               d.ch_date, d.ch_user, {_HAS_FILE} AS has_file
        FROM pilot_import.docs d
        JOIN pilot_import.docs_list dl ON dl.db_id=d.db_id AND dl.doc_no=d.doc_no
        JOIN pilot_import.items i ON i.db_id=dl.db_id AND i.id=dl.item_id AND i.ci_type=1
        {_DIMENSIONS}
        WHERE d.db_id=:db AND dl.item_id=:item AND (dl.ci_type=1 OR dl.ci_type IS NULL) {pg._scope()}
        ORDER BY {_LATEST}
    """, item=item_id)


def search_acts(pg, query, limit):
    term = query.strip() if len(query.strip()) >= 2 else ""
    params = {"limit": limit}
    match, priority, act = "", "", _ACT
    if term:
        params["term"] = "%" + term + "%"
        match = "d.doc_number ILIKE :term OR o.owner_display_name ILIKE :term"
        if term.isdecimal():
            params["number"] = term
            match += " OR CAST(d.doc_no AS text)=ltrim(:number, '0')"
            act = f"""({act} OR (d.doc_number=:number AND EXISTS (
                      SELECT 1 FROM pilot_import.files f WHERE {_FILE} AND ltrim(f.file_name) ILIKE 'акт%')))"""
            priority = "CASE WHEN d.doc_number=:number THEN 0 ELSE 1 END,"
        match = f"AND ({match})"
    # Limit documents first so the last multi-item document is never cut in half.
    rows = pg._rows(f"""
        WITH selected AS (
            SELECT {_DOC}, {_HAS_FILE} AS has_file,
                   row_number() OVER (ORDER BY {priority} d.doc_date DESC NULLS LAST, d.doc_no DESC) AS seq
            FROM pilot_import.docs d {_DIMENSIONS}
            WHERE d.db_id=:db AND {act} {match} {_doc_scope(pg)}
                AND EXISTS (SELECT 1 {_LINKS})
            ORDER BY seq LIMIT :limit
        )
        SELECT d.*, linked.* FROM selected d
        LEFT JOIN LATERAL (
            SELECT i.id AS item_id, CAST(i.inv_no AS text) AS inv_no, i.serial_no, m.model_name
            FROM pilot_import.docs_list dl
            JOIN pilot_import.items i ON i.db_id=dl.db_id AND i.id=dl.item_id AND i.ci_type=1
            LEFT JOIN pilot_import.ci_models m ON m.db_id=i.db_id AND m.ci_type=1 AND m.model_no=i.model_no
            WHERE dl.db_id=:db AND dl.doc_no=d.doc_no AND (dl.ci_type=1 OR dl.ci_type IS NULL) {pg._scope()}
        ) linked ON true
        ORDER BY d.seq, linked.item_id
    """, **params)
    acts, _ = _group_act_rows(rows, safe_limit=limit)
    by_doc = {row["doc_no"]: row for row in rows}
    for act in acts:
        row = by_doc[act["doc_no"]]
        act.update(db_id=pg.db_id, type_name=row["type_name"], has_file=row["has_file"])
    return {"query": term, "total": len(acts), "acts": acts, "truncated": len(acts) >= limit}

# Match the assignment rules in equipment_current_act_reads.lookup_current_acts.
# Only a real change of owner starts a new period. A location edit must not do so.
_CURRENT = f"""
    assignments AS (
        SELECT DISTINCT ON (h.item_id) h.item_id, h.ch_date AS since,
               lower(ltrim(coalesce(h.ch_comment,''))) AS note
        FROM pilot_import.ci_history h
        JOIN visible i ON i.id=h.item_id AND i.empl_no=h.empl_no_new
        WHERE h.db_id=:db AND h.empl_no_old IS DISTINCT FROM h.empl_no_new
        ORDER BY h.item_id, h.ch_date DESC NULLS LAST, h.hist_id DESC
    ),
    current_docs AS (
        SELECT DISTINCT ON (i.id) i.id, d.doc_no, d.doc_number, d.doc_date
        FROM visible i
        JOIN pilot_import.docs_list dl ON dl.db_id=i.db_id AND dl.item_id=i.id
        JOIN pilot_import.docs d ON d.db_id=dl.db_id AND d.doc_no=dl.doc_no
        LEFT JOIN pilot_import.owners recipient ON recipient.db_id=d.db_id AND recipient.owner_no=d.empl_no
        LEFT JOIN assignments a ON a.item_id=i.id
        CROSS JOIN LATERAL (
            SELECT lower(ltrim(coalesce(d.addinfo,''))) AS info,
                   ('[^0-9]' || d.doc_no || '([^0-9]|$)') AS bounded_no
        ) x
        WHERE (dl.ci_type=1 OR dl.ci_type IS NULL) AND i.empl_no IS NOT NULL
          AND {_ACT} AND coalesce(d.doc_number,'') NOT ILIKE '%аннулир%'
          AND x.info NOT LIKE '%аннулир%' AND {_HAS_FILE}
          AND (
            d.empl_no=i.empl_no
            OR (d.empl_no IS NOT NULL AND i.full_name=lower(trim(recipient.owner_display_name)))
            OR (d.empl_no IS NOT NULL AND d.doc_date::date>=a.since::date AND i.surname IS NOT NULL
                AND (x.info LIKE ('передача:%→ ' || i.surname || '%')
                     OR x.info LIKE ('передача:%-> ' || i.surname || '%')
                     OR x.info LIKE ('акт ' || d.doc_no || ' % - ' || i.surname || '%')))
            OR (d.empl_no IS NULL AND a.since IS NOT NULL AND (
                a.note ~ ('^акт №?' || d.doc_no || '([^0-9]|$)')
                OR d.create_date>=a.since
                OR (i.surname IS NOT NULL AND (
                    (a.note LIKE 'акт%' AND a.note ~ x.bounded_no AND strpos(a.note,i.surname)>0)
                    OR (x.info LIKE 'акт%' AND x.info ~ x.bounded_no AND strpos(x.info,i.surname)>0)
                    OR (d.create_date>=a.since-interval '10 minutes' AND d.doc_date::date=a.since::date
                        AND strpos(x.info,i.surname)>0)
                ))
            ))
          )
        ORDER BY i.id, {_LATEST}
    )
"""


def current_acts(pg, item_ids):
    if not item_ids:
        return []
    rows = pg._rows(f"""
        WITH visible AS (
            SELECT i.db_id, i.id, i.empl_no,
                   nullif(lower(trim(o.owner_display_name)), '') AS full_name,
                   nullif(lower(trim(o.owner_lname)), '') AS surname
            FROM pilot_import.items i
            LEFT JOIN pilot_import.owners o ON o.db_id=i.db_id AND o.owner_no=i.empl_no
            WHERE i.db_id=:db AND i.ci_type=1 AND i.id=ANY(CAST(:ids AS integer[])) {pg._scope()}
        ), {_CURRENT},
        photos AS (
            SELECT f.item_id, count(*) AS photo_count FROM pilot_import.files f
            JOIN visible i ON i.id=f.item_id AND i.db_id=f.db_id
            WHERE f.file_type=0 AND f.ci_type=1 GROUP BY f.item_id
        )
        SELECT i.id AS item_id, c.doc_no IS NOT NULL AS available,
               c.doc_no, c.doc_number, c.doc_date, coalesce(p.photo_count,0) AS photo_count
        FROM visible i LEFT JOIN current_docs c ON c.id=i.id LEFT JOIN photos p ON p.item_id=i.id
    """, ids=list(item_ids))
    by_id = {row["item_id"]: row for row in rows}
    return [by_id[n] for n in item_ids if n in by_id]


def document_file(pg, doc_no, item_id, inv_no, *, inspect=False):
    # A human document number can point at a completely different DOC_NO.
    # Require the actual document, its own attachment and any supplied item hints.
    try:
        number = int(doc_no)
    except (TypeError, ValueError):
        return None
    params = {"doc": number}
    hints = ""
    if item_id is not None:
        hints += " AND i.id=:item"
        params["item"] = item_id
    if inv_no:
        token = normalize_inv_no_token(inv_no, strict_digits=True)
        if not token:
            return None
        hints += " AND i.inv_no=:inv"
        params["inv"] = float(token)
    candidates = f"SELECT DISTINCT i.id {_LINKS} {hints} {pg._scope()}"
    if hints:
        hints = f"AND EXISTS ({candidates})"
    source = f"""
        FROM pilot_import.docs d LEFT JOIN pilot_import.files f ON {_FILE}
        WHERE d.db_id=:db AND d.doc_no=:doc {_doc_scope(pg)} {hints}
    """
    if inspect:
        rows = pg._rows(f"""
            SELECT f.file_no, octet_length(f.file_data) AS size_bytes,
                   ARRAY({candidates} ORDER BY i.id) AS ids {source}
            ORDER BY f.file_no
        """, **params)
        if not rows:
            return None
        files = [r for r in rows if r["file_no"] is not None]
        ids = rows[0]["ids"]
        resolved = ids[0] if inv_no and ids else item_id
        return {
            "doc_no": doc_no, "item_id": resolved, "candidate_item_ids": ids,
            "docs_list_error": None,
            "tables": [
                {"table": "FILES", "filter_supported": True, "rows_found": len(files),
                 "columns": ["FILE_NO", "FILE_DATA"], "rows": [
                     {"non_null_fields": 2, "fields": [
                         {"column": "FILE_NO", "kind": "int", "sample": str(r["file_no"])},
                         {"column": "FILE_DATA", "kind": "bytes", "length": r["size_bytes"]}]}
                     for r in files]},
                {"table": "DOCS", "filter_supported": True, "rows_found": 1,
                 "columns": ["DOC_NO"], "rows": [{"non_null_fields": 1, "fields": [
                     {"column": "DOC_NO", "kind": "int", "sample": str(number)}]}]},
            ],
        }
    rows = pg._rows(f"""
        SELECT f.file_name, f.file_data {source} AND f.file_no IS NOT NULL
        ORDER BY (substring(f.file_data FROM 1 FOR 5)=convert_to('%PDF-','UTF8')) DESC,
                 f.create_date DESC NULLS LAST, f.file_no DESC LIMIT 1
    """, **params)
    if not rows:
        return None
    data = bytes(rows[0]["file_data"])
    offset = data.find(b"%PDF-", 0, 4096)
    return {"file_bytes": data[offset:] if offset > 0 else data, "file_name": rows[0]["file_name"],
            "source_table": "FILES", "storage": "blob"}


_PHOTOS = """
    FROM pilot_import.items i LEFT JOIN pilot_import.files f
      ON f.db_id=i.db_id AND f.ci_type=i.ci_type AND f.item_id=i.id AND f.file_type=0
    WHERE i.db_id=:db AND i.id=:item AND i.ci_type=1
"""


def photos(pg, item_id):
    rows = pg._rows(f"""
        SELECT f.file_no, coalesce(f.file_name,'') AS file_name, coalesce(f.file_descr,'') AS description,
               coalesce(f.file_size,0) AS size_mb, f.file_small_image_data IS NOT NULL AS has_thumb,
               f.create_date, coalesce(f.create_user,'') AS created_by
        {_PHOTOS} {pg._scope()} ORDER BY f.create_date DESC NULLS LAST, f.file_no DESC
    """, item=item_id)
    if not rows:
        return None
    for row in rows:
        row["created_at"] = str(row.pop("create_date") or "")
    return [row for row in rows if row["file_no"] is not None]


def photo_content(pg, item_id, file_no, thumb):
    blob = "coalesce(f.file_small_image_data,f.file_data)" if thumb else "f.file_data"
    rows = pg._rows(f"""
        SELECT f.file_name, {blob} AS data {_PHOTOS} AND f.file_no=:file {pg._scope()}
    """, item=item_id, file=file_no)
    return rows[0] if rows else None
