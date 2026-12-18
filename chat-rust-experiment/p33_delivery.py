"""Keep P32 WS ordering fixed. Compare policy SQL or slot acquisition separately."""
import asyncio
import hashlib
import json
import secrets
import shutil
import sys
import tempfile
from pathlib import Path

import psycopg

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import p17_matrix as matrix
from p26_delivery import NOTIFICATIONS, SHORT_SHA
from p31_queues import COMMON, one_slot
from p33_plans import analyze, fill


def policy(src):
    assert hashlib.sha256(src).hexdigest() == SHORT_SHA
    text = src.decode().replace("from sqlalchemy import and_, func, or_, select",
                                "from sqlalchemy import Integer, and_, any_, func, literal, or_, select, true\n"
                                "from sqlalchemy.dialects.postgresql import ARRAY")
    left = text.index("            members = session.execute(")
    right = text.index("            states = {row.user_id: row for row in members}", left)
    body = """            state = ChatConversationUserState
            match = and_(state.conversation_id == ChatMember.conversation_id, state.user_id == ChatMember.user_id)
            fields = (state.is_muted, state.muted_until, state.is_archived)
            if session.get_bind().dialect.name == "postgresql":
                # New rooms can be absent from planner statistics. Probe the unique
                # (conversation_id, user_id) key instead of rescanning the room per member.
                policy = select(*fields).where(match).correlate(ChatMember).limit(1).lateral()
                query = select(ChatMember.user_id, policy).outerjoin(policy, true())
                audience = ChatMember.user_id == any_(literal(member_user_ids, ARRAY(Integer)))
            else:
                query = select(ChatMember.user_id, *fields).outerjoin(state, match)
                audience = ChatMember.user_id.in_(member_user_ids)
            members = session.execute(query.where(
                ChatMember.conversation_id == conversation_id, ChatMember.left_at.is_(None), audience,
            ))
"""
    return (text[:left] + body + text[right:]).encode()


def push_stats(db):
    # Read cumulative counters only, scoped to the two shapes of the push lookup.
    return db.execute("""SELECT coalesce(sum(calls),0)::bigint,coalesce(sum(total_exec_time),0)
        FROM pg_stat_statements WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database())
        AND toplevel AND query LIKE 'SELECT chat.chat_members.user_id%%'
        AND query LIKE '%%LEFT OUTER JOIN%%' AND query LIKE '%%chat_conversation_user_state%%'
        AND query NOT LIKE '%%chat_conversations%%'""").fetchone()


def main():
    kit, a = matrix.kit, matrix.a
    tmp = (kit.REPO / ".codex_tmp").resolve()
    assert __debug__ and sys.argv[1:] in ([], ["--gate"]) and shutil.disk_usage(tmp).free > 3 * 1024**3
    gate = bool(sys.argv[1:])
    module = COMMON if gate else NOTIFICATIONS
    stage = "p33gate" if gate else "p33"
    control = (tmp / "group-ab-capacity-p31-qx45p2in" / module).read_bytes()
    sources = {"A": control, "B": (one_slot if gate else policy)(control)}
    run(stage, module, sources)


def run(stage, module, sources, order="ABBABAAB", *, companion=None):
    kit, a = matrix.kit, matrix.a
    tmp = (kit.REPO / ".codex_tmp").resolve()
    gate = stage == "p33gate"
    assert __debug__ and stage in ("p33", "p33gate", "p34", "p34batch", "p34frame", "p35trace", "p35")
    assert shutil.disk_usage(tmp).free > 3 * 1024**3
    hashes = {arm: hashlib.sha256(src).hexdigest() for arm, src in sources.items()}
    if companion:
        extra_file, extra_sources = companion
        hashes["companion"] = {arm: hashlib.sha256(src).hexdigest() for arm, src in extra_sources.items()}
    p32 = json.loads((HERE / "p32_order.json").read_bytes())["hashes"]["B"]
    for file, digest in p32.items():
        assert hashlib.sha256((kit.REPO / NOTIFICATIONS.parent / file).read_bytes()).hexdigest() == digest
    lab = Path(tempfile.mkdtemp(prefix=f"group-ab-capacity-{stage}-", dir=tmp))
    print(lab.name, hashes, flush=True)
    kit.copy_sources(lab)
    matrix.b.f.push.local_preferences(lab)
    fixed = hashlib.sha256((lab / (NOTIFICATIONS if gate else COMMON)).read_bytes()).hexdigest()
    cases = []
    key = secrets.token_hex(32)
    with kit.cluster(lab, statement_stats=True) as (url, pg):
        env = dict(kit.setup_fixture(lab, url, key), CHAT_LAB_P31="1", CHAT_LAB_P33="1")
        with psycopg.connect(**pg, dbname=kit.DB, autocommit=True) as db:
            assert Path(db.execute("SHOW data_directory").fetchone()[0]).resolve() == lab / "pgdata"
            assert db.execute("SELECT to_regclass('chat.chat_members') IS NOT NULL").fetchone()[0]
            db.execute("CREATE EXTENSION pg_stat_statements")
            kit.seed(db, [a.uid()], [1004])
            fill(db, a.make_rooms(db, [1004] * 2))
            for i, arm in enumerate(order):
                if shutil.disk_usage(tmp).free < 2 * 1024**3:
                    break
                known = i >= 4
                analyze(db)
                (lab / module).write_bytes(sources[arm])
                if companion:
                    (lab / extra_file).write_bytes(extra_sources[arm])
                db.execute("""UPDATE app.sessions SET device_label='Chrome on Windows',
                    user_agent='Mozilla/5.0 (Windows NT 10.0) Chrome/132.0',ip_address='192.0.2.1',
                    idle_expires_at=now()+interval '30 minutes' WHERE user_id BETWEEN %s AND %s""",
                           (kit.FIRST, kit.FIRST + 1003))
                start = []

                def warm(db, room):
                    matrix.b.f.wait_jobs(db, [room])
                    if known:
                        analyze(db)
                    start.extend(push_stats(db))

                case = asyncio.run(matrix.sample(
                    lab, env, db, kit.tokens(key, 1004), 1000, 20, i, True, independent=True,
                    reader_probe="window", writer_probe=True, pool_probe=True, after_warmup=warm,
                ))
                calls, elapsed = push_stats(db)
                if start:
                    case.update(policy_calls=calls - start[0], policy_ms=round(elapsed - start[1], 3))
                case.update(arm=arm, pair=i // 2 + 1, known=known)
                cases.append(case)
                a.dump(lab / f"run-{i}.json", case)
                print(i, arm, known, case.get("correct"), case.get("schedule_lag_ms"), case.get("policy_calls"),
                      case.get("policy_ms"), case.get("percentiles", case.get("phase")), flush=True)
                if not case.get("correct"):
                    break
    assert not (lab / "pgdata/postmaster.pid").exists()
    a.dump(lab / f"{stage[:3]}.json",
           dict(stopped=True, cases=cases, sources=hashes, fixed=fixed, gate=gate, writer=p32))
    if len(cases) != len(order) or not all(c["ok"] for c in cases):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
