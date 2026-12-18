"""Measure local WS fan-out with real queues, synthetic users and no network or database."""
import asyncio
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import group_ab as kit
from route_evidence import pct

CHAT = Path("WEB-itinvent/backend/chat")
SOURCES = ("realtime.py", "realtime_side_effects.py", "chat_serialization.py")
USERS = list(range(1, 201))
ROOM = "lab"


def inputs(service, summarize, profile):
    now = datetime(2025, 1, 1, tzinfo=timezone.utc)
    conversation = SimpleNamespace(id=ROOM, kind="group", title="Team", created_at=now,
                                   updated_at=now, last_message_at=now, last_message_id="m", last_message_seq=201)
    message = SimpleNamespace(id="m", sender_user_id=201, kind="text", body="\u0442\u0435\u0441\u0442 " * 30)
    users = {u: dict(id=u, full_name=f"User {u}", department="Example", username=f"user-{u}",
                     avatar_url=None, presence=dict(is_online=True, last_seen_at=None)) for u in USERS + [201]}
    members, states = [], {}
    for u in USERS:
        n = (u - 1) % profile
        members.append(SimpleNamespace(user_id=u, member_role="moderator" if n % 3 == 1 else "member", joined_at=now))
        states[u] = SimpleNamespace(last_read_seq=n, is_pinned=bool(n % 2), is_muted=bool(n % 3), muted_until=None)
    overview = summarize(members, users)

    def build():
        views, badges = {}, {}
        for u, state in states.items():
            n = state.last_read_seq
            view = service._serialize_conversation(
                session=None, conversation=conversation, current_user_id=u, users_by_id=users, members=members,
                state=state, last_message=message, unread_count=201 - n, unread_mention_count=n % 2,
                member_overview=overview,
            )
            view.update(slow_mode_seconds=0, members_send_files=True, viewer_restricted=n % 5 == 1,
                        viewer_restricted_until=None)
            views[u] = {"conversation": view, "reason": "message_created"}
            badges[u] = dict(messages_unread_total=201 - n, conversations_unread=1, mentions_unread_total=n % 2)
        return views, badges

    return build


async def profile_case(realtime, effects, build, groups, samples):
    manager = realtime.ChatRealtimeManager()
    assert manager._realtime_transport == "local"
    for u in USERS:
        c = realtime.ChatRealtimeConnection(id=str(u), user_id=u, websocket=None, inbox_subscribed=True)
        manager._connections[c.id] = c
        manager._user_connection_ids[u] = {c.id}

    async def updates(**kwargs):
        return views

    async def summaries(ids):
        return badges

    effects.chat_realtime = manager
    effects._get_conversation_updates_for_users = updates
    effects._get_unread_summaries = summaries
    text = dict(conversation_id=ROOM, body="sample " * 30, sender_user_id=201, kind="text",
                sender={"id": 201, "full_name": "Author"}, attachments=[], reactions=[])
    samples_ms = {k: [] for k in ("build", "inbox", "text", "duplicate", "queue_until_drain")}
    digest = hashlib.sha256()
    for index in range(-5, samples):
        start = time.perf_counter()
        views, badges = build()
        built = time.perf_counter()
        await effects.publish_inbox_meta_after_message_created(
            conversation_id=ROOM, message_id="m", member_user_ids=USERS, wait_for_relay=True,
        )
        inbox = time.perf_counter()
        text["id"] = str(index)
        for _ in range(2):
            await manager.publish_user_events(user_ids=USERS, event_type="chat.message.created",
                                              payload=text, conversation_id=ROOM, distribute=False)
            if not _:
                first = time.perf_counter()
        done = time.perf_counter()
        distinct = [set(), set()]
        oldest = done
        size = 0
        for c in manager._connections.values():
            assert c.outbound_queue.qsize() == 3
            for pos, kind in enumerate(("chat.conversation.updated", "chat.unread.summary", "chat.message.created")):
                body, key, enqueued, _ = c.outbound_queue.get_nowait()
                c.outbound_queue.task_done()
                oldest = min(oldest, enqueued)
                if key:
                    body = c.coalesce_latest.pop(key)
                    c.pending_volatile_keys.remove(key)
                if pos < 2:
                    distinct[pos].add(body)
                if index in (0, samples - 1):
                    parsed = json.loads(body)
                    assert parsed["type"] == kind
                    assert parsed["payload"] == (views[c.user_id], badges[c.user_id], text)[pos]
                    size += len(body.encode("utf8"))
                    digest.update(json.dumps(parsed["payload"], separators=(",", ":")).encode())
        assert [len(x) for x in distinct] == [groups, groups]
        if index >= 0:
            for key, duration in zip(samples_ms, (built-start, inbox-built, first-inbox, done-first, done-oldest)):
                samples_ms[key].append(round(duration * 1000, 4))
        await asyncio.sleep(0)
    assert all(c.durable_duplicates_suppressed == samples + 5 for c in manager._connections.values())
    assert not manager._queue_full_count and not manager._slow_consumer_disconnects
    return dict(ms={k: pct(v) for k, v in samples_ms.items()}, groups=groups, wire_bytes=size,
                payloads=digest.hexdigest(), samples=samples, queue_full=0, slow_disconnects=0)


