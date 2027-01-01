"""Per-group settings kept in their own table (``chat_group_settings``).

A separate table keeps ``chat_conversations`` untouched, so the code is safe to
deploy before the migration runs: until the table exists every group behaves as
before (everyone may write, no description) and saving settings answers with a
clear 400 instead of breaking the chat.
"""
from __future__ import annotations

import threading
import time
from typing import Optional

from sqlalchemy import cast, null, select, union_all

from backend.chat.chat_constants import CHAT_GROUP_MANAGER_ROLES
from backend.chat.models import ChatGroupSettings, ChatMember
from backend.chat.utils import normalize_text as _normalize_text

POSTING_POLICY_ALL = "all"
POSTING_POLICY_MANAGERS = "managers"
# Closed group: nobody writes (the owner reopens it); reading and leaving stay possible.
POSTING_POLICY_CLOSED = "closed"
POSTING_POLICIES = {POSTING_POLICY_ALL, POSTING_POLICY_MANAGERS, POSTING_POLICY_CLOSED}
DESCRIPTION_MAX_LENGTH = 1000

_TABLE_RECHECK_SEC = 30.0
_POLICY_CACHE_TTL_SEC = 5.0
_lock = threading.Lock()
_table_state: dict = {"available": None, "checked_at": 0.0}
_policy_cache: dict[str, tuple[float, str]] = {}


def default_settings() -> dict:
    return {"description": None, "posting_policy": POSTING_POLICY_ALL}


def reset_runtime_state() -> None:
    """Forget the cached table probe and policies (used after migrations and in tests)."""
    with _lock:
        _table_state["available"] = None
        _table_state["checked_at"] = 0.0
        _policy_cache.clear()


def settings_table_available(session) -> bool:
    now = time.monotonic()
    with _lock:
        available = _table_state["available"]
        checked_at = float(_table_state["checked_at"] or 0.0)
        if available is True or (available is False and now - checked_at < _TABLE_RECHECK_SEC):
            return bool(available)
    try:
        # A savepoint keeps the surrounding transaction usable if the table is missing.
        with session.begin_nested():
            session.execute(select(ChatGroupSettings.conversation_id).limit(1)).first()
        result = True
    except Exception:
        result = False
    with _lock:
        _table_state["available"] = result
        _table_state["checked_at"] = now
    return result


def load_group_settings(session, conversation_id: str) -> dict:
    settings = default_settings()
    if not settings_table_available(session):
        return settings
    row = session.get(ChatGroupSettings, _normalize_text(conversation_id))
    if row is None:
        return settings
    settings["description"] = _normalize_text(row.description) or None
    policy = _normalize_text(row.posting_policy) or POSTING_POLICY_ALL
    settings["posting_policy"] = policy if policy in POSTING_POLICIES else POSTING_POLICY_ALL
    return settings


def load_group_posting_policies(session, conversation_ids) -> dict[str, str]:
    """Posting rule of many groups in one query (conversation list); {} while the table is missing."""
    ids = sorted({_normalize_text(item) for item in conversation_ids if _normalize_text(item)})
    if not ids or not settings_table_available(session):
        return {}
    rows = session.execute(
        select(ChatGroupSettings.conversation_id, ChatGroupSettings.posting_policy).where(
            ChatGroupSettings.conversation_id.in_(ids)
        )
    ).all()
    policies = {conversation_id: POSTING_POLICY_ALL for conversation_id in ids}
    for conversation_id, policy in rows:
        normalized = _normalize_text(policy) or POSTING_POLICY_ALL
        policies[conversation_id] = normalized if normalized in POSTING_POLICIES else POSTING_POLICY_ALL
    return policies


