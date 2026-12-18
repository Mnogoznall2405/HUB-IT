"""Two concurrent retries and the cost of writing 203 synthetic recipients on disposable PG."""
import json
import secrets
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

import psycopg
from sqlalchemy import URL, and_, create_engine, event, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import group_ab as kit
from route_evidence import pct


def read_states(engine):
    from backend.chat.models import ChatConversation, ChatConversationUserState as State, ChatMember

    room = str(uuid4())
    ids = list(range(1, 205))
    with Session(engine) as session, session.begin():
        session.add(ChatConversation(id=room, title="Fixture", kind="group", created_by_user_id=1))
        session.flush()
        for uid in ids:
            session.add(ChatMember(conversation_id=room, user_id=uid, member_role="member"))
            if uid != 204:
                session.add(State(conversation_id=room, user_id=uid, is_archived=uid == 3, is_muted=uid == 2))
    results = {"orm": [], "columns": []}
    for name in ("orm", "columns", "columns", "orm"):
        fields = (State,) if name == "orm" else (State.is_muted, State.muted_until, State.is_archived)
        query = (select(ChatMember.user_id, *fields)
                 .outerjoin(State, and_(State.conversation_id == ChatMember.conversation_id,
                                        State.user_id == ChatMember.user_id))
                 .where(ChatMember.conversation_id == room, ChatMember.left_at.is_(None),
                        ChatMember.user_id.in_(ids)))
        for i in range(52):
            started = time.perf_counter()
            with Session(engine, expire_on_commit=False) as session, session.begin():
                states = {r[0]: r[1] if name == "orm" else r for r in session.execute(query)}
            if i >= 2:
                results[name].append(1000 * (time.perf_counter() - started))
            assert len(states) == 204
            assert [u for u, state in states.items() if getattr(state, "is_archived", False)] == [3]
            assert [u for u, state in states.items() if getattr(state, "is_muted", False)] == [2]
    return {name: pct(values) for name, values in results.items()}


def exercise(engine):
    from backend.chat.models import ChatPushOutbox
    from backend.chat.notification_dispatcher import ChatNotificationDispatcher

    dispatch = ChatNotificationDispatcher(hub_service=None, push_service=None)
    room = str(uuid4())
    now = datetime.now(timezone.utc)
    jobs = [dict(recipient_user_id=i, title=f"title {i}", body=f"body {i}", is_mention=i == 3)
            for i in range(1, 204)]
    jobs += [dict(recipient_user_id=3, body="ignored"), dict(recipient_user_id=0, body="invalid")]
    barrier = threading.Barrier(2, timeout=10)
    participants = set()
    racing = False

    @event.listens_for(engine, "before_cursor_execute")
    def synchronize(conn, cursor, statement, parameters, context, executemany):
        # Both legacy writers have checked for existing jobs before either can insert.
        if racing and "INSERT INTO" in statement and not conn.info.get("met"):
            conn.info["met"] = True
            participants.add(threading.get_ident())
            barrier.wait()

    def write(mid, batch=jobs):
        with Session(engine) as session, session.begin():
            return dispatch.upsert_push_outbox_jobs_batch(
                session=session, conversation_id=room, message_id=mid, jobs=batch, channel="chat", now=now,
            )

    timings = []
    for i in range(44):
        mid = str(uuid4())
        start = time.perf_counter()
        created = write(mid)
        assert created == 203, f"Expected 203 inserted jobs, dispatcher reported {created}"
        if i >= 4:
            timings.append((time.perf_counter() - start) * 1000)
    racing = True
    mid = str(uuid4())
    with ThreadPoolExecutor(max_workers=2) as pool:
        attempts = [pool.submit(write, mid) for _ in range(2)]
        counts = []
        for task in attempts:
            try:
                counts.append(task.result())
            except IntegrityError:
                counts.append(-1)
    racing = False
    assert write(mid, [dict(recipient_user_id=3, title="late", body="must not replace")]) == 0
    with Session(engine) as session:
        rows = session.execute(select(
            ChatPushOutbox.recipient_user_id, ChatPushOutbox.title, ChatPushOutbox.body,
            ChatPushOutbox.is_mention, ChatPushOutbox.status, ChatPushOutbox.attempt_count,
        ).where(ChatPushOutbox.message_id == mid).order_by(ChatPushOutbox.recipient_user_id)).all()
    assert len(participants) == 2 and not barrier.broken
    assert rows == [(i, f"title {i}", f"body {i}", i == 3, "queued", 0) for i in range(1, 204)]
    plan = []
    with engine.begin() as conn:
        for line, in conn.exec_driver_sql(
            "EXPLAIN SELECT recipient_user_id FROM chat.chat_push_outbox WHERE message_id=%s AND channel=%s",
            (mid, "chat"),
        ):
            if "Scan" in line:
                plan.append(line.strip().split("  (cost")[0])
    return dict(created=sorted(counts), rows=len(rows), write_ms=pct(timings), lookup_plan=plan)


def main():
    assert __debug__
    lab = Path(tempfile.mkdtemp(prefix="group-ab-replay-", dir=kit.REPO / ".codex_tmp"))
    print("Fixture:", lab, flush=True)
    kit.copy_sources(lab)
    sys.path.insert(0, str(lab / "WEB-itinvent"))
    with kit.cluster(lab) as (url, pg):
        kit.setup_fixture(lab, url, secrets.token_hex(32))
        engine = create_engine(URL.create("postgresql+psycopg"), creator=lambda: psycopg.connect(**pg, dbname=kit.DB))
        try:
            with engine.connect() as conn:
                assert Path(conn.exec_driver_sql("SHOW data_directory").scalar_one()).resolve() == lab / "pgdata"
                assert conn.exec_driver_sql("SELECT to_regclass('chat.chat_push_outbox') IS NOT NULL").scalar_one()
            result = exercise(engine)
            result["read_ms"] = read_states(engine)
        finally:
            engine.dispose()
    assert not (lab / "pgdata/postmaster.pid").exists()
    print("Stopped", json.dumps(result))
    assert result["created"] == [0, 203], "concurrent replay raised an integrity error"


if __name__ == "__main__":
    main()
