"""Exercise the public Python HTTP route, never an existing service or database."""
import argparse
import asyncio
import json
import os
import secrets
import subprocess
import sys
import tempfile
import time
from contextlib import AsyncExitStack, nullcontext
from pathlib import Path
from urllib.parse import urlsplit

import httpx
import psycopg
import websockets

sys.path.insert(0,str(Path(__file__).resolve().parent))
import badge_matrix as b


a,f,kit=b.a,b.f,b.kit
PATCH=kit.HERE/"route-python.patch"
CHAIN=(f.PATCH,f.PY_LANE,f.PY_BRIDGE,b.PATCH,kit.HERE/"badge-writer-python.patch",
       kit.HERE/"badge-batch-python.patch",PATCH,kit.HERE/"route-order-python.patch")
CANDIDATE=a.TMP/"chat-rust-finish-target/release/chatd-server.exe"


def origin(env,port,rooms):
    return dict(env,CHAT_LAB_GROUP_ROUTE_PORT=str(port),CHAT_LAB_GROUP_ROUTE_ROOMS=",".join(rooms))


def outstanding(c):
    # Old workers do not understand either intent. Run only after routed writers have stopped.
    return c.execute("""SELECT count(*) FROM chat.chat_event_outbox
        WHERE event_type='chat.message.delivery_state' AND status<>'delivered'
        AND (payload_json::jsonb ? 'lab_group_push_preview' OR payload_json::jsonb ? 'lab_inbox_ref_v1')""").fetchone()[0]


def ledger(c,room):
    return c.execute("""SELECT m.id,m.client_message_id,m.conversation_seq,
        (SELECT count(*) FROM chat.chat_event_outbox j WHERE j.message_id=m.id AND j.event_type='chat.message.delivery_state'),
        (SELECT count(*) FROM chat.chat_realtime_events r WHERE r.origin_node_id='rust-lab-writer'
               AND r.payload_json::jsonb->'payload'->>'message_id'=m.id),
        (SELECT count(*) FROM chat.chat_realtime_events r WHERE r.origin_node_id='rust-lab-delivery'
               AND r.payload_json::jsonb->'payload'->>'message_id'=m.id)
        FROM chat.chat_messages m WHERE m.conversation_id=%s ORDER BY m.conversation_seq""",(room,)).fetchall()


class LostReply:
    """One-request TCP connections; drop only selected real upstream responses after a 200."""
    def __init__(self,writer,room):
        self.writer=writer
        self.path=a.ROOT+f"/conversations/{room}/messages"
        self.drop=set()
        self.seen=[]
        self.errors=[]

    async def serve(self,reader,stream):
        try:
            headers=await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"),4)
            lines=headers.split(b"\r\n")
            if lines[0]!=f"POST {self.path} HTTP/1.1".encode():raise ValueError("unexpected request target")
            fields={k.lower():v.strip() for k,v in (line.split(b":",1) for line in lines[1:] if line)}
            if b"cookie" in fields:raise ValueError("cookie forwarding is not permitted")
            n=int(fields[b"content-length"])
            if not 0<n<=65536:raise ValueError("unexpected fixture body size")
            data=await reader.readexactly(n)
            key=json.loads(data)["client_message_id"]
            async with httpx.AsyncClient(trust_env=False,follow_redirects=False,timeout=5) as h:
                response=await h.post(self.writer+self.path,content=data,headers={
                    "Content-Type":"application/json","Authorization":fields[b"authorization"].decode("ascii")})
            self.seen.append((key,response.status_code))
            if response.status_code==200 and key in self.drop:
                self.drop.remove(key)
                return
            body=response.content
            retry=response.headers.get("retry-after","")
            header=f"Retry-After: {retry}\r\n" if retry.isdigit() else ""
            stream.write((f"HTTP/1.1 {response.status_code} Fixture\r\nContent-Type: application/json\r\n"
                          f"Connection: close\r\n{header}Content-Length: {len(body)}\r\n\r\n").encode()+body)
            await stream.drain()
        except Exception as exc:
            self.errors.append(type(exc).__name__)
        finally:
            stream.close()
            await stream.wait_closed()


