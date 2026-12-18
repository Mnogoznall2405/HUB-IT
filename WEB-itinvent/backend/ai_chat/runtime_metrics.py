"""Process-local AI run metrics readable without loading the AI worker."""

from __future__ import annotations

from typing import Any


last_run_duration_ms = 0.0
last_run_completed_at: str | None = None


def get_ai_chat_runtime_metrics() -> dict[str, Any]:
    return {
        "last_run_duration_ms": round(float(last_run_duration_ms or 0.0), 1),
        "last_run_completed_at": last_run_completed_at,
    }
