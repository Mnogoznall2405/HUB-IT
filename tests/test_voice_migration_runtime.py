"""Voice migration/runtime DDL ownership proof against disposable local PostgreSQL.

These tests are intentionally skipped unless VOICE_TEST_DATABASE_URL points at a
local PostgreSQL admin-capable database (usually the postgres maintenance DB).
They create and drop unique disposable databases; production/shared databases are
never touched.
"""
from __future__ import annotations

import os
import subprocess
import sys
import uuid
from pathlib import Path
from urllib.parse import urlparse, urlunparse

import psycopg
import pytest
import sqlalchemy as sa

from voice_server.db import dispose_voice_engines, get_voice_engine, voice_migration_status
from voice_server.models import Base

ROOT = Path(__file__).resolve().parents[1]
EXPECTED_TABLES = {
    "voice_jobs",
    "share_links",
    "voice_assignment_statuses",
    "label_projects",
    "glossary_terms",
    "alembic_version",
}


def _admin_url() -> str:
    url = str(os.getenv("VOICE_TEST_DATABASE_URL") or "").strip()
    if not url.startswith(("postgresql://", "postgresql+")):
        return ""
    if urlparse(url).hostname not in {"127.0.0.1", "localhost"}:
        return ""
    return url.replace("postgresql+psycopg://", "postgresql://", 1)


ADMIN_URL = _admin_url()
pytestmark = pytest.mark.skipif(
    not ADMIN_URL,
    reason="VOICE_TEST_DATABASE_URL is not configured for a local disposable PostgreSQL database",
)


def _database_url(name: str) -> str:
    parsed = urlparse(ADMIN_URL)
    return urlunparse(parsed._replace(path="/" + name, query="", fragment=""))


def _create_database() -> tuple[str, str]:
    name = "voicemig" + uuid.uuid4().hex[:10]
    with psycopg.connect(ADMIN_URL, autocommit=True) as conn:
        conn.execute(f'CREATE DATABASE "{name}"')
    return name, _database_url(name)


def _drop_database(name: str) -> None:
    with psycopg.connect(ADMIN_URL, autocommit=True) as conn:
        conn.execute(f'DROP DATABASE IF EXISTS "{name}"')


def _alembic_result(database_url: str, *args: str) -> subprocess.CompletedProcess:
    env = os.environ.copy()
    env["VOICE_DATABASE_URL"] = database_url
    return subprocess.run(
        [sys.executable, "-m", "alembic", "-c", "voice_server/alembic.ini", *args],
        cwd=ROOT,
        env=env,
        text=True,
        capture_output=True,
        timeout=120,
    )


def _alembic(database_url: str, *args: str) -> None:
    proc = _alembic_result(database_url, *args)
    assert proc.returncode == 0, proc.stdout + proc.stderr


def _tables(database_url: str) -> set[str]:
    engine = sa.create_engine(database_url.replace("postgresql://", "postgresql+psycopg://", 1))
    try:
        return set(sa.inspect(engine).get_table_names(schema="voice"))
    finally:
        engine.dispose()


def _schemas(database_url: str) -> set[str]:
    engine = sa.create_engine(database_url.replace("postgresql://", "postgresql+psycopg://", 1))
    try:
        with engine.connect() as conn:
            return {str(row[0]) for row in conn.execute(sa.text("SELECT schema_name FROM information_schema.schemata"))}
    finally:
        engine.dispose()


def _columns(database_url: str, table: str) -> set[str]:
    engine = sa.create_engine(database_url.replace("postgresql://", "postgresql+psycopg://", 1))
    try:
        return {str(item["name"]) for item in sa.inspect(engine).get_columns(table, schema="voice")}
    finally:
        engine.dispose()


def _indexes(database_url: str, table: str) -> set[str]:
    engine = sa.create_engine(database_url.replace("postgresql://", "postgresql+psycopg://", 1))
    try:
        return {str(item.get("name") or "") for item in sa.inspect(engine).get_indexes(table, schema="voice")}
    finally:
        engine.dispose()


def _column_default(database_url: str, table: str, column: str) -> str | None:
    engine = sa.create_engine(database_url.replace("postgresql://", "postgresql+psycopg://", 1))
    try:
        for item in sa.inspect(engine).get_columns(table, schema="voice"):
            if item.get("name") == column:
                return item.get("default")
        return None
    finally:
        engine.dispose()


def _assert_final_shape(database_url: str) -> None:
    assert {"archive_path", "archive_at"} <= _columns(database_url, "voice_jobs")
    assert {"item_key", "task_id"} <= _columns(database_url, "voice_assignment_statuses")
    assert "ix_voice_jobs_archive_at" in _indexes(database_url, "voice_jobs")
    assert "uq_voice_assignment_statuses_base_key" in _indexes(database_url, "voice_assignment_statuses")
    assert "uq_glossary_terms_term_key" in _indexes(database_url, "glossary_terms")


def test_voice_fresh_migration_upgrade_downgrade_reupgrade():
    name, url = _create_database()
    try:
        _alembic(url, "upgrade", "head")
        assert EXPECTED_TABLES <= _tables(url)
        _assert_final_shape(url)
        _alembic(url, "downgrade", "base")
        assert not (_tables(url) - {"alembic_version"})
        _alembic(url, "upgrade", "head")
        assert EXPECTED_TABLES <= _tables(url)
    finally:
        _drop_database(name)


