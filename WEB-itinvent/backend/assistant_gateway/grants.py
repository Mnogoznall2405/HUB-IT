"""Stateless HMAC grants for the desktop assistant LLM gateway."""
from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
import os
import secrets
import unicodedata
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Mapping

from backend.config import config


GRANT_PREFIX = "hubag1"
_GRANT_DOMAIN = b"hub-assistant-grant-v1"
_SESSION_GENERATION_DOMAIN = b"hub-assistant-session-generation-v1"
_DEFAULT_TTL_SECONDS = 3600
_MIN_TTL_SECONDS = 60
_MAX_TTL_SECONDS = 14400


class AssistantGrantError(ValueError):
    pass


@dataclass(frozen=True)
class AssistantGrantClaims:
    user_id: int
    session_id: str
    session_generation: int
    binding_id: str
    jti: str
    issued_at: int
    expires_at: int
    shared_read_only: bool = False
    shared_drafts: bool = False
    shared_actions: bool = False

    @property
    def is_shared(self) -> bool:
        return self.shared_read_only or self.shared_drafts or self.shared_actions


def shared_actions_enabled(permissions) -> bool:
    """Operator-gated shared-actions capability: the dedicated env switch plus the
    exact chat permission triplet on the verified effective permission set."""
    from backend.services.authorization_service import PERM_CHAT_AI_SANDBOX, PERM_CHAT_AI_USE, PERM_CHAT_READ

    return (
        os.environ.get("HUB_SHARED_OPENCODE_ACTIONS", "").strip() == "1"
        and {PERM_CHAT_READ, PERM_CHAT_AI_USE, PERM_CHAT_AI_SANDBOX}.issubset(permissions or ())
    )


def grant_ttl_seconds(environ: Mapping[str, str] | None = None) -> int:
    values = os.environ if environ is None else environ
    try:
        parsed = int(str(values.get("HUB_ASSISTANT_GRANT_TTL_SECONDS", str(_DEFAULT_TTL_SECONDS)) or ""))
    except (TypeError, ValueError):
        parsed = _DEFAULT_TTL_SECONDS
    return max(_MIN_TTL_SECONDS, min(_MAX_TTL_SECONDS, parsed))


def validate_binding_id(value: object) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError("binding_id must be a string")
    normalized = value.strip()
    if not normalized:
        return None
    if len(normalized) > 128 or any(unicodedata.category(character).startswith("C") for character in normalized):
        raise ValueError("binding_id is invalid")
    return normalized


def assistant_session_generation(session_id: object) -> int:
    """Return the server-owned opaque numeric version of an auth session.

    The value is not client supplied and does not need to be sequential. It is
    stable for one server session, differs for independent sessions with
    cryptographic probability, and stays below the JavaScript safe-integer range.
    """
    normalized = str(session_id or "").strip()
    if not normalized:
        raise AssistantGrantError("grant session is invalid")
    digest = hashlib.sha256(_SESSION_GENERATION_DOMAIN + b"\x00" + normalized.encode("utf-8")).digest()
    return int.from_bytes(digest[:6], "big") or 1


def assistant_binding_id(user_id: int, session_generation: int) -> str:
    return f"u{user_id}:g{session_generation}"


