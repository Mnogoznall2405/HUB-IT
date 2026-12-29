"""Two-catalog transfer for a disposable PostgreSQL copy with archival originals."""
from dataclasses import replace
from datetime import datetime
import json
from uuid import uuid4

from backend.database.equipment_pg_writes import EquipmentError, InventoryTransaction, execute
from backend.services import equipment_pg_service as cards


class _RenderRequired(Exception):
    """Roll back provisional allocations and release locks before rendering."""


def _unique(tx, sql, value):
    values = tx.query(sql, name=value).scalars().all() if value else []
    if len(values) != 1:
        raise EquipmentError(409, "Не найдено однозначное соответствие в целевом справочнике")
    return values[0]


def _resolve(tx, card, data, owner):
    kind = _unique(tx, """SELECT type_no FROM pilot_import.ci_types WHERE db_id=:db AND ci_type=1
                          AND lower(trim(type_name))=lower(trim(:name)) LIMIT 2""", card["type_name"])
    status = _unique(tx, """SELECT status_no FROM pilot_import.status WHERE db_id=:db
                            AND lower(trim(descr))=lower(trim(:name)) LIMIT 2""", card["status"])
    if not card["model_name"]:
        raise EquipmentError(409, "Сначала уточните модель оборудования")
    model, _ = tx.model(card["model_name"], kind)
    branch = data.get("target_branch_no")
    if branch is None:
        branch = _unique(tx, """SELECT branch_no FROM pilot_import.branches WHERE db_id=:db
                                AND lower(trim(branch_name))=lower(trim(:name)) LIMIT 2""", card["branch_name"])
    room = data.get("target_loc_no")
    rooms = tx.query("""
        SELECT DISTINCT l.loc_no FROM pilot_import.locations l
        JOIN pilot_import.loc_branch b ON b.db_id=l.db_id AND l.loc_no=b.loc_no
        WHERE l.db_id=:db AND b.branch_no=:branch AND
             (l.loc_no=:room OR (CAST(:room AS integer) IS NULL AND lower(trim(l.descr))=lower(trim(CAST(:name AS text)))))
        LIMIT 2
    """, room=room, branch=branch, name=card["location"]).scalars().all()
    if len(rooms) != 1:
        raise EquipmentError(409, "Укажите помещение выбранного филиала")
    return dict(type_no=kind, model_no=model, status_no=status, empl_no=owner, branch_no=branch, loc_no=rooms[0])


def _next_file(tx):
    return tx.query("""SELECT greatest(coalesce(max(file_no),0),
                          (SELECT max(number) FROM pilot_ops.retired_ids WHERE db_id=:db AND category='photo'))+1
                       FROM pilot_import.files WHERE db_id=:db""").scalar_one()


def _photos(tx, origin, item, target):
    return tx.query("""
        INSERT INTO pilot_import.files
            (db_id,file_no,ci_type,item_id,file_type,file_name,file_data,file_small_image_data,
             create_date,create_user,file_size,file_descr)
        SELECT :db,:start + row_number() OVER (ORDER BY file_no)-1,1,:target,file_type,file_name,file_data,
               file_small_image_data,create_date,create_user,file_size,file_descr
        FROM pilot_import.files WHERE db_id=:origin AND item_id=:item AND ci_type=1 AND file_type=0
    """, start=_next_file(tx), target=target, origin=origin, item=item).rowcount


def _receipt(tx, moved, rendered, owner, now):
    doc = tx.query("SELECT coalesce(max(doc_no),0)+1 FROM pilot_import.docs WHERE db_id=:db").scalar_one()
    kind = tx.query("""SELECT type_no FROM pilot_import.docs WHERE db_id=:db AND
                       (doc_number ILIKE '%акт%' OR addinfo ILIKE '%акт%')
                       ORDER BY doc_date DESC NULLS LAST,doc_no DESC LIMIT 1""").scalar()
    if kind is None:
        raise EquipmentError(409, "Уточните тип акта в целевом каталоге")
    tx.query("""
        INSERT INTO pilot_import.docs(db_id,doc_no,doc_number,doc_date,type_no,comp_no,branch_no,
                                      loc_no,empl_no,addinfo,create_date,create_user_name,ch_date,ch_user)
        VALUES(:db,:doc,:number,:date,:kind,0,:branch,:room,:owner,'Акт межбазовой передачи',
               localtimestamp,:username,localtimestamp,:username)
    """, doc=doc, number=str(doc), date=now, kind=kind, owner=owner, branch=moved[0]["branch_no"],
             room=moved[0]["loc_no"])
    tx.query("""INSERT INTO pilot_import.docs_list(db_id,doc_no,item_id,ci_type)
                SELECT :db,:doc,unnest(CAST(:ids AS integer[])),1""", doc=doc, ids=[r["new_item_id"] for r in moved])
    files = []
    for details, pdf in rendered:
        key = uuid4().hex
        name = f"transfer_{key}.pdf"
        number = _next_file(tx)
        tx.query("""
            INSERT INTO pilot_import.files(db_id,file_no,ci_type,item_id,file_type,file_name,
                file_data,file_size,file_descr,create_date,create_user)
            VALUES(:db,:num,10,:doc,1,:name,:pdf,:size,'HUB transfer receipt PDF v1',localtimestamp,:username)
        """, num=number, doc=doc, name=name, pdf=pdf, size=len(pdf)/1048576)
        files.append(dict(act_id=key, file_no=number, file_name=name, db_id=tx.pg.db_id, doc_no=doc,
                          old_employee=details["old_employee"], new_employee=details["new_employee"],
                          equipment_count=len(details["items"]), file_type="pdf"))
    return doc, files


