"""OCR on a writable copy. A catalog lease prevents concurrent paid batches."""
import json
from uuid import uuid4

from sqlalchemy import text, select

from backend.database.equipment_pg_writes import EquipmentError
from backend.services import equipment_pg_quality as quality, equipment_photo_ocr_service as ocr
from backend.services.equipment_pg_photos import Ocr, _session


def configured_recognizer(image):
    if not ocr._can_analyze():
        raise ocr.PhotoOcrDisabledError()
    return ocr.openrouter_client.complete_vision(
        image_bytes=image, mime_type="image/jpeg", prompt=ocr.PROMPT, system_prompt="",
        model=ocr.configured_model(), purpose="ocr", temperature=0.0, max_tokens=ocr.LLM_MAX_TOKENS,
        timeout=ocr.LLM_TIMEOUT_SEC,
    )


def available(pg):
    return callable(pg.recognizer) and (pg.recognizer is not configured_recognizer or ocr._can_analyze())


def summary(pg):
    data = quality.ocr_summary(pg)
    rows = pg._rows("SELECT state,expires>now() AS active FROM pilot_ops.ocr_runs WHERE db_id=:db")
    state = rows[0]["state"] if rows and pg.scope is None else {}
    if state:
        state["running"] = rows[0]["active"]
    ready = available(pg)
    return dict(data, enabled=ready, configured=ready, run=state,
                model=ocr.configured_model() if pg.recognizer is configured_recognizer else "")


def reserve(pg):
    if not available(pg):
        raise EquipmentError(409, "Не подключён обработчик распознавания фото")
    if pg.scope is not None:
        raise EquipmentError(403, "Для пакета нужны права на весь каталог")
    with pg.engine.begin() as conn:
        return conn.execute(text("""
            INSERT INTO pilot_ops.ocr_runs(db_id,run_id,expires,state)
            VALUES (:db,:id,now()+interval '5 minutes',jsonb_build_object('running',true,'started_at',now()))
            ON CONFLICT(db_id) DO UPDATE SET run_id=excluded.run_id,expires=excluded.expires,state=excluded.state
            WHERE pilot_ops.ocr_runs.expires<=now() RETURNING run_id
        """), dict(db=pg.db_id, id=uuid4().hex)).scalar()


def _progress(pg, key, state, done=False):
    if done:
        state.update(running=False, finished_at=ocr._utc_now().isoformat())
    with pg.engine.begin() as conn:
        return conn.execute(text("""
            UPDATE pilot_ops.ocr_runs SET state=state || CAST(:state AS jsonb),
                expires=CASE WHEN :done THEN now() ELSE now()+interval '5 minutes' END
            WHERE db_id=:db AND run_id=:id AND expires>now()
        """), dict(db=pg.db_id, id=key, state=json.dumps(state), done=done)).rowcount


def _recognize(pg, key, item, file):
    rows = pg._rows("""
        SELECT f.file_data,f.xmin::text AS revision,f.create_date FROM pilot_import.files f
        JOIN pilot_import.items i ON i.db_id=f.db_id AND i.id=f.item_id AND i.ci_type=f.ci_type
        WHERE f.db_id=:db AND f.item_id=:item AND f.file_no=:file AND f.ci_type=1 AND f.file_type=0
    """, item=item, file=file)
    if not rows:
        raise ValueError("Photo no longer available")
    row = rows[0]
    image = ocr._prepare_image(bytes(row["file_data"] or b""))
    if not image:
        raise ValueError("Unreadable image")
    answer, usage = pg.recognizer(image)
    result = ocr.parse_model_answer(answer) or {"photo_type": ocr.VERDICT_ERROR, "serials": []}
    with pg.engine.begin() as conn, _session(conn) as session:
        found = conn.execute(text("""
            SELECT 1 FROM pilot_import.files f JOIN pilot_ops.ocr_runs r ON r.db_id=f.db_id
            WHERE f.db_id=:db AND f.file_no=:file AND f.item_id=:item AND f.ci_type=1 AND f.file_type=0
            AND f.xmin::text=:rev AND r.run_id=:key AND r.expires>now() FOR UPDATE OF f,r
        """), dict(db=pg.db_id, file=file, item=item, rev=row["revision"], key=key)).scalar()
        if not found:
            raise ValueError("Photo or lease changed")
        record = session.scalar(select(Ocr).where(Ocr.db_id == pg.db_id, Ocr.item_id == item, Ocr.file_no == file))
        if record is None:
            record = Ocr(db_id=pg.db_id, item_id=item, file_no=file)
            session.add(record)
        record.file_created_at = str(row["create_date"] or "")
        record.photo_type = result["photo_type"]
        record.serials_json = json.dumps(result["serials"])
        record.model = ocr.configured_model() if pg.recognizer is configured_recognizer else "isolated"
        record.tokens_in = int((usage or {}).get("prompt_tokens") or 0)
        record.tokens_out = int((usage or {}).get("completion_tokens") or 0)
        record.analyzed_at = ocr._utc_now()
        session.flush()
        return record.tokens_in, record.tokens_out, record.photo_type == ocr.VERDICT_ERROR


def run(pg, key, limit):
    state = dict(done=0, errors=0, tokens_in=0, tokens_out=0)
    try:
        pending = [row for row in quality._photo_rows(pg)
                   if not ocr.is_placeholder_serial(row["serial_no"])
                   and row["analyzed_stamp"] != str(row["create_date"] or "")]
        pending.sort(key=lambda r: r["photo_id"], reverse=True)
        state["planned"] = min(limit, len(pending))
        for row in pending[:limit]:
            if not _progress(pg, key, state):
                return
            try:
                used, generated, error = _recognize(pg, key, row["equipment_id"], row["photo_id"])
                state["tokens_in"] += used
                state["tokens_out"] += generated
                state["errors"] += int(error)
            except Exception:
                state["errors"] += 1
            state["done"] += 1
    except Exception:
        state["errors"] += 1
    finally:
        _progress(pg, key, state, done=True)
