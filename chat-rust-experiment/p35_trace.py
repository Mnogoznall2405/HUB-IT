"""Trace a WS command across the writer loop and executor in a disposable lab."""
import threading
import time
from hashlib import sha256
from pathlib import Path

from backend.chat import write_path_metrics as metrics
from backend.chat.ws_publication import PublicationTurn
from backend.services.user_service import user_service


def now():
    return round(time.perf_counter_ns() / 1e6, 4)


def install(chat, commands):
    assert Path.cwd().name.startswith("group-ab-capacity-p35")
    worker = threading.local()
    service = chat.chat_service
    write = chat._run_chat_write_call_with_meta
    persistence = service._text_message_persistence
    persist = persistence.persist_text_message
    resolve = service._resolve_mentioned_member_user_ids
    lookup = "get_user_names_by_ids" if hasattr(user_service, "get_user_names_by_ids") else "get_users_map_by_ids"
    users = getattr(user_service, lookup)
    wait = PublicationTurn.wait
    enqueue = chat._enqueue_critical_message_created
    mark = metrics.mark_send_stage

    async def traced_write(func, /, *args, **kwargs):
        reserve = kwargs.get("reserve_publication")
        if reserve is None:
            return await write(func, *args, **kwargs)
        row = {"submitted": now()}
        reserve.__self__.lab_row = row

        def invoke(*a, **kw):
            row["worker"] = now()
            worker.row = row
            try:
                return func(*a, **kw)
            finally:
                row["returned"] = now()
                worker.row = None

        value = await write(invoke, *args, **kwargs)
        row["resumed"] = now()
        key = sha256(value[0]["id"].encode()).hexdigest()[:16]
        commands.setdefault(key, {})["path"] = row
        return value

    def timed(fn, name):
        def call(*args, **kwargs):
            row = getattr(worker, "row", None)
            if row is None:
                return fn(*args, **kwargs)
            row[name] = now()
            cpu = time.thread_time_ns()
            try:
                return fn(*args, **kwargs)
            finally:
                row[name + "_cpu"] = round((time.thread_time_ns() - cpu) / 1e6, 4)
                row[name + "_end"] = now()
        return call

    def stage(name, **kwargs):
        row = getattr(worker, "row", None)
        if row is not None and name == "commit_finished":
            row["commit"] = round(kwargs["finished_at"] * 1000, 4)
        return mark(name, **kwargs)

    async def publication(turn):
        row = turn.lab_row
        row["wait"] = now()
        await wait(turn)
        row["ready"] = now()

    async def publish(**kwargs):
        key = sha256(kwargs["message_id"].encode()).hexdigest()[:16]
        row = commands.get(key, {}).get("path")
        if not row or "enqueued" in row:
            return await enqueue(**kwargs)
        value = await enqueue(**kwargs)
        row["enqueued"] = now()
        return value

    chat._run_chat_write_call_with_meta = traced_write
    persistence.persist_text_message = timed(persist, "persist")
    service._resolve_mentioned_member_user_ids = timed(resolve, "mentions")
    setattr(user_service, lookup, timed(users, "directory"))
    metrics.mark_send_stage = stage
    PublicationTurn.wait = publication
    chat._enqueue_critical_message_created = publish
