"""Shared-OpenCode transcript history (app database).

The hybrid runtime (OpenCode on the employee's PC, shared runtime for web and
Android) appends every NEW visible turn here exactly once: first a reservation
carrying the prompt, then a completion carrying the reply. Legacy private local
history is never exported or replayed into this store.

Privacy posture: the rows are the employee-visible texts of the owning user's
own sessions, readable only by that user with a live session binding. Texts are
never logged here, and write failures surface as generic status codes without
SQL or payload detail.
"""
from __future__ import annotations

import time

from pydantic import BaseModel, ConfigDict, Field, model_validator
from sqlalchemy import func, select, update
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlalchemy.orm import aliased

from backend.ai_chat.desktop_scope import OPENCODE_SESSION
from backend.appdb.db import app_session
from backend.appdb.models import AppAssistantTurn

from .input_observations import INPUT_ID_PATTERN

MAX_PROMPT_BYTES = 128 * 1024
MAX_REPLY_CHARS = 65_536
PENDING_REUSE_MS = 900_000
T = AppAssistantTurn


class HistoryWrite(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    session_id: str = Field(pattern=OPENCODE_SESSION)
    input_id: str = Field(pattern=INPUT_ID_PATTERN)
    text: str = Field(max_length=MAX_PROMPT_BYTES)
    reply_id: str | None = Field(default=None, pattern=INPUT_ID_PATTERN)
    # reply_id absent -> reserve, require expected_position. reply_id present -> complete; forbid expected_position
    expected_position: int | None = Field(default=None, ge=0, le=2147483646)

    @model_validator(mode='after')
    def _validate_combination(self) -> 'HistoryWrite':
        if '\x00' in self.text:
            raise ValueError('invalid text')
        if self.reply_id is None:
            if not self.text.strip():
                raise ValueError('invalid text')
            if self.expected_position is None:
                raise ValueError('reservation requires expected_position')
            if len(self.text.encode('utf-8')) > MAX_PROMPT_BYTES:
                raise ValueError('prompt too long')
            return self
        if len(self.text) > MAX_REPLY_CHARS:
            raise ValueError('reply too long')
        if self.expected_position is not None:
            raise ValueError('completion forbids expected_position')
        if self.reply_id == self.input_id:
            raise ValueError('input and reply ids must differ')
        # An exactly empty completion is the explicit terminal settlement for a
        # host error or interruption without final text: it is not an assistant
        # message, but it does close the turn and release the next position.
        if self.text and not self.text.strip():
            raise ValueError('invalid text')
        return self


class HistoryConflict(Exception):
    """Reservation/completion lost the ordering or idempotency race: HTTP 409."""


class HistoryStoreError(Exception):
    """Datastore failure without exposed detail: HTTP 503."""


def _now_ms() -> int:
    return int(time.time() * 1000)


def _criteria(user_id: int, session_id: str):
    return (T.user_id == user_id, T.session_id == session_id)


def _reserve(db, user_id: int, item: HistoryWrite, now: int) -> int:
    criteria = _criteria(user_id, item.session_id)
    last = db.scalar(select(T).where(*criteria).order_by(T.position.desc()).limit(1))
    if (last.position if last else 0) != item.expected_position or (
        last and last.completed_ms is None and now - last.created_ms < PENDING_REUSE_MS
    ):
        raise HistoryConflict()
    position = item.expected_position + 1
    db.add(T(
        user_id=user_id,
        session_id=item.session_id,
        input_id=item.input_id,
        position=position,
        created_ms=now,
        prompt=item.text,
    ))
    db.flush()
    return position


def _complete(db, user_id: int, item: HistoryWrite, now: int) -> int:
    criteria = _criteria(user_id, item.session_id)
    result = db.execute(
        update(T)
        .where(*criteria, T.input_id == item.input_id, T.completed_ms.is_(None))
        .values(reply_id=item.reply_id, reply=item.text, completed_ms=now)
    )
    row = db.scalar(select(T).where(*criteria, T.input_id == item.input_id))
    if result.rowcount == 1:
        return int(row.position)
    # 0 rows: exact already stored tuple -> success idempotent; else 409.
    # A late response to the original input still completes it above.
    if row is not None and row.reply_id == item.reply_id and row.reply == item.text and row.completed_ms is not None:
        return int(row.position)
    raise HistoryConflict()


def store_turn(user_id: int, item: HistoryWrite) -> int:
    """Insert or complete one turn; returns the stored position."""
    now = _now_ms()
    try:
        with app_session() as db:
            if item.reply_id is None:
                return _reserve(db, user_id, item, now)
            return _complete(db, user_id, item, now)
    except IntegrityError as exc:
        # Unique constraints arbitrate races: a duplicate reservation (even the
        # same input retried) is always a conflict, never a second prompt row.
        raise HistoryConflict() from exc
    except SQLAlchemyError as exc:
        raise HistoryStoreError() from exc


def list_session_turns(user_id: int, session_id: str, before: int | None) -> list[dict]:
    criteria = _criteria(user_id, session_id)
    with app_session() as db:
        query = select(T).where(*criteria)
        if before is not None:
            query = query.where(T.position < before)
        rows = db.scalars(query.order_by(T.position.desc()).limit(32)).all()
    return [
        {
            'session_id': row.session_id,
            'input_id': row.input_id,
            'position': row.position,
            'created_ms': row.created_ms,
            'prompt': row.prompt,
            'reply_id': row.reply_id,
            'reply': row.reply,
            'completed_ms': row.completed_ms,
        }
        for row in reversed(rows)
    ]


def list_user_sessions(user_id: int) -> list[dict]:
    first = aliased(T)
    latest = (
        select(T.session_id, func.max(T.position).label('max_position'))
        .where(T.user_id == user_id)
        .group_by(T.session_id)
        .subquery()
    )
    query = (
        select(T.session_id, T.position, T.created_ms, T.completed_ms, func.substr(first.prompt, 1, 100).label('title'))
        .join(
            latest,
            (T.user_id == user_id)
            & (T.session_id == latest.c.session_id)
            & (T.position == latest.c.max_position),
        )
        .join(
            first,
            (first.user_id == user_id)
            & (first.session_id == T.session_id)
            & (first.position == 1),
        )
        .order_by(T.created_ms.desc(), T.session_id.desc())
        .limit(32)
    )
    with app_session() as db:
        rows = db.execute(query).all()
    return [
        {
            'session_id': row.session_id,
            'title': ' '.join(str(row.title or '').split()),
            'position': row.position,
            'created_ms': row.created_ms,
            'completed_ms': row.completed_ms,
        }
        for row in rows
    ]
