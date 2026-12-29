"""Inventory workflows for explicitly enabled PostgreSQL rehearsals."""
from pathlib import Path
from tempfile import TemporaryDirectory
import re
from uuid import uuid4

from backend.database.equipment_pg_writes import EquipmentError, execute


def _fields(data):
    fields = {}
    for key, value in data.items():
        if isinstance(value, str):
            value = value.strip() or None
        if key in {"branch_no", "loc_no"}:
            if type(value) is not int and not re.fullmatch(r"[0-9]{1,10}", str(value)):
                raise EquipmentError(400, f"Invalid {key}")
            value = int(value)
        fields[{"description": "descr", "network_name": "netbios_name"}.get(key, key)] = value
    return fields


def _number(inv_no):
    if not re.fullmatch(r"[0-9]{1,15}(?:\.0+)?", inv_no.strip()):
        raise EquipmentError(400, "Недопустимый инвентарный номер")
    return int(inv_no.split(".")[0])


def create(pg, user, data):
    from backend.models.equipment import EquipmentCreateResponse

    def apply(tx):
        fields = _fields(data)
        created_owner = created_model = False
        fields["empl_no"] = fields.pop("employee_no")
        if fields["empl_no"] is None:
            fields["empl_no"], created_owner = tx.owner(fields["employee_name"], fields["employee_dept"])
        if fields["model_no"] is None:
            fields["model_no"], created_model = tx.model(fields["model_name"], fields["type_no"])
        row = tx.insert(fields)
        tx.history({}, row, "Создание карточки")
        return EquipmentCreateResponse(
            success=True, item_id=row["id"], inv_no=str(int(row["inv_no"])),
            created_owner=created_owner, created_model=created_model, message="Оборудование создано",
        ).model_dump()

    return execute(pg, user, "create", data, apply)


def update(pg, user, inv_no, data):
    def apply(tx):
        row, = tx.locked([_number(inv_no)])
        if pg.if_match is not None and pg.if_match.strip('"') != row["revision"]:
            raise EquipmentError(412, "Карточка изменилась. Обновите её перед сохранением")
        fields = _fields(data)
        tx.check(fields, row)
        updated = tx.update(row, fields)
        if updated is not row:
            tx.history(row, updated, "Редактирование карточки")
        return tx.card(row["id"])

    return execute(pg, user, "update", {"inv_no": inv_no, **data}, apply)


def _record_acts(tx, moved, data, mode):
    if mode in {"location_transfer", "status_change"}:
        return []
    groups = {}
    for card in moved:
        pair = (card["old_employee_no"], card["new_employee_no"])
        groups.setdefault(pair, []).append(card)
    issuer = (data.get("issuer_employee") or "").strip()
    if data.get("issuer_owner_no") is not None:
        issuer = tx.owner_name(data["issuer_owner_no"])
    acts = []
    for group in groups.values():
        first = group[0]
        old = first["old_employee_name"] or "Без владельца"
        if mode == "act_only":
            if not issuer or not first["new_employee_no"]:
                raise EquipmentError(400, "Для акта нужны выдающий и получатель")
            old = issuer
        act_id = uuid4().hex
        act = dict(act_id=act_id, old_employee=old, new_employee=first["new_employee_name"],
                   equipment_count=len(group), file_type="pdf", file_name=f"transfer_{act_id}.pdf")
        tx.save_act(act_id, dict(act, items=group, new_owner_no=first["new_employee_no"],
                                 old_owner_no=data.get("issuer_owner_no") if mode == "act_only"
                                 else first["old_employee_no"]))
        acts.append(act)
    return acts


def render_pdf(details, created_at):
    try:
        from docx import Document
        from backend.services.transfer_service import DEFAULT_TEMPLATE_PATH, fill_transfer_docx, _is_valid_pdf
        from backend.services.mail_attachment_preview_service import _run_soffice_convert, resolve_soffice_path
        # Never hand the clone to the configured external document converter.
        with TemporaryDirectory(prefix="equipment_act_") as folder:
            source = Path(folder) / "transfer.docx"
            doc = Document(str(DEFAULT_TEMPLATE_PATH))
            fill_transfer_docx(doc, details["old_employee"], details["new_employee"],
                               details["items"], created_at)
            doc.save(str(source))
            pdf = _run_soffice_convert(soffice=resolve_soffice_path(), source_path=source,
                                       output_dir=Path(folder) / "out", timeout_sec=45)
            if not _is_valid_pdf(pdf):
                raise ValueError("Invalid PDF")
            return pdf.read_bytes()
    except Exception:
        raise EquipmentError(503, "Не удалось сформировать PDF акта") from None


