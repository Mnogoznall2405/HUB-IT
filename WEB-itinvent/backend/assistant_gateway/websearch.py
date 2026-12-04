"""Controlled Exa MCP proxy for stock OpenCode websearch."""
from __future__ import annotations

import asyncio
import hashlib
import ipaddress
import json
import logging
import re
import threading
import time
import uuid
from collections import defaultdict, deque

import httpx
from fastapi import APIRouter, Header, HTTPException, Request, Response, status
from fastapi.concurrency import run_in_threadpool

from backend.services.authorization_service import PERM_CHAT_AI_WEBSEARCH

from .router import authenticate_grant_with_user
from .webconfig import assistant_web_settings, exa_api_key
from .weboperations import WebOperationsUnavailable, WebOperationConflict, WebQuotaExceeded, authorize_operation, complete_operation

logger = logging.getLogger(__name__)
router = APIRouter()

_EXA_MCP_ENDPOINT = "https://mcp.exa.ai/mcp"
_MAX_PROXY_REQUEST_BYTES = 16 * 1024
_MAX_QUERY_CHARS = 1000
_SENSITIVE_RE = re.compile(
    r"(?i)(api[-_]?key|access[-_]?token|client[-_]?secret|password|passwd|authorization|cookie|session[-_]?id)"
    r"|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+"
    r"|sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9_]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|AIza[0-9A-Za-z_-]{10,}"
)
_INTERNAL_RE = re.compile(r"(?i)\b(localhost|169\.254\.169\.254|[\w.-]+\.(?:local|lan|internal|intranet|corp|home))\b")
_IPV4_RE = re.compile(r"(?<!\d)(?:\d{1,3}\.){3}\d{1,3}(?!\d)")
_rate_lock = threading.Lock()
_rate_windows: dict[int, deque[float]] = defaultdict(deque)


def _parse_tool_call(body: bytes | bytearray) -> tuple[str, int, int | str]:
    if len(body) > _MAX_PROXY_REQUEST_BYTES:
        raise HTTPException(status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE, detail="Web search request is too large")
    try:
        payload = json.loads(body)
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise HTTPException(status_code=422, detail="Invalid web search request") from exc
    if not isinstance(payload, dict) or set(payload) - {"jsonrpc", "id", "method", "params"}:
        raise HTTPException(status_code=422, detail="Invalid web search request")
    request_id = payload.get("id")
    valid_id = (isinstance(request_id, int) and not isinstance(request_id, bool)) or (
        isinstance(request_id, str) and 0 < len(request_id) <= 64
    )
    if payload.get("jsonrpc") != "2.0" or not valid_id or payload.get("method") != "tools/call":
        raise HTTPException(status_code=422, detail="Invalid web search request")
    params = payload.get("params")
    if not isinstance(params, dict) or set(params) != {"name", "arguments"} or params["name"] != "web_search_exa":
        raise HTTPException(status_code=422, detail="Invalid web search tool")
    arguments = params.get("arguments")
    if not isinstance(arguments, dict) or set(arguments) - {"query", "numResults"}:
        raise HTTPException(status_code=422, detail="Invalid web search arguments")
    query = arguments.get("query")
    if (not isinstance(query, str) or not query or query != query.strip()
            or len(query) > _MAX_QUERY_CHARS or any(ord(character) < 32 for character in query)):
        raise HTTPException(status_code=422, detail="Invalid web search query")
    num_results = arguments.get("numResults", 8)
    if isinstance(num_results, bool) or not isinstance(num_results, int) or not 1 <= num_results <= 8:
        raise HTTPException(status_code=422, detail="Invalid web search result count")
    if _SENSITIVE_RE.search(query) or _INTERNAL_RE.search(query) or _contains_non_global_ipv4(query):
        raise HTTPException(status_code=422, detail="Web search query is blocked by corporate data policy")
    return query, num_results, request_id


def _contains_non_global_ipv4(query: str) -> bool:
    for match in _IPV4_RE.finditer(query):
        try:
            if not ipaddress.ip_address(match.group(0)).is_global:
                return True
        except ValueError:
            return True
    return False


def _check_rate_limit(user_id: int, limit: int) -> None:
    now = time.monotonic()
    cutoff = now - 3600
    with _rate_lock:
        entries = _rate_windows[user_id]
        while entries and entries[0] < cutoff:
            entries.popleft()
        if len(entries) >= limit:
            raise HTTPException(status_code=429, detail="Web search user rate limit exceeded")
        entries.append(now)


def _create_client(timeout: httpx.Timeout) -> httpx.AsyncClient:
    return httpx.AsyncClient(timeout=timeout, trust_env=False, follow_redirects=False)


def _audit(user_id: int, query: str, outcome: str, status_code: int | None = None, *, enabled: bool = True) -> None:
    if not enabled:
        return
    logger.info(
        "assistant_websearch user_id=%s outcome=%s status=%s query_sha256=%s query_chars=%s",
        user_id,
        outcome,
        status_code,
        hashlib.sha256(query.encode("utf-8")).hexdigest()[:16],
        len(query),
    )


