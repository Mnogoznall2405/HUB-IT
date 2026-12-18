"""Single-node group delivery experiment; creates its own PostgreSQL on loopback."""
import argparse
import asyncio
import csv
import json
import math
import os
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import uuid
from contextlib import AsyncExitStack, contextmanager
from pathlib import Path

import httpx
import psutil
import psycopg
import websockets
from jose import jwt

HERE = Path(__file__).resolve().parent
REPO = HERE.parent
BIN = Path("C:/Project/pg16/x/pgsql/bin")
RUST = REPO / ".codex_tmp/chat-rust-experiment-target/release/chatd-server.exe"
DB = "hubit_chat_rust_test"
PEERS = 8
WARM = 5
SAMPLES = 50
INTERVAL = 0.2
FIRST = 930000


def free_port():
    for _ in range(100):
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            p = s.getsockname()[1]
            if p >= 49152:
                return p
    raise RuntimeError("no high loopback port")


def copy_sources(lab):
    for prefix in ["WEB-itinvent/backend", "shared", "bot"]:
        for p in (REPO / prefix).rglob("*"):
            if (p.suffix not in {".py", ".sql"} or not p.is_file()
                    or any(x in {"__pycache__", ".venv", "node_modules"} for x in p.parts)):
                continue
            dst = lab / p.relative_to(REPO)
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(p, dst)
    for rel in ["WEB-itinvent/backend/alembic.ini", "local_store.py"]:
        shutil.copyfile(REPO / rel, lab / rel)
    (lab / "data").mkdir()


def system_env():
    keys = {"systemroot", "windir", "comspec", "temp", "tmp", "path", "pathext",
            "userprofile", "appdata", "localappdata", "programdata", "systemdrive",
            "processor_architecture", "number_of_processors", "username", "computername"}
    return {k: v for k, v in os.environ.items() if k.lower() in keys}


@contextmanager
def cluster(lab, *, statement_stats=False):
    port, password = free_port(), secrets.token_hex(24)
    env = system_env()
    data = lab / "pgdata"
    common = dict(cwd=lab, env=env, check=True)
    # PostgreSQL 16 on Windows requires a filename. Restrict the empty file
    # to the current user's SID before writing the disposable cluster secret.
    pw = lab / "init.pw"
    pw.touch(exist_ok=False)
    try:
        identity = subprocess.check_output(["whoami", "/user", "/fo", "csv", "/nh"])
        sid = next(csv.reader([identity.decode("ascii", errors="replace").strip()]))[-1]
        assert sid.startswith("S-1-")
        data.mkdir()
        # initdb drops its Administrators group on Windows.
        for directory in (lab, data):
            subprocess.run(["icacls", directory, "/grant", f"*{sid}:(OI)(CI)F"],
                           stdout=subprocess.DEVNULL, **common)
        subprocess.run(["icacls", pw, "/inheritance:r", "/grant:r", f"*{sid}:F"],
                       stdout=subprocess.DEVNULL, **common)
        pw.write_text(password + "\n", encoding="ascii")
        subprocess.run([BIN / "initdb", "-D", data, "-U", "lab", "-A", "scram-sha-256",
                        "--encoding=UTF8", "--no-locale", f"--pwfile={pw}"],
                       stdout=subprocess.DEVNULL, **common)
    finally:
        pw.unlink()
    ctl = [BIN / "pg_ctl", "-D", data, "-w"]
    options = f"-h 127.0.0.1 -p {port}"
    if statement_stats:
        options += " -c shared_preload_libraries=pg_stat_statements"
    subprocess.run([*ctl, "start", "-l", lab / "pg.log", "-o", options],
                   stdout=subprocess.DEVNULL, **common)
    try:
        args = dict(host="127.0.0.1", port=port, user="lab", password=password)
        with psycopg.connect(**args, dbname="postgres", autocommit=True) as c:
            actual, fsync, sync = c.execute(
                "SELECT current_setting('data_directory'),current_setting('fsync'),"
                "current_setting('synchronous_commit')").fetchone()
            assert Path(actual).resolve() == data.resolve() and (fsync, sync) == ("on", "on")
            c.execute("CREATE DATABASE hubit_chat_rust_test")
        url = f"postgresql://lab:{password}@127.0.0.1:{port}/{DB}"
        yield url, args
    finally:
        subprocess.run([*ctl, "stop", "-m", "fast"], stdout=subprocess.DEVNULL, **common)