async def rehearse(lab,legacy,env,c,pg,creds,result):
    room,other,direct=a.make_rooms(c,[4,4,2])
    c.execute("UPDATE chat.chat_conversations SET kind='direct' WHERE id=%s",(direct,))
    path=a.ROOT+f"/conversations/{room}/messages"
    public_port=kit.free_port()
    public=f"http://127.0.0.1:{public_port}"
    synthetic=[a.msg(body) for body in ("accepted @group-lab-1","reply discarded","rollback @group-lab-1","did not reach Rust")]
    ids=[]
    async with AsyncExitStack() as clients:
        observer,_=clients.enter_context(kit.server(lab,dict(env,CHAT_LAB_RECOVER_EVENTS="0"),"python","observer"))
        peer=await b.connect(clients,observer,room,creds[1])
        http=await clients.enter_async_context(httpx.AsyncClient(base_url=public,trust_env=False,timeout=12))
        async def post(data,number=0,url=path):
            return await http.post(url,json=data,headers=a.headers(creds[number]))
        rust_port=kit.free_port()
        with kit.server(lab,env,"rust","writer",port=rust_port) as (writer,_):
            tap=LostReply(writer,room)
            wire=await asyncio.start_server(tap.serve,"127.0.0.1",kit.free_port())
            tap_port=wire.sockets[0].getsockname()[1]
            assert tap_port>=49152
            try:
                staged=origin(env,tap_port,[room,direct])
                with kit.server(lab,staged,"python","route-on",port=public_port):
                    unsigned=await http.post(path,json=a.msg("unsigned"))
                    stranger=await post(a.msg("not a member"),7)
                    invalid=await post(a.msg("invalid",kind="unsupported"))
                    assert unsigned.status_code==401 and stranger.status_code==403 and invalid.status_code==422
                    assert not tap.seen and not ledger(c,room)
                    first=a.payload(await post(synthetic[0]))
                    ids.append(first["id"])
                    assert first["sender"]["id"]==a.FIRST and first["is_own"] and first["body"]==synthetic[0]["body"]
                    async with httpx.AsyncClient(base_url=public,trust_env=False,cookies={
                            "itinvent_access_token":creds[0],"fixture_theme":"light"}) as browser:
                        repeat=a.payload(await browser.post(path,json=synthetic[0]))
                    assert repeat["id"]==ids[0] and repeat["client_message_id"]==synthetic[0]["client_message_id"]
                    assert tap.seen==[(synthetic[0]["client_message_id"],200)]*2
                    result["cookie_retry_via_rust"]=True
                    result["access_and_input"]=[unsigned.status_code,stranger.status_code,invalid.status_code]
                    for r in (1,2):
                        key=synthetic[r]["client_message_id"]
                        tap.drop.add(key)
                        if r==2:
                            # Keep state pending across ingress shutdown. The message commit needs no delivery lock.
                            block=clients.enter_context(psycopg.connect(**pg,dbname=kit.DB))
                            block.execute("SELECT pg_advisory_xact_lock(hashtextextended('hubit:delivery:'||%s::text,0))",(room,))
                        failed=await post(synthetic[r])
                        assert failed.status_code==503 and failed.headers.get("retry-after")=="1" and not tap.drop
                        records=ledger(c,room)
                        mid=records[-1][0]
                        assert len(records)==r+1 and records[-1][1:5]==(key,r+1,1,1)
                        ids.append(mid)
                        if r==1:
                            assert a.payload(await post(synthetic[r]))["id"]==mid
                        result["lost_ack_"+str(r)]=dict(upstream=200,public=failed.status_code,seq=r+1)
                    assert not tap.errors and len(tap.seen)==5
                # No new routed writes; in-flight durable work still outstanding. Old rollback must be refused.
                result["old_blocked_while_pending"]=outstanding(c)
                assert result["old_blocked_while_pending"]>0
            finally:
                wire.close()
                await wire.wait_closed()
        # Real connection refusal at the dead writer port, not a mocked 503 or a second Python send.
        with kit.server(lab,origin(env,rust_port,[room]),"python","writer-offline",port=public_port):
            before=ledger(c,room)
            res=await post(synthetic[3])
            assert res.status_code==503 and res.headers.get("retry-after")=="1" and ledger(c,room)==before
            result["unreachable"]=dict(status=res.status_code,commits=0)
        block.commit()
        c.execute("""UPDATE chat.chat_event_outbox SET updated_at=now()-interval '5 minutes'
            WHERE status='processing' AND conversation_id=%s""",(room,))
        with kit.server(lab,env,"python","route-off",port=public_port):
            assert await b.until(lambda:outstanding(c)==0,20)
            retry=a.payload(await post(synthetic[2]))
            assert retry["id"]==ids[2] and retry["conversation_seq"]==3
            fresh=a.payload(await post(synthetic[3]))
            ids.append(fresh["id"])
            assert fresh["conversation_seq"]==4
            assert await b.until(lambda:len(peer.messages)>=4 and peer.sidebar and peer.sidebar[-1][:3]==(4,2,ids[-1])
                                 and peer.badges and peer.badges[-1][:3]==(4,1,2),15)
            await asyncio.sleep(.5)
            assert [x[:3] for x in peer.messages]==[(mid,data["body"],i) for i,(mid,data) in enumerate(zip(ids,synthetic),1)]
            rows=ledger(c,room)
            assert rows==[(mid,data["client_message_id"],i,1,int(i<4),1) for i,(mid,data) in enumerate(zip(ids,synthetic),1)]
            queue=f.push.verify_queue(c,room,[x for mid,data in zip(ids,synthetic) for x in f.push.expected_rows(mid,0,data["body"],[1,2,3],{1} if "@" in data["body"] else set())])
            result["updated_rollback"]=dict(history_ids=ids,seq=[r[2] for r in rows],writer_refs=[r[4] for r in rows],
                completed_refs=[r[5] for r in rows],live_frames=len(peer.messages),peer_counts=peer.badges[-1][:3],push=queue)
        assert outstanding(c)==0
        # Old code has no acknowledgement of the new marker; verify only the drained sequence, not mixed writers.
        with kit.server(legacy,dict(env,CHAT_RUST_LAB_PYTHON_RELAY="0",CHAT_RUST_LAB_DELIVERY_LANE="0"),
                        "python","legacy-drained",port=public_port):
            page=a.payload(await http.get(path,headers=a.headers(creds[1])))["items"]
            assert sorted((m["conversation_seq"],m["id"]) for m in page)==list(enumerate(ids,1))
            old_data=a.msg("legacy after drain")
            next_msg=a.payload(await post(old_data))
            assert next_msg["conversation_seq"]==5
            assert f.wait_jobs(c,[room])=={"delivered":5}
            q=f.push.verify_queue(c,room,[x for mid,data in zip(ids+[next_msg["id"]],synthetic+[old_data])
                                  for x in f.push.expected_rows(mid,0,data["body"],[1,2,3],{1} if "@" in data["body"] else set())])
            result["old_after_drain"]=dict(pending=0,history=len(page),new_seq=5,push=q)
    # Exercise native fallback *while* routing is enabled. Rust provenance is recorded atomically with the message.
    with kit.server(lab,env,"rust","eligibility") as (writer,_), \
         kit.server(lab,origin(env,urlsplit(writer).port,[room,direct]),"python","eligibility-public") as (url,_):
        async with httpx.AsyncClient(base_url=url,trust_env=False,headers=a.headers(creds[0])) as h:
            probes={"group_outside_cohort":(other,a.msg("not selected")),"non_group":(direct,a.msg("direct")),
                    "markdown":(room,a.msg("**markdown**",body_format="markdown")),"reply":(room,a.msg("reply",reply_to_message_id=ids[0])),
                    "no_key":(room,{"body":"no key"}),"contact":(room,a.msg('{"name":"Fixture","phone":"+12345"}',kind="contact"))}
            result["python_only"]={}
            for name,(rid,data) in probes.items():
                resp=await h.post(a.ROOT+f"/conversations/{rid}/messages",json=data)
                obj=a.payload(resp)
                record=next(r for r in ledger(c,rid) if r[0]==obj["id"])
                assert record[4]==0 and (obj["body_format"]==data.get("body_format","plain"))
                result["python_only"][name]=resp.status_code
        with httpx.Client(base_url=url,trust_env=False,timeout=15) as h:
            routes=a.route_checks(h,c,creds)
        result["public_contract"]={k:v["pass"] for k,v in routes.items()}
        assert all(result["public_contract"].values()),[(k,v) for k,v in routes.items() if not v["pass"]]
        async with httpx.AsyncClient(base_url=url,trust_env=False,headers=a.headers(creds[0])) as h:
            limited=await h.post(a.ROOT+"/conversations/group",json={"title":"sixth","member_user_ids":[a.FIRST+1]})
            assert limited.status_code==429
            result["sixth_group_in_one_minute"]=limited.status_code
            root=a.ROOT+f"/conversations/{room}"
            upload_key=a.uid()
            session=a.payload(await h.post(root+"/upload-sessions",json={"files":[{
                "file_name":"route.txt","mime_type":"text/plain","size":3,"original_size":3}],
                "client_message_id":upload_key}))
            upload=a.ROOT+"/upload-sessions/"+session["session_id"]
            fid=session["files"][0]["file_id"]
            for repeated in (False,True):
                chunk=a.payload(await h.put(upload+f"/files/{fid}/chunks/0?offset=0",content=b"ABC"))
                assert chunk["already_present"]==repeated and chunk["file_complete"]
            file=a.payload(await h.post(upload+"/complete"))
            again=a.payload(await h.post(upload+"/complete"))
            assert file["id"]==again["id"] and len(file["attachments"])==1
            assert c.execute("""SELECT m.id,count(a.id) FROM chat.chat_messages m
                LEFT JOIN chat.chat_message_attachments a ON a.message_id=m.id
                WHERE m.conversation_id=%s AND m.client_message_id=%s GROUP BY m.id""",
                (room,upload_key)).fetchall()==[(file["id"],1)]
            assert next(row for row in ledger(c,room) if row[0]==file["id"])[4]==0
            result["attachment"]=dict(chunk_retried=True,complete_retried=True,messages=1,files=1)

            # Same room as routed text. Policy changes take effect even on a warm connection.
            member=a.headers(creds[2])
            a.payload(await h.patch(root+"/profile",json={"posting_policy":"managers"}))
            before=[r[:5] for r in ledger(c,room)]
            restricted=await h.post(path,json=a.msg("not a manager"),headers=member)
            assert restricted.status_code==403 and [r[:5] for r in ledger(c,room)]==before
            a.payload(await h.patch(root+"/profile",json={"posting_policy":"all","slow_mode_seconds":60}))
            permitted=a.payload(await h.post(path,json=a.msg("one permitted text"),headers=member))
            before=[r[:5] for r in ledger(c,room)]
            assert before[-1][0]==permitted["id"] and before[-1][4]==1
            slow=await h.post(path,json=a.msg("too soon"),headers=member)
            assert slow.status_code==429 and 0<int(slow.headers["retry-after"])<=60
            assert [r[:5] for r in ledger(c,room)]==before
            result["posting_rules"]=dict(managers_only=403,allowed=200,slow_mode=429,denied_commits=0)
    return result


