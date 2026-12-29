"""Shared OpenCode relay websocket multiplexing tests.

Fully isolated: only a temporary SQLite database, no real helper process. The stdio helper is replaced
by os.pipe pairs the test drives itself, and every auth grant is a fake placeholder
verified through monkeypatched hooks — scope detection is patched per test exactly
because the fixture cannot sign real grants.
"""
from __future__ import annotations

import asyncio
import base64
import io
import json
from contextlib import ExitStack
import os
import queue
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI, WebSocketDisconnect
from fastapi.testclient import TestClient

from backend.assistant_gateway import grants as grants_mod  # noqa: E402
from backend.assistant_gateway import shared_runtime  # noqa: E402
from backend.models.auth import User  # noqa: E402


def _user(user_id: int = 1, username: str = "alice") -> User:
    permissions = ["chat.ai.sandbox"]
    return User(
        id=user_id,
        username=username,
        email=None,
        full_name="Alice",
        role="operator",
        is_active=True,
        permissions=permissions,
        use_custom_permissions=True,
        custom_permissions=permissions,
        auth_source="local",
        telegram_id=None,
        assigned_database=None,
        mailbox_email=None,
        mailbox_login=None,
        mail_profile_mode="manual",
        mail_signature_html=None,
        mail_is_configured=False,
        created_at=None,
        updated_at=None,
        mail_updated_at=None,
    )


class FakeProc:
    """Minimal subprocess stand-in over real os pipes.

    Process death is emulated faithfully because the relay's stdout pump thread
    stays blocked inside the pipe read until the helper end closes: whenever the
    fake exits (stdin closed by _stop_worker, or kill), the test-side write end
    of its stdout closes too, which is exactly the EOF a real exiting process
    produces. Without it the asyncio default executor never reaps the reader
    thread and the test portal cannot stop.
    """

    def __init__(self):
        stdin_r, stdin_w = os.pipe()
        stdout_r, stdout_w = os.pipe()
        self.stdin = os.fdopen(stdin_w, "wb", buffering=0)
        self.stdout = os.fdopen(stdout_r, "rb", buffering=0)
        # Test-side ends: read what the relay wrote, write what the helper would answer.
        self.test_read = os.fdopen(stdin_r, "rb", buffering=0)
        self.test_write = os.fdopen(stdout_w, "wb", buffering=0)
        self.killed = False
        self.returncode = None
        self._stdout_eof = False

    def _emulate_exit_eof(self):
        if not self._stdout_eof:
            self._stdout_eof = True
            try:
                self.test_write.close()
            except Exception:
                pass

    def wait(self, timeout=None):
        deadline = time.time() + (timeout or 0)
        while True:
            if self.killed:
                self._emulate_exit_eof()
                self.returncode = -9
                return self.returncode
            try:
                if self.stdin.closed:
                    self._emulate_exit_eof()
                    self.returncode = 0
                    return self.returncode
            except Exception:
                self._emulate_exit_eof()
                self.returncode = 0
                return self.returncode
            if timeout is not None and time.time() > deadline:
                raise TimeoutError("wait")
            time.sleep(0.01)

    def kill(self):
        self.killed = True
        self._emulate_exit_eof()


class PipeReader:
    """Background line reader so the test thread never blocks on pipe reads."""

    def __init__(self, stream):
        self.lines: queue.Queue[bytes] = queue.Queue()
        self._thread = threading.Thread(target=self._run, args=(stream,), daemon=True)
        self._thread.start()

    def _run(self, stream):
        while True:
            try:
                line = stream.readline()
            except Exception:
                return
            if not line:
                return
            self.lines.put(line)

    def read_json(self, timeout=10):
        line = self.lines.get(timeout=timeout)
        return json.loads(line.decode("utf-8"))


@pytest.fixture
def shared_env(monkeypatch):
    """One fake helper layout, per-test spawn log, and fully fake auth chain."""
    layout = {
        "home": Path("."),
        "origin": "http://127.0.0.1:9999",
        "exe": Path("fake.exe"),
        "runtime": Path("runtime"),
        "manifest": Path("artifact-manifest.json"),
        "history": Path("history"),
    }
    monkeypatch.setattr(shared_runtime, "load_shared_config", lambda: layout)

    spawns: list[tuple[FakeProc, str]] = []

    def fake_spawn(layout_arg, scope):
        proc = FakeProc()
        spawns.append((proc, scope))
        return proc

    monkeypatch.setattr(shared_runtime, "_spawn_helper", fake_spawn)

    state = {
        "user": _user(),
        "session_id": "session-a",
        "read_only": True,
        "revalidate": True,
    }

    async def fake_ws_user(websocket):
        return state["user"]

    monkeypatch.setattr(shared_runtime, "get_current_user_from_websocket", fake_ws_user)
    monkeypatch.setattr(shared_runtime, "extract_websocket_access_token", lambda websocket: "tok")
    monkeypatch.setattr(shared_runtime, "_load_session_id_from_token", lambda token: state["session_id"])

    def fake_claims(session_id):
        return SimpleNamespace(
            session_id=session_id,
            session_generation=7,
            expires_at=time.time() + 600,
            jti="jti-" + session_id,
            is_shared=False,
        )

    def fake_authenticate(grant):
        # Grant format: "grant-<user_id>-<session_id>" so a test can forge mismatching ones.
        if grant == "revoked":
            raise ValueError("revoked")
        parts = grant.split("-", 2)
        user_id = int(parts[1]) if len(parts) > 1 and parts[1].isdigit() else 1
        session_id = parts[2] if len(parts) > 2 else state["session_id"]
        return fake_claims(session_id), SimpleNamespace(id=user_id, permissions=[])

    monkeypatch.setattr(shared_runtime, "_authenticate_message_grant", fake_authenticate)
    monkeypatch.setattr(shared_runtime, "_relay_grant", lambda claims, grant_user: "scoped-derivative")
    monkeypatch.setattr(
        shared_runtime,
        "_grant_scope_pair",
        lambda grant: (state["read_only"], state.get("actions", False) and not state["read_only"]),
    )
    monkeypatch.setattr(shared_runtime, "_shared_profile", lambda: {})
    monkeypatch.setattr(shared_runtime, "_revalidate_session", lambda *a, **k: state["revalidate"])
    monkeypatch.setattr(
        shared_runtime,
        "_revalidate_session_user",
        lambda *a, **k: ({"permissions": list(state.get("revalidate_permissions") or [])} if state["revalidate"] else None),
    )

    for key in list(shared_runtime._workers):
        del shared_runtime._workers[key]

    app = FastAPI()
    app.include_router(shared_runtime.router)
    # The TestClient as a context manager gives every websocket one shared portal —
    # one event loop, exactly like the single-loop production deployment the relay
    # requires. Without it each websocket_connect spawns its own loop and the relay
    # correctly refuses the mismatch.
    with TestClient(app) as client:
        yield SimpleNamespace(client=client, spawns=spawns, state=state, layout=layout)
    for key in list(shared_runtime._workers):
        worker = shared_runtime._workers[key]
        try:
            worker.proc.kill()
        except Exception:
            pass
        del shared_runtime._workers[key]


def _open_message(user_id=1, session_id="session-a", instance="a" * 32, request="openreq1"):
    return json.dumps({
        "type": "opencode.open",
        "version": 1,
        "requestId": request,
        "instanceId": instance,
        "user": {"hubUserId": user_id, "hubUsername": "alice", "sessionGeneration": 7},
        "assistantGrant": {"grant": "grant-%d-%s" % (user_id, session_id), "expiresAt": "x", "profile": {}},
    })


def _connect(env):
    return env.client.websocket_connect("/shared/ws", headers={"origin": "http://127.0.0.1:9999"})


def _wait_spawn(env, timeout=10):
    """send_text returning only means the frame reached the server socket; the spawn
    happens on the server task afterwards, so tests must wait for it explicitly."""
    deadline = time.time() + timeout
    while not env.spawns and time.time() < deadline:
        time.sleep(0.02)
    assert env.spawns, "helper was not spawned"


def _write_helper_frame(proc, channel, message):
    proc.test_write.write(json.dumps({"channel": channel, "message": message}).encode() + b"\n")
    proc.test_write.flush()


