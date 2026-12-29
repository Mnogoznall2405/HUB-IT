"""Private binary transfer to the live shared OpenCode helper, never to the model."""
from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import secrets
import threading
import time

PREFIX = "hubmail_"
_CHUNK = 64 * 1024
_lock = threading.Lock()
_routes: dict[tuple[int, str], set[MailUploadChannel]] = {}


class MailUploadChannel:
    """One bound socket. Only the registry lookup crosses event-loop threads."""

    def __init__(self, user_id, instance_id, authorize, send):
        self.loop = asyncio.get_running_loop()
        self.user_id = user_id
        self.instance_id = instance_id
        self.authorize = authorize
        self.send = send
        self.key = None
        self.serial = asyncio.Lock()
        self.recent = {}
        self.active = None
        self.request = None
        self.frames = asyncio.Queue(maxsize=8)

    def bind(self, jti):
        self.close()
        if jti:
            self.key = (self.user_id, jti)
            with _lock:
                _routes.setdefault(self.key, set()).add(self)

    def close(self):
        if self.key:
            with _lock:
                routes = _routes[self.key]
                routes.discard(self)
                if not routes:
                    del _routes[self.key]
            self.key = None
        self.recent.clear()
        if self.active:
            self.active.cancel()

    def consume(self, item):
        rid = item.get("requestId")
        if not isinstance(rid, str) or not rid.startswith(PREFIX):
            return False
        if rid == self.request:
            try:
                self.frames.put_nowait(item)
            except asyncio.QueueFull:
                self.active.cancel()
        return True  # Includes late frames. Never forward to the browser.

    async def upload(self, key, ext, data, cancelled, deadline, identity=None):
        # The MCP pool already bounds pending work. Serialize chunks so two
        # documents in the same prompt cannot consume each other's responses.
        async with self.serial:
            if not self.key or self.key != key or ext not in ("xlsx", "docx") or not 0 < len(data) <= 8 * 1024**2:
                raise ValueError
            self.active = asyncio.current_task()
            try:
                return await self._transfer(key, ext, data, cancelled, deadline, identity)
            finally:
                self.request = self.active = None

    async def _transfer(self, key, ext, data, cancelled, deadline, identity):
        file_id = secrets.token_hex(16)
        path = f"input/{file_id}.{ext}"
        for start in range(0, len(data), _CHUNK):
            last = start + _CHUNK >= len(data)
            if (not await self.authorize() or self.key != key or time.monotonic() >= deadline
                    or (cancelled and cancelled.is_set())):
                raise ValueError
            if start == 0 and identity in self.recent:
                expires, previous = self.recent[identity]
                if time.monotonic() < expires:
                    return previous
            self.request = PREFIX + secrets.token_hex(16)
            self.frames = asyncio.Queue(maxsize=8)
            await self.send({
                "version": 1, "type": "opencode.apiRequest", "instanceId": self.instance_id,
                "requestId": self.request, "method": "POST",
                "path": f"/api/hub-documents/upload?id={file_id}&ext={ext}&last={int(last)}",
                "bodyBase64": base64.b64encode(data[start:start + _CHUNK]).decode("ascii"),
            })
            first = await self.frames.get()
            if first.get("type") != "opencode.responseStart" or first.get("status") != (200 if last else 204):
                raise ValueError
            body = bytearray()
            while True:
                frame = await self.frames.get()
                if frame.get("type") == "opencode.responseEnd" and not frame.get("error"):
                    break
                if not last or frame.get("type") != "opencode.responseData" or len(frame["dataBase64"]) > 1024:
                    raise ValueError
                body.extend(base64.b64decode(frame["dataBase64"], validate=True))
                if not body or len(body) > 512:
                    raise ValueError
            if last and json.loads(body) != {"path": path}:
                raise ValueError
        if identity:
            # Only a short-lived reference, never the bytes. A new call still
            # verifies the exact mail, revision, tab and live permissions first.
            if len(self.recent) >= 8:
                self.recent.pop(next(iter(self.recent)))
            self.recent[identity] = (time.monotonic() + 60, path)
        return path


def stage_mail_copy(context, ext: str, data: bytes) -> str:
    """Called from the MCP read thread. Never launch a helper or choose another login."""
    conversation = context.conversation_id
    if not conversation.startswith("mcp-"):
        raise ValueError
    key = (int(context.user_id), conversation[4:])
    with _lock:
        (channel,) = _routes.get(key, ())
    tab = context.tool_settings["shared_mail_session"]
    identity = (tab, ext, hashlib.sha256(data).digest())
    now = time.monotonic()
    deadline = min(now + 60, context.deadline_monotonic or now + 60)
    if deadline <= now or not channel.loop.is_running():
        raise ValueError
    future = asyncio.run_coroutine_threadsafe(
        channel.upload(key, ext, data, context.cancellation_event, deadline, identity), channel.loop
    )
    try:
        return future.result(timeout=deadline - now)
    finally:
        future.cancel()
