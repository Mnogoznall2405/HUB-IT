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
from dataclasses import dataclass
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


@dataclass(slots=True)
class _Observed:
    text: str | None  # conflicting duplicate ids invalidate text for the TTL
    ts: float
    started: bool = False
    contact: bytes | None = None  # one directory match, in memory for the same TTL


_ENTRIES: dict[tuple[int, str, str], _Observed] = {}


def _valid_ids(session_id: object, input_id: object) -> bool:
    return (
        isinstance(session_id, str)
        and isinstance(input_id, str)
        and _SESSION.fullmatch(session_id) is not None
        and _INPUT_ID.fullmatch(input_id) is not None
    )


def _evict(now: float) -> None:
    expired = [key for key, row in _ENTRIES.items() if now - row.ts > _TTL_SECONDS]
    for key in expired:
        _ENTRIES.pop(key, None)
    while len(_ENTRIES) > _MAX_ENTRIES:
        oldest = min(_ENTRIES.items(), key=lambda item: item[1].ts)[0]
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
        if existing is not None and existing.text == text:
            return
        if existing is not None:
            _ENTRIES[key] = _Observed(None, now)
            return
        user_keys = [other for other in _ENTRIES if other[0] == int(user_id)]
        if len(user_keys) >= _MAX_INPUTS_PER_USER:
            oldest = min(user_keys, key=lambda other: _ENTRIES[other].ts)
            _ENTRIES.pop(oldest, None)
        _ENTRIES[key] = _Observed(text, now)
        # The global cap is exact: eviction runs again after the insertion, so
        # the store never even transiently exceeds it.
        _evict(now)


def latest_input_observation(*, user_id: int, session_id: str | None, input_id: str | None, newest_for_review: bool = False) -> str | None:
    if not _valid_ids(session_id, input_id):
        return None
    key = (int(user_id), session_id, input_id)
    with _LOCK:
        entry = _current_review(key) if newest_for_review else _ENTRIES.get(key)
        if entry is None:
            return None
        text, ts = entry.text, entry.ts
        if time.time() - ts > _TTL_SECONDS:
            _ENTRIES.pop(key, None)
            return None
        return text


def reset_input_observations() -> None:
    """Test hook: drop every observed input."""
    with _LOCK:
        _ENTRIES.clear()


def _contact_fingerprint(address: str, mailbox_id: str | None) -> bytes:
    import hashlib
    return hashlib.sha256(f"{mailbox_id or ''}\0{address.lower()}".encode("utf-8")).digest()


def _current_review(key: tuple[int, str, str]) -> _Observed | None:
    # Called under the store lock. Never select an observation by recency.
    row = _ENTRIES.get(key)
    if row is None or not row.text or time.time() - row.ts > _TTL_SECONDS:
        return None
    if any(other != key and other[:2] == key[:2] and item.ts >= row.ts for other, item in _ENTRIES.items()):
        return None
    return row


def start_review_contact(*, user_id: int, session_id: str | None, input_id: str | None) -> bool:
    """Reserve before executing. A second lookup may only remove evidence, even if uncorrelated."""
    if not session_id:
        return False
    scope = (int(user_id), session_id)
    reserved = False
    with _LOCK:
        for key, row in _ENTRIES.items():
            if key[:2] != scope:
                continue
            if key[2] == input_id and not row.started and row.text:
                reserved = True
            else:
                row.contact = b""
            row.started = True
    return reserved


def note_review_contact(*, user_id: int, session_id: str, input_id: str, mailbox_id: str | None, query: str, data: dict) -> None:
    """Reuse the actual directory read. No extra lookup, raw contact or persistent state."""
    from backend.ai_chat.mail_send_review import resolved_preview_recipient

    if not _valid_ids(session_id, input_id):
        return
    key = (int(user_id), session_id, input_id)
    with _LOCK:
        observed = _current_review(key)
    if not observed or not observed.text or not observed.started:
        return
    address = resolved_preview_recipient(observed.text, query, data)
    with _LOCK:
        item = _current_review(key)
        if item is not None and item is observed:
            # Even a repeated or ambiguous read invalidates name-based association.
            item.contact = _contact_fingerprint(address, mailbox_id) if address and item.contact is None else b""


def review_observation(
    *, user_id: int, session_id: str, input_id: str, mailbox_id: str | None, address: str,
) -> tuple[str, bool] | None:
    if not _valid_ids(session_id, input_id):
        return None
    key = (int(user_id), session_id, input_id)
    with _LOCK:
        item = _current_review(key)
        if item is None or not item.text:
            return None
        return item.text, item.contact == _contact_fingerprint(address, mailbox_id)
