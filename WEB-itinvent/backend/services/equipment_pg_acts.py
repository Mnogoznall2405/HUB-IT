"""Local-only import of signed acts into the pilot schema."""
from dataclasses import replace
from datetime import datetime
import hashlib
from io import BytesIO
from uuid import uuid4

from sqlalchemy import text

from backend.database import queries
from backend.database.equipment_pg_documents import _ACT
from backend.database.equipment_pg_writes import EquipmentError, execute
from backend.services import act_upload_service as legacy
from backend.services.equipment_pg_service import _number


def parse(pg, user, name, content, manual):
    from pypdf import PdfReader

    try:
        reader = PdfReader(BytesIO(content))
        if reader.is_encrypted or not reader.pages:
            raise ValueError()
    except Exception:
        raise EquipmentError(400, "Нужен PDF без пароля с хотя бы одной страницей") from None
    warnings = []
    items = []
    sender = recipient = ""
    if not manual:
        raw, warnings = legacy._extract_pdf_text(content)
        parsed, messages = legacy._call_openrouter_act_parser(
            file_name=name, pdf_text=raw, file_bytes=content)
        warnings.extend(messages)
        parsed = parsed if isinstance(parsed, dict) else {}
        sender = str(parsed.get("from_employee") or "").strip()
        recipient = str(parsed.get("to_employee") or "").strip()
        numbers, rejected = legacy._collect_inv_nos(parsed.get("equipment_inv_nos"))
        if rejected:
            warnings.append("Пропущены некорректные инвентарные номера")
        if not numbers:
            numbers = legacy._parse_inv_nos_from_text(raw)
        if numbers:
            items = pg.cards(numbers[:1800])
            if len(items) != len(numbers):
                warnings.append("Проверьте список. Часть номеров отсутствует в выбранном каталоге или повторяется.")
    if not items:
        warnings.append("Укажите номера оборудования вручную")
    else:
        warnings.append("Проверьте распознанные номера и сотрудников перед сохранением")
    result = dict(draft_id=uuid4().hex, file_name=name, doc_date=datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
                  from_employee=sender, to_employee=recipient,
                  equipment_inv_nos=[item["inv_no"] for item in items], warnings=warnings)
    from json import dumps
    with pg.engine.begin() as conn:
        conn.execute(text("""
            INSERT INTO pilot_ops.drafts (id,db_id,actor,details,pdf,digest,expires)
            VALUES (:id,:db,:actor,CAST(:details AS jsonb),:pdf,:digest,now()+interval '30 minutes')
        """), dict(id=result["draft_id"], db=pg.db_id, actor=user.id, details=dumps(result),
                   pdf=content, digest=hashlib.sha256(content).hexdigest()))
    return {**result, "resolved_items": items}


def draft(pg, user, draft_id):
    rows = pg._rows("""
        SELECT details FROM pilot_ops.drafts
        WHERE id=:id AND db_id=:db AND actor=:actor AND expires>now() AND doc_no IS NULL
    """, id=draft_id, actor=user.id)
    if not rows:
        raise EquipmentError(404, "Черновик не найден")
    data = rows[0]["details"]
    items = pg.cards(data["equipment_inv_nos"])
    return {**data, "resolved_items": items, "equipment_inv_nos": [item["inv_no"] for item in items]}


