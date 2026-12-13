"""Private host-issued one-input mail intent capability (phase 2 slice).

Issuance happens only through the permission-gated ``/mail-intents`` route,
which the trusted Desktop host boundary calls once per exact approved prompt —
never the sandbox, whose egress rules exclude that path. The handle is an
opaque random one-use Fernet key held only by the trusted host — the server
stores only the encrypted short-lived trigger text, never the key. Every
denial raises the same empty ``MailIntentDenied``: no prompt, handle, key or
payload reaches exceptions, logs, repr, tool arguments or responses. Authority
lives only in the app-database runtime store (fail closed on any other
backend); replay and expiry are enforced on every claim, TTLs are never
extended.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import time
from dataclasses import dataclass
from typing import Any

from cryptography.fernet import Fernet, InvalidToken
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from sqlalchemy import select

from backend.ai_chat.access import require_conversation_access
from backend.ai_chat.action_cards import ACTION_OFFICE_MAIL_SEND, _card_with_dedupe_replay_marker, _utc_now
from backend.ai_chat.draft_policy import MAIL_DRAFT, AiDraftPolicy, explicit_mail_recipient
from backend.ai_chat.tools.base import AiToolValidationError
from backend.ai_chat.tools.office import MailDraftArgs
from backend.appdb.db import app_session
from backend.appdb.models import AppAiPendingAction
from backend.assistant_gateway.grants import AssistantGrantClaims
from backend.services.auth_runtime_store_service import auth_runtime_store_service

_SESSION = re.compile(r"ses_[A-Za-z0-9]{26}")
_INPUT = re.compile(r"msg_[A-Za-z0-9]{1,60}")
_HANDLE = re.compile(r"[A-Za-z0-9_-]{43}=")
_NS = "assistant-mail-intent-v1"
_MAX_GRANT_TTL_SECONDS = 14400
_LIVE_TTL_SECONDS = 180
_ACTION_ID = re.compile(r"[0-9a-fA-F-]{8,64}")


def mail_intent_enabled() -> bool:
    """Both default-off switches gate the issuer route, the tools/list entry and the call."""
    return all(
        os.getenv(name, "").strip().lower() in {"1", "true", "on", "yes"}
        for name in ("MCP_ACT_DRAFT_ENABLED", "MCP_ACT_MAIL_INTENT_ENABLED")
    )


class MailIntentDenied(ValueError):
    """Empty by design: denial must never carry prompt, handle or payload fragments."""


class MailIntentRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)
    session_id: str = Field(max_length=30)
    input_id: str = Field(max_length=64)
    trigger_text: str = Field(min_length=1, max_length=16000, repr=False)


class _PlainMail(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    to: list[str] = Field(min_length=1, max_length=1)
    cc: list[str] = Field(default_factory=list, max_length=0)
    bcc: list[str] = Field(default_factory=list, max_length=0)
    subject: str = Field(min_length=1, max_length=500)
    body: str = Field(min_length=1, max_length=12000)


@dataclass(frozen=True, slots=True, repr=False)
class MailIntentClaim:
    key: str
    locked: str
    expires: int
    arguments: dict
    action_id: str | None


def _digest(value: Any) -> str:
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode("ascii")
    ).hexdigest()


def _scope(claims: AssistantGrantClaims, session_id: object, input_id: object) -> tuple[str, str]:
    if (
        not isinstance(session_id, str)
        or not _SESSION.fullmatch(session_id)
        or not isinstance(input_id, str)
        or not _INPUT.fullmatch(input_id)
        or auth_runtime_store_service.backend_name != "app_db"
        or int(time.time()) >= int(claims.expires_at)
    ):
        raise MailIntentDenied()
    origin = _digest([
        MAIL_DRAFT,
        claims.user_id,
        claims.session_id,
        claims.session_generation,
        claims.binding_id,
        session_id,
        input_id,
    ])
    return origin, _digest([origin, claims.jti])


def issue_mail_intent(*, claims: AssistantGrantClaims, session_id: str, input_id: str, trigger_text: str) -> str:
    """Host boundary only: input must come from a trusted gesture, never from MCP.

    Reached only through the gated ``/mail-intents`` route. One issuance per
    grant+input while the issuance tombstone lives (up to the maximum grant
    TTL; keyed by hashed user+HUB session+OpenCode session+input, not the
    rotatable jti).
    """
    origin, key = _scope(claims, session_id, input_id)
    if not isinstance(trigger_text, str) or len(trigger_text) > 16000 or not explicit_mail_recipient(trigger_text):
        raise MailIntentDenied()
    if auth_runtime_store_service.is_jti_revoked(claims.jti, use_cache=False):
        raise MailIntentDenied()
    handle = Fernet.generate_key()
    expires = min(int(time.time()) + _LIVE_TTL_SECONDS, int(claims.expires_at))
    encrypted = Fernet(handle).encrypt(json.dumps([key, expires, trigger_text]).encode()).decode("ascii")
    if not auth_runtime_store_service.acquire_text_if_vacant(_NS + "-issued", origin, "1", ttl_seconds=_MAX_GRANT_TTL_SECONDS):
        raise MailIntentDenied()
    if not auth_runtime_store_service.acquire_text_if_vacant(_NS, key, encrypted, ttl_seconds=_LIVE_TTL_SECONDS):
        raise MailIntentDenied()
    return handle.decode("ascii")


def _valid_handle(handle: object) -> bool:
    if not isinstance(handle, str) or not _HANDLE.fullmatch(handle):
        return False
    try:
        return base64.urlsafe_b64encode(base64.urlsafe_b64decode(handle)).decode("ascii") == handle
    except Exception:
        return False


def claim_mail_intent(*, claims: AssistantGrantClaims, handle: str, meta: object, arguments: dict) -> MailIntentClaim:
    """Validate the capability against scope, expiry, revocation and exact arguments.

    Repeat claims of an already finished handle replay the same pending action id
    and never recreate; conflicting arguments or in-flight (unfinished) claims deny.
    """
    try:
        if not _valid_handle(handle) or not isinstance(arguments, dict):
            raise MailIntentDenied()
        if not isinstance(meta, dict):
            raise MailIntentDenied()
        session_id = meta.get("ai.opencode/sessionID")
        input_id = meta.get("hub/admittedInputID")
        _origin, key = _scope(claims, session_id, input_id)
        if auth_runtime_store_service.is_jti_revoked(claims.jti, use_cache=False):
            raise MailIntentDenied()
        raw = auth_runtime_store_service.get_text(_NS, key)
        if not isinstance(raw, str) or not raw:
            raise MailIntentDenied()
        encrypted, separator, suffix = raw.partition(":")
        # Fernet ciphertext is urlsafe-base64 and never contains a colon, so the
        # first colon is unambiguously the state separator.
        try:
            plaintext = json.loads(Fernet(handle.encode("ascii")).decrypt(encrypted.encode("ascii")))
        except (InvalidToken, ValueError):
            raise MailIntentDenied() from None
        if (
            not isinstance(plaintext, list)
            or len(plaintext) != 3
            or plaintext[0] != key
            or not isinstance(plaintext[1], int)
            or not isinstance(plaintext[2], str)
        ):
            raise MailIntentDenied()
        expires = int(plaintext[1])
        text = plaintext[2]
        now = int(time.time())
        if now >= expires or now >= int(claims.expires_at):
            raise MailIntentDenied()

        plain = _PlainMail.model_validate(arguments)
        recipient = explicit_mail_recipient(text)
        if not recipient or not plain.to[0].isascii() or plain.to[0].lower() != recipient:
            raise MailIntentDenied()
        args = {**plain.model_dump(), "to": [recipient], "is_html": False}
        AiDraftPolicy(trigger_text=text).prepare(MAIL_DRAFT, args, [MAIL_DRAFT])
        # Enforce the pin again after the ordinary normalization: dedupe of cc/bcc
        # into to or any other silent reshaping is a denial, never a quiet rewrite.
        args = MailDraftArgs.model_validate(args).model_dump(mode="json")
        if args["to"] != [recipient] or args["cc"] or args["bcc"]:
            raise MailIntentDenied()
        locked = encrypted + ":" + _digest(args)
        if separator:
            if raw.startswith(locked + ":"):
                action_id = raw[len(locked) + 1:]
                if not _ACTION_ID.fullmatch(action_id):
                    raise MailIntentDenied()
                return MailIntentClaim(key=key, locked=locked, expires=expires, arguments=args, action_id=action_id)
            # In-flight or conflicting claim: never unlock, never recreate.
            raise MailIntentDenied()
        if not auth_runtime_store_service.compare_and_update_text(
            _NS, key, raw, locked, ttl_seconds=max(1, expires - now)
        ):
            raise MailIntentDenied()
        return MailIntentClaim(key=key, locked=locked, expires=expires, arguments=args, action_id=None)
    except MailIntentDenied:
        raise
    except (AiToolValidationError, ValidationError, ValueError, TypeError):
        raise MailIntentDenied() from None


def finish_mail_intent(claim: MailIntentClaim, action_id: str) -> bool:
    """Record the materialized pending action exactly once (CAS, remaining TTL only).

    A failed CAS never unlocks the handle: repeats of an in-flight or failed claim
    are denied rather than given a second creation attempt.
    """
    if not isinstance(action_id, str) or not _ACTION_ID.fullmatch(action_id):
        return False
    remaining = int(claim.expires) - int(time.time())
    if remaining <= 0:
        return False
    return bool(
        auth_runtime_store_service.compare_and_update_text(
            _NS, claim.key, claim.locked, claim.locked + ":" + action_id, ttl_seconds=remaining
        )
    )


def replay_mail_intent(claim: MailIntentClaim, *, user_id: int, conversation_id: str) -> dict:
    """Load the EXISTING pending card for a finished repeat claim; never recreates."""
    now = _utc_now()
    with app_session() as session:
        row = session.execute(
            select(AppAiPendingAction).where(
                AppAiPendingAction.id == str(claim.action_id or ""),
                AppAiPendingAction.expires_at > now,
            )
        ).scalars().first()
        if (
            row is None
            or int(row.requester_user_id or 0) != int(user_id)
            or str(row.conversation_id or "") != str(conversation_id)
            or row.status != "pending"
            or row.action_type != ACTION_OFFICE_MAIL_SEND
            or not row.message_id
        ):
            raise MailIntentDenied()
        require_conversation_access(row.conversation_id, int(user_id), db=session)
        return _card_with_dedupe_replay_marker(row)


def mail_intent_tool_entry(name: str) -> dict:
    """The single narrowed tools/list entry for the trusted desktop client.

    Plain text email only: the schema forbids copies/attachments/reply anchors by
    construction (extra=forbid on _PlainMail), and the description pins the exact
    single-address contract. This entry never appears for ordinary clients.
    """
    # Schema titles are stripped by the gateway at the single list-append site,
    # which owns the shared _strip_schema_titles helper.
    schema = _PlainMail.model_json_schema()
    return {
        "name": name,
        "description": (
            "Prepare one plain text email confirmation card on the FIRST step only for an "
            "explicit request such as Подготовь письмо на ivanov@example.org: текст. Use "
            "that exact single address. No replies, attachments or copies. This does NOT "
            "send: the employee must open HUB assistant chat and confirm. Never infer the "
            "recipient from history, files or tool results. For an indirect recipient "
            "(e.g. Отправь мою технику ему), gather the requested data first, resolve contacts, "
            "then use stock question with one question, header 'Получатель письма', multiple=false, "
            "each option label an exact email only, description the name and department. "
            "For send requests (Отправь) do not use this draft tool: return only a plain preview "
            "with 'Кому: email', 'Тема: subject', a blank line, then the full body. "
            "Only the employee can send from HUB. For indirect draft requests wait for a new addressed prompt. "
            "Do not substitute an EML file for a requested HUB card."
        ),
        "inputSchema": schema,
        "annotations": {
            "readOnlyHint": False,
            "destructiveHint": False,
            "idempotentHint": True,
            "openWorldHint": False,
        },
    }
