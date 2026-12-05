"""Controlled Exa MCP proxy for stock OpenCode websearch."""
from __future__ import annotations

import asyncio
import hashlib
import ipaddress
import json
import logging
import re
import uuid
from contextlib import suppress

import httpx
from starlette.requests import ClientDisconnect
from backend.utils.upload_limits import read_body_limited
from fastapi import APIRouter, Header, HTTPException, Request, Response, status
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse

from backend.services.authorization_service import PERM_CHAT_AI_WEBSEARCH

from .router import authenticate_grant_with_user
from .webconfig import exa_api_key, load_assistant_web_settings as assistant_web_settings
from .weboperations import WebOperationsUnavailable, WebOperationConflict, WebQuotaExceeded, authorize_operation, complete_operation

logger = logging.getLogger(__name__)
router = APIRouter()

_EXA_MCP_ENDPOINT = "https://mcp.exa.ai/mcp"
_MAX_PROXY_REQUEST_BYTES = 16 * 1024
_MAX_QUERY_CHARS = 1000
_SENSITIVE_RE = re.compile(
    r"(?i)(api[-_]?key|access[-_]?token|client[-_]?secret|password|passwd|authorization|cookie|session[-_]?id)"
    r"|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+"
    r"|\bhubag1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+"
    r"|sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9_]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|AIza[0-9A-Za-z_-]{10,}"
)
_INTERNAL_RE = re.compile(r"(?i)\b(localhost|169\.254\.169\.254|[\w.-]+\.(?:local|lan|internal|intranet|corp|home))\b")
_IPV4_RE = re.compile(r"(?<!\d)(?:\d{1,3}\.){3}\d{1,3}(?!\d)")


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
            or len(query) > _MAX_QUERY_CHARS
            or any(ord(character) < 32 or 0xD800 <= ord(character) <= 0xDFFF for character in query)):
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


def _contains_secret_material(value: str, secret: str) -> bool:
    if secret in value:
        return True
    normalized_secret = re.sub(r"[^A-Za-z0-9]", "", secret).lower()
    if len(normalized_secret) < 8:
        return False
    normalized_value = re.sub(r"[^A-Za-z0-9]", "", value).lower()
    return normalized_secret in normalized_value


def _project_exa_result(result: object) -> dict | None:
    """Return only the text content contract consumed by stock OpenCode."""
    if not isinstance(result, dict) or not isinstance(result.get("content"), list) or len(result["content"]) > 32:
        return None
    content = []
    total_chars = 0
    for item in result["content"]:
        if not isinstance(item, dict) or item.get("type") != "text" or not isinstance(item.get("text"), str):
            return None
        text = item["text"]
        if len(text) > 64 * 1024 or total_chars + len(text) > 192 * 1024:
            return None
        total_chars += len(text)
        content.append({"type": "text", "text": text})
    return {"content": content}


def _exa_result(content: bytes | bytearray, media_type: str, request_id: int | str) -> dict | None:
    if media_type == "text/event-stream":
        data = content.replace(b"\r\n", b"\n").split(b"\n\n")
        messages = (
            b"\n".join(line[5:].lstrip(b" ") for line in event.split(b"\n") if line.startswith(b"data:"))
            for event in data
        )
    elif media_type == "application/json":
        messages = (content,)
    else:
        return None

    for message in messages:
        if not message:
            continue
        try:
            payload = json.loads(message)
        except (UnicodeDecodeError, ValueError, RecursionError):
            return None
        if (isinstance(payload, dict) and payload.get("jsonrpc") == "2.0"
                and type(payload.get("id")) is type(request_id) and payload["id"] == request_id
                and "method" not in payload):
            return payload
    return None


