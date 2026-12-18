"""Four independent HTTP senders, one group, 50 or 200 live WS recipients."""
import argparse
import asyncio
import gzip
import hashlib
import json
import secrets
import sys
import tempfile
import time
import uuid
from collections import Counter
from contextlib import AsyncExitStack
from pathlib import Path

import httpx
import psutil
import psycopg
import websockets

sys.path.insert(0, str(Path(__file__).resolve().parent))  # Also usable with python -I.
import group_ab as labkit

SENDERS, WARM_BURSTS, BURSTS, PERIOD = 4, 2, 16, 0.8
ORDER = ("python", "rust", "rust", "python", "python", "rust")


class SetupError(RuntimeError):
    pass


def sql_stats(c):
    calls, elapsed = c.execute("""SELECT coalesce(sum(calls),0),coalesce(sum(total_exec_time),0)
        FROM pg_stat_statements WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database())
        AND toplevel AND query NOT ILIKE '%pg_stat_statements%'""").fetchone()
    dealloc, = c.execute("SELECT dealloc FROM pg_stat_statements_info").fetchone()
    return int(calls), float(elapsed), dealloc


def cpu(proc):
    t = proc.cpu_times()
    return t.user + t.system


def check_room(db, records, recipients):
    # Submission and HTTP completion order are both irrelevant. The committed
    # sequence, including the sender, is the oracle for every subscribed socket.
    committed = {mid: (seq, cid, sender, body) for mid, seq, cid, sender, body, _ in db}
    expected = [row[0] for row in db]
    issues = Counter()
    issues["db_or_ack"] = (len(db) != len(records) or
        list(range(1, len(db)+1)) != [r[1] for r in db] or
        {r["id"] for r in records} != set(committed) or
        len({r["client_id"] for r in records}) != len(records) or
        any(r[-1] != 1 for r in db) or any(committed.get(r["id"]) !=
            (r["seq"], r["client_id"], labkit.FIRST+r["sender"], r["body"]) for r in records))
    evidence = None
    expected_set = set(expected)
    for peer, events in enumerate(recipients):
        ids = [e[0] for e in events]
        got = set(ids)
        issues["missing"] += len(expected_set-got)
        issues["unexpected"] += len(got-expected_set)
        issues["duplicates"] += len(ids)-len(got)
        issues["bad_payload"] += sum((seq, body) != (committed[mid][0], committed[mid][3])
                                     for mid, seq, body, _ in events if mid in committed)
        seqs = [committed[mid][0] for mid in ids if mid in committed]
        inversions = sum(b < a for a, b in zip(seqs, seqs[1:]))
        issues["out_of_order_peers"] += int(inversions > 0)
        if inversions and evidence is None:
            i = next(i for i,(a,b) in enumerate(zip(seqs,seqs[1:])) if b < a)
            evidence = {"peer":peer, "arrived_seq":seqs[max(0,i-2):i+4]}
    return dict(issues), evidence


