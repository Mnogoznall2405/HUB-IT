"""Bounded PostgreSQL worker rehearsal. Run standalone with python -I -B."""
import argparse
import asyncio
import hashlib
import importlib.util
import json
import math
import os
import secrets
import shutil
import socket
import sys
import tempfile
import threading
import time
from collections import Counter
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace

import psycopg
import psutil
import sqlalchemy as sa
from sqlalchemy.orm import Session

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import group_ab as kit

FENCE = False
OUTPUT = HERE / "p22_push_final.json"
clock = time.perf_counter
local = threading.local()


def isolate(lab, blocked):
    def guard(event, args):
        if event == "socket.connect":
            # Only asyncio's private Windows wakeup socket. PG uses native libpq.
            if args[1][0] == "127.0.0.1" and sys._getframe(1).f_code is socket.socketpair.__code__:
                return
        elif event == "open" and isinstance(args[0], (str, bytes)):
            raw = os.fsdecode(args[0])
            if os.path.basename(raw).lower() != ".env":
                if not args[2] & (os.O_APPEND | os.O_CREAT | os.O_RDWR | os.O_WRONLY | os.O_TRUNC):
                    return
                path = Path(raw).resolve()
                if path.is_relative_to(lab) or path == OUTPUT or raw.lower() in {"nul", r"\\.\nul"}:
                    return
        elif event not in {"socket.getaddrinfo", "socket.gethostbyname", "socket.sendto", "socket.sendmsg"}:
            return
        blocked.append(event)
        raise RuntimeError("operation outside P22 fixture: " + event)

    sys.addaudithook(guard)
    env = kit.system_env()
    os.environ.clear()
    os.environ.update(env)
    os.environ.update(APPDATA=str(lab), TEMP=str(lab), TMP=str(lab), APP_ENV="test",
                      PYTHON_DOTENV_DISABLED="1", CHAT_PUSH_OUTBOX_MAX_ATTEMPTS="2",
                      CHAT_PUSH_OUTBOX_RETRY_BASE_SEC="300")
    os.chdir(lab)
    tempfile.tempdir = str(lab)


def pct(values):
    ordered = sorted(values)
    return {f"p{p}": round(ordered[math.ceil(p * len(values) / 100) - 1], 2) for p in (50, 95, 99)}


def ms(start):
    return round((clock() - start) * 1000, 3)


def outcome(sent=0, failed=0, disabled=0):
    return SimpleNamespace(sent=sent, failed=failed, disabled=disabled)


class FakePush:
    enabled = True

    def __init__(self):
        self.calls = []
        self.started = threading.Event()
        self.resume = threading.Event()

    def send_chat_message_notification(self, *, recipient_user_id, message_id, conversation_id, title, body):
        uid = recipient_user_id
        self.calls.append((message_id, uid, conversation_id, title, body))
        if message_id.startswith("race") and uid == 1:
            if self.started.is_set():
                return outcome(sent=1)
            self.started.set()
            assert self.resume.wait(10)
            return outcome(failed=1)  # stale owner must not overwrite the new owner's success
        if uid % 10 == 1:
            return outcome(sent=1, failed=1, disabled=1)
        if uid % 10 == 2:
            return outcome()
        if uid % 10 == 3 and local.attempt == 1:
            raise TimeoutError("fixture timeout")
        if uid % 10 == 4:
            return outcome(failed=1)
        return outcome(sent=1)


def load_workers(engine, paths):
    @contextmanager
    def scope():
        with Session(engine) as session, session.begin():
            yield session

    # Supply only a synthetic store to the real preferences reader. Never import
    # the sender, production session factory or local_store implementation.
    prefs = {str(i): {"chat_group": False} for i in range(8, 420, 10)}
    store = SimpleNamespace(load_json=lambda *a, **kw: prefs)
    sys.modules["local_store"] = SimpleNamespace(get_local_store=lambda **kw: store)
    sys.modules["backend.chat.db"] = SimpleNamespace(chat_session=scope)
    sys.modules["backend.chat.push_service"] = SimpleNamespace(chat_push_service=None)
    modules = {}
    for label, path in paths.items():
        spec = importlib.util.spec_from_file_location("p22_" + label, path)
        module = sys.modules[spec.name] = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        modules[label] = module
    return modules


