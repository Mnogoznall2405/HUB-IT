"""Presentation-only OpenCode tab correlation; never a permission or a deduplication key."""
from __future__ import annotations

import hashlib
import re
import secrets
from uuid import uuid4

OPENCODE_SESSION = r"^ses_[A-Za-z0-9]{26}$"

# Presentation-only tag for shared-actions (v4) cards: correlates the independent
# per-channel cards of concurrent same-employee logins across one shared runtime.
# Real login generations are strictly positive, so zero can never collide with or
# elevate a genuine login-scoped card; it is never a permission or dedupe key.
SHARED_ACTION_GENERATION = 0


def source_session(params: dict) -> str | None:
    meta = params.get("_meta")
    value = meta.get("ai.opencode/sessionID") if isinstance(meta, dict) else None
    return value if isinstance(value, str) and re.fullmatch(OPENCODE_SESSION, value) else None


def desktop_run_prefix(kind: str, generation: int, session: str | None) -> str:
    prefix = f"{kind}-{generation}-"
    if session is None:
        return prefix
    tag = hashlib.sha256(session.encode("ascii")).hexdigest()[:16]
    return f"{prefix}t{tag}-"


def desktop_run_id(kind: str, generation: int, session: str | None) -> str:
    # Fit the existing 64-character column even for desktopmail + 15 generation digits.
    suffix = secrets.token_urlsafe(12) if session else uuid4().hex
    return desktop_run_prefix(kind, generation, session) + suffix


def shared_action_run_prefix(session: str | None) -> str:
    """The shared-actions mcpact prefix for one exact OpenCode tab session.

    Callers must already have authorized the user/session pair: the prefix is a
    presentation correlation, never proof of ownership by itself.
    """
    return desktop_run_prefix("mcpact", SHARED_ACTION_GENERATION, session)