async def recovery(lab,legacy,env,c,creds,result):
    room,unsafe=a.make_rooms(c,[4,4])
    port=kit.free_port()
    held=dict(env,CHAT_RUST_OUTBOX_WORKER="0",CHAT_LAB_RECOVER_EVENTS="0")
    async with AsyncExitStack() as stack:
        public,_=stack.enter_context(kit.server(lab,origin(held,port,[room,unsafe]),"python","restart-api"))
        h=await stack.enter_async_context(httpx.AsyncClient(base_url=public,trust_env=False,timeout=12,
                                                           headers=a.headers(creds[0])))
        root=a.ROOT+f"/conversations/{room}"
        path=root+"/messages"
        removed=await b.connect(stack,public,room,creds[3])
        initial=await stack.enter_async_context(AsyncExitStack())
        prior=await b.connect(initial,public,room,creds[1])
        data=a.msg("before restart @group-lab-1")
        with kit.server(lab,held,"rust","before-kill",port=port) as (_,child):
            first=a.payload(await h.post(path,json=data))
            child.kill()
            child.wait(timeout=10)
        mid=first["id"]
        assert outstanding(c)==1 and not f.push.queue_rows(c,room)
        assert await b.until(lambda:all(any(x[0]==mid for x in v.messages) for v in (removed,prior)),8)
        await initial.aclose()
        with kit.server(lab,env,"rust","restarted",port=port):
            assert await b.until(lambda:outstanding(c)==0,15)
            retries=await asyncio.gather(*(h.post(path,json=data) for _ in range(4)))
            assert all(a.payload(r)["id"]==mid for r in retries)
            assert ledger(c,room)==[(mid,data["client_message_id"],1,1,1,1)]
            expected=f.push.expected_rows(mid,0,data["body"],[1,2,3],{1})
            result["restart_after_ack"]=dict(retries=len(retries),push=f.push.verify_queue(c,room,expected))
            a.payload(await h.delete(root+f"/members/{a.FIRST+3}"))
            old=a.headers(creds[3])
            denied=await h.post(path,headers=old,json=a.msg("former member"))
            read=await h.get(path,headers=old)
            assert denied.status_code==read.status_code==403
            after=a.msg("current members only")
            new=a.payload(await h.post(path,json=after))
            assert new["conversation_seq"]==3  # seq 2 is the removal notice
            assert await b.until(lambda:outstanding(c)==0,12)
            peer=await b.connect(stack,public,room,creds[1])
            page=a.payload(await h.get(path,headers=a.headers(creds[1]),params={"after_message_id":mid}))
            assert [m["conversation_seq"] for m in page["items"]]==[2,3]
            tail=a.msg("live after reconnect")
            last=a.payload(await h.post(path,json=tail))
            assert await b.until(lambda:any(x[0]==last["id"] for x in peer.messages) and outstanding(c)==0,12)
            await asyncio.sleep(.5)
            assert [x[0] for x in removed.messages if x[0] in {mid,new["id"],last["id"]}]==[mid]
            assert [x[0] for x in peer.messages].count(last["id"])==1
            expected+=f.push.expected_rows(new["id"],0,after["body"],[1,2])
            expected+=f.push.expected_rows(last["id"],0,tail["body"],[1,2])
            result["membership"]=dict(read=read.status_code,write=denied.status_code,removed_texts_after=0,
                 cursor_seq=[2,3],live_seq=last["conversation_seq"],push=f.push.verify_queue(c,room,expected))
        # Negative control: skip draining one committed intent in this disposable room only.
        path=a.ROOT+f"/conversations/{unsafe}/messages"
        with kit.server(lab,held,"rust","unsafe-writer",port=port):
            pending=a.payload(await h.post(path,json=a.msg("unsafe rollback")))
        assert outstanding(c)==1 and not f.push.queue_rows(c,unsafe)
    with kit.server(legacy,dict(env,CHAT_RUST_LAB_PYTHON_RELAY="0",CHAT_RUST_LAB_DELIVERY_LANE="0"),
                    "python","legacy-unsafe") as (base,_):
        assert f.wait_jobs(c,[unsafe])=={"delivered":1}
        async with httpx.AsyncClient(base_url=base,trust_env=False,headers=a.headers(creds[1])) as old:
            assert [m["id"] for m in a.payload(await old.get(path))["items"]]==[pending["id"]]
        assert not f.push.queue_rows(c,unsafe)
        result["negative_control"]=dict(history=1,legacy_job_status="delivered",expected_push=3,actual_push=0)