def _supersede(tx, doc_no, ids):
    # Only the preceding act of each moved item participates. Shared acts remain
    # valid until *all* their equipment has a later act.
    tx.query(f"""
        WITH previous AS (
            SELECT DISTINCT ON (dl.item_id) dl.item_id, dl.doc_no
            FROM pilot_import.docs_list dl JOIN pilot_import.docs d USING(db_id,doc_no)
            WHERE dl.db_id=:db AND dl.doc_no<:doc AND dl.item_id=ANY(CAST(:ids AS integer[]))
              AND coalesce(dl.ci_type,1)=1 AND {_ACT}
            ORDER BY dl.item_id, dl.doc_no DESC
        ), affected AS (
            SELECT DISTINCT p.doc_no, NOT EXISTS (
                SELECT 1 FROM pilot_import.docs_list old
                WHERE old.db_id=:db AND old.doc_no=p.doc_no AND coalesce(old.ci_type,1)=1
                AND NOT EXISTS (
                    SELECT 1 FROM pilot_import.docs_list newer JOIN pilot_import.docs d USING(db_id,doc_no)
                    WHERE newer.db_id=:db AND newer.doc_no>p.doc_no AND newer.item_id=old.item_id
                      AND coalesce(newer.ci_type,1)=1 AND {_ACT}
                )
            ) AS annul FROM previous p
        )
        UPDATE pilot_import.docs d SET
            addinfo=concat_ws(chr(10),d.addinfo,'Перенос в акт №' || CAST(:doc AS text),
                              CASE WHEN a.annul THEN 'Акт аннулирован' END),
            ch_date=localtimestamp,ch_user=:username
        FROM affected a WHERE d.db_id=:db AND d.doc_no=a.doc_no
          AND coalesce(d.doc_number,'') NOT ILIKE '%аннулир%' AND coalesce(d.addinfo,'') NOT ILIKE '%аннулир%'
    """, doc=doc_no, ids=ids)


