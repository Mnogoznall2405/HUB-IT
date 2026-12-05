"""Desktop Assistant grant, profile and OpenAI-compatible LLM gateway."""
from __future__ import annotations

import json
import logging
import time
import uuid
from typing import Any

from fastapi import APIRouter, Depends, Header, HTTPException, Request, status
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, field_validator

from backend.api.deps import (
    effective_public_permissions,
    ensure_user_permission,
    get_current_session_id,
    require_permission,
)
from backend.models.auth import User
from backend.services.auth_runtime_store_service import auth_runtime_store_service
from backend.services.authorization_service import (
    PERM_CHAT_AI_SANDBOX,
    PERM_CHAT_AI_WEBFETCH,
    PERM_CHAT_AI_WEBSEARCH,
)
from backend.services.session_auth_context_service import session_auth_context_service
from backend.services.session_service import session_service
from backend.services.user_service import user_service
from backend.utils.rate_limit_guard import enforce_rate_limit
from shared.llm import iter_openai_sse, normalize_gateway_request, openrouter_client, record_llm_call
from shared.llm.errors import OpenRouterClientError
from shared.llm.openai_gateway import MAX_GATEWAY_INPUT_BYTES, MAX_GATEWAY_OUTPUT_TOKENS, OpenAiGatewayValidationError

from .grants import (
    AssistantGrantClaims,
    AssistantGrantError,
    assistant_binding_id,
    assistant_session_generation,
    issue_assistant_grant,
    validate_binding_id,
    verify_assistant_grant,
)
from .profile import (
    ASSISTANT_ALIAS_PURPOSES,
    ASSISTANT_MODEL_ALIASES,
    assistant_max_output_tokens,
    build_assistant_profile,
    resolve_assistant_models,
)


logger = logging.getLogger(__name__)
router = APIRouter()
_assistant_permission = require_permission(PERM_CHAT_AI_SANDBOX)
ASSISTANT_GRANTS_PER_MINUTE = 30
ASSISTANT_LLM_COMPLETIONS_PER_MINUTE = 30
ASSISTANT_LLM_CONCURRENT_UPSTREAM_PER_USER = 2
ASSISTANT_LLM_UPSTREAM_SLOT_TTL_SEC = 960
ASSISTANT_LLM_UPSTREAM_SLOT_NAMESPACE = "assistant-llm-upstream-slot"

_MAX_REASONING_MODELS = frozenset({
    "deepseek-v4.1-flash",
    "deepseek/deepseek-v4.1-flash",
    "deepseek-v4.1-flash-1017",
    "deepseek/deepseek-v4.1-flash-1017",
})


class AssistantGrantRequest(BaseModel):
    binding_id: str | None = None

    @field_validator("binding_id")
    @classmethod
    def _validate_binding_id(cls, value: str | None) -> str | None:
        return validate_binding_id(value)


def _acquire_llm_upstream_slot(user_id: int) -> tuple[str, str] | None:
    owner = uuid.uuid4().hex
    for index in range(max(1, int(ASSISTANT_LLM_CONCURRENT_UPSTREAM_PER_USER))):
        key = f"{int(user_id)}:{index}"
        if auth_runtime_store_service.acquire_text_if_vacant(
            ASSISTANT_LLM_UPSTREAM_SLOT_NAMESPACE,
            key,
            owner,
            ttl_seconds=ASSISTANT_LLM_UPSTREAM_SLOT_TTL_SEC,
        ):
            return key, owner
    return None


def _release_llm_upstream_slot(slot: tuple[str, str] | None) -> None:
    if slot is None:
        return
    key, owner = slot
    try:
        auth_runtime_store_service.compare_and_delete_text(
            ASSISTANT_LLM_UPSTREAM_SLOT_NAMESPACE,
            key,
            owner,
        )
    except Exception:
        logger.warning("assistant_llm_slot_release_failed", exc_info=True)


def _unauthorized() -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Assistant gateway authorization failed",
        headers={"WWW-Authenticate": "Bearer"},
    )


def _bearer_token(authorization: str | None) -> str:
    scheme, separator, candidate = str(authorization or "").partition(" ")
    if separator != " " or scheme.lower() != "bearer" or not candidate.strip():
        raise AssistantGrantError("bearer grant is required")
    return candidate.strip()


