"""Disposable writer-only QueuePool timing. Never capture SQL text or arguments."""
import sys
import threading
import time
from pathlib import Path

from sqlalchemy import event

from backend.chat.db import get_chat_read_engine, get_chat_write_engine


def now():
    return round(time.perf_counter() * 1000, 4)


def origin():
    frame = sys._getframe(1)
    path = []
    while frame:
        name = frame.f_code.co_filename.replace("\\", "/")
        if "/backend/" in name and not name.endswith("/db.py"):
            path.append(frame.f_code.co_name)
            if len(path) == 5:
                break
        frame = frame.f_back
    return "/".join(path) or "other"


def watch(engine, label, records):
    pool = engine.pool
    assert pool.size() == 4 and pool._max_overflow == 0
    local = threading.local()
    connect = pool.connect
    take = pool._pool.get
    ping = engine.dialect.do_ping

    def begin():
        row = dict(pool=label, op=origin(), queue=0, ping=0, start=now())
        local.row = row
        try:
            conn = connect()
            row["given"] = now()
            conn.info["_p29"] = row
            return conn
        finally:
            local.row = None

    def timed(fn, key):
        def call(*args, **kwargs):
            start = now()
            try:
                return fn(*args, **kwargs)
            finally:
                row = getattr(local, "row", None)
                if row is not None:
                    row[key] += round(now() - start, 4)
        return call

    @event.listens_for(pool, "checkin")
    def returned(_dbapi, record):
        row = record.info.pop("_p29", None)
        if row is not None:
            row["end"] = now()
            records.append(row)

    pool.connect = begin
    pool._pool.get = timed(take, "queue")
    engine.dialect.do_ping = timed(ping, "ping")


def watch_enrichment(service, local):
    def measure(target, name, label):
        original = getattr(target, name)

        def call(*args, **kwargs):
            row = getattr(local, "enrichment", None)
            if row is None:
                return original(*args, **kwargs)
            row[label + "_calls"] = row.get(label + "_calls", 0) + 1
            start = now()
            try:
                return original(*args, **kwargs)
            finally:
                row[label] = row.get(label, 0) + now() - start

        setattr(target, name, call)

    for name in ("_get_presence_map", "_get_users_map", "_serialize_message"):
        measure(service, name, name[1:])
    measure(service._serialization, "_get_message_action_card", "card")

    @event.listens_for(get_chat_read_engine(), "before_cursor_execute")
    def before(_conn, _cursor, statement, params, context, _many):
        row = getattr(local, "enrichment", None)
        if row is None:
            return
        label = next((name for name in ("chat_members", "chat_conversation_user_state", "chat_message_reads")
                      if name in statement), "other")
        entry = dict(table=label, binds=len(params), start=now())
        row.setdefault("queries", []).append(entry)
        context.p30 = entry

    @event.listens_for(get_chat_read_engine(), "after_cursor_execute")
    def after(_conn, _cursor, _statement, _params, context, _many):
        if hasattr(context, "p30"):
            context.p30["end"] = now()


def install(service, local):
    assert Path.cwd().name.startswith("group-ab-capacity-")
    records = []
    watch(get_chat_write_engine(), "write", records)
    watch(get_chat_read_engine(), "read", records)
    watch_enrichment(service, local)
    return records