def test_ten_users_share_pool_and_release_capacity(shared_env):
    def attach(stack, uid):
        shared_env.state["user"] = _user(uid)
        ws = stack.enter_context(_connect(shared_env))
        expected = len(shared_env.spawns) + 1
        ws.send_text(_open_message(user_id=uid))
        deadline = time.monotonic() + 5
        while len(shared_env.spawns) < expected and time.monotonic() < deadline:
            time.sleep(0.01)
        assert len(shared_env.spawns) == expected
        proc = shared_env.spawns[-1][0]
        opening = PipeReader(proc.test_read).read_json()
        _write_helper_frame(
            proc,
            opening["channel"],
            {
                "type": "opencode.openResult",
                "version": 1,
                "requestId": "openreq1",
                "status": "bound",
                "workingDirectory": None,
            },
        )
        assert json.loads(ws.receive_text())["status"] == "bound"

    with ExitStack() as active:
        for uid in range(1, 10):
            attach(active, uid)
        with ExitStack() as last:
            attach(last, 10)
            shared_env.state["user"] = _user(11)
            with _connect(shared_env) as ws:
                ws.send_text(_open_message(user_id=11))
                with pytest.raises(WebSocketDisconnect) as refused:
                    ws.receive_text()
                assert (refused.value.code, refused.value.reason) == (1013, "capacity")
            assert len(shared_env.spawns) == 10
        deadline = time.monotonic() + 5
        while (10, None) in shared_runtime._workers and time.monotonic() < deadline:
            time.sleep(0.01)
        attach(active, 11)


def test_shared_same_session_concurrent_sockets_independent_channels(shared_env):
    """Two sockets of one session bind twice, get distinct server channels and
    identical native instance ids never cross-reply."""
    with _connect(shared_env) as ws1:
        ws1.send_text(_open_message(instance="b" * 32, request="o1"))
        _wait_spawn(shared_env)
        proc, scope = shared_env.spawns[0][0], shared_env.spawns[0][1]
        assert scope == "shared-read"
        reader = PipeReader(proc.test_read)
        first = reader.read_json()
        # The second socket attaches only after the first is registered: no spawn race,
        # deterministic single worker. Both channels then live concurrently.
        with _connect(shared_env) as ws2:
            ws2.send_text(_open_message(instance="b" * 32, request="o2"))
            second = reader.read_json()
            channel1, channel2 = first["channel"], second["channel"]
            assert channel1 != channel2
            assert len(channel1) == 32 and all(c in "0123456789abcdef" for c in channel1)
            assert first["message"]["type"] == "opencode.open"
            assert second["message"]["type"] == "opencode.open"
            assert len(shared_env.spawns) == 1
            # Replies are routed exclusively to the originating channel.
            _write_helper_frame(proc, channel1, {
                "type": "opencode.openResult", "version": 1, "requestId": "o1", "status": "bound", "workingDirectory": None,
            })
            _write_helper_frame(proc, channel2, {
                "type": "opencode.openResult", "version": 1, "requestId": "o2", "status": "bound", "workingDirectory": None,
            })
            got1 = json.loads(ws1.receive_text())
            got2 = json.loads(ws2.receive_text())
            assert got1["type"] == "opencode.openResult" and got1["requestId"] == "o1"
            assert got2["type"] == "opencode.openResult" and got2["requestId"] == "o2"


def test_shared_expired_socket_closes_1000_after_revalidation(shared_env, monkeypatch):
    """Real revalidate loop: once the captured access token stops validating the
    relay itself closes the socket 1000 — cookies refreshed elsewhere never help."""
    monkeypatch.setattr(shared_runtime, "REVALIDATE_INTERVAL_SEC", 0.05)
    expired = {"on": False}
    calls = []

    def fake_revalidate(token, user_id, session_id, grant_jti, grant_expires_at):
        calls.append((token, user_id, session_id))
        return not expired["on"]

    monkeypatch.setattr(shared_runtime, "_revalidate_session", fake_revalidate)
    with _connect(shared_env) as ws:
        ws.send_text(_open_message(instance="d" * 32, request="o1"))
        _wait_spawn(shared_env)
        proc = shared_env.spawns[0][0]
        reader = PipeReader(proc.test_read)
        first = reader.read_json()
        _write_helper_frame(proc, first["channel"], {
            "type": "opencode.openResult", "version": 1, "requestId": "o1", "status": "bound", "workingDirectory": None,
        })
        got = json.loads(ws.receive_text())
        assert got["type"] == "opencode.openResult" and got["requestId"] == "o1"
        # The bind completed on a still-valid token; only now does access lapse.
        expired["on"] = True
        with pytest.raises(WebSocketDisconnect) as excinfo:
            ws.receive_text()
        assert excinfo.value.code == 1000
    assert calls, "revalidation never ran"
    assert all(call == ("tok", 1, "session-a") for call in calls)


def test_shared_close_one_channel_keeps_peer(shared_env):
    with _connect(shared_env) as ws1:
        ws1.send_text(_open_message(instance="c" * 32, request="o1"))
        _wait_spawn(shared_env)
        proc = shared_env.spawns[0][0]
        reader = PipeReader(proc.test_read)
        first = reader.read_json()
        with _connect(shared_env) as ws2:
            ws2.send_text(_open_message(instance="c" * 32, request="o2"))
            second = reader.read_json()
            ws1.close()
            # Closing the first socket writes a best-effort revoke for its own channel only.
            revoke = reader.read_json()
            assert revoke["channel"] in (first["channel"], second["channel"])
            assert revoke["message"]["type"] == "opencode.revoke"
            peer_channel = second["channel"] if revoke["channel"] == first["channel"] else first["channel"]
            _write_helper_frame(proc, peer_channel, {
                "type": "opencode.openResult", "version": 1, "requestId": "o2", "status": "bound", "workingDirectory": None,
            })
            got = json.loads(ws2.receive_text())
            assert got["requestId"] == "o2"
            # The peer's worker survives: no second spawn, process not stopped.
            assert len(shared_env.spawns) == 1
            assert not proc.stdin.closed


def test_shared_last_detach_stops_worker_and_cleans_registry(shared_env):
    with _connect(shared_env) as ws1:
        ws1.send_text(_open_message(instance="d" * 32, request="o1"))
        _wait_spawn(shared_env)
        proc = shared_env.spawns[0][0]
        reader = PipeReader(proc.test_read)
        reader.read_json()
    deadline = time.time() + 10
    while shared_runtime._workers and time.time() < deadline:
        time.sleep(0.05)
    assert not shared_runtime._workers, "worker must leave the registry after the last detach"
    assert proc.stdin.closed or proc.killed


def test_shared_wrong_origin_denied(shared_env):
    with pytest.raises(WebSocketDisconnect):
        with shared_env.client.websocket_connect("/shared/ws", headers={"origin": "https://evil.example"}) as ws:
            ws.send_text(_open_message())
    assert not shared_env.spawns


def test_shared_forged_user_or_session_denied(shared_env):
    # Grant belongs to another user: validate_open_message must reject before any spawn.
    with _connect(shared_env) as ws:
        ws.send_text(_open_message(user_id=2, request="o1"))
        with pytest.raises(WebSocketDisconnect):
            ws.receive_text()
    assert not shared_env.spawns
    # Grant session does not match the authenticated websocket session.
    with _connect(shared_env) as ws:
        message = json.loads(_open_message(request="o2"))
        message["assistantGrant"]["grant"] = "grant-1-other-session"
        ws.send_text(json.dumps(message))
        with pytest.raises(WebSocketDisconnect):
            ws.receive_text()
    assert not shared_env.spawns


def test_shared_nonhex_instance_denied(shared_env):
    with _connect(shared_env) as ws:
        message = json.loads(_open_message(request="o1"))
        message["instanceId"] = "not-hex-instance"
        ws.send_text(json.dumps(message))
        with pytest.raises(WebSocketDisconnect):
            ws.receive_text()
    assert not shared_env.spawns


def test_shared_different_session_read_only_joins_same_worker(shared_env):
    """Same verified user, second browser login: allowed only in the read-only scope."""
    with _connect(shared_env) as ws1:
        ws1.send_text(_open_message(instance="e" * 32, request="o1"))
        _wait_spawn(shared_env)
        proc = shared_env.spawns[0][0]
        reader = PipeReader(proc.test_read)
        reader.read_json()
        # The second socket authenticates a different session of the same user.
        shared_env.state["session_id"] = "session-b"
        with _connect(shared_env) as ws2:
            ws2.send_text(_open_message(session_id="session-b", instance="f" * 32, request="o2"))
            second = reader.read_json()
            assert second["message"]["type"] == "opencode.open"
            assert len(shared_env.spawns) == 1, "read-only sessions of one user share the single runtime"