def _load_user_for_grant(claims: AssistantGrantClaims) -> User:
    if auth_runtime_store_service.is_jti_revoked(claims.jti):
        raise AssistantGrantError("grant is revoked")
    if not session_service.is_session_active_for_user(claims.session_id, claims.user_id, use_cache=False):
        if not session_service.is_session_active(claims.session_id, use_cache=False):
            session_auth_context_service.delete_session_context(claims.session_id)
        raise AssistantGrantError("grant session is inactive")
    user_raw = user_service.get_by_id(claims.user_id)
    if not user_raw or int(user_raw.get("id") or 0) != int(claims.user_id):
        raise AssistantGrantError("grant user is missing")
    if not bool(user_raw.get("is_active", True)):
        raise AssistantGrantError("grant user is inactive")
    public_user = user_service.to_public_user(user_raw)
    public_user["permissions"] = effective_public_permissions(public_user)
    user = User(**public_user)
    ensure_user_permission(user, PERM_CHAT_AI_SANDBOX)
    session_service.touch_session_nowait(claims.session_id)
    return user


def authenticate_grant_with_user(authorization: str | None) -> tuple[AssistantGrantClaims, User]:
    try:
        claims = verify_assistant_grant(_bearer_token(authorization))
        user = _load_user_for_grant(claims)
        return claims, user
    except AssistantGrantError as exc:
        logger.warning(
            "assistant_grant_rejected reason=%s header_present=%s",
            str(exc),
            bool(authorization),
        )
        raise _unauthorized() from exc


def _authenticate_grant(authorization: str | None) -> AssistantGrantClaims:
    return authenticate_grant_with_user(authorization)[0]


def _payload_dict(value: Any) -> dict[str, Any]:
    if isinstance(value, dict):
        return value
    model_dump = getattr(value, "model_dump", None)
    if callable(model_dump):
        payload = model_dump(mode="json", exclude_none=True)
        if isinstance(payload, dict):
            return payload
    return {}


def _token_usage(value: Any) -> dict[str, int]:
    payload = _payload_dict(value)
    usage: dict[str, int] = {}
    for key in ("prompt_tokens", "completion_tokens", "total_tokens"):
        try:
            if payload.get(key) is not None:
                usage[key] = int(payload.get(key) or 0)
        except (TypeError, ValueError):
            continue
    return usage


def _audit_llm_call(
    *,
    grant: AssistantGrantClaims,
    alias: str,
    purpose: str,
    outcome: str,
    started_at: float,
    usage: dict[str, int] | None = None,
) -> None:
    latency_ms = int(max(0.0, time.monotonic() - started_at) * 1000)
    token_usage = dict(usage or {})
    record = {
        "call_kind": "assistant_gateway",
        "user_id": int(grant.user_id),
        "model_alias": alias,
        "purpose": purpose,
        "outcome": outcome,
        "duration_ms": latency_ms,
        "session_id": grant.jti,
        "usage": token_usage or None,
    }
    try:
        record_llm_call(record)
    except Exception:
        pass
    logger.info(
        "assistant_llm_call user_id=%s alias=%s purpose=%s status=%s latency_ms=%s prompt_tokens=%s completion_tokens=%s total_tokens=%s",
        int(grant.user_id),
        alias,
        purpose,
        outcome,
        latency_ms,
        token_usage.get("prompt_tokens"),
        token_usage.get("completion_tokens"),
        token_usage.get("total_tokens"),
    )


def _completion_payload(completion: Any) -> dict[str, Any]:
    payload = _payload_dict(completion)
    if not payload:
        raise OpenRouterClientError("Provider returned an unsupported completion")
    return dict(payload)


@router.get("/session-binding")
async def get_assistant_session_binding(
    current_user: User = Depends(_assistant_permission),
    session_id: str | None = Depends(get_current_session_id),
):
    if not session_id or not await run_in_threadpool(
        session_service.is_session_active_for_user, session_id, int(current_user.id), use_cache=False
    ):
        raise _unauthorized()
    generation = assistant_session_generation(session_id)
    return JSONResponse(
        {
            "hubUserId": int(current_user.id),
            "hubUsername": str(current_user.username or current_user.id),
            "sessionGeneration": generation,
            "bindingId": assistant_binding_id(current_user.id, generation),
        },
        headers={"Cache-Control": "no-store"},
    )


