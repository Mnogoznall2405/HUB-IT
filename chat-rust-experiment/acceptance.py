"""Isolated multi-gate acceptance for deciding on the entire chat backend."""
import argparse
import asyncio
import collections
import hashlib
import json
import re
import secrets
import subprocess
import sys
import tempfile
import time
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

import httpx
import psycopg
import websockets

sys.path.insert(0,str(Path(__file__).resolve().parent))
import group_ab as labkit
from acceptance_surface import surface
from group_push_ab import local_preferences

ROOT = "/api/v1/chat"
TARGET = labkit.REPO/".codex_tmp/chat-rust-accept-target"
TMP = labkit.REPO/".codex_tmp"
ARMS = ("python","rust")
FIRST = labkit.FIRST


def uid():
    return str(uuid.uuid4())


def dump(path, obj):
    path.write_text(json.dumps(obj,ensure_ascii=True,indent=1),encoding="utf-8")


def record(out, label, fn):
    try:
        evidence=fn()
        out[label]={"pass":True,"evidence":evidence}
    except (AssertionError,KeyError,ValueError,RuntimeError,httpx.HTTPError,TimeoutError) as e:
        out[label]={"pass":False,"error":f"{type(e).__name__}: {str(e)[:240]}"}
    print(label,out[label]["pass"],flush=True)


def check(condition, message):
    if not condition:
        raise AssertionError(message)


def headers(token):
    return {"Authorization":"Bearer "+token}


def msg(text,**extra):
    return dict(client_message_id=uid(),body=text,kind="text",body_format="plain")|extra


def payload(response,status=200):
    check(response.status_code==status,f"{response.request.method} {response.request.url.path}: "
          f"expected {status}, got {response.status_code}")
    return response.json()


def make_rooms(c, sizes):
    rooms=[uid() for _ in sizes]
    with c.transaction():
        with c.cursor() as cur:
            cur.executemany("""INSERT INTO chat.chat_conversations
                (id,kind,title,created_by_user_id,created_at,updated_at,is_archived,last_message_seq)
                VALUES (%s,'group','lab',%s,now(),now(),false,0)""",[(r,FIRST) for r in rooms])
            cur.executemany("""INSERT INTO chat.chat_members(conversation_id,user_id,member_role,joined_at)
                SELECT %s, %s+i, CASE WHEN i=0 THEN 'owner' ELSE 'member' END, now()
                FROM generate_series(0,%s-1) i""",[(r,FIRST,n) for r,n in zip(rooms,sizes,strict=True)])
    return rooms


