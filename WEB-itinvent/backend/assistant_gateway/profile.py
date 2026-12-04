"""Model alias resolution and public assistant profile."""
from __future__ import annotations

import os
import unicodedata
from typing import Mapping

from shared.llm.models import resolve_model
from shared.llm.openai_gateway import MAX_GATEWAY_INPUT_BYTES, MAX_GATEWAY_OUTPUT_TOKENS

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
_DEFAULT_MAX_OUTPUT_TOKENS = 8000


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


def resolve_assistant_models(environ: Mapping[str, str] | None = None) -> dict[str, str]:
    values = os.environ if environ is None else environ
    resolved: dict[str, str] = {}
    for alias in ASSISTANT_MODEL_ALIASES:
        override = _valid_model_id(values.get(ASSISTANT_ALIAS_ENV[alias], ""))
        model = override or _valid_model_id(resolve_model(ASSISTANT_ALIAS_PURPOSES[alias]))
        if model:
            resolved[alias] = model
    return resolved


def build_assistant_profile(environ: Mapping[str, str] | None = None) -> dict[str, object]:
    resolved = resolve_assistant_models(environ)
    max_output_tokens = assistant_max_output_tokens(environ)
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
            "attachment": alias == "vision",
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
            "max_request_bytes": MAX_GATEWAY_INPUT_BYTES,
            "grant_ttl_seconds": grant_ttl_seconds(environ),
        },
        "web": assistant_web_profile(environ),
    }
