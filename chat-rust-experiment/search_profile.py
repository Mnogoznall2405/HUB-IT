"""Measure actual SQLAlchemy search statements in a disposable local PostgreSQL cluster."""
import argparse
import gc
import hashlib
import json
import os
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from runpy import run_path

import psycopg
import psutil
from sqlalchemy import event

HERE = Path(__file__).resolve().parent
STORE = Path("WEB-itinvent/backend/chat/chat_thread_read_store.py")
ROOM = "room-1"


def sha(blob):
    return hashlib.sha256(blob).hexdigest()


def seed(db, kit, room_count):
    rooms = [f"room-{i}" for i in range(1, room_count + 1)]
    kit.seed(db, rooms, [200] + [3] * (room_count - 1))
    with db.transaction():
        db.execute("""INSERT INTO chat.chat_messages
          (id,conversation_id,sender_user_id,kind,body_format,body,conversation_seq,created_at,is_deleted)
          SELECT 'm-'||r||'-'||i, 'room-'||r, %s + mod(i,3), 'text','plain',
            concat('row ',i, CASE WHEN mod(i,4)=0 THEN ' договор' ELSE ' ticket' END,
              CASE WHEN mod(i,3001)=0 THEN ' needle' ELSE '' END,
              CASE WHEN mod(i,13)=0 THEN ' https://example.invalid/' ELSE '' END, repeat(' sample',10)),
            i, timestamptz '2025-01-01 00:00:00+00' + i*interval '1 minute', mod(i,89)=0
          FROM generate_series(1,%s) r
          CROSS JOIN LATERAL generate_series(1,CASE WHEN r=1 THEN 20000 WHEN r<=50 THEN 200 ELSE 10 END) i""",
                   (kit.FIRST, room_count))
        db.execute("""INSERT INTO chat.chat_message_attachments
          (id,message_id,conversation_id,storage_name,file_name,mime_type,media_kind,file_size,
           uploaded_by_user_id,created_at)
          SELECT m.id||'-'||a, m.id,m.conversation_id,'local',
             CASE WHEN a=1 THEN 'receipt.png'
                  WHEN mod(m.conversation_seq,1000)=0 THEN 'target.pdf' ELSE 'note.pdf' END,
             CASE WHEN a=1 THEN 'image/png' ELSE 'application/pdf' END,
             CASE WHEN a=1 THEN 'image' ELSE 'file' END, 100, m.sender_user_id, m.created_at
          FROM chat.chat_messages m CROSS JOIN generate_series(1,3) a
          WHERE mod(m.conversation_seq,5)=0""")
    for table in ("chat_messages", "chat_message_attachments", "chat_members", "chat_conversations"):
        db.execute(psycopg.sql.SQL("ANALYZE chat.{}").format(psycopg.sql.Identifier(table)))
    return db.execute("""SELECT (SELECT count(*) FROM chat.chat_messages),
        (SELECT count(*) FROM chat.chat_message_attachments),
        (SELECT count(*) FROM chat.chat_members)""").fetchone()


def plan_nodes(node):
    keys = ("Node Type", "Index Name", "Relation Name", "Actual Rows", "Actual Loops",
            "Rows Removed by Filter", "Shared Hit Blocks", "Shared Read Blocks",
            "Temp Written Blocks", "Sort Method", "Sort Space Used")
    yield {k: node[k] for k in keys if k in node}
    for child in node.get("Plans", []):
        yield from plan_nodes(child)