def seed(c, rooms, room_sizes=None):
    room_sizes = [PEERS + 1] * len(rooms) if room_sizes is None else room_sizes
    for i in range(max(room_sizes)):
        uid, user = FIRST + i, f"group-lab-{i}"
        c.execute("""INSERT INTO app.users
            (id,username,email,full_name,is_active,role,use_custom_permissions,custom_permissions_json,
             auth_source,mailbox_password_enc,password_hash,password_salt,created_at,updated_at,
             totp_secret_enc,is_2fa_enabled) VALUES
            (%s,%s,%s,%s,true,'operator',true,%s,'local','','','',now(),now(),'',false)""",
                  (uid, user, None, user, json.dumps(["chat.read", "chat.write"])))
        c.execute("""INSERT INTO app.sessions
            (session_id,user_id,username,role,ip_address,user_agent,created_at,last_seen_at,
             expires_at,idle_expires_at,is_active,status,login_network_zone)
            VALUES (%s,%s,%s,'operator','127.0.0.1','group-lab',now(),now(),
             now()+interval '2 hours',now()+interval '2 hours',true,'active','external')""",
                  (f"session-{i}", uid, user))
    for room, members in zip(rooms, room_sizes, strict=True):
        c.execute("""INSERT INTO chat.chat_conversations
          (id,kind,title,created_by_user_id,created_at,updated_at,is_archived,last_message_seq)
          VALUES (%s,'group','lab',%s,now(),now(),false,0)""", (room, FIRST))
        for i in range(members):
            c.execute("""INSERT INTO chat.chat_members
                (conversation_id,user_id,member_role,joined_at)
                VALUES (%s,%s,%s,now())""", (room, FIRST+i, "owner" if not i else "member"))
    c.commit()


def tokens(key, members=PEERS + 1):
    return [jwt.encode(dict(sub=f"group-lab-{i}", user_id=FIRST+i, role="operator",
                            session_id=f"session-{i}", jti=uuid.uuid4().hex,
                            token_type="access", exp=int(time.time())+3600), key, algorithm="HS256")
            for i in range(members)]


def pct(rows, field, q):
    vals = sorted(r[field] for r in rows)
    return round(vals[math.ceil(q * len(vals)) - 1], 3)


