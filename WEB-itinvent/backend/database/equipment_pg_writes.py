"""Transactional writer for the isolated inventory copy. No legacy connections or runtime DDL."""
from datetime import date
import hashlib
import json

from sqlalchemy import text

from backend.database.equipment_pg_reads import _ACTIVE_MODEL, _CARD, _ITEMS


class EquipmentError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


_HISTORY = (
    "comp_no", "branch_no", "loc_no", "status_no", "empl_no", "serial_no", "inv_no",
    "inv_no_buh", "type_no", "model_no", "suppl_no", "service_suppl_no", "invent_date",
    "qty", "cost", "discard_date", "hw_id", "ci_type",
)
_FIELDS = {
    "serial_no", "hw_serial_no", "part_no", "ip_address", "mac_address", "netbios_name",
    "descr", "status_no", "empl_no", "branch_no", "loc_no", "type_no", "model_no",
}


def _encode(value):
    if isinstance(value, date):
        return value.isoformat()
    raise TypeError("Unsupported operation result")


def execute(pg, user, action, payload, callback, *, read_only=False, other_catalog=None):
    """Serialize allocations within a catalog, including directory and history numbers."""
    if not pg.writable:
        raise EquipmentError(403, "Копия доступна только для чтения")
    if read_only:
        with pg.engine.begin() as conn:
            conn.execute(text("SET TRANSACTION READ ONLY"))
            return callback(InventoryTransaction(pg, conn, user))
    key = payload.get("operation_id") or pg.request_id
    if key is not None and (not key.strip() or len(key) > 128):
        raise EquipmentError(400, "Недопустимый ключ операции")
    scope = sorted(pg.scope) if pg.scope is not None else None
    body = json.dumps([action, payload, scope, pg.if_match], sort_keys=True, ensure_ascii=False)
    digest = hashlib.sha256(body.encode()).hexdigest()
    with pg.engine.connect().execution_options(isolation_level="READ COMMITTED") as conn, conn.begin():
        tx = InventoryTransaction(pg, conn, user)
        tx.query("SET LOCAL lock_timeout='5s'")
        tx.query("SET LOCAL statement_timeout='15s'")
        for catalog in sorted({pg.db_id, other_catalog or pg.db_id}):
            tx.query("SELECT pg_advisory_xact_lock(hashtextextended(:catalog, 712561))", catalog=catalog)
        if key:
            prior = tx.query("""
                SELECT version, digest, result FROM pilot_ops.operations
                WHERE db_id=:db AND actor=:actor AND request_id=:key
            """, key=key).mappings().first()
            if prior:
                if prior["digest"] != digest:
                    raise EquipmentError(409, "Ключ операции уже использован для другого запроса")
                if action == "update":
                    return {**prior["result"], "data_version": prior["version"]}
                if action == "transfer_db":
                    return dict(prior["result"], replayed=True)
                return prior["result"]
        result = callback(tx)
        if not tx.changed and not key and not result.get("job_id"):
            if action == "update":
                result["data_version"] = tx.query("""
                    SELECT coalesce(max(version),0) FROM pilot_ops.operations WHERE db_id=:db
                """).scalar_one()
            return result
        version = tx.query("""
            INSERT INTO pilot_ops.operations (db_id, actor, request_id, digest, result)
            VALUES (:db, :actor, :key, :digest, CAST(:output AS jsonb)) RETURNING version
        """, key=key, digest=digest, output=json.dumps(result, default=_encode)).scalar_one()
        if action == "update":
            result["data_version"] = version
        return result