def route_checks(h,c,creds):
    room,other=make_rooms(c,[4,4])
    conv=f"{ROOT}/conversations/{room}"
    thread=conv+"/messages"
    def req(method,path,user=0,**kw):
        return h.request(method,path,headers=headers(creds[user]),**kw)
    first=payload(req("POST",thread,json=msg("needle \u0427\u0430\u0442")))
    mid=first["id"]
    out={}

    def history():
        reply=payload(req("POST",thread,1,json=msg("reply",reply_to_message_id=mid)))
        items=payload(req("GET",thread,2,params={"after_message_id":mid}))["items"]
        assert [(x["id"],x["reply_preview"]["id"],x["body"]) for x in items]==[(reply["id"],mid,"reply")]
        data=payload(req("GET",thread+"/hydrate",1,params={"message_ids":mid}))["items"]
        assert [x["message_id"] for x in data]==[mid] and isinstance(data[0]["reactions"],list)
        return {"replay_and_hydrate":True}
    record(out,"reply_cursor_hydration",history)

    def access():
        assert h.get(thread).status_code==401
        assert req("GET",thread,7).status_code==403
        assert req("POST",thread,7,json=msg("denied")).status_code==403
        assert c.execute("""SELECT count(*) FROM chat.chat_messages WHERE conversation_id=%s
            AND sender_user_id=%s""",(room,FIRST+7)).fetchone()==(0,)
        return {"foreign_write_commits":0}
    record(out,"anonymous_and_nonmember",access)
    def invalid_send():
        bad=msg("bad enum",kind="unknown")
        r=req("POST",thread,json=bad)
        persisted=c.execute("""SELECT count(*) FROM chat.chat_messages
            WHERE conversation_id=%s AND client_message_id=%s""",(room,bad["client_message_id"])).fetchone()[0]
        check(r.status_code==422 and not persisted,f"invalid kind: HTTP {r.status_code}, {persisted} commits")
        return {"http":422,"commits":0}
    record(out,"invalid_enum_no_commit",invalid_send)
    def sidebar():
        page=payload(req("GET",ROOT+"/conversations",1,params={"limit":100}))
        item=next((x for x in page["items"] if x["id"]==room),None)
        assert item and item["kind"]=="group" and item["title"]=="lab"
        foreign=payload(req("GET",ROOT+"/conversations",7,params={"limit":100}))
        assert room not in [x["id"] for x in foreign["items"]]
        boot=payload(req("GET",conv+"/thread-bootstrap",1))
        assert mid in json.dumps(boot) and room in json.dumps(boot)
        return {"member_visible":True,"outsider_hidden":True}
    record(out,"sidebar_and_bootstrap",sidebar)

    def reactions():
        for action in ("added","removed"):
            val=payload(req("POST",thread+f"/{mid}/reactions",1,json={"emoji":"\U0001f44d"}))
            assert (val["action"],val["message_id"])==(action,mid)
        return {"toggle":True}
    record(out,"reaction_toggle",reactions)
    def search():
        assert mid in [i["id"] for i in payload(req("GET",thread+"/search",1,params={"q":"needle"}))["items"]]
        return {"found":True}
    record(out,"search_existing_message",search)
    def read_state():
        ack=payload(req("POST",conv+"/read",2,json={"message_id":mid}))
        assert c.execute("""SELECT last_read_seq>=1 FROM chat.chat_conversation_user_state
            WHERE conversation_id=%s AND user_id=%s""",(room,FIRST+2)).fetchone()==(True,)
        return {"response_keys":sorted(ack)}
    record(out,"mark_read",read_state)
    def group():
        g=payload(req("POST",ROOT+"/conversations/group",json={"title":"accept-group","member_user_ids":[FIRST+1]}))
        val=payload(req("GET",ROOT+"/conversations/"+g["id"],1))
        assert val["title"]=="accept-group" and len(val["members"])==2
        return {"members":2}
    record(out,"create_group_and_peer_open",group)
    def upload():
        data=b"ABC"
        val=payload(req("POST",conv+"/upload-sessions",json={"files":[{"file_name":"test.txt",
              "mime_type":"text/plain","size":3,"original_size":3}],"client_message_id":uid()}))
        path=ROOT+"/upload-sessions/"+val["session_id"]
        fid=val["files"][0]["file_id"]
        for repeated in (False,True):
            chunk=payload(req("PUT",path+f"/files/{fid}/chunks/0?offset=0",content=data))
            assert chunk["already_present"]==repeated and chunk["file_complete"]
        assert payload(req("GET",path))["files"][0]["received_bytes"]==len(data)
        return {"repeated_chunk":True}
    record(out,"upload_and_resume",upload)
    def folder_round_trip():
        f=payload(req("POST",ROOT+"/folders",json={"name":"Inbox A"}))["item"]
        path=ROOT+"/folders/"+f["id"]
        payload(req("PUT",path+"/conversations",json={"conversation_ids":[room]}))
        assert payload(req("GET",path))["conversation_ids"]==[room]
        return {"owned_link":True}
    record(out,"folder_create_and_assign",folder_round_trip)
    def forward():
        r=payload(req("POST",f"{ROOT}/conversations/{other}/messages/forward",
                      json={"source_message_id":mid,"client_message_id":uid()}))
        check(r["conversation_id"]==other and r["forward_preview"]["id"]==mid,"forward lost origin")
        return {"origin_preserved":True}
    record(out,"forward_between_rooms",forward)
    def scheduled():
        when=(datetime.now(timezone.utc)+timedelta(hours=3)).isoformat()
        v=payload(req("POST",conv+"/scheduled",json={"body":"later","scheduled_for":when}))
        items=payload(req("GET",conv+"/scheduled"))["items"]
        assert any(i["id"]==v["id"] and i["body"]=="later" for i in items)
        return {"visible_pending":True}
    record(out,"schedule_and_list",scheduled)
    def offline_integrations():
        v=payload(req("GET",ROOT+"/calls/config"))
        assert v=={"enabled":False}
        resp=payload(req("POST",conv+"/calls",json={"media":"audio"}),503)
        return {"disabled_code":resp["code"]}
    record(out,"calls_without_provider",offline_integrations)
    def ai_catalog():
        v=payload(req("GET",ROOT+"/ai/assistant/capabilities"))
        assert v["assistant"]["required_permission"]=="chat.ai.use" and v["capabilities"]
        return {"catalog_rows":len(v["capabilities"])}
    record(out,"assistant_capability_catalog",ai_catalog)
    def empty_task_catalog():
        assert payload(req("GET",conv+"/shareable-tasks"))=={"items":[]}
        return {"empty_tasks":True}
    record(out,"task_picker",empty_task_catalog)
    def push_config():
        v=payload(req("GET",ROOT+"/push-config"))
        assert v["enabled"] is False and not v["vapid_public_key"]
        return {"provider_disabled":True}
    record(out,"push_client_configuration",push_config)
    def stickers():
        v=payload(req("GET",ROOT+"/sticker-packs"))
        assert v["items"]==[]
        return {"empty_library":True}
    record(out,"sticker_catalog",stickers)
    def edits():
        p=payload(req("POST",thread,1,json=msg("original")))
        path=thread+"/"+p["id"]
        e=payload(req("PATCH",path,1,json={"body":"changed","body_format":"plain"}))
        assert e["id"]==p["id"] and e["body"]=="changed"
        d=payload(req("DELETE",path,1))
        assert d["id"]==p["id"] and d["is_deleted"]
        assert c.execute("SELECT is_deleted FROM chat.chat_messages WHERE id=%s",(p["id"],)).fetchone()==(True,)
        return {"edit_then_delete":True}
    record(out,"edit_delete",edits)
    # Seed a non-empty folder and a distinct user state independently of both writers.
    folder=uid()
    c.execute("""INSERT INTO chat.chat_folders(id,user_id,name,sort_order,created_at,updated_at)
                 VALUES (%s,%s,'ABC',3,'2025-01-01 UTC','2025-01-02 UTC')""",(folder,FIRST+3))
    c.execute("""INSERT INTO chat.chat_folder_conversations(folder_id,user_id,conversation_id,added_at)
                 VALUES (%s,%s,%s,now())""",(folder,FIRST+3,other))
    c.execute("""INSERT INTO chat.chat_conversation_user_state(conversation_id,user_id,last_read_seq,
        unread_count,unread_mention_count,is_pinned,is_muted,is_archived,updated_at)
        VALUES (%s,%s,0,7,2,false,false,false,now()) ON CONFLICT(conversation_id,user_id) DO UPDATE
        SET unread_count=7,unread_mention_count=2""",(other,FIRST+3))
    def folder_read():
        f=payload(req("GET",ROOT+"/folders/"+folder,3))
        assert f==dict(id=folder,name="ABC",sort_order=3,created_at="2025-01-01T00:00:00+00:00",
            updated_at="2025-01-02T00:00:00+00:00",conversation_ids=[other],conversation_count=1,unread_count=7)
        assert payload(req("GET",ROOT+"/folders/"+folder,2),404)=={"detail":"Folder not found"}
        return {"owner_exact_payload":True,"other":404}
    record(out,"private_folder_detail",folder_read)
    def unread():
        # Use the oracle on committed membership+state, including earlier scenarios.
        row=c.execute("""SELECT coalesce(sum(s.unread_count),0),count(*),coalesce(sum(s.unread_mention_count),0)
            FROM chat.chat_conversation_user_state s JOIN chat.chat_members m USING(conversation_id,user_id)
            JOIN chat.chat_conversations v ON v.id=s.conversation_id WHERE s.user_id=%s AND m.left_at IS NULL
            AND NOT v.is_archived AND NOT s.is_archived AND s.unread_count>0
            AND (NOT s.is_muted OR s.muted_until<=now())""",(FIRST+3,)).fetchone()
        assert row[0]>=7 and row[2]>=2
        v=payload(req("GET",ROOT+"/unread-summary",3))
        assert v==dict(zip(("messages_unread_total","conversations_unread","mentions_unread_total"),row))
        return v
    record(out,"unread_counts_from_committed_state",unread)
    return out