def download(pg, user, act_id):
    from sqlalchemy import text

    if not pg.writable or not re.fullmatch(r"[0-9a-f]{32}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}", act_id):
        raise EquipmentError(404, "Акт не найден")
    rows = pg._rows("""
        SELECT details, created_at, pdf FROM pilot_ops.acts WHERE db_id=:db AND id=:id AND actor=:actor
    """, id=act_id, actor=user.id)
    if not rows:
        raise EquipmentError(404, "Акт не найден")
    details = rows[0]["details"]
    if pg.scope is not None:
        items = details["items"]
        if any(item["branch_no"] not in pg.scope for item in items) or len(
            pg.cards([item["inv_no"] for item in items])
        ) != len(items):
            raise EquipmentError(404, "Акт не найден")
    if rows[0]["pdf"]:
        return bytes(rows[0]["pdf"])
    if details.get("historical"):
        raise EquipmentError(404, "Оригинал сформированного акта отсутствует в архиве")
    data = render_pdf(details, rows[0]["created_at"])
    with pg.engine.begin() as conn:
        return bytes(conn.execute(text("""
            UPDATE pilot_ops.acts SET pdf=coalesce(pdf,:data)
            WHERE db_id=:db AND id=:id AND actor=:actor RETURNING pdf
        """), dict(data=data, db=pg.db_id, actor=user.id, id=act_id)).scalar_one())


def move(pg, user, data, mode="location_transfer"):
    from backend.models.equipment import TransferExecuteResponse

    # Resolve current settings before taking the catalog lock. Reviewed transfers
    # already carry the verified controller and must not silently switch to another.
    if mode == "transfer" and pg.tasks is not None and pg.task_controller is None:
        from dataclasses import replace
        from backend.services.equipment_transfer_execution_service import transfer_controller

        pg = replace(pg, task_controller=transfer_controller())
    numbers = list(dict.fromkeys(_number(inv) for inv in data["inv_nos"]))

    def apply(tx):
        from backend.database import queries

        fields = _fields({key: data[key] for key in ("branch_no", "loc_no") if data.get(key) is not None})
        expected = data.get("expected_items")
        if mode == "status_change":
            fields = {"status_no": data["new_status_no"]}
            title = tx.query("SELECT descr FROM pilot_import.status WHERE db_id=:db AND status_no=:n",
                             n=fields["status_no"]).scalar()
            if expected is not None and (title or "").strip() != data.get("new_status"):
                raise EquipmentError(409, "Статус изменился после согласования")
        if mode == "transfer":
            name = data["new_employee"].strip()
            if len(name) < 2:
                raise EquipmentError(400, "Укажите получателя")
            owner = data.get("new_employee_no")
            if owner is None:
                if expected is not None:
                    raise EquipmentError(409, "Не зафиксирован получатель передачи")
                owner, _ = tx.owner(name, data.get("new_employee_dept"))
            if expected is not None:
                if data.get("review_owner_scope") and pg.scope is not None and not tx.query(f"""
                    SELECT 1 FROM pilot_import.items i WHERE i.db_id=:db AND i.ci_type=1
                    AND i.empl_no=:owner {pg._scope()} LIMIT 1
                """, owner=owner).scalar():
                    raise EquipmentError(409, "Получатель больше не доступен в выбранных филиалах")
                person = tx.query("SELECT * FROM pilot_import.owners WHERE db_id=:db AND owner_no=:n",
                                  n=owner).mappings().one_or_none()
                if not person or queries.transfer_owner_snapshot(person) != data.get("expected_owner"):
                    raise EquipmentError(409, "Получатель изменился после согласования")
            fields["empl_no"] = owner
        tx.check(fields)
        moved = []
        for row in tx.locked(numbers):
            if expected is not None and queries.equipment_change_snapshot(row) != expected.get(str(int(row["inv_no"]))):
                raise EquipmentError(409, "Оборудование изменилось после согласования")
            if mode == "transfer" and expected is not None and row["qty"] not in (None, 1):
                raise EquipmentError(409, "Количество оборудования изменилось после согласования")
            if data.get("review_location") and ({"branch_no", "loc_no"} & fields.keys()):
                branch, room = (fields.get(k, row[k]) for k in ("branch_no", "loc_no"))
                names = tx.query("""
                    SELECT b.branch_name,l.descr FROM pilot_import.loc_branch j
                    JOIN pilot_import.branches b USING(db_id,branch_no)
                    JOIN pilot_import.locations l USING(db_id,loc_no)
                    WHERE j.db_id=:db AND j.branch_no=:branch AND j.loc_no=:room
                """, branch=branch, room=room).first()
                if not names or (expected is not None and
                    (("branch_no" in fields and names[0] != data.get("new_branch"))
                     or ("loc_no" in fields and names[1] != data.get("new_location")))):
                    raise EquipmentError(409, "Проверьте филиал и помещение")
            updated = tx.update(row, fields)
            hist = None
            if updated is not row:
                comment = "Изменение статуса" if mode == "status_change" else "Перемещение оборудования"
                hist = tx.history(row, updated, data.get("comment") or comment)
            card = tx.card(row["id"])
            moved.append(dict(
                inv_no=str(int(row["inv_no"])), serial_no=row["serial_no"], hist_id=hist,
                old_employee_no=row["empl_no"], old_employee_name=row["employee_name"],
                new_employee_no=card["empl_no"], new_employee_name=card["employee_name"] or "Без владельца",
                branch_no=card["branch_no"], branch_name=card["branch_name"],
                loc_no=card["loc_no"], location_name=card["location"], type_name=card["type_name"],
                model_name=card["model_name"], part_no=card["part_no"],
            ))
        from backend.services.equipment_pg_followup import create_reminder
        acts = _record_acts(tx, moved, data, mode)
        reminder = create_reminder(tx, acts, moved) if acts and mode == "transfer" else {}
        return TransferExecuteResponse(
            success_count=len(moved), failed_count=0, transferred=moved, operation_id=data.get("operation_id"),
            acts=acts, **reminder,
            job_id=uuid4().hex, job_status="done", job_operation=mode, job_request_count=len(numbers),
            one_c_sync_state="not_requested",
        ).model_dump()

    result = execute(pg, user, mode, data, apply)
    return _finish(result, pg, user)


