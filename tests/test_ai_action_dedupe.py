"""Idempotent draft creation for pending action cards (MCP ACT contract blocker 3).

A timeout/retry of the same draft tool call must return the surviving card instead of
inserting a duplicate; terminal states free the key so the action can be drafted again.
The database backstop is a partial unique index over live statuses.
"""
from __future__ import annotations

import json
import runpy
from contextlib import contextmanager
from pathlib import Path

import pytest
import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

pytestmark = pytest.mark.integration

ROOT = Path(__file__).resolve().parents[1]
REVISION = ROOT / "WEB-itinvent" / "backend" / "alembic" / "versions" / "20261210_0191_ai_pending_action_dedupe.py"


def test_migration_adds_dedupe_key_and_partial_unique_index():
    namespace = runpy.run_path(str(REVISION))
    engine = sa.create_engine("sqlite+pysqlite:///:memory:", future=True)
    with engine.begin() as connection:
        connection.exec_driver_sql(
            "CREATE TABLE ai_pending_actions ("
            "id VARCHAR(64) PRIMARY KEY, action_type VARCHAR(64) NOT NULL, "
            "status VARCHAR(24) NOT NULL, conversation_id VARCHAR(36) NOT NULL, "
            "run_id VARCHAR(64) NOT NULL, requester_user_id INTEGER NOT NULL, "
            "expires_at DATETIME NOT NULL)"
        )
        operations = Operations(MigrationContext.configure(connection))
        for name in ("upgrade", "downgrade"):
            namespace[name].__globals__["op"] = operations
            namespace[name].__globals__["_scope"] = lambda: "app"

        namespace["upgrade"]()
        inspector = sa.inspect(connection)
        assert "dedupe_key" in {item["name"] for item in inspector.get_columns("ai_pending_actions")}
        indexes = {item["name"]: item for item in inspector.get_indexes("ai_pending_actions")}
        assert "uq_app_ai_pending_actions_dedupe_active" in indexes
        assert indexes["uq_app_ai_pending_actions_dedupe_active"]["unique"]

        # The partial index must reject duplicates of live rows and ignore terminal ones.
        connection.exec_driver_sql(
            "INSERT INTO ai_pending_actions (id, action_type, status, conversation_id, run_id, "
            "requester_user_id, expires_at, dedupe_key) "
            "VALUES ('a1', 'itinvent.transfer', 'pending', 'conv', 'run', 2, '2030-01-01 00:00:00', 'key')"
        )
        with pytest.raises(sa.exc.IntegrityError):
            connection.exec_driver_sql(
                "INSERT INTO ai_pending_actions (id, action_type, status, conversation_id, run_id, "
                "requester_user_id, expires_at, dedupe_key) "
                "VALUES ('a2', 'itinvent.transfer', 'pending', 'conv', 'run', 2, '2030-01-01 00:00:00', 'key')"
            )
        connection.exec_driver_sql(
            "INSERT INTO ai_pending_actions (id, action_type, status, conversation_id, run_id, "
            "requester_user_id, expires_at, dedupe_key) "
            "VALUES ('a3', 'itinvent.transfer', 'cancelled', 'conv', 'run', 2, '2030-01-01 00:00:00', 'key')"
        )

        namespace["downgrade"]()
        inspector = sa.inspect(connection)
        assert "dedupe_key" not in {item["name"] for item in inspector.get_columns("ai_pending_actions")}
        assert "uq_app_ai_pending_actions_dedupe_active" not in {
            item["name"] for item in inspector.get_indexes("ai_pending_actions")
        }


def test_migration_skips_chat_scope():
    namespace = runpy.run_path(str(REVISION))
    engine = sa.create_engine("sqlite+pysqlite:///:memory:", future=True)
    with engine.begin() as connection:
        operations = Operations(MigrationContext.configure(connection))
        namespace["upgrade"].__globals__["op"] = operations
        namespace["upgrade"].__globals__["_scope"] = lambda: "chat"
        namespace["upgrade"]()


@pytest.fixture
def database(prebuilt_app_db, monkeypatch):
    engine = create_engine(
        f"sqlite:///{prebuilt_app_db.as_posix()}",
        execution_options={"schema_translate_map": {"app": None, "system": None}},
    )

    @contextmanager
    def session():
        with Session(engine) as db:
            with db.begin():
                yield db

    from backend.ai_chat import action_cards

    monkeypatch.setattr(action_cards, "app_session", session)
    yield session
    engine.dispose()