async def write_burst(base,c,creds,width,split):
    # Same membership cardinality, author set and push obligations in both topologies.
    rooms=make_rooms(c,[width]*(width if split else 1))
    bodies=[msg(f"burst-{i:03}") for i in range(width)]
    start=asyncio.Event()
    async with httpx.AsyncClient(base_url=base,trust_env=False,timeout=25,
             limits=httpx.Limits(max_connections=width,max_keepalive_connections=width)) as h:
        async def send(i):
            room=rooms[i if split else 0]
            await start.wait()
            begin=time.perf_counter()
            try:
                r=await h.post(f"{ROOT}/conversations/{room}/messages",headers=headers(creds[i]),json=bodies[i])
                obj=r.json() if r.is_success else {}
                reason=None
                if r.status_code==503:
                    detail=r.json().get("detail") if r.headers.get("content-type","").startswith("application/json") else None
                    reason=detail if detail in {"Chat write admission timed out","Chat database query timed out",
                                                 "database_unavailable"} else "other_503"
                return (i,r.status_code,obj.get("id"),obj.get("conversation_seq"),begin,time.perf_counter(),reason)
            except httpx.TransportError as e:
                return (i,type(e).__name__,None,None,begin,time.perf_counter(),None)
        tasks=[asyncio.create_task(send(i)) for i in range(width)]
        await asyncio.sleep(0)
        origin=time.perf_counter()
        start.set()
        rows=await asyncio.gather(*tasks)
    db=c.execute("""SELECT m.id,m.conversation_id,m.sender_user_id,m.conversation_seq,m.client_message_id,m.body,
        (SELECT count(*) FROM chat.chat_event_outbox e WHERE e.message_id=m.id
        AND e.event_type='chat.message.delivery_state') FROM chat.chat_messages m
        WHERE m.conversation_id=ANY(%s) ORDER BY m.conversation_id,m.conversation_seq""",(rooms,)).fetchall()
    byid={r[0]:r[1:] for r in db}
    seqs=collections.defaultdict(list)
    for _,room,_,seq,*_ in db:
        seqs[room].append(seq)
    exact=all(byid.get(mid)==(rooms[i if split else 0],FIRST+i,seq,bodies[i]["client_message_id"],
              bodies[i]["body"],1) for i,status,mid,seq,*_ in rows if status==200)
    ordered=all(v==list(range(1,len(v)+1)) for v in seqs.values())
    success=sum(status==200 for _,status,*_ in rows)
    # A count alone would also pass wrong recipients. Check set equality per committed message.
    missing=extra=None
    for _ in range(80):
        push=c.execute("""SELECT message_id,recipient_user_id,channel,is_mention,status FROM chat.chat_push_outbox
            WHERE conversation_id=ANY(%s)""",(rooms,)).fetchall()
        expected={(mid,FIRST+n,"chat",False,"queued") for mid,_,author,*_ in db for n in range(width) if FIRST+n!=author}
        actual=set(push)
        missing,extra=len(expected-actual),len(actual-expected)+len(push)-len(actual)
        if not missing or extra:
            break
        await asyncio.sleep(.25)
    return dict(width=width,split=split,ok=(success==width==len(db) and exact and ordered and not missing and not extra),
                ack=success,commits=len(db),committed_payloads_match_acks=exact,sequences_contiguous=ordered,
                missing_push=missing,extra_push=extra,
                statuses=dict(collections.Counter(str(r[1]) for r in rows)),
                samples=[dict(sender=i,status=s,id=m,seq=q,start_ms=round((b-origin)*1000,3),
                              ack_ms=round((e-b)*1000,3),reason=reason) for i,s,m,q,b,e,reason in rows])


