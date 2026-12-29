"""Durable wake-ups for existing server turns, never permission to execute a tool.

Only a verified v4 relay may arm a turn. A worker still has to revalidate the
login, revocation identity, permissions and individual action before continuing.
"""
from __future__ import annotations

import hmac
import json
import re

from sqlalchemy import func, select, update
from sqlalchemy.orm import aliased

from . import grants, history
from .grants import AssistantGrantClaims

T = history.T
_DOMAIN = b"hub-assistant-handoff-v1\x00"
_ARCHIVED = "archived:"


def _clear() -> dict:
    return {"server_binding_json": None, "next_check_ms": None, "observed_until_ms": None}


def _encode(claims: AssistantGrantClaims, session_id: str, input_id: str) -> str:
    fields = {"sid": claims.session_id, "jti": claims.jti, "iat": claims.issued_at, "exp": claims.expires_at}
    data = json.dumps([claims.user_id, session_id, input_id, fields], separators=(",", ":")).encode("ascii")
    fields["mac"] = hmac.digest(grants._grant_key(), _DOMAIN + data, "sha256").hex()
    return json.dumps(fields, separators=(",", ":"))


def _valid(c: AssistantGrantClaims, session_id: str, input_id: str, now: int) -> bool:
    return (
        isinstance(c, AssistantGrantClaims) and c.shared_actions is True
        and not c.shared_drafts and not c.shared_read_only
        and type(c.user_id) is int and c.user_id > 0
        and isinstance(session_id, str) and re.fullmatch(history.OPENCODE_SESSION, session_id) is not None
        and isinstance(input_id, str) and re.fullmatch(history.INPUT_ID_PATTERN, input_id) is not None
        and grants._valid_opaque(c.session_id, maximum=256) and grants._valid_opaque(c.jti, maximum=128)
        and c.session_generation == grants.assistant_session_generation(c.session_id)
        and c.binding_id == grants.assistant_binding_id(c.user_id, c.session_generation)
        and type(c.issued_at) is int and type(c.expires_at) is int
        and 0 <= c.issued_at <= now // 1000 < c.expires_at <= c.issued_at + grants._MAX_TTL_SECONDS
    )


def binding_values(claims: AssistantGrantClaims | None, session_id: str, input_id: str) -> dict:
    now = history._now_ms()
    if not _valid(claims, session_id, input_id, now):
        return _clear()
    return {
        "server_binding_json": _encode(claims, session_id, input_id),
        "next_check_ms": now + 5_000,
        "observed_until_ms": None,  # Scheduling alone is never evidence of a running turn.
    }


def _restore(row, now: int) -> AssistantGrantClaims | None:
    raw = row.server_binding_json
    if not raw or len(raw) > 8192 or not raw.isascii():
        return None
    raw = raw.removeprefix(_ARCHIVED)
    try:
        fields = json.loads(raw)
        if not isinstance(fields, dict) or not grants._valid_opaque(fields.get("sid"), maximum=256):
            return None
        generation = grants.assistant_session_generation(fields["sid"])
        claims = AssistantGrantClaims(
            user_id=row.user_id, session_id=fields["sid"], session_generation=generation,
            binding_id=grants.assistant_binding_id(row.user_id, generation),
            jti=fields["jti"], issued_at=fields["iat"], expires_at=fields["exp"], shared_actions=True,
        )
        if _valid(claims, row.session_id, row.input_id, now) and hmac.compare_digest(
            raw, _encode(claims, row.session_id, row.input_id)
        ):
            return claims
    except (ValueError, KeyError, TypeError, RecursionError):
        return None
    return None


def _turn(user_id: int, session_id: str, input_id: str):
    return T.user_id == user_id, T.session_id == session_id, T.input_id == input_id


def due(limit: int = 8) -> list[tuple[int, str, str, AssistantGrantClaims]]:
    """Claim a short polling interval, not the action. No network I/O in this transaction."""
    now = history._now_ms()
    newer = aliased(T)
    superseded = select(newer.position).where(
        newer.user_id == T.user_id, newer.session_id == T.session_id, newer.position > T.position,
    ).exists()
    ready = []
    with history.app_session() as db:
        rows = db.execute(select(
            T.user_id, T.session_id, T.input_id, T.next_check_ms, T.server_binding_json,
            (superseded & (T.completed_ms.is_(None) | T.work_state_json.is_(None))).label("obsolete"),
        ).where(T.next_check_ms <= now).order_by(T.next_check_ms, T.user_id, T.session_id, T.position)
          .limit(max(0, min(limit, 64)))).all()
        for row in rows:
            claims = None if row.obsolete else _restore(row, now)
            values = _clear() if claims is None else {"next_check_ms": min(now + 20_000, claims.expires_at * 1000)}
            key = row.user_id, row.session_id, row.input_id
            changed = db.execute(
                update(T).where(*_turn(*key), T.next_check_ms == row.next_check_ms,
                                T.server_binding_json == row.server_binding_json)
                .values(**values).execution_options(synchronize_session=False)
            )
            if claims is not None and changed.rowcount == 1:
                ready.append((*key, claims))
    return ready


def mark_archived(user_id: int, session_id: str, input_id: str) -> None:
    """Archive bookkeeping does not change the signed grant projection or its lifetime."""
    with history.app_session() as db:
        db.execute(
            update(T).where(*_turn(user_id, session_id, input_id),
                            func.substr(T.server_binding_json, 1, len(_ARCHIVED)) != _ARCHIVED)
            .values(server_binding_json=_ARCHIVED + T.server_binding_json)
            .execution_options(synchronize_session=False)
        )


def finish(user_id: int, session_id: str, input_id: str) -> None:
    with history.app_session() as db:
        db.execute(update(T).where(*_turn(user_id, session_id, input_id)).values(**_clear()))
