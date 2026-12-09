"""Model alias resolution and public assistant profile."""
from __future__ import annotations

import os
import unicodedata
from typing import Mapping
from urllib.parse import urlparse

from shared.llm.env import normalize_openrouter_base_url
from shared.llm.models import resolve_model
from shared.llm.openai_gateway import (
    MAX_GATEWAY_IMAGE_BYTES,
    MAX_GATEWAY_IMAGE_COUNT,
    MAX_GATEWAY_IMAGE_DIMENSION,
    MAX_GATEWAY_IMAGE_PIXELS,
    MAX_GATEWAY_INPUT_BYTES,
    MAX_GATEWAY_MULTIMODAL_INPUT_BYTES,
    MAX_GATEWAY_OUTPUT_TOKENS,
    MAX_GATEWAY_TOTAL_IMAGE_BYTES,
    GatewayVisionPolicy,
)

from .grants import grant_ttl_seconds
from .webconfig import assistant_web_profile


ASSISTANT_MODEL_ALIASES: tuple[str, ...] = ("auto", "fast", "reasoning", "vision")
ASSISTANT_ALIAS_PURPOSES: dict[str, str] = {
    "auto": "chat",
    "fast": "chat",
    "reasoning": "act",
    "vision": "ocr",
}
ASSISTANT_ALIAS_ENV: dict[str, str] = {
    "auto": "HUB_ASSISTANT_MODEL_AUTO",
    "fast": "HUB_ASSISTANT_MODEL_FAST",
    "reasoning": "HUB_ASSISTANT_MODEL_REASONING",
    "vision": "HUB_ASSISTANT_MODEL_VISION",
}
# Assistant-scoped upstream: only the assistant gateway routes here; every other
# shared/llm consumer (mail, OCR, docflow, scan review) stays on the global
# RouterAI resolution. OpenCode Go is the default because the deployment key
# (OPENCODE_GO_API_KEY) authorizes the Go subscription catalog there — verified
# live: cost=0, billing_source=go; the plain zen endpoint bills a paid balance
# (HTTP 402) for the same key, so /zen/go/v1 is the only correct default.
ASSISTANT_UPSTREAM_BASE_URL_ENV = "HUB_ASSISTANT_UPSTREAM_BASE_URL"
DEFAULT_ASSISTANT_UPSTREAM_BASE_URL = "https://opencode.ai/inference/go/openai/v1"
# deepseek-v4.1-flash is the Go catalog model every alias resolves to by default:
# it is the reasoning-capable id already covered by the gateway max-effort set,
# and the vision-positive acceptance passed with it on the real Go chain, so the
# vision alias needs no separate legacy fallback.
OPENCODE_GO_DEFAULT_MODEL = "deepseek-v4.1-flash"
_DEFAULT_MAX_OUTPUT_TOKENS = 8000
_VISION_CAPABLE_MODELS = frozenset({
    "deepseek-flash",
    "deepseek-v4.1-flash",
    "deepseek-v4.1-flash-1017",
    "deepseek-v4-flash-vision-exp",
})


def _bool_env(values: Mapping[str, str], name: str, default: bool = False) -> bool:
    raw = str(values.get(name, "1" if default else "0") or "").strip().lower()
    return raw in {"1", "true", "yes", "on"}


def _int_env(values: Mapping[str, str], name: str, default: int, minimum: int, maximum: int) -> int:
    try:
        parsed = int(str(values.get(name, str(default)) or ""))
    except (TypeError, ValueError):
        parsed = default
    return max(minimum, min(maximum, parsed))


def assistant_vision_policy(environ: Mapping[str, str] | None = None) -> GatewayVisionPolicy:
    values = os.environ if environ is None else environ
    # Historically multimodal requests had a larger ceiling than text-only ones,
    # so the policy floor was text+1. With the aligned 32 MiB budgets that floor
    # would exceed the ceiling; clamp it to the largest representable bound.
    max_request_floor = min(MAX_GATEWAY_INPUT_BYTES + 1, MAX_GATEWAY_MULTIMODAL_INPUT_BYTES)
    return GatewayVisionPolicy(
        enabled=_bool_env(values, "HUB_ASSISTANT_VISION_EXTERNAL_ENABLED", False),
        max_images=_int_env(values, "HUB_ASSISTANT_VISION_MAX_IMAGES", MAX_GATEWAY_IMAGE_COUNT, 1, MAX_GATEWAY_IMAGE_COUNT),
        max_image_bytes=_int_env(values, "HUB_ASSISTANT_VISION_MAX_IMAGE_BYTES", MAX_GATEWAY_IMAGE_BYTES, 16 * 1024, MAX_GATEWAY_IMAGE_BYTES),
        max_total_image_bytes=_int_env(values, "HUB_ASSISTANT_VISION_MAX_TOTAL_IMAGE_BYTES", MAX_GATEWAY_TOTAL_IMAGE_BYTES, 32 * 1024, MAX_GATEWAY_TOTAL_IMAGE_BYTES),
        max_image_pixels=_int_env(values, "HUB_ASSISTANT_VISION_MAX_IMAGE_PIXELS", MAX_GATEWAY_IMAGE_PIXELS, 16 * 1024, MAX_GATEWAY_IMAGE_PIXELS),
        max_image_dimension=_int_env(values, "HUB_ASSISTANT_VISION_MAX_IMAGE_DIMENSION", MAX_GATEWAY_IMAGE_DIMENSION, 128, MAX_GATEWAY_IMAGE_DIMENSION),
        max_request_bytes=_int_env(values, "HUB_ASSISTANT_VISION_MAX_REQUEST_BYTES", MAX_GATEWAY_MULTIMODAL_INPUT_BYTES, max_request_floor, MAX_GATEWAY_MULTIMODAL_INPUT_BYTES),
    )


