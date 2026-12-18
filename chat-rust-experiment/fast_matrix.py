"""Paired full-stack experiments. Only use freshly created loopback fixtures."""
import argparse
import asyncio
import collections
import gzip
import hashlib
import json
import math
import re
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from contextlib import AsyncExitStack, ExitStack
from pathlib import Path
from threading import Event, Thread

import httpx
import psycopg
import psutil
import websockets

sys.path.insert(0, str(Path(__file__).resolve().parent))
import acceptance as a
import group_ab as kit
import group_push_ab as push
import group_scale as scale


OLD = a.TARGET / "release/chatd-server.exe"
NEW = a.TMP / "chat-rust-fast-target/release/chatd-server.exe"
LANE = a.TMP / "chat-rust-lane-target/release/chatd-server.exe"
BRIDGE = a.TMP / "chat-rust-bridge-target/release/chatd-server.exe"
PATCH = kit.HERE / "fast-python.patch"
PY_LANE = kit.HERE / "lane-python.patch"
PY_BRIDGE = kit.HERE / "bridge-python.patch"
GIT = shutil.which("git") or r"C:\Project\tools\git-portable\cmd\git.exe"
PROFILES = ("python", "rust", "hybrid")


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def pct(values):
    values = sorted(values)
    return {f"p{q}": round(values[math.ceil(q * len(values) / 100) - 1], 2)
            for q in (50, 95, 99)} if values else {}


def patch_fixture(lab, patch=PATCH):
    assert lab.resolve().parent == a.TMP.resolve() and lab.name.startswith("group-ab-")
    # Never let git discover a parent working tree.
    env = dict(kit.system_env(), GIT_CEILING_DIRECTORIES=str(lab.parent))
    for check in (["--check"], []):
        subprocess.run([GIT, "apply", "--whitespace=nowarn", *check, patch], cwd=lab, env=env, check=True)


def sql_snapshot(c):
    # Only server statement families relevant to this experiment; no raw SQL/bind values written.
    rows = c.execute("""SELECT queryid,query,calls,total_exec_time FROM pg_stat_statements
        WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database()) AND toplevel
        AND query NOT ILIKE '%%pg_stat_statements%%'""").fetchall()
    totals = collections.defaultdict(lambda: [0, 0.0])
    for _, query, n, ms in rows:
        q = " ".join(query.lower().replace('"', '').split())
        for prefix, label in (("insert into chat.chat_conversation_user_state", "state_insert"),
                              ("update chat.chat_conversation_user_state", "state_update"),
                              ("insert into chat.chat_push_outbox", "push_insert"),
                              ("insert into chat.chat_message_mentions", "mention_insert"),
                              ("update chat.chat_conversations", "sequence_update"),
                              ("insert into chat.chat_messages", "message_insert")):
            if q.startswith(prefix):
                totals[label][0] += n
                totals[label][1] += ms
                break
    return totals


def sql_delta(old, new):
    return {k: [new[k][0] - old[k][0], round(new[k][1] - old[k][1], 2)]
            for k in sorted(old.keys() | new.keys())}


def seed_reads(c):
    rooms = a.make_rooms(c, [2] * 300)
    big = rooms[0]
    with c.transaction():
        c.execute("""INSERT INTO chat.chat_messages
            (id,conversation_id,sender_user_id,kind,body_format,body,conversation_seq,
             client_message_id,created_at,is_deleted)
            SELECT 'read-fixture-'||i,%s,CASE WHEN i=180 THEN %s+1 ELSE %s END,'text','plain','browse '||i,i,'client-'||i,
             '2025-01-01 UTC'::timestamptz + i * interval '1 second',false
            FROM generate_series(1,5000) AS s(i)""", (big, a.FIRST, a.FIRST))
        c.execute("""UPDATE chat.chat_conversations SET last_message_seq=5000,
                     last_message_id='read-fixture-5000',last_message_at='2025-01-02 UTC'
                     WHERE id=%s""", (big,))
        c.execute("""INSERT INTO chat.chat_messages
            (id,conversation_id,sender_user_id,kind,body_format,body,conversation_seq,created_at,is_deleted)
            SELECT md5(room||'-'||i),room,%s,'text','plain','other '||i,i,
            '2025-01-01 UTC'::timestamptz+i*interval '1 second',false FROM unnest(%s::text[]) room,
            generate_series(1,3) i""",(a.FIRST,rooms[1:]))
        c.execute("""UPDATE chat.chat_conversations SET last_message_seq=3,last_message_id=md5(id||'-3'),
            last_message_at='2025-01-01 00:00:03 UTC' WHERE id=ANY(%s)""",(rooms[1:],))
        c.execute("""INSERT INTO chat.chat_conversation_user_state(conversation_id,user_id,
            last_read_seq,unread_count,unread_mention_count,is_pinned,is_muted,is_archived,updated_at)
            SELECT room,%s,CASE WHEN room=%s THEN 4997 ELSE 0 END,3,0,false,false,false,now()
            FROM unnest(%s::text[]) room""", (a.FIRST + 1, big, rooms))
        c.execute("""INSERT INTO chat.chat_message_reads(conversation_id,message_id,user_id,read_at)
                    VALUES (%s,'read-fixture-180',%s,now())""",(big,a.FIRST))
        with c.cursor() as cur:
            for i in range(20):
                fid = f"read-folder-{i:02}"
                cur.execute("""INSERT INTO chat.chat_folders(id,user_id,name,sort_order,created_at,updated_at)
                    VALUES (%s,%s,%s,%s,now(),now())""", (fid, a.FIRST + 1, fid, i))
                cur.execute("""INSERT INTO chat.chat_folder_conversations(folder_id,user_id,conversation_id,added_at)
                    SELECT %s,%s,room,now() FROM unnest(%s::text[]) room""",
                            (fid, a.FIRST + 1, rooms[i::20]))
    return rooms


