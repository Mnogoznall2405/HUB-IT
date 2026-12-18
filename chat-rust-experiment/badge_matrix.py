"""Disposable two-process inbox acceptance and comparable end-user latency measurements."""
import argparse
import asyncio
import hashlib
import json
import secrets
import sys
import tempfile
import time
from contextlib import AsyncExitStack, ExitStack
from pathlib import Path

import httpx
import psycopg
import websockets

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fast_matrix as f


a, kit = f.a, f.kit
PATCH = kit.HERE / "badge-python.patch"
BINARY = a.TMP / "chat-rust-badge-target/release/chatd-server.exe"
REF = "hubit_inbox_ref_v1"


def counts(c, room):
    return dict(c.execute("""SELECT payload_json::jsonb->>'distribution', count(*)
        FROM chat.chat_realtime_events WHERE payload_json::jsonb->>'conversation_id'=%s
        GROUP BY 1""", (room,)).fetchall())


def baseline(c, users):
    # Only these newly created, active and unmuted fixture identities participate.
    return {u: (m,n,k) for u,m,n,k in c.execute("""SELECT s.user_id,sum(s.unread_count),
        count(*) FILTER (WHERE s.unread_count>0),sum(s.unread_mention_count)
        FROM chat.chat_conversation_user_state s JOIN chat.chat_members m USING (conversation_id,user_id)
        WHERE s.user_id=ANY(%s) AND m.left_at IS NULL AND NOT (s.is_muted OR s.is_archived)
        GROUP BY s.user_id""", (users,)).fetchall()}


class Inbox:
    def __init__(self, room):
        self.room=room
        self.messages=[]
        self.badges=[]
        self.sidebar=[]

    async def collect(self, ws):
        async for raw in ws:
            at=time.perf_counter()
            e=json.loads(raw)
            if e.get("conversation_id")!=self.room and not (
                    e["type"]=="chat.unread.summary" and not e.get("conversation_id")): continue
            p=e.get("payload",{})
            if e["type"]=="chat.message.created":
                self.messages.append((p["id"],p["body"],p["conversation_seq"],at))
            elif e["type"]=="chat.unread.summary":
                self.badges.append((p["messages_unread_total"],p["conversations_unread"],p["mentions_unread_total"],at))
            elif e["type"]=="chat.conversation.updated":
                v=p["conversation"]
                if v["id"]==self.room:
                    self.sidebar.append((v["unread_count"],v["unread_mention_count"],v.get("last_message_id"),at))


def delivery_mismatches(boxes, expected):
    """Count readers by failure kind; keep strict sequence equality as the acceptance gate."""
    by_id = {mid: (body, seq) for mid, body, seq in expected}
    failures = dict(missing=0, duplicate=0, unexpected=0, changed=0, reordered=0)
    for box in boxes.values():
        seen = {row[0] for row in box.messages}
        failures["missing"] += not seen.issuperset(by_id)
        failures["duplicate"] += len(seen) != len(box.messages)
        failures["unexpected"] += not seen.issubset(by_id)
        failures["changed"] += any(mid in by_id and by_id[mid] != (body, seq)
                                   for mid, body, seq, _ in box.messages)
        failures["reordered"] += any(a[2] > b[2] for a, b in zip(box.messages, box.messages[1:]))
    return failures


async def connect(stack, public, room, token):
    ws=await stack.enter_async_context(websockets.connect(public.replace("http:", "ws:")+a.ROOT+"/ws",
        proxy=None,compression=None,close_timeout=1,additional_headers=a.headers(token)))
    await ws.send(json.dumps(dict(type="chat.subscribe_inbox",request_id="in",payload={})))
    async with asyncio.timeout(15):
        while json.loads(await ws.recv()).get("type")!="chat.snapshot": pass
    seen=Inbox(room)
    task=asyncio.create_task(seen.collect(ws))
    async def finish():
        task.cancel()
        await asyncio.gather(task,return_exceptions=True)
    stack.push_async_callback(finish)
    return seen


async def until(fn, seconds):
    stop=time.monotonic()+seconds
    while not fn() and time.monotonic()<stop: await asyncio.sleep(.02)
    return bool(fn())


