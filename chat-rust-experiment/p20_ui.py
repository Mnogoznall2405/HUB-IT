"""P20: two browsers only, on a new local cluster + API. Run with python -B."""
import argparse
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import tempfile

import httpx
import psycopg
import route_rehearsal as rr

kit, a = rr.kit, rr.a
HERE = Path(__file__).resolve().parent
ROOT = HERE.parent / ".codex_tmp/p20-ui"


def launcher(lab, build, memory, cached, *, defer_health=False):
    """Keep the existing safety checks and failure injections in a private copy."""
    folder = ROOT / ("build-" + build)
    assert re.fullmatch("[a-z0-9-]+", build) and folder.resolve().parent == ROOT
    assert (folder / "index.html").is_file()
    text = (HERE / "lab_python.py").read_text("utf8")
    old = 'dist = project / ".codex_tmp/chat-finish-ui" / build'
    assert text.count(old) == 1
    text = text.replace(old, f"dist = Path({str(folder)!r})")
    if memory:
        mount = 'app.mount("/assets", StaticFiles(directory=dist / "assets"))'
        assert text.count(mount) == 1
        text = text.replace(mount, '''from fastapi.responses import Response
        files = {p.name: p.read_bytes() for p in (dist / "assets").iterdir() if p.is_file()}
        @app.get("/assets/{filename}")
        async def asset(filename: str):
            if filename not in files:
                return Response(status_code=404)
            import mimetypes
            return Response(files[filename], media_type=mimetypes.guess_type(filename)[0])''')
    if cached:
        # SW stays off. No Playwright interception (which turns off HTTP cache).
        text = text.replace("policy = f\"connect-src", """policy = f"default-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; connect-src""")
        text = text.replace('        @app.get("/chat")', '''        @app.middleware("http")
        async def caching(request, call_next):
            response = await call_next(request)
            if request.url.path.startswith("/assets/") and response.status_code == 200:
                response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
            return response

        @app.get("/chat")''')
    if defer_health:
        # Diagnostic only: keep asset caching and both browser contexts unchanged.
        call = "            response = await call_next(request)"
        assert text.count(call) == 1
        text = text.replace(call, '''            if request.url.path == "/api/v1/chat/health":
                import asyncio
                await asyncio.sleep(0.75)
''' + call)
    kit.HERE = lab
    if args.trace:
        shutil.copyfile(HERE / "p20_sample.py", lab / "p20_sample.py")
        text = text.replace('    server = uvicorn.Server(', '    import p20_sample\n    p20_sample.install()\n    server = uvicorn.Server(')
    (lab / "lab_python.py").write_text(text, encoding="utf8")