def test_shared_different_session_drafts_refused(shared_env):
    shared_env.state["read_only"] = False
    with _connect(shared_env) as ws1:
        ws1.send_text(_open_message(instance="1" * 32, request="o1"))
        _wait_spawn(shared_env)
        assert shared_env.spawns[0][1] == "shared-drafts"
        reader = PipeReader(shared_env.spawns[0][0].test_read)
        reader.read_json()
        shared_env.state["session_id"] = "session-b"
        with pytest.raises(WebSocketDisconnect):
            with _connect(shared_env) as ws2:
                ws2.send_text(_open_message(session_id="session-b", instance="2" * 32, request="o2"))
                ws2.receive_text()
        assert len(shared_env.spawns) == 1


def test_shared_mixed_scope_refused(shared_env):
    """A read-only runtime and a drafts runtime of one user never coexist."""
    with _connect(shared_env) as ws1:
        ws1.send_text(_open_message(instance="3" * 32, request="o1"))
        _wait_spawn(shared_env)
        reader = PipeReader(shared_env.spawns[0][0].test_read)
        reader.read_json()
        # A second login whose scope differs must be refused on attach.
        shared_env.state["session_id"] = "session-b"
        shared_env.state["read_only"] = False
        with pytest.raises(WebSocketDisconnect):
            with _connect(shared_env) as ws2:
                ws2.send_text(_open_message(session_id="session-b", instance="4" * 32, request="o2"))
                ws2.receive_text()
        assert len(shared_env.spawns) == 1


def test_shared_revoked_grant_no_attach(shared_env):
    with _connect(shared_env) as ws:
        message = json.loads(_open_message(request="o1"))
        message["assistantGrant"]["grant"] = "revoked"
        ws.send_text(json.dumps(message))
        with pytest.raises(WebSocketDisconnect):
            ws.receive_text()
    assert not shared_env.spawns


def test_shared_forged_generation_denied(shared_env):
    """The offered user block must be the exact server-verified identity tuple."""
    with _connect(shared_env) as ws:
        message = json.loads(_open_message(request="o1"))
        message["user"]["sessionGeneration"] = 999
        ws.send_text(json.dumps(message))
        with pytest.raises(WebSocketDisconnect):
            ws.receive_text()
    assert not shared_env.spawns


def test_shared_cross_session_write_revalidates(shared_env, monkeypatch):
    """A write POST from the non-owner session is revalidated before forwarding."""
    revalidate_calls = []

    def counting(*a, **k):
        revalidate_calls.append(1)
        return True

    monkeypatch.setattr(shared_runtime, "_revalidate_session", counting)
    with _connect(shared_env) as ws1:
        ws1.send_text(_open_message(instance="5" * 32, request="o1"))
        _wait_spawn(shared_env)
        reader = PipeReader(shared_env.spawns[0][0].test_read)
        reader.read_json()
        shared_env.state["session_id"] = "session-b"
        with _connect(shared_env) as ws2:
            ws2.send_text(_open_message(session_id="session-b", instance="6" * 32, request="o2"))
            second = reader.read_json()
            baseline = len(revalidate_calls)
            ws2.send_text(json.dumps({
                "type": "opencode.apiRequest", "version": 1, "requestId": "w1",
                "instanceId": "6" * 32, "method": "POST", "path": "/api/session",
            }))
            written = reader.read_json()
            assert written["channel"] == second["channel"]
            assert written["message"]["method"] == "POST"
            assert len(revalidate_calls) > baseline, "cross-session write must revalidate first"


def test_shared_large_prompt_passes_intact_but_session_create_keeps_old_limit(shared_env):
    with _connect(shared_env) as ws:
        ws.send_text(_open_message(instance="7" * 32, request="o1"))
        _wait_spawn(shared_env)
        proc = shared_env.spawns[0][0]
        reader = PipeReader(io.BufferedReader(proc.test_read, buffer_size=65536))
        opened = reader.read_json()
        _write_helper_frame(proc, opened["channel"], {
            "type": "opencode.openResult", "version": 1, "requestId": "o1", "status": "bound", "workingDirectory": None,
        })
        assert json.loads(ws.receive_text())["status"] == "bound"
        text = "Я" * 65536
        body = json.dumps({"text": text, "metadata": {"displayText": text}}, ensure_ascii=False).encode("utf-8")
        request = {
            "type": "opencode.apiRequest", "version": 1, "requestId": "w1", "instanceId": "7" * 32,
            "method": "POST", "path": "/api/session/ses_" + "x" * 26 + "/prompt",
            "bodyBase64": base64.b64encode(body).decode("ascii"),
        }
        ws.send_text(json.dumps(request))
        envelope = reader.read_json()
        assert envelope["channel"] == opened["channel"]
        assert base64.b64decode(envelope["message"]["bodyBase64"]) == body
        ws.send_text(json.dumps({**request, "requestId": "w2", "path": "/api/session"}))
        with pytest.raises(WebSocketDisconnect):
            ws.receive_text()


def test_shared_host_actions_never_forwarded(shared_env):
    with _connect(shared_env) as ws1:
        ws1.send_text(_open_message(instance="7" * 32, request="o1"))
        _wait_spawn(shared_env)
        proc = shared_env.spawns[0][0]
        reader = PipeReader(proc.test_read)
        reader.read_json()
        ws1.send_text(json.dumps({
            "type": "opencode.apiRequest", "version": 1, "requestId": "bad1",
            "instanceId": "7" * 32, "method": "POST", "path": "/api/session/s1/hub-document",
        }))
        # The invalid followup kills the socket before anything is written to the helper.
        with pytest.raises(WebSocketDisconnect):
            ws1.receive_text()



class _BlockingStream:
    """File-like wrapper holding every write behind a gate until the test releases it."""

    def __init__(self, inner, gate):
        self.inner = inner
        self.gate = gate

    def write(self, data):
        self.gate.wait(timeout=15)
        return self.inner.write(data)

    def flush(self):
        return self.inner.flush()

    def close(self):
        return self.inner.close()

    @property
    def closed(self):
        return self.inner.closed


def _open_result(channel, request):
    return {
        "type": "opencode.openResult",
        "version": 1,
        "requestId": request,
        "status": "bound",
        "workingDirectory": None,
    }


def test_simultaneous_cold_attach_spawns_one_worker(shared_env, monkeypatch):
    """Two same-user cold attaches racing a slow spawn share exactly one helper process."""
    release = threading.Event()

    def slow_spawn(layout_arg, scope):
        release.wait(timeout=15)
        proc = FakeProc()
        shared_env.spawns.append((proc, scope))
        return proc

    monkeypatch.setattr(shared_runtime, "_spawn_helper", slow_spawn)
    try:
        with _connect(shared_env) as ws1:
            ws1.send_text(_open_message(instance="c" * 32, request="cold-1"))
            time.sleep(0.5)  # let the first socket reach the delayed spawn
            with _connect(shared_env) as ws2:
                ws2.send_text(_open_message(instance="c" * 32, request="cold-2"))
                time.sleep(0.3)
                # Still zero completed spawns and never more than one in flight.
                assert len(shared_env.spawns) == 0
                release.set()
                _wait_spawn(shared_env)
                assert len(shared_env.spawns) == 1
                proc = shared_env.spawns[0][0]
                reader = PipeReader(proc.test_read)
                first = reader.read_json()
                second = reader.read_json()
                by_request = {
                    first["message"]["requestId"]: first["channel"],
                    second["message"]["requestId"]: second["channel"],
                }
                assert set(by_request) == {"cold-1", "cold-2"}
                assert by_request["cold-1"] != by_request["cold-2"]
                _write_helper_frame(proc, by_request["cold-1"], _open_result(by_request["cold-1"], "cold-1"))
                _write_helper_frame(proc, by_request["cold-2"], _open_result(by_request["cold-2"], "cold-2"))
                got1 = json.loads(ws1.receive_text())
                got2 = json.loads(ws2.receive_text())
                # Each socket received its own open result, never the peer's.
                assert got1["type"] == "opencode.openResult" and got1["requestId"] == "cold-1"
                assert got2["type"] == "opencode.openResult" and got2["requestId"] == "cold-2"
    finally:
        release.set()