def right_end(box, goal, n, mentions, mid):
    return (box.badges and box.badges[-1][:3]==goal and box.sidebar and
            box.sidebar[-1][:3]==(n,mentions,mid))


async def load(public, writer, c, creds, peers, bursts, *, room=None, socket_send=None, timeline=False,
               rate=None, connect_batch=1, trace_order=False, observe=None):
    if room is None:
        room,=a.make_rooms(c,[peers+4])
    path=a.ROOT+f"/conversations/{room}/messages"
    users=list(range(4,peers+4))
    readers = public if isinstance(public, tuple) else (public,)
    def endpoint(u):
        return readers[(u - 4) % len(readers)]
    b=baseline(c,[a.FIRST+u for u in users])
    before={u:tuple(map(int,b.get(a.FIRST+u,(0,0,0)))) for u in users}
    boxes={}
    sends=[]
    lag=[]
    async with AsyncExitStack() as stack:
        authors=[await stack.enter_async_context(httpx.AsyncClient(base_url=writer,trust_env=False,timeout=20,
                headers=a.headers(tok))) for tok in creds[:4]]
        for start in range(0, len(users), connect_batch):
            batch = users[start:start+connect_batch]
            if connect_batch == 1:
                u = batch[0]
                try: boxes[u]=await connect(stack,endpoint(u),room,creds[u])
                except websockets.exceptions.InvalidStatus as exc:
                    return dict(ok=False,phase="setup",connected=len(boxes),http=exc.response.status_code)
            else:
                outcomes = await asyncio.gather(*(connect(stack,endpoint(u),room,creds[u]) for u in batch),
                                                return_exceptions=True)
                for u, outcome in zip(batch, outcomes):
                    if isinstance(outcome, websockets.exceptions.InvalidStatus):
                        return dict(ok=False,phase="setup",connected=len(boxes),http=outcome.response.status_code)
                    if isinstance(outcome, BaseException):
                        raise outcome
                    boxes[u] = outcome
        async def send(i, wave, due):
            data=a.msg(f"wave-{wave}-{i} @group-lab-4")
            t=time.perf_counter()
            if socket_send is None:
                m=a.payload(await authors[i].post(path,json=data))
            else:
                # Keep the final HTTP retry: the web composer falls back with the same key.
                m=await socket_send(i,data)
            end=time.perf_counter()
            assert m["client_message_id"]==data["client_message_id"] and m["body"]==data["body"]
            return dict(seq=m["conversation_seq"],id=m["id"],body=m["body"],author=i,request=data,start=t,
                        ack_ms=(end-t)*1000,lag_ms=(t-due)*1000)
        def goal(u,n):
            x,y,z=before[u]
            return x+n,y+1,z+(n if u==4 else 0)
        async def settle(rows, secs):
            n=len(rows)
            mid=max(rows,key=lambda r:r["seq"])["id"]
            return await until(lambda:all(len(v.messages)>=n and right_end(v,goal(u,n),n,n if u==4 else 0,mid)
                                          for u,v in boxes.items()),secs)
        t=time.perf_counter()
        sends.extend(await asyncio.gather(*(send(i,0,t) for i in range(4))))
        if not await settle(sends,15):
            return dict(ok=False,phase="warmup",peers=peers,message_clients=sum(len(box.messages)==4 for box in boxes.values()),
                        badges=sum(bool(v.badges and v.badges[-1][:3]==goal(u,4)) for u,v in boxes.items()),
                        sidebars=sum(bool(v.sidebar and v.sidebar[-1][0]==4) for v in boxes.values()),
                        example=dict(summary=boxes[4].badges[-1:],sidebar=boxes[4].sidebar[-1:]))
        if observe:
            await observe("start")
        sql0=f.scale.sql_stats(c)
        lsn,=c.execute("SELECT pg_current_wal_insert_lsn()::text").fetchone()
        tasks=[]
        origin=time.perf_counter()
        for w in range(1,bursts+1):
            if rate is not None:
                for i in range(4):
                    due = origin + ((w - 1) * 4 + i) / rate
                    await asyncio.sleep(max(0, due - time.perf_counter()))
                    tasks.append(asyncio.create_task(send(i, w, due)))
                continue
            due=origin+(w-1)*.8
            await asyncio.sleep(max(0,due-time.perf_counter()))
            tasks.extend(asyncio.create_task(send(i,w,due)) for i in range(4))
        sends.extend(await asyncio.gather(*tasks))
        settled=await settle(sends,30)
        if observe:
            await observe("finish")
        ordered=sorted(sends,key=lambda r:r["seq"])
        last=ordered[-1]
        jobs=f.wait_jobs(c,[room])
        sql1=f.scale.sql_stats(c)
        assert sql1[2]==sql0[2], "SQL statement counters were evicted during the measurement"
        wal,=c.execute("SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(),%s::pg_lsn)::bigint",(lsn,)).fetchone()
        expected=[(r["id"],r["body"],r["seq"]) for r in ordered]
        valid_text=all([v[:3] for v in box.messages]==expected for box in boxes.values())
        mismatches = {} if valid_text else {"before_retry": delivery_mismatches(boxes, expected)}
        n=len(sends)
        good_ends=sum(bool(right_end(box,goal(u,n),n,n if u==4 else 0,last["id"])) for u,box in boxes.items())
        regress=sum(any(any(i[j]>k[j] for j in (0,1,2)) for i,k in zip(box.badges,box.badges[1:])) for box in boxes.values())
        last_ms=[]; badge_ms=[]
        cursor={u:0 for u in boxes}
        for r in ordered[4:]:
            seq=r["seq"]
            if valid_text:
                last_ms.append(round(1000*(max(box.messages[seq-1][3] for box in boxes.values())-r["start"]),3))
            # One absolute update may cover a wave of four. Time until every client has caught up.
            stamps=[]
            for u,box in boxes.items():
                target=goal(u,seq)
                offset=cursor[u]
                while offset<len(box.badges) and any(box.badges[offset][j]<target[j] for j in (0,1,2)):
                    offset+=1
                cursor[u]=offset
                if offset<len(box.badges): stamps.append(box.badges[offset][3])
            if len(stamps)==peers:
                badge_ms.append(round(1000*(max(stamps)-r["start"]),3))
        ack=[round(r["ack_ms"],3) for r in ordered[4:]]
        lag=[r["lag_ms"] for r in ordered[4:]]
        assert a.payload(await authors[last["author"]].post(path,json=last["request"]))["id"]==last["id"]
        await asyncio.sleep(.4)
        retry_no_extra=all([v[:3] for v in box.messages]==expected for box in boxes.values())
        if not retry_no_extra:
            mismatches["after_retry"] = delivery_mismatches(boxes, expected)
        expected_push=[v for r in ordered for v in f.push.expected_rows(r["id"],r["author"],r["body"],
                       [i for i in range(peers+4) if i!=r["author"]],{4})]
        push=f.push.verify_queue(c,room,expected_push)
        commits=c.execute("SELECT id,conversation_seq FROM chat.chat_messages WHERE conversation_id=%s ORDER BY conversation_seq",
                          (room,)).fetchall()
        order = {}
        if trace_order:
            # Select only peer frames for the first reader, not the sender's own copy.
            relayed = [seq for seq, in c.execute("""
                SELECT (frame->'payload'->>'conversation_seq')::bigint
                FROM (SELECT id, payload_json::jsonb AS frame FROM chat.chat_realtime_events) AS events
                WHERE frame->>'event_type' = 'chat.message.created'
                  AND frame->>'conversation_id' = %s
                  AND frame->'target_user_ids' @> jsonb_build_array(%s::bigint)
                ORDER BY id
            """, (room, a.FIRST + 4))]
            seen = [row[2] for row in boxes[4].messages]
            # The HTTP retry can republish the last frame. Sockets deduplicate it.
            unique = list(dict.fromkeys(relayed))
            order = dict(db=[seq for _, seq in commits], relay=relayed, reader=seen,
                         same_as_unique_relay=sum([row[2] for row in box.messages] == unique for box in boxes.values()))
        correct=(settled and valid_text and retry_no_extra and good_ends==peers and not regress and jobs=={"delivered":n}
                 and commits==[(v["id"],i) for i,v in enumerate(ordered,1)] and len(badge_ms)==len(ack))
        return dict(ok=correct and max(lag)<=50,correct=correct,schedule_ok=max(lag)<=50,phase="timed",
            offered=4*bursts,peers=peers,text_clients=peers if valid_text else None,final_badges_and_sidebars=good_ends,
            settled_without_resend=settled,retry_no_extra=retry_no_extra,regressing_badges=regress,
            **({"delivery_mismatches": mismatches} if mismatches else {}),
            **({"order": order} if trace_order else {}),
            badge_frames=sum(len(box.badges) for box in boxes.values()),
            sidebar_frames=sum(len(box.sidebar) for box in boxes.values()),
            **({"start_ms": [r["start"] * 1000 for r in ordered[4:]],
                "measured_keys": [hashlib.sha256(r["id"].encode()).hexdigest()[:16] for r in ordered[4:]]}
               if timeline else {}),
            ack_ms=ack,last_ms=last_ms,badge_ms=badge_ms,schedule_lag_ms=round(max(lag),2),
            push=push,jobs=jobs,refs=counts(c,room),wal_bytes=wal,sql_calls=sql1[0]-sql0[0],
            sql_exec_ms=round(sql1[1]-sql0[1],2),percentiles={k:f.pct(v) for k,v in (("ack",ack),("text",last_ms),("badge",badge_ms))})


