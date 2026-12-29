"""Shared-OpenCode transcript history (app database).

The hybrid runtime (OpenCode on the employee's PC, shared runtime for web and
Android) appends every NEW visible turn here exactly once: first a reservation
carrying the prompt, optional visible progress, then one final completion. Legacy private local
history is never exported or replayed into this store.

Privacy posture: the rows are the employee-visible texts of the owning user's
own sessions, readable only by that user with a live session binding. Texts are
never logged here, and write failures surface as generic status codes without
SQL or payload detail.
"""
from __future__ import annotations

import re
import time
import unicodedata
from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator, model_validator
from sqlalchemy import func, select, update
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlalchemy.orm import aliased

from backend.ai_chat.desktop_scope import OPENCODE_SESSION
from backend.appdb.db import app_session
from backend.appdb.models import AppAssistantTurn

from .input_observations import INPUT_ID_PATTERN

MAX_PROMPT_BYTES = 128 * 1024
MAX_REPLY_CHARS = 65_536
MAX_PROGRESS_CHARS = 4096
# Distinguish an empty terminal settlement with retained progress from a
# genuine reply with the same displayed text, including on idempotent retry.
_TAG = '\x1eHUB-assistant:'
_INTERRUPTED = _TAG + 'interrupted:'
_LITERAL = _TAG + 'literal:'
_INTERRUPTED_NOTICE = 'Ответ прерван. Перед продолжением проверьте статус действий и не повторяйте выполненные.\n\n'
PENDING_REUSE_MS = 900_000
T = AppAssistantTurn