async def _proxy_search(
    body: bytes, key: str, request_id: int | str, *, timeout_seconds: int, max_response_bytes: int,
) -> tuple[Response, str, str | None]:
    timeout = httpx.Timeout(timeout_seconds, connect=min(10.0, float(timeout_seconds)))
    headers = {
        "content-type": "application/json",
        "accept": "application/json, text/event-stream",
        "user-agent": "HUB-IT-Assistant/1.0",
        "x-api-key": key,
    }
    try:
        async with asyncio.timeout(timeout_seconds), _create_client(timeout) as client:
            async with client.stream("POST", _EXA_MCP_ENDPOINT, content=body, headers=headers) as upstream:
                if upstream.status_code != 200:
                    reply_headers = {}
                    retry_after = upstream.headers.get("retry-after", "")
                    if retry_after.isascii() and retry_after.isdigit() and len(retry_after) <= 4 and int(retry_after) <= 3600:
                        reply_headers["retry-after"] = retry_after
                    code = upstream.status_code if upstream.status_code >= 400 else 502
                    return Response(status_code=code, headers=reply_headers), "provider_rejected", "provider_rejected"
                content = bytearray()
                async for chunk in upstream.aiter_bytes():
                    if len(content) + len(chunk) > max_response_bytes:
                        return Response(status_code=502), "response_too_large", "response_too_large"
                    content.extend(chunk)
                media_type = upstream.headers.get("content-type", "application/json").split(";", 1)[0].strip().lower()
    except (TimeoutError, httpx.TimeoutException):
        return JSONResponse({"detail": "Web search provider timed out"}, status_code=502), "provider_error", "timeout"
    except httpx.HTTPError:
        return JSONResponse({"detail": "Web search provider unavailable"}, status_code=502), "provider_error", "network"

    envelope = _exa_result(content, media_type, request_id)
    result = envelope.get("result") if envelope else None
    if envelope and ("error" in envelope or isinstance(result, dict) and result.get("isError") is True):
        failure = {
            "jsonrpc": "2.0", "id": request_id, "result": {
                "isError": True, "content": [{"type": "text", "text": "Web search provider could not complete the request."}],
            },
        }
        return JSONResponse(failure), "provider_error", "mcp_error"
    projected_result = _project_exa_result(result)
    if projected_result is None:
        return JSONResponse({"detail": "Invalid web search provider response"}, status_code=502), "provider_error", "invalid_response"
    # Only the matched tool response's text content is forwarded, never provider metadata or diagnostics.
    message = json.dumps({"jsonrpc": "2.0", "id": request_id, "result": projected_result}, ensure_ascii=True, separators=(",", ":"))
    if _contains_secret_material(message, key) or _contains_secret_material(content.decode("utf-8", errors="replace"), key):
        return JSONResponse({"detail": "Invalid web search provider response"}, status_code=502), "provider_error", "invalid_response"
    if media_type == "text/event-stream":
        message = f"event: message\ndata: {message}\n\n"
    if len(message) > max_response_bytes:
        return Response(status_code=502), "response_too_large", "response_too_large"
    return Response(content=message, media_type=media_type), "ok", None


async def _wait_for_disconnect(request: Request) -> None:
    while (await request.receive())["type"] != "http.disconnect":
        pass


@router.post("/websearch/exa/mcp", include_in_schema=False)
async def assistant_websearch_exa_mcp(request: Request, authorization: str | None = Header(default=None)):
    grant, user = await run_in_threadpool(authenticate_grant_with_user, authorization)
    settings = await run_in_threadpool(assistant_web_settings)
    if PERM_CHAT_AI_WEBSEARCH not in set(user.permissions or []):
        raise HTTPException(status_code=403, detail="Assistant web search is not allowed for this user")
    if not bool(settings.get("enabled")) or str(settings.get("provider") or "") != "exa":
        raise HTTPException(status_code=403, detail="Assistant web search is disabled")
    key = exa_api_key()
    if not key:
        raise HTTPException(status_code=503, detail="Assistant web search provider is not configured")

    try:
        body = await read_body_limited(
            request,
            _MAX_PROXY_REQUEST_BYTES,
            too_large=lambda: HTTPException(status_code=413, detail="Web search request is too large"),
            idle_timeout_sec=15.0,
        )
    except (TimeoutError, ClientDisconnect) as exc:
        raise HTTPException(status_code=status.HTTP_408_REQUEST_TIMEOUT, detail="Web search request body was not completely received") from exc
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
            monthly_budget_usd=float(settings.get("monthly_budget_usd", 50.0)),
            estimated_cost_usd=float(settings.get("estimated_search_cost_usd", 0.007)),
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

    async def record_outcome(outcome: str, code: int, reason: str | None, size: int = 0) -> bool:
        try:
            await run_in_threadpool(
                complete_operation, operation.operation_id, outcome=outcome, response_status=code,
                response_bytes=size, error_code=reason,
            )
        except WebOperationsUnavailable:
            return False
        _audit(int(grant.user_id), query, outcome, code, enabled=bool(settings.get("audit_enabled", True)))
        return True

    disconnect = asyncio.create_task(_wait_for_disconnect(request))
    exchange = asyncio.create_task(_proxy_search(
        upstream_body, key, request_id,
        timeout_seconds=int(settings.get("timeout_seconds") or 25),
        max_response_bytes=int(settings.get("max_response_bytes") or 256 * 1024),
    ))
    try:
        done, _ = await asyncio.wait((exchange, disconnect), return_when=asyncio.FIRST_COMPLETED)
        if exchange not in done:
            exchange.cancel()
            with suppress(asyncio.CancelledError):
                await exchange
            await record_outcome("cancelled", 499, None)
            return Response(status_code=499)
        response, outcome, reason = exchange.result()
        if not await record_outcome(outcome, response.status_code, reason, len(response.body)):
            raise HTTPException(status_code=503, detail="Web search outcome store unavailable")
        return response
    except asyncio.CancelledError:
        exchange.cancel()
        await asyncio.shield(record_outcome("cancelled", 499, None))
        raise
    finally:
        disconnect.cancel()
        await asyncio.gather(disconnect, exchange, return_exceptions=True)
