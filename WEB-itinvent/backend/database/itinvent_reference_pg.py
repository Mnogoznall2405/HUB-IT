"""Shared PostgreSQL inventory catalogs. All SQL identifiers come from the fixed schema."""
from collections import Counter

from backend.database import itinvent_reference_writes as rules
from backend.database.equipment_pg_reads import _ACTIVE_MODEL
from backend.database.equipment_pg_writes import EquipmentError, execute

Error = rules.ReferenceDataError
_FIELDS = {
    "vendors": ("vendors", "vendor_no", "vendor_name"),
    "branches": ("branches", "branch_no", "branch_name"),
    "statuses": ("status", "status_no", "descr"),
    "locations": ("locations", "loc_no", "descr"),
    "types": ("ci_types", "type_no", "type_name"),
    "models": ("ci_models", "model_no", "model_name"),
}
_SCOPED = ("types", "models")
_LABELS = {**rules._TABLE_LABELS, "ARCHIVE": "архив карточек", "HISTORY": "история изменений"}


def _category(kind, value):
    if kind in _SCOPED:
        return rules._ci_type(1 if value is None else value)
    return None


def _keys(kind, row):
    name = " ".join((row["name"] or "").casefold().split())
    if kind == "locations":
        return [(name, branch) for branch in row["branch_nos"] or [None]]
    return [(name, row.get("type_no"))]


def _counts(kind):
    # Count each relationship once per source. Location-to-branch links belong to
    # the room itself and block removal of the branch, not of an otherwise empty room.
    parts = []
    for table, column, scoped in rules._USAGE[kind]:
        condition = " AND ci_type=:ci" if scoped else ""
        parts.append(f"""SELECT {column} AS id, '{table}' AS source, count(*) AS n
            FROM pilot_import.{table} WHERE db_id=:db {condition} GROUP BY 1""")
    if kind == "vendors":
        parts.append("""SELECT m.vendor_no, 'CARDS', count(*) FROM pilot_import.items i
            JOIN pilot_import.ci_models m USING(db_id,ci_type,model_no)
            WHERE i.db_id=:db GROUP BY 1""")
    else:
        _, key, _ = _FIELDS[kind]
        ci = "AND ci_type=:ci" if kind in _SCOPED else ""
        parts.append(f"""SELECT {key}, 'ARCHIVE', count(*) FROM pilot_import.item_records
            WHERE db_id=:db AND archive_target IS NOT NULL {ci} GROUP BY 1""")
        history = []
        for side in ("old", "new"):
            ci = f"AND coalesce(ci_type_{side},:ci)=:ci" if kind in _SCOPED else ""
            history.append(f"""SELECT hist_id, {key}_{side} AS id FROM pilot_import.ci_history
                WHERE db_id=:db {ci}""")
        parts.append(f"""SELECT id, 'HISTORY', count(*) FROM ({" UNION ".join(history)}) h GROUP BY 1""")
    return " UNION ALL ".join(parts)


def _select(kind):
    table, pk, label = _FIELDS[kind]
    extra = ", r.ci_type" if kind in _SCOPED else ""
    join = ""
    if kind == "models":
        extra += ", r.type_no, r.vendor_no, t.type_name, v.vendor_name"
        join = """LEFT JOIN pilot_import.ci_types t ON t.db_id=r.db_id AND t.ci_type=r.ci_type
                    AND t.type_no=r.type_no
                  LEFT JOIN pilot_import.vendors v ON v.db_id=r.db_id AND v.vendor_no=r.vendor_no"""
    elif kind == "locations":
        extra = """, ARRAY(SELECT DISTINCT b.branch_no FROM pilot_import.loc_branch b
                WHERE b.db_id=r.db_id AND b.loc_no=r.loc_no ORDER BY 1) AS branch_nos"""
    scope = " AND r.ci_type=:ci" if kind in _SCOPED else ""
    if kind == "models":
        scope += " AND " + _ACTIVE_MODEL.replace("m.", "r.")
    return f"""WITH links AS ({_counts(kind)}),
        totals AS (SELECT id, jsonb_object_agg(source,n) AS counts FROM links GROUP BY id)
        SELECT r.{pk} AS id, r.{label} AS name, CAST(r.xmin AS text) AS revision,
               totals.counts {extra} FROM pilot_import.{table} r {join}
        LEFT JOIN totals ON totals.id=r.{pk}
        WHERE r.db_id=:db {scope} ORDER BY r.{label},r.{pk}"""


def _rows(query, kind, ci):
    rows = [dict(row) for row in query(_select(kind), ci=ci)]
    keys = Counter(key for row in rows for key in _keys(kind, row))
    for row in rows:
        counts = row.pop("counts") or {}
        row["card_count"] = counts.pop("CARDS", counts.get("ITEMS", 0))
        row["usage_total"] = sum(counts.values())
        row["usage"] = [{"table": k, "label": _LABELS[k], "count": n} for k, n in counts.items()]
        row["duplicate"] = any(keys[k] > 1 for k in _keys(kind, row))
        if kind == "models" and row["duplicate"]:
            row["duplicate_key"] = _keys(kind, row)[0][0]
    return rows


def _find(rows, number):
    found = [r for r in rows if r["id"] == number]
    if not found:
        raise Error("not_found", "Запись не найдена")
    if len(found) > 1:
        raise Error("duplicate", "Неоднозначный код записи")
    return found[0]