class WorkFile(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    name: str = Field(min_length=1, max_length=180)
    sha256: str = Field(pattern=r'^[0-9a-f]{64}$')
    size: int = Field(ge=1)

    @field_validator('name')
    @classmethod
    def _basename(cls, name: str) -> str:
        # Metadata only. Paths, streams, control characters, bidi overrides
        # and Windows device names should never appear as a portable label.
        stem = name.split('.', 1)[0].rstrip().upper()
        if (name.strip() != name or name.endswith('.') or any(c in '<>:"/\\|?*' for c in name)
                or any(unicodedata.category(c) in {'Cc', 'Cf', 'Cs', 'Zl', 'Zp'} for c in name)
                or re.fullmatch(r'CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³]', stem)):
            raise ValueError('invalid filename')
        return name


_Step = Annotated[str, Field(pattern=r'^[a-zA-Z0-9_.-]{1,96}$')]
_Card = Annotated[str, Field(pattern=r'^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$')]


class WorkState(BaseModel):
    """Client descriptions only. Never resolve a file or authorize an action from these ids."""
    model_config = ConfigDict(extra='forbid', strict=True)
    steps: list[_Step] = Field(default_factory=list, max_length=24)
    files: list[WorkFile] = Field(default_factory=list, max_length=8)
    cards: list[_Card] = Field(default_factory=list, max_length=8)

    @model_validator(mode='after')
    def _nonempty(self) -> 'WorkState':
        if not (self.steps or self.files or self.cards):
            raise ValueError('empty work state')
        return self


def _load_work(raw: str | None) -> WorkState | None:
    if raw:
        try:
            return WorkState.model_validate_json(raw)
        except ValidationError:
            # Never include unknown stored fields or lose the transcript over metadata.
            pass
    return None


def _final_work(previous: WorkState | None, final: WorkState) -> str:
    if previous is None:
        return final.model_dump_json()
    # The final frame may contain just the last tool. Preserve observed work.
    def merge(before, after, cap):
        return (before + [value for value in after if value not in before])[:cap]

    return WorkState(
        # Multiple calls of one tool are separate steps. A full snapshot can
        # include new occurrences of names already present in the checkpoint.
        steps=(final.steps if final.steps[:len(previous.steps)] == previous.steps
               else merge(previous.steps, final.steps, 24)),
        files=merge(previous.files, final.files, 8),
        cards=merge(previous.cards, final.cards, 8),
    ).model_dump_json()


class HistoryWrite(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    session_id: str = Field(pattern=OPENCODE_SESSION)
    input_id: str = Field(pattern=INPUT_ID_PATTERN)
    text: str = Field(max_length=MAX_PROMPT_BYTES)
    reply_id: str | None = Field(default=None, pattern=INPUT_ID_PATTERN)
    progress: bool = False
    work: WorkState | None = None
    expected_position: int | None = Field(default=None, ge=0, le=2147483646)

    @model_validator(mode='after')
    def _validate_combination(self) -> 'HistoryWrite':
        if '\x00' in self.text:
            raise ValueError('invalid text')
        if self.progress:
            if self.reply_id is not None or self.expected_position is not None:
                raise ValueError('progress cannot reserve or complete')
            if len(self.text) > MAX_PROGRESS_CHARS or (not self.text.strip() and (self.text or self.work is None)):
                raise ValueError('invalid progress')
            return self
        if self.reply_id is None:
            if self.work is not None:
                raise ValueError('reservation forbids work')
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
    if last and (
        (last.server_status == "interrupting" and (last.observed_until_ms or 0) > now)
        or (last.stop_requested_ms is not None and item.input_id.startswith("msg_hub"))
    ):
        raise HistoryConflict()
    if (last.position if last else 0) != item.expected_position or (
        last and last.completed_ms is None and (
            now - last.created_ms < PENDING_REUSE_MS
            or (last.server_binding_json and (last.observed_until_ms or 0) > now)
        )
    ):
        raise HistoryConflict()
    if last and last.server_status and item.input_id.startswith("msg_hub"):
        # A portal continuation and a stop must contend on the SAME row.
        # An INSERT at the next position alone cannot exclude a late stop.
        claimed = db.execute(update(T).where(
            *criteria, T.input_id == last.input_id, T.stop_requested_ms.is_(None),
            T.server_status != "continued",
        ).values(server_status="continued").execution_options(synchronize_session=False))
        if claimed.rowcount != 1:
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


def _active_turn(user_id: int, session_id: str, input_id: str, now: int, *, server_probe=False):
    criteria = _criteria(user_id, session_id)
    latest = select(func.max(T.position)).where(*criteria).correlate(None).scalar_subquery()
    return (
        *criteria, T.input_id == input_id, T.position == latest, T.completed_ms.is_(None),
        T.reply_id.is_(None),
        (T.created_ms > now - PENDING_REUSE_MS)
        | (T.server_binding_json.is_not(None) & (True if server_probe else T.observed_until_ms > now)),
    )


def pending_prompt(user_id: int, session_id: str, input_id: str, *, server_probe=False) -> str | None:
    """Only the currently reserved input may keep the owner's relay active."""
    try:
        with app_session() as db:
            return db.scalar(select(T.prompt).where(
                *_active_turn(user_id, session_id, input_id, _now_ms(), server_probe=server_probe)))
    except SQLAlchemyError as exc:
        raise HistoryStoreError() from exc


def _checkpoint(db, user_id: int, item: HistoryWrite, now: int) -> int:
    # Prefix agreement and the pending fence belong in the same UPDATE.
    # A delayed reader cannot shorten a newer snapshot or replace a final.
    active = _active_turn(user_id, item.session_id, item.input_id, now)
    statement = update(T).where(*active)
    if item.text:
        statement = statement.where(
            T.reply.is_(None) | (func.substr(item.text, 1, func.length(T.reply)) == T.reply)
        ).values(reply=item.text)
    if item.work is not None:
        raw = db.scalar(select(T.work_state_json).where(*active))
        previous = _load_work(raw)
        if previous is not None and (
            item.work.steps[:len(previous.steps)] != previous.steps
            or any(file not in item.work.files for file in previous.files)
            or any(card not in item.work.cards for card in previous.cards)
        ):
            raise HistoryConflict()
        # Compare-and-swap also fences same-text, out-of-order work updates.
        statement = statement.where(T.work_state_json == raw).values(work_state_json=item.work.model_dump_json())
    position = db.scalar(statement.returning(T.position).execution_options(synchronize_session=False))
    if position is None:
        raise HistoryConflict()
    return int(position)


def _display_reply(stored: str) -> str:
    if stored.startswith(_INTERRUPTED):
        return _INTERRUPTED_NOTICE + stored[len(_INTERRUPTED):]
    return stored.removeprefix(_LITERAL)


def _complete(db, user_id: int, item: HistoryWrite, now: int) -> int:
    criteria = _criteria(user_id, item.session_id)
    encoded = _LITERAL + item.text if item.text.startswith(_TAG) else item.text
    # Keep the latest checkpoint atomically when the host only has an idle id.
    value = encoded if encoded else func.coalesce(_INTERRUPTED + T.reply, '')
    result = db.execute(
        update(T)
        .where(*criteria, T.input_id == item.input_id, T.completed_ms.is_(None))
        .values(reply_id=item.reply_id, reply=value, completed_ms=now)
    )
    row = db.scalar(select(T).where(*criteria, T.input_id == item.input_id))
    if result.rowcount == 1:
        # This transaction already holds the completion lock. Merge into the
        # winning snapshot before commit; a late checkpoint cannot overwrite it.
        if item.work is not None:
            row.work_state_json = _final_work(_load_work(row.work_state_json), item.work)
        return int(row.position)
    # 0 rows: exact already stored tuple -> success idempotent; else 409.
    # A late response to the original input still completes it above.
    if row is not None and row.reply_id == item.reply_id and row.completed_ms is not None:
        if row.reply == encoded or (not encoded and (row.reply or '').startswith(_INTERRUPTED)):
            return int(row.position)
    raise HistoryConflict()


def store_turn(user_id: int, item: HistoryWrite) -> int:
    """Reserve, checkpoint or complete one turn and return its position."""
    now = _now_ms()
    try:
        with app_session() as db:
            if item.progress:
                return _checkpoint(db, user_id, item, now)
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
            'reply': _display_reply(row.reply or '') if row.completed_ms is not None else None,
            **({'progress': row.reply} if row.completed_ms is None and row.reply else {}),
            'completed_ms': row.completed_ms,
            **({'work': work.model_dump()} if (work := _load_work(row.work_state_json)) else {}),
            **({'_resume_card_id': row.resume_card_id} if row.resume_card_id else {}),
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