async def mixed(lab,env,c,creds):
    room,=a.make_rooms(c,[4])
    path=a.ROOT+f"/conversations/{room}/messages"
    async with AsyncExitStack() as stack:
        writer,_=stack.enter_context(kit.server(lab,env,"rust","mixed-rust"))
        base,_=stack.enter_context(kit.server(lab,origin(env,urlsplit(writer).port,[room]),"python","mixed-public"))
        remote,_=stack.enter_context(kit.server(lab,dict(env,CHAT_LAB_RECOVER_EVENTS="0"),"python","mixed-observer"))
        box=await b.connect(stack,base,room,creds[2])
        observer=await b.connect(stack,remote,room,creds[3])
        h=await stack.enter_async_context(httpx.AsyncClient(base_url=base,headers=a.headers(creds[0]),trust_env=False))
        ws=await stack.enter_async_context(websockets.connect(base.replace("http:","ws:")+a.ROOT+"/ws",
                                         proxy=None,additional_headers=a.headers(creds[1])))
        async def http_send(i):
            data=a.msg(f"public-http-{i}")
            m=a.payload(await h.post(path,json=data))
            return m["id"],data["body"],0
        async def ws_send(data):
            rid=a.uid()
            await ws.send(json.dumps(dict(type="chat.send_message",request_id=rid,conversation_id=room,payload=data)))
            async with asyncio.timeout(10):
                while True:
                    m=json.loads(await ws.recv())
                    if m.get("request_id")==rid:
                        assert m["type"]=="chat.command.ok"
                        return m["payload"]["message_id"],data["body"],1
        accepted=[]
        for i in range(16):
            data=a.msg(f"public-ws-{i}")
            accepted.extend(await asyncio.gather(http_send(i),ws_send(data)))
        assert await ws_send(data)==accepted[-1]
        await b.until(lambda:len(box.messages)>=32 and len(observer.messages)>=32,10)
        await asyncio.sleep(.5)
        rows=ledger(c,room)
        queue=f.push.verify_queue(c,room,[row for mid,body,sender in accepted for row in
                                f.push.expected_rows(mid,sender,body,[u for u in range(4) if u!=sender])])
        seqs=[r[2] for r in box.messages]
        expected=[r[0] for r in rows]
        received=[r[0] for r in box.messages]
        relay_order=[r[0] for r in c.execute("""SELECT m.conversation_seq
            FROM chat.chat_realtime_events e JOIN chat.chat_messages m
              ON m.id=coalesce(e.payload_json::jsonb->'payload'->>'message_id',e.payload_json::jsonb->'payload'->>'id')
            WHERE m.conversation_id=%s AND e.payload_json::jsonb->>'event_type'='chat.message.created'
            ORDER BY e.id""",(room,))]
        assert f.wait_jobs(c,[room])=={"delivered":32}
        snapshot=a.payload(await h.get(path,headers=a.headers(creds[2])))
        history=sorted((m["conversation_seq"],m["id"]) for m in snapshot["items"])==list(enumerate(expected,1))
        exact=(len(expected)==32 and set(expected)=={mid for mid,_,_ in accepted} and sorted(received)==sorted(expected))
        accounted=all(r[3]==r[5]==1 and r[4]==int(r[0] in {mid for mid,_,u in accepted if u==0}) for r in rows)
        bodies={mid:body for mid,body,_ in accepted}
        wanted=[(mid,bodies[mid],i) for i,mid in enumerate(expected,1)]
        both=all([m[:3] for m in v.messages]==wanted for v in (box,observer))
        return dict(ok=exact and both and history and accounted and relay_order==list(range(1,33)),
                    confirmed=len(accepted),exact_set=exact,ws_retry_same_id=True,
                    rust_seq=[r[2] for r in rows if r[4]],remote_order=[r[2] for r in observer.messages],both_exact=both,
                    relay_order=relay_order,
                    ws_order=seqs,ordered=received==expected,exact_intents=accounted,history=history,push=queue)


