"""Per-job timings in the disposable Python server only; no SQL or message contents."""
import os
from contextvars import ContextVar
from hashlib import sha256
from time import perf_counter, thread_time

from sqlalchemy import event
from sqlalchemy.engine import Engine
from backend.api.v1.chat import _common
from backend.chat import realtime_side_effects


def now():
    return round(perf_counter() * 1000, 3)


def install(worker, outbox, service, realtime):
    rows = {}
    profile = os.environ.get("CHAT_LAB_STAGE_CPU") == "1"
    current = ContextVar("wave_job", default=None)
    work = ContextVar("wave_stage", default=None)
    original_process = worker.process_job
    original_refresh = worker._refresh_after_commit
    original_publish = outbox.refresh_delivered_inbox
    original_transport = realtime._publish_transport_with_retry
    original_call = realtime_side_effects._run_chat_call
    claims = {}
    if os.environ.get("CHAT_LAB_P31") == "1":
        original_apply = _common._apply_delivery_state_after_send
        original_claim = worker.claim_delivery_state_job_for_message
        gate = _common._after_send_high_sem()
        acquire = gate.acquire
        claiming = ContextVar("p31_claim", default=None)

        async def apply(*, message_id):
            row = dict(request=now())
            token = claiming.set(row)
            try:
                return await original_apply(message_id=message_id)
            finally:
                claiming.reset(token)

        async def enter():
            row = claiming.get()
            stage = "state" if current.get() is not None else "claim"
            if row is not None:
                row[stage + "_wait"] = now()
            value = await acquire()
            if row is not None:
                row[stage + "_slot"] = now()
            return value

        def claim(*, message_id):
            row = claiming.get()
            if row is not None:
                row["thread"] = now()
            job = original_claim(message_id=message_id)
            if row is not None and job is not None:
                row["claimed"] = now()
                claims[job.id] = row
            return job

        gate.acquire = enter
        _common._apply_delivery_state_after_send = apply
        worker.claim_delivery_state_job_for_message = claim

    async def dispatch(fn, *args, **kwargs):
        row = current.get()
        label = getattr(fn, "wave_stage", None)
        if row is not None and label:
            row[label + "_submitted"] = now()
        return await original_call(fn, *args, **kwargs)

    async def process(job, **kwargs):
        if not job.message_id:
            return await original_process(job, **kwargs)
        key = sha256(job.message_id.encode()).hexdigest()[:16]
        row = dict(start=now(), key=key)
        if job.id in claims:
            row["admission"] = claims.pop(job.id)
        rows.setdefault(key, []).append(row)
        token = current.set(row)
        try:
            return await original_process(job, **kwargs)
        finally:
            row["end"] = now()
            current.reset(token)

    async def refresh(job):
        row = current.get()
        row["ready"] = now()
        row["pending"] = job.conversation_id in worker._refresh_pending
        row["running"] = job.conversation_id in worker._refresh_running
        await original_refresh(job)
        row["relayed"] = now()

    async def publish(room, message_id):
        row = current.get()
        row["snapshot"] = now()
        await original_publish(room, message_id)
        row["published"] = now()

    async def transport(frame, **kwargs):
        row = current.get()
        if row is None or frame.get("event_type") not in ("chat.conversation.updated", "chat.unread.summary"):
            return await original_transport(frame, **kwargs)
        start = now()
        try:
            return await original_transport(frame, **kwargs)
        finally:
            row.setdefault("relay", []).append([frame["event_type"], start, now()])

    @event.listens_for(Engine, "before_cursor_execute")
    def before(conn, cursor, statement, params, context, many):
        if work.get() is not None:
            context.wave_start = now()

    @event.listens_for(Engine, "after_cursor_execute")
    def after(conn, cursor, statement, params, context, many):
        stage = work.get()
        if stage is not None:
            stage["sql"] += 1
            stage["sql_ms"] += now() - context.wave_start
            if os.environ.get("CHAT_LAB_P33") and "chat_members" in statement and "chat_conversation_user_state" in statement:
                stage["policy"] = dict(ms=round(now() - context.wave_start, 3),
                                       binds=len(params), lateral="LATERAL" in statement)

    def timed(target, name, label):
        original = getattr(target, name)

        def call(*args, **kwargs):
            row = current.get()
            if row is None:
                return original(*args, **kwargs)
            stage = row[label] = dict(start=now(), sql=0, sql_ms=0)
            token = work.set(stage)
            if profile:
                started = thread_time()
            try:
                return original(*args, **kwargs)
            finally:
                if profile:
                    stage["cpu_ms"] = round((thread_time() - started) * 1000, 4)
                stage["end"] = now()
                stage["sql_ms"] = round(stage["sql_ms"], 3)
                work.reset(token)

        call.wave_stage = label
        setattr(target, name, call)

    worker.process_job = process
    worker._refresh_after_commit = refresh
    outbox.refresh_delivered_inbox = publish
    realtime._publish_transport_with_retry = transport
    realtime_side_effects._run_chat_call = dispatch
    timed(worker, "process_delivery_state_job_sync", "state")
    timed(service._notification_orchestrator, "enqueue_delivery_push", "push")
    timed(service, "get_conversation_summaries_for_users", "views")
    timed(service, "get_unread_summaries", "counts")
    timed(service, "_invalidate_conversation_views_for_users", "invalidate")
    if profile:
        timed(service, "_get_presence_map", "presence")
        timed(service, "_get_users_map", "users")
    return rows
