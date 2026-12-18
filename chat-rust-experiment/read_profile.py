"""Isolated PostgreSQL read profile. Only synthetic data, no running application."""
import argparse
import gc
import json
import os
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from runpy import run_path

import psutil
import psycopg
from sqlalchemy import event

sys.path.insert(0, str(Path(__file__).resolve().parent))
import group_ab as kit
from route_evidence import pct
from search_profile import HERE, ROOM, STORE, plan_nodes, seed, sha

LIST_STORE = STORE.with_name("chat_conversation_read_store.py")


def prepare(db):
    counts = seed(db, kit, 500)
    with db.transaction():
        db.execute("""UPDATE app.sessions SET last_seen_at='2024-01-01',created_at='2024-01-01'""")
        db.execute("""UPDATE chat.chat_conversations AS c
            SET last_message_seq=m.conversation_seq, last_message_id=m.id, last_message_at=m.created_at
            FROM (SELECT DISTINCT ON (conversation_id) conversation_id, id, conversation_seq, created_at
                  FROM chat.chat_messages ORDER BY conversation_id, conversation_seq DESC) AS m
            WHERE c.id=m.conversation_id""")
        db.execute("""INSERT INTO chat.chat_conversation_user_state
            (conversation_id,user_id,last_read_message_id,last_read_seq,last_read_at,unread_count,
             unread_mention_count,is_pinned,is_muted,is_archived,updated_at)
            SELECT cm.conversation_id,cm.user_id,m.id,m.conversation_seq,m.created_at,
                   c.last_message_seq-m.conversation_seq,0,false,false,false,m.created_at
            FROM chat.chat_members cm JOIN chat.chat_conversations c ON c.id=cm.conversation_id
            JOIN chat.chat_messages m ON m.conversation_id=cm.conversation_id
              AND m.conversation_seq=CASE WHEN cm.conversation_id='room-1'
                 THEN 20000-mod(cm.user_id,100) ELSE c.last_message_seq END""")
        db.execute("""INSERT INTO chat.chat_message_reads (conversation_id, user_id, message_id, read_at)
            SELECT m.conversation_id, cm.user_id, m.id, m.created_at + interval '1 second'
            FROM chat.chat_messages m JOIN chat.chat_members cm ON m.conversation_id=cm.conversation_id
            WHERE m.conversation_id='room-1' AND m.conversation_seq>19900
            AND cm.user_id<>m.sender_user_id AND mod(cm.user_id,4)=0""")
        db.execute("""INSERT INTO chat.chat_message_reactions
            (conversation_id,message_id,user_id,emoji,created_at)
            SELECT conversation_id,id,930003,'ok',created_at FROM chat.chat_messages
            WHERE conversation_id='room-1' AND conversation_seq>19900 AND mod(conversation_seq,7)=0""")
    for table in ("chat_conversation_user_state", "chat_message_reads", "chat_message_reactions"):
        db.execute(psycopg.sql.SQL("ANALYZE chat.{}").format(psycopg.sql.Identifier(table)))
    return counts


