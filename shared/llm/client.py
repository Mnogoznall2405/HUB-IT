"""Central RouterAI/OpenAI-compatible LLM gateway for HUB-IT."""
from __future__ import annotations

import base64
import ipaddress
import json
import logging
import os
import random
import re
import threading
import time
from collections.abc import Callable, Iterator
from types import SimpleNamespace
from typing import Any, Optional, Union
from urllib.parse import urlparse

import httpcore
import httpx

from shared.llm.env import (
    DEFAULT_AI_MODEL,
    DEFAULT_OPENROUTER_BASE_URL,
    normalize_openrouter_base_url,
    read_env,
)
from shared.llm.errors import OpenRouterClientError
from shared.llm.json_stream import extract_json_string_field
from shared.llm.models import resolve_model

try:
    from openai import OpenAI
except Exception:  # pragma: no cover
    OpenAI = None


logger = logging.getLogger(__name__)

JSON_RETRYABLE_ERROR_MARKERS = (
    "response_format",
    "json_schema",
    "schema",
    "structured",
    "plugin",
    "response-healing",
    "unsupported",
    "not supported",
    "invalid parameter",
    "bad request",
)
TRANSIENT_ERROR_MARKERS = (
    "timeout",
    "timed out",
    "connection",
    "connect",
    "rate limit",
    "rate_limit",
    "429",
    "502",
    "503",
    "504",
    "bad gateway",
    "service unavailable",
    "gateway timeout",
    "temporarily",
    "internal server error",
    "500",
    "read timeout",
    "remote disconnected",
    "incomplete read",
)
IMAGE_UNSUPPORTED_MARKERS = (
    "support image input",
    "does not support vision",
    "doesn't support vision",
    "vision not supported",
    "multimodal",
    "unsupported content type",
    "image input",
    "images are not supported",
)
DEFAULT_MAX_TRANSIENT_RETRIES = int(os.environ.get("AI_OPENROUTER_MAX_RETRIES", "3"))
DEFAULT_RETRY_BASE_DELAY_SEC = float(os.environ.get("AI_OPENROUTER_RETRY_BASE_DELAY", "0.8"))
DEFAULT_RETRY_MAX_DELAY_SEC = float(os.environ.get("AI_OPENROUTER_RETRY_MAX_DELAY", "8.0"))
# One logical completion (all attempts, the strict-JSON fallback, backoff sleeps) must finish
# inside this wall-clock budget; per-request timeouts alone multiply with the retry count.
DEFAULT_RETRY_WALL_BUDGET_SEC = float(os.environ.get("AI_OPENROUTER_RETRY_WALL_BUDGET", "90"))

UserContent = Union[str, list[dict[str, Any]]]

_ROUTERAI_DNS_CACHE_LOCK = threading.Lock()
_ROUTERAI_DNS_CACHE: dict[str, tuple[str, float]] = {}
_DNS_ERROR_MARKERS = (
    "getaddrinfo failed",
    "name or service not known",
    "nodename nor servname",
    "11001",
    "11002",
)


def _routerai_dns_fallback_enabled() -> bool:
    value = str(read_env("ROUTERAI_DNS_FALLBACK", "1") or "1").strip().lower()
    return value not in {"0", "false", "no", "off"}


def _routerai_dns_prefer_doh() -> bool:
    value = str(read_env("ROUTERAI_DNS_PREFER_DOH", "1") or "1").strip().lower()
    return value not in {"0", "false", "no", "off"}


def _is_dns_resolution_error(exc: BaseException) -> bool:
    parts: list[str] = []
    current: BaseException | None = exc
    seen: set[int] = set()
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        parts.append(str(current or ""))
        current = current.__cause__ or current.__context__
    text = " ".join(parts).lower()
    return any(marker in text for marker in _DNS_ERROR_MARKERS)


def _resolve_routerai_ipv4_via_doh(host: str) -> str:
    normalized_host = str(host or "").strip().lower()
    if not normalized_host:
        raise RuntimeError("RouterAI DNS fallback received an empty host.")
    now = time.monotonic()
    with _ROUTERAI_DNS_CACHE_LOCK:
        cached = _ROUTERAI_DNS_CACHE.get(normalized_host)
        if cached and cached[1] > now:
            return cached[0]

    doh_url = str(read_env("ROUTERAI_DOH_URL", "https://1.1.1.1/dns-query") or "").strip()
    if not doh_url:
        raise RuntimeError("ROUTERAI_DOH_URL is empty.")
    with httpx.Client(timeout=8.0, trust_env=False) as client:
        response = client.get(
            doh_url,
            params={"name": normalized_host, "type": "A"},
            headers={"accept": "application/dns-json"},
        )
        response.raise_for_status()
        payload = response.json()

    if int(payload.get("Status", -1)) != 0:
        raise RuntimeError(f"RouterAI DoH lookup failed with status {payload.get('Status')}.")
    for answer in payload.get("Answer") or []:
        if int(answer.get("type", 0) or 0) != 1:
            continue
        candidate = str(answer.get("data") or "").strip()
        try:
            parsed = ipaddress.ip_address(candidate)
        except ValueError:
            continue
        if parsed.version != 4 or not parsed.is_global:
            continue
        ttl = max(15, min(300, int(answer.get("TTL", 60) or 60)))
        with _ROUTERAI_DNS_CACHE_LOCK:
            _ROUTERAI_DNS_CACHE[normalized_host] = (candidate, now + ttl)
        return candidate
    raise RuntimeError("RouterAI DoH lookup returned no public IPv4 address.")