async def restart(lab, env, c, pg, creds, owner):
    room,=a.make_rooms(c,[5])
    path=a.ROOT+f"/conversations/{room}/messages"
    public_env=dict(env,CHAT_REALTIME_TRANSPORT="postgres",CHAT_LAB_RECOVER_EVENTS="0")
    with kit.server(lab,public_env,"python","public-"+owner) as (public,_):
        async with AsyncExitStack() as stack:
            ids=[1,2,3,8]
            before=baseline(c,[a.FIRST+i for i in ids])
            boxes={i:await connect(stack,public,room,creds[i]) for i in ids}
            # Hold ONLY the fixture's per-room delivery lock; admission and the message commit remain live.
            with psycopg.connect(**pg,dbname=kit.DB) as blocker:
                blocker.execute("SELECT pg_advisory_xact_lock(hashtextextended('hubit:delivery:'||%s::text,0))",(room,))
                with kit.server(lab,env,"rust","before-"+owner) as (url,child), \
                     httpx.Client(base_url=url,trust_env=False,headers=a.headers(creds[0])) as h:
                    body=a.msg("recover @group-lab-1")
                    m=a.payload(h.post(path,json=body))
                    assert a.payload(h.post(path,json=body))["id"]==m["id"]
                    child.kill()
                    child.wait(timeout=10)
                assert not any(box.badges for box in boxes.values()) and counts(c,room).get(REF,0)==0
                assert f.qualified_rows(c,room,[m["id"]]) in ([("processing",1)],[("queued",1)])
            c.execute("UPDATE chat.chat_event_outbox SET updated_at=now()-interval '5 minutes' WHERE conversation_id=%s AND status='processing'",
                      (room,))
            c.execute("UPDATE chat.chat_members SET left_at=now() WHERE conversation_id=%s AND user_id=%s",(room,a.FIRST+3))
            env2=dict(env,CHAT_RUST_SINGLE_NODE_WRITE="0",CHAT_LAB_RECOVER_EVENTS="1",CHAT_RUST_OUTBOX_WORKER="1")
            with kit.server(lab,env2,owner,"after-"+owner):
                def complete(i):
                    x,y,z=map(int,before.get(a.FIRST+i,(0,0,0)))
                    return right_end(boxes[i],(x+1,y+1,z+int(i==1)),1,int(i==1),m["id"])
                settled=await until(lambda:all(complete(i) for i in (1,2)),15)
                refs=counts(c,room)
                jobs=f.qualified_rows(c,room,[m["id"]])
                queue=f.push.verify_queue(c,room,f.push.expected_rows(m["id"],0,body["body"],[1,2,4],{1}))
            return dict(ok=settled and jobs==[("delivered",1)] and refs.get(REF)==1 and
                        not any(boxes[i].badges or boxes[i].sidebar for i in (3,8)),
                        worker=owner,refs=refs,jobs=jobs,push=queue,
                        clients={i:dict(summary=v.badges[-1][:3] if v.badges else None,sidebar=len(v.sidebar)) for i,v in boxes.items()})


