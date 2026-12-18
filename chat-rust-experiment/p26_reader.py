"""Reader-only diagnostics for a disposable capacity fixture, not app instrumentation."""
import asyncio
import gc
import math
import sys
import threading
import time
from collections import Counter, defaultdict
from pathlib import Path


def summary(values):
    ordered = sorted(values)
    if not ordered:
        return {"n": 0}
    return dict(n=len(ordered), total=round(sum(ordered), 3), maximum=round(ordered[-1], 3),
                **{f"p{p}": round(ordered[math.ceil(p * len(ordered) / 100) - 1], 3) for p in (50, 95, 99)})


def install(app, manager, auth, *, sample):
    assert Path.cwd().name.startswith("group-ab-capacity-")
    bus = manager._transport_bus
    frames = Counter()
    stalls = []
    pauses = defaultdict(list)
    started = {}
    stacks = Counter()
    series = defaultdict(list)
    running = False
    profile = Path.cwd().name.startswith("group-ab-capacity-p34")
    full_gc = []
    queued = 0
    flush_pending = False
    ticks = []
    stop = threading.Event()
    main_id = threading.get_ident()
    original_sample = manager._record_sender_sample
    original_broadcast = manager._broadcast_local
    original_dispatch = bus._record_relay_db_dispatch_lag

    def record(**kwargs):
        if running and "queue_wait_ms" in kwargs:
            series["queue"].append(kwargs["queue_wait_ms"])
            series["send"].append(kwargs["socket_send_ms"])
        original_sample(**kwargs)

    def flush():
        nonlocal queued, flush_pending
        series["fanout_per_turn"].append(queued)
        queued = 0
        flush_pending = False

    async def broadcast(**kwargs):
        nonlocal queued, flush_pending
        if running:
            frames[kwargs["envelope"]["type"]] += len(kwargs["target_connections"])
            if profile and kwargs["target_connections"]:
                queued += len(kwargs["target_connections"])
                if not flush_pending:
                    asyncio.get_running_loop().call_soon(flush)
                    flush_pending = True
        if running and profile and len(kwargs["target_connections"]) >= 1000:
            start = time.perf_counter()
            await original_broadcast(**kwargs)
            series["large_broadcast"].append((time.perf_counter() - start) * 1000)
        else:
            await original_broadcast(**kwargs)

    def dispatch(stamp):
        original_dispatch(stamp)
        if running and stamp is not None:
            series["relay"].append(bus._relay_db_dispatch_lag_ms_latest)

    def collect(phase, info):
        generation = info["generation"]
        if phase == "start":
            started[generation] = time.perf_counter()
        elif generation in started:
            begin, end = started.pop(generation), time.perf_counter()
            pauses[generation].append(1000 * (end - begin))
            if profile and generation == 2:
                full_gc.append((begin, end))

    def poll():
        # Biased towards GIL-releasing calls. Counts are diagnostic, not CPU percentages.
        while not stop.wait(.005):
            frame = sys._current_frames().get(main_id)
            while frame:
                name = Path(frame.f_code.co_filename).name
                if name not in {"events.py", "base_events.py", "runners.py", "p26_reader.py"}:
                    stacks[name + ":" + frame.f_code.co_name] += 1
                    break
                frame = frame.f_back
            del frame

    def tick(due):
        if running:
            now = time.perf_counter()
            stalls.append(max(0, (now - due) * 1000))
            if profile:
                ticks.append((due, now))
            asyncio.get_running_loop().call_later(.02, tick, now + .02)

    @app.post("/_lab/reader/start", include_in_schema=False)
    async def start(_user=auth):
        nonlocal running
        assert not running and not stop.is_set()
        manager._record_sender_sample = record
        manager._broadcast_local = broadcast
        bus._record_relay_db_dispatch_lag = dispatch
        if sample:
            threading.Thread(target=poll, daemon=True).start()
        gc.callbacks.append(collect)
        started["cpu"] = time.process_time()
        started["wall"] = time.perf_counter()
        running = True
        asyncio.get_running_loop().call_later(.02, tick, started["wall"] + .02)
        return {"connections": len(manager._connections)}

    @app.post("/_lab/reader/finish", include_in_schema=False)
    async def finish(_user=auth):
        nonlocal running
        assert running
        running = False
        stop.set()
        wall = time.perf_counter() - started["wall"]
        cpu = time.process_time() - started["cpu"]
        gc.callbacks.remove(collect)
        manager._record_sender_sample = original_sample
        manager._broadcast_local = original_broadcast
        bus._record_relay_db_dispatch_lag = original_dispatch
        diagnostics = {}
        if profile:
            # Keep timer observations separate from the variable-rate socket samples.
            diagnostics["fanout_per_turn"] = summary(series.pop("fanout_per_turn", []))
            diagnostics["ticks_ms"] = [round(x, 3) for x in stalls]
            diagnostics["ticks_without_full_gc_ms"] = [
                round(delay, 3) for (due, end), delay in zip(ticks, stalls, strict=True)
                if not any(begin <= end and finish >= due - .02 for begin, finish in full_gc)
            ]
            diagnostics["timeouts"] = manager.get_metrics()["send_timeout_count"]
        return dict(end_connections=len(manager._connections), frames=dict(frames), tick20_ms=summary(stalls),
                    gc_ms={k: summary(v) for k, v in pauses.items()}, stacks=dict(stacks.most_common(18)),
                    wall_ms=round(1000 * wall, 2), cpu_ms=round(1000 * cpu, 2),
                    **diagnostics,
                    **{k + "_ms": summary(v) for k, v in series.items()})
