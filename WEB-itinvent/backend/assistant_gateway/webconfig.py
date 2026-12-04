"""Central configuration for assistant web research tools."""
from __future__ import annotations

import os
from typing import Mapping

from backend.services.app_settings_service import app_settings_service

EXA_API_KEY_ENV = "HUB_ASSISTANT_EXA_API_KEY"


def assistant_web_settings() -> dict:
    settings = app_settings_service.get_settings()
    value = settings.get("assistant_web")
    return dict(value) if isinstance(value, dict) else {}


def exa_api_key(environ: Mapping[str, str] | None = None) -> str:
    values = os.environ if environ is None else environ
    return str(values.get(EXA_API_KEY_ENV) or "").strip()


def assistant_web_profile(environ: Mapping[str, str] | None = None) -> dict[str, object]:
    settings = assistant_web_settings()
    enabled = bool(settings.get("enabled"))
    provider = str(settings.get("provider") or "exa")
    authenticated = bool(exa_api_key(environ))
    return {
        "enabled": enabled,
        "websearch_enabled": enabled,
        "webfetch_enabled": enabled and bool(settings.get("webfetch_enabled")),
        "audit_enabled": bool(settings.get("audit_enabled", True)),
        "provider": provider,
        # Exa Hosted MCP supports keyless search/fetch with provider-side free-rate limits.
        # An optional server-side key only selects the authenticated mode; absence of a key
        # must not disable the stock OpenCode search path after the administrator enabled it.
        "search_configured": provider == "exa",
        "search_mode": "authenticated" if authenticated else "free",
        "search_authenticated": authenticated,
        "timeout_seconds": int(settings.get("timeout_seconds") or 25),
        "max_response_bytes": int(settings.get("max_response_bytes") or 256 * 1024),
        "per_user_hourly_limit": int(settings.get("per_user_hourly_limit") or 30),
        "blocked_host_suffixes": list(settings.get("blocked_host_suffixes") or []),
    }