async def socket_authors(stack,base,creds,room):
    sockets=[await stack.enter_async_context(websockets.connect(base.replace("http:","ws:")+a.ROOT+"/ws",
             proxy=None,compression=None,close_timeout=1,additional_headers=a.headers(t))) for t in creds[:4]]
    locks=[asyncio.Lock() for _ in sockets]

    async def send(i,data):
        ws=sockets[i]
        rid=a.uid()
        async with asyncio.timeout(20), locks[i]:
            await ws.send(json.dumps(dict(type="chat.send_message",request_id=rid,conversation_id=room,payload=data)))
            while True:
                event=json.loads(await ws.recv())
                if event.get("request_id")!=rid:continue
                assert event["type"]=="chat.command.ok"
                ack=event["payload"]
                assert ack["ok"] and ack["conversation_id"]==room and ack["client_message_id"]==data["client_message_id"]
                assert ack["message_id"]==ack["message"]["id"] and ack["seq"]==ack["message"]["conversation_seq"]
                return ack["message"]
    return send


def browser_case(lab,env,c,creds,*,python_only):
    c.execute("UPDATE app.users SET about_onboarding_completed_at=now() WHERE id=ANY(%s)",
              ([a.FIRST,a.FIRST+1],))
    room,=a.make_rooms(c,[4])
    script=kit.HERE/"browser_rehearsal.cjs"
    other,=a.make_rooms(c,[2])
    build=os.environ.get("CHAT_LAB_UI_BUILD","build-final")
    assert build in {"build","build-updated","build-final","build-p0","build-p1","build-p2","build-p3","build-p4","build-p5","build-p17","build-p18"}
    check_gap = build in {"build-p1","build-p2","build-p3","build-p4","build-p5","build-p17","build-p18"} and python_only
    check_collision = check_gap or (build == "build-p0" and python_only)
    dist=a.TMP/"chat-finish-ui"/build
    assert (dist/"index.html").is_file()
    with (nullcontext((None,None)) if python_only else kit.server(lab,env,"rust","browser-writer")) as (writer,_):
        routed=dict(env,CHAT_LAB_BROWSER="1",CHAT_LAB_UI_BUILD=build)
        if writer:
            routed=origin(routed,urlsplit(writer).port,[room])
        with kit.server(lab,routed,"python","browser-api") as (base,_):
            result=subprocess.run(["node",script],cwd=lab,timeout=175,stdout=subprocess.PIPE,
                input=json.dumps(dict(base=base,room=room,other=other,reader=a.FIRST+1,users=creds[:2],
                                      check_collision=check_collision, check_gap=check_gap)).encode(),
                env=dict(kit.system_env(),E2E_LOCAL="1",NODE_PATH=os.environ.get("NODE_PATH",""),
                         CHAT_LAB_CHROMIUM=os.environ.get("CHAT_LAB_CHROMIUM","")))
            if result.returncode:
                print("Delivery state on failure:", c.execute("""SELECT last_read_seq,unread_count,unread_mention_count
                    FROM chat.chat_conversation_user_state WHERE conversation_id=%s ORDER BY user_id""",(room,)).fetchall())
                raise RuntimeError("Chromium flow failed")
            ui=json.loads(result.stdout)
            assert ui["visible"]==6 and ui["caught_up"] and ui["live_after_reconnect"]
            assert ui["read_receipt"] and ui["badge"]==[1,0] and ui["offline_resend"] and ui["http_fallback"]
            assert ui["reloaded"] and ui["same_key"] and not ui["diagnostics"]
            if check_collision:
                assert ui["collision_verified"]
                pair=c.execute("""SELECT sender_user_id,client_message_id,conversation_seq
                    FROM chat.chat_messages WHERE conversation_id=%s ORDER BY conversation_seq""",(other,)).fetchall()
                expected_pair=[(a.FIRST,1),(a.FIRST+1,2)]
                if check_gap:
                    assert ui["gap_recovered"]
                    assert ui["search"] == {"started":3, "aborted":3 if build in {"build-p2","build-p3","build-p4","build-p5","build-p17","build-p18"} else 0}, ui["search"]
                    expected_pair.append((a.FIRST+1,3))
                    assert f.wait_jobs(c,[other])=={"delivered":3}
                assert [(r[0],r[2]) for r in pair]==expected_pair
                assert pair[0][1] and pair[0][1]==pair[1][1]
            assert f.wait_jobs(c,[room])=={"delivered":6}
            rows=ledger(c,room)
            assert [r[2] for r in rows]==[1,2,3,4,5,6] and len({r[1] for r in rows if r[1]})==6
            assert all(r[3]==1 and r[5]==int(not python_only) for r in rows)
            if python_only:
                assert not any(r[4] for r in rows)
            else:
                assert [r[4] for r in rows[:5]]==[0,1,1,0,0] and rows[5][4] in (0,1)
            # Two readers in the UI and two passive recipients; verify durable cursors, not just badges.
            deadline=time.monotonic()+10
            while True:
                states=c.execute("""SELECT user_id,last_read_seq,unread_count,unread_mention_count
                    FROM chat.chat_conversation_user_state WHERE conversation_id=%s ORDER BY user_id""",
                    (room,)).fetchall()
                if states==[(a.FIRST+i,6 if i<2 else 0,0 if i<2 else 6,0) for i in range(4)]:
                    break
                assert time.monotonic()<deadline,states
                time.sleep(.1)
            messages=c.execute("""SELECT id,body FROM chat.chat_messages
                WHERE conversation_id=%s ORDER BY conversation_seq""",(room,)).fetchall()
            assert [body for _,body in messages]==[f"browser-check-{i}" for i in range(1,7)]
            expected=[v for mid,body in messages for v in f.push.expected_rows(mid,0,body,[1,2,3])]
            return dict(ok=True,ui=ui,states=states,writer_refs=[r[4] for r in rows],push=f.push.verify_queue(c,room,expected),
                        script=f.sha(script),index=f.sha(dist/"index.html"),ui_build=build,
                        chat_chunks={p.name:f.sha(p) for p in (dist/"assets").glob("ChatPageContent-*.js")})


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("mode",choices=["fault","load","ws-load","mixed","recovery","browser"])
    p.add_argument("--candidate",action="store_true",help="Use the separately compiled finish target.")
    p.add_argument("--python-only",action="store_true",help="Browser check on the main Python sources, without lab patches or Rust.")
    p.add_argument("--before-after",action="store_true",
                   help="ABBA: fixed ordered path, previous vs current Rust (HTTP) or Python (WS).")
    p.add_argument("--peers",choices=[8,50,200],type=int,default=200)
    p.add_argument("--full-detail",action="store_true",help="Compare the initial full conversation preflight.")
    p.add_argument("--compare-order",action="store_true",
                   help="HTTP: Python relay vs hybrid. WS: Python local vs Python relay, no Rust process.")
    args=p.parse_args()
    if args.python_only and (args.mode!="browser" or args.candidate or args.full_detail):
        p.error("--python-only requires browser without a Rust variant")
    if args.before_after and (args.mode not in ("load","ws-load") or args.compare_order or args.full_detail or args.candidate):
        p.error("--before-after needs a standalone load or ws-load comparison")
    if args.compare_order and args.mode not in ("load","ws-load"):
        p.error("--compare-order requires a paired load mode")
    assert __debug__
    lab=Path(tempfile.mkdtemp(prefix="group-ab-route-",dir=a.TMP))
    print("Fixture:",lab,flush=True)
    kit.copy_sources(lab)
    patches=CHAIN if args.full_detail else (*CHAIN,kit.HERE/"route-fast-python.patch")
    if args.python_only:
        patches=()
    ws_compare=args.before_after and args.mode=="ws-load"
    if args.compare_order or ws_compare:
        patches+= (kit.HERE/"route-control-python.patch",)
    for patch in patches:f.patch_fixture(lab,patch)
    f.push.local_preferences(lab)
    if ws_compare:
        previous=Path(tempfile.mkdtemp(prefix="group-ab-route-members-",dir=a.TMP))
        kit.copy_sources(previous)
        for patch in (*patches,kit.HERE/"previous-members.patch"):
            f.patch_fixture(previous,patch)
        f.push.local_preferences(previous)
    legacy=None
    if args.mode in ("fault","recovery"):
        legacy=Path(tempfile.mkdtemp(prefix="group-ab-route-old-",dir=a.TMP))
        kit.copy_sources(legacy)
        f.push.local_preferences(legacy)
    kit.RUST=CANDIDATE if args.candidate else b.BINARY
    key=secrets.token_hex(32)
    report=dict(mode=args.mode,patches={p.name:f.sha(p) for p in patches},binary=None if args.python_only else f.sha(kit.RUST),
                harness=f.sha(Path(__file__)),launcher=f.sha(kit.HERE/"lab_python.py"),cases={},ok=False,
                drivers={p.name:f.sha(p) for p in map(Path,[a.__file__,b.__file__,kit.__file__,f.__file__,
                                                           f.scale.__file__,f.push.__file__])})
    if args.before_after:
        report["comparison"]="group_members" if ws_compare else "rust_writer"
        if ws_compare:
            report["before_patch"]=f.sha(kit.HERE/"previous-members.patch")
        else:
            report["candidate_binary"]=f.sha(CANDIDATE)
    report["python_sources"]={name:f.sha(lab/"WEB-itinvent/backend/chat"/name) for name in
                              ("chat_serialization.py","chat_conversation_read_store.py","service.py","chat_delivery_state.py")}
    try:
        with kit.cluster(lab,statement_stats=True) as (url,pg):
            env=kit.setup_fixture(lab,url,key)
            env.update(CHAT_LAB_RECOVER_EVENTS="1",CHAT_SCHEDULED_MESSAGES_ENABLED="1")
            if not args.python_only:
                env.update(CHAT_RUST_LAB_GROUP_PUSH="1",CHAT_RUST_LAB_DELIVERY_LANE="1",CHAT_RUST_LAB_PYTHON_RELAY="1",
                           CHAT_RUST_OUTBOX_WORKER="1",CHAT_REALTIME_TRANSPORT="postgres")
            with psycopg.connect(**pg,dbname=kit.DB,autocommit=True) as c:
                c.execute("CREATE EXTENSION pg_stat_statements")
                initial=a.uid()
                kit.seed(c,[initial],[204])
                # The directory seed is not one of the owner's new groups in this minute.
                c.execute("UPDATE chat.chat_conversations SET created_at=now()-interval '1 day' WHERE id=%s",(initial,))
                c.execute("""UPDATE app.sessions SET device_label='Chrome on Windows',user_agent='Mozilla/5.0 (Windows NT 10.0) Chrome/132.0',
                    ip_address='192.0.2.1',idle_expires_at=last_seen_at+interval '30 minutes' WHERE user_id BETWEEN %s AND %s""",(a.FIRST,a.FIRST+203))
                creds=kit.tokens(key,204)
                if args.mode=="browser":
                    report["cases"]["chromium"]=browser_case(lab,env,c,creds,python_only=args.python_only)
                    report["ok"]=True
                elif args.mode in ("fault","recovery"):
                    if args.mode=="fault":
                        asyncio.run(rehearse(lab,legacy,env,c,pg,creds,report["cases"]))
                    else:
                        asyncio.run(recovery(lab,legacy,env,c,creds,report["cases"]))
                    report["ok"]=True
                elif args.mode=="mixed":
                    for n in range(2):
                        report["cases"][str(n)]=asyncio.run(mixed(lab,env,c,creds))
                    report["ok"]=all(row["ok"] for row in report["cases"].values())
                else:
                    for n,variant in enumerate((False,True,True,False)):
                        routed=variant and not (args.mode=="ws-load" and args.compare_order)
                        ordered_only=args.compare_order and (variant==(args.mode=="ws-load"))
                        py_lab=lab
                        if args.before_after:
                            routed=not ws_compare
                            ordered_only=ws_compare
                            if ws_compare and not variant:
                                py_lab=previous
                            kit.RUST=CANDIDATE if variant else b.BINARY
                        room,=a.make_rooms(c,[args.peers+4])
                        async def wave():
                            async with AsyncExitStack() as st:
                                route_env=dict(env,CHAT_LAB_TIMING="1")
                                if routed:
                                    writer,_=st.enter_context(kit.server(lab,env,"rust",str(n)+"r"))
                                    route_env=origin(route_env,urlsplit(writer).port,[room])
                                elif ordered_only:
                                    route_env["CHAT_LAB_ORDER_ONLY_ROOMS"]=room
                                base,_=st.enter_context(kit.server(py_lab,route_env,"python",str(n)+"p"))
                                send=await socket_authors(st,base,creds,room) if args.mode=="ws-load" else None
                                data=await b.load(base,base,c,creds,args.peers,8,room=room,socket_send=send)
                                if data.get("phase")=="timed":
                                    rows=ledger(c,room)
                                    data["rust_writes"]=sum(r[4] for r in rows)
                                    assert data["rust_writes"]==(36 if routed and not send else 0)
                                    assert len(rows)==36 and all(r[3]==r[5]==1 for r in rows)
                                async with httpx.AsyncClient(base_url=base,trust_env=False) as client:
                                    data["python_timing"]=a.payload(await client.get("/_lab/timing",headers=a.headers(creds[0])))
                                return data
                        data=asyncio.run(wave())
                        data["routed"]=routed
                        data["ordered_only"]=ordered_only
                        if args.before_after:
                            data["revision"]="after" if variant else "before"
                        if data["ok"]:
                            assert data["refs"].get("hubit_group_ref_v1",0)==(36 if routed or ordered_only else 0)
                        report["cases"][str(n)]=data
                        print(n,routed,ordered_only,data["ok"],data.get("phase"),data.get("percentiles"),flush=True)
                    report["ok"]=all(row["ok"] for row in report["cases"].values())
    finally:
        report["cluster_stopped"]=not (lab/"pgdata/postmaster.pid").exists()
        a.dump(lab/"route.json",report)
        print("Evidence:",lab/"route.json",flush=True)
    return 0 if report["ok"] and report["cluster_stopped"] else 1


if __name__=="__main__":sys.exit(main())
