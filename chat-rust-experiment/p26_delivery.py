"""P26: compare actual outbox counter writes and the independent-author WS workload."""
import argparse
import asyncio
import hashlib
import json
import os
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path

import psycopg


MODULE = Path("WEB-itinvent/backend/chat/chat_delivery_state.py")
CONTROL_SHA = "81f4be50c60112e047fd1bec21c0448701cf8fee6a6e51fa02378aeaeb52c3c0"
THREAD = MODULE.with_name("chat_thread_read_store.py")
THREAD_SHA = "520e50a01f5ca17427668446da7a5f8d65daf8ca9d43f3f6269376f0b69ef7cb"
NOTIFICATIONS = MODULE.with_name("chat_notification_orchestrator.py")
NOTIFICATIONS_SHA = "5a2736dd22633f25d4c6987f429517261c34d423196cc73a69533a2b28328245"
READ_SHA = "4657a9f88ba25c7753c626778f2275ec40427518e5ddf494391027da5bcd2a3f"
SHORT_SHA = "c8aaa6a38ff73a33aa322fab770046efdd9c53b75ed8addcdbd8cdff7e264641"
HERE = Path(__file__).resolve().parent


def measure(lab):
    from sqlalchemy import select, text
    from backend.chat.chat_delivery_state import apply_message_delivery_state_after_commit
    from backend.chat.db import chat_write_session
    from backend.chat.models import ChatConversationUserState as State

    room, first, width = json.loads((lab / "input.json").read_text())
    members = list(range(first, first + 1001))
    with chat_write_session() as session:
        assert Path(session.execute(text("SHOW data_directory")).scalar_one()).resolve() == lab / "pgdata"
        assert session.execute(text("SELECT current_database()")).scalar_one() == "hubit_chat_rust_test"
        assert session.execute(text("SELECT to_regclass('chat.chat_conversation_user_state') IS NOT NULL")).scalar_one()
    times = []
    for seq in range(1, 25):
        tip = ((seq - 1) // width + 1) * width
        if (seq - 1) % width == 0:
            with chat_write_session() as session:
                session.execute(text("UPDATE chat.chat_conversations SET last_message_seq=:tip WHERE id=:room"),
                                {"tip": tip, "room": room})
        start = time.perf_counter()
        with chat_write_session() as session:
            result = apply_message_delivery_state_after_commit(
                session=session, conversation_id=room, message_id=f"{room[:16]}-{seq}",
                sender_user_id=first, member_user_ids=members, conversation_seq=seq,
                seen_at=datetime.now(timezone.utc), mentioned_user_ids=[first + 1] if seq % 2 == 0 else [],
            )
        times.append(round(1000 * (time.perf_counter() - start), 3))
        assert result == {"recipients_updated": 1000, "tip_seq": tip}
        with chat_write_session() as session:
            rows = session.execute(select(State.user_id, State.unread_count, State.unread_mention_count,
                                          State.last_read_seq).where(State.conversation_id == room)).all()
            assert len(rows) == len(members) and {r[0] for r in rows} == set(members)
            for uid, unread, mentions, read_seq in rows:
                assert (unread, mentions, read_seq) == (
                    tip - seq if uid == first else tip, seq // 2 if uid == first + 1 else 0,
                    seq if uid == first else 0,
                )
    (lab / "delivery.json").write_text(json.dumps(times))


def totals(matrix, db):
    raw = matrix.sql_stats(db)
    return {op: [sum(v[i] for label, v in raw.values() if label == (op, "chat_conversation_user_state"))
                 for i in range(4)] for op in ("UPDATE", "SELECT")}


def delta(before, after):
    return {op: dict(zip(("calls", "ms", "rows", "wal_bytes"),
                         [round(b - a, 3) for a, b in zip(before[op], after[op], strict=True)]))
            for op in before}


def policy_plans(db):
    room, = db.execute("SELECT conversation_id FROM chat.chat_messages ORDER BY created_at DESC LIMIT 1").fetchone()
    ids = [uid for uid, in db.execute(
        "SELECT user_id FROM chat.chat_members WHERE conversation_id=%s AND left_at IS NULL", (room,)
    )]
    assert len(ids) == 1004
    plans = {}
    for label, columns in (("full", "*"), ("policy", "user_id, is_muted, muted_until, is_archived")):
        plan, = db.execute(
            "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT " + columns +
            " FROM chat.chat_conversation_user_state WHERE conversation_id=%s AND user_id IN (" +
            ",".join(["%s"] * len(ids)) + ")", (room, *ids)
        ).fetchone()
        root = plan[0]["Plan"]
        assert root["Actual Rows"] == 1004
        plans[label] = {k: root[k] for k in ("Node Type", "Plan Width", "Actual Rows", "Shared Hit Blocks",
                                            "Shared Read Blocks", "Actual Total Time")}
    return plans


def benchmark(lab, matrix, db, env, width):
    a = matrix.a
    room, = a.make_rooms(db, [1001])
    with db.transaction():
        db.execute("""INSERT INTO chat.chat_messages
            (id,conversation_id,sender_user_id,kind,body_format,body,conversation_seq,created_at,is_deleted)
            SELECT left(%s::text,16)||'-'||i,%s,%s,'text','plain','probe',i,now(),false
            FROM generate_series(1,24) i""", (room, room, a.FIRST))
        # Leave one missing row; the first delivery must materialize it.
        db.execute("""INSERT INTO chat.chat_conversation_user_state
            (conversation_id,user_id,last_read_seq,unread_count,unread_mention_count,
             is_pinned,is_muted,is_archived,updated_at)
            SELECT %s,%s+i,0,0,0,false,false,false,now() FROM generate_series(0,999) i""", (room, a.FIRST))
    (lab / "input.json").write_text(json.dumps([room, a.FIRST, width]))
    before = totals(matrix, db)
    with (lab / "delivery.log").open("ab") as log:
        subprocess.run([sys.executable, "-I", "-B", HERE / "lab_python.py", "delivery-probe"],
                       cwd=lab, env=env, stdout=log, stderr=log, check=True, timeout=90)
    values = json.loads((lab / "delivery.json").read_text())
    assert len(values) == 24
    return dict(width=width, ms=values, sql=delta(before, totals(matrix, db)))


def main():
    sys.path.insert(0, str(HERE))
    import p17_matrix as matrix

    parser = argparse.ArgumentParser()
    parser.add_argument("control", type=Path, nargs="?", help="P25 source copy under .codex_tmp")
    parser.add_argument("--socket", action="store_true")
    parser.add_argument("--split-readers", action="store_true", help="P27: fixed current code, compare one reader node with two.")
    parser.add_argument("--writer", action="store_true", help="P28: compare thread projections on a single reader node.")
    parser.add_argument("--pool", action="store_true", help="P29: profile Hub-only work on the writer.")
    parser.add_argument("--short", action="store_true", help="P29: short Hub reads on the original pool.")
    parser.add_argument("--reverse", action="store_true", help="Run P28 or P29 in BAAB order.")
    args = parser.parse_args()
    kit, a = matrix.kit, matrix.a
    tmp = (kit.REPO / ".codex_tmp").resolve()
    assert __debug__
    if args.short and not args.pool:
        parser.error("--short requires --pool")
    if args.reverse and not (args.writer or args.pool):
        parser.error("--reverse requires --writer or --pool")
    if args.writer and args.pool:
        parser.error("choose one writer experiment")
    if (args.writer or args.pool) and (not args.socket or args.split_readers):
        parser.error("writer experiments require --socket without --split-readers")
    stage, module, expected = "p26", MODULE, CONTROL_SHA
    if args.pool:
        stage, module, expected = "p29", NOTIFICATIONS, NOTIFICATIONS_SHA
    elif args.writer:
        stage, module, expected = "p28", THREAD, THREAD_SHA
    elif args.split_readers:
        stage = "p27"
    if args.split_readers:
        if args.control or not args.socket:
            parser.error("--split-readers requires --socket and no control directory")
        sources = dict.fromkeys("AB", (kit.REPO / MODULE).read_bytes())
    else:
        if not args.control:
            parser.error("missing control directory")
        control = (args.control / module).resolve()
        assert control.is_relative_to(tmp)
        sources = {"A": control.read_bytes(), "B": (kit.REPO / module).read_bytes()}
        if args.short and hashlib.sha256(sources["B"]).hexdigest() == READ_SHA:
            sources["B"] = sources["B"].replace(
                b"from backend.chat.db import chat_read_session, chat_session",
                b"from backend.chat.db import chat_session",
            ).replace(b"with chat_read_session() as read_session:", b"with chat_session() as read_session:")
        elif args.pool and not args.short and hashlib.sha256(sources["B"]).hexdigest() == SHORT_SHA:
            sources["B"] = sources["B"].replace(
                b"from backend.chat.db import chat_session",
                b"from backend.chat.db import chat_read_session, chat_session",
            ).replace(b"with chat_session() as read_session:", b"with chat_read_session() as read_session:")
    hashes = {key: hashlib.sha256(value).hexdigest() for key, value in sources.items()}
    if args.pool:
        assert hashes["B"] == (SHORT_SHA if args.short else READ_SHA)
    if not args.split_readers:
        assert hashes["A"] == expected and hashes["A"] != hashes["B"]
    assert shutil.disk_usage(tmp).free > 2 * 1024**3
    lab = Path(tempfile.mkdtemp(prefix=f"group-ab-capacity-{stage}-", dir=tmp))
    print(lab.name, flush=True)
    kit.copy_sources(lab)
    matrix.b.f.push.local_preferences(lab)
    key = secrets.token_hex(32)
    cases = []
    with kit.cluster(lab, statement_stats=True) as (url, pg):
        env = kit.setup_fixture(lab, url, key)
        with psycopg.connect(**pg, dbname=kit.DB, autocommit=True) as db:
            assert Path(db.execute("SHOW data_directory").fetchone()[0]).resolve() == lab / "pgdata"
            assert db.execute("SELECT to_regclass('chat.chat_conversations') IS NOT NULL").fetchone()[0]
            db.execute("CREATE EXTENSION pg_stat_statements")
            kit.seed(db, [a.uid()], [1004])
            for i, arm in enumerate("BAAB" if args.reverse else "ABBA"):
                assert shutil.disk_usage(tmp).free > 1536 * 1024**2
                (lab / module).write_bytes(sources[arm])
                if args.socket:
                    db.execute("""UPDATE app.sessions SET device_label='Chrome on Windows',
                        user_agent='Mozilla/5.0 (Windows NT 10.0) Chrome/132.0',ip_address='192.0.2.1',
                        idle_expires_at=now()+interval '30 minutes' WHERE user_id BETWEEN %s AND %s""",
                               (kit.FIRST, kit.FIRST + 1003))
                    before = totals(matrix, db)
                    split = args.split_readers and arm == "B"
                    case = asyncio.run(matrix.sample(lab, env, db, kit.tokens(key, 1004), 1000, 20, i,
                                                     True, independent=True, reader_probe="window",
                                                     split_readers=split, writer_probe=args.writer or args.pool,
                                                     pool_probe=args.pool))
                    if args.split_readers:
                        case["reader_nodes"] = 2 if split else 1
                    case["sql"] = delta(before, totals(matrix, db))
                    print(arm, case["ok"], case.get("percentiles"), case.get("sql"), flush=True)
                else:
                    case = dict(probes=[benchmark(lab, matrix, db, env, width) for width in (1, 4)])
                    print(arm, [(r["width"], r["sql"]["UPDATE"], matrix.b.f.pct(r["ms"]))
                                for r in case["probes"]], flush=True)
                cases.append(dict(arm=arm, **case))
                a.dump(lab / f"run-{i}.json", cases[-1])
            if args.pool:
                a.dump(lab / "policy_plans.json", policy_plans(db))
    assert not (lab / "pgdata/postmaster.pid").exists()
    a.dump(lab / f"{stage}.json", dict(stopped=True, cases=cases, sources=hashes))
    if not all(c.get("ok", True) for c in cases):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