async def recover(lab,env,c,creds,writer,reader,expired_claim=False):
    n=32
    room,=make_rooms(c,[n+1])
    path=f"{ROOT}/conversations/{room}/messages"
    async def subscribe(base,i):
        ws=await websockets.connect(base.replace("http:","ws:")+ROOT+"/ws",additional_headers=headers(creds[i]),
                                     proxy=None,compression=None,close_timeout=1)
        try:
            await ws.send(json.dumps(dict(type="chat.subscribe_conversation",request_id="s",conversation_id=room,payload={})))
            async with asyncio.timeout(15):
                while True:
                    e=json.loads(await ws.recv())
                    if e.get("request_id")=="s":
                        check(e["type"]=="chat.command.ok","subscribe denied")
                        return ws
        except BaseException:
            await ws.close()
            raise
    async def created(ws):
        async with asyncio.timeout(15):
            while True:
                e=json.loads(await ws.recv())
                if e["type"]=="chat.message.created" and e["conversation_id"]==room:
                    p=e["payload"]
                    return p["id"],p["conversation_seq"],p["body"]
    def read_msg(h,i,body):
        return payload(h.post(path,headers=headers(creds[i]),json=body))
    tag=f"{writer}-{reader}"
    sockets=[]
    try:
        with labkit.server(lab,env,writer,tag+"-before") as (base,proc), httpx.Client(base_url=base,trust_env=False) as h:
            for i in range(1,n+1):
                sockets.append(await subscribe(base,i))
            a=read_msg(h,0,msg("anchor"))
            assert await asyncio.gather(*(created(w) for w in sockets))==[(a["id"],1,"anchor")]*n
            pending=msg("last ACK before termination")
            b=read_msg(h,0,pending)
            proc.kill()  # Only the child just created by this fixture; PG stays up.
            proc.wait(timeout=10)
        await asyncio.gather(*(w.close() for w in sockets))
        sockets.clear()
        aged=0
        if expired_claim:
            # No app is running. Move only this fixture room's abandoned claims past the
            # native two-minute expiry; don't change status, payload, attempts or workers.
            aged=c.execute("""UPDATE chat.chat_event_outbox SET updated_at=now()-interval '5 minutes'
                WHERE conversation_id=%s AND status='processing' AND event_type='chat.message.delivery_state'""",
                (room,)).rowcount
        with labkit.server(lab,env,reader,tag+"-after") as (base,_), httpx.Client(base_url=base,trust_env=False) as h:
            result=await asyncio.gather(*(subscribe(base,i) for i in range(1,n+1)),return_exceptions=True)
            sockets.extend(w for w in result if not isinstance(w,BaseException))
            failures=dict(collections.Counter(type(w).__name__ for w in result if isinstance(w,BaseException)))
            # Check DB and cross-version replay even if some WS admissions fail.
            async with httpx.AsyncClient(base_url=base,trust_env=False,timeout=15) as client:
                pages=await asyncio.gather(*(client.get(path,headers=headers(creds[i]),
                    params={"after_message_id":a["id"]}) for i in range(1,n+1)))
                first_status=dict(collections.Counter(str(p.status_code) for p in pages))
                for i,p in enumerate(pages):
                    if p.status_code in (429,503):
                        pages[i]=await client.get(path,headers=headers(creds[i+1]),
                            params={"after_message_id":a["id"]})
            recovered=sum(p.is_success and [(x["id"],x["conversation_seq"],x["body"]) for x in p.json()["items"]]
                          ==[(b["id"],2,pending["body"])] for p in pages)
            status=dict(collections.Counter(str(p.status_code) for p in pages))
            retry=read_msg(h,0,pending)
            after=read_msg(h,0,msg("live again"))
            async def drain(w):
                frames=[]
                try:
                    async with asyncio.timeout(5):
                        while True:
                            evt=await created(w)
                            frames.append(evt)
                except TimeoutError:
                    return frames
            live=await asyncio.gather(*(drain(w) for w in sockets),return_exceptions=True)
            fresh=(after["id"],3,"live again")
            overlap=(b["id"],2,pending["body"])
            good=sum(v==[fresh] or v==[overlap,fresh] for v in live)
            shapes=collections.Counter((str([x[1] for x in v]) if isinstance(v,list)
                                        else type(v).__name__) for v in live)
            db=c.execute("""SELECT m.id,m.conversation_seq,count(e.id) FROM chat.chat_messages m
                LEFT JOIN chat.chat_event_outbox e ON e.message_id=m.id AND e.event_type='chat.message.delivery_state'
                WHERE m.conversation_id=%s GROUP BY m.id,m.conversation_seq ORDER BY m.conversation_seq""",(room,)).fetchall()
            committed=db==[(a["id"],1,1),(b["id"],2,1),(after["id"],3,1)] and retry["id"]==b["id"]
            wanted={(v["id"],FIRST+i) for v in (a,b,after) for i in range(1,n+1)}
            for _ in range(32):
                pushes=c.execute("""SELECT message_id,recipient_user_id FROM chat.chat_push_outbox
                                    WHERE conversation_id=%s""",(room,)).fetchall()
                if set(pushes)==wanted: break
                await asyncio.sleep(.25)
            return dict(writer=writer,reader=reader,expected=n,connected=len(sockets),failures=failures,
                        cursor_recovered=recovered,live=good,live_without_replay=sum(v==[fresh] for v in live),
                        artificially_expired_claims=aged,committed=committed,push=len(pushes),
                        first_history_status=first_status,history_status=status,live_sequences=dict(shapes),
                        pushes_by_seq=[sum(mid==v["id"] for mid,_ in pushes) for v in (a,b,after)],
                        jobs=c.execute("""SELECT m.conversation_seq,e.status,e.attempt_count FROM chat.chat_event_outbox e
                            JOIN chat.chat_messages m ON m.id=e.message_id WHERE e.conversation_id=%s
                            AND e.event_type='chat.message.delivery_state' ORDER BY m.conversation_seq""",(room,)).fetchall(),
                        missing_push=len(wanted-set(pushes)),extra_push=len(set(pushes)-wanted),
                        ok=committed and recovered==good==n and len(pushes)==len(wanted) and set(pushes)==wanted)
    finally:
        await asyncio.gather(*(w.close() for w in sockets),return_exceptions=True)


