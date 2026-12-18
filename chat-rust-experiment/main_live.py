"""Connected-reader controls on the unpatched Python server, local and PostgreSQL."""
import argparse
import asyncio
import hashlib
import json
import secrets
import subprocess
import sys
import tempfile
from contextlib import AsyncExitStack
from pathlib import Path

import httpx
import psycopg
import websockets

sys.path.insert(0, str(Path(__file__).resolve().parent))
import badge_matrix as b
from route_rehearsal import socket_authors


def setup_counts(db):
    # Aggregate only: distinguish fixture expiry from a failed connection.
    active, eligible, total = db.execute("""SELECT
        count(*) FILTER (WHERE is_active AND status='active'),
        count(*) FILTER (WHERE is_active AND status='active'
                         AND expires_at > now() AND idle_expires_at > now()),
        count(*) FROM app.sessions WHERE user_id BETWEEN %s AND %s""",
        (b.a.FIRST + 4, b.a.FIRST + 203)).fetchone()
    return {"active": active, "within_expiry": eligible, "total": total}


async def live(lab, env, db, creds, remote, *, bursts=8):
    a, kit = b.a, b.kit
    total = 4 * (bursts + 1)
    room, = a.make_rooms(db, [204])
    transport = "postgres" if remote else "local"
    async with AsyncExitStack() as stack:
        config = dict(env, CHAT_REALTIME_TRANSPORT=transport, CHAT_LAB_TIMING="1", CHAT_LAB_RECOVER_EVENTS="1")
        base, _ = stack.enter_context(kit.server(lab, config, "python", transport))
        reader = base
        if remote:
            reader, _ = stack.enter_context(kit.server(lab, dict(config, CHAT_LAB_RECOVER_EVENTS="0"),
                                                       "python", "reader"))
        authors = await socket_authors(stack, base, creds, room)
        # A second tab of reader 4 is in the room on the writer; neither tab may lose or double text.
        if remote:
            local = await b.connect(stack, base, room, creds[4])
            db.execute("""INSERT INTO chat.chat_conversation_user_state
                (conversation_id,user_id,last_read_seq,unread_count,unread_mention_count,
                 is_pinned,is_muted,is_archived,updated_at)
                VALUES (%s,%s,0,0,0,true,false,false,now())""", (room, a.FIRST + 5))
            dual = await stack.enter_async_context(websockets.connect(
                base.replace("http:", "ws:") + a.ROOT + "/ws", proxy=None, compression=None,
                additional_headers=a.headers(creds[5]), close_timeout=1))
            await dual.send(json.dumps(dict(type="chat.subscribe_conversation", request_id="dual",
                                               conversation_id=room, payload={})))
            async with asyncio.timeout(8):
                while True:
                    event = json.loads(await dual.recv())
                    if event.get("request_id") == "dual":
                        assert event["type"] == "chat.command.ok"
                        break
            same_user = b.Inbox(room)
            await dual.send(json.dumps(dict(type="chat.subscribe_inbox", request_id="sidebar", payload={})))
            pinned = []

            async def watch_dual():
                async for raw in dual:
                    event = json.loads(raw)
                    if event.get("conversation_id") != room:
                        continue
                    if event["type"] == "chat.message.created":
                        same_user.messages.append((event["payload"]["id"],))
                    if event["type"] == "chat.conversation.updated":
                        pinned.append(event["payload"]["conversation"]["is_pinned"])

            watcher = asyncio.create_task(watch_dual())
        # Keep one ordered author per wave. Do not assume concurrent independent sends leave in commit order.
        turn = asyncio.Condition()
        index = 0

        wave_ids = {}

        async def ordered_send(i, data):
            nonlocal index
            async with turn:
                await turn.wait_for(lambda: index % 4 == i)
                message = await authors(i, data)
                if env.get("CHAT_LAB_WAVES") == "1":
                    wave_ids[hashlib.sha256(message["id"].encode()).hexdigest()[:16]] = message["conversation_seq"]
                index += 1
                turn.notify_all()
                return message

        initial = setup_counts(db)
        data = await b.load(reader, base, db, creds, 200, bursts, room=room, socket_send=ordered_send,
                            timeline=env.get("CHAT_LAB_WAVES") == "1")
        data["reader_setup"] = {"before": initial, "after": setup_counts(db)}
        data["transport"] = transport
        if remote:
            watcher.cancel()
            await asyncio.gather(watcher, return_exceptions=True)
            data["local_copies"] = [len(local.messages), len(same_user.messages)]
            data["pinned_preserved"] = bool(pinned) and all(pinned)
            data["ok"] &= data["pinned_preserved"]
            data["ok"] &= data["local_copies"] == [total, total] and (
                [m[0] for m in local.messages] == [m[0] for m in same_user.messages])
        async with httpx.AsyncClient(trust_env=False, headers=a.headers(creds[0])) as h:
            data["timing"] = [a.payload(await h.get(url + "/_lab/timing")) for url in dict.fromkeys([base, reader])]
        if wave_ids:
            data["sequence"] = wave_ids
        if data["ok"]:
            assert data["push"]["rows"] == total * 203 and data["jobs"] == {"delivered": total}
            assert all(t["slow_consumer_disconnects"] == 0 for t in data["timing"])
            assert data["final_badges_and_sidebars"] == data["text_clients"] == 200
            assert db.execute("""SELECT count(*) FROM chat.chat_conversation_user_state
                WHERE conversation_id=%s AND user_id>=%s AND last_read_seq=0 AND unread_count=%s
                AND unread_mention_count=CASE WHEN user_id=%s THEN %s ELSE 0 END""",
                (room, a.FIRST + 4, total, a.FIRST + 4, total)).fetchone()[0] == 200
        return data


