"""Sustained WS sends, HTTP history and inbox checks on an isolated two-node PG fixture."""
import argparse
import asyncio
import json
import secrets
import shutil
import sys
import tempfile
import time
from contextlib import AsyncExitStack
from pathlib import Path

import httpx
import psycopg
import psutil

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import badge_matrix as b
from route_evidence import pct
from route_rehearsal import socket_authors

a, kit = b.a, b.kit


async def exercise(lab, env, db, creds, room, seconds, *, peers=200, renew=None, wave_size=1):
    samples = []
    times = {k: [] for k in ("ack", "text", "badge", "history")}
    expected = []
    lag_ms = []
    metrics = []
    async with AsyncExitStack() as stack:
        nodes = []
        for name, recover in (("writer", "1"), ("reader", "0")):
            config = dict(env, CHAT_REALTIME_TRANSPORT="postgres", CHAT_LAB_RECOVER_EVENTS=recover)
            if wave_size > 1:
                config["CHAT_LAB_TIMING"] = "1"
            url, proc = stack.enter_context(kit.server(lab, config, "python", name))
            nodes.append((url, psutil.Process(proc.pid)))
        writer, reader = (node[0] for node in nodes)
        async def attach():
            connections = await stack.enter_async_context(AsyncExitStack())
            send = await socket_authors(connections, writer, creds, room)
            boxes = {u: await b.connect(connections, reader, room, creds[u]) for u in range(4, peers + 4)}
            return connections, send, boxes

        connections, send, boxes = await attach()
        reconnect_ms = None
        # History is sampled at the default 5 s server keep-alive boundary.
        # Measure fresh HTTP requests rather than racing a connection close.
        api = await stack.enter_async_context(httpx.AsyncClient(
            trust_env=False, timeout=10, limits=httpx.Limits(max_keepalive_connections=0),
        ))
        path = a.ROOT + f"/conversations/{room}/messages"
        start = time.perf_counter()
        # One wave per second. Check and discard completed windows to bound client memory.
        for index in range(seconds + 1):
            await asyncio.sleep(max(0, start + index - time.perf_counter()))
            if renew and index == seconds // 2:
                # Reconnect the synthetic clients before the one-hour fixture
                # credentials expire. Keep both nodes and the same room live.
                before = time.perf_counter()
                assert all(not box.messages for box in boxes.values())
                await connections.aclose()
                creds = renew()
                connections, send, boxes = await attach()
                reconnect_ms = round((time.perf_counter() - before) * 1000, 2)
            if index % 10 == 0:
                assert shutil.disk_usage(lab).free > 1024**3
                samples.append([index, *(p.memory_info().rss for _, p in nodes)])
                if index % 120 == 0:
                    print("Elapsed", index, "RSS MiB", [round(x / 2**20, 1) for x in samples[-1][1:]], flush=True)
            first = len(expected) + 1
            batch = []
            sent = time.perf_counter()
            lag_ms.append(max(0, sent - start - index) * 1000)
            for seq in range(first, first + wave_size):
                author = (seq - 1) % 4
                payload = a.msg(f"soak-{seq} @group-lab-4")
                message = await send(author, payload)
                times["ack"].append((time.perf_counter() - sent) * 1000)
                assert message["conversation_seq"] == seq and message["body"] == payload["body"]
                mid = message["id"]
                expected.append((mid, seq))
                batch.append((mid, payload["body"], seq))

            def caught_up():
                return all(len(box.messages) >= wave_size and b.right_end(
                    box, (seq, 1, seq if uid == 4 else 0), seq, seq if uid == 4 else 0, mid,
                ) for uid, box in boxes.items())

            assert await b.until(caught_up, 10), f"did not converge at {seq}"
            for uid, box in boxes.items():
                assert [entry[:3] for entry in box.messages] == batch
                assert all(first - 1 <= entry[0] <= seq for entry in box.badges)
                assert all(x[0] <= y[0] and x[2] <= y[2] for x, y in zip(box.badges, box.badges[1:]))
            for offset in range(wave_size):
                target = first + offset
                text_at = max(box.messages[offset][3] for box in boxes.values())
                badge_at = max(next(stamp for n, _, mentions, stamp in box.badges
                                    if n >= target and (uid != 4 or mentions >= target))
                               for uid, box in boxes.items())
                times["text"].append((text_at - sent) * 1000)
                times["badge"].append((badge_at - sent) * 1000)
            for box in boxes.values():
                box.messages.clear()
                box.badges.clear()
                box.sidebar.clear()
            if index % 5 == 0:
                before = time.perf_counter()
                # A cursor avoids comparing a deliberately cached first page with the live tail.
                params = {"after_message_id": expected[-2][0]} if seq > 1 else {}
                history = a.payload(await api.get(reader + path, headers=a.headers(creds[4 + index // 5 % peers]),
                                                  params=params))
                times["history"].append((time.perf_counter() - before) * 1000)
                assert [(m["id"], m["conversation_seq"]) for m in history["items"]] == [(mid, seq)]
            if index % 60 == 0:
                retry = a.payload(await api.post(writer + path, json=payload, headers=a.headers(creds[author])))
                assert retry["id"] == mid
                if wave_size > 1:
                    for role, base in (("writer", writer), ("reader", reader)):
                        stats = a.payload(await api.get(base + "/_lab/timing", headers=a.headers(creds[0])))
                        assert stats["slow_consumer_disconnects"] == stats["queue_full_count"] == 0
                        metrics.append(dict(second=index, role=role, **{k: stats[k] for k in (
                            "cpu_ms", "event_loop_lag_ms_p95", "event_loop_lag_ms_max", "queue_wait_ms_p95",
                            "socket_send_ms_p95", "relay_db_dispatch_lag_ms_p95", "queue_full_count",
                            "slow_consumer_disconnects")}))
        elapsed = time.perf_counter() - start
        assert b.f.wait_jobs(db, [room]) == {"delivered": len(expected)}
        assert db.execute("SELECT id,conversation_seq FROM chat.chat_messages WHERE conversation_id=%s "
                          "ORDER BY conversation_seq", (room,)).fetchall() == expected
        assert db.execute("""SELECT count(*) FROM chat.chat_conversation_user_state
            WHERE conversation_id=%s AND user_id>=%s AND unread_count=%s AND last_read_seq=0
            AND unread_mention_count=CASE WHEN user_id=%s THEN %s ELSE 0 END""",
            (room, kit.FIRST + 4, seq, kit.FIRST + 4, seq)).fetchone()[0] == peers
        queued = db.execute("""SELECT count(*),count(DISTINCT message_id),count(*) FILTER(WHERE is_mention)
            FROM chat.chat_push_outbox WHERE conversation_id=%s AND status='queued'""", (room,)).fetchone()
        assert queued == ((peers + 3) * seq, seq, seq)
        await asyncio.sleep(.5)
        assert all(not box.messages for box in boxes.values())
        return dict(seconds=round(elapsed, 2), peers=peers, sent=seq, delivered=seq * peers, push=queued[0], retries=index // 60 + 1,
                    wave_size=wave_size, offered_lag_ms=pct(lag_ms), max_lag_ms=round(max(lag_ms), 2), metrics=metrics,
                    history=len(times["history"]), reconnect_ms=reconnect_ms, rss_bytes=samples,
                    ms={k: pct(v) for k, v in times.items()})


def main():
    assert __debug__
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--smoke", action="store_true")
    mode.add_argument("--hour", action="store_true")
    mode.add_argument("--waves", action="store_true", help="15 minutes of four ordered messages per second, reconnect at midpoint.")
    parser.add_argument("--peers", type=int, choices=(50, 200), default=200)
    args = parser.parse_args()
    assert shutil.disk_usage(kit.REPO).free > (3072 if args.peers == 200 else 1650) * 1024**2
    lab = Path(tempfile.mkdtemp(prefix="group-ab-soak-", dir=kit.REPO / ".codex_tmp"))
    print("Fixture:", lab, flush=True)
    kit.copy_sources(lab)
    b.f.push.local_preferences(lab)
    room, key = a.uid(), secrets.token_hex(32)
    with kit.cluster(lab) as (url, pg):
        env = kit.setup_fixture(lab, url, key)
        with psycopg.connect(**pg, dbname=kit.DB, autocommit=True) as db:
            assert Path(db.execute("SHOW data_directory").fetchone()[0]).resolve() == lab / "pgdata"
            assert db.execute("SELECT to_regclass('chat.chat_conversations') IS NOT NULL").fetchone()[0]
            members = args.peers + 4
            kit.seed(db, [room], [members])
            seconds = 12 if args.smoke else 3600 if args.hour else 900 if args.waves else 1800
            result = asyncio.run(exercise(lab, env, db, kit.tokens(key, members), room, seconds,
                                          peers=args.peers, wave_size=4 if args.waves else 1,
                                          renew=(lambda: kit.tokens(key, members)) if args.hour or args.waves else None))
    assert not (lab / "pgdata/postmaster.pid").exists()
    for name in ("writer", "reader"):
        log = (lab / f"server-{name}.log").read_text("utf8", errors="replace")
        assert "Traceback (most recent call last)" not in log and "async publish failed" not in log
    result.update(cluster_stopped=True, sources={name: b.f.sha(lab / "WEB-itinvent/backend/chat" / name)
                  for name in ("chat_notification_orchestrator.py", "notification_dispatcher.py",
                               "chat_delivery_state.py", "chat_conversation_read_store.py", "chat_serialization.py",
                               "chat_presence_service.py", "service.py", "realtime.py")})
    a.dump(lab / "soak.json", result)
    print("Stopped", result["sent"], result["ms"])


if __name__ == "__main__":
    main()