def native_tests(lab,url,env):
    paths=json.loads((TARGET/"test-binaries.json").read_text("utf-8-sig"))
    results=[]
    for raw in paths:
        exe=Path(raw).resolve()
        assert exe.is_relative_to(TARGET.resolve()) and exe.is_file()
        result=subprocess.run([exe,"--test-threads=1"],env=dict(env,CHAT_RUST_TEST_DATABASE_URL=url),
                              cwd=lab,capture_output=True,timeout=240)
        # Keep only test statuses, not crash traces containing connection metadata.
        text=result.stdout.decode("utf8","replace")
        diagnostics=[]
        if result.returncode:
            clean=re.sub(r"postgres(?:ql)?://\S+","[fixture-db]",text.replace(url,"[fixture-db]"))
            for line in clean.splitlines():
                if any(s in line for s in ("panicked at","assertion `","assertion failed","Database(PgDatabaseError",
                                            "left:","right:")):
                    diagnostics.append(line.strip()[:400])
        results.append(dict(target=exe.stem,exit=result.returncode,tests=re.findall(
            r"^test (.+?) \.\.\. (ok|FAILED|ignored)\s*$",text,re.M),diagnostics=diagnostics))
        print(exe.stem,result.returncode,len(results[-1]["tests"]),flush=True)
    return results


