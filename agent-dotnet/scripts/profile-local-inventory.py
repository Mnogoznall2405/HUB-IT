"""Inventory-only baseline on Windows. Disposable spool, loopback ACK, no saved payloads."""

import argparse
import json
import os
import secrets
import statistics
import subprocess
import tempfile
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import psutil


def sample(exe, idle, portable_root=None):
    events = []
    readings = []
    portable_count = None
    token = secrets.token_hex(32)
    ready = threading.Event()

    class Ack(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            nonlocal portable_count
            if self.path != "/api/v1/inventory" or self.headers.get("X-API-Key") != token:
                self.send_error(403)
                return
            data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            events.append((time.perf_counter(), data.get("report_type"), data.get("fixture_id")))
            if portable_root is not None and data.get("report_type") == "full_snapshot":
                portable = data.get("software_inventory", {}).get("portable")
                if portable is not None:
                    portable_count = len(portable["items"])
            if len(events) in (1, 6):
                agent = psutil.Process(proc.pid)
                cpu, io, mem = agent.cpu_times(), agent.io_counters(), agent.memory_info()
                readings.append((1000 * (cpu.system + cpu.user), io.read_bytes, io.write_bytes, mem.rss))
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"success":true}')
            if len(events) == 6:
                ready.set()

    with tempfile.TemporaryDirectory() as tmp, HTTPServer(("127.0.0.1", 0), Ack) as server:
        root = Path(tmp)
        origin = f"http://127.0.0.1:{server.server_port}"
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith(("SCAN_", "ITINV_"))}
        env.update(ITINV_AGENT_SERVER_URL=origin + "/api/v1/inventory", ITINV_AGENT_API_KEY=token,
                   ITINV_SCAN_ENABLED="0", SCAN_AGENT_SERVER_BASE=origin + "/api/v1/scan",
                   SCAN_AGENT_API_KEY=token, ITINV_REBOOT_REMINDER_ENABLED="0", NO_PROXY="*",
                   ITINV_AGENT_HEARTBEAT_SEC="600", ITINV_INVENTORY_QUEUE_BATCH="5",
                   ITINV_AGENT_DATA_ROOT=tmp, ITINV_OUTLOOK_SEARCH_ROOTS=str(root / "empty"))
        if portable_root is not None:
            env["ITINV_PORTABLE_SOFTWARE_PATHS"] = str(portable_root)
        pending = root / "HUB-IT/Agent/Spool/inventory/pending"
        pending.mkdir(parents=True)
        now = int(time.time())
        for i in range(5):
            key = uuid.uuid4().hex
            item = {"id": key, "created_at": now, "attempts": 0, "next_attempt_at": 0,
                    "payload": {"report_type": "heartbeat", "fixture_id": i, "timestamp": now}}
            (pending / f"{now}_{key}.json").write_text(json.dumps(item), encoding="utf-8")
        command = [str(exe), "--data-dir", tmp, "--force-software", "--skip-profiles", "--allow-send"]
        command.extend(["--run-seconds", "90"] if idle else ["--once"])
        start = time.perf_counter()
        with subprocess.Popen(command, env=env, cwd=tmp, stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW) as proc:
            try:
                if not ready.wait(80):
                    raise RuntimeError(f"missing loopback ACKs: count={len(events)}, exit={proc.poll()}")
                if events[0][1] != "full_snapshot" or sorted(e[2] for e in events[1:]) != list(range(5)):
                    raise RuntimeError("unexpected queue contents or ordering")
                stats = {"start_to_full_post_ms": round(1000 * (events[0][0] - start), 2),
                         "full_to_fifth_backlog_post_ms": round(1000 * (events[-1][0] - events[0][0]), 2),
                         "full_parent_cpu_ms": round(readings[0][0], 2),
                         "full_parent_io_bytes": readings[0][1:3],
                         "full_parent_rss_mib": round(readings[0][3] / 2**20, 2),
                         "drain_parent_cpu_ms": round(readings[1][0] - readings[0][0], 2),
                         "drain_parent_io_bytes": [readings[1][i] - readings[0][i] for i in (1, 2)],
                         "drain_parent_rss_mib": round(readings[1][3] / 2**20, 2)}
                if portable_root is not None:
                    stats["portable_count"] = portable_count
                if idle:
                    process = psutil.Process(proc.pid)
                    time.sleep(1)
                    if list(pending.glob("*.json")):
                        raise RuntimeError("backlog not committed")
                    windows = []
                    for _ in range(3):
                        cpu0 = process.cpu_times()
                        io0 = process.io_counters()
                        time.sleep(5)
                        cpu1 = process.cpu_times()
                        io1 = process.io_counters()
                        windows.append({"cpu_ms": round(1000 * (cpu1.user + cpu1.system - cpu0.user - cpu0.system), 2),
                                        "rss_mib": round(process.memory_info().rss / 2**20, 2),
                                        "read_bytes": io1.read_bytes - io0.read_bytes,
                                        "write_bytes": io1.write_bytes - io0.write_bytes})
                    stats["idle_5s_windows"] = windows
                elif proc.wait(timeout=15) != 0 or list(pending.glob("*.json")):
                    raise RuntimeError("agent failed to exit cleanly or drain spool")
                return stats
            finally:
                if proc.poll() is None:
                    proc.terminate()  # Only the disposable subprocess created above.
                    proc.wait(timeout=10)
                server.shutdown()
                thread.join()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("exe", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--baseline", type=Path, help="compare full inventory on the same 50 synthetic portable packages")
    args = parser.parse_args()
    exe = args.exe.resolve(strict=True)
    artifacts = Path(__file__).resolve().parents[1] / "artifacts"
    baseline = args.baseline.resolve(strict=True) if args.baseline else None
    if not exe.is_relative_to(artifacts) or baseline and not baseline.is_relative_to(artifacts):
        parser.error("only a benchmark build under agent-dotnet/artifacts is accepted")
    if baseline:
        rows = {"before": [], "after": []}
        with tempfile.TemporaryDirectory() as tmp:
            library = Path(tmp)
            for i in range(50):
                package = library / f"Fixture{i}"
                info = package / "App" / "AppInfo"
                info.mkdir(parents=True)
                (info / "appinfo.ini").write_text(
                    f"[Format]\nType=PortableApps.comFormat\n[Details]\nName=Fixture {i}\n"
                    f"[Version]\nDisplayVersion={i}.1\n[Control]\nStart=Fixture.exe\n", encoding="utf-8")
                (package / "Fixture.exe").touch()
            for i in range(7):  # Discard warmup, alternate the order of six measured pairs.
                for label in (("before", "after") if i % 2 == 0 else ("after", "before")):
                    row = sample(baseline if label == "before" else exe, i == 6, library)
                    if label == "after" and row["portable_count"] != 50:
                        raise ValueError("candidate did not deliver all portable versions")
                    if i:
                        rows[label].append(row)
    else:
        rows = [sample(exe, i == 2) for i in range(3)]
    with args.output.open("x", encoding="utf-8") as file:
        json.dump(rows, file)
    if baseline:
        print({label: {k: statistics.median(s[k] for s in series)
                       for k in ("start_to_full_post_ms", "full_parent_cpu_ms", "full_parent_rss_mib",
                                 "full_to_fifth_backlog_post_ms")} for label, series in rows.items()})
    else:
        print(json.dumps(rows))