async def two_readers(lab,env,c,creds):
    room,=a.make_rooms(c,[4])
    root=a.ROOT+f"/conversations/{room}"
    with ExitStack() as servers:
        p1,_,_,writer=f.services(servers,lab,env,"hybrid","three")
        p2,_=servers.enter_context(kit.server(lab,dict(env,CHAT_REALTIME_TRANSPORT="postgres"),"python","second-reader"))
        async with AsyncExitStack() as clients:
            h=await clients.enter_async_context(httpx.AsyncClient(trust_env=False,timeout=12))
            boxes={key:await connect(clients,url,room,creds[i])
                   for key,url,i in (("left",p1,1),("right",p2,1),("other",p2,2),("outside",p1,7))}
            # Warm both nodes' real unread caches. Reads after the live event cannot use pre-send totals.
            for url in (p1,p2):
                val=a.payload(await h.get(url+a.ROOT+"/unread-summary",headers=a.headers(creds[1])))
                assert val["messages_unread_total"]==0
            milestones={}
            async def send(text):
                return a.payload(await h.post(writer+root+"/messages",headers=a.headers(creds[0]),json=a.msg(text)))
            def correct(user,count,mentions,mid):
                return right_end(boxes[user],(count,int(count>0),mentions),count,mentions,mid)
            one=await send("one @group-lab-1")
            milestones["both_received_first"]=await until(lambda: all(correct(k,1,1,one["id"]) for k in ("left","right"))
                                 and correct("other",1,0,one["id"]),10)
            a.payload(await h.post(p2+root+"/read",headers=a.headers(creds[1]),json={"message_id":one["id"]}))
            milestones["read_other_node"]=await until(lambda: all(v.badges and v.badges[-1][:3]==(0,0,0)
                                                       for v in (boxes["left"],boxes["right"])),10)
            two=await send("two")
            milestones["after_read_and_send"]=await until(lambda:all(correct(k,1,0,two["id"]) for k in ("left","right"))
                                 and correct("other",2,0,two["id"]),10)
            milestones["fresh_rest"]=True
            for url in (p1,p2):
                latest=a.payload(await h.get(url+a.ROOT+"/unread-summary",headers=a.headers(creds[1])))
                milestones["fresh_rest"] &= (latest["messages_unread_total"],latest["mentions_unread_total"])==(1,0)
            expected=[one["id"],two["id"]]
            milestones["exact_text"]=all([r[0] for r in boxes[k].messages]==expected for k in ("left","right","other"))
            milestones["outside_no_room_data"]=not (boxes["outside"].messages or boxes["outside"].sidebar)
            return dict(ok=all(milestones.values()),milestones=milestones,refs=counts(c,room),
                        badges={k:[v[:3] for v in box.badges] for k,box in boxes.items()})


