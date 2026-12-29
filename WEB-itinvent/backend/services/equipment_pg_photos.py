"""Photos on the writable clone. All ORM state uses the same isolated transaction as FILES."""
from hashlib import sha256
from io import BytesIO

from sqlalchemy import select
from sqlalchemy.orm import Session

from backend.appdb.models import AppEquipmentPhotoCheck as Check, AppEquipmentPhotoOcr as Ocr
from backend.database import equipment_photos as images
from backend.database.equipment_pg_writes import EquipmentError, execute
from backend.services import equipment_photo_check_service as checks
from backend.services import equipment_photo_ocr_service as ocr


def _session(conn):
    isolated = conn.execution_options(schema_translate_map={Check.__table__.schema: "pilot_ops"})
    return Session(bind=isolated, join_transaction_mode="rollback_only")


def read_state(pg, item, photos):
    with pg.engine.begin() as conn, _session(conn) as session:
        def rows(model):
            return session.scalars(select(model).where(model.db_id == pg.db_id, model.item_id == item))

        states = {row.file_no: checks._row_state(row, True) for row in rows(Check)}
        results = {row.file_no: (row.file_created_at, row.photo_type, row.serials_json) for row in rows(Ocr)}
    matches = {}
    if results:
        serial = pg._rows(f"""
            SELECT i.serial_no FROM pilot_import.items i
            WHERE i.db_id=:db AND i.id=:item AND i.ci_type=1 {pg._scope()}
        """, item=item)
        if not serial:
            raise EquipmentError(404, "Карточка недоступна")
        serial = serial[0]["serial_no"]
        for photo in photos:
            file = photo["file_no"]
            if file not in results or results[file][0] != photo["created_at"]:
                continue
            _, kind, raw = results[file]
            serials = ocr._decode_serials(raw)
            verified = checks.is_verified(states.get(file), photo["created_at"])
            verdict = "" if ocr.is_placeholder_serial(serial) else ocr.apply_review(
                ocr.compute_verdict(serial, kind, serials), verified)
            matches[file] = {"verdict": verdict, "serials": serials}
    return states, {"available": bool(matches), "photos": matches,
                    "confirmed": any(r["verdict"] == ocr.VERDICT_MATCH for r in matches.values())}


def _authorize(tx, item):
    if not tx.query(f"""
        SELECT 1 FROM pilot_import.items i
        WHERE i.db_id=:db AND i.id=:item AND i.ci_type=1 {tx.pg._scope()} FOR UPDATE
    """, item=item).scalar():
        raise EquipmentError(404, "Карточка недоступна")


def upload(pg, user, item, name, data, description):
    from PIL import Image

    if not data or len(data) > images.MAX_PHOTO_BYTES or not images._sniff_image_mime(data):
        raise EquipmentError(400, "Недопустимый формат фотографии")
    try:
        with Image.open(BytesIO(data)) as image:
            image.verify()
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError):
        raise EquipmentError(400, "Повреждённое изображение") from None
    file_name = (name or f"photo_{item}.jpg")[:255]
    scaled = images._downscale_full_image(data)
    if scaled:
        file_name = file_name.rsplit(".", 1)[0][:251] + ".jpg"
    content = scaled or data
    thumb = images._build_thumbnail(content)
    author = user.full_name or user.username

    def apply(tx):
        _authorize(tx, item)
        file_no, created = tx.query("""
            INSERT INTO pilot_import.files
              (db_id,file_no,ci_type,item_id,file_type,file_name,file_data,file_small_image_data,
               file_size,file_descr,create_date,create_user)
            SELECT :db,greatest(coalesce(max(file_no),0),
                   (SELECT max(number) FROM pilot_ops.retired_ids WHERE db_id=:db AND category='photo'))+1,
                   1,:item,0,:name,:data,:thumb,:size,:descr,localtimestamp,:author
            FROM pilot_import.files WHERE db_id=:db RETURNING file_no,create_date
        """, item=item, name=file_name, data=content, thumb=thumb, size=round(len(content)/1048576, 2),
                       descr=(description or "")[:255], author=author).one()
        with _session(tx.conn) as session:
            session.add(Check(db_id=pg.db_id, item_id=item, file_no=file_no, file_created_at=str(created),
                              uploaded_by_user_id=user.id, uploaded_by_name=author[:255]))
            session.flush()
        tx.changed = True
        return dict(file_no=file_no, item_id=item, file_name=file_name)

    return execute(pg, user, "upload", dict(item=item, name=name, digest=sha256(data).hexdigest(),
                                            description=description), apply)