def measure(lab, service):
    # Called only after the isolated launcher's network and filesystem guards are installed.
    from backend.chat.db import get_chat_read_engine

    assert service.initialize_runtime().available
    engine = get_chat_read_engine()
    with engine.connect() as conn:
        assert Path(conn.exec_driver_sql("SHOW data_directory").scalar_one()).resolve() == (lab / "pgdata").resolve()
    cases = {
        "common": dict(q="ДОГОВОР"),
        "rare": dict(q="needle"),
        "none": dict(q="missing-keyword"),
        "name": dict(q="target.pdf"),
        "cross_file": dict(q="target.pdf", kind="image"),
        "file": dict(q="note.pdf", kind="file"),
        "image": dict(q="", kind="image"),
        "link": dict(q="", kind="link"),
        "cursor": dict(q="договор", before_message_id="m-1-8012"),
        "filter": dict(q="", sender_user_id=930001, created_to="2025-01-09T00:00:00Z"),
        "small_common": dict(q="договор"),
        "small_none": dict(q="missing-keyword"),
        "global_common": dict(q="договор"),
        "global_rare": dict(q="needle"),
        "global_name": dict(q="target.pdf"),
        "global_single_room": dict(q="needle"),
    }
    focus = os.environ.get("CHAT_LAB_SEARCH_CASE")
    if focus:
        cases = {focus: cases[focus]}
    statements = []

    @event.listens_for(engine, "before_cursor_execute")
    def record(_conn, _cursor, statement, parameters, _context, _many):
        statements.append((statement, parameters))

    stores = {"B": service._thread_reads}
    if (lab / "control.py").exists():
        stores["A"] = run_path(str(lab / "control.py"))["ChatThreadReadStore"](service)
    samples = int(os.environ["CHAT_LAB_SEARCH_SAMPLES"])
    results = []
    checks = {}
    process = psutil.Process()
    for arm in ("ABBA" if "A" in stores else "B"):
        service._thread_reads = stores[arm]
        with engine.connect() as conn:
            wal_start = conn.exec_driver_sql("SELECT pg_current_wal_insert_lsn()").scalar_one()
        cpu_start = time.process_time()
        rss_start = process.memory_info().rss
        reports = {}
        for name, args in cases.items():
            def search():
                if name.startswith("global_"):
                    viewer = 930003 if name == "global_single_room" else 930000
                    return service.search_messages_global(current_user_id=viewer, **args)
                room = "room-2" if name.startswith("small_") else ROOM
                return service.search_messages(current_user_id=930000, conversation_id=room, **args)

            timings = []
            collections = []
            for i in range(-2, samples):
                statements.clear()
                previous = gc.get_stats()[2]["collections"]
                start = time.perf_counter()
                payload = search()
                elapsed = (time.perf_counter() - start) * 1000
                if i >= 0:
                    timings.append(round(elapsed, 3))
                    if gc.get_stats()[2]["collections"] != previous:
                        collections.append(i)
                digest = sha(json.dumps(payload, sort_keys=True, default=str).encode())
                assert checks.setdefault(name, digest) == digest, (arm, name, "response differs")
            sql_count = len(statements)
            query, params = next((s, p) for s, p in statements
                                 if "FROM chat.chat_messages" in s and "ORDER BY" in s and "LIMIT" in s)
            with engine.connect() as conn:
                plan = conn.exec_driver_sql(
                    "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + query, params,
                ).scalar_one()[0]
            items = payload["items"]
            ids = [row.get("id") or row["message_id"] for row in items]
            assert len(set(ids)) == len(ids) and (not ids) == (name in {"none", "small_none", "cross_file"}), name
            reports[name] = dict(ms=timings, gc2=collections, sql_count=sql_count, rows=len(items), more=payload["has_more"],
                                 response=digest, sql=sha(query.encode()), plan_ms=plan["Execution Time"],
                                 nodes=list(plan_nodes(plan["Plan"])))
        with engine.connect() as conn:
            wal_delta = conn.exec_driver_sql(
                "SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(), %s)", (wal_start,),
            ).scalar_one()
        results.append(dict(arm=arm, cases=reports, python_cpu_s=round(time.process_time() - cpu_start, 3),
                            rss_start=rss_start, rss_end=process.memory_info().rss, wal_bytes=int(wal_delta)))
    (lab / "samples.json").write_text(json.dumps(results), encoding="ascii")


def main():
    sys.path.insert(0, str(HERE))
    import group_ab as kit
    from route_evidence import pct

    assert __debug__
    parser = argparse.ArgumentParser()
    parser.add_argument("--compare", action="store_true")
    parser.add_argument("--samples", type=int, default=10)
    parser.add_argument("--rooms", type=int, choices=(50, 500, 2000), default=50)
    parser.add_argument("--case", choices=("common", "small_common", "image", "link", "cross_file"))
    args = parser.parse_args()
    assert 1 <= args.samples <= (500 if args.case else 100)
    lab = Path(tempfile.mkdtemp(prefix="group-ab-search-", dir=kit.REPO / ".codex_tmp"))
    print("Fixture:", lab, flush=True)
    kit.copy_sources(lab)
    if args.compare:
        shutil.copyfile(lab / STORE, lab / "control.py")
        git = shutil.which("git") or "C:/Project/tools/git-portable/cmd/git.exe"
        subprocess.run([git, "apply", "--whitespace=nowarn",
                        HERE / "search-control.patch"], cwd=lab, check=True,
                       env=dict(kit.system_env(), GIT_CEILING_DIRECTORIES=str(lab.parent)))
    report = {"driver": sha(Path(__file__).read_bytes()), "store": sha((lab / STORE).read_bytes()),
              "rooms": args.rooms, "launcher": sha((HERE / "lab_python.py").read_bytes())}
    if args.compare:
        report["control"] = sha((lab / "control.py").read_bytes())
    with kit.cluster(lab) as (url, pg):
        env = kit.setup_fixture(lab, url, secrets.token_hex(32))
        with psycopg.connect(**pg, dbname=kit.DB, autocommit=True) as db:
            assert Path(db.execute("SHOW data_directory").fetchone()[0]).resolve() == (lab / "pgdata").resolve()
            assert db.execute("SELECT to_regclass('chat.chat_conversations') IS NOT NULL").fetchone()[0]
            report.update(version=db.info.server_version, locale=db.execute(
                "SELECT datctype FROM pg_database WHERE datname=current_database()").fetchone()[0],
                          gin=db.execute("SELECT to_regclass('chat.idx_chat_messages_body_trgm') IS NOT NULL").fetchone()[0],
                          counts=seed(db, kit, args.rooms))
            print("Database:", report["version"], report["locale"], report["gin"], report["counts"], flush=True)
        env["CHAT_LAB_SEARCH_SAMPLES"] = str(args.samples)
        if args.case:
            env["CHAT_LAB_SEARCH_CASE"] = args.case
        with (lab / "search.log").open("xb") as log:
            subprocess.run([sys.executable, "-I", "-B", HERE / "lab_python.py", "search"],
                           cwd=lab, env=env, stdout=log, stderr=log, check=True, timeout=480)
    assert not (lab / "pgdata/postmaster.pid").exists()
    runs = json.loads((lab / "samples.json").read_bytes())
    report.update(cluster_stopped=True, runs=runs)
    (lab / "search.json").write_text(json.dumps(report, indent=2), encoding="ascii")
    for name in runs[0]["cases"]:
        print(name, {arm: pct([v for run in runs if run["arm"] == arm for v in run["cases"][name]["ms"]])
                     for arm in sorted({run["arm"] for run in runs})})


if __name__ == "__main__":
    main()