async def measure():
    from backend.chat import realtime, realtime_side_effects
    from backend.chat.chat_serialization import summarize_members
    from backend.chat.service import chat_service

    return {str(n): await profile_case(realtime, realtime_side_effects,
                                       inputs(chat_service, summarize_members, n), n, 100)
            for n in (1, 12, 200)}


def run():
    lab = Path.cwd()
    assert lab.name.startswith("group-ab-fanout-") and not (lab / ".env").exists()
    sys.path[:0] = [str(lab / "WEB-itinvent"), str(lab)]
    result = asyncio.run(measure())
    hashes = {name: hashlib.sha256((lab / CHAT / name).read_bytes()).hexdigest() for name in SOURCES}
    print(json.dumps(dict(cases=result, hashes=hashes)))


def main():
    assert __debug__
    lab = Path(tempfile.mkdtemp(prefix="group-ab-fanout-", dir=kit.REPO / ".codex_tmp"))
    print("Fixture:", lab, flush=True)
    kit.copy_sources(lab)
    env = dict(kit.system_env(), APP_ENV="test", CHAT_REALTIME_TRANSPORT="local",
               CHAT_ENABLED="0", REDIS_URL="", APP_DATABASE_URL="", CHAT_DATABASE_URL="")
    for arm in ("BAAB" if "--compare" in sys.argv else "B"):
        if arm == "A" and not (lab / "control").exists():
            subprocess.run([kit.REPO.parent / "tools/git-portable/cmd/git.exe", "apply",
                            HERE / "fanout-control.patch"], check=True, cwd=lab,
                           env=dict(env, GIT_CEILING_DIRECTORIES=str(lab.parent)))
            (lab / "control").touch()
        if arm == "B" and (lab / "control").exists():
            for name in SOURCES:
                (lab / CHAT / name).write_bytes((kit.REPO / CHAT / name).read_bytes())
        result = subprocess.run([sys.executable, "-I", "-B", __file__, "run"], cwd=lab, env=env,
                                capture_output=True, timeout=120)
        if result.returncode:
            print(result.stderr.decode(errors="replace").splitlines()[-1][:130])
            result.check_returncode()
        data = json.loads(result.stdout.splitlines()[-1])
        with (lab / "profiles.jsonl").open("a", encoding="ascii") as out:
            print(json.dumps(dict(arm=arm, **data)), file=out)
        for n, case in data["cases"].items():
            print(arm, n, {key: row["p95"] for key, row in case["ms"].items()}, flush=True)


if __name__ == "__main__":
    run() if sys.argv[1:] == ["run"] else main()