def test_blocked_pipe_write_disconnect_releases_cleanly(shared_env):
    """A socket disconnecting while a pipe write is blocked must not drop the write
    lock, hang teardown, or leave the worker registered."""
    with _connect(shared_env) as ws1:
        ws1.send_text(_open_message(instance="d" * 32, request="bw-open"))
        _wait_spawn(shared_env)
        proc = shared_env.spawns[0][0]
        reader = PipeReader(proc.test_read)
        first = reader.read_json()
        channel = first["channel"]
        _write_helper_frame(proc, channel, _open_result(channel, "bw-open"))
        assert json.loads(ws1.receive_text())["type"] == "opencode.openResult"

        gate = threading.Event()
        proc.stdin = _BlockingStream(proc.stdin, gate)
        ws1.send_text(json.dumps({
            "type": "opencode.apiRequest", "version": 1, "requestId": "blocked-1",
            "instanceId": "d" * 32, "method": "GET", "path": "/api/session",
        }))
        time.sleep(0.4)  # the write thread is now parked inside the gate
    # Socket closed while the write was blocked; release the write afterwards.
    gate.set()
    deadline = time.time() + 10
    while shared_runtime._workers and time.time() < deadline:
        time.sleep(0.05)
    assert not shared_runtime._workers, "worker stayed registered after blocked-write disconnect"


def test_mixed_scope_rotation_detaches_without_mixing(shared_env):
    """A grant rotation flipping the worker scope kills the channel before any write."""
    with _connect(shared_env) as ws1:
        ws1.send_text(_open_message(instance="e" * 32, request="rot-open"))
        _wait_spawn(shared_env)
        proc = shared_env.spawns[0][0]
        reader = PipeReader(proc.test_read)
        first = reader.read_json()
        channel = first["channel"]
        _write_helper_frame(proc, channel, _open_result(channel, "rot-open"))
        assert json.loads(ws1.receive_text())["type"] == "opencode.openResult"
        # The worker was spawned read-only; a rotation into the drafts scope is refused.
        shared_env.state["read_only"] = False
        ws1.send_text(json.dumps({
            "type": "opencode.grant", "version": 1, "requestId": "rot-1",
            "instanceId": "e" * 32, "grant": "grant-1-session-a",
        }))
        with pytest.raises(WebSocketDisconnect):
            ws1.receive_text()
        # The rotation must never have been written to the helper; the only followup
        # frame allowed is the teardown's best-effort revoke for the dying channel.
        time.sleep(0.5)
        leaked = []
        while not reader.lines.empty():
            leaked.append(json.loads(reader.lines.get_nowait().decode("utf-8")))
        types = [frame["message"]["type"] for frame in leaked]
        assert "opencode.grant" not in types, "mixed-scope rotation leaked into the helper"
        assert all(t == "opencode.revoke" for t in types), types


def _api(request, instance, method="POST", path="/api/session"):
    return json.dumps({
        "type": "opencode.apiRequest", "version": 1, "requestId": request,
        "instanceId": instance, "method": method, "path": path,
    })


def _assert_no_replay_on_pipe(reader, request_id, seconds=2.0):
    """Only lifecycle revokes may appear after a forced disconnect — never the replayed write."""
    deadline = time.time() + seconds
    while time.time() < deadline:
        try:
            frame = reader.read_json(timeout=max(0.1, deadline - time.time()))
        except queue.Empty:
            break
        message = frame.get("message", {})
        if message.get("type") in ("opencode.revoke", "opencode.close"):
            continue
        assert message.get("requestId") != request_id, (
            "replayed request id reached the helper: %r" % (frame,)
        )


def _read_open_frame(reader, timeout=10):
    """Next open frame on the helper pipe, skipping interleaved lifecycle revokes."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        frame = reader.read_json(timeout=max(0.1, deadline - time.time()))
        if frame.get("message", {}).get("type") == "opencode.open":
            return frame
    raise AssertionError("no open frame arrived on the helper pipe")


def _read_api_frame(reader, request_id, timeout=10):
    """Next apiRequest frame with the given id, skipping interleaved lifecycle revokes."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        frame = reader.read_json(timeout=max(0.1, deadline - time.time()))
        message = frame.get("message", {})
        if message.get("type") == "opencode.apiRequest" and message.get("requestId") == request_id:
            return frame
    raise AssertionError("api frame %r never arrived on the helper pipe" % request_id)


def test_request_id_replay_rejected_before_write(shared_env):
    """An exact repeated request id on one socket never reaches the helper again."""
    with _connect(shared_env) as ws1:
        ws1.send_text(_open_message(instance="a" * 32, request="rep-open"))
        _wait_spawn(shared_env)
        proc = shared_env.spawns[0][0]
        reader = PipeReader(proc.test_read)
        reader.read_json()
        ws1.send_text(_api("p1", "a" * 32))
        first = reader.read_json()
        assert first["message"]["requestId"] == "p1"
        ws1.send_text(_api("p1", "a" * 32))
        # The repeat kills the socket before the write: the replayed POST never reaches
        # the pipe again — only the teardown revoke legitimately does.
        with pytest.raises(WebSocketDisconnect):
            ws1.receive_text()
        _assert_no_replay_on_pipe(reader, "p1")


def test_request_id_reuse_of_open_id_rejected(shared_env):
    """The open request id counts towards the per-socket uniqueness budget."""
    with _connect(shared_env) as ws1:
        ws1.send_text(_open_message(instance="a" * 32, request="open-id-1"))
        _wait_spawn(shared_env)
        proc = shared_env.spawns[0][0]
        reader = PipeReader(proc.test_read)
        reader.read_json()
        ws1.send_text(_api("open-id-1", "a" * 32))
        with pytest.raises(WebSocketDisconnect):
            ws1.receive_text()
        _assert_no_replay_on_pipe(reader, "open-id-1")


def test_request_ids_independent_per_channel_and_rejoin(shared_env):
    """The same ids on a peer channel are fine, and a rejoined socket starts fresh."""
    with _connect(shared_env) as ws1:
        ws1.send_text(_open_message(instance="a" * 32, request="same-open"))
        _wait_spawn(shared_env)
        proc = shared_env.spawns[0][0]
        reader = PipeReader(proc.test_read)
        reader.read_json()
        with _connect(shared_env) as ws2:
            # Identical open id and followup id on the peer: independent per-socket budgets.
            ws2.send_text(_open_message(instance="b" * 32, request="same-open"))
            second = reader.read_json()
            assert second["message"]["requestId"] == "same-open"
            ws1.send_text(_api("shared-id", "a" * 32))
            ws2.send_text(_api("shared-id", "b" * 32))
            got = {_read_api_frame(reader, "shared-id")["channel"] for _ in range(2)}
            assert len(got) == 2, "both channels forwarded their own same-named request"
        # ws2 disconnected while ws1 lives; a fresh socket may reuse every id again.
        with _connect(shared_env) as ws3:
            ws3.send_text(_open_message(instance="c" * 32, request="same-open"))
            third = _read_open_frame(reader)
            assert third["message"]["requestId"] == "same-open"
            ws3.send_text(_api("shared-id", "c" * 32))
            written = _read_api_frame(reader, "shared-id")
            assert written["message"]["requestId"] == "shared-id"
        # Peer ws1 is still fully operational after both detach cycles.
        ws1.send_text(_api("still-alive", "a" * 32))
        assert _read_api_frame(reader, "still-alive")["message"]["requestId"] == "still-alive"


def test_peer_cancel_targets_only_calling_channel(shared_env):
    """A cancel is forwarded exclusively on the channel it arrived from."""
    with _connect(shared_env) as ws1:
        ws1.send_text(_open_message(instance="a" * 32, request="c-open1"))
        _wait_spawn(shared_env)
        proc = shared_env.spawns[0][0]
        reader = PipeReader(proc.test_read)
        first = reader.read_json()
        with _connect(shared_env) as ws2:
            ws2.send_text(_open_message(instance="b" * 32, request="c-open2"))
            second = reader.read_json()
            ws2.send_text(json.dumps({
                "type": "opencode.cancel", "version": 1, "requestId": "cancel-1",
                "instanceId": "b" * 32, "targetRequestId": "some-target",
            }))
            written = reader.read_json()
            assert written["channel"] == second["channel"]
            assert written["channel"] != first["channel"]
            assert written["message"]["type"] == "opencode.cancel"
            assert written["message"]["targetRequestId"] == "some-target"