def _b64url_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _b64url_decode(value: str) -> bytes:
    candidate = str(value or "")
    if not candidate or any(character not in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_" for character in candidate):
        raise AssistantGrantError("invalid grant encoding")
    try:
        return base64.urlsafe_b64decode(candidate + "=" * (-len(candidate) % 4))
    except (binascii.Error, ValueError) as exc:
        raise AssistantGrantError("invalid grant encoding") from exc


def _grant_key() -> bytes:
    secret = str(config.jwt.secret_key or "").encode("utf-8")
    return hmac.new(secret, _GRANT_DOMAIN, hashlib.sha256).digest()


def _signature(signing_input: str) -> str:
    digest = hmac.new(_grant_key(), signing_input.encode("ascii"), hashlib.sha256).digest()
    return _b64url_encode(digest)


def issue_assistant_grant(
    *,
    user_id: int,
    session_id: str,
    now: datetime | None = None,
    environ: Mapping[str, str] | None = None,
) -> tuple[str, datetime]:
    subject = int(user_id or 0)
    normalized_session = str(session_id or "").strip()
    if subject <= 0 or not normalized_session:
        raise AssistantGrantError("grant scope is invalid")
    session_generation = assistant_session_generation(normalized_session)
    timestamp = now or datetime.now(timezone.utc)
    if timestamp.tzinfo is None:
        timestamp = timestamp.replace(tzinfo=timezone.utc)
    issued_at = int(timestamp.timestamp())
    expires_at = issued_at + grant_ttl_seconds(environ)
    claims: dict[str, object] = {
        "v": 1,
        "sub": subject,
        "sid": normalized_session,
        "sg": session_generation,
        "bid": assistant_binding_id(subject, session_generation),
        "jti": secrets.token_hex(16),
        "iat": issued_at,
        "exp": expires_at,
    }
    return _encode_grant(claims), datetime.fromtimestamp(expires_at, tz=timezone.utc)


def _encode_grant(claims: dict[str, object]) -> str:
    payload = _b64url_encode(json.dumps(claims, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
    signing_input = f"{GRANT_PREFIX}.{payload}"
    return f"{signing_input}.{_signature(signing_input)}"


def _shared_scoped_grant(claims: AssistantGrantClaims, *, version: int, scope: str) -> str:
    # Retain parent expiry and revocation identity in every scoped derivative.
    return _encode_grant({
        "v": version, "scope": scope, "sub": claims.user_id, "sid": claims.session_id,
        "sg": claims.session_generation, "bid": claims.binding_id, "jti": claims.jti,
        "iat": claims.issued_at, "exp": claims.expires_at,
    })


def shared_read_grant(claims: AssistantGrantClaims) -> str:
    # Older gateways reject v2.
    return _shared_scoped_grant(claims, version=2, scope="shared-read")


def shared_draft_grant(claims: AssistantGrantClaims) -> str:
    # The draft scope is a strictly separate opt-in credential: a read-only token must
    # never be converted into a draft token, only a native v1 grant may be scoped down.
    if claims.is_shared:
        raise AssistantGrantError("shared grants cannot be re-scoped")
    return _shared_scoped_grant(claims, version=3, scope="shared-drafts")


def shared_action_grant(claims: AssistantGrantClaims) -> str:
    # The actions scope is an independent signed credential, never a re-scoping of
    # any already-shared token: only a native v1 grant may be scoped down to it.
    if claims.is_shared:
        raise AssistantGrantError("shared grants cannot be re-scoped")
    return _shared_scoped_grant(claims, version=4, scope="shared-actions")


def _valid_opaque(value: object, *, maximum: int) -> bool:
    return (
        isinstance(value, str)
        and bool(value.strip())
        and len(value) <= maximum
        and not any(unicodedata.category(character).startswith("C") for character in value)
    )


def verify_assistant_grant(token: object, *, now: datetime | None = None) -> AssistantGrantClaims:
    candidate = str(token or "").strip()
    parts = candidate.split(".")
    if not candidate.isascii() or len(parts) != 3 or parts[0] != GRANT_PREFIX:
        raise AssistantGrantError("invalid grant format")
    signing_input = f"{parts[0]}.{parts[1]}"
    expected_signature = _signature(signing_input)
    if not hmac.compare_digest(expected_signature, parts[2]):
        raise AssistantGrantError("invalid grant signature")

    try:
        claims = json.loads(_b64url_decode(parts[1]).decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError, AssistantGrantError) as exc:
        raise AssistantGrantError("invalid grant claims") from exc
    if not isinstance(claims, dict):
        raise AssistantGrantError("invalid grant claims")
    version = claims.get("v")
    shared_read_only = version == 2 and claims.get("scope") == "shared-read"
    shared_drafts = version == 3 and claims.get("scope") == "shared-drafts"
    shared_actions = version == 4 and claims.get("scope") == "shared-actions"
    version_valid = (
        type(version) is int
        and (
            (version == 1 and "scope" not in claims)
            or shared_read_only
            or shared_drafts
            or shared_actions
        )
    )
    if not version_valid:
        raise AssistantGrantError("unsupported grant version")
    subject = claims.get("sub")
    if isinstance(subject, bool) or not isinstance(subject, int) or subject <= 0:
        raise AssistantGrantError("invalid grant subject")
    session_id = claims.get("sid")
    if not _valid_opaque(session_id, maximum=256):
        raise AssistantGrantError("invalid grant session")
    session_generation = claims.get("sg")
    if (
        isinstance(session_generation, bool)
        or not isinstance(session_generation, int)
        or session_generation != assistant_session_generation(session_id)
    ):
        raise AssistantGrantError("invalid grant session generation")
    jti = claims.get("jti")
    if not _valid_opaque(jti, maximum=128):
        raise AssistantGrantError("invalid grant id")
    iat = claims.get("iat")
    exp = claims.get("exp")
    if (
        isinstance(iat, bool)
        or isinstance(exp, bool)
        or not isinstance(iat, int)
        or not isinstance(exp, int)
        or iat < 0
        or exp <= iat
    ):
        raise AssistantGrantError("invalid grant timestamps")
    binding_id = claims.get("bid")
    if binding_id != assistant_binding_id(subject, session_generation):
        raise AssistantGrantError("invalid grant binding")

    timestamp = now or datetime.now(timezone.utc)
    if timestamp.tzinfo is None:
        timestamp = timestamp.replace(tzinfo=timezone.utc)
    if exp <= int(timestamp.timestamp()):
        raise AssistantGrantError("grant expired")
    return AssistantGrantClaims(
        user_id=subject,
        session_id=str(session_id),
        session_generation=session_generation,
        binding_id=binding_id,
        jti=str(jti),
        issued_at=iat,
        expires_at=exp,
        shared_read_only=shared_read_only,
        shared_drafts=shared_drafts,
        shared_actions=shared_actions,
    )
