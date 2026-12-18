"""Measure only DB claiming, never process or send notifications. Run with -I -B."""
import argparse
import hashlib
import importlib.util
import json
import os
import secrets
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path

import psycopg
import psycopg2
from sqlalchemy import URL, create_engine, event
from sqlalchemy.orm import Session

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import group_ab as kit
from route_evidence import pct


def worker(source, scope, label):
    spec = importlib.util.spec_from_file_location("fixture_claim_" + label, source)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    module.chat_session = scope
    return module.ChatPushOutboxService()


def capture_plan(conn, sql, params):
    # Only SQL emitted by claim_jobs against this fresh fixture. Never dump binds.
    assert "chat.chat_push_outbox" in sql and ";" not in sql
    plan = conn.exec_driver_sql(
        "EXPLAIN (ANALYZE, BUFFERS, WAL, FORMAT JSON) " + sql, params,
    ).scalar_one()[0]
    root = plan["Plan"]

    def nodes(node):
        yield [node["Node Type"], node.get("Index Name"), node["Actual Rows"]]
        for child in node.get("Plans", []):
            yield from nodes(child)

    return dict(ms=plan["Execution Time"], hits=root["Shared Hit Blocks"], reads=root["Shared Read Blocks"],
                wal=root.get("WAL Bytes", 0), nodes=list(nodes(root)))


def experiment(engine, paths, lab):
    with engine.begin() as conn:
        assert Path(conn.exec_driver_sql("SHOW data_directory").scalar_one()).resolve() == lab / "pgdata"
        assert conn.exec_driver_sql("SELECT to_regclass('chat.chat_push_outbox') IS NOT NULL").scalar_one()
        assert not conn.exec_driver_sql("SELECT count(*) FROM chat.chat_push_outbox").scalar_one()
        # Physical order deliberately differs from queue order; include retries and equal deadlines.
        conn.exec_driver_sql("""INSERT INTO chat.chat_push_outbox
            (message_id, conversation_id, recipient_user_id, channel, is_mention, title, body, status,
             attempt_count, next_attempt_at, created_at, updated_at)
            SELECT 'test', 'room', n, 'chat', (n %% 3 = 0), 'title', 'body',
                   CASE WHEN n %% 47 = 0 THEN 'sent' ELSE 'queued' END, n %% 4,
                   now() + CASE WHEN n %% 53 = 0 THEN 1 ELSE -(n %% 7 + 1) END * interval '1 day', now(), now()
            FROM generate_series(1, 16000) n""", ())
        conn.exec_driver_sql("ANALYZE chat.chat_push_outbox")
        expected = list(conn.exec_driver_sql("""SELECT id,recipient_user_id,attempt_count+1,is_mention
            FROM chat.chat_push_outbox WHERE status='queued' AND next_attempt_at<=now()
            ORDER BY next_attempt_at, id"""))

    barrier = None
    recording = False
    planning = False
    stmts = []

    @contextmanager
    def scope():
        with Session(engine) as session, session.begin():
            yield session
            if barrier is not None:
                barrier.wait(timeout=5)  # Both transactions must finish claiming before either commits.
            if planning:
                session.rollback()

    @event.listens_for(engine, "before_cursor_execute")
    def observe(conn, cursor, statement, parameters, context, many):
        if recording:
            stmts.append((statement, parameters))

    workers = {label: worker(path, scope, label) for label, path in paths.items()}
    offset = 0

    def check(rows, expected_slice):
        assert [(r.id, r.recipient_user_id, r.attempt_count, r.is_mention) for r in rows] == expected_slice
        assert all(r.status == "processing" and r.title == "title" and r.body == "body" for r in rows)

    report = {}
    for size in (25, 200):
        results = {label: [] for label in workers}
        calls = {label: set() for label in workers}
        plans = {}
        order = "ABBABAAB" * 6
        planning = True
        for label, service in workers.items():
            stmts.clear()
            recording = True
            check(service.claim_jobs(size), expected[offset:offset + size])
            recording = False
            with engine.connect() as conn:
                # Replay the full claim, including all single-row writes in A.
                details = [capture_plan(conn, *s) for s in stmts]
                conn.rollback()
            plans[label] = dict(totals={k: round(sum(t[k] for t in details), 3)
                                         for k in ("ms", "hits", "reads", "wal")}, examples=details[:2])
        planning = False
        for i, label in enumerate(order):
            stmts.clear()
            recording = True
            start = time.perf_counter()
            jobs = workers[label].claim_jobs(size)
            elapsed = (time.perf_counter() - start) * 1000
            recording = False
            check(jobs, expected[offset:offset + size])
            offset += size
            if i >= 4:
                results[label].append(elapsed)
                calls[label].add(len(stmts))
        report[size] = {k: dict(n=len(v), ms=pct(v), calls=sorted(calls[k]), plans=plans[k])
                        for k, v in results.items()}
    with engine.connect() as blocker, ThreadPoolExecutor(max_workers=2) as pool:
        held = expected[offset][0]
        blocker.exec_driver_sql("SELECT id FROM chat.chat_push_outbox WHERE id=%s FOR UPDATE", (held,))
        barrier = threading.Barrier(2)
        batches = list(pool.map(workers["B"].claim_jobs, [25, 25]))
        barrier = None
        assert all(len(batch) == 25 and batch == sorted(batch, key=lambda j: (j.next_attempt_at, j.id))
                   for batch in batches)
        check(sorted(batches[0] + batches[1], key=lambda j: (j.next_attempt_at, j.id)), expected[offset+1:offset+51])
        blocker.rollback()
    check(workers["B"].claim_jobs(1), expected[offset:offset+1])
    assert not workers["B"].mark_sent(job_id=held, attempt_count=expected[offset][2]-1)
    with engine.connect() as conn:
        assert conn.exec_driver_sql("SELECT count(*) FROM chat.chat_push_outbox WHERE status='processing'").scalar_one() == offset+51
        assert not conn.exec_driver_sql("""SELECT count(*) FROM chat.chat_push_outbox
            WHERE status='processing' AND (next_attempt_at>now() OR attempt_count!=recipient_user_id %% 4+1)""", ()).scalar_one()
    return dict(batches=report, concurrent=50, held_reclaimed=True, stale_owner_rejected=True)