@router.post("/grant")
async def create_assistant_grant(
    request: Request,
    payload: AssistantGrantRequest,
    current_user: User = Depends(_assistant_permission),
    session_id: str | None = Depends(get_current_session_id),
):
    if not session_id:
        raise _unauthorized()
    await run_in_threadpool(
        enforce_rate_limit,
        namespace="assistant_grant",
        key=str(int(current_user.id)),
        limit=ASSISTANT_GRANTS_PER_MINUTE,
        window_seconds=60,
        request=request,
        include_retry_after=True,
        allow_internal_bypass=False,
        share_counter_across_zones=True,
    )
    if not await run_in_threadpool(
        session_service.is_session_active_for_user, session_id, int(current_user.id), use_cache=False
    ):
        raise _unauthorized()
    session_generation = assistant_session_generation(session_id)
    expected_binding = assistant_binding_id(current_user.id, session_generation)
    if payload.binding_id is not None and payload.binding_id != expected_binding:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail="Assistant binding does not match the authenticated session"
        )
    grant, expires_at = issue_assistant_grant(
        user_id=int(current_user.id),
        session_id=session_id,
    )
    return JSONResponse(
        {
            "grant": grant,
            "expires_at": expires_at.isoformat().replace("+00:00", "Z"),
            "binding_id": expected_binding,
            "session_generation": session_generation,
            "profile": build_assistant_profile(),
        },
        headers={"Cache-Control": "no-store"},
    )


@router.post("/grant/revoke")
async def revoke_assistant_grant(authorization: str | None = Header(default=None)):
    claims = await run_in_threadpool(_authenticate_grant, authorization)
    ttl_seconds = max(1, int(claims.expires_at - time.time()))
    await run_in_threadpool(auth_runtime_store_service.revoke_jti, claims.jti, ttl_seconds)
    logger.info("assistant_grant_revoked user_id=%s", int(claims.user_id))
    return {"revoked": True}


@router.get("/grant/binding")
async def get_assistant_grant_binding(
    authorization: str | None = Header(default=None),
):
    claims = await run_in_threadpool(_authenticate_grant, authorization)
    return JSONResponse(
        {"user_id": claims.user_id, "binding_id": claims.binding_id, "session_generation": claims.session_generation},
        headers={"Cache-Control": "no-store"},
    )


@router.get("/grant/profile")
async def get_assistant_grant_profile(
    authorization: str | None = Header(default=None),
):
    _claims, user = await run_in_threadpool(authenticate_grant_with_user, authorization)
    payload = build_assistant_profile()
    web = dict(payload.get("web") or {})
    permissions = set(user.permissions or [])
    web["websearch_enabled"] = bool(web.get("websearch_enabled")) and PERM_CHAT_AI_WEBSEARCH in permissions
    web["webfetch_enabled"] = bool(web.get("webfetch_enabled")) and PERM_CHAT_AI_WEBFETCH in permissions
    payload["web"] = web
    return JSONResponse(payload, headers={"Cache-Control": "no-store"})


@router.get("/profile")
async def get_assistant_profile(current_user: User = Depends(_assistant_permission)):
    return build_assistant_profile()