def mark(pg, user, item, file, action, aliases, reason=""):
    reason = reason.strip()
    if action in ("reject", "edit") and not reason:
        raise EquipmentError(400, "Укажите причину отклонения")

    def apply(tx):
        _authorize(tx, item)
        meta = tx.query("""
            SELECT create_date, create_user FROM pilot_import.files
            WHERE db_id=:db AND item_id=:item AND ci_type=1 AND file_type=0 AND file_no=:file
            FOR UPDATE
        """, item=item, file=file).mappings().one_or_none()
        if not meta:
            raise EquipmentError(404, "Фото не найдено")
        stamp = str(meta["create_date"] or "")
        with _session(tx.conn) as session:
            if action in ("withdraw", "edit"):
                row = checks._load_row(session, pg.db_id, item, file, True)
                if (not row or row.file_created_at != stamp or
                        (not row.rejected_at and (action == "edit" or not row.verified_at))):
                    if action == "withdraw":
                        return {"ok": True, "changed": False}
                    raise EquipmentError(404, "Фото не отклонено")
                reviewer = row.rejected_by_user_id if row.rejected_at else row.verified_by_user_id
                if user.role != "admin" and user.id != reviewer:
                    raise EquipmentError(403, "Недостаточно прав")
                if action == "withdraw":
                    checks._clear_rejected(row)
                    checks._clear_verified(row)
                    session.flush()
                    tx.changed = True
                    return {"ok": True, "changed": True}
                row.reject_reason = reason
            else:
                try:
                    row = checks._check_photo(
                        session=session, db_id=pg.db_id, item_id=item, file_no=file, user_id=user.id,
                        meta={"created_at": stamp, "created_by": meta["create_user"]}, aliases=aliases,
                        with_reject=True,
                    )
                except checks.OwnPhotoVerificationError:
                    raise EquipmentError(403, "Нельзя проверять собственное фото") from None
                name = (user.full_name or user.username)[:255]
                if action == "verify":
                    checks._clear_rejected(row)
                    if not row.verified_at:
                        row.verified_by_user_id = user.id
                        row.verified_by_name = name
                        row.verified_at = checks._utc_now()
                elif action == "reject":
                    checks._clear_verified(row)
                    row.rejected_by_user_id = user.id
                    row.rejected_by_name = name
                    row.rejected_at = checks._utc_now()
                    row.reject_reason = reason
            session.flush()
            tx.changed = True
            return dict(file_no=file, verified=bool(row.verified_at), verified_by=row.verified_by_name or "",
                        verified_at=row.verified_at.isoformat() if row.verified_at else None,
                        rejected=bool(row.rejected_at), rejected_by=row.rejected_by_name or "",
                        rejected_at=row.rejected_at.isoformat() if row.rejected_at else None,
                        reject_reason=row.reject_reason or "", can_unverify=True, can_verify=bool(row.rejected_at))

    return execute(pg, user, action, dict(item=item, file=file, reason=reason), apply)


def rotate(pg, user, item, file, degrees):
    angle = degrees % 360
    if angle not in images.ROTATE_DEGREES:
        raise EquipmentError(400, "Допустимы 90, 180 и 270 градусов")
    # Keep decoding outside the write transaction. Refuse a stale overwrite.
    rows = pg._rows(f"""
        SELECT f.file_data, f.file_name, f.xmin::text AS revision FROM pilot_import.files f
        JOIN pilot_import.items i ON i.id=f.item_id AND i.db_id=f.db_id AND i.ci_type=f.ci_type
        WHERE f.db_id=:db AND f.item_id=:item AND f.file_no=:file AND f.ci_type=1 AND f.file_type=0
        {pg._scope()}
    """, item=item, file=file)
    if not rows or not rows[0]["file_data"]:
        raise EquipmentError(404, "Фото не найдено")
    row = rows[0]
    try:
        data, name = images._rotate_image_bytes(bytes(row["file_data"]), row["file_name"] or "", angle)
    except images.PhotoValidationError:
        raise EquipmentError(400, "Невозможно повернуть изображение") from None
    thumb = images._build_thumbnail(data)
    size = round(len(data)/1048576, 2)

    def apply(tx):
        _authorize(tx, item)
        if tx.query("""
            UPDATE pilot_import.files SET file_data=:data,file_name=:name,file_small_image_data=:thumb,file_size=:size
            WHERE db_id=:db AND item_id=:item AND file_no=:file AND ci_type=1 AND file_type=0
              AND xmin::text=:revision
        """, data=data, name=name, thumb=thumb, size=size, item=item, file=file,
                    revision=row["revision"]).rowcount != 1:
            raise EquipmentError(409, "Фотография изменилась")
        tx.changed = True
        return dict(ok=True, file_no=file, file_name=name, size_mb=size, has_thumb=thumb is not None)

    return execute(pg, user, "rotate", dict(item=item, file=file, degrees=angle), apply)