def _create(database, *, payload, action_type="itinvent.transfer", conversation_id="conv-1",
            database_id="ITINVENT", run_id="run-1"):
    from backend.ai_chat import action_cards

    return action_cards.create_pending_action(
        action_type=action_type,
        conversation_id=conversation_id,
        run_id=run_id,
        requester_user_id=2,
        database_id=database_id,
        payload=payload,
        preview={"title": "t"},
    )


def _rows(database):
    from types import SimpleNamespace

    from backend.appdb.models import AppAiPendingAction

    with database() as db:
        rows = list(db.execute(select(AppAiPendingAction)).scalars())
        return [
            SimpleNamespace(id=row.id, status=row.status, dedupe_key=row.dedupe_key)
            for row in rows
        ]


def test_identical_retry_returns_existing_card_without_duplicate(database):
    payload = {"items": [{"inv_no": "101"}], "target_owner": "ivanov"}
    first = _create(database, payload=payload)
    assert "dedupe_replayed" not in first
    second = _create(database, payload=payload)
    assert second["id"] == first["id"]
    assert second["dedupe_replayed"] is True
    rows = _rows(database)
    assert len(rows) == 1
    assert rows[0].dedupe_key


def test_payload_key_ordering_does_not_defeat_dedupe(database):
    first = _create(database, payload={"a": 1, "b": {"x": 1, "y": 2}})
    second = _create(database, payload={"b": {"y": 2, "x": 1}, "a": 1})
    assert second["id"] == first["id"]
    assert len(_rows(database)) == 1


def test_distinct_payloads_create_distinct_drafts(database):
    first = _create(database, payload={"items": [{"inv_no": "101"}]})
    second = _create(database, payload={"items": [{"inv_no": "102"}]})
    assert second["id"] != first["id"]
    assert "dedupe_replayed" not in second
    assert len(_rows(database)) == 2


def test_distinct_action_type_or_database_creates_distinct_draft(database):
    payload = {"items": [{"inv_no": "101"}]}
    first = _create(database, payload=payload)
    other_type = _create(database, payload=payload, action_type="itinvent.status_change")
    other_db = _create(database, payload=payload, database_id="MSK-ITINVENT")
    other_conversation = _create(database, payload=payload, conversation_id="conv-2")
    ids = {first["id"], other_type["id"], other_db["id"], other_conversation["id"]}
    assert len(ids) == 4
    assert len(_rows(database)) == 4


def test_cancel_frees_the_key_for_a_new_draft(database):
    from backend.ai_chat import action_cards
    from backend.appdb.models import AppAiPendingAction

    payload = {"items": [{"inv_no": "101"}]}
    first = _create(database, payload=payload)
    with database() as db:
        row = db.get(AppAiPendingAction, first["id"])
        row.status = "cancelled"
    second = _create(database, payload=payload)
    assert second["id"] != first["id"]
    assert "dedupe_replayed" not in second
    assert len(_rows(database)) == 2


def test_expired_collision_is_reaped_and_key_is_freed(database):
    from datetime import datetime, timezone

    from backend.appdb.models import AppAiPendingAction

    payload = {"items": [{"inv_no": "101"}]}
    first = _create(database, payload=payload)
    with database() as db:
        row = db.get(AppAiPendingAction, first["id"])
        row.expires_at = datetime(2020, 1, 1, tzinfo=timezone.utc)
    second = _create(database, payload=payload)
    assert second["id"] != first["id"]
    assert "dedupe_replayed" not in second
    rows = {row.id: row for row in _rows(database)}
    assert rows[first["id"]].status == "expired"
    assert rows[second["id"]].status == "pending"


def test_executing_collision_is_replayed_not_duplicated(database):
    from backend.appdb.models import AppAiPendingAction

    payload = {"items": [{"inv_no": "101"}]}
    first = _create(database, payload=payload)
    with database() as db:
        row = db.get(AppAiPendingAction, first["id"])
        row.status = "executing"
    second = _create(database, payload=payload)
    assert second["id"] == first["id"]
    assert second["dedupe_replayed"] is True
    assert len(_rows(database)) == 1


def test_confirmed_action_can_be_drafted_again(database):
    from backend.appdb.models import AppAiPendingAction

    payload = {"items": [{"inv_no": "101"}]}
    first = _create(database, payload=payload)
    with database() as db:
        row = db.get(AppAiPendingAction, first["id"])
        row.status = "confirmed"
    second = _create(database, payload=payload)
    assert second["id"] != first["id"]
    assert len(_rows(database)) == 2