@router.post("/llm/v1/chat/completions", include_in_schema=False)
async def assistant_chat_completions(
    request: Request,
    authorization: str | None = Header(default=None),
):
    grant = await run_in_threadpool(_authenticate_grant, authorization)
    await run_in_threadpool(
        enforce_rate_limit,
        namespace="assistant_llm_completion",
        key=str(int(grant.user_id)),
        limit=ASSISTANT_LLM_COMPLETIONS_PER_MINUTE,
        window_seconds=60,
        allow_internal_bypass=False,
        share_counter_across_zones=True,
    )
    content_length = request.headers.get("content-length")
    if content_length:
        try:
            if int(content_length) > MAX_GATEWAY_INPUT_BYTES:
                raise ValueError
        except ValueError as exc:
            raise HTTPException(status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE, detail="Gateway request is too large") from exc
    body = await request.body()
    if len(body) > MAX_GATEWAY_INPUT_BYTES:
        raise HTTPException(status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE, detail="Gateway request is too large")
    try:
        payload = json.loads(body)
        if not isinstance(payload, dict):
            raise ValueError
    except (ValueError, json.JSONDecodeError) as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="Invalid gateway request") from exc

    alias = str(payload.get("model") or "").strip()
    if alias not in ASSISTANT_MODEL_ALIASES:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="Unknown assistant model alias")
    resolved_model = resolve_assistant_models().get(alias, "")
    if not resolved_model:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="Assistant model alias is unavailable")
    for token_field in ("max_tokens", "max_completion_tokens"):
        token_value = payload.get(token_field)
        if isinstance(token_value, (int, float)) and not isinstance(token_value, bool) and token_value > MAX_GATEWAY_OUTPUT_TOKENS:
            payload[token_field] = MAX_GATEWAY_OUTPUT_TOKENS

    try:
        normalized = normalize_gateway_request(
            payload,
            forced_model=resolved_model,
            maximum_output_tokens=assistant_max_output_tokens(),
            allow_non_streaming=True,
        )
    except (ValueError, json.JSONDecodeError, OpenAiGatewayValidationError) as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="Invalid gateway request") from exc

    purpose = ASSISTANT_ALIAS_PURPOSES[alias]
    reasoning_effort = "max" if resolved_model in _MAX_REASONING_MODELS else None
    started_at = time.monotonic()
    slot = await run_in_threadpool(_acquire_llm_upstream_slot, int(grant.user_id))
    if slot is None:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many concurrent assistant model requests",
            headers={"Retry-After": "5"},
        )
    if not bool(normalized.get("stream", True)):
        try:
            try:
                completion = await run_in_threadpool(
                    lambda: openrouter_client.complete_chat_completion(
                        messages=normalized["messages"],
                        model=normalized["model"],
                        purpose=purpose,
                        temperature=normalized["temperature"],
                        max_tokens=normalized["max_tokens"],
                        tools=normalized.get("tools"),
                        tool_choice=normalized.get("tool_choice"),
                        timeout=900.0,
                        session_id=grant.jti,
                        reasoning_effort=reasoning_effort,
                    )
                )
            finally:
                _release_llm_upstream_slot(slot)
            response_payload = _completion_payload(completion)
        except OpenRouterClientError as exc:
            _audit_llm_call(
                grant=grant,
                alias=alias,
                purpose=purpose,
                outcome="provider_error",
                started_at=started_at,
            )
            raise HTTPException(status_code=502, detail="Assistant model provider unavailable") from exc
        response_payload.pop("provider", None)
        response_payload["model"] = alias
        _audit_llm_call(
            grant=grant,
            alias=alias,
            purpose=purpose,
            outcome="ok",
            started_at=started_at,
            usage=_token_usage(response_payload.get("usage")),
        )
        return JSONResponse(response_payload)

    stream_usage: dict[str, int] = {}

    def _tracked_chunks(chunks):
        for chunk in chunks:
            usage = _token_usage(_payload_dict(chunk).get("usage"))
            if usage:
                stream_usage.update(usage)
            yield chunk

    def _open_stream():
        chunks = openrouter_client.stream_chat_completion(
            messages=normalized["messages"],
            model=normalized["model"],
            purpose=purpose,
            temperature=normalized["temperature"],
            max_tokens=normalized["max_tokens"],
            tools=normalized.get("tools"),
            tool_choice=normalized.get("tool_choice"),
            timeout=900.0,
            session_id=grant.jti,
            reasoning_effort=reasoning_effort,
        )
        return iter(iter_openai_sse(_tracked_chunks(chunks), model_override=alias))

    # ``stream_chat_completion`` already waits for the upstream response headers:
    # provider authentication/status failures raise here before we commit HTTP 200.
    # Do not consume the first SSE event as an extra validation step.  Reasoning
    # models may produce no event for many seconds; holding back downstream headers
    # for that whole time makes stock OpenCode treat the request as a header timeout
    # and retry a completion that the provider is already streaming.
    try:
        events = await run_in_threadpool(_open_stream)
    except OpenRouterClientError as exc:
        _release_llm_upstream_slot(slot)
        _audit_llm_call(
            grant=grant,
            alias=alias,
            purpose=purpose,
            outcome="provider_error",
            started_at=started_at,
            usage=stream_usage,
        )
        raise HTTPException(status_code=502, detail="Assistant model provider unavailable") from exc

    def _stream():
        completed = False
        provider_failed = False
        try:
            yield from events
            completed = True
        except OpenRouterClientError:
            provider_failed = True
            yield b'data: {"error":{"message":"Assistant model provider stream failed","type":"provider_error"}}\n\n'
            yield b'data: [DONE]\n\n'
        finally:
            events.close()
            _release_llm_upstream_slot(slot)
            _audit_llm_call(
                grant=grant,
                alias=alias,
                purpose=purpose,
                outcome="ok" if completed else ("provider_error" if provider_failed else "aborted"),
                started_at=started_at,
                usage=stream_usage,
            )

    return StreamingResponse(
        _stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
    )
