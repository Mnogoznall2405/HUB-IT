"""Streamable-HTTP MCP endpoint exposing corporate READ tools to stock MCP clients.

T-07 first version: a stateless, legacy-era (2025-xx) Model Context Protocol
server mounted next to the assistant LLM gateway. It delegates tool execution
to the existing ``AiToolRegistry`` with the calling grant user's permissions,
so stock OpenCode can call corporate tools through its unmodified remote-MCP
client.

Protocol decisions (verified against the pinned opencode-upstream v2.4.2
client, ``packages/core/src/mcp/client.ts`` and the bundled SDK):

- Stock clients connect in ``auto`` mode: they first POST a ``server/discover``
  probe. Any JSON-RPC *error* answer classifies the server as legacy in one
  round trip (no 5 s probe timeout), so ``server/discover`` deliberately
  answers ``-32601 Method not found``. ``"protocol": "legacy"`` in the client
  config skips the probe entirely; both work.
- Responses are plain ``application/json`` when the client accepts it (the
  stock transport always sends ``Accept: application/json, text/event-stream``)
  and single-event ``text/event-stream`` otherwise; notifications-only POSTs
  get ``202 Accepted`` with an empty body.
- The server is stateless: no ``mcp-session-id`` is minted, so the client
  never sends one and never attempts session termination. ``GET``/``DELETE``
  answer 405, which the stock transport handles gracefully (it fires the
  optional standalone SSE stream probe after ``notifications/initialized``).
- ``initialize`` echoes the requested legacy protocol version (the SDK
  hard-fails the handshake otherwise); a modern (2026+) request is answered
  with the legacy default so a pinned-modern client fails cleanly instead of
  being lied to.

Auth: the same ``hubag1`` grant bearer validation as the LLM endpoint,
revalidated on every request (session still active, user still active and
permissioned) — imported from ``assistant_gateway.router``/``grants`` without
editing them.
"""
from __future__ import annotations

import json
import logging
import re
import time
import uuid
from typing import Any

from fastapi import APIRouter, Header, HTTPException, Request, Response, status
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse

from backend.ai_chat.tool_permissions import filter_tools_for_user, user_can_use_tool
from backend.ai_chat.tools.base import AiToolValidationError
from backend.ai_chat.tools.context import (
    TOOL_EFFECT_ACTION,
    TOOL_EFFECT_READ,
    AiToolExecutionContext,
    resolve_effective_database_id,
    tool_effect,
)
from backend.ai_chat.tools.registry import ai_tool_registry
from backend.models.auth import User

# Importing the registry package registers the built-in tool set (side effect).
from backend.ai_chat import tools as _registered_tools  # noqa: F401

from .grants import AssistantGrantError, verify_assistant_grant
from .router import _bearer_token, _load_user_for_grant, _unauthorized


logger = logging.getLogger(__name__)
router = APIRouter()

MCP_SERVER_NAME = "hub-assistant"
MCP_SERVER_TITLE = "HUB Assistant Corporate Tools"
MCP_SERVER_VERSION = "0.1.0"
MCP_PROTOCOL_VERSION_DEFAULT = "2025-06-18"
MCP_MAX_MESSAGE_BYTES = 256 * 1024
MCP_MAX_BATCH_MESSAGES = 8
# Symmetric with the inbound message budget. The aggregate is measured over the
# serialized MCP CallToolResult objects in one HTTP request, before they can be
# amplified by batching or duplicated into structuredContent.
MCP_MAX_TOOL_OUTPUT_BYTES = 256 * 1024
MCP_INSTRUCTIONS = (
    "Corporate read-only tools of the HUB portal for the calling user. "
    "Task tools search Hub tasks (status: new, in_progress, review, done; "
    "due_state: overdue, today, upcoming, none) — use due_state 'overdue' for overdue tasks."
)

# JSON-RPC 2.0 error codes.
_JSONRPC_PARSE_ERROR = -32700
_JSONRPC_INVALID_REQUEST = -32600
_JSONRPC_METHOD_NOT_FOUND = -32601
_JSONRPC_INVALID_PARAMS = -32602
_JSONRPC_INTERNAL_ERROR = -32603
# Implementation-defined server error (JSON-RPC reserves -32000..-32099).
_JSONRPC_TOOL_OUTPUT_LIMIT = -32000