def db_outage(lab,pg,env,c,creds,arm):
    room,=make_rooms(c,[3])
    path=f"{ROOT}/conversations/{room}/messages"
    data=lab/"pgdata"
    observed=c.execute("SELECT current_setting('data_directory'),inet_server_port()").fetchone()
    assert Path(observed[0]).resolve()==data.resolve() and observed[1]==pg["port"]
    ctl=[labkit.BIN/"pg_ctl","-D",data,"-w"]
    run=dict(cwd=lab,env=labkit.system_env(),check=True,stdout=subprocess.DEVNULL)
    with labkit.server(lab,env,arm,"pg-out-"+arm) as (base,_),httpx.Client(base_url=base,trust_env=False,timeout=30) as h:
        first=payload(h.post(path,headers=headers(creds[0]),json=msg("before database stopped")))
        attempt=msg("reuse after database restart")
        subprocess.run([*ctl,"stop","-m","fast"],**run)
        try:
            try:
                r=h.post(path,headers=headers(creds[0]),json=attempt)
                failure=r.status_code
            except httpx.TransportError as e:
                failure=type(e).__name__
        finally:
            subprocess.run([*ctl,"start","-l",lab/"pg.log","-o",f"-h 127.0.0.1 -p {pg['port']}"],**run)
        with psycopg.connect(**pg,dbname=labkit.DB,autocommit=True) as new:
            previous=new.execute("SELECT id,conversation_seq FROM chat.chat_messages WHERE conversation_id=%s",
                                 (room,)).fetchall()
            end=time.monotonic()+20
            while True:
                ack=h.post(path,headers=headers(creds[0]),json=attempt)
                if ack.is_success or time.monotonic()>end: break
                time.sleep(.4)
            b=payload(ack)
            retry=payload(h.post(path,headers=headers(creds[0]),json=attempt))
            db=new.execute("""SELECT m.id,m.conversation_seq,count(o.id) FROM chat.chat_messages m
                LEFT JOIN chat.chat_event_outbox o ON o.message_id=m.id AND o.event_type='chat.message.delivery_state'
                WHERE m.conversation_id=%s GROUP BY m.id,m.conversation_seq ORDER BY m.conversation_seq""",
                (room,)).fetchall()
            return dict(while_down=failure,ok=(isinstance(failure,int) and not 200<=failure<300
                and previous==[(first["id"],1)] and db==[(first["id"],1,1),(b["id"],2,1)] and retry["id"]==b["id"]))


