"""Optional stack/GC diagnostic for the isolated browser API. No arguments or locals."""
import gc
import sys
import threading
import time
from pathlib import Path


def install():
    from backend.chat.service import chat_service

    start = time.perf_counter()
    cpu = time.process_time()
    out = (Path.cwd() / "sample.log").open("a", encoding="utf8", buffering=1)

    def stamp():
        return round(1000 * (time.perf_counter() - start))

    def observe(name, ids):
        original = getattr(chat_service, name)

        def measured(*args, **kwargs):
            started = stamp()
            count = len(kwargs.get(ids) or ())
            result = original(*args, **kwargs)
            print(started, "lookup", name, count, len(result), stamp() - started, file=out)
            return result

        setattr(chat_service, name, measured)

    observe("_get_users_map", "user_ids")
    observe("_batch_action_cards_for_messages", "message_ids")

    def collect(event, info):
        print(stamp(), "gc", event, info["generation"], file=out)

    def sample():
        while True:
            time.sleep(0.04)
            t = stamp()
            print(t, "cpu", round(1000 * (time.process_time() - cpu)), file=out)
            for tid, frame in sys._current_frames().items():
                if tid == threading.get_ident():
                    continue
                trace = []
                while frame:
                    code = frame.f_code
                    trace.append(f"{Path(code.co_filename).name}:{code.co_name}:{frame.f_lineno}")
                    frame = frame.f_back
                if not trace[0].startswith(("threading.py:wait", "thread.py:_worker", "queue.py:get")):
                    print(t, tid, " ".join(trace[:12]), file=out)

    gc.callbacks.append(collect)
    threading.Thread(target=sample, daemon=True).start()