def test_grant_rotation_mismatched_generation_rejected(shared_env, monkeypatch):
    """A rotation carrying a different session generation kills the socket pre-write."""
    original = shared_runtime._authenticate_message_grant
    calls = []

    def rotated(grant):
        claims, user = original(grant)
        calls.append(grant)
        # Only the rotation (never the open validation itself) carries the foreign
        # generation — otherwise the open would be rejected for an unrelated reason.
        if grant == "grant-1-session-a" and len(calls) > 1:
            claims = SimpleNamespace(**{**vars(claims), "session_generation": 99})
        return claims, user

    monkeypatch.setattr(shared_runtime, "_authenticate_message_grant", rotated)
    with _connect(shared_env) as ws1:
        ws1.send_text(_open_message(instance="a" * 32, request="gen-open"))
        _wait_spawn(shared_env)
        proc = shared_env.spawns[0][0]
        reader = PipeReader(proc.test_read)
        first = reader.read_json()
        channel = first["channel"]
        _write_helper_frame(proc, channel, _open_result(channel, "gen-open"))
        assert json.loads(ws1.receive_text())["type"] == "opencode.openResult"
        ws1.send_text(json.dumps({
            "type": "opencode.grant", "version": 1, "requestId": "gen-rot",
            "instanceId": "a" * 32, "grant": "grant-1-session-a",
        }))
        with pytest.raises(WebSocketDisconnect):
            ws1.receive_text()
        _assert_no_replay_on_pipe(reader, "gen-rot")


def test_slow_channel_overflow_sentinel_revoke_peer_ordered(shared_env):
    """Worker-level overflow contract: terminal sentinel for the slow channel, the
    teardown revoke is still writable for it, and the peer keeps ordered frames."""

    async def scenario():
        proc = FakeProc()
        loop = asyncio.get_running_loop()
        worker = shared_runtime._Worker(
            proc, (1, None), shared_read_only=True, session_id="s", loop=loop
        )
        slow, peer = "a" * 32, "b" * 32
        q_slow = asyncio.Queue(maxsize=shared_runtime.CHANNEL_QUEUE_BOUND)
        q_peer = asyncio.Queue(maxsize=shared_runtime.CHANNEL_QUEUE_BOUND)
        worker.channels[slow] = q_slow
        worker.channels[peer] = q_peer
        worker.start()
        pipe = PipeReader(proc.test_read)
        try:
            # Nobody drains q_slow: fill it past capacity straight from the helper pipe.
            # The writes run off the event loop: a blocking pipe write inside the loop
            # thread would deadlock against the pump that is supposed to drain it.
            def fill_pipe():
                for i in range(shared_runtime.CHANNEL_QUEUE_BOUND + 5):
                    _write_helper_frame(proc, slow, {"type": "fill", "i": i})

            await asyncio.to_thread(fill_pipe)
            deadline = time.time() + 10
            while slow not in worker.overflowed and time.time() < deadline:
                await asyncio.sleep(0.02)
            assert slow in worker.overflowed, "slow channel was never overflow-marked"
            # The backlog was dropped in favour of exactly the terminal sentinel.
            item = q_slow.get_nowait()
            assert item is shared_runtime._SENTINEL
            assert q_slow.empty()
            # A non-revoke write for the overflowed channel is refused...
            with pytest.raises(shared_runtime.WorkerGone):
                await worker.send(slow, {"type": "opencode.apiRequest", "requestId": "x"})
            # ...but the owner-teardown revoke still reaches the helper lease.
            await worker.send(slow, shared_runtime._revoke_message("a" * 32))
            written = pipe.read_json()
            assert written["channel"] == slow
            assert written["message"]["type"] == "opencode.revoke"
            # The peer channel keeps receiving frames in exact order throughout.
            for i in range(4):
                _write_helper_frame(proc, peer, {"type": "peer", "i": i})
            for i in range(4):
                item = await asyncio.wait_for(q_peer.get(), 5)
                assert item == {"type": "peer", "i": i}
        finally:
            try:
                proc.stdin.close()
            except Exception:
                pass
            worker.fail_all()
            if worker.pump_task is not None:
                worker.pump_task.cancel()
                try:
                    await worker.pump_task
                except BaseException:
                    pass

    asyncio.run(scenario())


# ---------------------------------------------------------------------------
# v4 shared-actions scope
# ---------------------------------------------------------------------------

ACTIONS_TRIPLET = ["chat.read", "chat.ai.use", "chat.ai.sandbox"]


def _actions_env(shared_env, monkeypatch):
    """Arrange the fixture so the scope discriminator reports the v4 actions scope."""
    shared_env.state["read_only"] = False
    shared_env.state["actions"] = True
    shared_env.state["revalidate_permissions"] = list(ACTIONS_TRIPLET)
    monkeypatch.setenv("HUB_SHARED_OPENCODE_ACTIONS", "1")


def _reply(request, instance, session="ses_" + "s" * 26, permission="per_" + "p" * 26,
           action="websearch", decision="once", target="https://example.org/", extra=None):
    message = {
        "type": "opencode.permissionReply", "version": 1, "requestId": request,
        "instanceId": instance, "sessionId": session, "permissionRequestId": permission,
        "action": action, "target": target, "decision": decision,
    }
    if extra:
        message.update(extra)
    return json.dumps(message)


def test_actions_scope_spawns_actions_helper_and_joins_cross_session(shared_env, monkeypatch):
    """Two concurrent logins of one employee share a single actions-scoped helper."""
    _actions_env(shared_env, monkeypatch)
    with _connect(shared_env) as ws1:
        ws1.send_text(_open_message(instance="a" * 32, request="act-o1"))
        _wait_spawn(shared_env)
        assert shared_env.spawns[0][1] == "shared-actions", shared_env.spawns[0][1]
        reader = PipeReader(shared_env.spawns[0][0].test_read)
        reader.read_json()
        shared_env.state["session_id"] = "session-b"
        with _connect(shared_env) as ws2:
            ws2.send_text(_open_message(session_id="session-b", instance="b" * 32, request="act-o2"))
            second = reader.read_json()
            assert second["message"]["type"] == "opencode.open"
            assert len(shared_env.spawns) == 1, "actions sessions of one user share the single runtime"


def test_actions_and_read_only_crossover_refused(shared_env, monkeypatch):
    """A v2 worker and a v4 grant of one user never coexist (same owner key)."""
    _actions_env(shared_env, monkeypatch)
    shared_env.state["actions"] = False
    shared_env.state["read_only"] = True
    with _connect(shared_env) as ws1:
        ws1.send_text(_open_message(instance="c" * 32, request="x-o1"))
        _wait_spawn(shared_env)
        assert shared_env.spawns[0][1] == "shared-read"
        reader = PipeReader(shared_env.spawns[0][0].test_read)
        reader.read_json()
        shared_env.state["session_id"] = "session-b"
        shared_env.state["read_only"] = False
        shared_env.state["actions"] = True
        with pytest.raises(WebSocketDisconnect):
            with _connect(shared_env) as ws2:
                ws2.send_text(_open_message(session_id="session-b", instance="d" * 32, request="x-o2"))
                ws2.receive_text()
        assert len(shared_env.spawns) == 1


def test_drafts_worker_rejects_actions_attach(shared_env, monkeypatch):
    """A v3 drafts worker never accepts a v4 actions attach of the same user."""
    _actions_env(shared_env, monkeypatch)
    shared_env.state["actions"] = False
    with _connect(shared_env) as ws1:
        ws1.send_text(_open_message(instance="e" * 32, request="x3-o1"))
        _wait_spawn(shared_env)
        assert shared_env.spawns[0][1] == "shared-drafts"
        reader = PipeReader(shared_env.spawns[0][0].test_read)
        reader.read_json()
        shared_env.state["session_id"] = "session-b"
        shared_env.state["actions"] = True
        with pytest.raises(WebSocketDisconnect):
            with _connect(shared_env) as ws2:
                ws2.send_text(_open_message(session_id="session-b", instance="f" * 32, request="x3-o2"))
                ws2.receive_text()


def test_actions_worker_rejects_drafts_attach(shared_env, monkeypatch):
    """The reverse order is refused identically: actions worker, drafts attach."""
    _actions_env(shared_env, monkeypatch)
    with _connect(shared_env) as ws1:
        ws1.send_text(_open_message(instance="1" * 32, request="x4-o1"))
        _wait_spawn(shared_env)
        assert shared_env.spawns[0][1] == "shared-actions"
        reader = PipeReader(shared_env.spawns[0][0].test_read)
        reader.read_json()
        shared_env.state["session_id"] = "session-b"
        shared_env.state["actions"] = False
        with pytest.raises(WebSocketDisconnect):
            with _connect(shared_env) as ws2:
                ws2.send_text(_open_message(session_id="session-b", instance="2" * 32, request="x4-o2"))
                ws2.receive_text()


def test_permission_reply_denied_outside_actions_scope(shared_env):
    """Consent replies never reach a read-only or drafts helper: socket dies first."""
    with _connect(shared_env) as ws1:
        ws1.send_text(_open_message(instance="a" * 32, request="pr-o1"))
        _wait_spawn(shared_env)
        reader = PipeReader(shared_env.spawns[0][0].test_read)
        reader.read_json()
        ws1.send_text(_reply("pr-1", "a" * 32))
        with pytest.raises(WebSocketDisconnect):
            ws1.receive_text()
        _assert_no_replay_on_pipe(reader, "pr-1")


