"""PostgreSQL engine helpers for voice_server (schema ``voice``)."""

from __future__ import annotations

import logging
import threading
from pathlib import Path
from typing import Any, Optional

from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import create_engine, inspect, text
from sqlalchemy.engine import Engine

from .migration_shape import VOICE_INDEX_CONTRACT, VOICE_REQUIRED_TABLES, validate_index

logger = logging.getLogger("voice-server")

VOICE_SCHEMA = "voice"
_engines: dict[tuple[str, str], Engine] = {}
_engines_lock = threading.Lock()
_expected_heads: set[str] | None = None


def normalize_database_url(database_url: str) -> str:
    url = str(database_url or "").strip()
    if url.startswith("postgresql://"):
        return "postgresql+psycopg://" + url[len("postgresql://"):]
    if url.startswith("postgres://"):
        return "postgresql+psycopg://" + url[len("postgres://"):]
    return url


def get_voice_engine(
    database_url: str,
    *,
    application_name: str = "itinvent-voice",
) -> Engine:
    resolved = normalize_database_url(database_url)
    if not resolved:
        raise ValueError("VOICE_DATABASE_URL is empty")

    application_name = str(application_name or "itinvent-voice")
    cache_key = (resolved, application_name)
    with _engines_lock:
        cached = _engines.get(cache_key)
        if cached is not None:
            return cached

        connect_args = {"application_name": application_name}
        if resolved.startswith("postgresql"):
            connect_args["options"] = f"-csearch_path={VOICE_SCHEMA},public"
        engine = create_engine(
            resolved,
            pool_pre_ping=True,
            pool_size=5,
            max_overflow=10,
            future=True,
            connect_args=connect_args,
        )
        # Validate connectivity, but do not issue DDL. Schema/table DDL is owned by
        # Alembic. Runtime create_all used current metadata to create final-shaped
        # tables before migrations, which made the migration chain fail on a fresh
        # database and hid schema drift in existing ones.
        with engine.connect():
            pass
        _engines[cache_key] = engine
    logger.info("Voice PostgreSQL engine ready (schema=%s)", VOICE_SCHEMA)
    return engine


def expected_voice_migration_heads() -> set[str]:
    """Read the head revision(s) from the checked-in voice Alembic scripts."""
    global _expected_heads
    if _expected_heads is not None:
        return set(_expected_heads)
    ini_path = Path(__file__).resolve().parent / "alembic.ini"
    script = ScriptDirectory.from_config(Config(str(ini_path)))
    _expected_heads = {str(head) for head in script.get_heads()}
    return set(_expected_heads)


def voice_schema_contract_ready(engine: Engine) -> bool:
    """Read-only probe for the tables and exact index contracts used by runtime."""
    try:
        inspector = inspect(engine)
        if any(not inspector.has_table(table, schema=VOICE_SCHEMA) for table in VOICE_REQUIRED_TABLES):
            return False
        for table, name, columns, unique in VOICE_INDEX_CONTRACT:
            validate_index(inspector, schema=VOICE_SCHEMA, table=table, name=name, columns=columns, unique=unique)
        return True
    except Exception:
        logger.info("Voice schema contract probe failed", exc_info=True)
        return False


def voice_migration_status(engine: Engine) -> dict[str, Any]:
    """Read-only migration/schema readiness status; never applies or stamps migrations."""
    expected = expected_voice_migration_heads()
    current: set[str] = set()
    version_table_present = False
    try:
        with engine.connect() as conn:
            rows = conn.execute(text(f"SELECT version_num FROM {VOICE_SCHEMA}.alembic_version")).fetchall()
            version_table_present = True
            current = {str(row[0]) for row in rows}
    except Exception:
        logger.info("Voice migration status unavailable", exc_info=True)
    migration_version_ready = version_table_present and current == expected
    schema_contract_ready = voice_schema_contract_ready(engine)
    return {
        "ready": migration_version_ready and schema_contract_ready,
        "migration_version_ready": migration_version_ready,
        "schema_contract_ready": schema_contract_ready,
        "version_table_present": version_table_present,
        "current": sorted(current),
        "expected": sorted(expected),
    }


def dispose_voice_engines() -> None:
    with _engines_lock:
        engines = list(_engines.values())
        _engines.clear()
    for engine in engines:
        try:
            engine.dispose()
        except Exception:
            pass