def instrument(engine):
    @sa.event.listens_for(engine, "before_cursor_execute")
    def before(conn, cursor, statement, params, context, many):
        context.p22_start = clock()

    @sa.event.listens_for(engine, "after_cursor_execute")
    def after(conn, cursor, statement, params, context, many):
        if getattr(local, "stats", None) is not None:
            local.stats["sql"].append((local.stage, ms(context.p22_start)))


def observe(worker, start, stats):
    def wrap(name, stage):
        real = getattr(worker, name)

        def call(*args, **kwargs):
            local.stats, local.stage = stats, stage
            if stage == "process":
                local.attempt = args[0].attempt_count
                stats["start"].append(ms(start))
            t = clock()
            try:
                value = real(*args, **kwargs)
                if stage == "claim":
                    stats["jobs"] = value
                if stage == "process":
                    stats["outcomes"].append((args[0].id, value))
                    stats["finish"].append(ms(start))
                stats[stage].append(ms(t))
                return value
            finally:
                local.stats = None

        setattr(worker, name, call)

    wrap("claim_jobs", "claim")
    wrap("process_job", "process")
    wrap("recover_stale_jobs", "recover")
    wrap("get_backlog_snapshot", "heartbeat")


def seed(engine, model):
    with engine.begin() as c:
        c.execute(sa.insert(model.ChatConversation), dict(id="room", kind="group", created_by_user_id=500))
        c.execute(sa.insert(model.ChatMember), [
            dict(conversation_id="room", user_id=i) for i in range(1, 501) if i % 10 != 9])
        c.execute(sa.insert(model.ChatConversationUserState), [
            dict(conversation_id="room", user_id=i, is_muted=i % 10 in (5, 6),
                 last_read_seq=1 if i % 10 == 7 else 0)
            for i in range(1, 420) if i % 10 in (5, 6, 7)])


def enqueue(engine, model, msg, seq, n):
    with engine.begin() as c:
        c.execute(sa.insert(model.ChatMessage), dict(id=msg, conversation_id="room", sender_user_id=500,
                                                    conversation_seq=seq, body="body"))
        # The read watermark advances along with each new message.
        c.exec_driver_sql("UPDATE chat.chat_conversation_user_state SET last_read_seq=%s WHERE last_read_seq>0",
                          (seq,))
        c.exec_driver_sql("""INSERT INTO chat.chat_push_outbox
            (message_id,conversation_id,recipient_user_id,channel,is_mention,title,body,
             status,attempt_count,next_attempt_at,created_at,updated_at)
            SELECT %s,'room',i,'chat',i%%10=6,'title','body','queued',(i%%10=4)::int,
                now() - (1+i%%7)*interval '1 minute',now(),now() FROM generate_series(1,%s) i""", (msg, n))


EXPECTED = {
    0: ("sent", None), 1: ("sent", "partial_delivery failed=1 disabled=1"),
    2: ("no_subscriptions", "No active push subscriptions"),
    3: ("queued", "fixture timeout"), 4: ("failed", "delivery_failed failed=1 disabled=0"),
    5: ("suppressed", "suppressed: muted"), 6: ("sent", None),
    7: ("suppressed", "suppressed: already_read"),
    8: ("suppressed", "suppressed: chat_group_notifications_disabled"),
    9: ("suppressed", "suppressed: message_unavailable"),
}


def snapshot(engine, msg):
    with engine.connect() as c:
        return {r.id: r for r in c.exec_driver_sql("""SELECT id, recipient_user_id AS uid,
            status, attempt_count AS attempt, last_error AS note, next_attempt_at AS due, updated_at AS stamp
            FROM chat.chat_push_outbox WHERE message_id=%s ORDER BY next_attempt_at,id""", (msg,))}


def check_counters(label, poll, sql):
    if label == "A" and not FENCE:
        # Frozen P19 control folds suppressed into requeued.
        assert "suppressed" not in poll
        assert poll["requeued"] == sql["queued"] + sql["suppressed"]
    else:
        assert poll["requeued"] == sql["queued"]
        assert poll["suppressed"] == sql["suppressed"]