def load_sidebar_settings(session, ids: list[str], viewer_id: int) -> dict[str, dict]:
    """Fetch settings for visible groups, including only this viewer's restriction."""
    from datetime import datetime, timezone

    from backend.chat.chat_group_limits import _normalize_seconds, limits_table_available, load_slow_modes_many
    from backend.chat.chat_group_permissions import load_members_send_files_many, permissions_table_available
    from backend.chat.chat_group_restrictions import (
        _is_active, format_until, load_viewer_restrictions_many, restrictions_table_available,
    )
    from backend.chat.models import (
        ChatGroupLimits, ChatGroupPermissions, ChatGroupRestriction,
    )

    if not ids:
        return {}
    if not (settings_table_available(session) and limits_table_available(session)
            and permissions_table_available(session) and restrictions_table_available(session)):
        # Partial migrations must not disable the settings that are present.
        grouped = {cid: {} for cid in ids}
        for field, values in (
            ("posting_policy", load_group_posting_policies(session, ids)),
            ("slow_mode_seconds", load_slow_modes_many(session, ids)),
            ("members_send_files", load_members_send_files_many(session, ids)),
        ):
            for cid, value in values.items():
                grouped[cid][field] = value
        for cid, until in load_viewer_restrictions_many(session, ids, viewer_id).items():
            grouped[cid].update(viewer_restricted=True, viewer_restricted_until=format_until(until))
        return grouped

    # Read sparse settings by their own keys. Rejoining the conversations
    # table here caused an extra scan even for a four-room sidebar.
    policy = ChatGroupSettings.posting_policy
    seconds = ChatGroupLimits.slow_mode_seconds
    files = ChatGroupPermissions.members_send_files
    restricted = ChatGroupRestriction.user_id
    until = ChatGroupRestriction.restricted_until
    rows = session.execute(union_all(
        select(ChatGroupSettings.conversation_id, policy, cast(null(), seconds.type),
               cast(null(), files.type), cast(null(), restricted.type), cast(null(), until.type))
        .where(ChatGroupSettings.conversation_id.in_(ids)),
        select(ChatGroupLimits.conversation_id, null(), seconds, null(), null(), null())
        .where(ChatGroupLimits.conversation_id.in_(ids)),
        select(ChatGroupPermissions.conversation_id, null(), null(), files, null(), null())
        .where(ChatGroupPermissions.conversation_id.in_(ids)),
        select(ChatGroupRestriction.conversation_id, null(), null(), null(), restricted, until)
        .where(ChatGroupRestriction.conversation_id.in_(ids), restricted == viewer_id),
    ))
    now = datetime.now(timezone.utc)
    result = {
        cid: dict(posting_policy=POSTING_POLICY_ALL, slow_mode_seconds=0, members_send_files=True)
        for cid in ids
    }
    for group_id, rule, delay, allowed, restricted_user, deadline in rows:
        values = result[group_id]
        if rule is not None and (normalized := _normalize_text(rule)) in POSTING_POLICIES:
            values["posting_policy"] = normalized
        if delay is not None:
            values["slow_mode_seconds"] = _normalize_seconds(delay)
        if allowed is not None:
            values["members_send_files"] = bool(allowed)
        if restricted_user is not None and _is_active(deadline, now):
            values.update(viewer_restricted=True, viewer_restricted_until=format_until(deadline))
    return result


def save_group_settings(
    session,
    conversation_id: str,
    *,
    description: Optional[str] = None,
    posting_policy: Optional[str] = None,
    updated_by_user_id: int = 0,
) -> dict:
    """Upsert the provided fields; ``None`` leaves a field unchanged."""
    if not settings_table_available(session):
        raise ValueError("Настройки группы станут доступны после обновления базы данных")
    normalized_id = _normalize_text(conversation_id)
    row = session.get(ChatGroupSettings, normalized_id)
    if row is None:
        row = ChatGroupSettings(
            conversation_id=normalized_id,
            posting_policy=POSTING_POLICY_ALL,
        )
        session.add(row)
    if description is not None:
        normalized_description = _normalize_text(description)
        if len(normalized_description) > DESCRIPTION_MAX_LENGTH:
            raise ValueError(f"Описание не длиннее {DESCRIPTION_MAX_LENGTH} символов")
        row.description = normalized_description or None
    if posting_policy is not None:
        normalized_policy = _normalize_text(posting_policy).lower()
        if normalized_policy not in POSTING_POLICIES:
            raise ValueError("Unknown posting policy")
        row.posting_policy = normalized_policy
    if int(updated_by_user_id or 0) > 0:
        row.updated_by_user_id = int(updated_by_user_id)
    session.flush()
    with _lock:
        _policy_cache.pop(normalized_id, None)
    return {
        "description": _normalize_text(row.description) or None,
        "posting_policy": _normalize_text(row.posting_policy) or POSTING_POLICY_ALL,
    }


def _cached_posting_policy(session, conversation_id: str) -> str:
    now = time.monotonic()
    with _lock:
        cached = _policy_cache.get(conversation_id)
        if cached is not None and now - cached[0] < _POLICY_CACHE_TTL_SEC:
            return cached[1]
    policy = load_group_settings(session, conversation_id)["posting_policy"]
    with _lock:
        _policy_cache[conversation_id] = (now, policy)
    return policy


def enforce_group_posting_policy(
    session,
    conversation,
    current_user_id: int,
    *,
    check_slow_mode: bool = True,
) -> None:
    """Raise PermissionError when a plain member writes into a managers-only or closed group, and
    ChatSlowModeError when the group's slow mode has not elapsed (not checked when planning a send)."""
    if _normalize_text(getattr(conversation, "kind", None)) != "group":
        return
    conversation_id = _normalize_text(getattr(conversation, "id", None))
    if not conversation_id:
        return
    from backend.chat.chat_group_restrictions import enforce_not_restricted

    enforce_not_restricted(session, conversation, int(current_user_id))
    policy = _cached_posting_policy(session, conversation_id)
    if policy == POSTING_POLICY_CLOSED:
        raise PermissionError("Группа закрыта: писать в неё нельзя")
    if policy == POSTING_POLICY_MANAGERS:
        role = session.execute(
            select(ChatMember.member_role).where(
                ChatMember.conversation_id == conversation_id,
                ChatMember.user_id == int(current_user_id),
                ChatMember.left_at.is_(None),
            )
        ).scalar_one_or_none()
        if _normalize_text(role).lower() not in CHAT_GROUP_MANAGER_ROLES:
            raise PermissionError("В этой группе писать могут только владелец и модераторы")
    if check_slow_mode:
        from backend.chat.chat_group_limits import enforce_slow_mode

        enforce_slow_mode(session, conversation, int(current_user_id))