def read_matrix(base, proc, c, creds, rooms, arm):
    room = rooms[0]
    thread = f"{a.ROOT}/conversations/{room}"
    actor = psutil.Process(proc.pid)
    cases = {
        "sidebar": (a.ROOT + "/conversations?limit=40", lambda v: len(v["items"]) == 40),
        "unread": (a.ROOT + "/unread-summary", lambda v: v == {
            "messages_unread_total": 900, "conversations_unread": 300, "mentions_unread_total": 0}),
        "folder": (a.ROOT + "/folders/read-folder-00", lambda v:
                   v["conversation_ids"] == sorted(rooms[::20]) and v["unread_count"] == 45),
        "history": (thread + "/messages?limit=40&before_message_id=read-fixture-3000",
                    lambda v: [x["conversation_seq"] for x in v["items"]] == list(range(2960, 3000))),
        "hydrate": (thread + "/messages/hydrate?message_ids=read-fixture-181,read-fixture-4900",
                    lambda v: {(x["message_id"],x["read_by_count"],x["delivery_status"]) for x in v["items"]}
                    == {("read-fixture-181",0,None),("read-fixture-4900",0,None)}),
        "hydrate_mixed": (thread + "/messages/hydrate?message_ids=read-fixture-180,read-fixture-4900",
                    lambda v: {(x["message_id"],x["read_by_count"],x["delivery_status"]) for x in v["items"]}
                    == {("read-fixture-180",1,"read"),("read-fixture-4900",0,None)}),
    }
    if arm != "rust":
        cases["folders"] = (a.ROOT + "/folders", lambda v:
            len(v["items"]) == 20 and all(f["conversation_count"] == 15 and f["unread_count"] == 45 for f in v["items"])
            and v["folder_unread_counts"]["groups"] == 900)
        cases["search"] = (thread + "/messages/search?q=browse%204973", lambda v:
                           [x["id"] for x in v["items"]] == ["read-fixture-4973"])
    out = {}
    with httpx.Client(base_url=base, headers=a.headers(creds[1]), trust_env=False, timeout=15) as h:
        for name, (path, oracle) in cases.items():
            s0 = scale.sql_stats(c)
            cpu0 = scale.cpu(actor)
            samples, statuses, invalid = [], collections.Counter(), 0
            for i in range(33):
                start = time.perf_counter()
                r = h.get(path)
                elapsed = (time.perf_counter() - start) * 1000
                if i >= 3:
                    statuses[r.status_code] += 1
                    if r.is_success and oracle(r.json()):
                        samples.append(round(elapsed, 3))
                    else:
                        invalid += 1
            s1 = scale.sql_stats(c)
            out[name] = dict(ok=invalid == 0, ms=samples, percentiles=pct(samples),
                             statuses=dict(statuses), invalid=invalid, sql_calls_33=s1[0]-s0[0],
                             sql_ms_33=round(s1[1]-s0[1], 2),
                             cpu_ms_33=round(1000*(scale.cpu(actor)-cpu0), 2))
    return out


def services(stack, lab, env, profile, tag):
    if profile=="hybrid" and env.get("CHAT_RUST_LAB_PYTHON_RELAY")=="1":
        pyenv=dict(env,CHAT_REALTIME_TRANSPORT="postgres",CHAT_LAB_RECOVER_EVENTS="1")
        base,p=stack.enter_context(kit.server(lab,pyenv,"python",tag+"-public"))
        other,writer=stack.enter_context(kit.server(lab,env,"rust",tag+"-writer"))
        return base,p,writer,other
    if profile == "hybrid":
        # External traffic stays on Python. Never disable its dispatcher for other event types.
        rust_env = dict(env, CHAT_RUST_SINGLE_NODE_WRITE="0", CHAT_RUST_OUTBOX_WORKER="1")
        other, worker = stack.enter_context(kit.server(lab, rust_env, "rust", tag+"-worker"))
        py_env = dict(env, CHAT_DELIVERY_STATE_AFTER_SEND_ENABLED="0", CHAT_LAB_RECOVER_EVENTS="1")
        base, p = stack.enter_context(kit.server(lab, py_env, "python", tag+"-http"))
        return base, p, worker, other
    base, p = stack.enter_context(kit.server(lab, env, profile, tag))
    return base, p, None, None


async def inbox_probe(base, c, creds, write_base=None):
    room, = a.make_rooms(c, [3])
    user = a.FIRST + 2
    async with websockets.connect(base.replace("http:","ws:")+a.ROOT+"/ws", proxy=None, compression=None,
            additional_headers=a.headers(creds[2]), close_timeout=1) as ws:
        await ws.send(json.dumps(dict(type="chat.subscribe_inbox",request_id="in",payload={})))
        async with asyncio.timeout(10):
            while True:
                e = json.loads(await ws.recv())
                if e.get("type")=="chat.snapshot":
                    break
        async with httpx.AsyncClient(base_url=base,trust_env=False) as h:
            before = a.payload(await h.get(a.ROOT+"/unread-summary",headers=a.headers(creds[2])))
            r = a.payload(await h.post((write_base or base)+a.ROOT+f"/conversations/{room}/messages", headers=a.headers(creds[0]),
                                      json=a.msg("inbox @group-lab-2")))
        goal = (before["messages_unread_total"]+1,before["mentions_unread_total"]+1)
        observed = []
        try:
            async with asyncio.timeout(10):
                while True:
                    e = json.loads(await ws.recv())
                    if e.get("type")=="chat.unread.summary":
                        p = e["payload"]
                        observed.append((p.get("messages_unread_total"),p.get("mentions_unread_total")))
                        if observed[-1] == goal:
                            break
        except TimeoutError:
            pass
        db = c.execute("""SELECT unread_count,unread_mention_count FROM chat.chat_conversation_user_state
                      WHERE user_id=%s AND conversation_id=%s""",(user,room)).fetchone()
        return dict(ok=goal in observed and db==(1,1),goal=goal,observed=observed,db=db,message=r["id"],
                    send_target="rust-writer" if write_base else "public-process")


async def ws_writes(base, c, creds):
    room, = a.make_rooms(c,[3])
    async def command(ws,kind,payload):
        rid=a.uid()
        await ws.send(json.dumps(dict(type=kind,request_id=rid,conversation_id=room,payload=payload)))
        async with asyncio.timeout(10):
            while True:
                frame=json.loads(await ws.recv())
                if frame.get("request_id")==rid:
                    return frame
    uri=base.replace("http:","ws:")+a.ROOT+"/ws"
    samples,received=[],[]
    async with websockets.connect(uri,proxy=None,additional_headers=a.headers(creds[0])) as author, \
            websockets.connect(uri,proxy=None,additional_headers=a.headers(creds[1])) as peer, \
            websockets.connect(uri,proxy=None,additional_headers=a.headers(creds[7])) as outsider:
        assert (await command(peer,"chat.subscribe_conversation",{}))["type"]=="chat.command.ok"
        assert (await command(outsider,"chat.send_message",a.msg("blocked")))["type"]=="chat.error"
        for i in range(24):
            body=a.msg(f"ws-fixture-{i}")
            start=time.perf_counter()
            ack=await command(author,"chat.send_message",body)
            elapsed=1000*(time.perf_counter()-start)
            assert ack["type"]=="chat.command.ok",ack["type"]
            p=ack["payload"]
            assert p["client_message_id"]==body["client_message_id"] and p["seq"]==i+1
            async with asyncio.timeout(10):
                while True:
                    frame=json.loads(await peer.recv())
                    if frame["type"]=="chat.message.created":
                        assert (frame["payload"]["id"],frame["payload"]["body"])==(p["message_id"],body["body"])
                        received.append(p["message_id"])
                        break
            if i>=4:samples.append(round(elapsed,3))
        retry=(await command(author,"chat.send_message",body))["payload"]
        assert retry["message_id"]==received[-1]
    rows=c.execute("""SELECT m.id,count(e.id) FROM chat.chat_messages m LEFT JOIN chat.chat_event_outbox e
                 ON m.id=e.message_id AND e.event_type='chat.message.delivery_state' WHERE m.conversation_id=%s
                 GROUP BY m.id,m.conversation_seq ORDER BY m.conversation_seq""",(room,)).fetchall()
    queue=push.verify_queue(c,room,[v for i,mid in enumerate(received) for v in
                                   push.expected_rows(mid,0,f"ws-fixture-{i}",[1,2])])
    return dict(ok=rows==[(mid,1) for mid in received],ack_ms=samples,pct=pct(samples),
                pushes=queue,confirmed=len(rows))


