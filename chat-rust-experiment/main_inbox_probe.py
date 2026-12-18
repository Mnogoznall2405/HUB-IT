"""Hold delivery, not message creation, until a subscribed reader has received the text."""
import asyncio
import json
import secrets
import sys
import tempfile
from contextlib import AsyncExitStack
from pathlib import Path

import httpx
import psycopg

sys.path.insert(0, str(Path(__file__).resolve().parent))
import badge_matrix as b
from route_rehearsal import socket_authors


async def check(lab, env, db, creds, polling):
    a, kit = b.a, b.kit
    room, = a.make_rooms(db, [4])
    # Give each round its own reader, so its global unread summary is unambiguous.
    reader = 2 + int(polling)
    url_path = a.ROOT + f"/conversations/{room}"
    config = dict(env, CHAT_LAB_RECOVER_EVENTS=str(int(polling)),
                  CHAT_DELIVERY_STATE_AFTER_SEND_ENABLED=str(int(not polling)))
    async with AsyncExitStack() as stack:
        base, _ = stack.enter_context(kit.server(lab, config, "python", f"inbox-{reader}"))
        client = await stack.enter_async_context(httpx.AsyncClient(
            base_url=base, headers=a.headers(creds[reader]), trust_env=False))
        a.payload(await client.get(url_path))
        inbox = await b.connect(stack, base, room, creds[reader])
        send = await socket_authors(stack, base, creds, room)
        body = a.msg("delayed delivery @all")
        with db.transaction():
            db.execute("SELECT pg_advisory_xact_lock(hashtextextended('hubit:delivery:' || %s::text,0))", (room,))
            message = await send(0, body)
            mid = message["id"]
            assert await b.until(lambda: len(inbox.messages) == 1, 4)
            assert await b.until(lambda: db.execute("""SELECT count(*) FROM pg_locks
                WHERE locktype='advisory' AND NOT granted""").fetchone()[0] > 0, 5)
            await asyncio.sleep(.6)
            early = [v[:2] for v in inbox.sidebar]
        assert b.f.wait_jobs(db, [room]) == {"delivered": 1}
        states = db.execute("""SELECT last_read_seq, unread_count, unread_mention_count
            FROM chat.chat_conversation_user_state WHERE conversation_id=%s ORDER BY user_id""",
            (room,)).fetchall()
        assert states == [(1, 0, 0)] + [(0, 1, 1)] * 3
        await b.until(lambda: b.right_end(inbox, (1, 1, 1), 1, 1, mid), 4)
        await asyncio.sleep(.25)
        detail = a.payload(await client.get(url_path))
        ok = bool(b.right_end(inbox, (1, 1, 1), 1, 1, mid)) and not early
        assert [m[:3] for m in inbox.messages] == [(mid, body["body"], 1)]
        return dict(ok=ok and detail["unread_count"] == detail["unread_mention_count"] == 1,
                    before_commit=early, sidebar=[v[:2] for v in inbox.sidebar],
                    summary=[v[:3] for v in inbox.badges], states=states, text_frames=len(inbox.messages),
                    api=[detail["unread_count"], detail["unread_mention_count"]])


def main():
    a, kit = b.a, b.kit
    assert __debug__
    lab = Path(tempfile.mkdtemp(prefix="group-ab-inbox-main-", dir=a.TMP))
    kit.copy_sources(lab)
    b.f.push.local_preferences(lab)
    key = secrets.token_hex(32)
    cases = {}
    with kit.cluster(lab) as (url, pg):
        env = kit.setup_fixture(lab, url, key)
        with psycopg.connect(**pg, dbname=kit.DB, autocommit=True) as db:
            kit.seed(db, [a.uid()], [4])
            creds = kit.tokens(key, 4)
            for polling in (False, True):
                name = "poller" if polling else "after_ack"
                cases[name] = asyncio.run(check(lab, env, db, creds, polling))
                print(name, json.dumps(cases[name]), flush=True)
                # The next reader also belongs to this group. Exclude it from subsequent totals.
                if not polling:
                    db.execute("UPDATE chat.chat_members SET left_at=now() WHERE user_id=%s", (a.FIRST + 3,))
    assert not (lab / "pgdata/postmaster.pid").exists()
    sources = ["api/v1/chat/_common.py", "chat/event_outbox_service.py", "chat/realtime_side_effects.py",
               "chat/realtime_publisher.py", "chat/chat_delivery_state.py", "chat/realtime.py", "chat/service.py"]
    a.dump(lab / "inbox.json", dict(cluster_stopped=True, cases=cases, driver=b.f.sha(Path(__file__)),
        sources={name: b.f.sha(lab / "WEB-itinvent/backend" / name) for name in sources}))
    print(lab / "inbox.json")
    return int(not all(case["ok"] for case in cases.values()))


if __name__ == "__main__":
    sys.exit(main())