class _RouterAIDnsFallbackBackend(httpcore.SyncBackend):
    """Retry only RouterAI DNS failures through DoH while preserving TLS SNI."""

    def __init__(self, delegate: httpcore.SyncBackend | None = None) -> None:
        self._delegate = delegate or httpcore.SyncBackend()

    def connect_tcp(self, host, port, timeout=None, local_address=None, socket_options=None):
        normalized_host = str(host or "").strip().lower()
        fallback_local_address = (
            str(read_env("ROUTERAI_LOCAL_ADDRESS") or "").strip()
            or local_address
        )
        if (
            normalized_host == "routerai.ru"
            and _routerai_dns_fallback_enabled()
            and _routerai_dns_prefer_doh()
        ):
            try:
                resolved_ip = _resolve_routerai_ipv4_via_doh(normalized_host)
                return self._delegate.connect_tcp(
                    resolved_ip,
                    port,
                    timeout=timeout,
                    local_address=fallback_local_address,
                    socket_options=socket_options,
                )
            except Exception as exc:
                logger.warning(
                    "RouterAI preferred DoH connection failed; trying system DNS: %s",
                    exc,
                )
        try:
            return self._delegate.connect_tcp(
                host,
                port,
                timeout=timeout,
                local_address=local_address,
                socket_options=socket_options,
            )
        except Exception as exc:
            if (
                normalized_host != "routerai.ru"
                or not _routerai_dns_fallback_enabled()
                or not _is_dns_resolution_error(exc)
            ):
                raise
            resolved_ip = _resolve_routerai_ipv4_via_doh(normalized_host)
            logger.warning(
                "RouterAI system DNS failed; retrying via DoH address %s%s",
                resolved_ip,
                f" from {fallback_local_address}" if fallback_local_address else "",
            )
            return self._delegate.connect_tcp(
                resolved_ip,
                port,
                timeout=timeout,
                local_address=fallback_local_address,
                socket_options=socket_options,
            )

    def connect_unix_socket(self, path, timeout=None, socket_options=None):
        return self._delegate.connect_unix_socket(path, timeout=timeout, socket_options=socket_options)

    def sleep(self, seconds):
        return self._delegate.sleep(seconds)


def _build_routerai_http_client(*, base_url: str, timeout: float) -> httpx.Client | None:
    if str(urlparse(base_url).hostname or "").lower() != "routerai.ru":
        return None
    local_address = str(read_env("ROUTERAI_LOCAL_ADDRESS") or "").strip() or None
    transport = httpx.HTTPTransport(retries=0, local_address=local_address)
    pool = getattr(transport, "_pool", None)
    backend = getattr(pool, "_network_backend", None)
    if pool is None or backend is None:
        logger.warning("RouterAI DNS fallback is unavailable for this httpx/httpcore version.")
        return httpx.Client(transport=transport, timeout=timeout)
    pool._network_backend = _RouterAIDnsFallbackBackend(backend)
    return httpx.Client(transport=transport, timeout=timeout)


def _extract_completion_text(completion: Any) -> str:
    try:
        message = completion.choices[0].message
    except Exception:
        return ""
    content = getattr(message, "content", "")
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            if isinstance(item, dict):
                text = item.get("text") or item.get("content")
            else:
                text = getattr(item, "text", None) or getattr(item, "content", None)
            if text:
                parts.append(str(text))
        return "\n".join(parts).strip()
    return str(content or "").strip()


def _extract_json_payload(text: str) -> dict[str, Any]:
    normalized = str(text or "").strip()
    if not normalized:
        return {}
    wrapped = re.match(r"^```(?:json)?\s*([\s\S]*?)```$", normalized, flags=re.IGNORECASE)
    if wrapped:
        normalized = str(wrapped.group(1) or "").strip()
    try:
        payload = json.loads(normalized)
        return payload if isinstance(payload, dict) else {}
    except Exception as exc:
        start = normalized.find("{")
        end = normalized.rfind("}")
        if 0 <= start < end:
            candidate = normalized[start : end + 1]
            try:
                payload = json.loads(candidate)
                if isinstance(payload, dict):
                    return payload
            except Exception:
                pass
            try:
                cleaned = re.sub(r",\s*([}\]])", r"\1", candidate)
                payload = json.loads(cleaned)
                if isinstance(payload, dict):
                    return payload
            except Exception:
                pass
        raise OpenRouterClientError("LLM returned invalid JSON payload.") from exc


