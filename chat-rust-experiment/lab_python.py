"""Isolated launcher for the Python HTTP/WS routes. Called only by group_ab.py."""
import gc
import os
import re
import socket
import sys
from contextlib import AsyncExitStack, asynccontextmanager
from pathlib import Path
from urllib.parse import urlsplit

import httpx


def main():
    lab = Path.cwd().resolve()
    endpoint = urlsplit(os.environ["CHAT_DATABASE_URL"])
    assert os.environ["APP_ENV"] == "test" and lab.name.startswith("group-ab-")
    assert endpoint.hostname == "127.0.0.1" and endpoint.port >= 49152
    assert endpoint.path == "/hubit_chat_rust_test"
    assert os.environ["APP_DATABASE_URL"] == os.environ["CHAT_DATABASE_URL"]
    assert not (lab / ".env").exists()
    sys.path[:0] = [str(lab / "WEB-itinvent"), str(lab)]

    route_port = None
    route_rooms = frozenset()
    route_port_raw = os.environ.get("CHAT_LAB_GROUP_ROUTE_PORT")
    route_rooms_raw = os.environ.get("CHAT_LAB_GROUP_ROUTE_ROOMS")
    if route_port_raw is not None or route_rooms_raw is not None:
        if route_port_raw is None or route_rooms_raw is None:
            raise ValueError("CHAT_LAB_GROUP_ROUTE_PORT and CHAT_LAB_GROUP_ROUTE_ROOMS must be set together")
        if os.environ.get("APP_ENV") != "test":
            raise ValueError("group route fixture requires APP_ENV=test")
        if not lab.name.startswith("group-ab-"):
            raise ValueError("group route fixture requires a group-ab working directory")
        database_url = os.environ.get("CHAT_DATABASE_URL")
        if not database_url or os.environ.get("APP_DATABASE_URL") != database_url:
            raise ValueError("group route fixture requires the exact chat database URL")
        if endpoint.hostname != "127.0.0.1" or endpoint.port is None or endpoint.port < 49152 or endpoint.path != "/hubit_chat_rust_test":
            raise ValueError("group route fixture requires the isolated PostgreSQL target")
        if os.environ.get("CHAT_RUST_LAB_PYTHON_RELAY") != "1":
            raise ValueError("group route fixture requires CHAT_RUST_LAB_PYTHON_RELAY=1")
        if os.environ.get("CHAT_REALTIME_TRANSPORT") != "postgres":
            raise ValueError("group route fixture requires PostgreSQL realtime transport")
        if not route_port_raw.isdigit():
            raise ValueError("group route port must be an integer")
        route_port = int(route_port_raw)
        self_port = int(sys.argv[2]) if len(sys.argv) > 2 and sys.argv[1] == "server" else None
        if self_port is None or not 49152 <= route_port <= 65535 or route_port == endpoint.port or route_port == self_port:
            raise ValueError("group route port must be a distinct high loopback port")
        room_parts = route_rooms_raw.split(",")
        room_pattern = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
        if not room_parts or any(not room_pattern.fullmatch(room) for room in room_parts):
            raise ValueError("group route rooms must be canonical lowercase UUID CSV")
        route_rooms = frozenset(room_parts)

    allowed_connects = {("127.0.0.1", endpoint.port)}
    if route_port is not None:
        allowed_connects.add(("127.0.0.1", route_port))

    def guard(event, args):
        if event == "socket.connect" and args[1] not in allowed_connects:
            # Windows implements asyncio's wakeup socketpair via private TCP.
            if not (args[1][0] == "127.0.0.1"
                    and sys._getframe(1).f_code is socket.socketpair.__code__):
                raise RuntimeError("non-fixture connection blocked")
        if event == "open" and isinstance(args[0], (str, bytes)):
            raw = os.fsdecode(args[0])
            if os.path.basename(raw) == ".env":
                raise RuntimeError("dotenv read blocked")
            if args[2] & (os.O_APPEND | os.O_CREAT | os.O_RDWR | os.O_WRONLY | os.O_TRUNC):
                path = Path(raw).resolve()
                if not path.is_relative_to(lab) and str(path).lower() not in {"nul", r"\\.\nul"}:
                    raise RuntimeError("non-fixture file write blocked")

    sys.addaudithook(guard)
    import pyodbc

    def no_odbc(*args, **kwargs):
        raise RuntimeError("SQL Server is outside this experiment")

    pyodbc.connect = no_odbc
    if sys.argv[1] == "schema":
        from alembic import command
        from alembic.config import Config
        from alembic.migration import MigrationContext
        from alembic.operations import Operations
        from sqlalchemy import Column, String, create_engine, inspect

        cfg = Config(str(lab / "WEB-itinvent/backend/alembic.ini"))
        cfg.set_main_option("script_location", str(lab / "WEB-itinvent/backend/alembic"))
        command.upgrade(cfg, "head")
        # Legacy deployment column used by both implementations but absent on
        # a blank Alembic upgrade (matches AppUser.avatar_url, nullable).
        with create_engine(os.environ["APP_DATABASE_URL"]).begin() as connection:
            names = {c["name"] for c in inspect(connection).get_columns("users", schema="app")}
            if "avatar_url" not in names:
                Operations(MigrationContext.configure(connection)).add_column(
                    "users", Column("avatar_url", String(512), nullable=True), schema="app")
        return

    import asyncio
    import uvicorn
    from fastapi import FastAPI
    from backend.api.v1 import chat
    from backend.chat.event_outbox_service import chat_event_outbox_service
    from backend.chat.realtime import chat_realtime
    from backend.chat.scheduled_messages import chat_scheduled_message_service
    from backend.chat.service import chat_service

    if sys.argv[1] == "delivery-probe":
        assert lab.name.startswith("group-ab-capacity-p26-")
        from runpy import run_path

        run_path(str(Path(__file__).with_name("p26_delivery.py")))["measure"](lab)
        return

    if sys.argv[1] == "reads":
        if not lab.name.startswith("group-ab-reads-"):
            raise RuntimeError("invalid read fixture")
        from runpy import run_path

        run_path(str(Path(__file__).with_name("read_profile.py")))["measure"](lab, chat_service)
        return

    if sys.argv[1] == "search":
        if not lab.name.startswith("group-ab-search-"):
            raise RuntimeError("invalid search fixture")
        from runpy import run_path

        run_path(str(Path(__file__).with_name("search_profile.py")))["measure"](lab, chat_service)
        return

    # Only a disposable writer launched by main_recovery.py, never the observer.
    crash = os.environ.get("CHAT_LAB_CRASH_STAGE")
    if crash:
        if not lab.name.startswith("group-ab-recovery-") or crash not in {"commit", "relay", "inbox", "scheduled"}:
            raise RuntimeError("invalid recovery fixture")

        def interrupt(*args, **kwargs):
            os._exit(72)

        if crash == "commit":
            persist = chat_service._text_message_persistence.persist_text_message

            def after_commit(**kwargs):
                persist(**kwargs)
                interrupt()

            chat_service._text_message_persistence.persist_text_message = after_commit
        elif crash == "scheduled":
            chat_scheduled_message_service._enqueue_side_effects = interrupt
        else:
            publish = chat_realtime._transport_bus.publish
            cut = "chat.message.created" if crash == "relay" else "chat.conversation.updated"

            async def before_publish(frame, **kwargs):
                if frame["event_type"] == cut:
                    interrupt()
                return await publish(frame, **kwargs)

            chat_realtime._transport_bus.publish = before_publish

    # Diagnose fixture setup without exposing request headers, exception text
    # or locals; normal handshakes keep the original path.
    deny = chat._deny_ws_handshake
    async def log_denial(websocket, exc):
        tb = exc.__traceback__
        while tb and tb.tb_next:
            tb = tb.tb_next
        if tb:
            print(f"lab-denial: {tb.tb_frame.f_code.co_name}:{tb.tb_lineno}", flush=True)
        return await deny(websocket, exc)
    chat._deny_ws_handshake = log_denial

    @asynccontextmanager
    async def lifespan(app):
        async with AsyncExitStack() as resources:
            if route_port is not None:
                app.state.lab_group_route = (
                    route_rooms,
                    await resources.enter_async_context(httpx.AsyncClient(
                        base_url=f"http://127.0.0.1:{route_port}",
                        trust_env=False,
                        follow_redirects=False,
                        timeout=httpx.Timeout(5, connect=1),
                    )),
                )
            if os.environ.get("APP_ENV") == "test" and os.environ.get("CHAT_RUST_LAB_PYTHON_RELAY") == "1":
                app.state.lab_group_replay_guard = True
            if not await asyncio.to_thread(lambda: chat_service.initialize_runtime().available):
                raise RuntimeError("isolated chat schema not ready")
            await chat_realtime.start()
            try:
                if os.environ.get("CHAT_LAB_RECOVER_EVENTS") == "1":
                    await chat_event_outbox_service.start()
                if crash == "scheduled":
                    await chat_scheduled_message_service.start()
                yield
            finally:
                if crash == "scheduled":
                    await chat_scheduled_message_service.stop()
                if os.environ.get("CHAT_LAB_RECOVER_EVENTS") == "1":
                    await chat_event_outbox_service.stop()
                await chat_realtime.stop()

    app = FastAPI(lifespan=lifespan)
    app.include_router(chat.router, prefix="/api/v1/chat")

    if os.environ.get("CHAT_LAB_BROWSER") == "1":
        from backend.api.deps import get_current_active_user
        from backend.api.v1.auth import get_current_user_info
        from fastapi import Depends
        from fastapi.responses import FileResponse
        from fastapi.staticfiles import StaticFiles

        project = Path(__file__).resolve().parents[1]
        build = os.environ["CHAT_LAB_UI_BUILD"]
        if build not in {"build", "build-updated", "build-final", "build-p0", "build-p1", "build-p2", "build-p3", "build-p4", "build-p5", "build-p17", "build-p18"}:
            raise ValueError("Browser fixture requires an isolated build")
        if build in {"build-p1", "build-p2", "build-p3", "build-p4", "build-p5", "build-p17", "build-p18"}:
            broadcast = chat_realtime._broadcast_local

            async def miss_one_message(**kwargs):
                frame = kwargs["envelope"]
                if (frame["type"] in {"chat.message.created", "chat.message.updated"}
                        and frame["payload"].get("body") == "browser-check-9"):
                    return
                return await broadcast(**kwargs)

            chat_realtime._broadcast_local = miss_one_message
        dist = project / ".codex_tmp/chat-finish-ui" / build
        app.mount("/assets", StaticFiles(directory=dist / "assets"))
        app.add_api_route("/api/v1/auth/me", get_current_user_info, methods=["GET"])

        send_ack = chat_realtime.send_command_ok

        async def lose_one_ack(connection_id, **kwargs):
            payload = kwargs.get("payload") or {}
            if (payload.get("message") or {}).get("body") == "browser-check-5":
                chat_realtime.send_command_ok = send_ack
                return
            await send_ack(connection_id, **kwargs)

        chat_realtime.send_command_ok = lose_one_ack

        @app.post("/_lab/drop-own-chat", include_in_schema=False)
        async def drop_own_chat(user=Depends(get_current_active_user)):
            with chat_realtime._lock:
                connections = [key for key, conn in chat_realtime._connections.items()
                               if conn.user_id == user.id and conn.socket_kind == "chat"]
            for connection_id in connections:
                await chat_realtime.disconnect_connection(connection_id, close_code=1012)
            return {"closed": len(connections)}

        @app.get("/chat")
        async def browser_chat():
            policy = f"connect-src 'self' ws://127.0.0.1:{int(sys.argv[2])};"
            return FileResponse(dist / "index.html", headers={"Content-Security-Policy": policy})

    if os.environ.get("CHAT_LAB_ORDER_PROBE") == "1" and lab.name.startswith("group-ab-capacity-"):
        # Force a later writer to return first, without requiring it to publish
        # before the stalled command (that would deadlock an ordered writer).
        write = chat._run_chat_write_call_with_meta
        next_committed = asyncio.Event()

        async def delayed_write(*args, **kwargs):
            result = await write(*args, **kwargs)
            seq = (result[0] or {}).get("conversation_seq")
            if seq == 5:
                await asyncio.wait_for(next_committed.wait(), timeout=5)
            elif seq == 6:
                next_committed.set()
            return result

        chat._run_chat_write_call_with_meta = delayed_write
    elif os.environ.get("CHAT_LAB_ORDER_PROBE") == "1":
        assert lab.name.startswith("group-ab-p20-")
        held_seq = 1
        next_enqueued = asyncio.Event()
        enqueue = chat._enqueue_critical_message_created

        async def reorder_after_commit(**kwargs):
            deferred = kwargs.get("deferred_realtime_publish") or {}
            seq = (deferred.get("message") or {}).get("conversation_seq")
            if seq == held_seq:
                await asyncio.wait_for(next_enqueued.wait(), timeout=5)
            result = await enqueue(**kwargs)
            if seq == held_seq + 1:
                next_enqueued.set()
            return result

        chat._enqueue_critical_message_created = reorder_after_commit

    if os.environ.get("CHAT_LAB_TIMING") == "1":
        import threading
        import time

        import psutil
        from fastapi import Depends
        from backend.api.deps import require_permission
        from backend.chat import event_outbox_service, realtime_side_effects
        from backend.services.authorization_service import PERM_CHAT_READ
        from backend.services.session_service import session_service

        samples = {}
        process = psutil.Process()
        checks = {"evicted": 0, "recovered": 0, "denied": 0}
        local = threading.local()
        check_owner = session_service.is_session_active_for_user
        get_owner = session_service._cache_get_active_owner

        def observe_owner(*args, **kwargs):
            value = get_owner(*args, **kwargs)
            if getattr(local, "checking", False):
                if local.reads and value is None and session_service._flight_generation != local.generation:
                    local.evicted = True
                local.reads += 1
            return value

        def checked(*args, **kwargs):
            local.checking, local.evicted, local.reads = True, False, 0
            local.generation = session_service._flight_generation
            try:
                result = check_owner(*args, **kwargs)
                if local.evicted:
                    checks["evicted"] += 1
                    checks["recovered" if result else "denied"] += 1
                return result
            finally:
                local.checking = False

        session_service._cache_get_active_owner = observe_owner
        session_service.is_session_active_for_user = checked

        def measure(module, name):
            original = getattr(module, name)

            async def measured(*args, **kwargs):
                started = time.perf_counter()
                try:
                    return await original(*args, **kwargs)
                finally:
                    samples.setdefault(name, []).append(round(1000 * (time.perf_counter() - started), 3))

            setattr(module, name, measured)

        measure(event_outbox_service, "refresh_delivered_inbox")
        measure(realtime_side_effects, "_get_conversation_updates_for_users")
        measure(realtime_side_effects, "_get_unread_summaries")
        measure(realtime_side_effects, "publish_inbox_meta_after_message_created")
        measure(chat_realtime, "_publish_transport_with_retry")
        if lab.name.startswith("group-ab-capacity-"):
            measure(chat_realtime, "_broadcast_local")
            measure(chat_realtime, "handle_distributed_event")
            if os.environ.get("CHAT_LAB_READER_PROBE") in {"window", "sample"}:
                from runpy import run_path

                run_path(str(Path(__file__).with_name("p26_reader.py")))["install"](
                    app, chat_realtime, Depends(require_permission(PERM_CHAT_READ)),
                    sample=os.environ["CHAT_LAB_READER_PROBE"] == "sample",
                )

        trace = None
        commands = {}
        enrichment = []
        pool_records = None
        hub_stats = []
        writer_probe = os.environ.get("CHAT_LAB_WRITER_PROBE") == "1"
        if os.environ.get("CHAT_LAB_WAVES") == "1" or writer_probe:
            if not lab.name.startswith("group-ab-capacity-" if writer_probe else "group-ab-waves-"):
                raise RuntimeError("invalid wave fixture")
            if os.environ.get("CHAT_LAB_SPARSE_FULL_GC") == "1" and os.environ.get("CHAT_LAB_RECOVER_EVENTS") == "1":
                assert sys.version_info[:2] == (3, 12) and gc.get_threshold() == (700, 10, 10)
                gc.set_threshold(700, 10, 50)
            from runpy import run_path

            trace = run_path(str(Path(__file__).with_name("wave_trace.py")))["install"](
                chat_event_outbox_service, event_outbox_service, chat_service, chat_realtime,
            )
            collections = run_path(str(Path(__file__).with_name("wave_gc.py")))["Collections"]()
            collections.start_recording()
            if writer_probe and os.environ.get("CHAT_LAB_POOL_PROBE") == "1":
                pool_records = run_path(str(Path(__file__).with_name("p29_pool.py")))["install"](chat_service, local)
            if writer_probe:
                from hashlib import sha256
                from backend.chat import send_audit
                from backend.chat.models import ChatMember, ChatConversationUserState
                from sqlalchemy import event
                from sqlalchemy.orm import Session

                audit = send_audit.audit_send_trace

                def observed_command(*, trace_id, stage, elapsed_ms, **fields):
                    mid = fields.get("message_id")
                    if mid:
                        command = commands.setdefault(sha256(mid.encode()).hexdigest()[:16], {})
                        command[stage] = round(elapsed_ms, 3)
                        if stage == "total_until_ack":
                            command["ack_at"] = round(time.perf_counter() * 1000, 3)
                    return audit(trace_id=trace_id, stage=stage, elapsed_ms=elapsed_ms, **fields)

                send_audit.audit_send_trace = observed_command
                if lab.name.startswith("group-ab-capacity-p35"):
                    run_path(str(Path(__file__).with_name("p35_trace.py")))["install"](chat, commands)
                if pool_records is not None:
                    notify = chat_service._create_chat_notifications

                    def observed_notification(*args, **kwargs):
                        start = time.perf_counter() * 1000
                        result = notify(*args, **kwargs)
                        hub_stats.append(dict(start=start, end=time.perf_counter() * 1000, **result))
                        return result

                    chat_service._create_chat_notifications = observed_notification
                get_views = chat_service.get_messages_for_users

                def loaded(_session, obj):
                    row = getattr(local, "enrichment", None)
                    if row is not None and isinstance(obj, (ChatMember, ChatConversationUserState)):
                        row["objects"] += 1

                # ORM callbacks are for diagnosis only: per-object instrumentation
                # would penalize the control during the paired timing comparison.
                count_objects = os.environ.get("CHAT_LAB_COUNT_OBJECTS") == "1"
                if count_objects:
                    event.listen(Session, "loaded_as_persistent", loaded)

                def measured_views(*args, **kwargs):
                    mid = kwargs.get("message_id") or ""
                    row = dict(start=time.perf_counter() * 1000, key=sha256(mid.encode()).hexdigest()[:16])
                    if count_objects:
                        row["objects"] = 0
                    cpu = time.thread_time()
                    local.enrichment = row
                    try:
                        return get_views(*args, **kwargs)
                    finally:
                        local.enrichment = None
                        row.update(end=time.perf_counter() * 1000, cpu_ms=(time.thread_time() - cpu) * 1000)
                        enrichment.append(row)

                chat_service.get_messages_for_users = measured_views

        @app.get("/_lab/timing", include_in_schema=False)
        async def timing(_user=Depends(require_permission(PERM_CHAT_READ))):
            values = chat_realtime.get_metrics()
            keys = ("event_loop_lag_ms_p95", "event_loop_lag_ms_max",
                    "queue_wait_ms_p95", "outbound_queue_p95", "slow_consumer_disconnects")
            if trace is not None or lab.name.startswith(("group-ab-capacity-", "group-ab-soak-")):
                keys += ("socket_send_ms_p95",)
                keys += ("publish_volatile_dropped", "queue_full_count", "relay_db_dispatch_lag_ms_p95",
                         "publish_queue_wait_ms_critical_p95", "publish_queue_wait_ms_background_p95")
            return dict({key: values.get(key) for key in keys}, samples_ms=samples, cache_checks=checks,
                        **({"commands": commands, "enrichment": enrichment} if writer_probe else {}),
                        **({"pool_records": pool_records, "hub_stats": hub_stats} if pool_records is not None else {}),
                        **({"waves": trace, "gc": collections.snapshot()} if trace is not None else {}),
                        cpu_ms=round(time.process_time() * 1000, 1), rss_bytes=process.memory_info().rss)

    @app.get("/health/ready")
    def ready():
        return {"status": "ready"}

    server = uvicorn.Server(uvicorn.Config(
        app, host="127.0.0.1", port=int(sys.argv[2]), workers=1, access_log=False,
        log_level="warning", ws_per_message_deflate=False))
    # The Windows selector is limited to 512 sockets. Keep the historical
    # wave setup unchanged and use the native default for all capacity probes.
    factory = asyncio.new_event_loop if lab.name.startswith("group-ab-capacity-") else asyncio.SelectorEventLoop
    with asyncio.Runner(loop_factory=factory) as runner:
        runner.run(server.serve())


if __name__ == "__main__":
    main()
