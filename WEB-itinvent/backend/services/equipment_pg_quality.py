"""Scoped inventory quality and photo queues. No live directory, OCR job or external calls."""
from collections import defaultdict

from backend.database.equipment_pg_reads import _ITEMS
from backend.database.equipment_pg_writes import EquipmentError
from backend.services import equipment_quality_service as quality
from backend.services import equipment_photo_review_service as review
from backend.services import equipment_photo_check_service as checks
from backend.services import equipment_photo_ocr_service as ocr


def _photo_rows(pg, *, queue=False, days=30):
    # Compare timestamps in Python using the same formatting as the uploader.
    columns = """
        i.inv_no::text AS inv_no, m.model_name, o.owner_display_name AS employee_name,
        b.branch_name, l.descr AS location_name, f.create_user AS created_by, c.*,
    """ if queue else "r.file_created_at AS analyzed_stamp, r.photo_type, r.serials_json,"
    # Keep column names unique when an unmarked photo has no matching state row.
    join = """
        LEFT JOIN pilot_import.ci_models m ON m.db_id=i.db_id AND m.model_no=i.model_no AND m.ci_type=i.ci_type
        LEFT JOIN pilot_import.owners o ON o.db_id=i.db_id AND o.owner_no=i.empl_no
        LEFT JOIN pilot_import.branches b ON b.db_id=i.db_id AND b.branch_no=i.branch_no
        LEFT JOIN pilot_import.locations l ON l.db_id=i.db_id AND l.loc_no=i.loc_no
    """ if queue else """
        LEFT JOIN pilot_ops.equipment_photo_ocr r
          ON r.db_id=f.db_id AND r.item_id=f.item_id AND r.file_no=f.file_no
    """
    when = """AND (c.rejected_at IS NOT NULL OR f.create_date >= localtimestamp - :days * interval '1 day')
              ORDER BY c.rejected_at DESC NULLS LAST, f.create_date DESC, f.file_no DESC LIMIT :cap""" if queue else ""
    return pg._rows(f"""
        SELECT {columns} i.id AS equipment_id, i.serial_no, f.file_no AS photo_id, f.create_date,
               c.file_created_at AS check_stamp, c.verified_at AS checked
        FROM pilot_import.files f
        JOIN pilot_import.items i ON i.id=f.item_id AND i.db_id=f.db_id AND i.ci_type=f.ci_type
        LEFT JOIN pilot_ops.equipment_photo_checks c
          ON c.db_id=f.db_id AND c.item_id=f.item_id AND c.file_no=f.file_no
        {join}
        WHERE i.db_id=:db AND i.ci_type=1 AND f.file_type=0 {pg._scope()} {when}
    """, days=days, cap=2 * review.SCAN_CAP)


def review_queue(pg, user, aliases, days, status=None, q="", limit=50, offset=0):
    photos = _photo_rows(pg, queue=True, days=days)
    counts = dict(rejected=0, unchecked=0, mine_rejected=0)
    items = []
    for row in photos:
        stamp = str(row["create_date"] or "")
        state = row if row["check_stamp"] == stamp else {}
        if state.get("verified_at"):
            continue
        own = checks.is_own_photo(state=state, created_at=stamp, created_by=row["created_by"],
                                  user_id=user.id, aliases=aliases)
        category = "rejected" if state.get("rejected_at") else "unchecked"
        if own and category == "unchecked":
            continue
        if own:
            counts["mine_rejected"] += 1
        counts[category] += 1
        if category != status:
            continue
        if state.get("rejected_at"):
            state["rejected_at"] = state["rejected_at"].isoformat()
        result = review._public_row(status=status, item_id=row["equipment_id"], file_no=row["photo_id"],
                                    created_at=stamp, state=state, created_by=row["created_by"] or "",
                                    own=own, mine=own, label=row)
        if review._matches_query(result, q.strip().casefold()):
            items.append(result)
    info = dict(reject_supported=True, scan_capped=len(photos) >= 2 * review.SCAN_CAP, since_days=days)
    if status is None:
        return {**info, **counts}
    return dict(**info, status=status, total=len(items), offset=offset, limit=limit, items=items[offset:offset+limit])


def _ocr_counts(pg):
    values = defaultdict(list)
    total = analyzed = 0
    for row in _photo_rows(pg):
        if ocr.is_placeholder_serial(row["serial_no"]):
            continue
        total += 1
        stamp = str(row["create_date"] or "")
        if row["analyzed_stamp"] != stamp:
            continue
        analyzed += 1
        verdict = ocr.compute_verdict(row["serial_no"], row["photo_type"], ocr._decode_serials(row["serials_json"]))
        verified = row["check_stamp"] == stamp and row["checked"] is not None
        values[row["equipment_id"]].append(ocr.apply_review(verdict, verified))
    return total, analyzed, {key: ocr.best_verdict(group) for key, group in values.items()}


def ocr_summary(pg):
    total, analyzed, results = _ocr_counts(pg)
    values = list(results.values())
    return dict(enabled=False, configured=False, store_available=True, photos_total=total, analyzed=analyzed,
                pending=total-analyzed, items_confirmed=values.count(ocr.VERDICT_MATCH),
                items_similar=values.count(ocr.VERDICT_SIMILAR), items_mismatch=values.count(ocr.VERDICT_MISMATCH))