def _is_json_mode_retryable_error(exc: Exception) -> bool:
    text = str(exc or "").lower()
    return any(marker in text for marker in JSON_RETRYABLE_ERROR_MARKERS)


def _is_transient_error(exc: Exception) -> bool:
    text = str(exc or "").lower()
    if any(marker in text for marker in TRANSIENT_ERROR_MARKERS):
        return True
    if re.search(r"\b(?:5\d{2}|429)\b", text):
        return True
    return False


def is_image_unsupported_error(exc: BaseException | None) -> bool:
    """Detect provider errors that mean the model cannot accept image/vision input."""
    parts: list[str] = []
    current: BaseException | None = exc
    seen: set[int] = set()
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        parts.append(str(current or ""))
        current = current.__cause__ or current.__context__
    text = " ".join(parts).lower()
    return any(marker in text for marker in IMAGE_UNSUPPORTED_MARKERS)


def provider_error_text(exc: BaseException | None) -> str:
    """Best-effort provider message for UI/warnings (prefer __cause__)."""
    if exc is None:
        return ""
    cause = getattr(exc, "__cause__", None)
    if cause is not None:
        text = str(cause).strip()
        if text:
            return text
    return str(exc).strip()


def _wrap_openrouter_error(exc: Exception) -> OpenRouterClientError:
    detail = str(exc).strip() or "unknown error"
    err = OpenRouterClientError(f"Failed to call RouterAI: {detail}")
    err.__cause__ = exc
    return err


def _retry_delay_seconds(attempt_index: int) -> float:
    base = max(0.05, DEFAULT_RETRY_BASE_DELAY_SEC) * (2 ** max(0, attempt_index - 1))
    capped = min(DEFAULT_RETRY_MAX_DELAY_SEC, base)
    jitter = random.uniform(0.0, max(0.05, capped * 0.2))
    return capped + jitter


class _CloseableStreamIterator:
    """Iterator wrapper whose close() can be called while another thread is blocked in next()."""

    def __init__(self, stream: Any, *, model: str) -> None:
        self._stream = stream
        self._iterator = iter(stream)
        self._model = model
        self._closed = False
        self._close_lock = threading.Lock()

    def __iter__(self) -> "_CloseableStreamIterator":
        return self

    def __next__(self) -> Any:
        if self._closed:
            raise StopIteration
        try:
            item = next(self._iterator)
            if self._closed:
                raise StopIteration
            return item
        except StopIteration:
            raise
        except Exception as exc:
            logger.warning("RouterAI streaming response interrupted: model=%s error=%s", self._model, type(exc).__name__)
            raise _wrap_openrouter_error(exc) from exc

    def close(self) -> None:
        with self._close_lock:
            if self._closed:
                return
            self._closed = True
        close = getattr(self._stream, "close", None)
        if callable(close):
            try:
                close()
            except Exception as exc:
                logger.warning("RouterAI streaming response close failed: model=%s error=%s", self._model, type(exc).__name__)


def _build_response_format(
    *,
    response_schema: dict[str, Any] | None,
    schema_name: str,
    strict_json_schema: bool,
) -> dict[str, Any]:
    schema = response_schema if isinstance(response_schema, dict) and response_schema else None
    if not schema:
        return {"type": "json_object"}
    return {
        "type": "json_schema",
        "json_schema": {
            "name": str(schema_name or "ai_chat_response").strip() or "ai_chat_response",
            "strict": bool(strict_json_schema),
            "schema": schema,
        },
    }


def _schema_has_open_objects(value: Any) -> bool:
    if isinstance(value, dict):
        if (value.get("type") == "object" or "properties" in value or "additionalProperties" in value):
            if value.get("additionalProperties") is not False:
                return True
        return any(_schema_has_open_objects(item) for item in value.values())
    if isinstance(value, list):
        return any(_schema_has_open_objects(item) for item in value)
    return False


