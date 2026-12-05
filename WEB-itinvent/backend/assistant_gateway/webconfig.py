"""Central configuration for assistant web research tools."""
from __future__ import annotations

import os
from typing import Mapping

from fastapi import HTTPException
from sqlalchemy.exc import SQLAlchemyError

from backend.appdb.db import AppDatabaseConfigurationError
from backend.services.app_settings_service import app_settings_service

EXA_API_KEY_ENV = "HUB_ASSISTANT_EXA_API_KEY"


def assistant_web_settings() -> dict:
    settings = app_settings_service.get_settings()
    value = settings.get("assistant_web")
    return dict(value) if isinstance(value, dict) else {}


def load_assistant_web_settings() -> dict:
    try:
        return assistant_web_settings()
    except (SQLAlchemyError, AppDatabaseConfigurationError) as exc:
        raise HTTPException(status_code=503, detail="Assistant web settings unavailable") from exc


def exa_api_key(environ: Mapping[str, str] | None = None) -> str:
    values = os.environ if environ is None else environ
    return str(values.get(EXA_API_KEY_ENV) or "").strip()


def assistant_web_profile(environ: Mapping[str, str] | None = None) -> dict[str, object]:
    settings = assistant_web_settings()
    enabled = bool(settings.get("enabled"))
    provider = str(settings.get("provider") or "exa")
    return {
        "enabled": enabled,
        "websearch_enabled": enabled,
        "webfetch_enabled": enabled and bool(settings.get("webfetch_enabled")),
        "audit_enabled": bool(settings.get("audit_enabled", True)),
        "provider": provider,
        "search_configured": provider == "exa" and bool(exa_api_key(environ)),
        "timeout_seconds": int(settings.get("timeout_seconds") or 25),
        "max_response_bytes": int(settings.get("max_response_bytes") or 256 * 1024),
        "per_user_hourly_limit": int(settings.get("per_user_hourly_limit") or 30),
        "blocked_host_suffixes": list(settings.get("blocked_host_suffixes") or []),
    }
