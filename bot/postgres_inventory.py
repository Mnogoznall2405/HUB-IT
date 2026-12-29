"""Inventory adapter for the bot. Business keys always include the assigned catalog."""
import os
from pathlib import Path
import sys
from threading import Lock
from types import SimpleNamespace

_pool = None
_lock = Lock()
_BOT = SimpleNamespace(id=-1, username="IT-BOT")


def catalogs():
    root = str(Path(__file__).resolve().parents[1] / "WEB-itinvent")
    if root not in sys.path:
        sys.path.insert(0, root)
    from backend.services.database_catalog import get_all_db_configs
    return [entry["id"] for entry in get_all_db_configs()]


def _engine():
    global _pool
    if _pool is None:
        with _lock:
            if _pool is None:
                from backend.database.equipment_runtime import _open_engine
                _pool = _open_engine(True, application_name="hubit-inventory-bot")
    return _pool


def _check_enabled():
    if (os.getenv("HUBIT_EQUIPMENT_BACKEND", "").strip().lower() != "postgresql"
            or os.getenv("HUBIT_BOT_EQUIPMENT_PAUSED", "1").strip().lower()
            not in {"0", "false", "off", "no"}):
        raise RuntimeError("Операции бота с оборудованием временно приостановлены")


# Keep the keys consumed by the existing bot handlers and the order used in Excel.
_CARD = """
    SELECT i.inv_no, o.owner_display_name AS employee_name, t.type_name, i.serial_no,
           i.hw_serial_no, i.part_no, m.model_name, v.vendor_name AS manufacturer,
           l.descr AS location, i.empl_no, o.owner_dept AS employee_dept,
           b.branch_name, s.descr AS status, i.descr AS description,
           i.id, i.ci_type, i.model_no, i.status_no, i.ip_address
    FROM pilot_import.items i
    LEFT JOIN pilot_import.ci_types t ON t.db_id=i.db_id AND t.ci_type=i.ci_type AND t.type_no=i.type_no
    LEFT JOIN pilot_import.ci_models m ON m.db_id=i.db_id AND m.ci_type=i.ci_type AND m.model_no=i.model_no
    LEFT JOIN pilot_import.vendors v ON v.db_id=i.db_id AND v.vendor_no=m.vendor_no
    LEFT JOIN pilot_import.locations l ON l.db_id=i.db_id AND l.loc_no=i.loc_no
    LEFT JOIN pilot_import.owners o ON o.db_id=i.db_id AND o.owner_no=i.empl_no
    LEFT JOIN pilot_import.branches b ON b.db_id=i.db_id AND b.branch_no=i.branch_no
    LEFT JOIN pilot_import.status s ON s.db_id=i.db_id AND s.status_no=i.status_no
    WHERE i.db_id=:db
"""
_SERIAL = "(lower(trim(i.serial_no))=lower(:serial) OR lower(trim(i.hw_serial_no))=lower(:serial))"