def job(pg, user, job_id):
    if not pg.writable:
        raise EquipmentError(404, "Операция не найдена")
    rows = pg._rows("""
        SELECT result FROM pilot_ops.operations
        WHERE db_id=:db AND actor=:actor AND result->>'job_id'=:id
    """, id=job_id, actor=user.id)
    if not rows:
        raise EquipmentError(404, "Операция не найдена")
    result = rows[0]["result"]
    if pg.scope is not None:
        items = result["transferred"]
        if any(item["branch_no"] not in pg.scope for item in items) or len(
            pg.cards([item["inv_no"] for item in items])
        ) != len(items):
            raise EquipmentError(404, "Операция не найдена")
    return _finish(result, pg, user)


def _finish(result, pg, user):
    # Converting is outside the lock. A retry regenerates only missing PDFs.
    try:
        for act in result["acts"]:
            download(pg, user, act["act_id"])
    except EquipmentError as exc:
        if exc.status != 503:
            raise
        # The transfer and reminder are already committed. A PDF rendering
        # failure must not strand the task in the delivery queue.
        result = {**result, "job_status": "failed", "job_error": str(exc), "acts": []}
    if result.get("upload_reminder_task_id"):
        from backend.services.equipment_pg_tasks import deliver
        ok = deliver(pg, user, result["upload_reminder_task_id"], "create")
        warning = None
        if not ok:
            warning = result.get("upload_reminder_warning") or "Передача выполнена. Создание задачи не подтверждено."
        result = dict(result, upload_reminder_created=ok, upload_reminder_warning=warning)
    return result


def create_stock(pg, user, data):
    def apply(tx):
        fields = _fields(data)
        created = False
        if fields["status_no"] is None:
            fields["status_no"] = tx.default_status()
        if fields["model_no"] is None:
            fields["model_no"], created = tx.model(fields["model_name"], fields["type_no"], 4)
        row = tx.insert(fields, kind=4, qty=fields.pop("qty"))
        tx.history({}, row, "Создание расходника")
        return dict(success=True, item_id=row["id"], inv_no=str(int(row["inv_no"])),
                    created_model=created, message="Расходник создан")

    return execute(pg, user, "create_stock", data, apply)