def test_permission_reply_forwarded_rebuilt_on_actions_scope(shared_env, monkeypatch):
    """On the actions scope a closed-shape consent reply is revalidated, rebuilt
    server-side and forwarded exactly once."""
    _actions_env(shared_env, monkeypatch)
    counted = []

    def counting(*a, **k):
        counted.append(1)
        return {"permissions": list(ACTIONS_TRIPLET) + ["chat.ai.websearch", "chat.ai.webfetch"]}

    monkeypatch.setattr(shared_runtime, "_revalidate_session_user", counting)
    with _connect(shared_env) as ws1:
        ws1.send_text(_open_message(instance="b" * 32, request="pr-o2"))
        _wait_spawn(shared_env)
        reader = PipeReader(shared_env.spawns[0][0].test_read)
        first = reader.read_json()
        channel = first["channel"]
        # An approving once-consent requires the exact current web right.
        ws1.send_text(_reply("pr-2", "b" * 32))
        frame = reader.read_json()
        message = frame["message"]
        assert frame["channel"] == channel
        assert message["type"] == "opencode.permissionReply"
        assert message["requestId"] == "pr-2"
        assert set(message) == {
            "type", "version", "requestId", "instanceId", "sessionId",
            "permissionRequestId", "action", "target", "decision",
        }
        assert counted, "consent reply without a fresh revalidation must never forward"


def test_permission_reply_once_requires_current_web_right(shared_env, monkeypatch):
    """A once-approval without the matching revalidated web right never forwards;
    the reject decision stays forwardable because refusal is never a privilege."""
    _actions_env(shared_env, monkeypatch)
    with _connect(shared_env) as ws1:
        ws1.send_text(_open_message(instance="b" * 32, request="pw-o1"))
        _wait_spawn(shared_env)
        reader = PipeReader(shared_env.spawns[0][0].test_read)
        reader.read_json()
        # Triplet intact for the gate but no chat.ai.websearch: approval dies here.
        ws1.send_text(_reply("pw-1", "b" * 32, action="websearch", decision="once"))
        with pytest.raises(WebSocketDisconnect):
            ws1.receive_text()
        _assert_no_replay_on_pipe(reader, "pw-1")


def test_permission_reply_once_with_web_right_forwards(shared_env, monkeypatch):
    """The synthetic approved case: gate triplet plus the exact websearch right."""
    _actions_env(shared_env, monkeypatch)
    shared_env.state["revalidate_permissions"] = list(ACTIONS_TRIPLET) + ["chat.ai.websearch", "chat.ai.webfetch"]
    with _connect(shared_env) as ws1:
        ws1.send_text(_open_message(instance="b" * 32, request="pw-o2"))
        _wait_spawn(shared_env)
        reader = PipeReader(shared_env.spawns[0][0].test_read)
        reader.read_json()
        ws1.send_text(_reply("pw-2", "b" * 32, action="websearch", decision="once"))
        frame = reader.read_json()
        assert frame["message"]["type"] == "opencode.permissionReply"
        assert frame["message"]["requestId"] == "pw-2"
        # webfetch approval without the webfetch right is refused even now.
        shared_env.state["revalidate_permissions"] = list(ACTIONS_TRIPLET) + ["chat.ai.websearch"]
        ws1.send_text(_reply("pw-3", "b" * 32, action="webfetch", decision="once"))
        with pytest.raises(WebSocketDisconnect):
            ws1.receive_text()
        _assert_no_replay_on_pipe(reader, "pw-3")


def test_permission_reply_reject_never_needs_web_right(shared_env, monkeypatch):
    _actions_env(shared_env, monkeypatch)
    with _connect(shared_env) as ws1:
        ws1.send_text(_open_message(instance="b" * 32, request="pw-o3"))
        _wait_spawn(shared_env)
        reader = PipeReader(shared_env.spawns[0][0].test_read)
        reader.read_json()
        ws1.send_text(_reply("pw-4", "b" * 32, action="websearch", decision="reject"))
        frame = reader.read_json()
        assert frame["message"]["type"] == "opencode.permissionReply"
        assert frame["message"]["decision"] == "reject"


def test_permission_reply_shape_violations_close_socket(shared_env, monkeypatch):
    """Every deviation from the closed consent shape is fatal before forwarding."""
    _actions_env(shared_env, monkeypatch)
    violations = [
        _reply("v-extra1", "b" * 32, extra={"hidden": True}),
        _reply("v-action", "b" * 32, action="execute"),
        _reply("v-decisn", "b" * 32, decision="always"),
        _reply("v-target", "b" * 32, target="  "),
        _reply("v-targct", "b" * 32, target="https://x/\x00ctl"),
        _reply("v-sessid", "b" * 32, session="session-not-prefixed"),
        _reply("v-permid", "b" * 32, permission="arbitrary-permission"),
    ]
    for violation in violations:
        del shared_env.spawns[:]
        with _connect(shared_env) as ws1:
            ws1.send_text(_open_message(instance="b" * 32, request="pv-open"))
            _wait_spawn(shared_env)
            reader = PipeReader(shared_env.spawns[0][0].test_read)
            reader.read_json()
            ws1.send_text(violation)
            with pytest.raises(WebSocketDisconnect):
                ws1.receive_text()


def test_permission_reply_revoked_auth_never_forwards(shared_env, monkeypatch):
    """A killed session flag or missing revalidation blocks the consent reply."""
    _actions_env(shared_env, monkeypatch)
    with _connect(shared_env) as ws1:
        ws1.send_text(_open_message(instance="c" * 32, request="pr-o3"))
        _wait_spawn(shared_env)
        reader = PipeReader(shared_env.spawns[0][0].test_read)
        reader.read_json()
        shared_env.state["revalidate"] = False
        ws1.send_text(_reply("pr-3", "c" * 32))
        with pytest.raises(WebSocketDisconnect):
            ws1.receive_text()
        _assert_no_replay_on_pipe(reader, "pr-3")


def test_actions_write_revalidates_even_owner_session(shared_env, monkeypatch):
    """On v4 EVERY write revalidates — the runtime owner's writes included — and a
    revoked operator gate closes the channel before the write reaches the helper."""
    _actions_env(shared_env, monkeypatch)
    counted = []

    def counting(*a, **k):
        counted.append(list(shared_env.state.get("revalidate_permissions") or []))
        return {"permissions": list(shared_env.state.get("revalidate_permissions") or [])}

    monkeypatch.setattr(shared_runtime, "_revalidate_session_user", counting)
    with _connect(shared_env) as ws1:
        ws1.send_text(_open_message(instance="d" * 32, request="aw-o1"))
        _wait_spawn(shared_env)
        reader = PipeReader(shared_env.spawns[0][0].test_read)
        reader.read_json()
        baseline = len(counted)
        ws1.send_text(_api("aw-1", "d" * 32))
        written = reader.read_json()
        assert written["message"]["requestId"] == "aw-1"
        assert len(counted) > baseline, "owner write on actions scope must revalidate"
        # Revoke the operator rights: the very next write dies with the socket.
        shared_env.state["revalidate_permissions"] = []
        ws1.send_text(_api("aw-2", "d" * 32))
        with pytest.raises(WebSocketDisconnect):
            ws1.receive_text()
        _assert_no_replay_on_pipe(reader, "aw-2")


def test_actions_rotation_into_legacy_scope_refused(shared_env, monkeypatch):
    """A rotation flipping an actions worker into a legacy scope is refused."""
    _actions_env(shared_env, monkeypatch)
    with _connect(shared_env) as ws1:
        ws1.send_text(_open_message(instance="e" * 32, request="ar-open"))
        _wait_spawn(shared_env)
        proc = shared_env.spawns[0][0]
        reader = PipeReader(proc.test_read)
        first = reader.read_json()
        channel = first["channel"]
        _write_helper_frame(proc, channel, _open_result(channel, "ar-open"))
        assert json.loads(ws1.receive_text())["type"] == "opencode.openResult"
        shared_env.state["actions"] = False  # rotation now verifies as drafts
        ws1.send_text(json.dumps({
            "type": "opencode.grant", "version": 1, "requestId": "ar-rot",
            "instanceId": "e" * 32, "grant": "grant-1-session-a",
        }))
        with pytest.raises(WebSocketDisconnect):
            ws1.receive_text()
        leaked = []
        time.sleep(0.4)
        while not reader.lines.empty():
            leaked.append(json.loads(reader.lines.get_nowait().decode("utf-8")))
        types = [frame["message"]["type"] for frame in leaked]
        assert "opencode.grant" not in types, "cross-scope rotation leaked into the helper"