class PostgresInventory:
    def __init__(self, config):
        _check_enabled()
        if config.database not in catalogs():
            raise ValueError("Каталог недоступен")
        self.connection_config = config
        self.db_id = config.database

    def close_connection(self):
        # Every operation returns its own connection to the process pool.
        pass

    @property
    def pg(self):
        _check_enabled()
        from backend.database.equipment_pg_reads import PostgresEquipmentReads
        return PostgresEquipmentReads(_engine(), self.db_id, None, writable=True)

    def _rows(self, sql, **params):
        return self.pg._rows(sql, **params)

    def _cards(self, tail, **params):
        rows = self._rows(_CARD + tail, **params)
        result = []
        for row in rows:
            card = {key.upper(): value for key, value in row.items()}
            if card["INV_NO"] is not None:
                card["INV_NO"] = str(int(card["INV_NO"])) if float(card["INV_NO"]).is_integer() else str(card["INV_NO"])
            card.update(OWNER_DEPT=card["EMPLOYEE_DEPT"], DEPARTMENT=card["BRANCH_NAME"],
                        VENDOR_NAME=card["MANUFACTURER"], OWNER_DISPLAY_NAME=card["EMPLOYEE_NAME"],
                        serial_number=card["SERIAL_NO"] or card["HW_SERIAL_NO"],
                        inventory_number=card["INV_NO"], equipment_type_name=card["TYPE_NAME"],
                        model=card["MODEL_NAME"], equipment_description=card["DESCRIPTION"])
            result.append(card)
        return result

    def find_by_serial_number(self, serial_number, try_variants=True):
        serial = str(serial_number or "").strip()
        if not serial:
            return {}
        rows = self._cards(f" AND {_SERIAL} ORDER BY i.ci_type, i.id LIMIT 1", serial=serial)
        if not rows and try_variants:
            from bot.services.ocr_service import generate_serial_variants
            variants = [v.lower() for v in generate_serial_variants(serial) if v and v != serial]
            if variants:
                rows = self._cards(""" AND (lower(i.serial_no)=ANY(CAST(:variants AS text[]))
                    OR lower(i.hw_serial_no)=ANY(CAST(:variants AS text[]))) ORDER BY i.ci_type,i.id LIMIT 2""",
                                   variants=variants)
                if len(rows) > 1:
                    return {}
        return rows[0] if rows else {}

    def find_by_inventory_number(self, inv_no):
        from backend.utils.inv_no import normalize_inv_no_token
        value = normalize_inv_no_token(inv_no, strict_digits=True)
        if not value:
            return {}
        rows = self._cards(" AND i.inv_no=:n ORDER BY i.ci_type,i.id LIMIT 1", n=float(value))
        return rows[0] if rows else {}

    def search_equipment(self, search_term, limit=10):
        return self._cards(""" AND (i.serial_no ILIKE :q OR i.hw_serial_no ILIKE :q
            OR i.inv_no::text ILIKE :q OR i.descr ILIKE :q OR i.part_no ILIKE :q
            OR m.model_name ILIKE :q OR v.vendor_name ILIKE :q OR t.type_name ILIKE :q
            OR o.owner_display_name ILIKE :q OR b.branch_name ILIKE :q OR l.descr ILIKE :q)
            ORDER BY i.ci_type,i.id LIMIT :n""", q=f"%{search_term}%", n=max(1, int(limit)))

    def find_by_employee(self, employee_name, strict=False):
        name = str(employee_name or "").strip()
        if not name:
            return []
        clause = "lower(trim(o.owner_display_name))=lower(:q)" if strict else "o.owner_display_name ILIKE :q"
        return self._cards(f" AND {clause} ORDER BY i.id", q=name if strict else f"%{name}%")

    def owner_names(self, query):
        rows = self._rows("""SELECT DISTINCT owner_display_name AS name FROM pilot_import.owners
            WHERE db_id=:db AND owner_display_name ILIKE :q ORDER BY name""", q=f"%{query}%")
        return [r["name"] for r in rows]

    def _owner(self, name, strict):
        name = str(name or "").strip()
        if not name:
            return {}
        match = "lower(trim(owner_display_name))=lower(:name)" if strict else "owner_display_name ILIKE :name"
        rows = self._rows(f"""SELECT owner_no,owner_dept,owner_email FROM pilot_import.owners
            WHERE db_id=:db AND {match} LIMIT 2""", name=name if strict else f"%{name}%")
        if len(rows) > 1:
            raise ValueError("Найдено несколько сотрудников, уточните ФИО")
        return rows[0] if rows else {}

    def get_owner_no_by_name(self, employee_name, strict=True):
        return self._owner(employee_name, strict).get("owner_no")

    def get_owner_email(self, employee_name, strict=True):
        return (self._owner(employee_name, strict).get("owner_email") or "").strip() or None

    def get_owner_dept(self, employee_name, strict=True):
        return self._owner(employee_name, strict).get("owner_dept")

    get_employee_department = get_owner_dept

    def get_branches(self):
        return self._rows("""SELECT branch_no AS "BRANCH_NO",branch_name AS "BRANCH_NAME"
            FROM pilot_import.branches WHERE db_id=:db AND trim(branch_name)<>'' ORDER BY branch_name""")

    def locations(self, query, branch=None):
        rows = self._rows("""SELECT DISTINCT l.descr FROM pilot_import.locations l
            WHERE l.db_id=:db AND trim(l.descr)<>'' AND l.descr ILIKE :q
            AND (:all_branches OR EXISTS (SELECT 1 FROM pilot_import.branches b
                WHERE b.db_id=l.db_id AND b.branch_name=:branch AND (
                    EXISTS (SELECT FROM pilot_import.items i WHERE i.db_id=l.db_id
                        AND i.loc_no=l.loc_no AND i.branch_no=b.branch_no)
                    OR EXISTS (SELECT FROM pilot_import.loc_branch lb WHERE lb.db_id=l.db_id
                        AND lb.loc_no=l.loc_no AND lb.branch_no=b.branch_no))))
            ORDER BY l.descr""", all_branches=not branch, q=f"%{query}%", branch=branch or "")
        return [str(r["descr"]).strip() for r in rows]

    def _directory_id(self, table, column, label, name):
        if not (name or "").strip():
            return None
        rows = self._rows(f"""SELECT {column} AS id FROM pilot_import.{table}
            WHERE db_id=:db AND lower(trim({label}))=lower(:name) LIMIT 2""", name=name.strip())
        if len(rows) != 1:
            raise ValueError("Уточните филиал или кабинет в справочнике")
        return rows[0]["id"]

    def get_branch_no_by_name(self, branch_name):
        return self._directory_id("branches", "branch_no", "branch_name", branch_name)

    def get_loc_no_by_descr(self, location_descr, branch_no=None):
        if branch_no is None:
            return self._directory_id("locations", "loc_no", "descr", location_descr)
        rows = self._rows("""SELECT l.loc_no FROM pilot_import.locations l
            WHERE l.db_id=:db AND lower(trim(l.descr))=lower(:name) AND (
                EXISTS (SELECT FROM pilot_import.loc_branch lb WHERE lb.db_id=l.db_id
                    AND lb.loc_no=l.loc_no AND lb.branch_no=:branch)
                OR EXISTS (SELECT FROM pilot_import.items i WHERE i.db_id=l.db_id
                    AND i.loc_no=l.loc_no AND i.branch_no=:branch)) LIMIT 2""",
                          name=location_descr.strip(), branch=int(branch_no))
        if len(rows) != 1:
            raise ValueError("Уточните кабинет для выбранного филиала")
        return rows[0]["loc_no"]

    def _types(self):
        return self._rows("""SELECT t.type_name, count(*) AS n FROM pilot_import.items i
            JOIN pilot_import.ci_types t USING (db_id,ci_type,type_no)
            WHERE i.db_id=:db AND trim(t.type_name)<>'' GROUP BY t.type_name ORDER BY t.type_name""")

    def get_equipment_types(self):
        return [row["type_name"] for row in self._types()]

    def get_equipment_by_type(self, equipment_type, limit=2000, branch_name=None):
        return self._cards(""" AND t.type_name=:name AND (:all_branches OR b.branch_name=:branch)
            ORDER BY i.inv_no,i.id LIMIT :n""", name=equipment_type, all_branches=not branch_name,
                           branch=branch_name or "", n=max(1, int(limit)))

    def export_rows(self):
        rows = self._rows(_CARD + " ORDER BY b.branch_name,l.descr,i.serial_no,i.id")
        return [tuple(row.values())[:14] for row in rows]

    def test_database_connection(self):
        result = self._rows("SELECT EXISTS (SELECT 1 FROM pilot_import.items WHERE db_id=:db) AS ok")
        return {"connection": result[0]["ok"]}

    def get_equipment_statistics(self):
        stats = self._rows("""SELECT count(*) AS total_items,
            count(*) FILTER(WHERE nullif(serial_no,'') IS NOT NULL) AS items_with_serial,
            count(empl_no) AS items_with_employee,
            (SELECT count(*) FROM pilot_import.owners o WHERE o.db_id=:db AND EXISTS
              (SELECT FROM pilot_import.items i WHERE i.db_id=o.db_id AND i.empl_no=o.owner_no)) AS total_employees,
            (SELECT count(*) FROM pilot_import.locations WHERE db_id=:db) AS total_locations,
            (SELECT count(*) FROM pilot_import.branches WHERE db_id=:db) AS total_branches
            FROM pilot_import.items WHERE db_id=:db""")[0]
        stats["equipment_types"] = sorted(((r["type_name"], r["n"]) for r in self._types()),
                                          key=lambda pair: -pair[1])
        return stats

    def _write(self, action, callback):
        from backend.database.equipment_pg_writes import execute
        # The existing transfer journal uses one operation_id across multiple cards.
        # Replay must recheck the card's current owner, not return a stale saved response.
        return execute(self.pg, _BOT, action, {}, callback)

    def create_owner(self, employee_name, department=None):
        name = str(employee_name or "").strip()
        if not name:
            return None

        def create(tx):
            number, _created = tx.owner(name, department)
            return {"owner_no": number}
        return self._write("bot.create_owner", create)["owner_no"]

    def update_description(self, item_id, previous, description):
        def update(tx):
            row = tx.query("""SELECT * FROM pilot_import.items WHERE db_id=:db AND id=:item
                AND ci_type=1 AND coalesce(descr,'')=:before FOR UPDATE""",
                           item=int(item_id), before=previous or "").mappings().first()
            if not row:
                return {"saved": False}
            updated = tx.update(row, {"descr": description})
            if updated is not row:
                tx.history(row, updated, "Запись о выполненной работе")
            return {"saved": True}
        return self._write("bot.work", update)["saved"]

    def _resolve(self, clause, **params):
        rows = self._rows(f"""SELECT i.id, i.serial_no, i.hw_serial_no FROM pilot_import.items i
            WHERE i.db_id=:db AND i.ci_type=1 AND {clause} LIMIT 2""", **params)
        if len(rows) != 1:
            return dict(success=False, message="Несколько карточек с этим номером" if rows else
                        "Карточка не найдена", item_id=None, serial_number="")
        row = rows[0]
        return dict(success=True, message="", item_id=row["id"],
                    serial_number=row["serial_no"] or row["hw_serial_no"] or "")

    def resolve_transfer_item_by_id(self, item_id):
        return self._resolve("i.id=:item", item=int(item_id))

    def resolve_transfer_item_by_serial(self, serial_number):
        serial = str(serial_number or "").strip()
        if not serial:
            return {"success": False, "message": "Серийный номер не указан"}
        return self._resolve(_SERIAL, serial=serial)

    def transfer_equipment_with_history(self, serial_number, new_employee_id, new_employee_name,
                                        new_branch_no=None, new_loc_no=None, comment=None, operation_id=""):
        item = self.resolve_transfer_item_by_serial(serial_number)
        if not item["success"]:
            return item
        return self.transfer_equipment_by_id_with_history(
            item["item_id"], new_employee_id, new_employee_name, new_branch_no, new_loc_no,
            comment, operation_id, serial_number)

    def transfer_equipment_by_id_with_history(self, item_id, new_employee_id, new_employee_name,
                                              new_branch_no=None, new_loc_no=None, comment=None,
                                              operation_id="", display_serial=""):
        from backend.database.equipment_pg_writes import EquipmentError

        key = str(operation_id or "").strip()
        marker = f"[operation_id={key}]" if key else ""
        note = str(comment or "").strip()
        if marker and marker not in note:
            note = f"{note} {marker}".strip()

        def move(tx):
            old = tx.query("""SELECT * FROM pilot_import.items WHERE db_id=:db
                AND id=:item AND ci_type=1 FOR UPDATE""", item=int(item_id)).mappings().first()
            if not old:
                raise EquipmentError(404, "Карточка не найдена")
            fields = {"empl_no": int(new_employee_id)}
            if new_branch_no is not None:
                fields["branch_no"] = int(new_branch_no)
            if new_loc_no is not None:
                fields["loc_no"] = int(new_loc_no)
            target = {**old, **fields}
            if marker:
                replay = tx.query("""SELECT hist_id,empl_no_old,empl_no_new,branch_no_new,loc_no_new
                    FROM pilot_import.ci_history WHERE db_id=:db AND item_id=:item
                    AND strpos(ch_comment,:marker)>0 ORDER BY hist_id DESC LIMIT 1""",
                                  item=old["id"], marker=marker).mappings().first()
                if replay:
                    if any(replay[k + "_new"] != target[k] or old[k] != target[k]
                           for k in ("empl_no", "branch_no", "loc_no")):
                        raise EquipmentError(409, "Состояние изменилось после передачи. Проверьте карточку")
                    return dict(success=True, replayed=True, hist_id=replay["hist_id"],
                                old_employee_id=replay["empl_no_old"], message="Передача уже выполнена")
            tx.check(fields, current=old)
            updated = tx.query("""UPDATE pilot_import.items SET empl_no=:owner,branch_no=:branch,
                loc_no=:room,qty=1,ch_date=localtimestamp,ch_user=:username
                WHERE db_id=:db AND id=:item AND ci_type=1 RETURNING *""", owner=target["empl_no"],
                               branch=target["branch_no"], room=target["loc_no"], item=old["id"]).mappings().one()
            hist = tx.history(old, updated, note or "Передача оборудования")
            return dict(success=True, replayed=False, old_employee_id=old["empl_no"], hist_id=hist,
                        message="Оборудование передано")

        try:
            return self._write("bot.transfer", move)
        except EquipmentError as exc:
            return dict(success=False, replayed=False, message=str(exc), retryable=False,
                        old_employee_id=None, hist_id=None)