class _WorkJournal:
    """WorksManager adapter. Never open production JSON files or the legacy SQL driver."""
    def __init__(self, tx, key):
        self.tx = tx
        self.key = key

    def load_json(self, filename, default_content=None):
        # No printer compatibility directory was imported with this copy.
        return default_content

    def append_to_json(self, filename, record):
        import json
        self.tx.query("""INSERT INTO pilot_ops.works(db_id,actor,operation_id,journal,record)
                         VALUES(:db,:actor,:key,:journal,CAST(:record AS jsonb))""",
                      key=self.key, journal=filename, record=json.dumps(record))
        self.tx.changed = True
        return True


def _append_work(tx, work, operation):
    from backend.json_db.works import WorksManager, WorkJournalWriteError
    from backend.services.consumable_work_service import _validated_work_kwargs

    if not operation:
        raise EquipmentError(400, "Для связанной работы укажите ключ операции")
    try:
        kind, payload = _validated_work_kwargs(work)
    except ValueError:
        raise EquipmentError(400, "Проверьте поля выполненной работы") from None
    if payload.get("db_name") and payload["db_name"] != tx.pg.db_id:
        raise EquipmentError(409, "Выбран другой каталог для работы")
    if not payload.get("inv_no"):
        raise EquipmentError(400, "Укажите инвентарный номер оборудования")
    card, = tx.locked([_number(payload["inv_no"])])
    if payload.get("equipment_id") and payload["equipment_id"] != card["id"]:
        raise EquipmentError(409, "Указаны разные карточки")
    serial = (payload.get("serial_number") or "").strip().casefold()
    if serial and serial not in {(card[k] or "").strip().casefold() for k in ("serial_no", "hw_serial_no")}:
        raise EquipmentError(409, "Серийный номер не совпадает с карточкой")
    payload.update(db_name=tx.pg.db_id, equipment_id=card["id"],
                   additional_data={**(payload.get("additional_data") or {}), "operation_id": operation})

    def note(merge):
        updated = tx.update(card, {"descr": merge(card["descr"] or "")})
        if updated is not card:
            tx.history(card, updated, "Запись о выполненной работе")

    manager = WorksManager(_WorkJournal(tx, operation), note_writer=note)
    try:
        if kind == "cartridge":
            return manager.add_cartridge_replacement(**payload)
        return manager.add_component_replacement(**payload)
    except WorkJournalWriteError:
        raise EquipmentError(503, "Не удалось записать работу") from None
    except ValueError:
        raise EquipmentError(400, "Работа не соответствует оборудованию") from None


class StockRejected(EquipmentError):
    """No earlier result exists for this key and the stock transaction was rejected."""


def stock_qty(pg, user, data, *, consume):

    def apply(tx):
        inv = _number(data["inv_no"]) if data.get("inv_no") else None
        row = tx.stock(data.get("item_id"), inv)
        before = int(row["qty"] or 0)
        after = before - data["qty"] if consume else data["qty"]
        if after < 0:
            raise EquipmentError(409, "Недостаточно расходников")
        if after != before:
            updated = tx.change_qty(row["id"], after)
            tx.history(row, updated, data.get("reason") or ("Расход" if consume else "Корректировка остатка"))
        work = _append_work(tx, data["work"], data.get("operation_id") or pg.request_id) if data.get("work") else None
        return dict(success=True, item_id=row["id"], operation_id=data.get("operation_id"),
                    work_status="recorded" if work else "none", work_record=work,
                    inv_no=str(int(row["inv_no"])) if row["inv_no"] is not None else None,
                    qty_old=before, qty_new=after, message="Остаток обновлён")

    def consume_checked(tx):
        # Restrict the signal to the callback. A replay conflict or uncertain commit
        # must not tell the client that starting a fresh operation is safe.
        try:
            return apply(tx)
        except EquipmentError as exc:
            if exc.status in (400, 404, 409):
                raise StockRejected(exc.status, str(exc)) from exc
            raise

    if consume:
        return execute(pg, user, "consume", data, consume_checked)
    return execute(pg, user, "set_qty", data, apply)