async def collect(url, room, credentials, process, count):
    base = "/api/v1/chat"
    stop = False
    arrivals = [[] for _ in range(PEERS)]
    progress = asyncio.Event()

    async def receive(ws, i):
        async for raw in ws:
            stamp = time.perf_counter_ns()
            event = json.loads(raw)
            if event["type"] == "chat.message.created":
                p = event["payload"]
                assert event["conversation_id"] == room and p["conversation_id"] == room
                arrivals[i].append((p["id"], int(p["conversation_seq"]), p["body"], stamp))
                progress.set()
        if not stop:
            raise RuntimeError("recipient disconnected")

    async with AsyncExitStack() as stack:
        client = await stack.enter_async_context(httpx.AsyncClient(base_url=url, trust_env=False))
        readers = []
        for i, token in enumerate(credentials[1:]):
            ws = await stack.enter_async_context(websockets.connect(
                url.replace("http:", "ws:") + base + "/ws", compression=None, proxy=None,
                additional_headers={"Authorization": f"Bearer {token}"}, close_timeout=1))
            await ws.send(json.dumps(dict(type="chat.subscribe_conversation", request_id="sub",
                                          conversation_id=room, payload={})))
            async with asyncio.timeout(8):
                while True:
                    event = json.loads(await ws.recv())
                    if event.get("request_id") == "sub":
                        assert event["type"] == "chat.command.ok", event["type"]
                        break
            readers.append(asyncio.create_task(receive(ws, i)))
        try:
            proc = psutil.Process(process.pid)
            def cpu():
                t = proc.cpu_times()
                return t.user + t.system
            path = base + f"/conversations/{room}/messages"
            headers = {"Authorization": "Bearer " + credentials[0]}

            async def send(j, due):
                body = "group-" + str(j).zfill(5) + "-" + "x" * 52
                client_id = str(uuid.uuid4())
                data = dict(client_message_id=client_id, body=body, body_format="plain", kind="text")
                start = time.perf_counter_ns()
                lag_ms = (start / 1e9 - due) * 1000
                resp = await client.post(path, headers=headers, json=data)
                ack = time.perf_counter_ns()
                if not resp.is_success:
                    raise RuntimeError(f"send {j}: HTTP {resp.status_code}")
                payload = resp.json()
                mid, seq = payload["id"], int(payload["conversation_seq"])
                assert payload["client_message_id"] == client_id and seq == j + 1
                async with asyncio.timeout(10):
                    while not all(len(a) > j for a in arrivals):
                        for reader in readers:
                            if reader.done():
                                reader.result()
                        progress.clear()
                        await progress.wait()
                stamps = []
                for a in arrivals:
                    assert a[j][:3] == (mid, seq, body), "wrong id, contents or order"
                    stamps.append(a[j][3])
                return (dict(id=mid, seq=seq, client_id=client_id, warm=j<WARM,
                             schedule_lag_ms=lag_ms, ack_ms=(ack-start)/1e6,
                             last_peer_ms=(max(stamps)-start)/1e6,
                             peer_ms=[(t-start)/1e6 for t in stamps],
                             rss_mib=proc.memory_info().rss / (1024**2)), data)

            async def wave(first, size):
                origin = time.perf_counter()
                tasks = []
                async with asyncio.TaskGroup() as group:
                    for offset in range(size):
                        due = origin + offset * INTERVAL
                        await asyncio.sleep(max(0, due - time.perf_counter()))
                        tasks.append(group.create_task(send(first + offset, due)))
                return [t.result() for t in tasks]

            warm = await wave(0, WARM)
            started_cpu = cpu()
            timed = await wave(WARM, count)
            cpu_ms = (cpu()-started_cpu)*1000/count
            records = [row for row, _ in warm + timed]
            lag = max(row["schedule_lag_ms"] for row, _ in timed)
            if lag > 50:
                raise RuntimeError(f"offered load not sustained: {lag:.1f} ms late")
            # Lost-ACK replay is a correctness check outside of the measurements.
            retry = await client.post(path, headers=headers, json=timed[-1][1])
            assert retry.is_success and retry.json()["id"] == records[-1]["id"], "retry created another message"
            await asyncio.sleep(0.75)
            for reader in readers:
                if reader.done():
                    reader.result()
            assert all(len(a) == len(records) for a in arrivals), "duplicate delivery"
            return records, cpu_ms
        finally:
            stop = True
            for r in readers:
                r.cancel()
            await asyncio.gather(*readers, return_exceptions=True)


@contextmanager
def server(lab, env, arm, index, *, port=None):
    port = free_port() if port is None else port
    if not 49152 <= port <= 65535:
        raise ValueError('fixture high port required')
    url = f"http://127.0.0.1:{port}"
    cmd = ([RUST] if arm == "rust" else
           [sys.executable, "-I", "-B", HERE / "lab_python.py", "server", str(port)])
    child_env = dict(env, CHAT_RUST_BIND=f"127.0.0.1:{port}")
    with (lab / f"server-{index}.log").open("wb") as log:
        p = subprocess.Popen(cmd, cwd=lab, env=child_env, stdout=log, stderr=log)
        try:
            with httpx.Client(trust_env=False, timeout=1.0) as http:
                for _ in range(250):
                    if p.poll() is not None:
                        raise RuntimeError(f"{arm} exited {p.returncode} before readiness")
                    try:
                        if http.get(url + "/health/ready").is_success:
                            break
                    except httpx.TransportError:
                        pass
                    time.sleep(.12)
                else:
                    raise RuntimeError(f"{arm} readiness failed")
            yield url, p
        finally:
            if p.poll() is None:
                p.terminate()
            p.wait(timeout=10)


