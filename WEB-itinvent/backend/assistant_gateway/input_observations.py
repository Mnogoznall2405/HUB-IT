"""Ephemeral input observations for the structured-send review.

The portal frame bridge reports the text of each prompt the user submits into
an opencode session. The HUB backend otherwise never sees those prompts (they
travel straight into the brokered runtime), so the review layer needs this
mirror to compare the model's chosen recipient and letter against what the
user actually asked — the anchor/conflict annotations on the confirmation card.

Privacy posture, deliberately tight:
- in-memory only, never written to any database or log;
- 15-minute TTL — a draft created long after the prompt is a new decision;
- per-user and global caps with oldest-first eviction;
- keyed by (user_id, opencode session id): a user can only ever influence the
  annotation of their own cards, and the annotation is UX, never authority.
"""

from __future__ import annotations

import threading
import time

from pydantic import BaseModel, ConfigDict, Field


class InputObservationRequest(BaseModel):
    """One observed composer submission: the opencode session it happened in and
    the exact text the user submitted. Capped hard at the store's own bounds."""

    model_config = ConfigDict(extra="forbid")
    session_id: str = Field(min_length=4, max_length=64)
    text: str = Field(min_length=1, max_length=4000)

_TTL_SECONDS = 15 * 60
_MAX_TEXT_CHARS = 4000
_MAX_SESSIONS_PER_USER = 32
_MAX_ENTRIES = 4096

_LOCK = threading.Lock()
_ENTRIES: dict[tuple[int, str], tuple[str, float]] = {}


def _evict(now: float) -> None:
    expired = [key for key, (_text, ts) in _ENTRIES.items() if now - ts > _TTL_SECONDS]
    for key in expired:
        _ENTRIES.pop(key, None)
    while len(_ENTRIES) > _MAX_ENTRIES:
        oldest = min(_ENTRIES.items(), key=lambda item: item[1][1])[0]
        _ENTRIES.pop(oldest, None)


def record_input_observation(*, user_id: int, session_id: str, text: str) -> None:
    session_id = str(session_id or "").strip()[:64]
    text = str(text or "")[:_MAX_TEXT_CHARS]
    if not session_id or not text.strip():
        return
    now = time.time()
    key = (int(user_id), session_id)
    with _LOCK:
        _evict(now)
        user_keys = [existing for existing in _ENTRIES if existing[0] == int(user_id) and existing != key]
        if len(user_keys) >= _MAX_SESSIONS_PER_USER:
            oldest = min(user_keys, key=lambda existing: _ENTRIES[existing][1])
            _ENTRIES.pop(oldest, None)
        _ENTRIES[key] = (text, now)


def latest_input_observation(*, user_id: int, session_id: str | None) -> str | None:
    session_id = str(session_id or "").strip()
    if not session_id:
        return None
    key = (int(user_id), session_id)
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
