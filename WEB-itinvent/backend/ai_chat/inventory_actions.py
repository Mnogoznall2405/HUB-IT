"""Inventory approvals share the catalog, row locks and idempotency ledger of the PG API."""
from dataclasses import replace

from backend.database.equipment_pg_context import equipment_backend


def pin_backend(payload):
    payload = dict(payload)
    payload.pop("_inventory_backend", None)
    mode = equipment_backend()
    if mode == "postgresql-readonly":
        raise PermissionError("Каталог оборудования доступен только для чтения.")
    if mode == "postgresql":
        payload["_inventory_backend"] = mode
    return payload


def write_catalog(database_id, payload, action_id):
    mode = equipment_backend()
    if mode == "postgresql-readonly":
        raise PermissionError("Каталог оборудования доступен только для чтения.")
    if payload.get("_inventory_backend", "sqlserver") != mode:
        raise ValueError("Источник инвентаря изменился. Подготовьте новую карточку.")
    if mode == "sqlserver":
        return None
    from backend.ai_chat.inventory_scope import catalog

    pg = catalog(database_id, write=True, request_id=action_id)
    if pg is None or pg.db_id != database_id or not pg.writable or pg.request_id != action_id:
        raise PermissionError("Не удалось подтвердить доступ к каталогу.")
    if "expected_controller" in payload:
        from backend.ai_chat.action_cards import transfer_controller

        controller = transfer_controller()
        if controller != payload["expected_controller"]:
            raise ValueError("Контролёр изменился. Подготовьте новую карточку.")
        if controller["id"] > 0:
            from backend.services.hub_service import hub_service

            pg = replace(pg, tasks=hub_service, task_controller=controller)
    return pg


def _controller(pg):
    person = pg.task_controller or {}
    return {"id": int(person.get("id") or 0), "name": str(person.get("name") or person.get("full_name") or "").strip()}


def reviewed_destination(database_id, branch_no, loc_no, expected):
    from backend.ai_chat import action_cards as cards

    if equipment_backend() == "sqlserver":
        return cards.transfer_controller(), cards.reviewed_transfer_location(branch_no, loc_no, expected, database_id)
    from backend.ai_chat.inventory_scope import catalog

    catalog(database_id)
    controller = cards.transfer_controller()
    if branch_no is None and loc_no is None:
        return controller, {}
    queries = cards.queries
    branch = queries.get_branch_by_no(branch_no, database_id) if branch_no is not None else {}
    room = queries.get_location_by_no(loc_no, database_id) if loc_no is not None else {}
    if (branch_no is not None and not branch) or (loc_no is not None and not room):
        raise ValueError("Не найден филиал или помещение для передачи.")
    for item in expected.values():
        branch_id = branch_no if branch_no is not None else item["branch_no"]
        room_id = loc_no if loc_no is not None else item["loc_no"]
        if not queries.is_location_in_branch(room_id, branch_id, database_id):
            raise ValueError("Помещение не относится к выбранному филиалу.")
    return controller, {
        "branch_name": cards._normalize_text(cards._row_get(branch, "branch_name")),
        "location_name": cards._normalize_text(cards._row_get(room, "loc_name", "location_name", "descr")),
    }


def _stock(tx, data, consume):
    from backend.database.queries import consumable_snapshot

    expected = data.get("expected_item")
    item = data.get("item_id")
    qty = data.get("qty")
    if (not expected or not item or expected.get("id") != item or expected.get("inv_no") != data.get("inv_no")
            or type(qty) is not int or qty < int(consume) or qty > 2_147_483_647):
        raise ValueError("Проверьте расходник и количество.")
    row = tx.stock(item, None)
    if consumable_snapshot(row) != expected:
        raise ValueError("Данные или остаток расходника изменились. Подготовьте новую карточку.")
    before = expected["qty"]
    after = before - qty if consume else qty
    if after < 0:
        raise ValueError("Недостаточно расходников.")
    if after != before:
        updated = tx.change_qty(item, after)
        tx.history(row, updated, data.get("reason") or ("Расход" if consume else "Корректировка остатка"))
    return dict(success=True, item_id=item, inv_no=expected["inv_no"], qty_old=before, qty_new=after,
                operation_id=data["operation_id"], message="Остаток обновлён")