_LEGACY_VERSION_RE = re.compile(r"^202[45]-\d{2}-\d{2}$")

# T-07 starter subset: scenario-3 task reads plus trivially available simple
# reads. Every entry MUST stay classified ``read`` in
# ``backend.ai_chat.tools.context`` — the list handler re-checks the effect
# classification per tool and drops anything that is not a pure read.
MCP_EXPOSED_TOOL_IDS: tuple[str, ...] = (
    "office.tasks.search",
    "office.tasks.get",
    "office.tasks.projects",
    "office.workday.summary",
    "office.announcements.list",
    "office.announcements.get",
)

_ACT_UNAVAILABLE_TEXT = (
    "This tool prepares a data-changing action. The confirmation flow is not "
    "yet available through the MCP gateway (task T-08): actions must be "
    "confirmed in the HUB portal or the assistant chat before execution. "
    "The action was NOT performed."
)


def mcp_tool_name(tool_id: object) -> str:
    """Wire name for a registry tool id (documented contract: dots → underscores)."""
    return "hub_" + str(tool_id or "").strip().replace(".", "_")


def _registered_tool_ids() -> list[str]:
    tools = getattr(ai_tool_registry, "_tools", None)
    if isinstance(tools, dict):
        return list(tools.keys())
    return [str(spec.get("tool_id") or "") for spec in ai_tool_registry.list_specs()]


def _resolve_mcp_tool_name(name: object) -> str | None:
    """Reverse the wire name to a registry id by scanning the registry.

    Scanning (not string surgery) is what makes ids containing underscores
    unambiguous: ``itinvent.equipment.search_universal`` and a hypothetical
    dotted variant can never collide because each registered id is transformed
    forward and compared exactly.
    """
    normalized = str(name or "").strip()
    if not normalized.startswith("hub_"):
        return None
    for tool_id in _registered_tool_ids():
        if mcp_tool_name(tool_id) == normalized:
            return tool_id
    return None


def _authenticate_grant_user(authorization: str | None):
    """Grant validation identical to the LLM endpoint, also returning the User.

    Per-call revalidation: session activity, user activity and the sandbox
    permission are re-checked on every single MCP request, so revoking the
    portal session or the permission kills the MCP access immediately.
    """
    try:
        claims = verify_assistant_grant(_bearer_token(authorization))
        user = _load_user_for_grant(claims)
        return claims, user
    except AssistantGrantError as exc:
        logger.warning(
            "assistant_mcp_grant_rejected reason=%s header_present=%s",
            str(exc),
            bool(authorization),
        )
        raise _unauthorized() from exc


def _user_payload(user: User) -> dict[str, Any]:
    custom = user.custom_permissions
    if isinstance(custom, str):
        custom = [custom]
    return {
        "id": int(user.id),
        "username": user.username,
        "full_name": user.full_name,
        "email": str(user.email) if user.email else None,
        "role": user.role,
        "permissions": list(user.permissions or []),
        "use_custom_permissions": bool(user.use_custom_permissions),
        "custom_permissions": list(custom or []),
        "telegram_id": user.telegram_id,
        "assigned_database": user.assigned_database,
        "mailbox_email": str(user.mailbox_email) if user.mailbox_email else None,
        "mailbox_login": user.mailbox_login,
        "is_active": bool(user.is_active),
    }


def _exposed_tool_ids_for_user(user_payload: dict[str, Any]) -> list[str]:
    """Starter allowlist ∩ user's portal permissions ∩ READ classification."""
    allowed = filter_tools_for_user(MCP_EXPOSED_TOOL_IDS, user_payload)
    return [tool_id for tool_id in allowed if tool_effect(tool_id) == TOOL_EFFECT_READ]