def media_probe(base, creds, c):
    room, = a.make_rooms(c, [3])
    data = b"attachment-check\n"*4096
    with httpx.Client(base_url=base, headers=a.headers(creds[0]), trust_env=False, timeout=15) as h:
        v = a.payload(h.post(f"{a.ROOT}/conversations/{room}/upload-sessions",json=dict(
            client_message_id=a.uid(),files=[dict(file_name="check.txt",mime_type="text/plain",
                                                 size=len(data),original_size=len(data))])))
        path=a.ROOT+"/upload-sessions/"+v["session_id"]
        chunk=path+"/files/"+v["files"][0]["file_id"]+"/chunks/0?offset=0"
        assert a.payload(h.put(chunk,content=data))["file_complete"]
        assert a.payload(h.put(chunk,content=data))["already_present"]
        m=a.payload(h.post(path+"/complete"))
        assert a.payload(h.post(path+"/complete"))["id"]==m["id"]
        assert len(m["attachments"])==1
        file=f"{a.ROOT}/messages/{m['id']}/attachments/{m['attachments'][0]['id']}/file"
        r=h.get(file,headers=a.headers(creds[1]))
        return dict(ok=r.is_success and r.content==data and h.get(file,headers=a.headers(creds[4])).status_code in (403,404),
                    bytes=len(r.content),sha256=hashlib.sha256(r.content).hexdigest())


def survey(base, c, creds):
    room, = a.make_rooms(c,[4])
    root=a.ROOT
    with httpx.Client(base_url=base,headers=a.headers(creds[0]),trust_env=False,timeout=15) as h:
        routes=a.surface(kit.REPO,kit.HERE/"chat-rust/crates/chatd-transport/src/lib.rs",
                         a.payload(h.get("/openapi.json")))["routes"]
        mid=a.payload(h.post(root+f"/conversations/{room}/messages",json=a.msg("fixture needle")))["id"]
        folder=a.payload(h.post(root+"/folders",json={"name":"survey"}))["item"]["id"]
        a.payload(h.put(root+"/folders/"+folder+"/conversations",json={"conversation_ids":[room]}))
        upload=a.payload(h.post(root+f"/conversations/{room}/upload-sessions",json=dict(
            client_message_id=a.uid(),files=[dict(file_name="survey.txt",mime_type="text/plain",size=3,original_size=3)])))
        session=upload["session_id"]
        a.payload(h.put(root+f"/upload-sessions/{session}/files/{upload['files'][0]['file_id']}/chunks/0?offset=0",
                        content=b"abc"))
        media=a.payload(h.post(root+f"/upload-sessions/{session}/complete"))
        params=dict(conversation_id=room,message_id=mid,folder_id=folder,session_id=session,
                    attachment_id=media["attachments"][0]["id"])
        rows=[]
        for route in routes:
            path=route["path"]
            item={"method":route["method"],"path":path,"group":route["source"].split(".")[0],
                  "rust_registered":route["rust_registered"]}
            rows.append(item)
            if route["method"]!="GET":
                item["state"]="not_timed_by_read_survey"
                continue
            if path.endswith("/link-preview") or "/sandbox/" in path:
                item["state"]="external_or_sandbox_not_invoked"
                continue
            if set(re.findall(r"{(\w+)}",path))-params.keys():
                item["state"]="needs_separate_asset_or_invite_fixture"
                continue
            url=path.format(**(params|{"message_id":media["id"]} if "{attachment_id}" in path else params))
            query={"q":"needle"} if path.endswith("search") else ({"message_ids":mid} if path.endswith("hydrate") else {})
            times=[]
            codes=collections.Counter()
            shapes=set()
            for i in range(12):
                start=time.perf_counter()
                res=h.get(url,params=query)
                dt=1000*(time.perf_counter()-start)
                if i>=2:
                    codes[res.status_code]+=1
                    if res.is_success:
                        times.append(round(dt,3))
                        if res.headers.get("content-type","").startswith("application/json"):
                            obj=res.json()
                            shapes.add(",".join(sorted(obj.keys())) if isinstance(obj,dict) else type(obj).__name__)
                        else: shapes.add(res.headers.get("content-type","").split(";")[0])
            item.update(state="returned_2xx_not_a_behavioral_gate" if len(times)==10 else "not_a_success_latency",
                        statuses=dict(codes),response_shapes=sorted(shapes),ms=times,percentiles=pct(times))
    return dict(ok=True,routes=rows)


def qualified_rows(c, room, ids):
    return c.execute("""SELECT status,count(*) FROM chat.chat_event_outbox WHERE conversation_id=%s
             AND message_id=ANY(%s) AND event_type='chat.message.delivery_state' GROUP BY status""",
                     (room, ids)).fetchall()


def push_boundary(c, room, rows):
    ids = [r["id"] for r in rows if r["id"]]
    count, = c.execute("""SELECT count(*) FROM chat.chat_push_outbox WHERE conversation_id=%s
                         AND message_id=ANY(%s)""", (room, ids)).fetchone()
    return dict(push_before_retry=count)