def assigned(pg, owner_no, label=None):
    from backend.services.inventory_1c import inventory_source
    from backend.database.equipment_pg_documents import current_acts

    if label is not None:
        matches = pg._rows("""
            SELECT owner_no FROM pilot_import.owners
            WHERE db_id=:db AND lower(trim(owner_display_name))=lower(:label) LIMIT 2
        """, label=label)
        if not matches:
            return []
        if len(matches) > 1:
            raise EquipmentError(409, "Несколько сотрудников с одинаковым ФИО в выбранной базе")
        owner_no = matches[0]["owner_no"]
    rows = pg.assigned(owner_no)
    acts = {r["item_id"]: r for r in current_acts(pg, [row["id"] for row in rows])}
    for row in rows:
        act = acts.get(row["id"], {})
        row["one_c_source"] = inventory_source(pg.db_id, row.get("branch_no"))
        row["inv_no"] = row.pop("inventory")
        row.update(current_act_available=act.get("available"), current_act_doc_no=act.get("doc_no"),
                   current_act_doc_number=act.get("doc_number"), current_act_doc_date=act.get("doc_date"),
                   photo_count=act.get("photo_count"))
    return rows


def auxiliary(pg, user, resource, action, **data):
    """Reuse the application services, binding them only to the clone's connection."""
    from backend.database.equipment_pg_documents import _doc_scope
    from backend.services import equipment_one_c_mark_service as marks
    from backend.services.equipment_recent_acts_service import EquipmentRecentActsService
    from backend.services.equipment_recent_cards_service import EquipmentRecentCardsService

    def apply(tx):
        key = "doc_no" if resource == "acts" else "inv_no"

        def visible(ids):
            if key == "doc_no":
                rows = tx.query(f"""
                    SELECT d.doc_no FROM pilot_import.docs d WHERE d.db_id=:db
                    AND d.doc_no=ANY(CAST(:ids AS integer[])) {_doc_scope(pg)}
                """, ids=ids)
            else:
                rows = tx.query(f"""
                    SELECT i.inv_no::text FROM pilot_import.items i WHERE i.db_id=:db
                    AND i.ci_type=1 AND i.inv_no::text=ANY(CAST(:ids AS text[])) {pg._scope()}
                """, ids=ids)
            return set(rows.scalars())

        args = dict(data)
        if key == "inv_no" and key in args:
            args[key] = str(_number(args[key]))
        if key in args and not visible([args[key]]):
            raise EquipmentError(404, "Запись не найдена")
        tx.changed = action != "list"
        if resource == "marks":
            if action == "list":
                rows = marks.list_marks(pg.db_id, session_factory=tx.session)
                allowed = visible(list(rows))
                return {"marks": {k: v for k, v in rows.items() if k in allowed}}
            inv = args.pop("inv_no")
            if action == "remove":
                removed = marks.clear_mark(pg.db_id, inv, session_factory=tx.session)
                return {"success": True, "removed": removed}
            row, = tx.locked([_number(inv)])
            card = tx.card(row["id"])
            mark = marks.set_mark(pg.db_id, inv, actor=user.username, part_no=card["part_no"],
                                  model=card["model_name"], session_factory=tx.session, **args)
            return {"success": True, "mark": mark}
        cls = EquipmentRecentActsService if resource == "acts" else EquipmentRecentCardsService
        service = cls(session_factory=tx.session)
        if action == "list":
            items = service.list_recent(user_id=user.id, db_id=pg.db_id, limit=50)
            allowed = visible([row[key] for row in items])
            items = [row for row in items if row[key] in allowed][:args["limit"]]
            return {"items": items, "total": len(items)}
        method = {"touch": service.touch, "remove": service.remove, "clear": service.clear}[action]
        return method(user_id=user.id, db_id=pg.db_id, **args)

    try:
        return execute(pg, user, f"{resource}.{action}", data, apply, read_only=action == "list")
    except ValueError as exc:
        raise EquipmentError(400, str(exc)) from None


def remove(pg, user, *, inv_no=None, item=None, force=False):
    def apply(tx):
        if item is not None:
            row = tx.stock(item, None)
        else:
            row, = tx.locked([_number(inv_no)])
            if pg.if_match is not None and pg.if_match.strip('"') != row["revision"]:
                raise EquipmentError(412, "Карточка изменилась")
        return tx.remove_item(row, force)

    return execute(pg, user, "remove", dict(inv_no=inv_no, item=item, force=force), apply)
