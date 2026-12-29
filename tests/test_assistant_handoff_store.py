"""The server-only handoff queue has no HTTP surface. Exercise its DB boundary."""
from __future__ import annotations

import json
import runpy
import threading
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from functools import partial
from pathlib import Path

import pytest
import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations

from backend.appdb.db import app_session, get_app_engine
from backend.assistant_gateway import grants, handoff_store, history


SESSION = "ses_" + "a" * 26
OTHER = "ses_" + "b" * 26


@pytest.fixture
def queue(prebuilt_app_db, monkeypatch):
    url = f"sqlite:///{prebuilt_app_db.as_posix()}"
    monkeypatch.setattr(history, "app_session", partial(app_session, url))
    native, _ = grants.issue_assistant_grant(user_id=42, session_id="test-login", environ={})
    verified = grants.verify_assistant_grant(native)
    claims = grants.verify_assistant_grant(grants.shared_action_grant(verified))
    clock = [claims.issued_at * 1000]
    monkeypatch.setattr(history, "_now_ms", lambda: clock[0])
    return claims, clock, url


def _save(claims, *, session=SESSION, input_id="msg_a", user_id=42, position=1, **fields):
    binding = handoff_store.binding_values(claims, session, input_id)
    binding.update(fields)
    with history.app_session() as db:
        db.add(history.T(user_id=user_id, session_id=session, input_id=input_id, position=position,
                         prompt="Сверь", created_ms=history._now_ms(), **binding))


def test_handoff_single_claim_across_reconnect_and_retry(queue):
    claims, clock, url = queue
    _save(claims)
    get_app_engine(url).dispose()
    clock[0] += 4999
    assert not handoff_store.due()
    clock[0] += 1
    barrier = threading.Barrier(4)

    def poll(_):
        barrier.wait(timeout=10)
        return handoff_store.due()

    with ThreadPoolExecutor(max_workers=4) as pool:
        results = [job for jobs in pool.map(poll, range(4)) for job in jobs]
    assert len(results) == 1
    uid, session, input_id, restored = results[0]
    assert (uid, session, input_id) == (42, SESSION, "msg_a")
    assert restored == claims
    with history.app_session() as db:
        row = db.get(history.T, (42, SESSION, "msg_a"))
        assert row.observed_until_ms is None
        row.observed_until_ms = clock[0] + 45_000
    handoff_store.mark_archived(42, SESSION, "msg_a")
    handoff_store.mark_archived(42, SESSION, "msg_a")
    with history.app_session() as db:
        raw = db.get(history.T, (42, SESSION, "msg_a")).server_binding_json
        assert raw.startswith("archived:{")
    clock[0] += 19999
    assert not handoff_store.due()
    clock[0] += 1
    assert handoff_store.due() == results
    with history.app_session() as db:
        row = db.get(history.T, (42, SESSION, "msg_a"))
        assert row.observed_until_ms == clock[0] + 25_000
    handoff_store.finish(77, SESSION, "msg_a")
    clock[0] += 20000
    assert handoff_store.due() == results
    handoff_store.finish(42, SESSION, "msg_a")
    handoff_store.finish(42, SESSION, "msg_a")
    clock[0] += 20000
    assert not handoff_store.due()
    with history.app_session() as db:
        row = db.get(history.T, (42, SESSION, "msg_a"))
        assert row.prompt == "Сверь" and row.next_check_ms is row.server_binding_json is row.observed_until_ms is None


def test_handoff_only_latest_or_earlier_completed_work(queue):
    claims, clock, _ = queue
    _save(claims)
    _save(claims, input_id="msg_b", position=2, completed_ms=clock[0], reply_id="msg_1", reply="Готово",
          work_state_json='{"steps":["docs_edit_xlsx"]}')
    _save(claims, input_id="msg_c", position=3, resume_card_id="blocked")
    _save(claims, session=OTHER, input_id="msg_d", completed_ms=clock[0], reply_id="msg_2", reply="Итог")
    clock[0] += 5000
    assert {job[2] for job in handoff_store.due()} == {"msg_b", "msg_c", "msg_d"}
    with history.app_session() as db:
        assert db.get(history.T, (42, SESSION, "msg_a")).server_binding_json is None
    clock[0] = claims.expires_at * 1000
    assert not handoff_store.due()
    with history.app_session() as db:
        assert all(r.server_binding_json is r.next_check_ms is None for r in db.scalars(sa.select(history.T)))


