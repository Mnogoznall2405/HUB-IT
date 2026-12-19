"""Metadata-only audit ingestion for host-mediated assistant webfetch."""
from __future__ import annotations

import hashlib
import ipaddress
import logging
import re
from typing import Literal

from fastapi import APIRouter, Depends, Header, HTTPException, Response, status
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field, field_validator

from backend.services.authorization_service import PERM_CHAT_AI_WEBFETCH

from .router import authenticate_grant_with_user
from .webconfig import load_assistant_web_settings as assistant_web_settings
from .weboperations import (
    WebOperationConflict,
    WebOperationsUnavailable,
    WebQuotaExceeded,
    authorize_operation,
    complete_operation,
    get_operation_evidence,
)

logger = logging.getLogger(__name__)
router = APIRouter()
_HOST_RE = re.compile(r"^(?!-)[a-z0-9-]{1,63}(?<!-)(?:\.(?!-)[a-z0-9-]{1,63}(?<!-))+$", re.IGNORECASE)
_INTERNAL_SUFFIXES = ("localhost", ".local", ".lan", ".internal", ".intranet", ".corp", ".home")


_NUMERIC_HOST_PART_RE = re.compile(r"^(0x[0-9a-f]+|0[0-7]+|[0-9]+)$", re.IGNORECASE)


def _is_numeric_ipv4_obfuscation(normalized: str) -> bool:
    parts = normalized.split(".")
    if len(parts) < 2 or len(parts) > 4:
        return False
    return all(_NUMERIC_HOST_PART_RE.match(part) for part in parts)


def validate_public_host(value: str) -> str:
    normalized = value.strip().rstrip(".").lower()
    try:
        ipaddress.ip_address(normalized)
    except ValueError:
        pass
    else:
        raise ValueError("IP literal hosts are not accepted")
    if not _HOST_RE.fullmatch(normalized):
        raise ValueError("invalid host")
    if _is_numeric_ipv4_obfuscation(normalized):
        raise ValueError("numeric host forms are not accepted")
    if normalized == "localhost" or any(normalized.endswith(suffix) for suffix in _INTERNAL_SUFFIXES):
        raise ValueError("internal host")
    return normalized


class WebfetchPolicyRequest(BaseModel):
    idempotency_key: str = Field(pattern=r"^per_[A-Za-z0-9]{26}$")
    host: str = Field(min_length=1, max_length=253)
    url_sha256: str = Field(min_length=64, max_length=64, pattern=r"^[0-9a-f]{64}$")
    target_chars: int = Field(ge=1, le=4096)

    @field_validator("host")
    @classmethod
    def validate_host(cls, value: str) -> str:
        return validate_public_host(value)


class WebfetchAuditEvent(BaseModel):
    operation_id: str = Field(min_length=32, max_length=64, pattern=r"^[0-9a-f]{32,64}$")
    host: str = Field(min_length=1, max_length=253)
    url_sha256: str = Field(min_length=64, max_length=64, pattern=r"^[0-9a-f]{64}$")
    outcome: Literal["ok", "error", "cancelled", "response_too_large"]
    status: int | None = Field(default=None, ge=100, le=599)
    response_bytes: int = Field(default=0, ge=0, le=1024 * 1024 + 64 * 1024)
    error_code: str | None = Field(default=None, min_length=1, max_length=64, pattern=r"^[a-z0-9_.-]+$")

    @field_validator("host")
    @classmethod
    def validate_host(cls, value: str) -> str:
        return validate_public_host(value)


async def _enforce_webfetch_allowed(authorization: str | None = Header(default=None)):
    grant, user = await run_in_threadpool(authenticate_grant_with_user, authorization)
    settings = await run_in_threadpool(assistant_web_settings)
    if not bool(settings.get("enabled")) or not bool(settings.get("webfetch_enabled")):
        raise HTTPException(status_code=403, detail="Assistant webfetch is disabled")
    if PERM_CHAT_AI_WEBFETCH not in set(user.permissions or []):
        raise HTTPException(status_code=403, detail="Assistant webfetch is not allowed for this user")
    return grant, settings


