"""Small bounded per-process cache for inline generated media variants."""
from __future__ import annotations

import threading
import time
from collections import OrderedDict


class MediaVariantCache:
    def __init__(self, *, max_bytes=32 * 1024 * 1024, ttl=60.0, clock=time.monotonic):
        self.max_bytes, self.ttl, self.clock = max_bytes, ttl, clock
        self._entries = OrderedDict()
        self._size = 0
        self._lock = threading.Lock()
        self._stripes = [threading.Lock() for _ in range(32)]

    def get_or_load(self, key, load):
        with self._stripes[hash(key) % len(self._stripes)]:
            with self._lock:
                hit = self._entries.pop(key, None)
                if hit is not None:
                    expiry, payload = hit
                    if expiry > self.clock():
                        self._entries[key] = hit
                        return dict(payload)
                    self._size -= len(payload["content"])
            payload = load()
            if payload and payload.get("content") and len(payload["content"]) <= self.max_bytes:
                with self._lock:
                    self._entries[key] = (self.clock() + self.ttl, payload)
                    self._size += len(payload["content"])
                    while self._size > self.max_bytes or len(self._entries) > 1024:
                        _, (_, old) = self._entries.popitem(last=False)
                        self._size -= len(old["content"])
            return dict(payload) if payload else payload