def test_handoff_bound_to_original_scope_owner_turn_and_expiry(queue):
    claims, clock, _ = queue
    for invalid in (None, replace(claims, shared_actions=False), replace(claims, shared_read_only=True),
                    replace(claims, binding_id="other"), replace(claims, expires_at=clock[0] // 1000)):
        values = handoff_store.binding_values(invalid, SESSION, "msg_a")
        assert values["next_check_ms"] is values["server_binding_json"] is values["observed_until_ms"] is None
    blob = handoff_store.binding_values(claims, SESSION, "msg_a")["server_binding_json"]
    assert grants.GRANT_PREFIX not in blob
    _save(claims, session=OTHER, server_binding_json=blob)
    _save(claims, user_id=77, server_binding_json=blob)
    _save(claims, user_id=88, server_binding_json="{")
    _save(claims, input_id="msg_b", server_binding_json=blob)
    changed = json.loads(blob)
    changed["exp"] += 30
    _save(claims, position=2, server_binding_json=json.dumps(changed))
    clock[0] += 5000
    assert not handoff_store.due()
    with history.app_session() as db:
        assert all(r.server_binding_json is r.next_check_ms is None for r in db.scalars(sa.select(history.T)))


def test_handoff_migration_preserves_transcript_and_partial_index():
    versions = Path(__file__).resolve().parents[1] / "WEB-itinvent/backend/alembic/versions"
    engine = sa.create_engine("sqlite:///:memory:")
    with engine.begin() as conn:
        def load(version):
            ns = runpy.run_path(str(next(versions.glob(version + "_*.py"))))
            ns["upgrade"].__globals__["op"] = Operations(MigrationContext.configure(conn))
            return ns

        load("20261224_0192")["upgrade"]()
        load("20261229_0194")["upgrade"]()
        old = sa.Table("assistant_turns", sa.MetaData(), autoload_with=conn)
        conn.execute(old.insert().values(user_id=42, session_id=SESSION, input_id="msg_a", position=1,
                                         created_ms=1, prompt="Сверь", work_state_json='{"steps":["read"]}'))
        revision = load("20261229_0195")
        revision["upgrade"]()
        revision["upgrade"]()
        table = sa.Table("assistant_turns", sa.MetaData(), autoload_with=conn)
        assert conn.execute(sa.select(
            table.c.next_check_ms, table.c.server_binding_json, table.c.observed_until_ms,
        )).one() == (None, None, None)
        index, = [i for i in sa.inspect(conn).get_indexes("assistant_turns") if i["column_names"] == ["next_check_ms"]]
        assert "IS NOT NULL" in str(index["dialect_options"]["sqlite_where"])
        revision["downgrade"]()
        revision["downgrade"]()
        assert {c["name"] for c in sa.inspect(conn).get_columns("assistant_turns")} == set(old.columns.keys())
        assert conn.scalar(sa.select(old.c.work_state_json)) == '{"steps":["read"]}'
    engine.dispose()


def test_assistant_migrations_preserve_deadlines_and_history(tmp_path):
    """The deployed 0193 belongs to task deadlines, including for a shared app/chat DB."""
    from alembic import command
    from backend.db_migrations import build_alembic_config

    url = f"sqlite:///{(tmp_path / 'assistant-release.db').as_posix()}"
    cfg = build_alembic_config(url)
    engine = sa.create_engine(url)
    try:
        # Seed only the predecessor in this empty, disposable database.
        command.stamp(cfg, "20261210_0191")
        command.upgrade(cfg, "20261229_0193")
        with engine.begin() as conn:
            conn.execute(sa.text(
                "INSERT INTO assistant_turns(user_id, session_id, input_id, position, created_ms, prompt) "
                "VALUES (42, :session, 'msg_1', 1, 10, :prompt)"
            ), {"session": SESSION, "prompt": "Проверь документ"})
            coverage = conn.scalar(sa.text("SELECT changed_at FROM hub_task_deadline_log WHERE id='coverage'"))
            assert coverage
            before = {c["name"] for c in sa.inspect(conn).get_columns("assistant_turns")}
        added = {"work_state_json", "resume_card_id", "server_binding_json", "next_check_ms",
                 "observed_until_ms", "server_status", "stop_requested_ms"}
        assert before.isdisjoint(added)
        command.upgrade(cfg, "20261229_0196")
        with engine.begin() as conn:
            turns = sa.Table("assistant_turns", sa.MetaData(), autoload_with=conn)
            assert set(turns.c.keys()) == before | added
            row = conn.execute(sa.select(turns)).mappings().one()
            assert all(row[field] is None for field in added)
            conn.execute(turns.update().values(server_status="running", next_check_ms=50, work_state_json="{}"))
        command.downgrade(cfg, "20261229_0193")
        with engine.connect() as conn:
            assert {c["name"] for c in sa.inspect(conn).get_columns("assistant_turns")} == before
            assert conn.scalar(sa.text("SELECT prompt FROM assistant_turns")) == "Проверь документ"
            assert conn.scalar(sa.text("SELECT changed_at FROM hub_task_deadline_log WHERE id='coverage'")) == coverage
        command.upgrade(cfg, "20261229_0196")
        with engine.connect() as conn:
            assert conn.execute(sa.text("SELECT prompt, server_status FROM assistant_turns")).one() == (
                "Проверь документ", None,
            )
    finally:
        engine.dispose()