def main():
    global BINARY
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--candidate",action="store_true",help="Use the separately built finish target.")
    parser.add_argument("mode",choices=["load","restart","mixed","writes","two-readers","contract","native"])
    parser.add_argument("arm",choices=["old","new","python","pynew"])
    parser.add_argument("--peers",type=int,choices=[8,50,200],default=50)
    parser.add_argument("--bursts",type=int,choices=[4,8,75,375],default=8)
    parser.add_argument("--repeat",type=int,choices=[1,2,3],default=2)
    parser.add_argument("--batch",action="store_true",help="coalesce adjacent committed snapshots in one fetched lane")
    args=parser.parse_args()
    if args.candidate:
        assert args.arm=="new"
        BINARY=a.TMP/"chat-rust-finish-target/release/chatd-server.exe"
    assert __debug__
    lab=Path(tempfile.mkdtemp(prefix="group-ab-badge-",dir=a.TMP))
    print("Lab:",lab,args,flush=True)
    kit.copy_sources(lab)
    single=args.arm in ("python","pynew")
    patches=[f.PATCH,f.PY_LANE]+([] if args.arm=="python" else [f.PY_BRIDGE])+([PATCH] if args.arm in ("new","pynew") else [])
    if args.arm=="pynew": patches.append(kit.HERE/"badge-writer-python.patch")
    if args.batch:
        assert args.arm in ("new","pynew")
        patches.append(kit.HERE/"badge-batch-python.patch")
    for p in patches:f.patch_fixture(lab,p)
    f.push.local_preferences(lab)
    kit.RUST=BINARY if args.arm=="new" else f.BRIDGE
    key=secrets.token_hex(32)
    out=dict(args=vars(args),patches={p.name:f.sha(p) for p in patches},binary=f.sha(kit.RUST) if not single else None,
             harness=f.sha(Path(__file__)),source=hashlib.sha256(b"".join(p.relative_to(lab).as_posix().encode()
             +hashlib.sha256(p.read_bytes()).digest() for p in sorted((lab/"WEB-itinvent/backend").rglob("*.py")))).hexdigest(),cases={})
    with kit.cluster(lab,statement_stats=True) as (url,pg):
        env=kit.setup_fixture(lab,url,key)
        env.update(CHAT_RUST_LAB_GROUP_PUSH="1",CHAT_RUST_LAB_DELIVERY_LANE="1",CHAT_LAB_RECOVER_EVENTS="1",CHAT_RUST_OUTBOX_WORKER="1")
        if args.mode=="contract":env["CHAT_SCHEDULED_MESSAGES_ENABLED"]="1"
        if args.arm!="python":env["CHAT_RUST_LAB_PYTHON_RELAY"]="1"
        with psycopg.connect(**pg,dbname=kit.DB,autocommit=True) as c:
            c.execute("CREATE EXTENSION pg_stat_statements")
            kit.seed(c,[a.uid()],[204])
            c.execute("""UPDATE app.sessions SET device_label='Chrome on Windows',user_agent='Mozilla/5.0 (Windows NT 10.0) Chrome/132.0',
                      ip_address='192.0.2.1',idle_expires_at=last_seen_at+interval '30 minutes' WHERE user_id BETWEEN %s AND %s""",
                      (a.FIRST,a.FIRST+203))
            creds=kit.tokens(key,204)
            if args.mode=="restart":
                for owner in ("python","rust"):
                    out["cases"][owner]=asyncio.run(restart(lab,env,c,pg,creds,owner))
            elif args.mode=="mixed":
                out["cases"]["mixed"]=asyncio.run(f.multi_node(lab,env,c,creds))
                out["cases"]["visibility"]=asyncio.run(f.relay_access(lab,env,c,creds))
            elif args.mode=="two-readers":
                out["cases"]["three-processes"]=asyncio.run(two_readers(lab,env,c,creds))
            elif args.mode=="native":
                assert args.arm=="new" and not args.batch
                a.TARGET=BINARY.parent.parent
                results=a.native_tests(lab,url,env)
                out["cases"]["workspace"]=dict(ok=all(not r["exit"] for r in results),binaries=results)
            else:
                for n in range(args.repeat):
                    with ExitStack() as stack:
                        worker=None
                        if single:
                            base,p=stack.enter_context(kit.server(lab,dict(env,CHAT_REALTIME_TRANSPORT="postgres"),"python",f"ref{n}"))
                            writer=base
                        else:base,p,worker,writer=f.services(stack,lab,env,"hybrid",str(n))
                        if args.mode=="writes":
                            for split in (False,True):
                                out["cases"][f"{n}-{int(split)}"]=f.write_case(writer,p,worker,c,creds,200,split)
                        elif args.mode=="contract":
                            with httpx.Client(base_url=base,trust_env=False,timeout=15) as h:
                                routes=a.route_checks(h,c,creds)
                            media=f.media_probe(base,creds,c)
                            out["cases"][str(n)]=dict(ok=all(r["pass"] for r in routes.values()) and media["ok"],
                                                    routes=routes,media=media)
                        else:
                            r=asyncio.run(load(base,writer,c,creds,args.peers,args.bursts))
                            out["cases"][str(n)]=r
                            print(n,r["ok"],r.get("percentiles",r.get("phase")),flush=True)
                    a.dump(lab/"badge.json",out)
    out["cluster_stopped"]=not (lab/"pgdata/postmaster.pid").exists()
    a.dump(lab/"badge.json",out)
    print("Evidence:",lab/"badge.json",flush=True)
    return 0 if out["cluster_stopped"] and all(r.get("all_correct",r["ok"]) for r in out["cases"].values()) else 1


if __name__=="__main__":sys.exit(main())
