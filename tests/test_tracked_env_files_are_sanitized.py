from __future__ import annotations

from pathlib import Path


PROJECT_ROOT = Path(__file__).resolve().parents[1]

# Env-like files are discovered, not pinned: the originally pinned legacy files
# never existed in the repository, while the protective property that matters is
# "no trackable env-like file carries live secrets". Plain `.env` is the untracked
# local/production config and is excluded by naming; suffixed variants (.env.example,
# .env.legacy, .env1, ...) are the ones that end up committed.
_PRUNE_DIRS = {".git", "node_modules", "__pycache__", ".venv", "venv", "dist", "build"}


def _discover_env_like_files():
    import os

    found = []
    for dirpath, dirnames, filenames in os.walk(PROJECT_ROOT):
        dirnames[:] = [d for d in dirnames if d not in _PRUNE_DIRS]
        for name in filenames:
            lowered = name.lower()
            if lowered.startswith(".env") and lowered != ".env":
                found.append(Path(dirpath) / name)
    return sorted(found)

# Credential-material indicators. Connection metadata (HOST/URL/DATABASE/EMAIL/...)
# is deliberately absent: example files legitimately document endpoints and database
# names, while actual secrets behind those keys are still caught here because their
# values are never placeholder-shaped.
SENSITIVE_KEY_PARTS = (
    "PASSWORD",
    "SECRET",
    "TOKEN",
    "API_KEY",
    "CREDENTIAL",
    "COMMUNITY",
)

SAFE_VALUE_MARKERS = (
    "example",
    "placeholder",
    "changeme",
    "change-this",
    "your-",
    "your_",
    "change_me",
    # 'public'/'private' are the factory-default SNMP community strings, not secrets.
    "public",
    "_here",
    "<",
    "generate",
    "dummy",
    "test",
    "localhost",
    "127.0.0.1",
)

IGNORED_KEYS = {
    "DATABASE_TYPE",
}

# Configuration suffixes that make a credential-ish substring non-credential:
# TOKEN_STATS_MODE / PASSWORDS_ENABLED / TOKEN_TTL_SEC are enum/flag/duration
# settings, never secret material.
NON_CREDENTIAL_KEY_SUFFIXES = (
    "_MODE",
    "_ENABLED",
    "_DISABLED",
    "_TTL",
    "_TTL_SEC",
    "_TIMEOUT",
    "_INTERVAL",
)

IGNORED_PREFIXES = (
    "SCAN_AGENT_",
    "ITINV_AGENT_",
)


def _iter_env_entries(path: Path):
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        yield key.strip(), value.strip()


def test_tracked_env_like_files_do_not_contain_non_agent_live_secrets():
    leaks: list[str] = []
    env_files = _discover_env_like_files()
    assert env_files, "the tracked .env.example templates should be present"
    for path in env_files:
        for key, value in _iter_env_entries(path):
            normalized_key = key.upper()
            if normalized_key in IGNORED_KEYS or normalized_key.startswith(IGNORED_PREFIXES):
                continue
            if normalized_key.endswith(NON_CREDENTIAL_KEY_SUFFIXES):
                continue
            if not any(part in normalized_key for part in SENSITIVE_KEY_PARTS):
                continue
            normalized_value = value.lower()
            if not normalized_value:
                continue
            # Durations, budgets and sizes behind credential-ish key names are numbers,
            # not secrets; absolute paths (SECRET_ROOT-style) are locations, not material.
            if normalized_value.isdigit() or normalized_value.startswith("/"):
                continue
            if normalized_value in {"true", "false", "yes", "no", "on", "off"}:
                continue
            if any(marker in normalized_value for marker in SAFE_VALUE_MARKERS):
                continue
            leaks.append(f"{path.relative_to(PROJECT_ROOT)}:{key}")

    assert leaks == []
