"""Status and cooperative cancellation of the current, relay-admitted turn."""
import asyncio
import logging

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select, update

from . import handoff_store, history, work_state

logger = logging.getLogger(__name__)
T = history.T


class StopRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    session_id: str = Field(pattern=history.OPENCODE_SESSION)
    input_id: str = Field(pattern=history.INPUT_ID_PATTERN)


def _view(row, now, outcome=None):
    if row is None or not row.server_status:
        return None
    work = history._load_work(row.work_state_json)
    active = handoff_store._restore(row, now) is not None
    if row.completed_ms is not None:
        if row.server_status == "stopped":
            status = "stopped"
        elif not row.reply or row.reply.startswith(history._INTERRUPTED):
            status = "stopped" if row.server_status in ("interrupting", "stop_sent") else "interrupted"
        elif row.resume_card_id and row.resume_card_id != "blocked":
            if active and outcome == "pending":
                status = "waiting"
            elif active and outcome in ("executing", "confirmed"):
                status = "running"
            else:
                status = "interrupted"
        else:
            status = "done"
    elif not active or (now - row.created_ms >= history.PENDING_REUSE_MS and (row.observed_until_ms or 0) <= now):
        status = "interrupted"
    elif row.stop_requested_ms is not None:
        status = "stopping"
    else:
        status = "running"
    return {
        "session_id": row.session_id, "input_id": row.input_id, "position": row.position,
        "created_ms": row.created_ms, "completed_ms": row.completed_ms, "status": status,
        "steps": len(work.steps) if work else 0, "files": len(work.files) if work else 0,
        "can_stop": status in ("running", "waiting"),
    }


def current(user, sid, stop_id=None):
    uid = int(user.id)
    query = select(T).where(*history._criteria(uid, sid)).order_by(T.position.desc()).limit(1)
    with history.app_session() as db:
        row = db.scalar(query)
    outcome = None
    if row and row.server_status and row.completed_ms and row.resume_card_id not in (None, "blocked"):
        card = work_state.card_outcome(user, sid, row.resume_card_id.removeprefix("late:"))
        outcome = (card or {}).get("status")
    now = history._now_ms()
    view = _view(row, now, outcome)
    if stop_id is None:
        return view
    if not view or row.input_id != stop_id or row.server_status == "continued":
        raise history.HistoryConflict()
    with history.app_session() as db:
        if row.stop_requested_ms is not None:
            return view
        if not view["can_stop"]:
            raise history.HistoryConflict()
        # The same conditional update arbitrates a concurrently admitted
        # continuation. A card already executed is never undone.
        result = db.execute(update(T).where(
            *history._criteria(uid, sid), T.input_id == stop_id,
            T.position == select(T.position).where(*history._criteria(uid, sid)).order_by(
                T.position.desc()).limit(1).correlate(None).scalar_subquery(),
            T.server_status != "continued",
            T.completed_ms == row.completed_ms, T.stop_requested_ms.is_(None),
            T.server_binding_json.is_not(None), T.resume_card_id == row.resume_card_id,
        ).values(stop_requested_ms=now, server_status="stopped" if row.completed_ms else "stopping",
                 resume_card_id="blocked", next_check_ms=now).execution_options(synchronize_session=False))
        row = db.scalar(query)
        if not row or row.input_id != stop_id:
            raise history.HistoryConflict()
        if not result.rowcount and row.stop_requested_ms is None:
            raise history.HistoryConflict()
        return _view(row, now)


def _claim(owner):
    uid, sid, key = owner
    now = history._now_ms()
    with history.app_session() as db:
        # Interrupt is a session command. Never send it past the input
        # verified by the observer or let another turn race its dispatch.
        if not db.scalar(select(T.stop_requested_ms).where(
                *history._criteria(uid, sid), T.input_id == key, T.server_status == "stopping")):
            return False
        return db.execute(update(T).where(
            *history._active_turn(uid, sid, key, now), T.server_status == "stopping",
            T.server_binding_json.is_not(None),
        ).values(server_status="interrupting", observed_until_ms=now + 20_000)
          .execution_options(synchronize_session=False)).rowcount == 1


def _sent(owner):
    uid, sid, key = owner
    with history.app_session() as db:
        db.execute(update(T).where(*history._criteria(uid, sid), T.input_id == key,
                                   T.server_status == "interrupting").values(server_status="stop_sent"))


async def interrupt_if_requested(channel, owner):
    # Called only after GET verified the original input and a non-terminal turn.
    if not await asyncio.to_thread(_claim, owner):
        return
    try:
        await channel.interrupt(owner[1])
    except (TimeoutError, EOFError, ValueError):
        logger.warning("assistant_stop_ack_unknown")
    finally:
        await asyncio.to_thread(_sent, owner)