def _visible(pg):
    return f"""
        WITH visible AS (
            SELECT i.id AS item_id, i.inv_no, i.serial_no, t.type_name, m.model_name,
                   o.owner_display_name AS employee_name, b.branch_name, l.descr AS location_name,
                   i.ip_address, i.mac_address, nullif(trim(i.ip_address),'') AS ip,
                   nullif(trim(i.mac_address),'') AS mac,
                   {quality._mac_clean_sql("i")} AS clean_mac,
                   {quality.serial_filled_sql("i")} AS filled, i.type_no,
                   coalesce(i.branch_no,0)<=0 OR coalesce(i.loc_no,0)<=0 AS no_room,
                   o.owner_no IS NULL OR o.owner_no<=0 AS no_owner, lower(trim(coalesce(i.part_no,''))) AS part,
                   NOT EXISTS (SELECT 1 FROM pilot_import.files f WHERE f.db_id=i.db_id AND f.item_id=i.id
                               AND f.file_type=0 AND f.ci_type=1) AS no_photo
            {_ITEMS} {pg._scope()}
        ), stats AS (
            SELECT *, count(*) OVER (PARTITION BY type_no) AS type_count,
                   count(*) FILTER (WHERE filled) OVER (PARTITION BY type_no) AS filled_count,
                   count(*) OVER (PARTITION BY upper(trim(serial_no))) AS serial_count,
                   count(*) OVER (PARTITION BY inv_no) AS inv_count,
                   count(*) FILTER (WHERE mac IS NOT NULL) OVER (PARTITION BY clean_mac) AS mac_count,
                   count(*) OVER (PARTITION BY ip) AS ip_count
            FROM visible
        )
    """


def _rules(pg):
    tests = {
        quality.RULE_NO_PHOTO: "no_photo",
        quality.RULE_NO_PART_NO: """part IN ('','-','—') OR
            (part LIKE '%не%найден%' AND part NOT LIKE '%нет в 1с%' AND part NOT LIKE '%нет в 1c%')""",
        quality.RULE_NO_OWNER: "no_owner",
        quality.RULE_NO_BRANCH_LOCATION: "no_room",
        quality.RULE_NO_SERIAL: f"""NOT filled AND type_no IS NOT NULL AND type_count>={quality.SERIAL_MIN_TYPE_ITEMS}
            AND filled_count*100>={quality.SERIAL_MIN_FILLED_PCT}*type_count""",
        quality.RULE_DUPLICATE_SERIAL: "filled AND serial_count>1",
        quality.RULE_DUPLICATE_INV_NO: "inv_no IS NOT NULL AND inv_count>1",
        quality.RULE_SERIAL_CYRILLIC: """filled AND serial_no COLLATE "C" ~ '[А-Яа-яЁё]'""",
        quality.RULE_SERIAL_ODD_CHARS: """filled AND serial_no COLLATE "C" ~ '[^-A-Za-z0-9._/А-Яа-яЁё]'""",
        quality.RULE_IP_NO_MAC: "ip IS NOT NULL AND mac IS NULL",
        quality.RULE_MAC_INVALID: """mac IS NOT NULL AND (length(clean_mac)%12<>0 OR clean_mac COLLATE "C" ~ '[^0-9A-F]')""",
        quality.RULE_DUPLICATE_MAC: "mac IS NOT NULL AND mac_count>1",
        quality.RULE_DUPLICATE_IP: "ip IS NOT NULL AND ip_count>1",
    }
    params = {}
    if pg.writable:
        _, _, results = _ocr_counts(pg)
        for key, verdict in quality._OCR_RULES.items():
            tests[key] = f"item_id=ANY(CAST(:{key} AS integer[]))"
            params[key] = [item for item, value in results.items() if value == verdict]
    return tests, params


def summary(pg):
    tests, params = _rules(pg)
    columns = ", ".join(f"count(*) FILTER (WHERE {sql}) AS {name}" for name, sql in tests.items())
    counts = pg._rows(f"{_visible(pg)} SELECT count(*) AS total, {columns} FROM stats", **params)[0]
    total = counts["total"]
    rules = []
    for meta in quality.RULES:
        count = counts.get(meta["rule"])
        pct = None if count is None else round(count*100/total, 1) if total else 0
        rules.append(dict(**meta, count=count, total=total, pct=pct, status="unknown" if count is None else "ok"))
    return dict(rules=rules, total=total, as_of=quality._now_iso(), cached=False)


def issues(pg, rule, limit, offset, q):
    if rule not in {m["rule"] for m in quality.RULES}:
        raise EquipmentError(404, "Неизвестное правило качества")
    tests, params = _rules(pg)
    answer = dict(rule=rule, limit=limit, offset=offset, status="unknown", items=[], total=0)
    if rule not in tests:
        return answer
    rows = pg._rows(f"""
        {_visible(pg)}, matches AS (
            SELECT *, row_number() OVER (ORDER BY inv_no NULLS FIRST, item_id) AS pos FROM stats
            WHERE ({tests[rule]}) AND (strpos(lower(inv_no::text), lower(:q))>0
                OR strpos(lower(serial_no),lower(:q))>0 OR strpos(lower(model_name),lower(:q))>0
                OR strpos(lower(employee_name),lower(:q))>0 OR :q='')
        )
        SELECT * FROM (SELECT count(*) AS total FROM matches) totals
        LEFT JOIN matches ON pos>:start AND pos<=:stop ORDER BY pos
    """, q=q.strip(), start=offset, stop=offset+limit, **params)
    items = [quality._public_issue({**r, "inv_no": str(int(r["inv_no"])) if r["inv_no"] is not None else ""})
             for r in rows if r["item_id"] is not None]
    for item in items:
        item["note"] = quality._network_note(rule, item)
    return {**answer, "status": "ok", "items": items, "total": rows[0]["total"]}
