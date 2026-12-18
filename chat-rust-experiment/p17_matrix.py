"""Small capacity probes, not a steady-state throughput benchmark."""
import argparse
import asyncio
import json
import re
import secrets
import shutil
import sys
import tempfile
import time
from collections import Counter
from contextlib import AsyncExitStack
from pathlib import Path

import httpx
import psycopg

sys.path.insert(0, str(Path(__file__).resolve().parent))
import badge_matrix as b
from route_rehearsal import socket_authors

a, kit = b.a, b.kit


def sql_stats(db):
    rows = db.execute("""SELECT queryid, query, calls, total_exec_time, rows, wal_bytes
        FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname=current_database())
        AND toplevel""")
    result = {}
    for key, text, calls, ms, count, wal in rows:
        # Keep only the operation and table names, never statements or parameters.
        names = re.findall(r"\b(?:chat|app)\.([a-z_]+)\b", text)
        label = (text.strip().split()[0].upper(), *dict.fromkeys(names))
        result[key] = (label, (calls, ms, count, int(wal)))
    return result


def sql_delta(start, end):
    elapsed = Counter()
    for key, (label, values) in end.items():
        before = start.get(key, (None, (0, 0, 0, 0)))[1]
        elapsed[label] += values[1] - before[1]
    return {" ".join(label): round(ms, 2) for label, ms in elapsed.most_common(12)}