def transfer(pg, user, data, target_scope):
    target = data["target_db"]
    numbers = list(dict.fromkeys(cards._number(v) for v in data["inv_nos"]))
    if not target or target == pg.db_id or not numbers:
        raise EquipmentError(400, "Проверьте каталог и номера оборудования")
    if not (data.get("operation_id") or pg.request_id):
        raise EquipmentError(400, "Нужен ключ операции переноса")
    from backend.services.equipment_pg_tasks import acceptance, deliver

    if data.get("task_assignee_user_ids") and pg.tasks is None:
        raise EquipmentError(409, "Назначение задач сотрудникам на копии отключено")
    if pg.scope is not None or target_scope is not None or getattr(user, "assigned_database", None):
        raise EquipmentError(403, "Требуется доступ к обоим каталогам без ограничения филиалов")
    now = datetime.now()
    rendered = None

    def apply(src):
        dst = InventoryTransaction(replace(pg, db_id=target, scope=target_scope), src.conn, user)
        rows = src.locked(numbers)
        owner = data.get("target_owner_no")
        if owner is None:
            name = (data.get("new_owner_name") or "").strip()
            if not name:
                raise EquipmentError(400, "Укажите получателя")
            owner, _ = dst.owner(name, data.get("new_owner_dept"))
        recipient = dst.owner_name(owner)
        moved, groups = [], {}
        for row in rows:
            card = src.card(row["id"])
            fields = _resolve(dst, card, data, owner)
            fields.update({key: row[key] for key in ("serial_no", "hw_serial_no", "part_no", "ip_address",
                                                      "mac_address", "netbios_name", "descr")})
            new = dst.insert(fields, qty=row["qty"], original=row)
            old_inv, new_inv = int(row["inv_no"]), int(new["inv_no"])
            issuer = card["employee_name"] or "Без владельца"
            act_item = dict(type_name=card["type_name"], model_name=card["model_name"], serial_no=row["serial_no"],
                            part_no=row["part_no"], inv_no=new_inv, inv_no_old=old_inv, old_employee_name=issuer)
            groups.setdefault(row["empl_no"], dict(old_employee=issuer, new_employee=recipient,
                                                   items=[]))["items"].append(act_item)
            moved.append(dict(inv_no=old_inv, inv_no_old=old_inv, inv_no_new=new_inv, old_item_id=row["id"],
                              new_item_id=new["id"], status="ok", act_item=act_item, branch_no=fields["branch_no"],
                              loc_no=fields["loc_no"], copied={}))
            if rendered is None:
                continue
            dst.history({}, new, f"Перенос из {pg.db_id}, инв. {old_inv}")
            src.history(row, row, f"Перенос в {target}, инв. {new_inv}")
            moved[-1]["copied"]["FILES"] = _photos(dst, pg.db_id, row["id"], new["id"])
            if src.query("""
                UPDATE pilot_import.item_records SET archive_target=:dest,archive_item=:new,
                    ch_date=localtimestamp,ch_user=:username
                WHERE db_id=:db AND id=:item AND archive_target IS NULL AND ci_type=1
            """, dest=target, new=new["id"], item=row["id"]).rowcount != 1:
                raise EquipmentError(409, "Карточка уже перемещена")
        if rendered is None:
            raise _RenderRequired(list(groups.values()))
        if [details for details, _ in rendered] != list(groups.values()):
            raise EquipmentError(409, "Данные изменились во время создания акта. Повторите операцию")
        doc, acts = _receipt(dst, moved, rendered, owner, now)
        report = dict(source_db=pg.db_id, target_db=target, operation_id=data.get("operation_id") or pg.request_id,
                      items=moved, acts=acts, act_doc_no=doc, resolved_owner_no=owner, task=None,
                      errors=[], created_refs=[], replayed=False, created_by_user_id=user.id,
                      summary=dict(total=len(moved), ok=len(moved), failed=0))
        report["task"] = acceptance(src, data, report)
        dst.query("""INSERT INTO pilot_ops.operations(db_id,actor,digest,result)
                     VALUES(:db,:actor,'transfer_receipt',CAST(:receipt AS jsonb))""",
                  receipt=json.dumps({"source_db": pg.db_id, "act_doc_no": doc}))
        return report

    def attempt():
        result = execute(pg, user, "transfer_db", data, apply, other_catalog=target)
        task = result.get("task")
        if task and not deliver(pg, user, task["id"], "create"):
            return dict(result, task=None, task_error="Перенос выполнен. Проверьте задачу приёмки по журналу.")
        return result

    try:
        return attempt()
    except _RenderRequired as pending:
        details = pending.args[0]
    rendered = [(group, cards.render_pdf(group, now)) for group in details]
    return attempt()


def receipt(pg, user, target, number, target_scope):
    if pg.scope is not None or target_scope is not None or getattr(user, "assigned_database", None):
        raise EquipmentError(404, "Акт недоступен")
    rows = pg._rows("""
        SELECT f.file_name,f.file_data FROM pilot_import.files f
        JOIN pilot_ops.operations o ON o.db_id=f.db_id AND o.actor=:actor AND o.digest='transfer_receipt'
            AND o.result->>'source_db'=:db AND o.result->>'act_doc_no'=f.item_id::text
        WHERE f.db_id=:target AND f.file_no=:number AND f.ci_type=10 AND f.file_type=1
            AND f.file_descr='HUB transfer receipt PDF v1'
    """, target=target, number=number, actor=user.id)
    if len(rows) != 1:
        raise EquipmentError(404, "Акт недоступен")
    return {"FILE_NAME": rows[0]["file_name"], "FILE_DATA": bytes(rows[0]["file_data"])}
