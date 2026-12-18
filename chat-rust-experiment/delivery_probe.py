"""Exercise the unpatched Python cursor path under concurrent delivery on disposable PG."""
import json
import os
import secrets
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from threading import Barrier

import psycopg
from sqlalchemy import create_engine, event
from sqlalchemy.orm import Session

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fast_matrix as f


def exercise(c, engine, room, ids):
    from backend.chat.chat_delivery_state import apply_message_delivery_state_after_commit

    barrier = Barrier(4)
    first = f.kit.FIRST
    participants = list(range(first, first + 200))
    plans = {}

    @event.listens_for(engine, "before_cursor_execute")
    def capture_plan(conn, cursor, statement, parameters, context, many):
        if statement.startswith("UPDATE chat.chat_conversation_user_state SET last_read_message_id") and not plans:
            # The cursor UPDATE is executed only by the real worker, never by EXPLAIN.
            cursor.execute("EXPLAIN (FORMAT JSON) " + statement, parameters)
            def compact(node):
                return {k: node[k] for k in ("Node Type", "Relation Name", "Index Name") if k in node} | {
                    "children": [compact(child) for child in node.get("Plans", [])]}
            plans["advance"] = compact(cursor.fetchone()[0][0]["Plan"])

    def apply(seq):
        with Session(engine, autoflush=False) as session, session.begin():
            session.connection()
            barrier.wait(timeout=15)
            return apply_message_delivery_state_after_commit(
                session=session, conversation_id=room, message_id=ids[seq - 1],
                sender_user_id=first + int(seq % 2 == 0), member_user_ids=participants,
                conversation_seq=seq, seen_at=datetime.now(timezone.utc),
                mentioned_user_ids=[first] if seq == 4 else [],
            )

    with ThreadPoolExecutor(max_workers=4) as pool:
        with c.transaction():
            c.execute("SELECT pg_advisory_xact_lock(hashtextextended('hubit:delivery:' || %s::text,0))", (room,))
            tasks = [pool.submit(apply, seq) for seq in (4, 3, 1, 2)]
            deadline = time.monotonic() + 15
            while time.monotonic() < deadline:
                waiting, = c.execute("""SELECT count(*) FROM pg_locks
                    WHERE locktype='advisory' AND NOT granted AND database=(
                    SELECT oid FROM pg_database WHERE datname=current_database())""").fetchone()
                if waiting == 4:
                    break
                time.sleep(.02)
            assert waiting == 4
            # Independent of the advisory lock held by this connection: no worker
            # has locked the conversation while waiting for its delivery turn.
            assert c.execute("""SELECT last_message_seq FROM chat.chat_conversations
                WHERE id=%s FOR NO KEY UPDATE NOWAIT""", (room,)).fetchone() == (4,)
        for task in tasks:
            assert task.result(timeout=20)["tip_seq"] == 4
    rows = c.execute("""SELECT user_id,last_read_seq,last_read_message_id,unread_count,unread_mention_count
        FROM chat.chat_conversation_user_state WHERE conversation_id=%s ORDER BY user_id""", (room,)).fetchall()
    expected = [(first, 3, ids[2], 1, 1), (first + 1, 4, ids[3], 0, 0)]
    expected.extend((uid, 0, None, 4, 0) for uid in participants[2:])
    assert rows == expected and plans
    return dict(waiters=waiting, conversation_available=True, matching_states=len(rows), plans=plans)


def main():
    kit = f.kit
    assert __debug__
    lab = Path(tempfile.mkdtemp(prefix="group-ab-cursor-", dir=f.a.TMP))
    kit.copy_sources(lab)
    with kit.cluster(lab) as (url, pg):
        env = kit.setup_fixture(lab, url, secrets.token_hex(32))
        os.environ.clear()
        os.environ.update(env)
        sys.path[:0] = [str(lab / "WEB-itinvent"), str(lab)]
        with psycopg.connect(**pg, dbname=kit.DB, autocommit=True) as c:
            assert c.execute("SELECT current_database(),host(inet_server_addr())").fetchone() == (kit.DB, "127.0.0.1")
            room = f.a.uid()
            kit.seed(c, [room], [200])
            ids = [f.a.uid() for _ in range(4)]
            with c.transaction():
                for seq, mid in enumerate(ids, 1):
                    c.execute("""INSERT INTO chat.chat_messages
                        (id,conversation_id,sender_user_id,kind,body_format,body,conversation_seq,created_at,is_deleted)
                        VALUES (%s,%s,%s,'text','plain','probe',%s,now(),false)""",
                        (mid, room, kit.FIRST + int(seq % 2 == 0), seq))
                c.execute("UPDATE chat.chat_conversations SET last_message_seq=4,last_message_id=%s WHERE id=%s",
                          (ids[-1], room))
            engine = create_engine(env["CHAT_DATABASE_URL"], pool_size=4, max_overflow=0, hide_parameters=True)
            try:
                result = exercise(c, engine, room, ids)
            finally:
                engine.dispose()
    assert not (lab / "pgdata/postmaster.pid").exists()
    result.update(cluster_stopped=True, source=f.sha(lab / "WEB-itinvent/backend/chat/chat_delivery_state.py"),
                  driver=f.sha(Path(__file__)))
    (lab / "probe.json").write_text(json.dumps(result, indent=2), encoding="ascii")
    print(lab / "probe.json")


if __name__ == "__main__":
    main()