def _build_tool_context(
    *,
    claims,
    user: User,
    user_payload: dict[str, Any],
) -> AiToolExecutionContext:
    try:
        effective_database_id = resolve_effective_database_id(user_payload=user_payload)
    except Exception:
        effective_database_id = None
    enabled = _exposed_tool_ids_for_user(user_payload)
    return AiToolExecutionContext(
        bot_id="hub-assistant-mcp",
        bot_title=MCP_SERVER_TITLE,
        conversation_id=f"mcp-{claims.jti}",
        run_id=f"mcpcall-{uuid.uuid4().hex[:16]}",
        user_id=int(user.id),
        user_payload=user_payload,
        effective_database_id=effective_database_id,
        enabled_tools=enabled,
        tool_settings={
            "multi_db_mode": "single",
            "allowed_databases": [],
            "max_tool_rounds": 1,
            "max_tool_calls_per_round": 1,
        },
        allow_generated_artifacts=False,
        allow_kb_document_delivery=False,
        # A5 belt-and-suspenders: the per-run ceiling is the same READ set, so
        # nothing outside it can execute even if a future edit widens inputs.
        run_allowed_tools=frozenset(enabled),
        intent_mode="read",
    )


def _audit_mcp_call(
    *,
    claims,
    method: str,
    tool_id: str | None,
    outcome: str,
    started_at: float,
) -> None:
    latency_ms = int(max(0.0, time.monotonic() - started_at) * 1000)
    # Structured audit line, consistent with the registry's own `ai_tool_call`
    # record (which fires inside execute) and router.py's `assistant_llm_call`.
    logger.info(
        "assistant_mcp_call user_id=%s method=%s tool_id=%s outcome=%s latency_ms=%s",
        int(claims.user_id),
        method,
        tool_id or "-",
        outcome,
        latency_ms,
    )


def _jsonrpc_response(msg_id: Any, result: Any) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": msg_id, "result": result}


def _jsonrpc_error(msg_id: Any, code: int, message: str, data: Any = None) -> dict[str, Any]:
    error: dict[str, Any] = {"code": int(code), "message": str(message)}
    if data is not None:
        error["data"] = data
    return {"jsonrpc": "2.0", "id": msg_id, "error": error}


def _serialized_json_bytes(value: Any) -> int:
    """UTF-8 size of the compact JSON shape returned by JSONResponse."""
    return len(json.dumps(value, ensure_ascii=False, default=str, separators=(",", ":")).encode("utf-8"))


def _tool_output_limit_error(msg_id: Any) -> dict[str, Any]:
    return _jsonrpc_error(
        msg_id,
        _JSONRPC_TOOL_OUTPUT_LIMIT,
        "Tool output limit exceeded",
        {"limitBytes": MCP_MAX_TOOL_OUTPUT_BYTES},
    )


