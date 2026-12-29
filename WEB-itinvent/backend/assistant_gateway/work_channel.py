"""Narrow server-owned channel on the existing per-user OpenCode helper."""
import asyncio
import base64
import hashlib
import json
import secrets

from . import background_turn, grants, shared_runtime as relay


class Channel:
    def __init__(self, layout, user, claims):
        self.layout, self.user, self.claims = layout, user, claims
        self.key = secrets.token_hex(16)
        self.instance = secrets.token_hex(16)
        self.queue = asyncio.Queue(maxsize=relay.CHANNEL_QUEUE_BOUND)

    async def _send(self, payload):
        self.worker.background_reads[self.key] = payload["requestId"]
        await self.worker.send(self.key, payload)

    async def _receive(self, request):
        while True:
            frame = await self.queue.get()
            if not isinstance(frame, dict):
                raise EOFError
            if frame.get("requestId") == request:
                return frame

    async def __aenter__(self):
        c = self.claims
        if not c.shared_actions or int(self.user.id) != c.user_id:
            raise PermissionError
        # Reproduce only the original signed scope with unchanged jti,
        # session, issue and expiry times. No grant renewal or scope change.
        grant = grants._shared_scoped_grant(c, version=4, scope="shared-actions")
        if grants.verify_assistant_grant(grant) != c:
            raise PermissionError
        self.worker, created = await relay._acquire_worker(
            self.layout, (c.user_id, None), shared_read_only=False, shared_actions=True, session_id=c.session_id)
        if len(self.worker.channels) >= 8:
            raise relay._Refusal("capacity")
        self.worker.channels[self.key] = self.queue
        try:
            if created:
                self.worker.start()
            req = secrets.token_hex(16)
            await self._send({
                "type": "opencode.open", "version": 1, "requestId": req, "instanceId": self.instance,
                "user": {"hubUserId": c.user_id, "hubUsername": self.user.username,
                         "sessionGeneration": c.session_generation},
                "assistantGrant": {"grant": grant, "expiresAt": relay._grant_expiry_iso(c),
                                   "profile": relay._shared_profile()},
            })
            async with asyncio.timeout(relay.BIND_TIMEOUT_SEC):
                while True:
                    frame = await self._receive(req)
                    if frame.get("type") == "opencode.openResult" and frame.get("status") == "bound":
                        return self
                    if frame.get("type") in ("opencode.error", "opencode.openResult"):
                        raise PermissionError
        except BaseException:
            await self.__aexit__()
            raise

    async def __aexit__(self, *exc):
        self.worker.background_reads.pop(self.key, None)
        await relay._release_channel(self.worker, self.key, self.instance, False)

    async def rows(self, session, input_id):
        return await asyncio.wait_for(
            background_turn._rows(self._send, self.queue, self.instance, session, input_id), 12)

    async def wait(self, session, input_id, authorized, observed):
        await background_turn.observe(self.claims.user_id, {session: input_id}, self.instance,
                                      self.queue, self._send, authorized, observed)

    async def _post(self, path, body, file=None):
        req = secrets.token_hex(16)
        await self._send({
            "version": 1, "type": "opencode.apiRequest", "instanceId": self.instance, "requestId": req,
            "method": "POST", "path": path,
            **({"headers": {"content-type": "application/json"},
                "bodyBase64": base64.b64encode(json.dumps(body, ensure_ascii=False).encode()).decode()}
               if body is not None else {}),
        })
        data = bytearray()
        started = False
        while True:
            frame = await self._receive(req)
            kind = frame.get("type")
            if kind == "opencode.responseStart" and not started and 200 <= frame["status"] < 300:
                if file:
                    headers = {k.lower(): v for k, v in frame["headers"].items()}
                    if frame["status"] != 200 or headers.get("content-type") != "application/octet-stream":
                        raise ValueError
                started = True
            elif started and kind == "opencode.responseData":
                data.extend(base64.b64decode(frame["dataBase64"], validate=True))
                if len(data) > (file.size if file else 65536):
                    raise ValueError
            elif started and kind == "opencode.responseEnd" and not frame.get("error"):
                if file and (len(data) != file.size or hashlib.sha256(data).hexdigest() != file.sha256):
                    raise ValueError
                return bytes(data)
            else:
                raise ValueError

    async def interrupt(self, session):
        await asyncio.wait_for(self._post(f"/api/session/{session}/interrupt", None), 8)

    async def prompt(self, session, body):
        await asyncio.wait_for(self._post(f"/api/session/{session}/prompt", body), 15)

    async def export(self, session, message_id, tool_id, file):
        return await asyncio.wait_for(self._post(f"/api/session/{session}/hub-export", {
            "messageId": message_id, "toolId": tool_id, "action": "save",
        }, file), 35)