def commit(pg, user, data):
    from backend.services.equipment_pg_followup import complete
    key = data["draft_id"]
    # Generate a stamped copy outside the transaction and verify the allocation
    # under the catalog lock. Preserve the original PDF in the isolated draft.
    rows = pg._rows("""
        SELECT pdf,doc_no,(SELECT coalesce(max(doc_no),0)+1 FROM pilot_import.docs WHERE db_id=:db) AS candidate
        FROM pilot_ops.drafts WHERE id=:id AND db_id=:db AND actor=:actor AND (expires>now() OR doc_no IS NOT NULL)
    """, id=key, actor=user.id)
    if not rows:
        raise EquipmentError(404, "Черновик не найден")
    candidate = rows[0]["candidate"]
    pdf = legacy._stamp_pdf_doc_no(bytes(rows[0]["pdf"]), candidate) if not rows[0]["doc_no"] else None

    stamped_digest = hashlib.sha256(pdf).hexdigest() if pdf else None

    def apply(tx):
        record = tx.query("""
            SELECT details,digest,doc_no FROM pilot_ops.drafts
            WHERE db_id=:db AND actor=:actor AND id=:id AND expires>now() FOR UPDATE
        """, id=key).mappings().one_or_none()
        if not record:
            raise EquipmentError(404, "Черновик не найден")
        if record["doc_no"] or tx.query("""
            SELECT 1 FROM pilot_ops.drafts WHERE db_id=:db AND digest=:digest AND doc_no IS NOT NULL
        """, digest=record["digest"]).scalar():
            raise EquipmentError(409, "Файл акта уже зарегистрирован")
        info = record["details"]
        raw = data.get("equipment_inv_nos")
        numbers = list(dict.fromkeys(_number(v) for v in (info["equipment_inv_nos"] if raw is None else raw)))
        if not numbers:
            raise EquipmentError(400, "Укажите хотя бы одну карточку")
        equipment = tx.locked(numbers)
        ids = [row["id"] for row in equipment]
        if candidate != tx.query("""
            SELECT coalesce(max(doc_no),0)+1 FROM pilot_import.docs WHERE db_id=:db
        """).scalar_one():
            raise EquipmentError(409, "Номер акта уже занят, повторите сохранение")
        kind = tx.query("""
            SELECT type_no FROM pilot_import.docs WHERE db_id=:db
            AND (doc_number ILIKE '%акт%' OR addinfo ILIKE '%акт%')
            AND coalesce(doc_number,'') NOT ILIKE '%аннулир%' AND coalesce(addinfo,'') NOT ILIKE '%аннулир%'
            ORDER BY doc_date DESC NULLS LAST,doc_no DESC LIMIT 1
        """).scalar()
        if kind is None:
            raise EquipmentError(409, "В каталоге не определён тип акта")
        recipient = (data.get("to_employee") or "").strip()
        owners = tx.query("""
            SELECT owner_no FROM pilot_import.owners WHERE db_id=:db
            AND lower(trim(owner_display_name))=lower(:name) LIMIT 2
        """, name=recipient).scalars().all() if recipient else []
        if len(owners) > 1:
            raise EquipmentError(409, "Неоднозначное ФИО получателя")
        date = legacy._normalize_date(data.get("doc_date") or info["doc_date"])
        if not date:
            raise EquipmentError(400, "Укажите дату акта")
        if len((data.get("doc_date") or "").strip()) == 10:
            date = datetime.combine(date.date(), datetime.now().time())
        note = queries._build_uploaded_act_addinfo(candidate, data.get("from_employee") or "", recipient, date)
        name = queries._build_uploaded_act_file_name(note, info["file_name"])
        tx.query("""
            INSERT INTO pilot_import.docs (db_id,doc_no,doc_number,doc_date,type_no,comp_no,branch_no,
                                          loc_no,empl_no,addinfo,create_date,create_user_name,ch_date,ch_user)
            VALUES (:db,:doc,:number,:date,:kind,0,:branch,:room,:owner,:note,
                    localtimestamp,:username,localtimestamp,:username)
        """, doc=candidate, number=str(candidate), date=date, kind=kind, branch=equipment[0]["branch_no"],
                 room=equipment[0]["loc_no"], owner=owners[0] if owners else None, note=note)
        tx.query("""
            INSERT INTO pilot_import.docs_list (db_id,doc_no,item_id,ci_type)
            SELECT :db,:doc,unnest(CAST(:ids AS integer[])),1
        """, doc=candidate, ids=ids)
        tx.query("""
            UPDATE pilot_import.items SET descr=concat_ws(chr(10),nullif(descr,''),CAST(:note AS text)),
                ch_date=localtimestamp,ch_user=:username
            WHERE db_id=:db AND ci_type=1 AND id=ANY(CAST(:ids AS integer[]))
        """, note=note, ids=ids)
        file = tx.query("""
            INSERT INTO pilot_import.files
              (db_id,file_no,ci_type,item_id,file_type,file_name,file_data,file_size,file_descr,create_date,create_user)
            SELECT :db,greatest(coalesce(max(file_no),0),
                   (SELECT max(number) FROM pilot_ops.retired_ids WHERE db_id=:db AND category='photo'))+1,
                   10,:doc,1,:name,:pdf,:size,:number,localtimestamp,:username
            FROM pilot_import.files WHERE db_id=:db RETURNING file_no
        """, doc=candidate, name=name, pdf=pdf, size=round(len(pdf)/1048576, 2), number=str(candidate)).scalar_one()
        _supersede(tx, candidate, ids)
        tx.query("UPDATE pilot_ops.drafts SET doc_no=:doc WHERE db_id=:db AND actor=:actor AND id=:id",
                 doc=candidate, id=key)
        tx.changed = True
        # Pin the participants and the stamped bytes in the durable operation receipt.
        participants = {}
        for field in ("from_employee", "to_employee"):
            name = (data.get(field) or "").strip()
            matches = owners if field == "to_employee" else tx.query("""
                SELECT owner_no FROM pilot_import.owners WHERE db_id=:db
                AND lower(trim(owner_display_name))=lower(:name) LIMIT 2
            """, name=name).scalars().all() if name else []
            participants[field] = [name, matches[0] if len(matches) == 1 else None]
        return dict(_delivery=dict(people=participants, digest=stamped_digest),
                    success=True, doc_no=candidate, doc_number=str(candidate), file_no=file,
                    linked_item_ids=ids, linked_inv_nos=list(map(str, numbers)), message="Акт сохранён",
                    **complete(tx, data, candidate, numbers, recipient))

    result = execute(replace(pg, request_id=f"draft:{key}"), user, "commit_act", data, apply)
    result.pop("_delivery", None)
    if result.get("reminder_status") == "completed":
        from backend.services.equipment_pg_tasks import deliver
        if not deliver(pg, user, result["reminder_task_id"], "complete"):
            result = dict(result, reminder_status="error", reminder_warning="Акт сохранён. Закрытие задачи не подтверждено.")
    return result
