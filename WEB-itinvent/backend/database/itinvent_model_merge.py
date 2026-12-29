"""Preview, revalidate and retire one duplicate without rewriting prior history."""
import hashlib
import json

from backend.database.equipment_pg_reads import _ACTIVE_MODEL
from backend.database.equipment_pg_writes import EquipmentError, execute
from backend.database.itinvent_reference_pg import _keys


def _plan(tx, pair, *, lock):
    source, target, ci = pair["source_id"], pair["target_id"], pair["ci_type"]
    params = dict(source=source, target=target, ci=ci)
    models = tx.query(f"""
        SELECT m.model_no AS id, m.model_name AS name, m.type_no, t.type_name,
               m.vendor_no, v.vendor_name, CAST(m.xmin AS text) AS revision,
               (SELECT count(*) FROM pilot_import.item_records a WHERE a.db_id=m.db_id
                   AND a.ci_type=m.ci_type AND a.model_no=m.model_no AND a.archive_target IS NOT NULL) AS archive_count,
               (SELECT count(*) FROM pilot_import.ci_history h WHERE h.db_id=m.db_id AND
                   ((h.model_no_old=m.model_no AND coalesce(h.ci_type_old,:ci)=:ci) OR
                    (h.model_no_new=m.model_no AND coalesce(h.ci_type_new,:ci)=:ci))) AS history_count
        FROM pilot_import.ci_models m
        JOIN pilot_import.ci_types t USING (db_id,ci_type,type_no)
        LEFT JOIN pilot_import.vendors v ON v.db_id=m.db_id AND v.vendor_no=m.vendor_no
        WHERE m.db_id=:db AND m.ci_type=:ci AND m.model_no IN (:source,:target) AND {_ACTIVE_MODEL}
        ORDER BY m.model_no {"FOR UPDATE OF m" if lock else ""}
    """, **params).mappings().all()
    by_id = {m["id"]: dict(m) for m in models}
    if len(models) != 2 or set(by_id) != {source, target}:
        raise EquipmentError(404, "Пара моделей больше недоступна. Обновите справочник.")
    old, new = by_id[source], by_id[target]
    if not (old["name"] or "").strip() or _keys("models", old) != _keys("models", new):
        raise EquipmentError(409, "Выберите модели с одинаковым названием в одном типе и категории.")

    rows = tx.query(f"""
        SELECT i.* FROM pilot_import.items i
        WHERE i.db_id=:db AND i.ci_type=:ci AND i.model_no IN (:source,:target)
        ORDER BY i.id {"FOR UPDATE OF i" if lock else ""}
    """, **params).mappings().all()
    if any(row["type_no"] != old["type_no"] for row in rows):
        raise EquipmentError(409, "У карточек расходятся типы. Сначала проверьте тип оборудования.")
    affected = [row for row in rows if row["model_no"] == source]
    old["card_count"], new["card_count"] = len(affected), len(rows) - len(affected)
    state = [tx.pg.db_id, tx.params["actor"], ci, old, new,
             [(r["id"], r["model_no"], r["row_revision"]) for r in rows]]
    token = hashlib.sha256(json.dumps(state, sort_keys=True, default=str).encode()).hexdigest()
    result = dict(db_id=tx.pg.db_id, ci_type=ci, source=old, target=new, preview_token=token,
                  vendor_change=old["vendor_no"] != new["vendor_no"], move_count=len(affected),
                  final_count=len(rows))
    return result, affected


def merge(pg, user, data, *, preview):
    if pg.scope is not None or not pg.writable:
        raise EquipmentError(403, "Объединение требует права записи во всём каталоге.")
    ci = data["ci_type"]
    if ci not in (1, 4) or data["source_id"] == data["target_id"]:
        raise EquipmentError(400, "Выберите две разные модели одной категории.")
    if not preview and data.get("confirm") is not True:
        raise EquipmentError(400, "Подтвердите объединение моделей.")

    def apply(tx):
        if preview:
            tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        plan, rows = _plan(tx, data, lock=not preview)
        if preview:
            plan["cards"] = [
                {field: row[field] for field in ("id", "inv_no", "serial_no", "qty")}
                for row in rows
            ]
            return plan
        if plan["preview_token"] != data["preview_token"]:
            raise EquipmentError(409, "Данные изменились. Обновите предварительный просмотр.")
        if plan["vendor_change"] and not data["accept_vendor_change"]:
            raise EquipmentError(409, "Подтвердите смену производителя.")
        source, target = data["source_id"], data["target_id"]
        # The catalog lock serializes model creation, card writes and history allocation.
        # Only the model and normal change stamps change. IDs, docs, archive and old events stay intact.
        moved = tx.query("""
            UPDATE pilot_import.items SET model_no=:target, ch_user=:username, ch_date=localtimestamp
            WHERE db_id=:db AND ci_type=:ci AND model_no=:source RETURNING id
        """, source=source, target=target, ci=ci).scalars().all()
        if sorted(moved) != [row["id"] for row in rows]:
            raise EquipmentError(409, "Изменился состав карточек. Обновите предварительный просмотр.")
        for row in rows:
            tx.history(row, {**row, "model_no": target}, f"Объединение моделей №{source} → №{target}")
        tx.query("""INSERT INTO pilot_ops.retired_ids(db_id,category,number,actor)
                    VALUES (:db,:category,:source,:actor)""", category=f"model:{ci}", source=source)
        tx.changed = True
        return dict(model_merge=True, db_id=pg.db_id, ci_type=ci, source=plan["source"], target=plan["target"],
                    moved=len(moved), final_count=plan["final_count"])

    payload = data if preview else {**data, "operation_id": "merge-model:" + data["preview_token"]}
    return execute(pg, user, "reference.models.merge", payload, apply, read_only=preview)