def do_fanout(lab, base, proc, c, creds, peers, label, bursts=8, write_base=None, writer=None):
    room, = a.make_rooms(c, [peers+scale.SENDERS])
    sql0 = sql_snapshot(c)
    extra=psutil.Process(writer.pid) if writer else None
    extra_cpu=scale.cpu(extra) if extra else 0
    t = asyncio.run(scale.traffic(base, proc, room, creds[:peers+4], c, bursts,
                                  on_timed_end=lambda rows: push_boundary(c, room, rows),write_base=write_base))
    if extra:
        t["stats"]["second_process_cpu_ms_full_wave"]=round(1000*(scale.cpu(extra)-extra_cpu),2)
        t["stats"]["second_process_rss_after_wave"]=extra.memory_info().rss
    expected = [row for r in t["records"] if r["id"] for row in
                push.expected_rows(r["id"], r["sender"], r["body"],
                                   [i for i in range(peers+4) if i != r["sender"]])]
    try:
        q = push.verify_queue(c, room, expected, deadline=30)
        push_ok = True
    except ValueError as exc:
        q = {"error":str(exc)[:200]}
        push_ok = False
    arrivals = {r["id"]: [] for r in t["records"]}
    for events in t["events"]:
        for mid, _, _, ts in events:
            arrivals.setdefault(mid, []).append(ts)
    timed = [r for r in t["records"] if not r["warm"]]
    last = [max(arrivals[r["id"]])-r["start"] for r in timed if len(arrivals[r["id"]]) == peers]
    filename = label + ".json.gz"
    with gzip.open(lab/filename, "wt", encoding="ascii") as f:
        json.dump(t, f, ensure_ascii=True, separators=(",", ":"))
    return dict(ok=push_ok and not any(t["issues"].values()) and len(last)==len(timed) and t["schedule_ok"],
                schedule=t["schedule_ok"], issues=t["issues"], raw=filename, raw_sha=sha(lab/filename),
                last_ms=last, ack_ms=[r["ack"]-r["start"] for r in timed], last_pct=pct(last),
                sql=sql_delta(sql0, sql_snapshot(c)), push=q, stats=t["stats"])


def handoff(lab, env, c, creds, pref):
    # Real post-ACK process kills, followed separately by a controlled pending-job cut.
    results = {}
    for writer, reader in (("python","rust"), ("rust","python"), ("python","python"), ("rust","rust")):
        env2 = dict(env, CHAT_RUST_OUTBOX_WORKER="1", CHAT_LAB_RECOVER_EVENTS="1")
        r = asyncio.run(a.recover(lab, env2, c, creds, writer, reader, True))
        results[f"{writer}->{reader}"] = r
    push.set_preferences(pref, push.OPT_OUTS)
    for writer, worker in (("python","rust"), ("python","python")):
        # Send without a running processor, then recover in the opposite worker;
        # specifically test preferences, mentions, title, Unicode, changed membership.
        room, = a.make_rooms(c, [12])
        push.prepare_contract(c, room)
        data = a.msg("hello @group-lab-4 @group-lab-5 @group-lab-6 @group-lab-7")
        path = f"{a.ROOT}/conversations/{room}/messages"
        with kit.server(lab, dict(env, CHAT_DELIVERY_STATE_AFTER_SEND_ENABLED="0"), writer,
                        "held-"+worker) as (base, _), httpx.Client(base_url=base, trust_env=False) as h:
            first = a.payload(h.post(path, headers=a.headers(creds[0]), json=data))
            assert a.payload(h.post(path, headers=a.headers(creds[0]), json=data))["id"] == first["id"]
        mid = first["id"]
        before = qualified_rows(c, room, [mid])
        assert before == [("queued", 1)] and push.queue_rows(c, room) == []
        c.execute("UPDATE chat.chat_members SET left_at=now() WHERE conversation_id=%s AND user_id=%s",
                  (room, a.FIRST + 2))
        with kit.server(lab, dict(env, CHAT_RUST_OUTBOX_WORKER="1", CHAT_LAB_RECOVER_EVENTS="1"),
                        worker, "resume-"+worker):
            exact = push.verify_queue(c, room, push.expected_rows(mid, 0, data["body"], {1,3,4,5,8,9,11},{4,5}))
        results["deferred-python->"+worker] = dict(ok=True, before=before, rows=exact)
    return results


def out_of_order(lab, env, c, creds):
    room, = a.make_rooms(c,[4])
    path=f"{a.ROOT}/conversations/{room}"
    with kit.server(lab,dict(env,CHAT_DELIVERY_STATE_AFTER_SEND_ENABLED="0"),"python","writer") as (base,_), \
            httpx.Client(base_url=base,trust_env=False) as h:
        ids=[a.payload(h.post(path+"/messages",headers=a.headers(creds[i]),json=a.msg(body)))["id"]
             for i,body in ((0,"one @group-lab-2"),(1,"two"),(0,"three @all"))]
        # A real reader is already at the tip before old durable jobs resume.
        a.payload(h.post(path+"/read",headers=a.headers(creds[2]),json={"message_id":ids[-1]}))
    assert qualified_rows(c,room,ids)==[("queued",3)]
    c.execute("""UPDATE chat.chat_event_outbox SET next_attempt_at=now()+interval '1 hour'
        WHERE conversation_id=%s AND event_type='chat.message.delivery_state'""",(room,))
    with kit.server(lab,dict(env,CHAT_LAB_RECOVER_EVENTS="1"),"python","replay"):
        for mid in reversed(ids):
            c.execute("""UPDATE chat.chat_event_outbox SET next_attempt_at=now()
                WHERE message_id=%s AND event_type='chat.message.delivery_state'""",(mid,))
            for _ in range(120):
                if qualified_rows(c,room,[mid])==[("delivered",1)]: break
                time.sleep(.1)
            else: raise RuntimeError("due job not delivered")
    rows=c.execute("""SELECT user_id,last_read_seq,unread_count,unread_mention_count,
        is_pinned,is_muted,is_archived FROM chat.chat_conversation_user_state
        WHERE conversation_id=%s ORDER BY user_id""",(room,)).fetchall()
    wanted=[(a.FIRST+i,seq,unread,mentions,False,False,False)
            for i,(seq,unread,mentions) in enumerate(((3,0,0),(2,1,1),(3,0,0),(0,3,1)))]
    return dict(ok=rows==wanted,states=rows,expected=wanted,jobs=qualified_rows(c,room,ids))


