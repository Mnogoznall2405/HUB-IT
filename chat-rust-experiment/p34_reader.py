"""P34: limit relay bursts without changing socket limits or frame contents."""
import hashlib
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from p33_delivery import NOTIFICATIONS, run
from p33_report import POLICY

MODULE = NOTIFICATIONS.with_name("realtime.py")
BASE = "76126c6aaa2a830c9a802cd510649d0cc702244545247371016a56704371ba21"


def cooperate(control):
    assert hashlib.sha256(control).hexdigest() == BASE
    src = control.decode().replace("\r\n", "\n")
    pos = src.index("\n    async def _publish_targeted_event(")
    assert src[:pos].rstrip().endswith("volatile_key=volatile_key,\n        )")
    return (src[:pos].rstrip() + """
        # Give ready socket senders a turn before the relay queues another
        # large fan-out. Never await a socket or split one audience snapshot.
        if len(target_connections) >= 256:
            await asyncio.sleep(0)
""" + src[pos:]).replace("\n", "\r\n").encode()


def lazy_timer(control):
    assert hashlib.sha256(control).hexdigest() == BASE
    src = control.decode().replace("\r\n", "\n")
    start = src.index("    async def _run_connection_sender")
    pos = src.index("        while True:", start)
    src = src[:pos] + """        loop = asyncio.get_running_loop()
        pending = None
        scheduled = False
        deadline = 0.0

        def arm_if_blocked():
            nonlocal scheduled
            scheduled = False
            if pending is not None:
                pending.reschedule(deadline)

""" + src[pos:]
    left = src.index("                        if isinstance(payload, str):", start)
    right = src.index("                except asyncio.TimeoutError:", left)
    src = src[:left] + """                        send = connection.websocket.send_text if isinstance(payload, str) else connection.websocket.send_json
                        # Most ASGI writes finish inline. Arm a real timer only when
                        # a write suspends, using its original per-frame deadline.
                        if not scheduled:
                            loop.call_soon(arm_if_blocked)
                            scheduled = True
                        deadline = loop.time() + _OUTBOUND_SEND_TIMEOUT_SEC
                        async with asyncio.timeout(None) as pending:
                            try:
                                await send(payload)
                            finally:
                                pending = None
""" + src[right:]
    return src.replace("\n", "\r\n").encode()


def shared_frame(control):
    assert hashlib.sha256(control).hexdigest() == BASE
    src = control.decode().replace("\r\n", "\n")
    left = src.index("        failed_connection_ids: list[str] = []", src.index("    async def _broadcast_local("))
    src = src[:left] + """        # Share only immutable durable frames. The timestamp marks the start
        # of this fan-out; coalesced markers and dedupe history stay per socket.
        shared_frame = None
        if durable and encoded_payload is not None and len(target_connections) > 1:
            shared_frame = (encoded_payload, None, time.perf_counter(), len(encoded_payload))
""" + src[left:]
    src = src.replace("                durable_key=durable_key,\n", "                durable_key=durable_key,\n"
                      "                shared_frame=shared_frame,\n", 1)
    src = src.replace("        durable_key: Optional[str] = None,\n",
                      "        durable_key: Optional[str] = None,\n"
                      "        shared_frame: tuple[str, None, float, int] | None = None,\n", 1)
    left = src.index("            body: str | dict = encoded_payload")
    right = src.index("            if durable and durable_key is None:", left)
    src = src[:left] + """            if shared_frame is not None:
                body, _, enqueued_at, payload_bytes = shared_frame
            else:
""" + "".join("    " + line for line in src[left:right].splitlines(True)) + src[right:]
    src = src.replace("connection.outbound_queue.put_nowait((body, None, enqueued_at, payload_bytes))",
                      "connection.outbound_queue.put_nowait(shared_frame or (body, None, enqueued_at, payload_bytes))", 1)
    return src.replace("\n", "\r\n").encode()


if __name__ == "__main__":
    assert __debug__ and sys.argv[1:] in ([], ["--lazy"], ["--frame"])
    assert hashlib.sha256((HERE.parent / NOTIFICATIONS).read_bytes()).hexdigest() == POLICY
    control = (HERE.parent / ".codex_tmp/p29-backend/p33policy" / MODULE).read_bytes()
    if sys.argv[1:] == ["--frame"]:
        run("p34frame", MODULE, {"A": control, "B": shared_frame(control)})
    elif sys.argv[1:]:
        run("p34batch", MODULE, {"A": control, "B": lazy_timer(control)})
    else:
        run("p34", MODULE, {"A": control, "B": cooperate(control)})