@router.post("/webfetch/policy", include_in_schema=False)
async def assistant_webfetch_policy(
    event: WebfetchPolicyRequest,
    enforcement=Depends(_enforce_webfetch_allowed),
):
    grant, settings = enforcement
    configured_suffixes = [str(item).strip().lower().strip(".") for item in settings.get("blocked_host_suffixes") or []]
    if any(event.host == suffix or event.host.endswith(f".{suffix}") for suffix in configured_suffixes if suffix):
        raise HTTPException(status_code=403, detail="Webfetch host is blocked by assistant web policy")
    try:
        operation = await run_in_threadpool(
            authorize_operation,
            user_id=int(grant.user_id),
            tool="webfetch",
            idempotency_key=event.idempotency_key,
            target_sha256=event.url_sha256,
            host=event.host,
            target_chars=event.target_chars,
            per_user_hourly_limit=int(settings.get("per_user_hourly_limit") or 30),
            global_hourly_limit=int(settings.get("global_hourly_limit") or 200),
            per_user_monthly_limit=int(settings.get("per_user_monthly_limit") or 300),
            global_monthly_limit=int(settings.get("global_monthly_limit") or 5000),
            monthly_budget_usd=float(settings.get("monthly_budget_usd", 50.0)),
            estimated_cost_usd=0.0,
        )
    except WebQuotaExceeded as exc:
        raise HTTPException(
            status_code=429,
            detail=f"Webfetch quota exceeded ({exc.scope})",
            headers={"Retry-After": str(exc.retry_after_seconds)},
        ) from exc
    except WebOperationConflict as exc:
        raise HTTPException(status_code=409, detail="Webfetch operation conflict") from exc
    except WebOperationsUnavailable as exc:
        raise HTTPException(status_code=503, detail="Webfetch quota store unavailable") from exc
    return {"operation_id": operation.operation_id, "expires_in_seconds": 180, "replayed": operation.replayed}


async def _authenticate_terminal_delivery_grant(authorization: str | None = Header(default=None)):
    # Terminal delivery closes an operation that was authorized earlier. It must not
    # depend on the feature flag or permission still being enabled after revocation.
    return await run_in_threadpool(authenticate_grant_with_user, authorization)


@router.post("/webfetch/audit", include_in_schema=False)
async def assistant_webfetch_audit(
    event: WebfetchAuditEvent,
    grant_user=Depends(_authenticate_terminal_delivery_grant),
):
    grant, _user = grant_user
    try:
        settings = await run_in_threadpool(assistant_web_settings)
    except HTTPException:
        settings = {}
    try:
        completed = await run_in_threadpool(
            complete_operation,
            event.operation_id,
            outcome=event.outcome,
            response_status=event.status,
            response_bytes=event.response_bytes,
            error_code=event.error_code,
            expected_user_id=int(grant.user_id),
            expected_tool="webfetch",
            expected_target_sha256=event.url_sha256,
            expected_host=event.host,
        )
        if not completed:
            evidence = await run_in_threadpool(
                get_operation_evidence,
                event.operation_id,
                user_id=int(grant.user_id),
                tool="webfetch",
            )
            if evidence is None:
                raise HTTPException(status_code=404, detail="Webfetch operation is unknown")
            operation_status, target_sha256, host = evidence
            if target_sha256 != event.url_sha256 or host != event.host:
                raise HTTPException(status_code=409, detail="Webfetch operation evidence mismatch")
            if operation_status == "authorized":
                raise HTTPException(status_code=409, detail="Webfetch operation outcome could not be recorded")
            # A repeated terminal delivery is an idempotent no-op.
    except WebOperationsUnavailable as exc:
        raise HTTPException(status_code=503, detail="Webfetch audit store unavailable") from exc
    if bool(settings.get("audit_enabled", True)):
        logger.info(
            "assistant_webfetch user_id=%s operation_id=%s outcome=%s status=%s host=%s url_sha256=%s response_bytes=%s error=%s event_sha256=%s",
            int(grant.user_id),
            event.operation_id,
            event.outcome,
            event.status,
            event.host,
            event.url_sha256[:16],
            event.response_bytes,
            event.error_code,
            hashlib.sha256(event.model_dump_json().encode("utf-8")).hexdigest()[:16],
        )
    return Response(status_code=status.HTTP_204_NO_CONTENT)
