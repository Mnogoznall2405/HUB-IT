"""Shared utilities for the chat domain."""
from __future__ import annotations


def normalize_text(value: object, default: str = "") -> str:
    text = str(value or "").strip()
    return text or default


def truncate_text(value: object, limit: int = 160) -> str:
    text = normalize_text(value)
    return text if len(text) <= limit else f"{text[: max(0, limit - 3)].rstrip()}..."
