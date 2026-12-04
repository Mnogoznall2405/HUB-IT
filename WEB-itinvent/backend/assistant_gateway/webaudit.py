"""Metadata-only audit ingestion for host-mediated assistant webfetch."""
from __future__ import annotations

import hashlib
import ipaddress
import logging
import re
import threading
import time
from collections import defaultdict, deque
from typing import Literal

from fastapi import APIRouter, Header, HTTPException, Response, status
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field, field_validator

from backend.services.authorization_service import PERM_CHAT_AI_WEBFETCH

from .router import authenticate_grant_with_user
from .webconfig import assistant_web_settings

logger = logging.getLogger(__name__)
router = APIRouter()
_rate_lock = threading.Lock()
_rate_windows: dict[int, deque[float]] = defaultdict(deque)
_HOST_RE = re.compile(r"^(?!-)[a-z0-9-]{1,63}(?<!-)(?:\.(?!-)[a-z0-9-]{1,63}(?<!-))+$", re.IGNORECASE)
_INTERNAL_SUFFIXES = ("localhost", ".local", ".lan", ".internal", ".intranet", ".corp", ".home")


class WebfetchAuditEvent(BaseModel):
    host: str = Field(min_length=1, max_length=253)
    url_sha256: str = Field(min_length=64, max_length=64, pattern=r"^[0-9a-f]{64}$")
    outcome: Literal["ok", "error", "cancelled", "response_too_large"]
    status: int | None = Field(default=None, ge=100, le=599)
    response_bytes: int = Field(default=0, ge=0, le=1024 * 1024 + 64 * 1024)
    error_code: str | None = Field(default=None, min_length=1, max_length=64, pattern=r"^[a-z0-9_.-]+$")

    @field_validator("host")
    @classmethod
    def validate_host(cls, value: str) -> str:
        normalized = value.strip().rstrip(".").lower()
        try:
            ipaddress.ip_address(normalized)
        except ValueError:
            pass
        else:
            raise ValueError("IP literal hosts are not accepted")
        if not _HOST_RE.fullmatch(normalized):
            raise ValueError("invalid host")
        if normalized == "localhost" or any(normalized.endswith(suffix) for suffix in _INTERNAL_SUFFIXES):
            raise ValueError("internal host")
        return normalized


def _check_audit_rate_limit(user_id: int) -> None:
    now = time.monotonic()
    cutoff = now - 3600
    with _rate_lock:
        entries = _rate_windows[user_id]
        while entries and entries[0] < cutoff:
            entries.popleft()
        if len(entries) >= 240:
            raise HTTPException(status_code=429, detail="Webfetch audit rate limit exceeded")
        entries.append(now)


async def _enforce_webfetch_allowed(authorization: str | None):
    grant, user = await run_in_threadpool(authenticate_grant_with_user, authorization)
    settings = assistant_web_settings()
    if not bool(settings.get("enabled")) or not bool(settings.get("webfetch_enabled")):
        raise HTTPException(status_code=403, detail="Assistant webfetch is disabled")
    if PERM_CHAT_AI_WEBFETCH not in set(user.permissions or []):
        raise HTTPException(status_code=403, detail="Assistant webfetch is not allowed for this user")
    return grant, settings


@router.post("/webfetch/policy", include_in_schema=False)
async def assistant_webfetch_policy(authorization: str | None = Header(default=None)):
    await _enforce_webfetch_allowed(authorization)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/webfetch/audit", include_in_schema=False)
async def assistant_webfetch_audit(
    event: WebfetchAuditEvent,
    authorization: str | None = Header(default=None),
):
    grant, settings = await _enforce_webfetch_allowed(authorization)
    _check_audit_rate_limit(int(grant.user_id))
    if bool(settings.get("audit_enabled", True)):
        logger.info(
            "assistant_webfetch user_id=%s outcome=%s status=%s host=%s url_sha256=%s response_bytes=%s error=%s event_sha256=%s",
            int(grant.user_id),
            event.outcome,
            event.status,
            event.host,
            event.url_sha256[:16],
            event.response_bytes,
            event.error_code,
            hashlib.sha256(event.model_dump_json().encode("utf-8")).hexdigest()[:16],
        )
    return Response(status_code=status.HTTP_204_NO_CONTENT)