def _usage_dict(completion: Any, *, model: str) -> dict[str, Any]:
    usage = getattr(completion, "usage", None)
    # Prompt-cache accounting differs by provider: OpenAI-compatible exposes
    # prompt_tokens_details.cached_tokens, OpenRouter may report
    # prompt_cache_hit_tokens/prompt_cache_miss_tokens.
    details = getattr(usage, "prompt_tokens_details", None)
    cached_tokens = int(
        getattr(details, "cached_tokens", 0)
        or getattr(usage, "prompt_cache_hit_tokens", 0)
        or 0
    )
    # Provider-dependent cache-write accounting (Anthropic-style
    # cache_creation_input_tokens, OpenRouter prompt_cache_write_tokens);
    # None means "provider did not report", not "zero".
    cache_write_raw = (
        getattr(usage, "cache_creation_input_tokens", None)
        or getattr(usage, "prompt_cache_write_tokens", None)
    )
    finish_reason = None
    try:
        choices = getattr(completion, "choices", None) or []
        if choices:
            finish_reason = getattr(choices[0], "finish_reason", None)
    except Exception:
        finish_reason = None
    return {
        "model": model,
        "prompt_tokens": int(getattr(usage, "prompt_tokens", 0) or 0),
        "completion_tokens": int(getattr(usage, "completion_tokens", 0) or 0),
        "total_tokens": int(getattr(usage, "total_tokens", 0) or 0),
        "cached_tokens": cached_tokens,
        "cache_write_tokens": int(cache_write_raw) if cache_write_raw is not None else None,
        "finish_reason": finish_reason,
    }


_LLM_CALL_LOG_LOCK = threading.Lock()


def record_llm_call(record: dict[str, Any]) -> None:
    """Append one per-call telemetry line when the artifact sink is configured.

    Sizes/ids/usage only — never prompt or payload content. Concurrent
    writers are serialized; failures never break the caller.
    """
    path = str(read_env("AI_LLM_CALL_LOG_FILE", "") or "").strip()
    if not path:
        return
    try:
        with _LLM_CALL_LOG_LOCK:
            with open(path, "a", encoding="utf-8") as handle:
                handle.write(json.dumps(record, ensure_ascii=False, default=str) + "\n")
    except OSError:
        logger.debug("llm call log write failed: %s", path)


def _normalize_user_content(user_prompt: str = "", user_content: UserContent | None = None) -> UserContent:
    if user_content is not None:
        return user_content
    return str(user_prompt or "").strip()