def legacy_rollback(lab, env, c, creds):
    # The unmodified Python worker cannot expand the candidate's durable push intent.
    # Test a quiesced handover AND its unguarded negative control.
    results = {}
    stock = Path(tempfile.mkdtemp(prefix="group-ab-stock-", dir=a.TMP))
    kit.copy_sources(stock)
    push.local_preferences(stock)
    for drain in (False, True):
        room, = a.make_rooms(c,[4])
        path=f"{a.ROOT}/conversations/{room}/messages"
        body=a.msg("ack before rollback")
        with kit.server(lab,dict(env,CHAT_DELIVERY_STATE_AFTER_SEND_ENABLED="0"),"python","held") as (url,_), \
                httpx.Client(base_url=url,headers=a.headers(creds[0]),trust_env=False) as h:
            mid=a.payload(h.post(path,json=body))["id"]
        assert qualified_rows(c,room,[mid])==[("queued",1)]
        assert push.queue_rows(c,room)==[]
        want=push.expected_rows(mid,0,body["body"],[1,2,3])
        if drain:
            with kit.server(lab,dict(env,CHAT_RUST_SINGLE_NODE_WRITE="0",CHAT_RUST_OUTBOX_WORKER="1"),"rust","drain"):
                assert wait_jobs(c,[room])=={"delivered":1}
                push.verify_queue(c,room,want)
        # lab_python validates cwd-relative stores and PG URL; point stock local data at stock.
        stock_env=dict(env,CHAT_LAB_RECOVER_EVENTS="1")
        for k,v in list(stock_env.items()):
            if isinstance(v,str) and v.startswith(str(lab)): stock_env[k]=str(stock)+v[len(str(lab)):]
        with kit.server(stock,stock_env,"python","rollback") as (url,_), \
                httpx.Client(base_url=url,headers=a.headers(creds[0]),trust_env=False) as h:
            assert wait_jobs(c,[room])=={"delivered":1}
            rows=push.queue_rows(c,room)
            read=a.payload(h.get(path))
            assert [m["id"] for m in read["items"]]==[mid]
            assert a.payload(h.post(path,json=body))["id"]==mid
            nxt=a.payload(h.post(path,json=a.msg("written by stock")))
            assert nxt["conversation_seq"]==2
            expected=push.expected_rows(nxt["id"],0,"written by stock",[1,2,3])
            push.verify_queue(c,room,(want if drain else rows)+expected)
        results["drained" if drain else "unguarded"]=dict(ok=rows==sorted(want),queued_before_stock=3 if drain else 0,
                                                           legacy_pushes=len(rows),messages=2)
    return results


def wait_jobs(c, rooms, seconds=25):
    stop = time.monotonic() + seconds
    while True:
        rows = c.execute("""SELECT status,count(*) FROM chat.chat_event_outbox WHERE conversation_id=ANY(%s)
                AND event_type='chat.message.delivery_state' GROUP BY status""", (rooms,)).fetchall()
        if (rows and all(k=="delivered" for k,_ in rows)) or time.monotonic()>stop:
            return dict(rows)
        time.sleep(.2)


def write_case(base, proc, worker, c, creds, width, split):
    before = sql_snapshot(c)
    procs = [psutil.Process(p.pid) for p in (proc,worker) if p]
    cpu0 = sum(map(scale.cpu, procs))
    v = asyncio.run(a.write_burst(base, c, creds, width, split))
    ids = [x["id"] for x in v["samples"] if x["status"]==200]
    rooms = c.execute("SELECT DISTINCT conversation_id FROM chat.chat_messages WHERE id=ANY(%s)", (ids,)).fetchall()
    jobs = wait_jobs(c, [r[0] for r in rooms]) if rooms else {}
    # Independently validate final state against the acknowledged history, not job status alone.
    # For the last sender, last_read may also advance in another dialog; group strictly by room.
    mismatches = c.execute("""WITH seq AS (
          SELECT conversation_id,max(conversation_seq) tip FROM chat.chat_messages
          WHERE conversation_id=ANY(%s) GROUP BY conversation_id),
        sent AS (SELECT conversation_id,sender_user_id,max(conversation_seq) last_sent
          FROM chat.chat_messages WHERE conversation_id=ANY(%s) GROUP BY conversation_id,sender_user_id)
        SELECT count(*) FROM seq JOIN chat.chat_members m USING(conversation_id)
        LEFT JOIN sent ON sent.conversation_id=m.conversation_id AND sent.sender_user_id=m.user_id
        LEFT JOIN chat.chat_conversation_user_state s ON s.conversation_id=m.conversation_id AND s.user_id=m.user_id
        WHERE s.user_id IS NULL OR coalesce(s.last_read_seq,0)<>coalesce(sent.last_sent,0)
          OR s.unread_count<>seq.tip-coalesce(sent.last_sent,0) OR s.unread_mention_count<>0""",
                           ([r[0] for r in rooms], [r[0] for r in rooms])).fetchone()[0]
    v.update(sql=sql_delta(before, sql_snapshot(c)), jobs=dict(jobs), wrong_unread=mismatches,
             cpu_ms=round(1000*(sum(map(scale.cpu, procs))-cpu0),2),
             rss_mib=round(sum(p.memory_info().rss for p in procs)/1048576,1))
    v["all_correct"] = v["ok"] and jobs == {"delivered":len(ids)} and not mismatches
    return v


def plan_probe(c, rooms):
    # Use real fixture distributions and current statistics, not hypothetical indexes.
    for table in ("chat_messages","chat_conversation_user_state","chat_folder_conversations","chat_members"):
        c.execute("ANALYZE chat."+table)
    plans = {}
    for key, query, params in (
            ("folder_states","""SELECT fc.folder_id,fc.conversation_id,s.unread_count
             FROM chat.chat_folder_conversations fc LEFT JOIN chat.chat_conversation_user_state s
             ON s.conversation_id=fc.conversation_id AND s.user_id=fc.user_id WHERE fc.user_id=%s""",(a.FIRST+1,)),
            ("history_keyset","""SELECT id,conversation_seq,body FROM chat.chat_messages WHERE conversation_id=%s
             AND conversation_seq<%s ORDER BY conversation_seq DESC LIMIT 41""",(rooms[0],3000))):
        plans[key] = c.execute("EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) "+query,params).fetchone()[0][0]
    return dict(ok=True,plans=plans)


def profile_waits(base, proc, worker, pg, c, creds):
    # Separate diagnostic only: a sampler must not contaminate headline comparisons.
    stop=Event()
    observed=[]
    def sample():
        with psycopg.connect(**pg,dbname=kit.DB,autocommit=True) as mon:
            while not stop.is_set():
                rows=mon.execute("""SELECT coalesce(wait_event_type,'CPU'),coalesce(wait_event,'running'),count(*)
                     FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()
                     AND state='active' GROUP BY 1,2""").fetchall()
                observed.append([(k,v,n) for k,v,n in rows])
                stop.wait(.02)
    thread=Thread(target=sample)
    thread.start()
    try:
        v=write_case(base,proc,worker,c,creds,200,False)
    finally:
        stop.set()
        thread.join()
    counts=collections.Counter()
    for t in observed:
        for k,x,n in t: counts[(k,x)] += n
    return dict(ok=v["all_correct"],samples=len(observed),active_backend_samples=
                {k+"/"+x:n for (k,x),n in counts.items()},workload=v)


