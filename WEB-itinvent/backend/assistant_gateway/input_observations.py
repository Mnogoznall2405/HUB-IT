"""Ephemeral input observations for the structured-send review.

The portal frame bridge reports the text of each prompt the user submits into
an opencode session, correlated by the exact admitted input id. The HUB backend
otherwise never sees those prompts (they travel straight into the brokered
runtime), so the review layer needs this mirror to compare the model's chosen
recipient and letter against what the user actually asked — the anchor/conflict
annotations on the confirmation card. The same exact text also pins the
document name the user asked for; it is never authority.

Privacy posture, deliberately tight:
- in-memory only, never written to any database or log;
- 15-minute TTL — a draft created long after the prompt is a new decision;
- per-user and global caps with oldest-first eviction;
- keyed by (user_id, opencode session id, exact input id): uncorrelated text is
  never stored, a user can only ever influence the annotation of their own
  cards, and the annotation is UX, never authority.
"""

from __future__ import annotations

import re
import threading
import time

from pydantic import BaseModel, ConfigDict, Field

from backend.ai_chat.desktop_scope import OPENCODE_SESSION

_MAX_TEXT_CHARS = 16_000

INPUT_ID_PATTERN = r"^msg_[A-Za-z0-9]{1,60}$"
_INPUT_ID = re.compile(INPUT_ID_PATTERN)
_SESSION = re.compile(OPENCODE_SESSION)


class InputObservationRequest(BaseModel):
    """One observed composer submission: the opencode session, the exact admitted
    input id and the exact text the user submitted. Capped hard at the store's own
    bounds. A missing input_id is the legacy pre-correlation shape: accepted as a
    no-op, never stored, because uncorrelated text must not anchor a review."""

    model_config = ConfigDict(extra="forbid")
    session_id: str = Field(pattern=OPENCODE_SESSION)
    input_id: str | None = Field(default=None, pattern=INPUT_ID_PATTERN)
    text: str = Field(min_length=1, max_length=_MAX_TEXT_CHARS)

_TTL_SECONDS = 15 * 60
_MAX_INPUTS_PER_USER = 32
_MAX_ENTRIES = 1024

_LOCK = threading.Lock()
# value (text, ts): a valid observation; value (None, ts): invalidated by a
# conflicting duplicate id for the rest of the TTL window.
_ENTRIES: dict[tuple[int, str, str], tuple[str | None, float]] = {}


def _valid_ids(session_id: object, input_id: object) -> bool:
    return (
        isinstance(session_id, str)
        and isinstance(input_id, str)
        and _SESSION.fullmatch(session_id) is not None
        and _INPUT_ID.fullmatch(input_id) is not None
    )


def _evict(now: float) -> None:
    expired = [key for key, (_text, ts) in _ENTRIES.items() if now - ts > _TTL_SECONDS]
    for key in expired:
        _ENTRIES.pop(key, None)
    while len(_ENTRIES) > _MAX_ENTRIES:
        oldest = min(_ENTRIES.items(), key=lambda item: item[1][1])[0]
        _ENTRIES.pop(oldest, None)


def record_input_observation(*, user_id: int, session_id: str | None, input_id: str | None, text: str) -> None:
    """Store one exactly-correlated observation. Invalid or missing ids, empty or
    oversize text are rejected (no-op) rather than truncated or broadened. An
    identical replay never refreshes; a conflicting duplicate invalidates the key
    for the rest of the TTL so neither text can anchor a review."""
    if not _valid_ids(session_id, input_id):
        return
    text = str(text or "")
    if not text.strip() or len(text) > _MAX_TEXT_CHARS:
        return
    now = time.time()
    key = (int(user_id), session_id, input_id)
    with _LOCK:
        _evict(now)
        existing = _ENTRIES.get(key)
        if existing is not None and existing[0] == text:
            return
        if existing is not None:
            _ENTRIES[key] = (None, now)
            return
        user_keys = [other for other in _ENTRIES if other[0] == int(user_id)]
        if len(user_keys) >= _MAX_INPUTS_PER_USER:
            oldest = min(user_keys, key=lambda other: _ENTRIES[other][1])
            _ENTRIES.pop(oldest, None)
        _ENTRIES[key] = (text, now)
        # The global cap is exact: eviction runs again after the insertion, so
        # the store never even transiently exceeds it.
        _evict(now)


def latest_input_observation(*, user_id: int, session_id: str | None, input_id: str | None) -> str | None:
    if not _valid_ids(session_id, input_id):
        return None
    key = (int(user_id), session_id, input_id)
    with _LOCK:
        entry = _ENTRIES.get(key)
        if entry is None:
            return None
        text, ts = entry
        if time.time() - ts > _TTL_SECONDS:
            _ENTRIES.pop(key, None)
            return None
        return text


def reset_input_observations() -> None:
    """Test hook: drop every observed input."""
    with _LOCK:
        _ENTRIES.clear()