def measure(lab, service):
    from backend.chat.db import get_chat_read_engine

    assert service.initialize_runtime().available
    engine = get_chat_read_engine()
    with engine.connect() as conn:
        assert Path(conn.exec_driver_sql("SHOW data_directory").scalar_one()).resolve() == (lab / "pgdata").resolve()
    base = dict(current_user_id=kit.FIRST, conversation_id=ROOM)
    other = dict(base, current_user_id=kit.FIRST + 49)
    ids = [f"m-1-{i}" for i in range(19951, 20001)]
    own = [f"m-1-{i}" for i in range(19902, 20001, 3)]
    cases = {
        "list": (service.list_conversations, dict(current_user_id=kit.FIRST)),
        "list_hit": (service.list_conversations, dict(current_user_id=kit.FIRST)),
        "open": (service.get_thread_bootstrap, base),
        "open_hit": (service.get_thread_bootstrap, base),
        "unread": (service.get_thread_bootstrap, other),
        "focus": (service.get_thread_bootstrap, dict(base, focus_message_id="m-1-12000")),
        "full": (service.get_thread_bootstrap, dict(base, lightweight=False)),
        "older": (service.get_messages, dict(base, before_message_id="m-1-19999", limit=50)),
        "newer": (service.get_messages, dict(other, after_message_id="m-1-19950", limit=50)),
        "hydrate_mixed": (service.hydrate_thread_messages, dict(base, message_ids=ids)),
        "hydrate_received": (service.hydrate_thread_messages, dict(other, message_ids=ids)),
        "hydrate_own": (service.hydrate_thread_messages, dict(base, message_ids=own)),
        "hydrate_small": (service.hydrate_thread_messages, dict(base, conversation_id="room-2",
                          message_ids=[f"m-2-{i}" for i in range(151, 201)])),
        "media": (service.list_conversation_attachments, dict(base, kind="file")),
        "badge": (service.get_unread_summaries, dict(user_ids=list(range(kit.FIRST, kit.FIRST + 200)))),
    }
    stores = {"A": (service._thread_reads, service._conversation_reads)}
    if (lab / "candidate.py").exists():
        shutil.copyfile(kit.REPO / LIST_STORE, lab / "candidate_list.py")
        stores["B"] = (
            run_path(str(lab / "candidate.py"))["ChatThreadReadStore"](service),
            run_path(str(lab / "candidate_list.py"))["ChatConversationReadStore"](service),
        )
    timings = []

    @event.listens_for(engine, "before_cursor_execute")
    def before(conn, cursor, statement, parameters, context, many):
        context.profile_start = time.perf_counter()

    @event.listens_for(engine, "after_cursor_execute")
    def after(conn, cursor, statement, parameters, context, many):
        timings.append((statement, parameters, cursor.rowcount, 1000 * (time.perf_counter() - context.profile_start)))

    samples = int(os.environ["CHAT_LAB_READ_SAMPLES"])
    runs, checks = [], {}
    process = psutil.Process()
    for arm in ("ABBA" if len(stores) > 1 else "A"):
        service._thread_reads, service._conversation_reads = stores[arm]
        results = {}
        for name, (method, kwargs) in cases.items():
            elapsed, sql, counts, collections = [], [], [], []
            for i in range(-2, samples):
                if not name.endswith("_hit"):
                    service._runtime_cache.clear()
                    service._presence_cache.clear()
                timings.clear()
                previous = gc.get_stats()[2]["collections"]
                start = time.perf_counter()
                payload = method(**kwargs)
                took = (time.perf_counter() - start) * 1000
                meta = service.consume_request_meta()
                if name.endswith("_hit"):
                    assert meta["cache_hit"]
                if i >= 0:
                    elapsed.append(round(took, 3))
                    sql.append(round(sum(t[3] for t in timings), 3))
                    counts.append([len(timings), sum(max(0, t[2]) for t in timings)])
                    if previous != gc.get_stats()[2]["collections"]:
                        collections.append(i)
                digest = sha(json.dumps(payload, sort_keys=True, default=str).encode())
                assert checks.setdefault(name, digest) == digest, (name, arm, i, "response differs")
            if name == "unread":
                assert payload["initial_anchor_mode"] == "first_unread"
            if name == "focus":
                assert payload["initial_anchor_message_id"] == "m-1-12000"
            if name.startswith("hydrate"):
                assert len(payload["items"]) == len(kwargs["message_ids"])
                if name != "hydrate_small":
                    assert any(x["reactions"] for x in payload["items"])
                    assert any(x["read_by_count"] for x in payload["items"]) == (name != "hydrate_received")
            plans = []
            if timings:
                with engine.connect() as conn:
                    for statement, params, rows, _ in list(timings):
                        if statement.lstrip().startswith("SELECT") and rows > 1:
                            plan = conn.exec_driver_sql("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + statement,
                                                        params).scalar_one()[0]
                            plans.append(dict(rows=rows, ms=plan["Execution Time"], nodes=list(plan_nodes(plan["Plan"]))))
            results[name] = dict(ms=elapsed, sql_ms=sql, counts=counts, plans=plans, response=digest,
                                 gc2=collections, rss=process.memory_info().rss)
        list_source = lab / (LIST_STORE if arm == "A" else "candidate_list.py")
        runs.append(dict(arm=arm, cases=results, list_store=sha(list_source.read_bytes())))
    (lab / "samples.json").write_text(json.dumps(runs), encoding="ascii")


