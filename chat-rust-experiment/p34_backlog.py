"""Measure retained immutable queue entries, not process RSS or network latency."""
from __future__ import annotations

import ast
import asyncio
import hashlib
import json
import sys
import threading
import time
from collections import OrderedDict
from pathlib import Path
from types import SimpleNamespace

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from p34_reader import BASE, MODULE, shared_frame


def load(source):
    # Do not bootstrap the application or access any real DB. Use the exact
    # production queue and dedupe implementation, with no transport or sender.
    tree = ast.parse(source)
    methods = {"_record_sender_sample", "_broadcast_local", "_enqueue_encoded_envelope", "_durable_event_key"}
    parts = [m for cls in tree.body if isinstance(cls, ast.ClassDef) and cls.name == "ChatRealtimeManager"
             for m in cls.body if isinstance(m, (ast.FunctionDef, ast.AsyncFunctionDef)) and m.name in methods]
    assert len(parts) == len(methods)
    env = dict(globals(), _normalize_text=lambda s: str(s or "").strip(), _CHAT_WS_DURABLE_DEDUPE_SIZE=256)
    exec(compile(ast.Module(body=parts, type_ignores=[]), "realtime.py", "exec"), env)
    manager = type("Probe", (), {k: env[k] for k in methods})()
    manager._lock = threading.RLock()
    manager._outbound_queue_samples = []
    manager._payload_bytes_samples = []
    manager._durable_duplicates_suppressed = 0
    manager._durable_duplicates_by_type = {}
    return manager


async def profile(source, count):
    manager = load(source)
    peers = [SimpleNamespace(id=str(i), user_id=i, outbound_queue=asyncio.Queue(maxsize=256),
                             recent_durable_event_keys=OrderedDict(), durable_duplicates_suppressed=0)
             for i in range(count)]
    for seq in range(1, 21):
        frame = dict(type="chat.message.created", conversation_id="test", payload=dict(id=str(seq), body="a" * 1024))
        await manager._broadcast_local(target_connections=peers, envelope=frame, durable=True, volatile_key=None)
    await manager._broadcast_local(target_connections=peers, envelope=frame, durable=True, volatile_key=None)
    assert manager._durable_duplicates_suppressed == count
    entries = []
    for peer in peers:
        assert peer.durable_duplicates_suppressed == 1 and peer.outbound_queue.qsize() == 20
        for seq in range(1, 21):
            item = peer.outbound_queue.get_nowait()
            body, key, stamp, size = item
            assert key is None and stamp > 0 and size == len(body)
            assert json.loads(body)["payload"] == {"id": str(seq), "body": "a" * 1024}
            entries.append(item)
    # Count identities across all live entries, including timestamps and
    # length integers but excluding the previously shared encoded strings.
    unique = {id(obj): sys.getsizeof(obj) for entry in entries for obj in (entry, entry[2], entry[3])}
    return dict(deliveries=len(entries), frames=len({id(e) for e in entries}), bytes=sum(unique.values()))


async def main():
    assert __debug__
    control = (HERE.parent / ".codex_tmp/p29-backend/p33policy" / MODULE).read_bytes()
    assert hashlib.sha256(control).hexdigest() == BASE
    sources = {"A": control, "B": shared_frame(control)}
    result = {arm: {size: await profile(source, size) for size in (1, 50, 200, 1000)}
              for arm, source in sources.items()}
    print(result)
    with (HERE / "p34_backlog.json").open("x", encoding="utf8") as out:
        json.dump(result, out, indent=2)


if __name__ == "__main__":
    asyncio.run(main())