def main():
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument("suite",choices=["contract","writers","admission","recovery","native","db-outage"])
    ap.add_argument("--reference",action="store_true",help="contract calibration only")
    ap.add_argument("--expired-claim",action="store_true",help="recovery only: simulate elapsed reclaim interval")
    a=ap.parse_args()
    assert __debug__ and (not a.reference or a.suite=="contract") and (not a.expired_claim or a.suite=="recovery")
    labkit.RUST=TARGET/"release/chatd-server.exe"
    assert a.reference or labkit.RUST.is_file()
    lab=Path(tempfile.mkdtemp(prefix="group-ab-accept-",dir=TMP))
    print("Lab:",lab,flush=True)
    labkit.copy_sources(lab)
    local_preferences(lab)
    key=secrets.token_hex(32)
    out={"suite":a.suite,"expired_claim":a.expired_claim,"reference":a.reference,"rust_sha256":None if a.reference else
         hashlib.sha256(labkit.RUST.read_bytes()).hexdigest(),"cases":{}}
    result=lab/"acceptance.json"
    with labkit.cluster(lab) as (url,pg):
        env=labkit.setup_fixture(lab,url,key)
        env.update(CHAT_RUST_LAB_GROUP_PUSH="1",CHAT_RUST_OUTBOX_WORKER="1" if a.suite=="recovery" else "0",
                   CHAT_SCHEDULED_MESSAGES_ENABLED="1")
        if a.suite=="recovery":
            env["CHAT_LAB_RECOVER_EVENTS"]="1"
        if a.suite=="native":
            out["native"]=native_tests(lab,url,env)
        else:
            with psycopg.connect(**pg,dbname=labkit.DB,autocommit=True) as c:
                users=200 if a.suite in {"writers","admission"} else 40
                labkit.seed(c,[uid()],[users])
                c.execute("""UPDATE app.sessions SET device_label='Chrome on Windows',
                    user_agent='Mozilla/5.0 (Windows NT 10.0) Chrome/132.0', ip_address='192.0.2.1',
                    idle_expires_at=last_seen_at+interval '30 minutes' WHERE user_id BETWEEN %s AND %s""",
                          (FIRST,FIRST+users-1))
                creds=labkit.tokens(key,users)
                if a.suite=="contract":
                    rust=labkit.HERE/"chat-rust/crates/chatd-transport/src/lib.rs"
                    for arm in (("python",) if a.reference else ARMS):
                        with labkit.server(lab,env,arm,arm) as (base,_),httpx.Client(base_url=base,trust_env=False) as h:
                            if arm=="python": out["surface"]=surface(lab,rust,payload(h.get("/openapi.json")))
                            out["cases"][arm]=route_checks(h,c,creds)
                elif a.suite=="recovery":
                    for writer,reader in (("python","python"),("rust","rust"),("rust","python"),("python","rust")):
                        tag=writer+"->"+reader
                        try: out["cases"][tag]=asyncio.run(recover(lab,env,c,creds,writer,reader,a.expired_claim))
                        except Exception as e: out["cases"][tag]=dict(ok=False,error=type(e).__name__+": "+str(e)[:180])
                        print(tag,out["cases"][tag],flush=True)
                        dump(result,out)
                elif a.suite=="db-outage":
                    for arm in ARMS:
                        # Prior arm intentionally disconnected every old DB handle.
                        with psycopg.connect(**pg,dbname=labkit.DB,autocommit=True) as fresh:
                            out["cases"][arm]=db_outage(lab,pg,env,fresh,creds,arm)
                        print(arm,out["cases"][arm],flush=True)
                elif a.suite=="admission":
                    for i,ms in enumerate((2000,10000,10000,2000)):
                        label=f"{i}-{ms}"
                        trial=dict(env,CHAT_RUST_WRITE_SEND_ACQUIRE_TIMEOUT_MS=str(ms))
                        with labkit.server(lab,trial,"rust",label) as (base,_):
                            r=asyncio.run(write_burst(base,c,creds,200,False))
                        out["cases"][label]=r
                        print(label,r["statuses"],flush=True)
                        dump(result,out)
                else:
                    for width in (8,32,200):
                        for run,arm in enumerate(("python","rust","rust","python")):
                            with labkit.server(lab,env,arm,f"w-{width}-{run}") as (base,_):
                                for split in ((False,True) if run<2 else (True,False)):
                                    label=f"{width}-{run}-{arm}-"+("separate" if split else "same")
                                    r=asyncio.run(write_burst(base,c,creds,width,split))
                                    out["cases"][label]=r
                                    print(label,{k:v for k,v in r.items() if k!="samples"},flush=True)
                                    dump(result,out)
    assert not (lab/"pgdata/postmaster.pid").exists()
    out["cluster_stopped"]=True
    dump(result,out)
    print("Evidence:",result,flush=True)
    if a.suite=="native": ok=out["native"] and all(r["exit"]==0 for r in out["native"])
    elif a.suite=="contract":
        ok=all(all(item["pass"] for item in rows.values()) for rows in out["cases"].values())
        if not a.reference:
            ok=ok and all(r["rust_registered"] for r in out["surface"]["routes"])
    else: ok=all(r["ok"] for r in out["cases"].values())
    return 0 if ok else 1


if __name__=="__main__":
    sys.exit(main())