def main():
    assert __debug__
    parser = argparse.ArgumentParser()
    parser.add_argument("--wait", action="store_true", help="Wait for a comparison request in the isolated directory.")
    parser.add_argument("--compare", action="store_true", help="Replay from current source and read-control.patch.")
    args = parser.parse_args()
    assert not (args.wait and args.compare)
    lab = Path(tempfile.mkdtemp(prefix="group-ab-reads-", dir=kit.REPO / ".codex_tmp"))
    print("Fixture:", lab, flush=True)
    kit.copy_sources(lab)
    if args.compare:
        git = shutil.which("git") or "C:/Project/tools/git-portable/cmd/git.exe"
        subprocess.run([git, "apply", "--whitespace=nowarn", HERE / "read-control.patch"], cwd=lab,
                       env=dict(kit.system_env(), GIT_CEILING_DIRECTORIES=str(lab.parent)), check=True)
    with kit.cluster(lab) as (url, pg):
        env = kit.setup_fixture(lab, url, secrets.token_hex(32))
        with psycopg.connect(**pg, dbname=kit.DB, autocommit=True) as db:
            assert Path(db.execute("SHOW data_directory").fetchone()[0]).resolve() == (lab / "pgdata").resolve()
            assert db.execute("SELECT to_regclass('chat.chat_conversations') IS NOT NULL").fetchone()[0]
            counts = prepare(db)
            print("Seeded:", counts, flush=True)
        for number in range(8):
            label = "baseline"
            samples = 5
            if number:
                if not args.wait:
                    break
                request = lab / f"request-{number}"
                deadline = time.monotonic() + 1200
                while not request.exists() and time.monotonic() < deadline:
                    time.sleep(1)
                if not request.exists() or request.read_text().strip() == "stop":
                    break
                samples = int(request.read_text().strip())
                assert 1 <= samples <= 100
            if number or args.compare:
                label = f"compare-{number}"
                shutil.copyfile(kit.REPO / STORE, lab / "candidate.py")
                if args.compare:
                    samples = 40
            with (lab / f"{label}.log").open("xb") as log:
                result = subprocess.run([sys.executable, "-I", "-B", HERE / "lab_python.py", "reads"],
                                        cwd=lab, env=dict(env, CHAT_LAB_READ_SAMPLES=str(samples)),
                                        stdout=log, stderr=log, timeout=420)
            if result.returncode:
                print(label, "failed", flush=True)
                if not args.wait:
                    result.check_returncode()
                continue
            runs = json.loads((lab / "samples.json").read_bytes())
            report = dict(driver=sha(Path(__file__).read_bytes()), launcher=sha((HERE / "lab_python.py").read_bytes()),
                          control=sha((lab / STORE).read_bytes()), counts=counts, runs=runs)
            if len(runs) > 1:
                report["candidate"] = sha((lab / "candidate.py").read_bytes())
            for name in runs[0]["cases"]:
                print(name, {arm: [pct([v for r in runs if r["arm"] == arm for v in r["cases"][name]["ms"]]),
                                   next(r["cases"][name]["counts"][0] for r in runs if r["arm"] == arm)]
                             for arm in sorted({r["arm"] for r in runs})}, flush=True)
            (lab / f"{label}.json").write_text(json.dumps(report), encoding="ascii")
            print(label, "ready", flush=True)
    assert not (lab / "pgdata/postmaster.pid").exists()
    print("Stopped", flush=True)


if __name__ == "__main__":
    main()