@router.post("/websearch/exa/mcp", include_in_schema=False)
async def assistant_websearch_exa_mcp(request: Request, authorization: str | None = Header(default=None)):
    grant, user = await run_in_threadpool(authenticate_grant_with_user, authorization)
    settings = assistant_web_settings()
    if PERM_CHAT_AI_WEBSEARCH not in set(user.permissions or []):
        raise HTTPException(status_code=403, detail="Assistant web search is not allowed for this user")
    if not bool(settings.get("enabled")) or str(settings.get("provider") or "") != "exa":
        raise HTTPException(status_code=403, detail="Assistant web search is disabled")
    key = exa_api_key()
    if not key:
        raise HTTPException(status_code=503, detail="Assistant web search provider is not configured")

    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > _MAX_PROXY_REQUEST_BYTES:
            raise HTTPException(status_code=413, detail="Web search request is too large")
        body.extend(chunk)
    query, num_results, request_id = _parse_tool_call(body)
    upstream_body = json.dumps({
        "jsonrpc": "2.0", "id": request_id, "method": "tools/call",
        "params": {"name": "web_search_exa", "arguments": {"query": query, "numResults": num_results}},
    }).encode("utf-8")
    target_hash = hashlib.sha256(query.encode("utf-8")).hexdigest()
    try:
        operation = await run_in_threadpool(
            authorize_operation,
            user_id=int(grant.user_id),
            tool="websearch",
            idempotency_key=uuid.uuid4().hex,
            target_sha256=target_hash,
            host=None,
            target_chars=len(query),
            per_user_hourly_limit=int(settings.get("per_user_hourly_limit") or 30),
            global_hourly_limit=int(settings.get("global_hourly_limit") or 200),
            per_user_monthly_limit=int(settings.get("per_user_monthly_limit") or 300),
            global_monthly_limit=int(settings.get("global_monthly_limit") or 5000),
            monthly_budget_usd=float(settings.get("monthly_budget_usd") or 50.0),
            estimated_cost_usd=float(settings.get("estimated_search_cost_usd") or 0.007),
        )
    except WebQuotaExceeded as exc:
        raise HTTPException(
            status_code=429,
            detail=f"Web search quota exceeded ({exc.scope})",
            headers={"Retry-After": str(exc.retry_after_seconds)},
        ) from exc
    except WebOperationConflict as exc:
        raise HTTPException(status_code=409, detail="Web search operation conflict") from exc
    except WebOperationsUnavailable as exc:
        raise HTTPException(status_code=503, detail="Web search quota store unavailable") from exc

    async def record_outcome(outcome_value: str, status_value: int | None = None, error_code: str | None = None) -> None:
        await run_in_threadpool(
            complete_operation,
            operation.operation_id,
            outcome=outcome_value,
            response_status=status_value,
            error_code=error_code,
        )

    timeout_seconds = int(settings.get("timeout_seconds") or 25)
    max_response_bytes = int(settings.get("max_response_bytes") or 256 * 1024)
    audit_enabled = bool(settings.get("audit_enabled", True))

    timeout = httpx.Timeout(timeout_seconds, connect=min(10.0, float(timeout_seconds)))
    status_code = 502
    outcome = "provider_error"
    upstream_headers = {
        "content-type": "application/json",
        "accept": "application/json, text/event-stream",
        "user-agent": "HUB-IT-Assistant/1.0",
    }
    if key:
        upstream_headers["x-api-key"] = key
    try:
        async with asyncio.timeout(timeout_seconds), _create_client(timeout) as client:
            async with client.stream(
                "POST",
                _EXA_MCP_ENDPOINT,
                content=upstream_body,
                headers=upstream_headers,
            ) as upstream:
                status_code = upstream.status_code
                if status_code != 200:
                    outcome = "provider_rejected"
                    await record_outcome(outcome, status_code, "provider_rejected")
                    _audit(int(grant.user_id), query, outcome, status_code, enabled=audit_enabled)
                    headers = {}
                    retry_after = upstream.headers.get("retry-after")
                    if retry_after and retry_after.isdigit() and 0 <= int(retry_after) <= 3600:
                        headers["retry-after"] = retry_after
                    return Response(status_code=status_code, content=b"", headers=headers)
                content = bytearray()
                async for chunk in upstream.aiter_bytes():
                    if len(content) + len(chunk) > max_response_bytes:
                        outcome = "response_too_large"
                        await record_outcome(outcome, 502, "response_too_large")
                        _audit(int(grant.user_id), query, outcome, 502, enabled=audit_enabled)
                        return Response(status_code=502, content=b"")
                    content.extend(chunk)
                outcome = "ok"
                await record_outcome(outcome, status_code)
                _audit(int(grant.user_id), query, outcome, status_code, enabled=audit_enabled)
                return Response(
                    content=bytes(content),
                    status_code=status_code,
                    media_type=upstream.headers.get("content-type", "application/json").split(";", 1)[0],
                )
    except (httpx.HTTPError, TimeoutError):
        await record_outcome(outcome, status_code, "provider_error")
        _audit(int(grant.user_id), query, outcome, status_code, enabled=audit_enabled)
        raise HTTPException(status_code=502, detail="Web search provider unavailable") from None
