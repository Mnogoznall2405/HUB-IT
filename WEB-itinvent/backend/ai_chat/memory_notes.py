"""Personal memory note store operations shared by assistant surfaces.

The ai_chat HTTP surface manages notes through ``ai_chat.service``; the
desktop/OpenCode assistant reaches the same store through the MCP tools and
the LLM-gateway injection. This module holds the owner-scoped CRUD core so
neither surface imports the giant service module:

- strict ownership: every operation takes ``user_id`` from the authenticated
  context and never accepts it as input;
- same normalization/safety contract as the chat surface
  (``backend.ai_chat.memory`` primitives);
- revision/invalidation protocol of the planner store is preserved so a
  note written here is immediately visible (and safely forgettable)
  everywhere;
- note text is never logged.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
from datetime import datetime, timezone
from uuid import uuid4

from sqlalchemy import delete, func, select

from backend.ai_chat import memory as smart_memory
from backend.ai_chat.memory import (
    is_safe_memory_content,
    memory_content_hash,
    memory_query_tokens,
    normalize_memory_content,
)
from backend.appdb.db import app_session
from backend.appdb.models import (
    AppAiMemoryEvent,
    AppAiMemoryFact,
    AppAiUserMemory,
    AppAiUserMemorySource,
    AppUserSetting,
)

logger = logging.getLogger(__name__)

MEMORY_NOTE_CATEGORIES = ("preference", "work_context", "instruction", "fact")
_DEFAULT_CATEGORY = "preference"


def _env_int(name: str, default: int, *, minimum: int, maximum: int) -> int:
    try:
        value = int(str(os.environ.get(name, "") or "").strip())
    except ValueError:
        return default
    return max(minimum, min(maximum, value))


def user_note_cap() -> int:
    """Max active notes per user across all surfaces (eviction is explicit)."""
    return _env_int("AI_MEMORY_USER_CAP", 100, minimum=10, maximum=500)


def inject_max_facts() -> int:
    return _env_int("AI_MEMORY_INJECT_MAX_FACTS", 20, minimum=1, maximum=50)


def inject_max_chars() -> int:
    return _env_int("AI_MEMORY_INJECT_MAX_CHARS", 2000, minimum=200, maximum=8000)


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def memory_globally_enabled() -> bool:
    # Attribute access at call time so tests can monkeypatch the flag.
    return bool(getattr(smart_memory, "AI_PERSONAL_MEMORY_ENABLED", False))


def personal_memory_enabled(session, user_id: int) -> bool:
    if not memory_globally_enabled():
        return False
    row = session.get(AppUserSetting, int(user_id))
    return True if row is None else bool(getattr(row, "ai_personal_memory_enabled", True))


def serialize_note(row: AppAiUserMemory) -> dict:
    created = row.created_at
    updated = row.updated_at
    return {
        "id": str(row.id or ""),
        "content": str(row.content or ""),
        "category": str(row.category or "") or _DEFAULT_CATEGORY,
        "created_at": created.isoformat() if created else "",
        "updated_at": updated.isoformat() if updated else "",
    }


def normalize_category(value: object) -> str:
    normalized = str(value or "").strip().lower().replace(" ", "_")[:48]
    return normalized if normalized in MEMORY_NOTE_CATEGORIES else _DEFAULT_CATEGORY


def _record_note_write(session, row: AppAiUserMemory, before: str | None) -> None:
    """Manual-style ledger entry so forget erases snapshots consistently.

    Mirrors ``memory.record_manual_edit`` but with correct versioning for a
    freshly created note (version 1) and an assistant-surface fact key that
    cannot collide with planner keys.
    """
    metadata = session.get(AppAiMemoryFact, row.id)
    if metadata is None:
        import hashlib

        metadata = AppAiMemoryFact(
            memory_id=row.id,
            user_id=row.user_id,
            fact_key="assist_" + hashlib.sha256(row.id.encode()).hexdigest()[:32],
            version=1,
        )
        session.add(metadata)
    else:
        metadata.version += 1
    session.add(
        AppAiMemoryEvent(
            id=str(uuid4()),
            user_id=row.user_id,
            conversation_id="",
            message_id="assist-" + str(uuid4()),
            conversation_seq=0,
            status="manual",
            changes_json=json.dumps(
                [{
                    "memory_id": row.id,
                    "before": before,
                    "after": row.content,
                    "version": metadata.version,
                }],
                ensure_ascii=False,
            ),
        )
    )


def list_notes(*, user_id: int, limit: int = 200) -> dict:
    with app_session() as session:
        enabled = personal_memory_enabled(session, int(user_id))
        rows = list(
            session.execute(
                select(AppAiUserMemory)
                .where(
                    AppAiUserMemory.user_id == int(user_id),
                    AppAiUserMemory.is_active.is_(True),
                )
                .order_by(AppAiUserMemory.updated_at.desc())
                .limit(max(1, min(500, int(limit))))
            ).scalars()
        )
        descriptions = smart_memory.describe_facts(session, rows)
    return {
        "enabled": enabled,
        "items": [{**serialize_note(row), **descriptions.get(row.id, {})} for row in rows],
        "count": len(rows),
        "cap": user_note_cap(),
    }


def save_note(*, user_id: int, content: object, category: object = "") -> dict:
    """Store one durable note for the user. Returns a structured outcome.

    Outcomes: ``saved`` | ``duplicate``; raises ValueError for unsafe/invalid
    content, PermissionError when memory is disabled, OverflowError at cap.
    """
    normalized = normalize_memory_content(content)
    if not normalized:
        raise ValueError("memory content is empty")
    if not is_safe_memory_content(normalized):
        raise ValueError("memory content is not allowed")
    note_category = normalize_category(category)
    digest = memory_content_hash(normalized)
    with app_session() as session:
        if not personal_memory_enabled(session, int(user_id)):
            raise PermissionError("personal memory is disabled")
        smart_memory.bump_revision(session, int(user_id), invalidate_old=True)
        duplicate = session.execute(
            select(AppAiUserMemory).where(
                AppAiUserMemory.user_id == int(user_id),
                AppAiUserMemory.normalized_hash == digest,
                AppAiUserMemory.is_active.is_(True),
            )
        ).scalar_one_or_none()
        if duplicate is not None:
            return {"outcome": "duplicate", **serialize_note(duplicate)}
        active_count = session.execute(
            select(func.count())
            .select_from(AppAiUserMemory)
            .where(
                AppAiUserMemory.user_id == int(user_id),
                AppAiUserMemory.is_active.is_(True),
            )
        ).scalar() or 0
        if int(active_count) >= user_note_cap():
            raise OverflowError("memory note cap reached")
        row = AppAiUserMemory(
            id=str(uuid4()),
            user_id=int(user_id),
            category=note_category,
            content=normalized,
            normalized_hash=digest,
            is_active=True,
            created_at=_utcnow(),
            updated_at=_utcnow(),
        )
        session.add(row)
        session.flush()
        source = AppAiUserMemorySource(
            memory_id=row.id,
            conversation_id="",
            message_id="assist-" + str(uuid4()),
            created_at=_utcnow(),
        )
        session.add(source)
        _record_note_write(session, row, before=None)
        session.flush()
        return {"outcome": "saved", **serialize_note(row)}


def _tokens_match(first: str, second: str) -> bool:
    """Morphology-tolerant token match for Russian/English recall scoring.

    Exact token overlap misses normal inflection («таблицы» vs «таблицами»,
    «выгрузки» vs «выгрузок»). A shared prefix of 5+ characters covers the
    common Slavic/English inflection families without a stemmer dependency;
    the recall tool is a recall aid read by the model, so a slightly broader
    match is the right trade-off.
    """
    if first == second:
        return True
    common = 0
    for left, right in zip(first, second):
        if left != right:
            break
        common += 1
    return common >= 5


def _overlap_count(query_tokens: set[str], row_tokens: set[str]) -> int:
    return sum(
        1
        for token in query_tokens
        if any(_tokens_match(token, candidate) for candidate in row_tokens)
    )


def recall_notes(*, user_id: int, query: object = "", limit: int = 10) -> dict:
    """Rank active notes by token overlap with the query; no LLM involved."""
    tokens = memory_query_tokens(query)
    bounded = max(1, min(50, int(limit)))
    with app_session() as session:
        enabled = personal_memory_enabled(session, int(user_id))
        rows = list(
            session.execute(
                select(AppAiUserMemory)
                .where(
                    AppAiUserMemory.user_id == int(user_id),
                    AppAiUserMemory.is_active.is_(True),
                )
                .order_by(AppAiUserMemory.updated_at.desc())
                .limit(200)
            ).scalars()
        )
    if not tokens:
        items = rows[:bounded]
    else:
        scored = []
        for row in rows:
            overlap = _overlap_count(tokens, memory_query_tokens(row.content))
            if overlap:
                scored.append((overlap, row))
        scored.sort(key=lambda pair: pair[0], reverse=True)
        items = [row for _, row in scored[:bounded]]
    return {
        "enabled": enabled,
        "items": [serialize_note(row) for row in items],
        "count": len(items),
    }


def _delete_note_row(session, *, user_id: int, row: AppAiUserMemory) -> None:
    session.execute(
        delete(AppAiUserMemorySource).where(AppAiUserMemorySource.memory_id == row.id)
    )
    smart_memory.erase_snapshots(session, int(user_id), {row.id})
    session.execute(
        delete(AppAiMemoryFact).where(
            AppAiMemoryFact.memory_id == row.id,
            AppAiMemoryFact.user_id == int(user_id),
        )
    )
    session.delete(row)


def forget_note_by_id(*, user_id: int, memory_id: object, expected_digest: str | None = None) -> dict:
    normalized_id = str(memory_id or "").strip()
    if not normalized_id:
        raise ValueError("memory id is empty")
    with app_session() as session:
        smart_memory.bump_revision(session, int(user_id), invalidate_old=True)
        row = session.get(AppAiUserMemory, normalized_id)
        if row is None or int(row.user_id) != int(user_id):
            raise LookupError("memory item not found")
        if expected_digest is not None:
            # Card-pinned deletion: the note the employee confirmed must be exactly
            # the note that disappears — a concurrent edit invalidates the card.
            if not personal_memory_enabled(session, int(user_id)):
                raise PermissionError("Личная память отключена.")
            if not row.is_active or hashlib.sha256(str(row.content or "").encode()).hexdigest() != str(expected_digest):
                raise ValueError("Заметка изменилась. Обновите карточку.")
        forgotten_content = str(row.content or "")
        _delete_note_row(session, user_id=int(user_id), row=row)
    return {"outcome": "forgotten", "id": normalized_id, "content": forgotten_content}


def forget_note_by_text(*, user_id: int, text: object) -> dict:
    """Forget the best-matching note for freeform text.

    Raises LookupError when nothing matches and ValueError when the match is
    ambiguous; the caller (model) is expected to list notes and retry with an
    exact id in that case.
    """
    tokens = memory_query_tokens(text)
    if not tokens:
        raise ValueError("memory text is empty")
    with app_session() as session:
        rows = list(
            session.execute(
                select(AppAiUserMemory).where(
                    AppAiUserMemory.user_id == int(user_id),
                    AppAiUserMemory.is_active.is_(True),
                )
            ).scalars()
        )
    if not rows:
        raise LookupError("memory item not found")
    scored = []
    for row in rows:
        row_tokens = memory_query_tokens(row.content)
        overlap = _overlap_count(tokens, row_tokens)
        if overlap:
            coverage = overlap / max(1, len(tokens))
            scored.append((overlap, coverage, row))
    if not scored:
        raise LookupError("memory item not found")
    scored.sort(key=lambda item: (item[0], item[1]), reverse=True)
    best = scored[0]
    tied = [item for item in scored if item[0] == best[0]]
    distinct = {item[2].id for item in tied}
    if len(distinct) > 1:
        raise ValueError("memory match is ambiguous")
    return forget_note_by_id(user_id=user_id, memory_id=best[2].id)


def build_memory_injection(user_id: int, query: str = "") -> str:
    """Bounded memory lines for server-side injection into assistant prompts.

    Returns "" when memory is disabled or empty. Rendering matches the chat
    surface (``- [category] content``); content is never logged here.
    """
    max_facts = inject_max_facts()
    max_chars = inject_max_chars()
    # Same five-character inflection tolerance as recall. Rank only a bounded
    # owner-scoped snapshot, never tool results, assistant turns or attachment data.
    tokens = {word for word in memory_query_tokens(query) if len(word) >= 4}
    prefixes = {word[:5] for word in tokens if len(word) >= 5}
    with app_session() as session:
        if not personal_memory_enabled(session, int(user_id)):
            return ""
        rows = list(
            session.execute(
                select(AppAiUserMemory.category, AppAiUserMemory.content)
                .where(
                    AppAiUserMemory.user_id == int(user_id),
                    AppAiUserMemory.is_active.is_(True),
                )
                .order_by(AppAiUserMemory.updated_at.desc(), AppAiUserMemory.id.desc())
                .limit(user_note_cap() if tokens else max_facts * 2)
            )
        )
    if tokens:
        def score(row):
            words = memory_query_tokens(row.content)
            return len(tokens & words) + len(prefixes.intersection(word[:5] for word in words))

        rows.sort(key=score, reverse=True)  # Stable ties preserve newest-first order.
    lines: list[str] = []
    chars = 0
    for row in rows:
        if len(lines) >= max_facts:
            break
        if not is_safe_memory_content(row.content):
            continue
        line = f"- [{row.category}] {normalize_memory_content(row.content)}"
        if chars + len(line) + 1 > max_chars:
            continue
        lines.append(line)
        chars += len(line) + 1
    return "\n".join(lines)
