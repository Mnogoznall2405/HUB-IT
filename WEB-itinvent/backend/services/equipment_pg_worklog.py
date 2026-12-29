"""Keep pre-cutover work records readable together with transactional Inventory work."""
from dataclasses import replace
from uuid import uuid4

from backend.database.equipment_pg_context import equipment_backend
from backend.database.equipment_pg_writes import EquipmentError, execute
from backend.database.equipment_runtime import runtime_reader
from backend.services.it_object_branch_scope import branch_scope


class _Journal:
    def __init__(self, base, pg):
        self.base = base
        self.pg = pg

    def __getattr__(self, name):
        return getattr(self.base, name)

    def load_json(self, filename, default_content=None):
        data = self.base.load_json(filename, default_content=default_content)
        if not isinstance(data, list):
            return data
        clause = ""
        if self.pg.scope is not None:
            clause = f"""AND EXISTS (SELECT FROM pilot_import.items i WHERE i.db_id=w.db_id
                AND i.ci_type=1 AND i.inv_no::text=w.record->>'inv_no' {self.pg._scope()})"""
        rows = self.pg._rows(f"""SELECT record FROM pilot_ops.works w
            WHERE w.db_id=:db AND journal=:journal {clause}
            ORDER BY record->>'timestamp', operation_id""", journal=filename)
        return data + [row["record"] for row in rows]


def journal_manager(manager, user, catalog):
    if equipment_backend() != "sqlserver" and catalog:
        pg = runtime_reader(catalog, branch_scope(user, catalog))
        manager.data_manager = _Journal(manager.data_manager, pg)
    return manager


def record_work(user, method, **payload):
    from backend.json_db.works import WorksManager
    from backend.services.equipment_pg_service import _WorkJournal, _number

    if equipment_backend() == "sqlserver":
        return method(**payload)
    catalog = payload.get("db_name")
    if equipment_backend() != "postgresql" or not catalog:
        raise EquipmentError(403, "Каталог недоступен для записи")
    pg = replace(runtime_reader(catalog, branch_scope(user, catalog)), writable=True)
    item, inv = payload.get("equipment_id"), payload.get("inv_no")
    if not item and not inv:
        if pg.scope is not None:
            raise EquipmentError(403, "Укажите карточку оборудования")
        # A manual entry without a card retains the existing shared journal.
        return method(**payload)

    def apply(tx):
        if not inv:
            number = tx.query(f"""SELECT i.inv_no::text FROM pilot_import.items i
                WHERE db_id=:db AND ci_type=1 AND i.id=:item {pg._scope()}""", item=item).scalar()
            if not number:
                raise EquipmentError(404, "Карточка не найдена")
        else:
            number = str(inv)
        card, = tx.locked([_number(number)])
        if item and str(item) != str(card["id"]):
            raise EquipmentError(409, "Указаны разные карточки")
        serial = str(payload.get("serial_number") or "").strip().casefold()
        if serial and serial not in {(card[k] or "").strip().casefold() for k in ("serial_no", "hw_serial_no")}:
            raise EquipmentError(409, "Серийный номер не совпадает с карточкой")

        def note(merge):
            updated = tx.update(card, {"descr": merge(card["descr"] or "")})
            if updated is not card:
                tx.history(card, updated, "Запись о выполненной работе")

        manager = WorksManager(_WorkJournal(tx, uuid4().hex), note_writer=note)
        args = dict(payload, equipment_id=card["id"], inv_no=str(_number(number)))
        return getattr(manager, method.__name__)(**args)

    return execute(pg, user, method.__name__, payload, apply)