async def pair(engine, workers, fake, msg, phase, label):
    before = snapshot(engine, msg)
    size = workers[0].batch_size
    with engine.connect() as c:
        expected = c.exec_driver_sql("""SELECT id FROM chat.chat_push_outbox
            WHERE status='queued' AND next_attempt_at<=now() ORDER BY next_attempt_at,id LIMIT %s""",
            (2 * size,)).scalars().all()
    if phase in ("full", "tail", "idle"):
        assert len(expected) == {"full": 2 * size, "tail": 13, "idle": 0}[phase]
    offset = len(fake.calls)
    stats = {key: [] for key in ("sql", "claim", "recover", "process", "heartbeat", "outcomes", "start", "finish")}
    # Fresh wrappers per pair, preserving heartbeat state across polls.
    batches = []
    for worker in workers:
        row = dict(stats, claim=[], recover=[])
        batches.append(row)
    start = clock()
    for worker, row in zip(workers, batches):
        observe(worker, start, row)
    try:
        polls = await asyncio.gather(*(worker.poll_once() for worker in workers))
    finally:
        for worker in workers:
            for name in ("claim_jobs", "recover_stale_jobs", "process_job", "get_backlog_snapshot"):
                delattr(worker, name)
    elapsed = ms(start)
    after = snapshot(engine, msg)
    jobs = [job for batch in batches for job in batch["jobs"]]
    assert sorted(j.id for j in jobs) == sorted(expected)
    assert all([j.id for j in b["jobs"]] == sorted((j.id for j in b["jobs"]),
               key=lambda i: (before[i].due, i)) for b in batches)
    assert before.keys() == after.keys()
    assert all(before[i] == after[i] for i in before.keys() - set(expected))
    outcomes, calls = [], []
    for job in jobs:
        row = after[job.id]
        kind = row.uid % 10
        assert job.message_id == msg and job.status == "processing" and job.recipient_user_id == row.uid
        assert row.attempt == job.attempt_count == before[job.id].attempt + 1
        target = EXPECTED[0 if phase == "retry" else kind]
        assert (row.status, row.note) == target, (row.uid, row.status, phase)
        if row.status == "queued":
            assert 299 < (row.due - row.stamp).total_seconds() <= 300
        outcomes.append((job.id, row.status))
        if kind in (0, 1, 2, 3, 4, 6):
            calls.append((msg, row.uid, "room", "title", "body"))
    assert sorted(outcomes) == sorted(stats["outcomes"])
    assert Counter(calls) == Counter(fake.calls[offset:])
    for poll, batch in zip(polls, batches, strict=True):
        # Count only this worker's claimed IDs in a fresh, post-commit SQL snapshot.
        check_counters(label, poll, Counter(after[j.id].status for j in batch["jobs"]))
    actual = Counter(s for _, s in outcomes)
    counters = sum((Counter(p) for p in polls), Counter())
    assert counters["claimed"] == len(jobs) and not counters["recovered"] and not counters["superseded"]
    assert all(counters[s] == actual[s] for s in ("failed", "sent", "no_subscriptions"))
    sql = stats["sql"]
    assert sum(stage == "process" for stage, _ in sql) == 2 * len(jobs)
    retry = sum(r.status == "queued" and r.note is not None for r in after.values())
    return dict(phase=phase, ms=elapsed, claims=[len(b["jobs"]) for b in batches],
                claim_ms=[b["claim"][0] for b in batches], sql=Counter(k for k, _ in sql),
                sql_sum_ms=round(sum(t for _, t in sql), 2), sql_outcomes=actual,
                reported_requeued=counters["requeued"],
                reported_suppressed=None if label == "A" and not FENCE else counters["suppressed"], fake_calls=len(calls),
                remaining_due=sum(r.status == "queued" for r in after.values()) - retry, delayed=retry,
                **{key + "_ms": pct(stats[key]) for key in ("start", "process", "finish") if stats[key]})


async def run(engine, model, module, label, seq, size, waves):
    msg = f"{label}{seq}"
    os.environ["CHAT_PUSH_OUTBOX_BATCH_SIZE"] = str(size)
    module.chat_push_service = fake = FakePush()
    workers = [module.ChatPushOutboxService() for _ in range(2)]
    n = 2 * size * waves + 13
    enqueue(engine, model, msg, seq, n)
    rows = []
    for phase in ["full"] * waves + ["tail", "idle", "retry", "idle"]:
        if phase == "retry":
            with engine.begin() as c:
                c.exec_driver_sql("""UPDATE chat.chat_push_outbox SET next_attempt_at=now()-interval '1 second'
                    WHERE message_id=%s AND status='queued'""", (msg,))
        rows.append(await pair(engine, workers, fake, msg, phase, label))
    final = snapshot(engine, msg)
    assert len(final) == n and not any(r.status in ("queued", "processing") for r in final.values())
    assert all(r.attempt == 1 + (r.uid % 10 in (3, 4)) for r in final.values())
    return dict(message=msg, size=size, rows=rows, final=Counter(r.status for r in final.values()))


