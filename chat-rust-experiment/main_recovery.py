"""Kill only disposable local writers; keep the remote inbox subscribed across recovery."""
import asyncio
import json
import secrets
import sys
import tempfile
import time
from contextlib import AsyncExitStack
from pathlib import Path

import httpx
import psycopg

sys.path.insert(0, str(Path(__file__).resolve().parent))
import badge_matrix as b
from route_rehearsal import socket_authors


a, kit = b.a, b.kit


def jobs(db, room):
    return dict(db.execute("""SELECT status, count(*) FROM chat.chat_event_outbox
        WHERE conversation_id=%s GROUP BY status""", (room,)).fetchall())


async def exercise(lab, env, db, creds, report):
    async with AsyncExitStack() as stack:
        observer, _ = stack.enter_context(kit.server(lab, env, "python", "observer"))
        api = await stack.enter_async_context(httpx.AsyncClient(trust_env=False, timeout=12))
        for index, stage in enumerate(("commit", "relay", "inbox", "scheduled")):
            room, = a.make_rooms(db, [4])
            path = a.ROOT + f"/conversations/{room}"
            data = a.msg("recover-" + stage + " @all")
            reader = a.headers(creds[1])
            inbox = await b.connect(stack, observer, room, creds[1])
            config = dict(env, CHAT_LAB_CRASH_STAGE=stage, CHAT_DELIVERY_STATE_AFTER_SEND_ENABLED=str(int(stage == "inbox")))
            with kit.server(lab, config, "python", stage) as (writer, proc):
                if stage == "scheduled":
                    db.execute("""INSERT INTO chat.chat_scheduled_messages
                        (id,conversation_id,sender_user_id,body,body_format,scheduled_for,status,attempt_count,created_at,updated_at)
                        VALUES (%s,%s,%s,%s,'plain',now(),'scheduled',0,now(),now())""",
                        (a.uid(), room, a.FIRST, data["body"]))
                else:
                    try:
                        response = await api.post(writer + path + "/messages", headers=a.headers(creds[0]), json=data)
                        assert response.status_code == 200 and stage != "commit"
                    except httpx.TransportError:
                        pass  # A crash may preempt the HTTP response.
                assert await b.until(lambda: proc.poll() is not None, 12)
                assert proc.returncode == 72
            (mid, seq), = db.execute("""SELECT id,conversation_seq FROM chat.chat_messages
                WHERE conversation_id=%s""", (room,)).fetchall()
            assert seq == 1
            if stage == "scheduled":
                assert db.execute("""SELECT status,sent_message_id FROM chat.chat_scheduled_messages
                    WHERE conversation_id=%s""", (room,)).fetchall() == [("sent", mid)]
            before = jobs(db, room)
            assert before == ({"processing": 1} if stage == "inbox" else {"queued": 1}), before
            start = time.monotonic()
            with kit.server(lab, dict(env, CHAT_LAB_RECOVER_EVENTS="1"), "python", "restart-" + stage) as (base, _):
                expected = {"delivered": 5 if stage == "scheduled" else 1}
                assert await b.until(lambda: jobs(db, room) == expected, 30), jobs(db, room)
                goal = (index + 1,) * 3
                assert await b.until(lambda: b.right_end(inbox, goal, 1, 1, mid), 6)
                elapsed = round(time.monotonic() - start, 3)
                if stage == "commit":
                    async with AsyncExitStack() as authors:
                        send = await socket_authors(authors, base, creds, room)
                        for _ in range(2):
                            assert a.payload(await api.post(base + path + "/messages",
                                headers=a.headers(creds[0]), json=data))["id"] == mid
                            assert (await send(0, data))["id"] == mid
                if stage == "scheduled":
                    assert await b.until(lambda: len(inbox.messages) == 1, 5)
                history = a.payload(await api.get(observer + path + "/messages", headers=reader))
                assert [(item["id"], item["conversation_seq"]) for item in history["items"]] == [(mid, 1)]
                detail = a.payload(await api.get(observer + path, headers=reader))
                assert detail["unread_count"] == detail["unread_mention_count"] == 1
                states = db.execute("""SELECT last_read_seq,unread_count,unread_mention_count
                    FROM chat.chat_conversation_user_state WHERE conversation_id=%s ORDER BY user_id""",
                    (room,)).fetchall()
                assert states == [(1, 0, 0)] + [(0, 1, 1)] * 3
                push = b.f.push.verify_queue(db, room, b.f.push.expected_rows(mid, 0, data["body"], [1, 2, 3], [1, 2, 3]))
                assert len(inbox.messages) <= 1 and all(item[0] == mid for item in inbox.messages)
                if stage == "relay":
                    assert not inbox.messages
                result = dict(before=before, after=jobs(db, room), states=states, push=push,
                              recovery_sec=elapsed, sidebar=inbox.sidebar[-1][:2], summary=inbox.badges[-1][:3],
                              history_seq=[1], live_created=len(inbox.messages), retries=4 if stage == "commit" else 0)
                assert result["after"] == expected
                report[stage] = result
                print(stage, json.dumps(result), flush=True)


def main():
    assert __debug__
    lab = Path(tempfile.mkdtemp(prefix="group-ab-recovery-", dir=a.TMP))
    print("Fixture:", lab, flush=True)
    kit.copy_sources(lab)
    b.f.push.local_preferences(lab)
    key = secrets.token_hex(32)
    report = dict(cases={}, ok=False, driver=b.f.sha(Path(__file__)), launcher=b.f.sha(kit.HERE / "lab_python.py"),
                  sources={name: b.f.sha(lab / "WEB-itinvent/backend/chat" / name) for name in (
                      "event_outbox_service.py", "message_persistence.py", "service.py", "realtime.py",
                      "realtime_side_effects.py", "scheduled_messages.py", "chat_notification_orchestrator.py")})
    try:
        with kit.cluster(lab) as (url, pg):
            env = kit.setup_fixture(lab, url, key)
            env.update(CHAT_REALTIME_TRANSPORT="postgres", CHAT_SCHEDULED_MESSAGES_ENABLED="1",
                       CHAT_SCHEDULED_MESSAGES_POLL_SEC="1", CHAT_EVENT_OUTBOX_PROCESSING_TIMEOUT_SEC="10",
                       CHAT_EVENT_OUTBOX_MAINTENANCE_SEC="1", CHAT_LAB_RECOVER_EVENTS="0")
            with psycopg.connect(**pg, dbname=kit.DB, autocommit=True) as db:
                kit.seed(db, [a.uid()], [4])
                asyncio.run(exercise(lab, env, db, kit.tokens(key, 4), report["cases"]))
                report["ok"] = len(report["cases"]) == 4
    finally:
        report["cluster_stopped"] = not (lab / "pgdata/postmaster.pid").exists()
        a.dump(lab / "recovery.json", report)
    assert report["ok"] and report["cluster_stopped"]


if __name__ == "__main__":
    main()