async def multi_node(lab, env, c, creds):
    # Deliberately no broker: distinguish shared history from shared live subscriptions.
    room, = a.make_rooms(c,[12])
    path=a.ROOT+f"/conversations/{room}"
    bridge=env.get("CHAT_RUST_LAB_PYTHON_RELAY")=="1"
    pyenv=dict(env,CHAT_REALTIME_TRANSPORT="postgres") if bridge else env
    with kit.server(lab,pyenv,"python","node-py") as (py,_), kit.server(lab,env,"rust","node-rs") as (rs,_):
        async with httpx.AsyncClient(trust_env=False,timeout=15) as h, \
                websockets.connect(py.replace("http:","ws:")+a.ROOT+"/ws",proxy=None,
                                   additional_headers=a.headers(creds[11])) as ws:
            await ws.send(json.dumps(dict(type="chat.subscribe_conversation",request_id="room",
                                          conversation_id=room,payload={})))
            async with asyncio.timeout(10):
                while True:
                    frame=json.loads(await ws.recv())
                    if frame.get("request_id")=="room":
                        assert frame["type"]=="chat.command.ok"
                        break
            latest=a.payload(await h.get(py+path+"/messages",headers=a.headers(creds[9]),params={"limit":7}))
            assert latest["items"]==[]
            msgs=[]
            for batch in range(6):
                res=await asyncio.gather(*[h.post(rs+path+"/messages",headers=a.headers(creds[i]),
                           json=a.msg(f"mixed-{batch}-{i} @group-lab-11")) for i in range(6)])
                current=sorted([a.payload(r) for r in res],key=lambda m:m["conversation_seq"])
                msgs+=current
                orig=current[-1]
                retry=a.payload(await h.post(rs+path+"/messages",headers=a.headers(creds[int(orig["body"].split()[0].split("-")[-1])]),
                           json=dict(a.msg(orig["body"]),client_message_id=orig["client_message_id"])))
                assert retry["id"]==orig["id"]
                a.payload(await h.post(py+path+"/read",headers=a.headers(creds[11]),
                                       json={"message_id":current[-1]["id"]}))
            ids=[r["id"] for r in msgs]
            assert [r["conversation_seq"] for r in msgs]==list(range(1,37))
            # Read via a cursor to bypass a per-process 'latest page' cache.
            history=a.payload(await h.get(py+path+"/messages",headers=a.headers(creds[11]),
                                         params={"after_message_id":ids[0],"limit":50}))
            live=[]
            payloads_ok=True
            expect={m["id"]:m for m in msgs}
            try:
                async with asyncio.timeout(3 if bridge else 1.5):
                    while True:
                        f=json.loads(await ws.recv())
                        if f["type"]=="chat.message.created":
                            p=f["payload"]
                            live.append(p["id"])
                            orig=expect.get(p["id"],{})
                            payloads_ok &= (orig.get("body")==p.get("body") and orig.get("conversation_seq")==p.get("conversation_seq")
                                            and p.get("is_own") is False and p.get("mentioned_user_ids")==[a.FIRST+11])
            except TimeoutError: pass
            latest=a.payload(await h.get(py+path+"/messages",headers=a.headers(creds[9]),params={"limit":7}))
            latest_ok=[r["id"] for r in latest["items"]]==ids[-7:]
        jobs=wait_jobs(c,[room])
        state=c.execute("""SELECT last_read_seq,unread_count,unread_mention_count FROM chat.chat_conversation_user_state
                           WHERE conversation_id=%s AND user_id=%s""",(room,a.FIRST+11)).fetchone()
        want=[row for m in msgs for row in push.expected_rows(m["id"], int(m["body"].split()[0].split("-")[-1]),
              m["body"], [i for i in range(12) if i!=int(m["body"].split()[0].split("-")[-1])],{11})]
        queue=push.verify_queue(c,room,want)
        same_history=[m["id"] for m in history["items"]]==ids[1:]
        relay_rows,=c.execute("""SELECT count(*) FROM chat.chat_realtime_events WHERE origin_node_id='rust-lab-writer'
            AND payload_json::jsonb->>'conversation_id'=%s""",(room,)).fetchone()
        return dict(ok=live==ids and payloads_ok and same_history and latest_ok and state==(36,0,0) and jobs=={"delivered":36}
                    and (not bridge or relay_rows==36),history=same_history,state=state,jobs=jobs,push=queue,
                    peer_live=len(live),expected=36,payloads_ok=payloads_ok,relay_rows=relay_rows,cached_latest_ok=latest_ok)


async def relay_access(lab, env, c, creds):
    room, = a.make_rooms(c,[5])
    path=a.ROOT+f"/conversations/{room}/messages"
    with ExitStack() as stack:
        py,p,_,rs=services(stack,lab,env,"hybrid","visibility")
        owned=psutil.Process(p.pid)
        assert Path(owned.cwd()).resolve()==lab.resolve() and "lab_python.py" in " ".join(owned.cmdline())
        async with AsyncExitStack() as clients:
            peers={}
            for i in (0,1,2,7):
                ws=await clients.enter_async_context(websockets.connect(py.replace("http:","ws:")+a.ROOT+"/ws",
                    proxy=None,additional_headers=a.headers(creds[i])))
                peers[i]=ws
                await ws.send(json.dumps(dict(type="chat.subscribe_inbox",request_id="sub",payload={})))
                async with asyncio.timeout(10):
                    while json.loads(await ws.recv()).get("type")!="chat.snapshot": pass
            async with httpx.AsyncClient(base_url=rs,trust_env=False) as h:
                body=a.msg("gated @group-lab-1")
                owned.suspend()
                try:
                    ack=a.payload(await h.post(path,headers=a.headers(creds[0]),json=body))
                    c.execute("UPDATE chat.chat_members SET left_at=now() WHERE conversation_id=%s AND user_id=%s",
                              (room,a.FIRST+2))
                finally: owned.resume()
                assert a.payload(await h.post(path,headers=a.headers(creds[0]),json=body))["id"]==ack["id"]
                assert (await h.post(path,headers=a.headers(creds[7]),json=a.msg("unauthorized"))).status_code in (403,404)
            async def frames(ws):
                out=[]
                try:
                    async with asyncio.timeout(3):
                        while True:
                            f=json.loads(await ws.recv())
                            if f["type"]=="chat.message.created":out.append(f["payload"]["id"])
                except TimeoutError:pass
                return out
            seen=dict(zip(peers,await asyncio.gather(*(frames(w) for w in peers.values()))))
            count,=c.execute("""SELECT count(*) FROM chat.chat_realtime_events WHERE origin_node_id='rust-lab-writer'
                                AND payload_json::jsonb->>'conversation_id'=%s""",(room,)).fetchone()
            return dict(ok=seen=={0:[],1:[ack["id"]],2:[],7:[]} and count==1,
                        per_user_frames={u:len(v) for u,v in seen.items()},relay_rows=count)