def resume(pg, user, action, *, upload_id=None, item=None, data=None, index=None):
    from dataclasses import replace
    from pathlib import Path
    from backend.services import equipment_photo_upload_service as chunks

    if not pg.chunk_root:
        raise EquipmentError(503, "Не настроено временное хранилище загрузок")
    root = Path(pg.chunk_root)
    if root.is_absolute():
        try:
            root.mkdir(parents=True, exist_ok=True)
        except OSError:
            raise EquipmentError(503, "Временное хранилище загрузок недоступно") from None
    if not root.is_absolute() or not root.is_dir():
        raise EquipmentError(503, "Временное хранилище загрузок недоступно")

    with chunks.isolated_uploads(root / "pilot_uploads"):
        if upload_id is not None:
            manifest = chunks.get_manifest(upload_id, user.id)
            if manifest["db_id"] != pg.db_id:
                raise EquipmentError(404, "Загрузка не найдена")
            item = manifest["item_id"]
        if not pg._rows(f"""
            SELECT 1 FROM pilot_import.items i WHERE i.db_id=:db AND i.id=:item AND i.ci_type=1
            {pg._scope()}
        """, item=item):
            raise EquipmentError(404, "Карточка недоступна")
        if action == "create":
            state = chunks.create_session(user_id=user.id, db_id=pg.db_id, item_id=item, **data)
            if state["status"] == "complete" and not pg._rows("""
                SELECT 1 FROM pilot_import.files WHERE db_id=:db AND item_id=:item AND file_no=:file
                AND ci_type=1 AND file_type=0
            """, item=item, file=state["file_no"]):
                chunks.discard_completed(state["upload_id"], user.id)
                return chunks.create_session(user_id=user.id, db_id=pg.db_id, item_id=item, **data)
            return state
        if action == "state":
            return chunks.get_state(upload_id, user.id)
        if action == "chunk":
            return chunks.put_chunk(upload_id, user.id, index, data)
        if action == "abort":
            chunks.abort(upload_id, user.id)
            return {"ok": True}

        def commit(session, content):
            # A crash between database commit and the spool result must not duplicate FILES.
            isolated = replace(pg, request_id=f"chunks:{upload_id}:{session['created_at']}")
            return upload(isolated, user, item, session["file_name"], content, session["description"])

        result, _ = chunks.complete(upload_id, user.id, commit=commit)
        return result


def remove(pg, user, item, file):
    def apply(tx):
        _authorize(tx, item)
        if tx.query("""
            DELETE FROM pilot_import.files WHERE db_id=:db AND file_no=:file AND item_id=:item
              AND file_type=0 AND ci_type=1
        """, item=item, file=file).rowcount != 1:
            raise EquipmentError(404, "Фото не найдено")
        tx.query("""
            INSERT INTO pilot_ops.retired_ids(db_id,category,number,actor)
            VALUES (:db,'photo',:file,:actor)
        """, file=file)
        for table in ("equipment_photo_checks", "equipment_photo_ocr"):
            tx.query(f"DELETE FROM pilot_ops.{table} WHERE db_id=:db AND item_id=:item AND file_no=:file",
                     item=item, file=file)
        tx.changed = True
        return {"ok": True}

    return execute(pg, user, "delete_photo", dict(item=item, file=file), apply)