class PostgresReferences:
    def __init__(self, pg, user):
        self.pg, self.user = pg, user

    def list_references(self, kind, db_id, *, ci_type=None, type_no=None, branch_no=None, q=None):
        rules._check_kind(kind)
        rows = _rows(self.pg._rows, kind, _category(kind, ci_type))
        if kind == "models" and type_no is not None:
            rows = [r for r in rows if r["type_no"] == type_no]
        if kind == "locations" and branch_no is not None:
            rows = [r for r in rows if branch_no in r["branch_nos"]]
        needle = (q or "").strip().casefold()
        return [r for r in rows if needle in (r["name"] or "").casefold()]

    def get_reference_usage(self, kind, ref_id, db_id, *, ci_type=None):
        row = _find(self.list_references(kind, db_id, ci_type=ci_type), ref_id)
        return dict(id=ref_id, total=row["usage_total"], usage=row["usage"])

    def create_reference(self, kind, payload, db_id):
        return self._write(kind, None, payload, payload.get("ci_type"), "create")

    def update_reference(self, kind, ref_id, payload, db_id, *, ci_type=None):
        return self._write(kind, ref_id, payload, ci_type, "update")

    def delete_reference(self, kind, ref_id, db_id, *, ci_type=None):
        return self._write(kind, ref_id, {}, ci_type, "delete")

    def _write(self, kind, number, payload, ci_type, action):
        rules._check_kind(kind)
        ci = _category(kind, ci_type)
        table, pk, label = _FIELDS[kind]
        where = f"db_id=:db AND {pk}=:number" + (" AND ci_type=:ci" if ci else "")
        data = {field: payload[field] for field in rules._UPDATE_FIELDS[kind] if field in payload}
        if action == "update" and not data:
            raise Error("invalid", "Нет полей для изменения")

        def apply(tx):
            def read():
                return _rows(lambda sql, **p: tx.query(sql, **p).mappings(), kind, ci)

            # execute holds the same per-catalog advisory lock as card and bot mutations.
            rows = read()
            before = _find(rows, number) if action != "create" else {}
            if before and self.pg.if_match and self.pg.if_match.strip('"') != before["revision"]:
                raise EquipmentError(412, "Запись изменилась. Обновите справочник.")
            tx.changed = True
            if action == "delete":
                if before["usage"]:
                    raise Error("in_use", rules._usage_message(before["usage"]), usage=before["usage"])
                if kind == "locations":
                    tx.query("DELETE FROM pilot_import.loc_branch WHERE db_id=:db AND loc_no=:id", id=number)
                tx.query(f"DELETE FROM pilot_import.{table} WHERE {where}", number=number, ci=ci)
                return before

            target = {**before, **data}
            target["name"] = rules.normalize_name(target.get("name"))
            fields = {label: target["name"]}
            if kind == "models":
                typ = rules._to_int(target.get("type_no"), "type_no")
                vendor = rules._to_int(target.get("vendor_no"), "vendor_no", required=False)
                if before and typ != before["type_no"] and before["usage"]:
                    raise Error("in_use", "Нельзя менять тип используемой модели", usage=before["usage"])
                if not tx.query("""SELECT 1 FROM pilot_import.ci_types
                        WHERE db_id=:db AND ci_type=:ci AND type_no=:t""", ci=ci, t=typ).first():
                    raise Error("invalid", "Тип не найден в выбранной категории")
                if vendor is not None and not tx.query("""SELECT 1 FROM pilot_import.vendors
                        WHERE db_id=:db AND vendor_no=:v""", v=vendor).first():
                    raise Error("invalid", "Производитель не найден")
                target["type_no"] = typ
                fields.update(type_no=typ, vendor_no=vendor)
            if kind == "locations":
                branches = rules._parse_branch_nos(target.get("branch_nos", []))
                if not branches or tx.query("""SELECT count(DISTINCT branch_no) FROM pilot_import.branches
                        WHERE db_id=:db AND branch_no=ANY(CAST(:ids AS integer[]))""",
                        ids=branches).scalar_one() != len(branches):
                    raise Error("invalid", "Укажите существующие филиалы для кабинета")
                target["branch_nos"] = branches
            keys = set(_keys(kind, target))
            if any(row["id"] != number and keys.intersection(_keys(kind, row)) for row in rows):
                raise Error("duplicate", "Запись с таким названием уже существует")
            if before:
                row_id = number
                assigns = ", ".join(f"{key}=:{key}" for key in fields)
                tx.query(f"UPDATE pilot_import.{table} SET {assigns} WHERE {where}",
                         number=number, ci=ci, **fields)
            else:
                row_id = tx.query(f"""SELECT coalesce(max({pk}),0)+1 FROM pilot_import.{table}
                                    WHERE db_id=:db""").scalar_one()
                if ci:
                    fields["ci_type"] = ci
                columns = ", ".join(fields)
                values = ", ".join(":" + key for key in fields)
                tx.query(f"INSERT INTO pilot_import.{table} (db_id,{pk},{columns}) VALUES (:db,:id,{values})",
                         id=row_id, **fields)
            if kind == "locations":
                old = set(before.get("branch_nos", []))
                for branch in old - set(branches):
                    if tx.query("""SELECT 1 FROM pilot_import.items WHERE db_id=:db AND loc_no=:id
                            AND branch_no=:b LIMIT 1""", id=row_id, b=branch).first():
                        raise Error("in_use", "В этом филиале в кабинете есть оборудование")
                    tx.query("""DELETE FROM pilot_import.loc_branch WHERE db_id=:db
                                AND loc_no=:id AND branch_no=:b""", id=row_id, b=branch)
                for branch in set(branches) - old:
                    tx.query("""INSERT INTO pilot_import.loc_branch (db_id,loc_no,branch_no)
                                VALUES (:db,:id,:b)""", id=row_id, b=branch)
            after = _find(read(), row_id)
            return {"before": before, "after": after} if before else after

        return execute(self.pg, self.user, f"reference.{kind}.{action}",
                       {"id": number, "ci": ci, "data": data}, apply)