def run(args, lab):
    kit.copy_sources(lab)
    if args.p25_control:
        control = ROOT.parent / "p19-backend/p24health"
        for name in ("WEB-itinvent/backend/ai_chat/service.py", "WEB-itinvent/backend/api/v1/chat/ai.py",
                     "shared/llm/client.py"):
            shutil.copyfile(control / name, lab / name)
    if args.p24_control:
        control = ROOT.parent / "p24-control"
        for name in ("chat/service.py", "ai_chat/service.py", "api/v1/chat/ai.py"):
            shutil.copyfile(control / name.replace("/", "-"), lab / "WEB-itinvent/backend" / name)
    if args.control:
        for name in ("chat/service.py", "chat/chat_thread_read_store.py", "chat/chat_serialization.py",
                     "ai_chat/action_cards.py"):
            shutil.copyfile(ROOT.parent / "p22-control" / Path(name).name, lab / "WEB-itinvent/backend" / name)
    rr.f.push.local_preferences(lab)
    key = secrets.token_hex(32)
    launcher(lab, args.builds[0], args.memory, args.cached, defer_health=args.defer_health)
    with kit.cluster(lab, statement_stats=True) as (url, pg):
        env = kit.setup_fixture(lab, url, key)
        env.update(CHAT_LAB_RECOVER_EVENTS="1", CHAT_SCHEDULED_MESSAGES_ENABLED="1",
                   CHAT_LAB_BROWSER="1", CHAT_LAB_UI_BUILD="build-p18")
        if args.overtake:
            env["CHAT_LAB_ORDER_PROBE"] = "1"
        with psycopg.connect(**pg, dbname=kit.DB, autocommit=True) as c:
            c.execute("CREATE EXTENSION pg_stat_statements")
            initial = a.uid()
            kit.seed(c, [initial], [204])
            c.execute("UPDATE chat.chat_conversations SET created_at=now()-interval '1 day' WHERE id=%s", (initial,))
            c.execute("""UPDATE app.sessions SET device_label='Chrome on Windows',user_agent='Mozilla/5.0 (Windows NT 10.0) Chrome/132.0',
                ip_address='192.0.2.1',idle_expires_at=last_seen_at+interval '30 minutes' WHERE user_id BETWEEN %s AND %s""", (a.FIRST, a.FIRST+203))
            users = kit.tokens(key, 204)
            os.environ["NODE_PATH"] = str(ROOT / "WEB-itinvent/frontend/node_modules")
            if args.integration:
                assert not (args.cached or args.memory) and len(args.builds) == 1
                shutil.copyfile(HERE / "browser_rehearsal.cjs", lab / "browser_rehearsal.cjs")
                # P18 scenario flags, but both hashes and served assets must be ours.
                a.TMP = lab
                (lab / "chat-finish-ui").mkdir()
                shutil.copytree(ROOT / ("build-" + args.builds[0]), lab / "chat-finish-ui/build-p18",
                                ignore=shutil.ignore_patterns("emoji", "pdfjs"))
                os.environ.update(CHAT_LAB_UI_BUILD="build-p18", CHAT_LAB_CHROMIUM="")
                result = rr.browser_case(lab, env, c, users, python_only=True)
                result["ui_build"] = args.builds[0]
                print(result["ok"], result["ui"]["composer_ready"], flush=True)
                return result
            clients = 3 if args.overtake else 2
            c.execute("UPDATE app.users SET about_onboarding_completed_at=now() WHERE id=ANY(%s)",
                      (list(range(a.FIRST, a.FIRST + clients)),))
            room, other = a.make_rooms(c, [4, 2])
            for name, uid in zip(["P20-A", "P20-B"], [room, other]):
                c.execute("UPDATE chat.chat_conversations SET title=%s WHERE id=%s", (name, uid))
                if args.history:
                    for seq in range(1, 25):
                        mid = a.uid()
                        c.execute("""INSERT INTO chat.chat_messages
                            (id, conversation_id, sender_user_id, kind, body_format, body, conversation_seq,
                             created_at, is_deleted) VALUES (%s,%s,%s,'text','plain',%s,%s,
                             now() - (25 - %s) * interval '1 second',false)""",
                                  (mid, uid, a.FIRST + seq % 2, f"{name}-row-{seq}", seq, seq))
                    c.execute("""UPDATE chat.chat_conversations SET last_message_id=%s, last_message_seq=24,
                              last_message_at=now()-interval '1 second' WHERE id=%s""", (mid, uid))
            rows = []
            for n, build in enumerate(args.builds):
                launcher(lab, build, args.memory, args.cached, defer_health=args.defer_health)
                with kit.server(lab, env, "python", n) as (base, _):
                    if args.poll:
                        assert len(args.builds) == 1 and not args.switch and not args.cached
                        with httpx.Client(base_url=base, trust_env=False, timeout=20) as api:
                            poll = a.payload(api.post(
                                a.ROOT + f"/conversations/{room}/messages", headers=a.headers(users[0]),
                                json=dict(kind="poll", client_message_id=a.uid(), body=json.dumps({
                                    "question": "P21 vote", "options": ["Alpha", "Beta"],
                                })),
                            ))
                            assert poll["kind"] == "poll"
                    data = dict(base=base, room=room, other=other, users=users[:clients], overtake=args.overtake,
                                cached=args.cached, trace=args.trace, switch=args.switch, poll=args.poll,
                                late=args.late, history=args.history, holdInbox=args.hold_inbox,
                                mobile=args.mobile, typeEarly=args.type_early)
                    try:
                        res = subprocess.run(["node", HERE / "p20_ui.cjs"], cwd=lab, timeout=100,
                                             env=dict(kit.system_env(), E2E_LOCAL="1", NODE_PATH=os.environ["NODE_PATH"]),
                                             input=json.dumps(data).encode(), stdout=subprocess.PIPE, check=True)
                    finally:
                        if args.late:
                            count = c.execute("""SELECT count(*) FROM chat.chat_messages
                                WHERE conversation_id=%s AND body=%s""", (room, "p20-first-send")).fetchone()[0]
                            print("Committed first messages:", count, flush=True)
                            assert count == 1
                    row = dict(build=build, **json.loads(res.stdout))
                    if args.overtake:
                        committed = c.execute("""SELECT conversation_seq, body FROM chat.chat_messages
                            WHERE conversation_id=%s ORDER BY conversation_seq""", (room,)).fetchall()
                        assert committed == list(enumerate(row["order"]["rendered"], 1))
                        print("Order:", row["order"], flush=True)
                    rows.append(row)
                    print(build, [(m["ms"], m["scripts"], m["frame"]) for m in row["cold"]],
                          row.get("switch"), [m["ms"] for m in row.get("reload", [])], row.get("poll"), flush=True)
                    a.dump(lab / "measure.json", rows)
            return rows


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("builds", nargs="+")
    parser.add_argument("--hold-inbox", action="store_true")
    parser.add_argument("--mobile", action="store_true")
    parser.add_argument("--type-early", action="store_true")
    parser.add_argument("--overtake", action="store_true", help="Two authors and an observer; force seq 2 before 1.")
    parser.add_argument("--defer-health", action="store_true")
    parser.add_argument("--p24-control", action="store_true", help="Use the pre-P24 AI metrics and catalog in the lab.")
    parser.add_argument("--p25-control", action="store_true", help="Use the P24 AI catalog in the isolated server.")
    for option in ["memory", "cached", "trace", "switch", "integration", "poll", "late", "history", "control"]:
        parser.add_argument("--" + option, action="store_true")
    args = parser.parse_args()
    if sum([args.control, args.p24_control, args.p25_control]) > 1:
        parser.error("Use only one backend control at a time")
    if args.overtake and (len(args.builds) != 1 or args.history or args.switch or args.late or args.integration
                          or args.poll or args.cached):
        parser.error("--overtake requires one standalone empty fixture")
    if args.defer_health and not (args.cached and args.history):
        parser.error("--defer-health requires --cached --history")
    if args.hold_inbox and (args.cached or not args.history or args.late):
        parser.error("--hold-inbox requires --history without --cached or --late")
    if args.mobile and not args.history:
        parser.error("--mobile requires --history")
    if args.type_early and (not args.history or args.late):
        parser.error("--type-early requires --history without --late")
    if args.history and (args.integration or args.poll or args.switch):
        parser.error("--history requires an independent populated thread")
    if args.switch and len(args.builds) != 1:
        parser.error("Run each --switch build separately: it writes messages to both fixture rooms.")
    if args.poll and (args.integration or args.cached or args.switch or len(args.builds) != 1):
        parser.error("--poll requires one separate build without other scenarios")
    if args.late and (args.integration or args.cached or args.switch or args.poll or len(args.builds) != 1):
        parser.error("--late requires an isolated uncached build")
    assert __debug__ and ROOT.is_dir()
    lab = Path(tempfile.mkdtemp(prefix="group-ab-p20-", dir=ROOT))
    print(lab, flush=True)
    try:
        result = run(args, lab)
    finally:
        assert not (lab / "pgdata/postmaster.pid").exists()
    a.dump(lab / "results.json", dict(options=vars(args), result=result))