async def traffic(base, proc, room, creds, c, bursts, *, on_timed_end=None, write_base=None):
    n = len(creds)-SENDERS
    wsuri = base.replace("http:", "ws:") + "/api/v1/chat/ws"
    path = f"/api/v1/chat/conversations/{room}/messages"
    sockets, readers, disconnects = [], [], []
    events = [[] for _ in range(n)]
    seen = [set() for _ in range(n)]
    received = Counter()
    epoch = time.perf_counter()
    app, driver = psutil.Process(proc.pid), psutil.Process()

    def clock():
        return (time.perf_counter()-epoch)*1000

    async def listen(i, ws):
        try:
            async for frame in ws:
                arrived = clock()
                ev = json.loads(frame)
                if ev["type"] != "chat.message.created":
                    continue
                p = ev["payload"]
                if ev["conversation_id"] != room or p["conversation_id"] != room:
                    raise ValueError("wrong conversation")
                mid = p["id"]
                events[i].append([mid, int(p["conversation_seq"]), p["body"], round(arrived, 3)])
                if mid not in seen[i]:
                    seen[i].add(mid)
                    received[mid] += 1
            disconnects.append([i, "closed"])
        except Exception as exc:
            disconnects.append([i, type(exc).__name__])

    async def open_peer(i):
        try:
            ws = await websockets.connect(wsuri, compression=None, proxy=None, close_timeout=1,
                additional_headers={"Authorization":"Bearer "+creds[i+SENDERS]})
        except Exception as exc:
            status = getattr(getattr(exc, "response", None), "status_code", None)
            raise SetupError(f"recipient {i+1}/{n}: {type(exc).__name__}, HTTP {status}") from exc
        sockets.append(ws)
        async with asyncio.timeout(15):
            await ws.send(json.dumps(dict(type="chat.subscribe_conversation", request_id="sub",
                                          conversation_id=room, payload={})))
            while True:
                ev = json.loads(await ws.recv())
                if ev.get("request_id") == "sub":
                    if ev["type"] != "chat.command.ok":
                        raise RuntimeError("subscribe denied")
                    break
        readers.append(asyncio.create_task(listen(i, ws)))

    async with AsyncExitStack() as stack:
        http = [await stack.enter_async_context(httpx.AsyncClient(base_url=write_base or base, trust_env=False,
                    timeout=12, headers={"Authorization":"Bearer "+t})) for t in creds[:SENDERS]]

        async def post(sender, j, due, warm):
            cid = str(uuid.uuid4())
            body = f"burst-{j:04d}-{sender}-" + "x"*51
            data = dict(client_message_id=cid, body=body, body_format="plain", kind="text")
            start = clock()
            resp = await http[sender].post(path, json=data)
            ack = clock()
            if not resp.is_success:
                return dict(sender=sender, client_id=cid, body=body, start=start, ack=ack,
                            due=due, warm=warm, status=resp.status_code, id=None, seq=None)
            p = resp.json()
            if p["client_message_id"] != cid:
                raise ValueError("wrong ACK client ID")
            return dict(sender=sender, client_id=cid, body=body, start=start, ack=ack,
                        due=due, warm=warm, status=resp.status_code, id=p["id"], seq=p["conversation_seq"])

        async def wave(count, warm):
            origin = clock()
            tasks = []
            async with asyncio.TaskGroup() as tg:
                for j in range(count):
                    due = origin + j*PERIOD*1000
                    await asyncio.sleep(max(0,(due-clock())/1000))
                    for s in range(SENDERS):
                        tasks.append(tg.create_task(post(s, j if warm else WARM_BURSTS+j, due, warm)))
            records = [t.result() for t in tasks]
            deadline = time.monotonic() + 8
            while any(received[r["id"]] < n for r in records if r["id"] is not None):
                if disconnects or time.monotonic() >= deadline:
                    break
                await asyncio.sleep(.01)
            return records

        try:
            for i in range(n):
                await open_peer(i)
            await asyncio.sleep(.5)
            warm = await wave(WARM_BURSTS, True)
            await asyncio.sleep(.75)
            sql0 = sql_stats(c)
            app0, driver0, rss = cpu(app), cpu(driver), [app.memory_info().rss]

            async def sample_rss():
                while True:
                    await asyncio.sleep(.1)
                    rss.append(app.memory_info().rss)

            sampler = asyncio.create_task(sample_rss())
            try:
                timed = await wave(bursts, False)
            finally:
                sampler.cancel()
                await asyncio.gather(sampler, return_exceptions=True)
            app_ms, driver_ms = (cpu(app)-app0)*1000, (cpu(driver)-driver0)*1000
            sql1 = sql_stats(c)
            boundary = on_timed_end(timed) if on_timed_end is not None else {}
            replay = True
            for r in timed[-SENDERS:]:
                reply = await http[r["sender"]].post(path, json=dict(
                    client_message_id=r["client_id"], body=r["body"], body_format="plain", kind="text"))
                replay &= bool(r["id"] and reply.is_success and reply.json()["id"] == r["id"])
            await asyncio.sleep(.75)
            records = warm+timed
            db = c.execute("""SELECT m.id,m.conversation_seq,m.client_message_id,m.sender_user_id,m.body,
                    count(o.id) FROM chat.chat_messages m LEFT JOIN chat.chat_event_outbox o ON
                    o.message_id=m.id AND o.event_type='chat.message.delivery_state'
                    WHERE m.conversation_id=%s GROUP BY m.id,m.conversation_seq,m.client_message_id,
                    m.sender_user_id,m.body ORDER BY m.conversation_seq""",(room,)).fetchall()
            issues, example = check_room(db, records, events)
            issues["disconnects"] = len(disconnects)
            issues["bad_retry"] = int(not replay)
            stats = dict(app_cpu_ms=app_ms, driver_cpu_ms=driver_ms, rss_bytes=rss,
                         sql_calls=sql1[0]-sql0[0], sql_exec_ms=sql1[1]-sql0[1],
                         pg_stat_evictions=sql1[2]-sql0[2])
            width = max(abs(r["start"]-r["due"]) for r in timed)
            overlap = sum(max(r["start"] for r in timed[i:i+SENDERS]) <
                          min(r["ack"] for r in timed[i:i+SENDERS]) for i in range(0,len(timed),SENDERS))
            return dict(**boundary, records=records, events=events, db=db, issues=issues, example=example,
                        disconnects=disconnects, max_abs_lag_ms=width, overlapping_bursts=overlap,
                        schedule_ok=width<=50 and overlap==bursts, stats=stats)
        finally:
            for task in readers:
                task.cancel()
            await asyncio.gather(*readers, return_exceptions=True)
            await asyncio.gather(*(ws.close() for ws in sockets), return_exceptions=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--smoke", action="store_true", help="Tiny correctness probe, not timing evidence")
    args = parser.parse_args()
    if not __debug__ or not labkit.RUST.is_file():
        raise SystemExit("Requires enabled assertions and the lab release binary")
    plan = ([(8, a) for a in ORDER[:2]] if args.smoke else
            [(n, a) for n in [50, 200] for a in ORDER])
    lab = Path(tempfile.mkdtemp(dir=labkit.REPO/".codex_tmp", prefix="group-ab-scale-"))
    print("Lab:", lab, flush=True)
    labkit.copy_sources(lab)
    key = secrets.token_hex(32)
    with labkit.cluster(lab, statement_stats=True) as (url, pg):
        env = labkit.setup_fixture(lab, url, key)
        with psycopg.connect(**pg, dbname=labkit.DB, autocommit=True) as c:
            c.execute("CREATE EXTENSION pg_stat_statements")
            rooms = [str(uuid.uuid4()) for _ in plan]
            labkit.seed(c, rooms, [n+SENDERS for n,_ in plan])
            # Match already-initialized external browser sessions rather than
            # timing first-use normalization of every synthetic auth row.
            c.execute("""UPDATE app.sessions SET device_label='Chrome on Windows',
                user_agent='Mozilla/5.0 (Windows NT 10.0) Chrome/132.0', ip_address='192.0.2.1',
                idle_expires_at=last_seen_at+interval '30 minutes'
                WHERE user_id BETWEEN %s AND %s""",
                      (labkit.FIRST, labkit.FIRST+max(n for n,_ in plan)+SENDERS-1))
            for idx, (n, arm) in enumerate(plan):
                if psutil.virtual_memory().available < 1536 * 1024**2:
                    raise RuntimeError("insufficient free memory for next local trial")
                print(f"Round {idx+1}/{len(plan)}: {n} peers, {arm}", flush=True)
                with labkit.server(lab, env, arm, idx) as (base, p):
                    try:
                        report = asyncio.run(traffic(base, p, rooms[idx], labkit.tokens(key,n+SENDERS),
                                                     c, 2 if args.smoke else BURSTS))
                    except SetupError as exc:
                        report = dict(setup_error=str(exc))
                report.update(arm=arm, peers=n, room=rooms[idx], round=idx+1)
                with gzip.open(lab/f"round-{idx+1:02d}.json.gz","xt",encoding="utf-8") as out:
                    json.dump(report, out, separators=(",",":"))
                if "setup_error" in report:
                    print("NO MEASUREMENTS:", report["setup_error"], flush=True)
                else:
                    print(report["issues"], f'lag {report["max_abs_lag_ms"]:.1f} ms; '
                          f'overlap {report["overlapping_bursts"]}', flush=True)
    print("Cluster stopped; binary SHA-256", hashlib.sha256(labkit.RUST.read_bytes()).hexdigest())


if __name__ == "__main__":
    main()