async def recovery(engine, model, module, msg, seq):
    module.chat_push_service = fake = FakePush()
    first, second = (module.ChatPushOutboxService() for _ in range(2))
    enqueue(engine, model, msg, seq, 4)
    with engine.begin() as c:
        c.exec_driver_sql("""UPDATE chat.chat_push_outbox SET
            status=CASE WHEN recipient_user_id=3 THEN 'queued' ELSE 'processing' END,
            next_attempt_at=now()+interval '1 day',
            attempt_count=CASE WHEN recipient_user_id=4 THEN 2 WHEN recipient_user_id=2 THEN 1 ELSE 0 END
            WHERE message_id=%s AND recipient_user_id<>1""", (msg,))
    task = asyncio.create_task(first.poll_once())
    try:
        assert await asyncio.to_thread(fake.started.wait, 5)
        held = snapshot(engine, msg)
        with engine.begin() as c:
            c.exec_driver_sql("""UPDATE chat.chat_push_outbox SET updated_at=now()-interval '1 hour'
                WHERE message_id=%s AND recipient_user_id IN (1,4)""", (msg,))
        replacement = await second.poll_once()
        assert replacement["recovered"] == 2 and replacement["sent"] == replacement["claimed"] == 1
        committed = snapshot(engine, msg)
    finally:
        fake.resume.set()
        stale = await task
    assert stale["superseded"] == stale["claimed"] == 1
    assert all(not v for v in (await second.poll_once()).values())
    assert committed == snapshot(engine, msg)
    assert [call[1] for call in fake.calls] == [1, 1]
    for row in committed.values():
        if row.uid == 1:
            assert (row.status, row.attempt, row.note) == ("sent", 2, None)
        elif row.uid == 4:
            assert (row.status, row.attempt, row.note) == ("failed", 2, "Stale processing job exhausted attempt limit")
        else:
            assert held[row.id] == row
    return dict(message=msg, old=stale, replacement=replacement, fake_calls=len(fake.calls),
                final=Counter(r.status for r in committed.values()), unchanged_after_late_result=True)