async def stalled_peer(base,c,creds):
    """A stalled socket must not prevent another member receiving committed text."""
    room,=a.make_rooms(c,[5])
    path=a.ROOT+f"/conversations/{room}/messages"
    uri=base.replace("http:","ws:")+a.ROOT+"/ws"
    async def join(ws):
        await ws.send(json.dumps(dict(type="chat.subscribe_conversation",request_id="room",conversation_id=room,payload={})))
        async with asyncio.timeout(8):
            while True:
                f=json.loads(await ws.recv())
                if f.get("request_id")=="room":
                    assert f["type"]=="chat.command.ok"
                    return
    expected={}
    received=[]
    async def listen(ws):
        async for raw in ws:
            f=json.loads(raw)
            if f["type"]!="chat.message.created":continue
            p=f["payload"]
            received.append((p["id"],p["conversation_seq"],hashlib.sha256(p["body"].encode()).hexdigest()))
            if len(received)==512:return
    async with AsyncExitStack() as stack:
        slow_socket=socket.socket(socket.AF_INET,socket.SOCK_STREAM)
        stack.callback(slow_socket.close)
        slow_socket.setsockopt(socket.SOL_SOCKET,socket.SO_RCVBUF,4096)
        slow_socket.setblocking(False)
        await asyncio.get_running_loop().sock_connect(slow_socket,("127.0.0.1",int(base.rsplit(":",1)[1])))
        slow=await stack.enter_async_context(websockets.connect(uri,sock=slow_socket,proxy=None,compression=None,max_queue=1,
                        close_timeout=1,additional_headers=a.headers(creds[4])))
        await join(slow)
        fast=await stack.enter_async_context(websockets.connect(uri,proxy=None,compression=None,
                        close_timeout=1,additional_headers=a.headers(creds[3])))
        await join(fast)
        # Do not call recv on the stalled subscriber after its subscribe ACK.
        reader=asyncio.create_task(listen(fast))
        try:
            h=await stack.enter_async_context(httpx.AsyncClient(base_url=base,trust_env=False,timeout=20))
            for i in range(0,512,4):
                bodies=[f"slow-fixture-{j}:"+"X"*10000 for j in range(i,i+4)]
                replies=await asyncio.gather(*(h.post(path,headers=a.headers(creds[j%3]),json=a.msg(body))
                                               for j,body in enumerate(bodies)))
                for reply,body in zip(replies,bodies):
                    m=a.payload(reply)
                    expected[m["conversation_seq"]]=(m["id"],m["conversation_seq"],hashlib.sha256(body.encode()).hexdigest())
            await asyncio.wait_for(reader,20)
        finally:
            reader.cancel()
            await asyncio.gather(reader,return_exceptions=True)
        ids=[r[0] for r in received]
        replay=[]
        for i in range(1,512,100):
            page=a.payload(await h.get(path,headers=a.headers(creds[4]),
                       params={"after_message_id":expected[i][0],"limit":100}))
            replay.extend(m["id"] for m in page["items"])
        jobs=wait_jobs(c,[room])
        pushes,=c.execute("SELECT count(*) FROM chat.chat_push_outbox WHERE conversation_id=%s",(room,)).fetchone()
        return dict(ok=received==[expected[i] for i in range(1,513)] and replay==ids[1:] and jobs=={"delivered":512} and pushes==2048,
            healthy_deliveries=len(received),recovered_after_first=len(replay),jobs=jobs,pushes=pushes,
            stalled_transport_closed=slow.transport.is_closing(),receive_buffer_bytes=slow_socket.getsockopt(socket.SOL_SOCKET,socket.SO_RCVBUF)
            if slow_socket.fileno()!=-1 else None)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("suite", choices=["read","write","live","contract","recovery","native","inbox","replay","steady","profile","plans","outage","ws","legacy","survey","multi","relay-access","native-all","loop","stall"])
    parser.add_argument("variant", choices=["base","fast","lane","bridge"])
    parser.add_argument("profile", choices=PROFILES)
    parser.add_argument("--repeat", type=int, default=2)
    parser.add_argument("--pool", type=int, choices=[8,16,24], default=8)
    args = parser.parse_args()
    assert __debug__ and 1 <= args.repeat <= 5
    assert args.profile != "hybrid" or args.variant != "base"
    kit.RUST = {"base":OLD,"fast":NEW,"lane":LANE,"bridge":BRIDGE}[args.variant]
    lab = Path(tempfile.mkdtemp(prefix="group-ab-fast-", dir=a.TMP))
    print("Lab:", lab, args, flush=True)
    kit.copy_sources(lab)
    if args.variant != "base":
        patch_fixture(lab)
    if args.variant in ("lane","bridge"):
        patch_fixture(lab,PY_LANE)
    if args.variant=="bridge":
        patch_fixture(lab,PY_BRIDGE)
    pref = push.local_preferences(lab)
    key = secrets.token_hex(32)
    out = dict(args=vars(args), python_files_sha=hashlib.sha256(b"".join(
        p.relative_to(lab).as_posix().encode()+b"\0"+hashlib.sha256(p.read_bytes()).digest()
        for p in sorted((lab/"WEB-itinvent/backend").rglob("*.py")))).hexdigest(),
        patch_sha=sha(PATCH) if args.variant!="base" else None, lane_patch_sha=sha(PY_LANE) if args.variant in ("lane","bridge") else None,
        bridge_patch_sha=sha(PY_BRIDGE) if args.variant=="bridge" else None,
        rust_sha=sha(kit.RUST), cases={})
    with kit.cluster(lab, statement_stats=True) as (url, pg):
        env = kit.setup_fixture(lab, url, key)
        env.update(CHAT_RUST_LAB_GROUP_PUSH="1", CHAT_SCHEDULED_MESSAGES_ENABLED="1")
        env["CHAT_RUST_DB_MAX_CONNECTIONS"]=str(args.pool)
        if args.variant in ("lane","bridge"):
            env["CHAT_RUST_LAB_DELIVERY_LANE"]="1"
        if args.variant=="bridge":
            env["CHAT_RUST_LAB_PYTHON_RELAY"]="1"
        if args.suite in ("write","contract","live","inbox","steady","profile","ws","multi","loop","stall"):
            env.update(CHAT_RUST_OUTBOX_WORKER="1", CHAT_LAB_RECOVER_EVENTS="1")
        if args.suite=="loop":
            env["CHAT_LAB_TIMING"]="1"
        with psycopg.connect(**pg, dbname=kit.DB, autocommit=True) as c:
            c.execute("CREATE EXTENSION pg_stat_statements")
            kit.seed(c, [a.uid()], [204])
            if args.suite=="native":
                # Native tests seed their own reserved IDs, not the HTTP users.
                assert c.execute("SELECT current_database()").fetchone() == (kit.DB,)
            c.execute("""UPDATE app.sessions SET device_label='Chrome on Windows',
                    user_agent='Mozilla/5.0 (Windows NT 10.0) Chrome/132.0',ip_address='192.0.2.1',
                    idle_expires_at=last_seen_at+interval '30 minutes' WHERE user_id BETWEEN %s AND %s""",
                      (a.FIRST, a.FIRST+203))
            creds = kit.tokens(key, 204)
            rooms = seed_reads(c) if args.suite in ("read","plans") else []
            if args.suite=="recovery":
                out["cases"].update(handoff(lab, env, c, creds, pref))
            elif args.suite=="legacy":
                out["cases"].update(legacy_rollback(lab,env,c,creds))
            elif args.suite=="replay":
                out["cases"]["replay"] = out_of_order(lab,env,c,creds)
            elif args.suite=="plans":
                out["cases"]["plans"] = plan_probe(c,rooms)
            elif args.suite=="outage":
                out["cases"]["outage"] = a.db_outage(lab,pg,env,c,creds,args.profile)
            elif args.suite=="multi":
                out["cases"]["mixed"]=asyncio.run(multi_node(lab,env,c,creds))
            elif args.suite=="relay-access":
                assert args.variant=="bridge" and args.profile=="hybrid"
                out["cases"]["visibility"]=asyncio.run(relay_access(lab,env,c,creds))
            elif args.suite=="native-all":
                a.TARGET=kit.RUST.parent.parent
                results=a.native_tests(lab,url,env)
                out["cases"]["workspace"]=dict(ok=all(not r["exit"] for r in results),binaries=results)
            elif args.suite=="native":
                exes = list(kit.RUST.parent.rglob("send_core-*.exe"))
                assert len(exes)==1
                p = subprocess.run([exes[0], "--test-threads=1"], cwd=lab, env=dict(env,CHAT_RUST_TEST_DATABASE_URL=url),
                                   capture_output=True, timeout=180)
                statuses=[s for s in p.stdout.decode("utf8","replace").splitlines() if s.startswith("test ")]
                out["cases"]["store"] = dict(ok=p.returncode==0 and len(statuses)>10, tests=statuses)
            else:
                for n in range(args.repeat):
                    with ExitStack() as stack:
                        base, proc, worker, secondary = services(stack, lab, env, args.profile, str(n))
                        if args.suite=="read":
                            v = read_matrix(base, proc, c, creds, rooms, args.profile)
                            out["cases"][str(n)] = dict(ok=all(r["ok"] for r in v.values()), routes=v)
                        if args.suite=="write":
                            for width, split in ((32,False),(200,False),(200,True)):
                                label = f"{n}-{width}-"+("separate" if split else "same")
                                v = write_case(base, proc, worker, c, creds, width, split)
                                out["cases"][label]=v
                                print(label,v["statuses"],"state errors",v["wrong_unread"],v["jobs"],flush=True)
                                a.dump(lab/"fast.json",out)
                        if args.suite=="contract":
                            with httpx.Client(base_url=base,trust_env=False,timeout=15) as h:
                                v = a.route_checks(h,c,creds)
                            out["cases"][str(n)] = dict(ok=all(r["pass"] for r in v.values()), routes=v)
                            if args.profile!="rust":
                                a.record(out["cases"], "media-"+str(n), lambda: media_probe(base,creds,c))
                                entry=out["cases"]["media-"+str(n)]
                                entry["ok"]=entry["pass"] and entry["evidence"]["ok"]
                        if args.suite=="inbox":
                            out["cases"][str(n)] = asyncio.run(inbox_probe(base,c,creds,secondary if args.variant=="bridge" else None))
                        if args.suite=="ws":
                            a.record(out["cases"],str(n),lambda:asyncio.run(ws_writes(base,c,creds)))
                            entry=out["cases"][str(n)]
                            entry["ok"]=entry["pass"] and entry["evidence"]["ok"]
                        if args.suite=="profile":
                            out["cases"][str(n)] = profile_waits(base,proc,worker,pg,c,creds)
                        if args.suite=="stall":
                            out["cases"][str(n)] = asyncio.run(stalled_peer(base,c,creds))
                        if args.suite=="loop":
                            assert args.profile!="rust"
                            wave=do_fanout(lab,base,proc,c,creds,200,"diagnostic-"+str(n),8,secondary,worker)
                            with httpx.Client(base_url=base,trust_env=False,headers=a.headers(creds[1])) as h:
                                timing=a.payload(h.get("/_lab/timing"))
                                health=a.payload(h.get(a.ROOT+"/health"))
                            out["cases"][str(n)]=dict(ok=wave["ok"],timing=timing,
                               health={k:health.get(k) for k in ("event_outbox_avg_job_ms","slow_consumer_disconnects",
                                      "publish_queue_wait_ms_critical_p95","relay_db_dispatch_lag_ms_p95")},
                               raw=wave["raw"],raw_sha=wave["raw_sha"])
                        if args.suite=="survey":
                            out["cases"][str(n)] = survey(base,c,creds)
                        if args.suite in ("live","steady"):
                            plan = [(50,5,8),(200,5,8)] if args.suite=="live" else [(50,20,150)]
                            for peers,rate,bursts in plan:
                                label=f"{n}-{peers}"
                                scale.PERIOD = scale.SENDERS/rate
                                try: v=do_fanout(lab,base,proc,c,creds,peers,label,bursts,
                                        secondary if args.variant=="bridge" else None,worker)
                                except (ValueError, RuntimeError, TimeoutError) as e:
                                    v=dict(ok=False,error=f"{type(e).__name__}: {str(e)[:180]}")
                                out["cases"][label]=v
                                print(label,v["ok"],v.get("last_pct",v.get("error")),flush=True)
                    a.dump(lab/"fast.json",out)
    out["cluster_stopped"] = not (lab/"pgdata/postmaster.pid").exists()
    a.dump(lab/"fast.json",out)
    print("Evidence:",lab/"fast.json",flush=True)
    return 0 if out["cluster_stopped"] and all(v.get("all_correct",v.get("ok")) for v in out["cases"].values()) else 1


if __name__=="__main__":
    sys.exit(main())
