"""Order WS creation enqueue within a writer loop, without serializing DB work."""
from __future__ import annotations

import asyncio
import threading


_lock = threading.Lock()
_queues: dict[tuple[asyncio.AbstractEventLoop, str], dict[PublicationTurn, None]] = {}


class PublicationTurn:
    def __init__(self, conversation_id: str) -> None:
        self._key = (asyncio.get_running_loop(), conversation_id.strip())
        self._ready = asyncio.Event()
        self._closed = False

    def reserve(self) -> None:
        # Called from the write worker under the sequence lock. A cancelled
        # command may have exited while the executor was still running.
        with _lock:
            if not self._closed:
                _queues.setdefault(self._key, {})[self] = None

    async def wait(self) -> None:
        with _lock:
            queue = _queues.setdefault(self._key, {})
            queue[self] = None  # A deduplicated retry did not claim a new sequence.
            if next(iter(queue)) is self:
                return
        await self._ready.wait()

    def close(self) -> None:
        # Only the owning event loop wakes waiters. A cancelled middle turn
        # must not let its successor pass the still-active head.
        with _lock:
            self._closed = True
            queue = _queues.get(self._key)
            if not queue or self not in queue:
                return
            head = next(iter(queue)) is self
            del queue[self]
            if not queue:
                del _queues[self._key]
            elif head:
                next(iter(queue))._ready.set()