def round_run(lab, env, arm, room, creds, conn, index, count):
    with server(lab, env, arm, index) as (url, p):
        rows, cpu_ms = asyncio.run(collect(url, room, creds, p, count))
        db_rows = conn.execute("""SELECT m.id,m.conversation_seq,m.client_message_id,
                count(o.id) FROM chat.chat_messages m LEFT JOIN chat.chat_event_outbox o
                ON o.message_id=m.id AND o.event_type='chat.message.delivery_state'
                WHERE m.conversation_id=%s GROUP BY m.id,m.conversation_seq,m.client_message_id
                ORDER BY m.conversation_seq""", (room,)).fetchall()
        assert db_rows == [(r["id"], r["seq"], r["client_id"], 1) for r in rows], "DB mismatch"
        samples = [r for r in rows if not r["warm"]]
        return dict(arm=arm, peers=PEERS, samples=rows, verified_deliveries=len(rows)*PEERS,
                    server_cpu_ms_per_send=cpu_ms, db_messages_and_intents=len(rows),
                    quantiles={f: {str(q): pct(samples, f, q) for q in (.5,.95,.99)}
                               for f in ["ack_ms", "last_peer_ms", "rss_mib"]})


def setup_fixture(lab, url, key):
    sa_url = url.replace("postgresql:", "postgresql+psycopg:")
    env = dict(system_env(), APP_ENV="test", PYTHON_DOTENV_DISABLED="1", APP_DATABASE_URL=sa_url,
               CHAT_DATABASE_URL=sa_url, ALEMBIC_DATABASE_URL=sa_url, SKIP_PG_SCHEMA_DOCS="1",
               JWT_SECRET_KEY=key, CHAT_RUST_JWT_SECRET_KEY=key, CHAT_RUST_DATABASE_URL=url,
               CHAT_RUST_SINGLE_NODE_WRITE="1", CHAT_RUST_OUTBOX_WORKER="0",
               CHAT_MODULE_ENABLED="1", CHAT_REALTIME_TRANSPORT="local",
               CHAT_DELIVERY_STATE_AFTER_SEND_ENABLED="1", CHAT_HUB_ORDINARY_WRITE_ENABLED="0",
               CHAT_RUST_DB_MAX_CONNECTIONS="8", CHAT_DB_WRITE_POOL_SIZE="4",
               CHAT_DB_WRITE_MAX_OVERFLOW="0", CHAT_SEND_DB_RESERVED="2",
               CHAT_MARK_READ_DB_SLOTS="1", CHAT_AUX_WRITE_DB_SLOTS="1",
               CHAT_DB_READ_POOL_SIZE="4", CHAT_DB_READ_MAX_OVERFLOW="0")
    with (lab / "schema.log").open("wb") as log:
        subprocess.run([sys.executable, "-I", "-B", HERE/"lab_python.py", "schema"],
                       cwd=lab, env=env, stdout=log, stderr=log, check=True)
    return env


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--smoke", choices=["python", "rust"])
    args = parser.parse_args()
    arms = [args.smoke] if args.smoke else ["python","rust","rust","python","python","rust"]
    if "rust" in arms and not RUST.is_file():
        raise SystemExit("Build the isolated Rust release server first")
    lab = Path(tempfile.mkdtemp(prefix="group-ab-", dir=REPO / ".codex_tmp"))
    print("Lab:", lab, flush=True)
    copy_sources(lab)
    key = secrets.token_hex(32)
    results = []
    with cluster(lab) as (url, pg):
        env = setup_fixture(lab, url, key)
        with psycopg.connect(**pg, dbname=DB, autocommit=True) as c:
            rooms = [str(uuid.uuid4()) for _ in arms]
            seed(c, rooms)
            for i, arm in enumerate(arms):
                report = round_run(lab, env, arm, rooms[i], tokens(key), c, i,
                                   2 if args.smoke else SAMPLES)
                results.append(report)
                (lab / "results.json").write_text(json.dumps(results, indent=2), encoding="utf-8")
                print(arm, report["quantiles"], flush=True)


if __name__ == "__main__":
    main()