def assistant_model_supports_vision(model: object) -> bool:
    normalized = str(model or "").strip().lower()
    if "/" in normalized:
        normalized = normalized.rsplit("/", 1)[-1]
    return normalized in _VISION_CAPABLE_MODELS


def assistant_max_output_tokens(environ: Mapping[str, str] | None = None) -> int:
    values = os.environ if environ is None else environ
    try:
        parsed = int(str(values.get("HUB_ASSISTANT_MAX_OUTPUT_TOKENS", str(_DEFAULT_MAX_OUTPUT_TOKENS)) or ""))
    except (TypeError, ValueError):
        parsed = _DEFAULT_MAX_OUTPUT_TOKENS
    return max(1, min(MAX_GATEWAY_OUTPUT_TOKENS, parsed))


def _valid_model_id(value: object) -> str:
    normalized = str(value or "").strip()
    if (
        not normalized
        or len(normalized) > 200
        or any(unicodedata.category(character).startswith("C") for character in normalized)
    ):
        return ""
    return normalized


def assistant_upstream_base_url(environ: Mapping[str, str] | None = None) -> str:
    """Assistant-scoped upstream base URL, normalized like every shared/llm base."""
    values = os.environ if environ is None else environ
    raw = str(values.get(ASSISTANT_UPSTREAM_BASE_URL_ENV, "") or "").strip()
    if not raw:
        return DEFAULT_ASSISTANT_UPSTREAM_BASE_URL
    return normalize_openrouter_base_url(raw)


def assistant_upstream_is_opencode(environ: Mapping[str, str] | None = None) -> bool:
    return urlparse(assistant_upstream_base_url(environ)).hostname == "opencode.ai"


def resolve_assistant_models(environ: Mapping[str, str] | None = None) -> dict[str, str]:
    values = os.environ if environ is None else environ
    opencode_upstream = assistant_upstream_is_opencode(environ)
    resolved: dict[str, str] = {}
    for alias in ASSISTANT_MODEL_ALIASES:
        override = _valid_model_id(values.get(ASSISTANT_ALIAS_ENV[alias], ""))
        if override:
            model = override
        elif opencode_upstream:
            # On the OpenCode Go upstream the legacy RouterAI chain
            # (resolve_model -> ROUTERAI_MODEL) is meaningless: those provider-prefixed
            # ids do not exist in the Go catalog. Default every alias to the Go id.
            model = OPENCODE_GO_DEFAULT_MODEL
        else:
            model = _valid_model_id(resolve_model(ASSISTANT_ALIAS_PURPOSES[alias]))
        if model:
            resolved[alias] = model
    return resolved


def build_assistant_profile(environ: Mapping[str, str] | None = None) -> dict[str, object]:
    resolved = resolve_assistant_models(environ)
    max_output_tokens = assistant_max_output_tokens(environ)
    vision_policy = assistant_vision_policy(environ)
    names = {
        "auto": "HUB Assistant",
        "fast": "HUB Assistant Fast",
        "reasoning": "HUB Assistant Reasoning",
        "vision": "HUB Assistant Vision",
    }
    models = [
        {
            "id": alias,
            "name": names[alias],
            "tool_call": True,
            "attachment": vision_policy.enabled and assistant_model_supports_vision(resolved[alias]),
            "context_window": None,
            "max_output_tokens": max_output_tokens,
        }
        for alias in ASSISTANT_MODEL_ALIASES
        if alias in resolved
    ]
    return {
        "version": 1,
        "provider_id": "hub",
        "default_model": "auto",
        "models": models,
        "limits": {
            "max_request_bytes": vision_policy.max_request_bytes if any(item["attachment"] for item in models) else MAX_GATEWAY_INPUT_BYTES,
            "grant_ttl_seconds": grant_ttl_seconds(environ),
        },
        "web": assistant_web_profile(environ),
    }