def _work(tx, data, kind):
    from backend.ai_chat.action_cards import _append_works_record, _normalize_inventory_number_text
    from backend.database.queries import work_equipment_snapshot
    from backend.json_db.works import WorksManager
    from backend.services.equipment_pg_service import _WorkJournal

    expected = data.get("expected_item")
    item = data.get("equipment_id")
    stale = "Данные оборудования изменились. Подготовьте новую карточку."
    if not expected or not item or expected.get("id") != item or data.get("db_name") != tx.pg.db_id:
        raise ValueError(stale)
    row = tx.query(f"""
        SELECT i.* FROM pilot_import.items i WHERE i.db_id=:db AND i.ci_type=1 AND i.id=:item
        {tx.pg._scope()} FOR UPDATE
    """, item=item).mappings().one_or_none()
    if (not row or work_equipment_snapshot(row) != expected
            or _normalize_inventory_number_text(data.get("inv_no")) != expected.get("inv_no")
            or str(data.get("serial_number") or "").strip() != str(row["serial_no"] or "").strip()):
        raise ValueError(stale)

    def note(merge):
        updated = tx.update(row, {"descr": merge(row["descr"] or "")})
        if updated is not row:
            tx.history(row, updated, "Запись о выполненной работе")

    operation = data["operation_id"]
    manager = WorksManager(_WorkJournal(tx, operation), note_writer=note)
    record = _append_works_record(manager, kind, data, tx.pg.db_id, operation, expected)
    return dict(success=True, record=record, work_recorded=True, note_status="updated", operation_id=operation)


def execute(pg, actor, kind, payload):
    from backend.ai_chat import action_cards as cards
    from backend.database.equipment_pg_writes import EquipmentError, execute as transact
    from backend.services.equipment_pg_service import move
    from sqlalchemy.exc import SQLAlchemyError

    if not pg.writable or not pg.request_id:
        raise PermissionError("Запись в каталог недоступна.")
    data = dict(payload, operation_id=f"ac-{pg.request_id}")
    try:
        if kind in cards.ACTION_WORKS_TYPES:
            return transact(pg, actor, kind, data, lambda tx: _work(tx, data, kind))
        if kind in {cards.ACTION_CONSUMABLE_CONSUME, cards.ACTION_CONSUMABLE_QTY}:
            return transact(pg, actor, kind, data, lambda tx: _stock(tx, data, kind == cards.ACTION_CONSUMABLE_CONSUME))
        if kind == cards.ACTION_TRANSFER:
            if data.get("expected_controller") != _controller(pg):
                raise ValueError("Контролёр изменился. Подготовьте новую карточку.")
            location = data["expected_location"]
            data.update(review_location=True, review_owner_scope=True, new_branch=location.get("branch_name"),
                        new_location=location.get("location_name"))
            mode = "transfer"
        elif kind in cards.ACTION_LOCATION_CHANGE_TYPES:
            data.update(review_location=True, branch_no=data["new_branch_no"], loc_no=data["new_location_no"])
            mode = "location_transfer"
        elif kind in cards.ACTION_STATUS_CHANGE_TYPES:
            mode = "status_change"
        else:
            raise ValueError("Неизвестная операция инвентаря.")
        result = cards._equipment_change_result(move(pg, actor, data, mode))
        if result.get("job_status") == "failed":
            result["message"] = "Передача выполнена. Проверьте формирование акта, не повторяйте передачу."
        return result
    except EquipmentError as exc:
        if exc.status == 403:
            raise PermissionError(str(exc)) from exc
        raise ValueError(str(exc)) from exc
    except (SQLAlchemyError, RuntimeError):
        # The commit acknowledgement may have been lost. Do not expose SQL or advise a fresh write.
        return dict(success=False, outcome="unknown", operation_id=data["operation_id"],
                    message="Не удалось подтвердить запись. Проверьте инвентарь до повторного действия.")