def main():
    a, kit = b.a, b.kit
    assert __debug__
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--remote", action="store_true")
    parser.add_argument("--without-grouping", action="store_true")
    parser.add_argument("--batch-relay", action="store_true", help="Rehearse the rejected relay batch in a lab copy.")
    args = parser.parse_args()
    lab = Path(tempfile.mkdtemp(prefix="group-ab-main-live-", dir=a.TMP))
    print("Fixture:", lab, flush=True)
    kit.copy_sources(lab)
    if args.batch_relay:
        subprocess.run([b.f.GIT, "apply", "--whitespace=nowarn", kit.HERE / "batch-relay.patch"],
                       cwd=lab, check=True, env=dict(kit.system_env(), GIT_CEILING_DIRECTORIES=str(lab.parent)))
    if args.without_grouping:
        subprocess.run([b.f.GIT, "apply", "--reverse", "--whitespace=nowarn", kit.HERE / "inbox-views.patch"],
                       cwd=lab, check=True, env=dict(kit.system_env(), GIT_CEILING_DIRECTORIES=str(lab.parent)))
    b.f.push.local_preferences(lab)
    key = secrets.token_hex(32)
    cases = []
    with kit.cluster(lab, statement_stats=True) as (url, pg):
        env = kit.setup_fixture(lab, url, key)
        with psycopg.connect(**pg, dbname=kit.DB, autocommit=True) as db:
            db.execute("CREATE EXTENSION pg_stat_statements")
            kit.seed(db, [a.uid()], [204])
            db.execute("""UPDATE app.sessions SET device_label='Chrome on Windows',
                       user_agent='Mozilla/5.0 (Windows NT 10.0) Chrome/132.0',ip_address='192.0.2.1',
                       idle_expires_at=last_seen_at+interval '30 minutes' WHERE user_id BETWEEN %s AND %s""",
                       (a.FIRST, a.FIRST+203))
            for remote in ((True,) if args.remote else (False, True)):
                data = asyncio.run(live(lab, env, db, kit.tokens(key, 204), remote))
                log = "".join(p.read_text("utf8", errors="replace") for p in
                              [lab / f"server-{data['transport']}.log"] + ([lab / "server-reader.log"] if remote else []))
                data["publish_errors"] = log.count("async publish failed")
                data["ok"] &= not data["publish_errors"] and "Traceback (most recent call last)" not in log
                print(data["transport"], data["ok"], data.get("phase"), data.get("percentiles"), flush=True)
                cases.append(data)
    assert not (lab / "pgdata/postmaster.pid").exists()
    a.dump(lab / "live.json", dict(cluster_stopped=True, cases=cases, driver=b.f.sha(Path(__file__)),
        launcher=b.f.sha(kit.HERE / "lab_python.py"), serial_relay=not args.batch_relay,
        sources={p:b.f.sha(lab / "WEB-itinvent/backend" / p) for p in (
            "chat/realtime.py", "chat/event_outbox_service.py", "chat/service.py", "api/v1/chat/_common.py",
            "chat/message_persistence.py", "chat/chat_notification_orchestrator.py", "chat/notification_dispatcher.py",
            "services/session_service.py",
            "chat/realtime_publisher.py", "chat/realtime_side_effects.py", "chat/chat_delivery_state.py")}))
    return int(not all(case["ok"] for case in cases))


if __name__ == "__main__":
    sys.exit(main())