class OpenRouterClient:
    def __init__(self, *, request_timeout_sec: float = 45.0) -> None:
        self.request_timeout_sec = float(request_timeout_sec)
        # Thread-local cache: shared OpenAI/httpx clients are not safe across threads.
        self._thread_local = threading.local()

    def is_configured(self) -> bool:
        return bool(self._resolve_api_key())

    def get_status(self) -> dict[str, Any]:
        return {
            "configured": self.is_configured(),
            "provider": "routerai",
            "base_url": self._resolve_base_url(),
            "default_model": self._resolve_default_model(),
        }

    def get_credits(self, *, timeout: float = 10.0) -> dict[str, Any]:
        """Provider account balance (GET <base>/credits, OpenRouter-compatible). Returns the parsed
        JSON as is; callers decide how to read it. Never logs the key or the response."""
        api_key = self._resolve_api_key()
        if not api_key:
            raise OpenRouterClientError("ROUTERAI_API_KEY is not configured.")
        base_url = self._resolve_base_url()
        http_client = _build_routerai_http_client(base_url=base_url, timeout=timeout) or httpx.Client(timeout=timeout)
        try:
            response = http_client.get(f"{base_url}/credits", headers={"Authorization": f"Bearer {api_key}"})
            response.raise_for_status()
            payload = response.json()
        except Exception as exc:
            raise _wrap_openrouter_error(exc) from exc
        finally:
            http_client.close()
        return payload if isinstance(payload, dict) else {"data": payload}

    def _resolve_api_key(self, base_url: str | None = None) -> str:
        # OpenCode Go uses a deployment-specific key that never belongs to the shared RouterAI
        # chain; it is read from the process environment only (injected by the service host from
        # the deployment secret store) and takes effect solely when the gateway targets opencode.ai.
        if urlparse(self._effective_base_url(base_url)).hostname == "opencode.ai":
            opencode_key = str(read_env("OPENCODE_GO_API_KEY") or "").strip()
            if opencode_key:
                return opencode_key
        return str(
            read_env("ROUTERAI_API_KEY")
            or read_env("OPENROUTER_API_KEY")
            or read_env("OPENAI_API_KEY")
            or ""
        ).strip()

    def _resolve_base_url(self) -> str:
        return normalize_openrouter_base_url(
            read_env("ROUTERAI_BASE_URL")
            or read_env("OPENROUTER_BASE_URL")
            or DEFAULT_OPENROUTER_BASE_URL
        )

    def _effective_base_url(self, base_url: str | None = None) -> str:
        """Per-call upstream override; empty means the global RouterAI resolution."""
        override = str(base_url or "").strip()
        if override:
            return normalize_openrouter_base_url(override)
        return self._resolve_base_url()

    def _resolve_default_model(self) -> str:
        return resolve_model("chat", default=DEFAULT_AI_MODEL)

    def _resolve_timeout(self, timeout: float | None) -> float:
        if timeout is None:
            return float(self.request_timeout_sec)
        return float(timeout)

    def _build_client(self, *, timeout: float | None = None, base_url: str | None = None):
        if OpenAI is None:
            raise OpenRouterClientError("openai package is not installed.")
        base_url = self._effective_base_url(base_url)
        api_key = self._resolve_api_key(base_url)
        if not api_key:
            raise OpenRouterClientError("ROUTERAI_API_KEY is not configured.")
        resolved_timeout = self._resolve_timeout(timeout)
        cache_key = (api_key, base_url, resolved_timeout)
        cached_client = getattr(self._thread_local, "client", None)
        cached_key = getattr(self._thread_local, "client_key", None)
        if cached_client is not None and cached_key == cache_key:
            return cached_client
        client_kwargs: dict[str, Any] = {
            "api_key": api_key,
            "base_url": base_url,
            "timeout": resolved_timeout,
        }
        provider_http_client = _build_routerai_http_client(
            base_url=base_url,
            timeout=resolved_timeout,
        )
        if provider_http_client is not None:
            client_kwargs["http_client"] = provider_http_client
        # Retries belong to ``_with_transient_retry`` alone: SDK-level retries would multiply
        # with it (up to 3 x 3 attempts) and ignore the wall-clock budget.
        client_kwargs["max_retries"] = 0
        client = OpenAI(
            **client_kwargs,
        )
        self._thread_local.client = client
        self._thread_local.client_key = cache_key
        return client

    def _with_transient_retry(self, *, model: str, call, deadline: float | None = None):
        last_exc: Exception | None = None
        attempts = max(1, DEFAULT_MAX_TRANSIENT_RETRIES)
        if deadline is None:
            deadline = time.monotonic() + max(1.0, DEFAULT_RETRY_WALL_BUDGET_SEC)
        for attempt in range(1, attempts + 1):
            self._thread_local.transport_attempts = attempt
            try:
                return call()
            except Exception as exc:
                last_exc = exc
                if not _is_transient_error(exc) or attempt >= attempts:
                    raise
                delay = _retry_delay_seconds(attempt)
                if time.monotonic() + delay >= deadline:
                    logger.warning(
                        "RouterAI retry budget exhausted: model=%s attempt=%s/%s error=%s",
                        model,
                        attempt,
                        attempts,
                        type(exc).__name__,
                    )
                    raise
                logger.warning(
                    "RouterAI transient error; retrying in %.2fs: model=%s attempt=%s/%s error=%s",
                    delay,
                    model,
                    attempt,
                    attempts,
                    type(exc).__name__,
                )
                time.sleep(delay)
        if last_exc is not None:
            raise last_exc
        raise OpenRouterClientError("Failed to call RouterAI (no response).")

    def complete_text(
        self,
        *,
        system_prompt: str = "",
        user_prompt: str = "",
        user_content: UserContent | None = None,
        model: str = "",
        purpose: str = "chat",
        temperature: float = 0.2,
        max_tokens: int = 2000,
        timeout: float | None = None,
    ) -> tuple[str, dict[str, Any]]:
        client = self._build_client(timeout=timeout)
        resolved_model = str(model or "").strip() or resolve_model(purpose)
        content = _normalize_user_content(user_prompt, user_content)
        messages: list[dict[str, Any]] = []
        system = str(system_prompt or "").strip()
        if system:
            messages.append({"role": "system", "content": system})
        messages.append({"role": "user", "content": content})

        def _request():
            return client.chat.completions.create(
                model=resolved_model,
                temperature=float(temperature),
                max_tokens=int(max_tokens),
                messages=messages,
            )

        try:
            completion = self._with_transient_retry(model=resolved_model, call=_request)
        except Exception as exc:
            logger.warning("RouterAI text completion failed: model=%s error=%s", resolved_model, exc)
            raise _wrap_openrouter_error(exc)
        text = _extract_completion_text(completion)
        return text, _usage_dict(completion, model=resolved_model)

    def stream_chat_completion(
        self,
        *,
        messages: list[dict[str, Any]],
        model: str = "",
        purpose: str = "chat",
        temperature: float = 0.2,
        max_tokens: int = 4000,
        tools: list[dict[str, Any]] | None = None,
        tool_choice: str | dict[str, Any] | None = None,
        timeout: float | None = None,
        session_id: str = "",
        reasoning_effort: str | None = None,
        disable_thinking: bool = False,
        base_url: str | None = None,
    ) -> Iterator[Any]:
        """Stream a validated OpenAI-compatible chat request through RouterAI.

        Authentication and request-shape validation belong to the internal gateway;
        this method deliberately exposes no API key or arbitrary body. ``base_url``
        is an operator-configured per-call upstream override for purpose-scoped
        routing (e.g. the assistant gateway); it must never carry user-controlled
        input, and keys are still resolved server-side from the upstream host.
        """
        resolved_model = str(model or "").strip() or resolve_model(purpose)
        request_messages = [dict(item) for item in list(messages or []) if isinstance(item, dict)]
        if not request_messages:
            raise OpenRouterClientError("At least one chat message is required.")
        effective_base_url = self._effective_base_url(base_url)
        client = self._build_client(timeout=timeout, base_url=effective_base_url)
        request_kwargs: dict[str, Any] = {
            "model": resolved_model,
            "temperature": float(temperature),
            "max_tokens": max(1, int(max_tokens)),
            "messages": request_messages,
            "stream": True,
            "stream_options": {"include_usage": True},
        }
        if tools:
            request_kwargs["tools"] = [dict(item) for item in tools if isinstance(item, dict)]
        if tool_choice is not None:
            request_kwargs["tool_choice"] = tool_choice
        if reasoning_effort is not None:
            request_kwargs["extra_body"] = {"reasoning_effort": reasoning_effort}
        if urlparse(effective_base_url).hostname == "opencode.ai":
            if disable_thinking and reasoning_effort is None and resolved_model in {
                "deepseek-v4.1-flash", "deepseek/deepseek-v4.1-flash",
                "deepseek-v4.1-flash-1017", "deepseek/deepseek-v4.1-flash-1017",
            }:
                request_kwargs["extra_body"] = {"thinking": {"type": "disabled"}}
            if not session_id or len(session_id) > 200 or any(c in session_id for c in '\r\n\x00'):
                raise OpenRouterClientError("OpenCode Go requires a stable session id")
            request_kwargs['extra_headers'] = {
                'User-Agent': 'hub-opencode-gateway/1.0',
                'x-opencode-session': session_id,
            }

        try:
            stream = self._with_transient_retry(
                model=resolved_model,
                call=lambda: client.chat.completions.create(**request_kwargs),
            )
        except Exception as exc:
            logger.warning("RouterAI streaming completion failed: model=%s error=%s", resolved_model, type(exc).__name__)
            raise _wrap_openrouter_error(exc)

        return _CloseableStreamIterator(stream, model=resolved_model)

    def complete_chat_completion(
        self,
        *,
        messages: list[dict[str, Any]],
        model: str = "",
        purpose: str = "chat",
        temperature: float = 0.2,
        max_tokens: int = 4000,
        tools: list[dict[str, Any]] | None = None,
        tool_choice: str | dict[str, Any] | None = None,
        timeout: float | None = None,
        session_id: str = "",
        reasoning_effort: str | None = None,
        disable_thinking: bool = False,
        base_url: str | None = None,
        retry_transient: bool = True,
    ) -> Any:
        """Run one validated OpenAI-compatible non-streaming chat request.

        ``base_url`` is an operator-configured per-call upstream override for
        purpose-scoped routing (e.g. the assistant gateway); it must never carry
        user-controlled input, and keys are still resolved server-side from the
        upstream host.
        """
        resolved_model = str(model or "").strip() or resolve_model(purpose)
        request_messages = [dict(item) for item in list(messages or []) if isinstance(item, dict)]
        if not request_messages:
            raise OpenRouterClientError("At least one chat message is required.")
        effective_base_url = self._effective_base_url(base_url)
        client = self._build_client(timeout=timeout, base_url=effective_base_url)
        request_kwargs: dict[str, Any] = {
            "model": resolved_model,
            "temperature": float(temperature),
            "max_tokens": max(1, int(max_tokens)),
            "messages": request_messages,
        }
        if tools:
            request_kwargs["tools"] = [dict(item) for item in tools if isinstance(item, dict)]
        if tool_choice is not None:
            request_kwargs["tool_choice"] = tool_choice
        if reasoning_effort is not None:
            request_kwargs["extra_body"] = {"reasoning_effort": reasoning_effort}
        if urlparse(effective_base_url).hostname == "opencode.ai":
            if disable_thinking and reasoning_effort is None and resolved_model in {
                "deepseek-v4.1-flash", "deepseek/deepseek-v4.1-flash",
                "deepseek-v4.1-flash-1017", "deepseek/deepseek-v4.1-flash-1017",
            }:
                request_kwargs["extra_body"] = {"thinking": {"type": "disabled"}}
            if not session_id or len(session_id) > 200 or any(c in session_id for c in '\r\n\x00'):
                raise OpenRouterClientError("OpenCode Go requires a stable session id")
            request_kwargs['extra_headers'] = {
                'User-Agent': 'hub-opencode-gateway/1.0',
                'x-opencode-session': session_id,
            }

        try:
            def send():
                return client.chat.completions.create(**request_kwargs)

            completion = self._with_transient_retry(model=resolved_model, call=send) if retry_transient else send()
        except Exception as exc:
            logger.warning("RouterAI chat completion failed: model=%s error=%s", resolved_model, type(exc).__name__)
            raise _wrap_openrouter_error(exc)
        if completion is None:
            raise OpenRouterClientError("Failed to call RouterAI: empty response.")
        return completion

    def _complete_json_streaming(
        self,
        *,
        request: Callable[[], Any],
        model: str,
        on_text_delta: Callable[[str], None],
        text_field: str,
    ) -> tuple[dict[str, Any], dict[str, Any]] | None:
        """Stream one JSON reply; ``None`` means "use the plain request instead"."""

        class _CallbackFailure(Exception):
            def __init__(self, original: BaseException) -> None:
                super().__init__(str(original))
                self.original = original

        def _emit(text: str) -> None:
            try:
                on_text_delta(text)
            except BaseException as exc:  # noqa: BLE001 - re-raised below as-is
                raise _CallbackFailure(exc) from exc

        stream = None
        parts: list[str] = []
        usage_obj: Any = None
        last_emitted = ""
        try:
            stream = request()
            for chunk in stream:
                chunk_usage = getattr(chunk, "usage", None)
                if chunk_usage is not None:
                    usage_obj = chunk_usage
                choices = getattr(chunk, "choices", None) or []
                if not choices:
                    continue
                delta = getattr(choices[0], "delta", None)
                piece = getattr(delta, "content", None)
                if not isinstance(piece, str) or not piece:
                    continue
                parts.append(piece)
                decoded = extract_json_string_field("".join(parts), text_field)
                if decoded is not None and decoded[0] != last_emitted:
                    last_emitted = decoded[0]
                    _emit(last_emitted)
        except _CallbackFailure as failure:
            raise failure.original from None
        except Exception as exc:  # noqa: BLE001 - fall back to the plain request
            logger.warning("RouterAI JSON stream failed; falling back: model=%s error=%s", model, exc)
            if last_emitted:
                try:
                    on_text_delta("")
                except BaseException:  # noqa: BLE001 - cancellation surfaces on the fallback path
                    pass
            return None
        finally:
            close = getattr(stream, "close", None)
            if callable(close):
                try:
                    close()
                except Exception:  # noqa: BLE001
                    pass
        text = "".join(parts).strip()
        if not text:
            return None
        try:
            payload = _extract_json_payload(text)
        except OpenRouterClientError:
            if last_emitted:
                try:
                    on_text_delta("")
                except BaseException:  # noqa: BLE001
                    pass
            raise
        return payload, _usage_dict(SimpleNamespace(usage=usage_obj), model=model)

    def complete_json(
        self,
        *,
        system_prompt: str,
        user_prompt: str = "",
        user_content: UserContent | None = None,
        model: str = "",
        purpose: str = "chat",
        temperature: float = 0.2,
        max_tokens: int = 2000,
        response_schema: dict[str, Any] | None = None,
        schema_name: str = "ai_chat_response",
        strict_json_schema: bool = True,
        response_healing: bool = True,
        thinking: bool | None = None,
        timeout: float | None = None,
        on_text_delta: Callable[[str], None] | None = None,
        stream_text_field: str = "answer_markdown",
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        """Request one JSON object from the model.

        With ``on_text_delta`` the reply is streamed and the callback receives the
        decoded text of ``stream_text_field`` accumulated so far (an empty string
        means "start over"). Any stream failure falls back to the plain request;
        exceptions raised by the callback itself (e.g. cancellation) propagate.
        """
        client = self._build_client(timeout=timeout)
        resolved_model = str(model or "").strip() or resolve_model(purpose)
        content = _normalize_user_content(user_prompt, user_content)

        def _request(*, use_schema: bool, use_response_healing: bool, stream: bool = False):
            request_kwargs: dict[str, Any] = {
                "model": resolved_model,
                "temperature": float(temperature),
                "max_tokens": int(max_tokens),
                "response_format": _build_response_format(
                    response_schema=response_schema if use_schema else None,
                    schema_name=schema_name,
                    strict_json_schema=strict_json_schema,
                ),
                "messages": [
                    {"role": "system", "content": str(system_prompt or "").strip()},
                    {"role": "user", "content": content},
                ],
            }
            extra_body: dict[str, Any] = {}
            if use_response_healing:
                extra_body["plugins"] = [{"id": "response-healing"}]
            if thinking is not None:
                extra_body["thinking"] = {"type": "enabled" if thinking else "disabled"}
            if extra_body:
                request_kwargs["extra_body"] = extra_body
            if stream:
                request_kwargs["stream"] = True
                request_kwargs["stream_options"] = {"include_usage": True}
            return client.chat.completions.create(**request_kwargs)

        # The strict-JSON fallback below shares this budget with the first cycle.
        retry_deadline = time.monotonic() + max(1.0, DEFAULT_RETRY_WALL_BUDGET_SEC)

        if on_text_delta is not None:
            streamed = self._complete_json_streaming(
                request=lambda: self._with_transient_retry(
                    model=resolved_model,
                    call=lambda: _request(
                        use_schema=bool(response_schema) and not (
                            resolved_model.lower().startswith("anthropic/")
                            and _schema_has_open_objects(response_schema)
                        ),
                        use_response_healing=bool(response_healing),
                        stream=True,
                    ),
                    deadline=retry_deadline,
                ),
                model=resolved_model,
                on_text_delta=on_text_delta,
                text_field=stream_text_field,
            )
            if streamed is not None:
                streamed[1]["streaming_used"] = True
                streamed[1]["streaming_fallback"] = False
                streamed[1]["transport_attempts"] = int(
                    getattr(self._thread_local, "transport_attempts", 1) or 1
                )
                return streamed
            self._thread_local.streaming_fallback = True

        def _request_with_transient_retry(*, use_schema: bool, use_response_healing: bool):
            return self._with_transient_retry(
                model=resolved_model,
                call=lambda: _request(use_schema=use_schema, use_response_healing=use_response_healing),
                deadline=retry_deadline,
            )

        # Claude requires closed objects in structured output. RouterAI silently
        # compiles our dynamic tool args/artifacts to {}, losing their contents.
        # Keep JSON parsing and server-side tool validation, but avoid that mode
        # for open schemas; explicitly closed Claude schemas remain structured.
        use_schema = bool(response_schema) and not (
            resolved_model.lower().startswith("anthropic/") and _schema_has_open_objects(response_schema)
        )
        try:
            completion = _request_with_transient_retry(
                use_schema=use_schema,
                use_response_healing=bool(response_healing),
            )
        except Exception as exc:
            if (use_schema or bool(response_healing)) and _is_json_mode_retryable_error(exc):
                logger.warning(
                    "RouterAI strict JSON mode failed; retrying with json_object: model=%s error=%s",
                    resolved_model,
                    exc,
                )
                try:
                    completion = _request_with_transient_retry(use_schema=False, use_response_healing=False)
                except Exception as fallback_exc:
                    logger.warning("RouterAI completion failed: model=%s error=%s", resolved_model, fallback_exc)
                    raise _wrap_openrouter_error(fallback_exc)
            else:
                logger.warning("RouterAI completion failed: model=%s error=%s", resolved_model, exc)
                raise _wrap_openrouter_error(exc)
        if completion is None:
            logger.warning("RouterAI completion returned no response: model=%s", resolved_model)
            raise OpenRouterClientError("Failed to call RouterAI: empty response.")
        payload = _extract_json_payload(_extract_completion_text(completion))
        usage = _usage_dict(completion, model=resolved_model)
        usage["transport_attempts"] = int(getattr(self._thread_local, "transport_attempts", 1) or 1)
        usage["streaming_fallback"] = bool(getattr(self._thread_local, "streaming_fallback", False))
        self._thread_local.streaming_fallback = False
        return payload, usage

    def complete_vision(
        self,
        *,
        image_bytes: bytes | None = None,
        mime_type: str = "image/png",
        image_data_url: str = "",
        prompt: str = "",
        system_prompt: str | None = None,
        model: str = "",
        purpose: str = "ocr",
        temperature: float = 0.0,
        max_tokens: int = 1800,
        timeout: float | None = None,
    ) -> tuple[str, dict[str, Any]]:
        data_url = str(image_data_url or "").strip()
        if not data_url:
            encoded = base64.b64encode(bytes(image_bytes or b"")).decode("ascii")
            data_url = f"data:{str(mime_type or 'image/png').strip()};base64,{encoded}"
        user_content: list[dict[str, Any]] = [
            {
                "type": "text",
                "text": str(prompt or "").strip()
                or "Extract the full readable text from this image. Return plain text only.",
            },
            {"type": "image_url", "image_url": {"url": data_url}},
        ]
        if system_prompt is None:
            resolved_system = "You perform OCR. Return only the extracted text."
        else:
            resolved_system = str(system_prompt).strip()
        return self.complete_text(
            system_prompt=resolved_system,
            user_content=user_content,
            model=model,
            purpose=purpose,
            temperature=temperature,
            max_tokens=max_tokens,
            timeout=timeout,
        )

    def extract_image_text(self, *, image_bytes: bytes, mime_type: str, prompt: str = "") -> str:
        try:
            text, _usage = self.complete_vision(
                image_bytes=image_bytes,
                mime_type=mime_type,
                prompt=prompt,
                purpose="ocr",
            )
            return text
        except OpenRouterClientError as exc:
            logger.warning("AI image OCR failed: error=%s", exc)
            return ""


openrouter_client = OpenRouterClient()
