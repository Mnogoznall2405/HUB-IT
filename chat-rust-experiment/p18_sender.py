"""Offline A/B for real WS queues and bounded sender telemetry, no database or network."""
import asyncio
import hashlib
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import textwrap
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import group_ab as kit
from route_evidence import pct

MODULE = Path("WEB-itinvent/backend/chat/realtime.py")
CONTROL = "8364914fb62241432256485c5ba8798172f8c3e1f09c6a0b8ab457e20880f677"


def load(path, name):
    spec = importlib.util.spec_from_file_location("backend.chat." + name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def samples(manager):
    return [list(getattr(manager, field)) for field in (
        "_queue_wait_ms_samples", "_socket_send_ms_samples",
        "_payload_bytes_samples", "_outbound_queue_samples",
    )]


def record(manager):
    for i in range(1000):
        manager._record_sender_sample(outbound_queue_size=i % 11, payload_bytes=600 + i)
        manager._record_sender_sample(queue_wait_ms=i / 7, socket_send_ms=i / 3,
                                      payload_bytes=600 + i, outbound_queue_size=i % 4)


async def compare(paths):
    managers = []
    for name, path in paths.items():
        module = load(path, "sender_" + name)
        manager = module.ChatRealtimeManager()
        assert manager._realtime_transport == "local"
        peers = [module.ChatRealtimeConnection(id=str(i), user_id=i, websocket=None, inbox_subscribed=True)
                 for i in range(1, 1001)]
        managers.append((manager, peers))
    values = {name: {"record": [], "broadcast": []} for name in paths}
    for index in range(220):
        event = dict(type="chat.message.created", conversation_id="room", payload=dict(id=str(index), body="x" * 500))
        frames = []
        for name in ("AB" if index % 2 else "BA"):
            manager, peers = managers[int(name == "B")]
            start = time.perf_counter_ns()
            record(manager)
            middle = time.perf_counter_ns()
            await manager._broadcast_local(target_connections=peers, envelope=event, durable=True, volatile_key=None)
            end = time.perf_counter_ns()
            if index >= 20:
                values[name]["record"].append((middle - start) / 1e6)
                values[name]["broadcast"].append((end - middle) / 1e6)
            for peer in peers:
                body, key, _, size = peer.outbound_queue.get_nowait()
                peer.outbound_queue.task_done()
                assert key is None and peer.outbound_queue.empty() and size == len(body)
                frames.append(body)
        assert len(set(frames)) == 1 and json.loads(frames[0]) == event
        left, right = [samples(m) for m, _ in managers]
        assert left == right and all(len(bucket) == 256 for bucket in right)
        assert all(type(v) is float for bucket in right for v in bucket)
    return {name: {stage: pct(series) for stage, series in stages.items()} for name, stages in values.items()}


def main():
    assert __debug__
    if sys.argv[1:] == ["worker"]:
        lab = Path.cwd()
        assert lab.name.startswith("group-ab-sender-") and not (lab / ".env").exists()
        sys.path[:0] = [str(lab / "WEB-itinvent"), str(lab)]
        paths = {"A": lab / "original.py", "B": lab / MODULE}
        print(json.dumps(asyncio.run(compare(paths))))
        return
    lab = Path(tempfile.mkdtemp(prefix="group-ab-sender-", dir=kit.REPO / ".codex_tmp"))
    kit.copy_sources(lab)
    if sys.argv[1:] == ["--p22-lock"]:
        # Optimistic upper bound in a single thread. Do not ship an unlocked snapshot.
        original = kit.REPO / MODULE
        candidate = lab / MODULE
        source = candidate.read_text("utf8")
        start = source.index("        with self._lock:", source.index("    def _record_sender_sample("))
        end = source.index("    @staticmethod", start)
        body = source[source.index("\n", start) + 1:end]
        candidate.write_text(source[:start] + textwrap.indent(textwrap.dedent(body), " " * 8) + source[end:],
                             encoding="utf8")
    else:
        assert not sys.argv[1:]
        original = kit.REPO / ".codex_tmp/p18-sender/realtime.py"
        assert hashlib.sha256(original.read_bytes()).hexdigest() == CONTROL
    (lab / "original.py").write_bytes(original.read_bytes())
    env = dict(kit.system_env(), APP_ENV="test", CHAT_REALTIME_TRANSPORT="local",
               CHAT_ENABLED="0", REDIS_URL="", APP_DATABASE_URL="", CHAT_DATABASE_URL="")
    print(lab.name, flush=True)
    for _ in range(2):
        result = subprocess.run([sys.executable, "-I", "-B", __file__, "worker"], cwd=lab, env=env,
                                capture_output=True, timeout=120)
        if result.returncode:
            print(result.stderr.decode(errors="replace").splitlines()[-1][:120])
            result.check_returncode()
        data = json.loads(result.stdout.splitlines()[-1])
        with (lab / "sender.jsonl").open("a", encoding="ascii") as out:
            print(json.dumps(data), file=out)
        print(data, flush=True)


if __name__ == "__main__":
    main()