def test_voice_runtime_engine_does_not_create_table_ddl():
    name, url = _create_database()
    try:
        engine = get_voice_engine(url, application_name="voice-migration-test")
        assert "voice" not in _schemas(url)
        assert "voice_jobs" not in _tables(url)
        assert voice_migration_status(engine)["ready"] is False
        engine.dispose()
        dispose_voice_engines()
        _alembic(url, "upgrade", "head")
        assert EXPECTED_TABLES <= _tables(url)
        _assert_final_shape(url)
        assert voice_migration_status(get_voice_engine(url))["ready"] is True
    finally:
        dispose_voice_engines()
        _drop_database(name)


def test_voice_legacy_runtime_bootstrapped_schema_can_be_migrated():
    name, url = _create_database()
    try:
        engine = sa.create_engine(
            url.replace("postgresql://", "postgresql+psycopg://", 1),
            connect_args={"options": "-csearch_path=voice,public"},
        )
        with engine.connect() as conn:
            conn.execute(sa.text("CREATE SCHEMA IF NOT EXISTS voice"))
            conn.commit()
            Base.metadata.create_all(bind=conn)
            conn.commit()
        engine.dispose()

        _alembic(url, "upgrade", "head")
        assert EXPECTED_TABLES <= _tables(url)
        _assert_final_shape(url)
    finally:
        _drop_database(name)


def test_voice_partial_legacy_schema_fails_closed_instead_of_being_stamped():
    name, url = _create_database()
    try:
        engine = sa.create_engine(url.replace("postgresql://", "postgresql+psycopg://", 1))
        with engine.begin() as conn:
            conn.execute(sa.text("CREATE SCHEMA voice"))
            conn.execute(sa.text("CREATE TABLE voice.voice_jobs (id VARCHAR(36) PRIMARY KEY)"))
        engine.dispose()

        proc = _alembic_result(url, "upgrade", "head")
        assert proc.returncode != 0
        assert "predates the migration baseline" in proc.stderr
        assert "alembic_version" not in _tables(url)
    finally:
        _drop_database(name)



def test_voice_stamped_0001_final_bootstrap_can_be_adopted():
    name, url = _create_database()
    try:
        engine = sa.create_engine(
            url.replace("postgresql://", "postgresql+psycopg://", 1),
            connect_args={"options": "-csearch_path=voice,public"},
        )
        with engine.begin() as conn:
            conn.execute(sa.text("CREATE SCHEMA voice"))
            Base.metadata.create_all(bind=conn)
            conn.execute(sa.text(
                "ALTER INDEX voice.ix_voice_jobs_base_filename "
                "RENAME TO ix_voice_voice_jobs_base_filename"
            ))
        engine.dispose()

        _alembic(url, "stamp", "20260926_0001")
        _alembic(url, "upgrade", "head")
        assert EXPECTED_TABLES <= _tables(url)
        _assert_final_shape(url)
        assert "ix_voice_voice_jobs_base_filename" not in _indexes(url, "voice_jobs")
    finally:
        _drop_database(name)


def test_voice_wrong_column_type_fails_closed_at_integrity_gate():
    name, url = _create_database()
    try:
        engine = sa.create_engine(
            url.replace("postgresql://", "postgresql+psycopg://", 1),
            connect_args={"options": "-csearch_path=voice,public"},
        )
        with engine.begin() as conn:
            conn.execute(sa.text("CREATE SCHEMA voice"))
            Base.metadata.create_all(bind=conn)
            conn.execute(sa.text("ALTER TABLE voice.voice_jobs ALTER COLUMN id TYPE INTEGER USING NULL::INTEGER"))
        engine.dispose()

        proc = _alembic_result(url, "upgrade", "head")
        assert proc.returncode != 0
        assert "column id type INTEGER" in proc.stderr
    finally:
        _drop_database(name)


def test_voice_wrong_unique_index_fails_closed_at_integrity_gate():
    name, url = _create_database()
    try:
        engine = sa.create_engine(
            url.replace("postgresql://", "postgresql+psycopg://", 1),
            connect_args={"options": "-csearch_path=voice,public"},
        )
        with engine.begin() as conn:
            conn.execute(sa.text("CREATE SCHEMA voice"))
            Base.metadata.create_all(bind=conn)
            conn.execute(sa.text("DROP INDEX voice.uq_voice_assignment_statuses_base_key"))
            conn.execute(sa.text(
                "CREATE INDEX uq_voice_assignment_statuses_base_key "
                "ON voice.voice_assignment_statuses (base_filename, item_key)"
            ))
        engine.dispose()

        proc = _alembic_result(url, "upgrade", "head")
        assert proc.returncode != 0
        assert "Index mismatch" in proc.stderr
        assert "unique=False, expected True" in proc.stderr
    finally:
        _drop_database(name)



def test_voice_stamped_old_head_still_passes_through_integrity_gate():
    name, url = _create_database()
    try:
        engine = sa.create_engine(
            url.replace("postgresql://", "postgresql+psycopg://", 1),
            connect_args={"options": "-csearch_path=voice,public"},
        )
        with engine.begin() as conn:
            conn.execute(sa.text("CREATE SCHEMA voice"))
            Base.metadata.create_all(bind=conn)
            conn.execute(sa.text("DROP INDEX voice.ix_voice_jobs_archive_at"))
            conn.execute(sa.text("ALTER TABLE voice.voice_assignment_statuses ALTER COLUMN status DROP DEFAULT"))
        engine.dispose()

        _alembic(url, "stamp", "20261004_0007")
        _alembic(url, "upgrade", "head")
        assert EXPECTED_TABLES <= _tables(url)
        _assert_final_shape(url)
        assert _column_default(url, "voice_assignment_statuses", "status") == "'pending'::character varying"
    finally:
        _drop_database(name)