def test_shared_draft_grant_never_rescopes_actions_claims():
    """shared_draft_grant refuses claims already carrying any shared scope — v4 included."""
    claims = SimpleNamespace(
        jti="jti-x", user_id=1, session_id="sess-x", expires_at=None,
        is_shared=True, shared_actions=True,
    )
    with pytest.raises(grants_mod.AssistantGrantError):
        grants_mod.shared_draft_grant(claims)


def _expect_bind_timeout(ws, proc):
    """Bounded close expectation: the fallback helper-exit unhangs a regression so it fails."""
    fallback = threading.Timer(4, proc._emulate_exit_eof)
    fallback.start()
    try:
        with pytest.raises(WebSocketDisconnect) as caught:
            ws.receive_text()
        assert (caught.value.code, caught.value.reason) == (1011, "bind-timeout")
    finally:
        fallback.cancel()


def test_bind_timeout_closes_1011_releases_slot_and_recovers(shared_env, monkeypatch):
    """A silent helper never acknowledges the open: the channel must hit the absolute
    per-channel bind deadline even when unrelated frames keep flowing, close 1011,
    stop the sole worker fast and free the slot so the same user rebinds on a fresh helper."""
    monkeypatch.setattr(shared_runtime, "BIND_TIMEOUT_SEC", 0.25, raising=False)
    with _connect(shared_env) as ws1:
        ws1.send_text(_open_message(instance="f" * 32, request="bt-open"))
        _wait_spawn(shared_env)
        proc = shared_env.spawns[0][0]
        reader = PipeReader(proc.test_read)
        first = reader.read_json()
        channel = first["channel"]
        assert first["message"]["type"] == "opencode.open"
        assert len(shared_env.spawns) == 1
        # Unrelated traffic on the channel never counts as the open acknowledgement.
        _write_helper_frame(proc, channel, {
            "type": "opencode.responseEnd", "version": 1,
            "requestId": "bt-unrelated", "error": None,
        })
        relayed = json.loads(ws1.receive_text())
        assert relayed["requestId"] == "bt-unrelated"
        _expect_bind_timeout(ws1, proc)
    # The sole timed-out worker exits fast and the registry slot is released.
    deadline = time.time() + 10
    while shared_runtime._workers and time.time() < deadline:
        time.sleep(0.05)
    assert not shared_runtime._workers, "timed-out sole worker stayed registered"
    assert proc.stdin.closed or proc.killed
    assert len(shared_env.spawns) == 1
    # The same user reconnects through a fresh helper and binds normally.
    with _connect(shared_env) as ws2:
        ws2.send_text(_open_message(instance="f" * 32, request="bt-open-2"))
        deadline = time.time() + 5
        while len(shared_env.spawns) < 2 and time.time() < deadline:
            time.sleep(0.02)
        assert len(shared_env.spawns) == 2, "no fresh helper spawned for the reconnect"
        proc2 = shared_env.spawns[1][0]
        assert proc2 is not proc
        reader2 = PipeReader(proc2.test_read)
        frame = _read_open_frame(reader2)
        _write_helper_frame(proc2, frame["channel"], _open_result(frame["channel"], "bt-open-2"))
        bound = json.loads(ws2.receive_text())
        assert bound["type"] == "opencode.openResult"
        assert bound["requestId"] == "bt-open-2"


def test_bind_timeout_is_per_channel_peer_survives(shared_env, monkeypatch):
    """The deadline is per-channel: a silent second open dies alone with 1011 while the
    already bound peer keeps the single worker usable — no shutdown, no replay, no extra process."""
    monkeypatch.setattr(shared_runtime, "BIND_TIMEOUT_SEC", 0.25, raising=False)
    with _connect(shared_env) as ws1:
        ws1.send_text(_open_message(instance="a" * 32, request="peer-open-1"))
        _wait_spawn(shared_env)
        proc = shared_env.spawns[0][0]
        reader = PipeReader(proc.test_read)
        first = reader.read_json()
        channel1 = first["channel"]
        _write_helper_frame(proc, channel1, _open_result(channel1, "peer-open-1"))
        assert json.loads(ws1.receive_text())["type"] == "opencode.openResult"

        with _connect(shared_env) as ws2:
            ws2.send_text(_open_message(instance="b" * 32, request="peer-open-2"))
            second = reader.read_json()
            assert second["message"]["type"] == "opencode.open"
            assert second["channel"] != channel1
            _expect_bind_timeout(ws2, proc)
        time.sleep(0.5)
        # The healthy peer keeps the worker: no kill, no fresh spawn, no replayed open.
        assert not proc.killed
        assert len(shared_env.spawns) == 1
        ws1.send_text(_api("peer-api-1", "a" * 32, method="GET", path="/api/session"))
        _read_api_frame(reader, "peer-api-1")
        _write_helper_frame(proc, channel1, {
            "type": "opencode.responseEnd", "version": 1,
            "requestId": "peer-api-1", "error": None,
        })
        answered = json.loads(ws1.receive_text())
        assert answered["requestId"] == "peer-api-1"
        _assert_no_replay_on_pipe(reader, "peer-open-2", seconds=1.0)


def test_actions_mail_transfer_bound_channel_only(shared_env, monkeypatch):
    import base64
    from concurrent.futures import ThreadPoolExecutor
    from backend.assistant_gateway.mail_upload import stage_mail_copy
    from backend.services.authorization_service import PERM_MAIL_ACCESS

    _actions_env(shared_env, monkeypatch)
    shared_env.state["revalidate_permissions"].append(PERM_MAIL_ACCESS)
    ctx = SimpleNamespace(tool_settings={"shared_mail_session": "tab1"}, user_id=1, conversation_id="mcp-jti-session-a", deadline_monotonic=None, cancellation_event=None)
    payload = b"abc" * 23000
    with _connect(shared_env) as ws:
        ws.send_text(_open_message())
        _wait_spawn(shared_env)
        proc = shared_env.spawns[0][0]
        reader = PipeReader(proc.test_read)
        channel = reader.read_json()["channel"]
        _write_helper_frame(proc, channel, dict(type="opencode.openResult", requestId="openreq1", status="bound", version=1))
        assert json.loads(ws.receive_text())["status"] == "bound"
        for uid, conv in ((2, ctx.conversation_id), (1, "mcp-other")):
            with pytest.raises(ValueError):
                stage_mail_copy(SimpleNamespace(user_id=uid, conversation_id=conv), "xlsx", payload)

        with ThreadPoolExecutor(max_workers=2) as pool:
            for corrupt in (True, False):
                pending = pool.submit(stage_mail_copy, ctx, "xlsx", payload)
                if not corrupt:
                    duplicate = pool.submit(stage_mail_copy, ctx, "xlsx", payload)
                chunks = []
                for i in range(2):
                    envelope = reader.read_json()
                    assert envelope["channel"] == channel
                    req = envelope["message"]
                    chunks.append(base64.b64decode(req["bodyBase64"]))
                    assert req["path"].endswith("&ext=xlsx&last=" + str(i))
                    path = "input/" + req["path"].split("id=")[1].split("&")[0] + ".xlsx"

                    def respond(kind, **kw):
                        _write_helper_frame(proc, channel, dict(type="opencode.response" + kind, version=1,
                                                               requestId=req["requestId"], **kw))

                    respond("Start", status=200 if i else 204)
                    if i:
                        body = json.dumps({"path": "input/other.xlsx" if corrupt else path}).encode()
                        respond("Data", dataBase64=base64.b64encode(body).decode())
                    respond("End")
                assert b"".join(chunks) == payload
                if corrupt:
                    with pytest.raises(ValueError):
                        pending.result(timeout=3)
                else:
                    assert pending.result(timeout=3) == path
                    assert duplicate.result(timeout=3) == path
        respond("End")
        _write_helper_frame(proc, channel, dict(type="opencode.responseEnd", requestId="normal", version=1))
        assert json.loads(ws.receive_text())["requestId"] == "normal"
        from concurrent.futures import CancelledError

        original = shared_runtime._authenticate_message_grant

        def rotated(grant):
            claims, user = original(grant)
            claims.jti = "rotated"
            return claims, user

        monkeypatch.setattr(shared_runtime, "_authenticate_message_grant", rotated)
        with ThreadPoolExecutor(max_workers=1) as pool:
            other = pool.submit(stage_mail_copy, ctx, "xlsx", b"changed")
            frame = reader.read_json()["message"]
            assert base64.b64decode(frame["bodyBase64"]) == b"changed"
            ws.send_text(json.dumps({
                "type": "opencode.grant", "version": 1, "requestId": "rotate",
                "instanceId": "a" * 32, "grant": "grant-1-session-a",
            }))
            assert reader.read_json()["message"]["type"] == "opencode.grant"
            with pytest.raises(CancelledError):
                other.result(timeout=3)
        with pytest.raises(ValueError):
            stage_mail_copy(ctx, "xlsx", payload)
        ctx.conversation_id = "mcp-rotated"
        shared_env.state["revalidate"] = False
        with pytest.raises(ValueError):
            stage_mail_copy(ctx, "xlsx", payload)
    with pytest.raises(ValueError):
        stage_mail_copy(ctx, "xlsx", payload)