class InventoryTransaction:
    def __init__(self, pg, conn, user):
        self.pg = pg
        self.conn = conn
        self.params = dict(db=pg.db_id, actor=user.id, username=user.username,
                           allowed=sorted(pg.scope or []))
        self.changed = False
        self.hist_id = None

    def session(self):
        from sqlalchemy.orm import Session
        from backend.appdb.models import AppEquipmentRecentCard

        schema = AppEquipmentRecentCard.__table__.schema
        conn = self.conn.execution_options(schema_translate_map={schema: "pilot_ops"})
        return Session(bind=conn, join_transaction_mode="rollback_only")

    def query(self, sql, **params):
        return self.conn.execute(text(sql), {**self.params, **params})

    def check(self, fields, current=None, kind=1):
        for name, table in (("branch_no", "branches"), ("loc_no", "locations"), ("status_no", "status"),
                            ("type_no", "ci_types"), ("empl_no", "owners")):
            if name not in fields:
                continue
            value = fields[name]
            if value is None and name == "empl_no":
                continue
            if type(value) is not int:
                raise EquipmentError(400, f"Invalid {name}")
            if name == "branch_no" and self.pg.scope is not None and value not in self.pg.scope:
                raise EquipmentError(403, "Недоступный филиал")
            column = "owner_no" if name == "empl_no" else name
            condition = " AND ci_type=:kind" if name == "type_no" else ""
            if not self.query(f"SELECT 1 FROM pilot_import.{table} WHERE db_id=:db AND {column}=:n{condition}",
                              n=value, kind=kind).scalar():
                raise EquipmentError(400, f"Invalid {name}")
        merged = {**(current or {}), **fields}
        if "type_no" in fields or "model_no" in fields:
            if not self.query(f"""
                SELECT 1 FROM pilot_import.ci_models m WHERE db_id=:db AND ci_type=:kind
                AND type_no=:type_no AND model_no=:model_no AND {_ACTIVE_MODEL}
            """, kind=kind, type_no=merged["type_no"], model_no=merged["model_no"]).scalar():
                raise EquipmentError(400, "Выберите модель указанного типа")
        if fields.get("serial_no") and fields["serial_no"] != (current or {}).get("serial_no"):
            if self.query("""
                SELECT 1 FROM pilot_import.items WHERE db_id=:db AND ci_type=:kind
                  AND lower(trim(serial_no))=lower(:serial) AND id IS DISTINCT FROM :item
            """, serial=fields["serial_no"], item=(current or {}).get("id"), kind=kind).scalar():
                raise EquipmentError(409, "Серийный номер уже зарегистрирован")

    def owner(self, name, department):
        ids = self.query("""
            SELECT owner_no FROM pilot_import.owners
            WHERE db_id=:db AND lower(trim(owner_display_name))=lower(:name) LIMIT 2
        """, name=name).scalars().all()
        if len(ids) > 1:
            raise EquipmentError(409, "Есть однофамильцы с совпадающим ФИО. Выберите сотрудника из справочника")
        if ids:
            return ids[0], False
        parts = name.split(maxsplit=2) + [None, None]
        number = self.query("""
            INSERT INTO pilot_import.owners
                (db_id,owner_no,owner_lname,owner_fname,owner_mname,owner_display_name,owner_dept)
            SELECT :db, coalesce(max(owner_no),0)+1, :lname, :fname, :mname, :name, :dept
            FROM pilot_import.owners WHERE db_id=:db RETURNING owner_no
        """, lname=parts[0], fname=parts[1], mname=parts[2], name=name, dept=department or "").scalar_one()
        self.changed = True
        return number, True

    def model(self, name, type_no, kind=1):
        ids = self.query(f"""
            SELECT model_no FROM pilot_import.ci_models m WHERE db_id=:db AND ci_type=:kind
              AND type_no=:type_no AND lower(trim(model_name))=lower(:name) AND {_ACTIVE_MODEL} LIMIT 2
        """, name=name, type_no=type_no, kind=kind).scalars().all()
        if len(ids) > 1:
            raise EquipmentError(409, "Выберите модель из справочника")
        if ids:
            return ids[0], False
        number = self.query("""
            INSERT INTO pilot_import.ci_models (db_id,model_no,ci_type,type_no,model_name)
            SELECT :db, coalesce(max(model_no),0)+1, :kind, :type_no, :name
            FROM pilot_import.ci_models WHERE db_id=:db RETURNING model_no
        """, name=name, type_no=type_no, kind=kind).scalar_one()
        self.changed = True
        return number, True

    def insert(self, fields, kind=1, qty=1, *, original=None):
        self.check(fields, kind=kind)
        keys = sorted(_FIELDS.intersection(fields))
        if original is not None:
            # Scalar properties only. Catalog-specific references must be resolved separately.
            keep = ("cost", "inv_no_buh", "invent_date", "discard_date", "domain_name")
            fields = {**fields, **{key: original[key] for key in keep}}
            keys.extend(keep)
        return self.query(f"""
            INSERT INTO pilot_import.items
              (db_id,id,inv_no,ci_type,comp_no,qty,create_date,ch_date,ch_user,{','.join(keys)})
            SELECT :db,
                   greatest(coalesce(max(id),0), (SELECT max(number) FROM pilot_ops.retired_ids
                            WHERE db_id=:db AND category='item'))+1,
                   greatest(coalesce(max(inv_no),0), (SELECT max(inv_no) FROM pilot_ops.retired_ids
                            WHERE db_id=:db AND category='item'))+1,:kind,0,:qty,
                   localtimestamp,localtimestamp,:username,{','.join(':'+k for k in keys)}
            FROM pilot_import.item_records WHERE db_id=:db RETURNING *
        """, kind=kind, qty=qty, **fields).mappings().one()

    def locked(self, numbers):
        rows = self.query(f"""
            SELECT i.*, i.row_revision AS revision,
                   (SELECT o.owner_display_name FROM pilot_import.owners o
                    WHERE o.db_id=i.db_id AND o.owner_no=i.empl_no) AS employee_name
            FROM pilot_import.items i
            WHERE i.db_id=:db AND i.ci_type=1 AND i.inv_no=ANY(CAST(:numbers AS double precision[]))
            {self.pg._scope()} ORDER BY i.id FOR UPDATE
        """, numbers=numbers).mappings()
        by_number = {row["inv_no"]: row for row in rows}
        if len(by_number) != len(numbers):
            raise EquipmentError(404, "Оборудование не найдено")
        return [by_number[n] for n in numbers]

    def update(self, row, fields):
        keys = sorted(_FIELDS.intersection(fields))
        if not any(row[k] != fields[k] for k in keys):
            return row
        return self.query(f"""
            UPDATE pilot_import.items SET {','.join(k+'=:'+k for k in keys)},
                   ch_user=:username, ch_date=localtimestamp
            WHERE db_id=:db AND id=:item AND ci_type=1 RETURNING *
        """, item=row["id"], **fields).mappings().one()

    def history(self, old, new, comment):
        if self.hist_id is None:
            self.hist_id = self.query(
                """SELECT greatest(coalesce(max(hist_id),0),
                          (SELECT max(history_max) FROM pilot_ops.retired_ids WHERE db_id=:db))
                   FROM pilot_import.ci_history WHERE db_id=:db"""
            ).scalar_one()
        self.hist_id += 1
        values = {f"{key}_{side}": row.get(key) for side, row in (("old", old), ("new", new))
                  for key in _HISTORY}
        values["comp_no_new"] = new["comp_no"] or 0
        self.query(f"""
            INSERT INTO pilot_import.ci_history
                (db_id,hist_id,item_id,ch_user,ch_date,ch_comment,{','.join(values)})
            VALUES (:db,:hist,:item,:username,localtimestamp,:comment,{','.join(':'+k for k in values)})
        """, item=new["id"], hist=self.hist_id, comment=comment, **values)
        self.changed = True
        return self.hist_id

    def card(self, item):
        return dict(self.query(f"""
            SELECT {_CARD}, i.inv_no, i.qty, i.row_revision AS revision, i.create_date AS date_create,
                   i.ch_date AS date_last_modify, i.ch_user
            {_ITEMS} {self.pg._scope()} AND i.id=:item
        """, item=item).mappings().one())

    def owner_name(self, number):
        name = self.query("""
            SELECT owner_display_name FROM pilot_import.owners WHERE db_id=:db AND owner_no=:n
        """, n=number).scalar()
        if not name:
            raise EquipmentError(400, "Сотрудник не найден")
        return name

    def save_act(self, act_id, details):
        self.query("""
            INSERT INTO pilot_ops.acts (id, db_id, actor, details)
            VALUES (:id, :db, :actor, CAST(:details AS jsonb))
        """, id=act_id, details=json.dumps(details, ensure_ascii=False))
        self.changed = True

    def default_status(self):
        return self.query("""
            SELECT status_no FROM pilot_import.status WHERE db_id=:db
            ORDER BY (descr ILIKE '%эксплуата%') DESC, status_no LIMIT 1
        """).scalar()

    def stock(self, item, inv):
        conditions = []
        if item is not None:
            conditions.append("i.id=:item")
        if inv is not None:
            conditions.append("i.inv_no=:inv")
        if not conditions:
            raise EquipmentError(400, "Не выбран расходник")
        row = self.query(f"""
            SELECT i.* FROM pilot_import.items i WHERE i.db_id=:db AND i.ci_type=4
            {self.pg._scope()} AND {' AND '.join(conditions)} FOR UPDATE
        """, item=item, inv=inv).mappings().one_or_none()
        if not row:
            raise EquipmentError(404, "Расходник не найден")
        return row

    def remove_item(self, row, force=False):
        item = row["id"]
        stock = row["ci_type"] == 4
        dependencies = ("comments", "dev_service", "fields_values", "invent_list",
                        "jobs_list", "moves_list", "tasks_list")
        checks = [f"SELECT 1 FROM pilot_import.{t} WHERE db_id=:db AND item_id=:item" for t in dependencies]
        checks.extend((
            "SELECT 1 FROM pilot_import.item_records WHERE archive_target=:db AND archive_item=:item",
            "SELECT 1 FROM pilot_import.cartriges_replaces WHERE db_id=:db "
            "AND (item_id=:item OR cartrige_item_id=:item)",
            "SELECT 1 FROM pilot_import.files WHERE db_id=:db AND item_id=:item AND ci_type=:kind",
        ))
        if self.query(" UNION ALL ".join(checks) + " LIMIT 1", item=item, kind=row["ci_type"]).scalar():
            raise EquipmentError(409, "Карточка имеет связанные записи или вложения")
        docs = self.query("""
            SELECT count(*) FROM pilot_import.docs_list WHERE db_id=:db AND item_id=:item
        """, item=item).scalar_one()
        history, last = self.query("""
            SELECT count(*), max(hist_id) FROM pilot_import.ci_history WHERE db_id=:db AND item_id=:item
        """, item=item).one()
        if (docs or (history and not stock)) and not force:
            raise EquipmentError(409, "Карточка связана с актами или историей")
        self.query("""
            INSERT INTO pilot_ops.retired_ids(db_id,category,number,inv_no,history_max,actor)
            VALUES (:db,'item',:item,:inv,:last,:actor)
        """, item=item, inv=row["inv_no"], last=last)
        if docs:
            self.query("DELETE FROM pilot_import.docs_list WHERE db_id=:db AND item_id=:item", item=item)
        if history:
            self.query("DELETE FROM pilot_import.ci_history WHERE db_id=:db AND item_id=:item", item=item)
        inv = str(int(row["inv_no"])) if row["inv_no"] is not None else str(item)
        if not stock:
            for table in ("equipment_recent_cards", "equipment_one_c_marks"):
                self.query(f"DELETE FROM pilot_ops.{table} WHERE db_id=:db AND inv_no=:inv", inv=inv)
        self.query("DELETE FROM pilot_import.items WHERE db_id=:db AND id=:item AND ci_type=:kind",
                   item=item, kind=row["ci_type"])
        self.changed = True
        return dict(success=True, item_id=item, inv_no=inv, message="Карточка удалена",
                    docs_deleted=docs, history_deleted=history)

    def change_qty(self, item, qty):
        return self.query("""
            UPDATE pilot_import.items SET qty=:qty, ch_user=:username, ch_date=localtimestamp
            WHERE db_id=:db AND id=:item AND ci_type=4 RETURNING *
        """, item=item, qty=qty).mappings().one()