class _JsonRpcFailure(Exception):
    def __init__(self, code: int, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class _ToolOutputLimitExceeded(Exception):
    pass


def _tool_error_result(text: str) -> dict[str, Any]:
    """MCP CallToolResult with isError=true — a tool-level (not protocol) failure."""
    payload = {"ok": False, "error": text}
    return {
        "content": [{"type": "text", "text": json.dumps(payload, ensure_ascii=False)}],
        "isError": True,
    }


def _handle_initialize(params: dict[str, Any]) -> dict[str, Any]:
    requested = str((params or {}).get("protocolVersion") or "").strip()
    # Echo legacy requests verbatim: the SDK hard-fails the handshake when the
    # answer is outside its supported legacy list, and the request is always in
    # it. A modern-era (or empty/garbage) request gets the legacy default —
    # pinned-modern clients then reject us cleanly, which is the truth.
    version = requested if _LEGACY_VERSION_RE.match(requested) else MCP_PROTOCOL_VERSION_DEFAULT
    return {
        "protocolVersion": version,
        "capabilities": {"tools": {"listChanged": False}},
        "serverInfo": {
            "name": MCP_SERVER_NAME,
            "title": MCP_SERVER_TITLE,
            "version": MCP_SERVER_VERSION,
        },
        "instructions": MCP_INSTRUCTIONS,
    }


def _handle_tools_list(user_payload: dict[str, Any]) -> dict[str, Any]:
    tools: list[dict[str, Any]] = []
    for tool_id in _exposed_tool_ids_for_user(user_payload):
        tool = ai_tool_registry.get(tool_id)
        if tool is None:
            continue
        spec = tool.to_prompt_spec()
        schema = spec.get("input_schema") if isinstance(spec.get("input_schema"), dict) else {}
        # MCP requires an object-typed input schema; pydantic models always are.
        schema = {**schema, "type": "object"}
        tools.append(
            {
                "name": mcp_tool_name(tool_id),
                "description": str(spec.get("description") or ""),
                "inputSchema": schema,
                "annotations": {
                    "readOnlyHint": True,
                    "destructiveHint": False,
                    "idempotentHint": True,
                    "openWorldHint": False,
                },
            }
        )
    return {"tools": tools}


def _execute_tool_call(
    *,
    claims,
    user: User,
    user_payload: dict[str, Any],
    tool_id: str,
    arguments: dict[str, Any],
) -> dict[str, Any]:
    """Synchronous execution body for tools/call (runs in the threadpool)."""
    context = _build_tool_context(claims=claims, user=user, user_payload=user_payload)
    result, _audit_row = ai_tool_registry.execute_bounded(
        tool_id=tool_id,
        raw_args=arguments,
        context=context,
    )
    payload = result.to_payload()
    try:
        text = json.dumps(payload, ensure_ascii=False, default=str)
    except (TypeError, ValueError):
        text = json.dumps({"ok": bool(result.ok), "error": "result is not JSON-serializable"}, ensure_ascii=False)
    call_result: dict[str, Any] = {
        "content": [{"type": "text", "text": text}],
        "isError": not bool(result.ok),
    }
    if isinstance(payload, dict):
        try:
            json.dumps(payload, default=str)
            call_result["structuredContent"] = json.loads(json.dumps(payload, default=str))
        except (TypeError, ValueError):
            pass
    if _serialized_json_bytes(call_result) > MCP_MAX_TOOL_OUTPUT_BYTES:
        raise _ToolOutputLimitExceeded
    return call_result


def _handle_tools_call(
    *,
    claims,
    user: User,
    user_payload: dict[str, Any],
    params: dict[str, Any],
) -> dict[str, Any]:
    """Synchronous tools/call dispatch. Raises _JsonRpcFailure for protocol errors."""
    if not isinstance(params, dict):
        raise _JsonRpcFailure(_JSONRPC_INVALID_PARAMS, "tools/call params must be an object")
    name = params.get("name")
    if not isinstance(name, str) or not name.strip():
        raise _JsonRpcFailure(_JSONRPC_INVALID_PARAMS, "tools/call requires a tool name")
    arguments = params.get("arguments")
    if arguments is None:
        arguments = {}
    if not isinstance(arguments, dict):
        raise _JsonRpcFailure(_JSONRPC_INVALID_PARAMS, "tools/call arguments must be an object")

    tool_id = _resolve_mcp_tool_name(name)
    if tool_id is None or ai_tool_registry.get(tool_id) is None:
        raise _JsonRpcFailure(_JSONRPC_INVALID_PARAMS, f"Unknown tool: {name.strip()}")

    effect = tool_effect(tool_id)
    if tool_id not in MCP_EXPOSED_TOOL_IDS:
        # Server-side enforcement regardless of what the client asks (T-07).
        if effect == TOOL_EFFECT_ACTION:
            return _tool_error_result(_ACT_UNAVAILABLE_TEXT)
        raise _JsonRpcFailure(_JSONRPC_INVALID_PARAMS, f"Unknown tool: {name.strip()}")
    if effect != TOOL_EFFECT_READ:
        # An allowlist entry that ever stops being a pure read must stop
        # executing here, even if someone forgets to shrink the allowlist.
        logger.error("assistant_mcp_allowlist_non_read tool_id=%s effect=%s", tool_id, effect)
        raise _JsonRpcFailure(_JSONRPC_INVALID_PARAMS, f"Unknown tool: {name.strip()}")

    if not user_can_use_tool(tool_id, user_payload):
        return _tool_error_result(
            "Нет доступа к этому инструменту: у сотрудника отсутствует необходимое право. "
            "Данные не запрашивались."
        )

    try:
        return _execute_tool_call(
            claims=claims,
            user=user,
            user_payload=user_payload,
            tool_id=tool_id,
            arguments=arguments,
        )
    except AiToolValidationError as exc:
        raise _JsonRpcFailure(_JSONRPC_INVALID_PARAMS, str(exc)) from exc
    except _ToolOutputLimitExceeded as exc:
        raise _JsonRpcFailure(_JSONRPC_TOOL_OUTPUT_LIMIT, "Tool output limit exceeded") from exc
    except PermissionError as exc:
        return _tool_error_result(str(exc) or "Нет доступа к данным.")
    except Exception:
        logger.exception("assistant_mcp_tool_failed tool_id=%s user_id=%s", tool_id, int(claims.user_id))
        return _tool_error_result("Внутренняя ошибка выполнения инструмента. Операция могла не выполняться.")


def _dispatch_request(
    *,
    method: str,
    params: Any,
    claims,
    user: User,
    user_payload: dict[str, Any],
) -> Any:
    if method == "initialize":
        return _handle_initialize(params if isinstance(params, dict) else {})
    if method == "ping":
        return {}
    if method == "tools/list":
        return _handle_tools_list(user_payload)
    if method == "tools/call":
        return _handle_tools_call(claims=claims, user=user, user_payload=user_payload, params=params)
    # server/discover (the stock client's era probe) deliberately lands here:
    # any JSON-RPC error classifies this server as legacy in one round trip.
    raise _JsonRpcFailure(_JSONRPC_METHOD_NOT_FOUND, "Method not found")


def _process_message(
    message: Any,
    *,
    claims,
    user: User,
    user_payload: dict[str, Any],
) -> dict[str, Any] | None:
    """Handle one JSON-RPC message. Returns a response object, or None for notifications."""
    if not isinstance(message, dict):
        return _jsonrpc_error(None, _JSONRPC_INVALID_REQUEST, "Invalid request")
    msg_id = message.get("id")
    method = message.get("method")
    is_notification = "id" not in message
    if not isinstance(method, str) or not method:
        if is_notification:
            return None
        return _jsonrpc_error(msg_id, _JSONRPC_INVALID_REQUEST, "Invalid request")
    if is_notification:
        # notifications/initialized, notifications/cancelled and anything else:
        # stateless server — nothing to track; cancellation of individual tool
        # calls is a T-08+ concern (bounded execution already caps wall time).
        return None
    started_at = time.monotonic()
    tool_id_for_audit: str | None = None
    outcome = "ok"
    try:
        result = _dispatch_request(
            method=method,
            params=message.get("params"),
            claims=claims,
            user=user,
            user_payload=user_payload,
        )
        if method == "tools/call":
            params = message.get("params") if isinstance(message.get("params"), dict) else {}
            tool_id_for_audit = _resolve_mcp_tool_name(params.get("name"))
            if isinstance(result, dict) and result.get("isError"):
                outcome = "tool_error"
        return _jsonrpc_response(msg_id, result)
    except _JsonRpcFailure as exc:
        outcome = "protocol_error"
        if method == "tools/call":
            params = message.get("params") if isinstance(message.get("params"), dict) else {}
            tool_id_for_audit = _resolve_mcp_tool_name(params.get("name"))
        return _jsonrpc_error(msg_id, exc.code, exc.message)
    except Exception:
        outcome = "internal_error"
        logger.exception("assistant_mcp_dispatch_failed method=%s user_id=%s", method, int(claims.user_id))
        return _jsonrpc_error(msg_id, _JSONRPC_INTERNAL_ERROR, "Internal error")
    finally:
        if method in {"tools/call", "tools/list"}:
            _audit_mcp_call(
                claims=claims,
                method=method,
                tool_id=tool_id_for_audit,
                outcome=outcome,
                started_at=started_at,
            )


def _sse_frame(payload: Any) -> bytes:
    body = json.dumps(payload, ensure_ascii=False, default=str)
    return f"event: message\ndata: {body}\n\n".encode("utf-8")


def _wants_sse_only(accept: str | None) -> bool:
    """True when the client refuses application/json but accepts SSE.

    The stock MCP transport always advertises both; this branch exists for
    spec correctness with stricter clients.
    """
    header = str(accept or "").lower()
    if not header:
        return False
    types = {part.split(";", 1)[0].strip() for part in header.split(",") if part.strip()}
    accepts_json = "application/json" in types or "*/*" in types or "application/*" in types
    accepts_sse = "text/event-stream" in types
    return accepts_sse and not accepts_json


@router.post("/mcp", include_in_schema=False)
async def assistant_mcp_post(
    request: Request,
    authorization: str | None = Header(default=None),
):
    claims, user = await run_in_threadpool(_authenticate_grant_user, authorization)
    content_length = request.headers.get("content-length")
    if content_length:
        try:
            if int(content_length) > MCP_MAX_MESSAGE_BYTES:
                raise ValueError
        except ValueError as exc:
            raise HTTPException(status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE, detail="MCP message is too large") from exc
    body = await request.body()
    if len(body) > MCP_MAX_MESSAGE_BYTES:
        raise HTTPException(status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE, detail="MCP message is too large")
    try:
        payload = json.loads(body)
    except (ValueError, json.JSONDecodeError):
        return JSONResponse(
            _jsonrpc_error(None, _JSONRPC_PARSE_ERROR, "Parse error"),
            status_code=status.HTTP_400_BAD_REQUEST,
        )
    user_payload = _user_payload(user)

    messages = payload if isinstance(payload, list) else [payload]
    if not messages:
        return JSONResponse(
            _jsonrpc_error(None, _JSONRPC_INVALID_REQUEST, "Invalid request"),
            status_code=status.HTTP_400_BAD_REQUEST,
        )
    if len(messages) > MCP_MAX_BATCH_MESSAGES:
        return JSONResponse(
            _jsonrpc_error(
                None,
                _JSONRPC_INVALID_REQUEST,
                f"Batch size exceeds the limit of {MCP_MAX_BATCH_MESSAGES} messages",
            ),
            status_code=status.HTTP_400_BAD_REQUEST,
        )

    responses = []
    tool_output_bytes = 0
    tool_output_limit_exceeded = False
    for message in messages:
        is_tool_call = (
            isinstance(message, dict)
            and message.get("method") == "tools/call"
            and "id" in message
        )
        if is_tool_call and tool_output_limit_exceeded:
            # Do not amplify one HTTP request into further database-backed tool
            # executions after the aggregate output budget has been exhausted.
            response_object = _tool_output_limit_error(message.get("id"))
        else:
            response_object = await run_in_threadpool(
                _process_message,
                message,
                claims=claims,
                user=user,
                user_payload=user_payload,
            )

        if is_tool_call and response_object is not None:
            error = response_object.get("error") if isinstance(response_object, dict) else None
            if isinstance(error, dict) and error.get("code") == _JSONRPC_TOOL_OUTPUT_LIMIT:
                tool_output_limit_exceeded = True
            elif isinstance(response_object, dict) and "result" in response_object:
                result_bytes = _serialized_json_bytes(response_object["result"])
                if tool_output_bytes + result_bytes > MCP_MAX_TOOL_OUTPUT_BYTES:
                    tool_output_limit_exceeded = True
                    response_object = _tool_output_limit_error(message.get("id"))
                    logger.warning(
                        "assistant_mcp_tool_output_limit user_id=%s limit_bytes=%s",
                        int(claims.user_id),
                        MCP_MAX_TOOL_OUTPUT_BYTES,
                    )
                else:
                    tool_output_bytes += result_bytes

        if response_object is not None:
            responses.append(response_object)

    if not responses:
        # Notifications-only batch: 202 Accepted, empty body (spec).
        return Response(status_code=status.HTTP_202_ACCEPTED)

    result_payload: Any = responses[0] if not isinstance(payload, list) and len(responses) == 1 else responses
    if _wants_sse_only(request.headers.get("accept")):
        return Response(
            content=_sse_frame(result_payload),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-store"},
        )
    return JSONResponse(result_payload)


@router.get("/mcp", include_in_schema=False)
async def assistant_mcp_get(authorization: str | None = Header(default=None)):
    # No standalone server-initiated SSE stream in v1. The stock client probes
    # this after notifications/initialized and treats 405 as a clean negative.
    await run_in_threadpool(_authenticate_grant_user, authorization)
    return Response(status_code=status.HTTP_405_METHOD_NOT_ALLOWED)


@router.delete("/mcp", include_in_schema=False)
async def assistant_mcp_delete(authorization: str | None = Header(default=None)):
    # Stateless: no session is ever minted, so there is nothing to terminate.
    # The SDK's terminateSession explicitly tolerates 405.
    await run_in_threadpool(_authenticate_grant_user, authorization)
    return Response(status_code=status.HTTP_405_METHOD_NOT_ALLOWED)