async def sample(lab, env, db, creds, peers, rate, index, profile, *, independent=False, overtake=False, bursts=5,
                 reader_probe=None, split_readers=False, writer_probe=False, count_objects=False, pool_probe=False,
                 after_warmup=None):
    room, = a.make_rooms(db, [peers + 4])
    async with AsyncExitStack() as stack:
        bases = []
        roles = ("writer", "reader", "reader2") if split_readers else ("writer", "reader")
        for name in roles:
            recover = "1" if name == "writer" else "0"
            config = dict(env, CHAT_REALTIME_TRANSPORT="postgres", CHAT_LAB_TIMING="1",
                          CHAT_LAB_RECOVER_EVENTS=recover)
            if overtake and name == "writer":
                config["CHAT_LAB_ORDER_PROBE"] = "1"
            if reader_probe and name != "writer":
                config["CHAT_LAB_READER_PROBE"] = reader_probe
            if writer_probe and name == "writer":
                config.update(CHAT_LAB_WRITER_PROBE="1", CHAT_LAB_STAGE_CPU="1")
                if count_objects:
                    config["CHAT_LAB_COUNT_OBJECTS"] = "1"
                if pool_probe:
                    config["CHAT_LAB_POOL_PROBE"] = "1"
            base, _ = stack.enter_context(kit.server(lab, config, "python", f"{index}-{name}"))
            bases.append(base)
        writer, reader = bases[0], tuple(bases[1:]) if split_readers else bases[1]
        send = await socket_authors(stack, writer, creds, room)
        # Preserve the original shared gate by default. In the independent
        # probe measure queueing before each socket's own request/ACK exchange.
        gates = [asyncio.Lock() for _ in range(4 if independent else 1)]
        wait_ms, request_ms = [], []
        waits = Counter()
        before = None

        async def sample_locks():
            while True:
                await asyncio.sleep(.1)
                rows = await asyncio.to_thread(lambda: db.execute("""
                    SELECT wait_event, count(*) FROM pg_stat_activity
                    WHERE datname = current_database() AND wait_event_type = 'Lock'
                    GROUP BY wait_event""").fetchall())
                waits.update(dict(rows))
                waits["samples"] += 1

        async def ordered(i, payload):
            nonlocal before
            queued = time.perf_counter()
            async with gates[i if independent else 0]:
                if profile and before is None:
                    before = sql_stats(db)
                started = time.perf_counter()
                response = await send(i, payload)
                wait_ms.append((started - queued) * 1000)
                request_ms.append((time.perf_counter() - started) * 1000)
                return response

        windows = [{} for _ in bases[1:]]
        if reader_probe:
            probes = [await stack.enter_async_context(httpx.AsyncClient(
                base_url=url, headers=a.headers(creds[0]), timeout=20, trust_env=False)) for url in bases[1:]]

            async def observe(phase):
                if phase == "start" and after_warmup is not None:
                    after_warmup(db, room)
                responses = await asyncio.gather(*(probe.post("/_lab/reader/" + phase) for probe in probes))
                for window, response in zip(windows, responses, strict=True):
                    window.update(a.payload(response))

        monitor = asyncio.create_task(sample_locks()) if profile else None
        try:
            case = await b.load(reader, writer, db, creds, peers, bursts, room=room, socket_send=ordered,
                                rate=rate, connect_batch=8, trace_order=independent,
                                observe=observe if reader_probe else None, timeline=writer_probe)
        finally:
            if monitor:
                monitor.cancel()
                await asyncio.gather(monitor, return_exceptions=True)
        result = dict(peers=peers, rate=rate, author_gates=len(gates), forced_overtake=overtake)
        if reader_probe:
            result["window"] = windows[0]
            if split_readers:
                result["window2"] = windows[1]
                if any(w.get("connections") != peers // 2 or w.get("end_connections") != peers // 2 for w in windows):
                    case["ok"] = False
        if before is not None:
            result.update(sql_ms=sql_delta(before, sql_stats(db)), lock_waits=dict(waits))
        if len(request_ms) > 4:
            result.update(author_wait_ms=b.f.pct(wait_ms[4:]), wire_ack_ms=b.f.pct(request_ms[4:]))
        for field in ("ok", "correct", "schedule_ok", "phase", "offered", "text_clients",
                      "final_badges_and_sidebars", "settled_without_resend", "retry_no_extra",
                      "regressing_badges", "delivery_mismatches", "order", "jobs", "sql_calls", "sql_exec_ms", "wal_bytes",
                      "schedule_lag_ms", "percentiles", "connected", "http", "badge_frames", "sidebar_frames"):
            if field in case:
                result[field] = case[field]
        if "push" in case:
            result["push"] = case["push"]["rows"]
            assert result["push"] == (peers + 3) * (4 + 4 * bursts)
        async with httpx.AsyncClient(trust_env=False, timeout=15, headers=a.headers(creds[0])) as http:
            for role, url in zip(roles, bases, strict=True):
                stats = a.payload(await http.get(url + "/_lab/timing"))
                if writer_probe and role == "writer" and case.get("measured_keys"):
                    result["timeline"] = {k: case[k] for k in ("start_ms", "ack_ms", "last_ms", "badge_ms")}
                    result["timeline"]["enrichment"] = stats["enrichment"]
                    if pool_probe:
                        result["timeline"]["pool_records"] = stats["pool_records"]
                        result["timeline"]["hub_stats"] = stats["hub_stats"]
                    result["timeline"]["jobs"] = [
                        dict(command=stats["commands"].get(k), attempts=stats["waves"].get(k))
                        for k in case["measured_keys"]
                    ]
                    if lab.name.startswith("group-ab-capacity-p35"):
                        result["timeline"]["writer_gc"] = stats["gc"]
                result[role] = {k: stats[k] for k in (
                    "slow_consumer_disconnects", "queue_full_count", "cpu_ms", "rss_bytes",
                    "event_loop_lag_ms_p95", "event_loop_lag_ms_max", "queue_wait_ms_p95",
                    "publish_queue_wait_ms_critical_p95", "relay_db_dispatch_lag_ms_p95",
                    "socket_send_ms_p95", "outbound_queue_p95",
                )}
                for operation in ("_broadcast_local", "handle_distributed_event", "_get_unread_summaries",
                                  "_get_conversation_updates_for_users", "publish_inbox_meta_after_message_created",
                                  "refresh_delivered_inbox", "_publish_transport_with_retry"):
                    values = stats["samples_ms"].get(operation, [])
                    if values:
                        result[role][operation] = dict(n=len(values), total_ms=round(sum(values), 2), **b.f.pct(values))
                if stats["queue_full_count"] or stats["slow_consumer_disconnects"]:
                    result["ok"] = False
    for name in roles:
        log = (lab / f"server-{index}-{name}.log").read_text("utf8", errors="replace")
        if "Traceback (most recent call last)" in log or "async publish failed" in log:
            result["log_error"] = True
            result["ok"] = False
    return result


def main():
    assert __debug__
    parser = argparse.ArgumentParser()
    parser.add_argument("--sizes", nargs="+", type=int, choices=(50, 200, 500, 1000), default=[50, 200, 500, 1000])
    parser.add_argument("--rates", nargs="+", type=int, choices=(1, 5, 10, 20), default=[1, 5, 10, 20])
    parser.add_argument("--profile", action="store_true")
    parser.add_argument("--writer-probe", action="store_true")
    parser.add_argument("--count-objects", action="store_true")
    parser.add_argument("--pool-probe", action="store_true")
    parser.add_argument("--reader-probe", choices=("window", "sample"))
    parser.add_argument("--independent", action="store_true", help="One outstanding command per author instead of one globally.")
    parser.add_argument("--force-overtake", action="store_true", help="Diagnostic: hold committed seq 5 until seq 6 returns from its write.")
    parser.add_argument("--waves", type=int, choices=range(1, 65), metavar="N",
                        help="Instead of a fixed rate, start four authors together every 800 ms.")
    parser.add_argument("--p24-control", action="store_true", help="Restore full group profiles in the isolated copy only.")
    args = parser.parse_args()
    if args.count_objects and not args.writer_probe:
        parser.error("--count-objects requires --writer-probe")
    if args.pool_probe and not args.writer_probe:
        parser.error("--pool-probe requires --writer-probe")
    if args.force_overtake and not args.independent:
        parser.error("--force-overtake requires --independent")
    if args.waves and (not args.independent or max(args.sizes) > 200):
        parser.error("--waves requires independent authors and at most 200 readers")
    lab = Path(tempfile.mkdtemp(prefix="group-ab-capacity-", dir=kit.REPO / ".codex_tmp"))
    print("Fixture:", lab.name, flush=True)
    kit.copy_sources(lab)
    if args.p24_control:
        for name in ("chat_presence_service.py", "chat_serialization.py", "chat_conversation_read_store.py"):
            shutil.copyfile(lab.parent / "p24-control" / name, lab / "WEB-itinvent/backend/chat" / name)
    b.f.push.local_preferences(lab)
    key = secrets.token_hex(32)
    members = max(args.sizes) + 4
    results = []
    with kit.cluster(lab, statement_stats=True) as (url, pg):
        env = kit.setup_fixture(lab, url, key)
        with psycopg.connect(**pg, dbname=kit.DB, autocommit=True) as db:
            assert Path(db.execute("SHOW data_directory").fetchone()[0]).resolve() == lab / "pgdata"
            assert db.execute("SELECT to_regclass('chat.chat_conversations') IS NOT NULL").fetchone()[0]
            db.execute("CREATE EXTENSION pg_stat_statements")
            kit.seed(db, [a.uid()], [members])
            for size in args.sizes:
                for rate in ([None] if args.waves else args.rates):
                    if shutil.disk_usage(lab).free < 850 * 1024**2:
                        raise SystemExit("Disk reserve reached")
                    db.execute("""UPDATE app.sessions SET device_label='Chrome on Windows',
                        user_agent='Mozilla/5.0 (Windows NT 10.0) Chrome/132.0',ip_address='192.0.2.1',
                        idle_expires_at=now()+interval '30 minutes' WHERE user_id BETWEEN %s AND %s""",
                               (kit.FIRST, kit.FIRST + members - 1))
                    result = asyncio.run(sample(lab, env, db, kit.tokens(key, members), size, rate, len(results),
                                                args.profile, independent=args.independent, overtake=args.force_overtake,
                                                bursts=args.waves or 5, reader_probe=args.reader_probe,
                                                writer_probe=args.writer_probe, count_objects=args.count_objects,
                                                pool_probe=args.pool_probe))
                    results.append(result)
                    a.dump(lab / f"case-{size}-{rate}.json", result)
                    print(size, rate, result["ok"], result.get("correct"), result.get("schedule_lag_ms"),
                          result.get("percentiles", result["phase"]), flush=True)
    assert not (lab / "pgdata/postmaster.pid").exists()
    a.dump(lab / "capacity.json", dict(stopped=True, cases=results))
    print("Stopped", len(results))
    if not all(r["ok"] for r in results):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