@pytest.fixture
def disconnected_turn(shared_env, prebuilt_app_db, monkeypatch):
    from functools import partial
    from backend.assistant_gateway import history
    from backend.appdb.db import app_session

    monkeypatch.setattr(history, "app_session", partial(app_session, f"sqlite:///{prebuilt_app_db.as_posix()}"))
    sid = "ses_" + "q" * 26
    body = {"id": "msg_first", "text": "Сверь отгрузку"}
    history.store_turn(1, history.HistoryWrite(
        session_id=sid, input_id=body["id"], text=body["text"], expected_position=0,
    ))
    with _connect(shared_env) as ws:
        ws.send_text(_open_message())
        _wait_spawn(shared_env)
        proc = shared_env.spawns[0][0]
        reader = PipeReader(proc.test_read)
        channel = reader.read_json()["channel"]
        _write_helper_frame(proc, channel, {
            "type": "opencode.openResult", "version": 1, "requestId": "openreq1", "status": "bound",
        })
        assert ws.receive_json()["status"] == "bound"
        ws.send_json({
            "type": "opencode.apiRequest", "version": 1, "requestId": "p1", "instanceId": "a" * 32,
            "method": "POST", "path": f"/api/session/{sid}/prompt",
            "bodyBase64": base64.b64encode(json.dumps(body).encode()).decode(),
        })
        assert reader.read_json()["message"]["method"] == "POST"
        yield SimpleNamespace(
            env=shared_env, ws=ws, proc=proc, reader=reader, channel=channel, sid=sid,
            read=lambda: history.list_session_turns(1, sid, None)[0], user={"type": "user", **body},
        )


def _respond_to_read(turn, rows, *, revoke=False):
    frame = turn.reader.read_json()
    assert frame["channel"] == turn.channel
    message = frame["message"]
    assert message["method"] == "GET" and message["path"].startswith(f"/api/session/{turn.sid}/message?")
    if revoke:
        turn.env.state["revalidate"] = False
    data = base64.b64encode(json.dumps({"data": rows}).encode()).decode()
    for item in (dict(type="opencode.responseStart", status=200),
                 dict(type="opencode.responseData", dataBase64=data), dict(type="opencode.responseEnd")):
        _write_helper_frame(turn.proc, turn.channel, dict(item, requestId=message["requestId"], version=1))


def test_background_disconnect_saves_progress_and_completes_once(disconnected_turn):
    t = disconnected_turn
    t.ws.close(1006)
    partial = {"type": "assistant", "id": "msg_step", "content": [
        {"type": "reasoning", "text": "private"}, {"type": "text", "text": "hidden", "hidden": True},
        {"type": "text", "text": "Сверил склад."}, {"type": "tool", "state": {"output": "private"}},
    ]}
    _respond_to_read(t, [partial, t.user])
    deadline = time.monotonic() + 4
    while not t.read().get("progress") and time.monotonic() < deadline:
        time.sleep(0.02)
    assert t.read()["progress"] == "Сверил склад."
    # The disconnected GUI may still have a busy event stream on the same
    # channel. It must not consume the observer's bounded response queue.
    for _ in range(shared_runtime.CHANNEL_QUEUE_BOUND + 40):
        _write_helper_frame(t.proc, t.channel, {"type": "opencode.responseData", "requestId": "gui"})

    answer = {"type": "assistant", "id": "msg_final", "content": [{"type": "text", "text": "971"}]}
    _respond_to_read(t, [{"type": "idle", "outcome": "succeeded", "id": "msg_idle"}, answer, partial, t.user])
    assert t.reader.read_json()["message"]["type"] == "opencode.revoke"
    assert t.read()["reply"] == "971" and t.read()["reply_id"] == "msg_final"


@pytest.mark.parametrize("reason", ["logout", "normal", "invalid", "mismatch", "revoke_during_read"])
def test_background_fails_closed(disconnected_turn, reason):
    t = disconnected_turn
    if reason == "logout":
        t.env.state["revalidate"] = False
    if reason == "invalid":
        t.ws.send_text("not a frame")
    else:
        t.ws.close(1000 if reason == "normal" else 1006)
    if reason in ("mismatch", "revoke_during_read"):
        user = {**t.user, "text": "other"} if reason == "mismatch" else t.user
        _respond_to_read(t, [{"type": "idle", "id": "msg_done", "outcome": "succeeded"},
                             {"type": "assistant", "id": "msg_answer", "content": [{"type": "text", "text": "x"}]}, user],
                         revoke=reason == "revoke_during_read")
    assert t.reader.read_json()["message"]["type"] == "opencode.revoke"
    assert not t.read().get("progress") and t.read()["reply_id"] is None


@pytest.mark.parametrize("mismatch", [False, True])
def test_background_two_sessions_on_one_channel(disconnected_turn, mismatch):
    from backend.assistant_gateway import history

    t = disconnected_turn
    second = "ses_" + "r" * 26
    history.store_turn(1, history.HistoryWrite(
        session_id=second, input_id=t.user["id"], text=t.user["text"], expected_position=0,
    ))
    t.ws.send_json({
        "type": "opencode.apiRequest", "version": 1, "requestId": "p2", "instanceId": "a" * 32,
        "method": "POST", "path": f"/api/session/{second}/prompt",
        "bodyBase64": base64.b64encode(json.dumps({"id": t.user["id"], "text": t.user["text"]}).encode()).decode(),
    })
    assert t.reader.read_json()["message"]["method"] == "POST"
    t.ws.close(1006)
    for sid, answer in ((t.sid, "first"), (second, "second")):
        t.sid = sid
        user = {**t.user, "text": "wrong"} if mismatch and sid != second else t.user
        _respond_to_read(t, [{"type": "idle", "outcome": "succeeded", "id": "msg_idle"},
                             {"type": "assistant", "id": "msg_a", "content": [{"type": "text", "text": answer}]},
                             user])
    assert t.reader.read_json()["message"]["type"] == "opencode.revoke"
    assert t.read()["reply"] == (None if mismatch else "first")
    assert history.list_session_turns(1, second, None)[0]["reply"] == "second"


def test_background_document_checkpoint_preserves_receipt_not_tool_data(disconnected_turn):
    t = disconnected_turn
    t.ws.close(1006)
    artifact = {"valid": True, "reopenedOk": True, "path": "output/plan.xlsx",
                "download": {"type": "file", "name": "plan.xlsx"}, "sha256": "a" * 64, "sizeBytes": 1234}
    part = {"type": "tool", "name": "docs_edit_xlsx", "id": "tool1", "executed": False, "state": {
        "status": "completed", "input": {"private": "do not persist"}, "content": [
            {"type": "text", "text": json.dumps({"valid": True, "committed": True, "artifact": artifact})}]}}
    oversized = {**artifact, "sizeBytes": 9000000, "sha256": "b" * 64}
    row = {"type": "assistant", "id": "msg_docs", "content": [
        part, {**part, "id": "tool2", "hidden": True}, {**part, "id": "tool3", "state": {"status": "error"}},
        {**part, "id": "tool4", "state": {"status": "completed", "content": [
            {"type": "text", "text": json.dumps(oversized)}]}},
    ]}
    _respond_to_read(t, [row, t.user])
    _respond_to_read(t, [{"type": "idle", "outcome": "succeeded", "id": "msg_end"}, row, t.user])
    assert t.reader.read_json()["message"]["type"] == "opencode.revoke"
    assert t.read()["work"] == {"steps": ["docs_edit_xlsx", "docs_edit_xlsx"], "cards": [],
                               "files": [{"name": "plan.xlsx", "size": 1234, "sha256": "a" * 64}]}
    assert "private" not in json.dumps(t.read())