def delayed_dispatch(engine, model, module, label, seq):
    msg = "delayed" + label
    enqueue(engine, model, msg, seq, 1)
    module.chat_push_service = fake = FakePush()
    first, second = module.ChatPushOutboxService(), module.ChatPushOutboxService()
    old, = first.claim_jobs()
    with engine.begin() as c:
        c.exec_driver_sql("""UPDATE chat.chat_push_outbox SET updated_at=now()-interval '1 hour'
                            WHERE id=%s""", (old.id,))
    assert second.recover_stale_jobs() == 1
    current, = second.claim_jobs()
    assert current.id == old.id and current.attempt_count == old.attempt_count + 1
    held = snapshot(engine, msg)
    assert first.process_job(old) == "superseded"
    assert snapshot(engine, msg) == held
    stale_calls = len(fake.calls)
    assert stale_calls == int(label == "A")
    plans = []

    def explain(conn, cursor, statement, params, context, many):
        if statement.startswith("SELECT") and "chat_messages" in statement:
            with conn.connection.cursor() as probe:
                probe.execute("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + statement, params)
                plans.append(probe.fetchone()[0][0])

    sa.event.listen(engine, "before_cursor_execute", explain)
    try:
        assert second.process_job(current) == "sent"
    finally:
        sa.event.remove(engine, "before_cursor_execute", explain)
    assert len(plans) == 1
    assert len(fake.calls) == stale_calls + 1
    row, = snapshot(engine, msg).values()
    assert row.status == "sent" and row.attempt == 2
    return dict(stale_calls=stale_calls, total_calls=len(fake.calls), final=Counter(sent=1), plan=plans[0])


async def experiment(engine, paths, report, deadline):
    modules = load_workers(engine, paths)
    from backend.chat import models

    seed(engine, models)
    instrument(engine)
    seq = 0
    for size, waves, order in [(25, 1, "AB"), (25, 4, "ABBABAAB"), (200, 1, "ABBA")]:
        for label in order:
            if label not in modules:
                continue
            assert clock() < deadline
            seq += 1
            row = await run(engine, models, modules[label], label, seq, size, waves)
            row.update(label=label, warmup=seq <= len(modules))
            report["passes"].append(row)
            print(label, seq, size, [r["ms"] for r in row["rows"] if r["phase"] == "full"], flush=True)
    for label, module in modules.items():
        seq += 1
        report["race"][label] = await recovery(engine, models, module, "race" + label, seq)
        for poll in ("old", "replacement"):
            check_counters(label, report["race"][label][poll], Counter())
    report["delayed"] = {}
    for label, module in modules.items():
        seq += 1
        report["delayed"][label] = delayed_dispatch(engine, models, module, label, seq)
    with engine.connect() as c:
        final = dict(c.exec_driver_sql("SELECT status,count(*) FROM chat.chat_push_outbox GROUP BY status").all())
        cases = report["passes"] + list(report["race"].values()) + list(report.get("delayed", {}).values())
        assert final == sum((r["final"] for r in cases), Counter())
        report["sql_final"] = final
        assert not c.exec_driver_sql("""SELECT count(*) FROM chat.chat_push_outbox
            WHERE status='queued' AND next_attempt_at<=now()""").scalar_one()


def main():
    global FENCE, OUTPUT
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--fence", action="store_true", help="Compare before and after the dispatch ownership check")
    FENCE = parser.parse_args().fence
    if FENCE:
        OUTPUT = HERE / "p22_push_dispatch.json"
    if not (__debug__ and sys.flags.isolated and sys.dont_write_bytecode):
        raise SystemExit("Use python -I -B without -O")
    start = clock()
    lab = Path(tempfile.mkdtemp(prefix="group-ab-p22push-", dir=kit.REPO / ".codex_tmp")).resolve()
    print(lab.name, flush=True)
    assert lab.parent == kit.REPO / ".codex_tmp" and shutil.disk_usage(lab).free > 10**9
    report = dict(lab=lab.name, passes=[], race={}, blocked=[])
    isolate(lab, report["blocked"])
    kit.copy_sources(lab)
    paths = {"B": lab / "WEB-itinvent/backend/chat/push_outbox_service.py"}
    control = kit.REPO / ".codex_tmp" / ("p22-control" if FENCE else "p19-control") / "push_outbox_service.py"
    if control.is_file():
        paths["A"] = control
    report["sha256"] = {k: hashlib.sha256(p.read_bytes()).hexdigest() for k, p in paths.items()}
    sys.path[:0] = [str(lab / "WEB-itinvent"), str(lab)]
    with kit.cluster(lab) as (url, pg):
        assert pg["host"] == "127.0.0.1" and pg["port"] >= 49152 and not (lab / ".env").exists()
        postmaster = psutil.Process(int((lab / "pgdata/postmaster.pid").read_text().splitlines()[0]))
        kit.setup_fixture(lab, url, secrets.token_hex(32))
        engine = sa.create_engine(sa.URL.create("postgresql+psycopg"), pool_size=8, max_overflow=0,
                                  creator=lambda: psycopg.connect(**pg, dbname=kit.DB, connect_timeout=3,
                                      options="-c statement_timeout=5000 -c lock_timeout=3000"))
        try:
            with engine.connect() as c:
                assert Path(c.exec_driver_sql("SHOW data_directory").scalar_one()).resolve() == lab / "pgdata"
                assert not c.exec_driver_sql("SELECT count(*) FROM chat.chat_push_outbox").scalar_one()
                report["pg"] = c.exec_driver_sql("SHOW server_version").scalar_one()
            asyncio.run(experiment(engine, paths, report, start + 65))
            times = [proc.cpu_times() for proc in [postmaster, *postmaster.children()]]
            report["pg_live_cpu_s"] = round(sum(t.user + t.system for t in times), 2)
        finally:
            engine.dispose()
    assert not postmaster.is_running() and not (lab / "pgdata/postmaster.pid").exists()
    assert not report["blocked"]
    report.update(stopped=True, elapsed_s=round(clock()-start, 2), python_cpu_s=round(time.process_time(), 2),
                  bytes=sum(f.stat().st_size for f in lab.rglob("*") if f.is_file()))
    OUTPUT.write_text(json.dumps(report, indent=2) + "\n", encoding="ascii")
    print("Stopped", report["sql_final"], report["elapsed_s"], report["bytes"])


if __name__ == "__main__":
    main()
