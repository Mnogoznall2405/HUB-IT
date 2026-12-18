"""Matched group-text send paths, with the persisted push rows as a separate gate."""
import argparse
import asyncio
import gzip
import hashlib
import importlib.util
import json
import secrets
import sys
import tempfile
import time
import uuid
from pathlib import Path

import httpx
import psycopg
import psutil

sys.path.insert(0, str(Path(__file__).resolve().parent))
import group_ab as fixture
import group_scale as scale

PEERS = 200
NEW_RUST = fixture.REPO / ".codex_tmp/chat-rust-push-target/release/chatd-server.exe"
OLD_SHA = "9e95da8c63081dfd8c555a2ddc9cee5920002190b88df3bc6587e22c195ee377"
MENTION = "\u0412\u0430\u0441 \u0443\u043f\u043e\u043c\u044f\u043d\u0443\u043b\u0438: "
OPT_OUTS = {6: {"chat": False}, 7: {"chat_group": False, "chat": True},
            8: {"chat_group": True, "chat": False}}


def local_preferences(lab):
    spec = importlib.util.spec_from_file_location("group_fixture_store", lab/"local_store.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    file = lab/"data/local_store.db"
    return module.SQLiteLocalStore(data_dir=file.parent, db_path=file)


def set_preferences(store, values):
    for offset, prefs in values.items():
        assert store.set_entry("notification_preferences.json", str(fixture.FIRST+offset), prefs)


def prepare_contract(c, room):
    for offset, muted, archived, expired in ((4, True, False, False), (5, False, True, False),
                                              (9, True, False, True)):
        c.execute("""INSERT INTO chat.chat_conversation_user_state
            (conversation_id,user_id,last_read_seq,unread_count,unread_mention_count,
             is_pinned,is_muted,muted_until,is_archived,updated_at)
            VALUES (%s,%s,0,0,0,false,%s, CASE WHEN %s THEN now()-interval '1 day'
            ELSE NULL END,%s,now())""", (room, fixture.FIRST+offset, muted, expired, archived))
    c.execute("""UPDATE chat.chat_members SET left_at=now()
        WHERE conversation_id=%s AND user_id=%s""", (room, fixture.FIRST+10))


def queue_rows(c, room):
    return c.execute("""SELECT message_id,recipient_user_id,channel,is_mention,title,body,status,
        attempt_count FROM chat.chat_push_outbox WHERE conversation_id=%s
        ORDER BY message_id,recipient_user_id,channel""", (room,)).fetchall()


def verify_queue(c, room, expected, deadline=10):
    end = time.monotonic()+deadline
    want = sorted(expected)
    while True:
        got = queue_rows(c, room)
        if got == want:
            return {"rows":len(got), "sha256":hashlib.sha256(json.dumps(
                got, ensure_ascii=True, separators=(",",":")).encode()).hexdigest()}
        if time.monotonic() >= end or len(got) >= len(want):
            raise ValueError(f"push mismatch: expected={len(want)}, actual={len(got)}, "
                             f"missing={len(set(want)-set(got))}, extra={len(set(got)-set(want))}; "
                             f"first missing={next(iter(set(want)-set(got)),None)!r}; "
                             f"first extra={next(iter(set(got)-set(want)),None)!r}")
        time.sleep(.1)


def expected_rows(mid, sender, body, recipients, mentions=()):
    preview = body if len(body)<=160 else body[:157].rstrip()+"..."
    return [(mid,fixture.FIRST+i,"chat",i in mentions,(MENTION if i in mentions else "")+"lab",
             f"group-lab-{sender}: {preview}","queued",0) for i in recipients]


def probe(base, c, room, creds):
    path = f"/api/v1/chat/conversations/{room}/messages"
    headers = lambda i: {"Authorization":"Bearer "+creds[i]}
    def data(text):
        return dict(kind="text",body_format="plain",body=text,client_message_id=str(uuid.uuid4()))
    with httpx.Client(base_url=base,trust_env=False,timeout=10) as client:
        assert client.get(path, headers=headers(11)).status_code == 200, "viewer cannot read"
        blocked = client.post(path, headers=headers(12), json=data("not a group member"))
        assert blocked.status_code in (403,404), f"non-member: HTTP {blocked.status_code}"
        jobs = []
        mids = []
        for sender,text,eligible,mentions in [
            (11,"plain "+"x"*180,{0,1,2,3,8,9},set()),
            (0,"hello @group-lab-4 @group-lab-5 @group-lab-6 @group-lab-7",
             {1,2,3,4,5,8,9,11},{4,5})]:
            payload = data(text)
            ack = client.post(path, headers=headers(sender), json=payload)
            ack.raise_for_status()
            mid = ack.json()["id"]
            assert ack.json()["client_message_id"] == payload["client_message_id"]
            mids.append(mid)
            jobs.extend(expected_rows(mid,sender,text,eligible,mentions))
            verify_queue(c,room,jobs)
            retry = client.post(path, headers=headers(sender), json=payload)
            assert retry.is_success and retry.json()["id"] == mid
        time.sleep(.75)
        queued = verify_queue(c,room,jobs)
        db = c.execute("""SELECT m.id,m.conversation_seq,count(e.id)
            FROM chat.chat_messages m LEFT JOIN chat.chat_event_outbox e
            ON e.message_id=m.id AND e.event_type='chat.message.delivery_state'
            WHERE m.conversation_id=%s GROUP BY m.id,m.conversation_seq ORDER BY m.conversation_seq""",
                       (room,)).fetchall()
        assert db == [(mids[0],1,1),(mids[1],2,1)]
        return dict(nonmember_http=blocked.status_code, custom_viewer_read_write=True,
                    messages=len(db), queue=queued)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--probe-only", action="store_true")
    parser.add_argument("--reference-only", action="store_true", help="Python policy check; no timings")
    args = parser.parse_args()
    assert __debug__, "requires live assertions"
    original = hashlib.sha256(fixture.RUST.read_bytes()).hexdigest()
    assert original == OLD_SHA
    reference = args.reference_only
    if not reference:
        fixture.RUST = NEW_RUST
        assert NEW_RUST.is_file(), "build the separate group push target"
    lab = Path(tempfile.mkdtemp(dir=fixture.REPO/".codex_tmp", prefix="group-ab-push-"))
    print("Lab:",lab,flush=True)
    fixture.copy_sources(lab)
    backend = lab/"WEB-itinvent/backend"
    files = sorted(p for p in backend.rglob("*") if p.is_file() and p.suffix in {".py",".ini",".sql"})
    fingerprint = hashlib.sha256()
    for path in files:
        fingerprint.update(path.relative_to(lab).as_posix().encode()+b"\0"+hashlib.sha256(path.read_bytes()).digest())
    (lab/"manifest.json").write_text(json.dumps(dict(original_rust_sha256=original,
        rust_sha256=None if reference else hashlib.sha256(NEW_RUST.read_bytes()).hexdigest(),
        backend_sha256=fingerprint.hexdigest(),backend_files=len(files),peers=PEERS,
        senders=scale.SENDERS,interval_per_burst_seconds=scale.PERIOD,
        warmup_bursts=scale.WARM_BURSTS,timed_bursts=scale.BURSTS),indent=2),encoding="utf-8")
    store = local_preferences(lab)
    set_preferences(store,OPT_OUTS)
    key = secrets.token_hex(32)
    probes = ["python"] if reference else ["python","rust"]
    arms = [] if args.probe_only or reference else list(scale.ORDER)
    rooms = [str(uuid.uuid4()) for _ in range(len(probes)+len(arms))]
    with fixture.cluster(lab,statement_stats=True) as (url,pg):
        env = fixture.setup_fixture(lab,url,key)
        env["CHAT_RUST_LAB_GROUP_PUSH"] = "1"
        with psycopg.connect(**pg,dbname=fixture.DB,autocommit=True) as c:
            c.execute("CREATE EXTENSION pg_stat_statements")
            # The spare room supplies a real, authenticated nonmember even in probe-only mode.
            fixture.seed(c,rooms+[str(uuid.uuid4())],
                         [12]*len(probes)+[PEERS+scale.SENDERS]*len(arms)+[13])
            c.execute("""UPDATE app.users SET role='viewer',use_custom_permissions=true,
                custom_permissions_json='[]' WHERE id=%s""",(fixture.FIRST+11,))
            c.execute("""UPDATE app.sessions SET role=CASE WHEN user_id=%s THEN 'viewer' ELSE role END,
                device_label='Chrome on Windows',user_agent='Mozilla/5.0 (Windows NT 10.0) Chrome/132.0',
                ip_address='192.0.2.1',idle_expires_at=last_seen_at+interval '30 minutes'
                WHERE user_id BETWEEN %s AND %s""",(fixture.FIRST+11,fixture.FIRST,fixture.FIRST+203))
            checks = {}
            for i,arm in enumerate(probes):
                prepare_contract(c,rooms[i])
                creds = fixture.tokens(key,13)
                viewer = fixture.jwt.decode(creds[11],key,algorithms=["HS256"])
                creds[11] = fixture.jwt.encode(dict(viewer, role="viewer"),key,algorithm="HS256")
                with fixture.server(lab,env,arm,"probe-"+arm) as (base,_):
                    checks[arm] = probe(base,c,rooms[i],creds)
                print("Contract",arm,checks[arm],flush=True)
            (lab/"contracts.json").write_text(json.dumps(checks,indent=2),encoding="utf-8")
            set_preferences(store,{i:{"chat_group":True} for i in OPT_OUTS})
            if arms:
                c.execute("""UPDATE app.users SET role='operator',custom_permissions_json=%s
                    WHERE id=%s""",(json.dumps(["chat.read","chat.write"]),fixture.FIRST+11))
                c.execute("UPDATE app.sessions SET role='operator' WHERE user_id=%s",(fixture.FIRST+11,))
            for i,arm in enumerate(arms):
                room=rooms[len(probes)+i]
                assert psutil.virtual_memory().available > 1536*1024**2
                print(f"Round {i+1}/{len(arms)} {arm}",flush=True)
                def push_boundary(timed):
                    rows, = c.execute("""SELECT count(*) FROM chat.chat_push_outbox
                        WHERE conversation_id=%s AND message_id=ANY(%s)""",
                        (room,[r["id"] for r in timed if r["id"]])).fetchone()
                    return {"timed_push_rows_before_retry":rows}
                with fixture.server(lab,env,arm,i) as (base,p):
                    try:
                        result = asyncio.run(scale.traffic(base,p,room,fixture.tokens(key,204),c,
                                             scale.BURSTS,on_timed_end=push_boundary))
                        want = [row for r in result["records"] if r["id"]
                                for row in expected_rows(r["id"],r["sender"],r["body"],
                                           (n for n in range(204) if n!=r["sender"]))]
                        try:
                            result["push"] = verify_queue(c,room,want)
                        except ValueError as exc:
                            result["push_error"] = str(exc)
                    except scale.SetupError as exc:
                        result = dict(setup_error=str(exc))
                result.update(arm=arm,peers=PEERS,room=room,round=i+1)
                with gzip.open(lab/f"round-{i+1:02}.json.gz","xt",encoding="utf-8") as out:
                    json.dump(result,out,separators=(",",":"))
                print({k:result[k] for k in ("issues","schedule_ok","push","setup_error","push_error")
                       if k in result}, flush=True)
    print("Cluster stopped",not (lab/"pgdata/postmaster.pid").exists(),flush=True)


if __name__ == "__main__":
    main()