def main():
    assert __debug__
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", action="store_true")
    parser.add_argument("--driver", choices=("psycopg", "psycopg2"), default="psycopg")
    args = parser.parse_args()
    lab = Path(tempfile.mkdtemp(prefix="group-ab-claim-", dir=kit.REPO / ".codex_tmp"))
    print(lab.name, flush=True)
    kit.copy_sources(lab)
    control = kit.REPO / ".codex_tmp/p19-control/push_outbox_service.py"
    candidate = lab / "WEB-itinvent/backend/chat/push_outbox_service.py"
    paths = {"A": control, "B": control if args.baseline else candidate}
    sys.path[:0] = [str(lab / "WEB-itinvent"), str(lab)]
    report = dict(sources={k: hashlib.sha256(v.read_bytes()).hexdigest() for k, v in paths.items()})
    assert args.baseline or report["sources"]["A"] != report["sources"]["B"]
    with kit.cluster(lab) as (url, pg):
        env = kit.setup_fixture(lab, url, secrets.token_hex(32))
        os.environ.clear()
        os.environ.update(env)
        os.chdir(lab)
        module = psycopg if args.driver == "psycopg" else psycopg2
        engine = create_engine(URL.create("postgresql+" + args.driver),
                               creator=lambda: module.connect(**pg, dbname=kit.DB))
        try:
            report[args.driver] = experiment(engine, paths, lab)
        finally:
            engine.dispose()
        for size, rows in report[args.driver]["batches"].items():
            print(args.driver, size, [(k, row["calls"], row["ms"]) for k, row in rows.items()], flush=True)
    assert not (lab / "pgdata/postmaster.pid").exists()
    report["stopped"] = True
    (lab / "claim.json").write_text(json.dumps(report, indent=2), encoding="ascii")
    print("Stopped", flush=True)


if __name__ == "__main__":
    main()
