"""Resume a real Python 1.4.26 Scan outbox with a candidate EXE, without installing an MSI."""

import argparse
import json
import os
import secrets
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest.mock import patch


REPO = Path(__file__).resolve().parents[2]
ARTIFACTS = REPO / "agent-dotnet" / "artifacts"
TASK = "python-scan-handoff"


def check(exe, root):
    # Python creates the Scan outbox on import. Never import against the installed agent's data.
    os.environ.update(ProgramData=str(root), TEMP=str(root), TMP=str(root))
    sys.path.insert(0, str(REPO))
    import agent as inventory
    from agent_version import AGENT_VERSION
    from scan_agent import agent as scan

    pending = root / "HUB-IT/ScanAgent/outbox/pending"
    markers = pending.parent / "task_results"
    assert AGENT_VERSION == "1.4.26" and scan.OUTBOX_PENDING_PATH == pending
    assert Path(inventory.__file__).resolve() == REPO / "agent.py"
    inv_pending = root / "HUB-IT/Agent/Spool/inventory/pending"
    inv_pending.mkdir(parents=True)
    inventory.INVENTORY_QUEUE_PENDING_PATH = inv_pending
    inventory._inventory_queue_enqueue({"report_type": "heartbeat", "fixture": TASK, "timestamp": int(time.time())})
    files = root / "input"
    files.mkdir()
    (files / "fixture.txt").write_bytes(b"synthetic fixture")

    scan_key, inventory_key = secrets.token_hex(32), secrets.token_hex(32)
    stage = "python"
    trace = []
    errors = []

    class Receiver(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, status, body):
            raw = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            if status == 429:
                self.send_header("Retry-After", "1")
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self):
            if not self.path.startswith("/scan/tasks/poll?") or self.headers.get("X-API-Key") != scan_key:
                errors.append("unexpected poll or key")
                return self.reply(403, {})
            trace.append((stage, "poll", None))
            task = {"task_id": TASK, "command": "scan_now", "payload": {"scan_extensions": [".txt"]}}
            self.reply(200, {"tasks": [task] if stage == "python" else []})

        def do_POST(self):
            key = inventory_key if self.path == "/inventory" else scan_key
            if self.headers.get("X-API-Key") != key:
                errors.append("unexpected key")
                return self.reply(403, {})
            data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if self.path == "/inventory":
                if data.get("fixture") == TASK:
                    trace.append((stage, "inventory_backlog", None))
            elif self.path == "/scan/ingest" and data.get("scan_task_id") == TASK:
                trace.append((stage, "ingest", data["event_id"]))
                if stage == "python":
                    return self.reply(429, {"success": False})
            elif self.path == f"/scan/tasks/{TASK}/result":
                trace.append((stage, "result", (data["status"], data["result"])))
                if stage == "first":
                    # A 200 is not an ACK: the EXE must commit only the documents.
                    return self.reply(200, {"success": False})
            elif self.path != "/scan/heartbeat":
                errors.append("unexpected route or document owner")
                return self.reply(404, {})
            self.reply(200, {"success": True})

    def received(kind):
        return [value for where, event, value in trace if where == stage and event == kind]

    with HTTPServer(("127.0.0.1", 0), Receiver) as server:
        base = f"http://127.0.0.1:{server.server_port}"
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            # Snapshot the format through Python's own poll, scan, enqueue and attachment code.
            with patch.object(scan, "_iter_target_roots", lambda _: [files]):
                producer = scan.ScanAgent(dict(api_key=scan_key, server_base=base + "/scan", timeout=3,
                                              branch="", patterns_file=str(REPO / "patterns_strict.yaml"),
                                              max_file_bytes=1, outbox_max_age_days=14, outbox_max_total_mb=512,
                                              outbox_max_items=5000))
                with producer.session:
                    producer.session.trust_env = False
                    producer.poll_tasks()
            raw, = pending.glob("*.json")
            envelope = json.loads(raw.read_text(encoding="utf-8"))
            snapshot = envelope["task_result"]
            event_id = envelope["payload"]["event_id"]
            assert ("acknowledged", snapshot) in received("result")
            assert snapshot["phase"] == "agent_outbox" and snapshot["outbox_pending"] == 1
            assert snapshot["queued"] == 0 and snapshot["deferred"] == 1
            due = envelope["next_attempt_at"] - time.time()
            assert due < 15, "unexpected Python retry delay"
            time.sleep(max(0, due) + 0.1)
            expected = dict(snapshot, phase="server_processing", ingest_complete=True, outbox_pending=0)
            env = {k: v for k, v in os.environ.items() if not k.upper().startswith(("ITINV_", "SCAN_"))}
            env.update(NO_PROXY="*", ITINV_AGENT_DATA_ROOT=str(root), ITINV_AGENT_SERVER_URL=base + "/inventory",
                       ITINV_AGENT_API_KEY=inventory_key, ITINV_SCAN_ENABLED="1", SCAN_AGENT_SERVER_BASE=base + "/scan",
                       SCAN_AGENT_API_KEY=scan_key, SCAN_AGENT_ROOTS=str(files), ITINV_REBOOT_REMINDER_ENABLED="0",
                       ITINV_OUTLOOK_SEARCH_ROOTS=str(root / "empty"), ITINV_PORTABLE_SOFTWARE_PATHS=str(root / "empty"),
                       ITINV_SOFTWARE_INVENTORY_INTERVAL_HOURS="0")
            observations = {}
            for stage in ("first", "restart", "quiet"):
                subprocess.run([str(exe), "--allow-send", "--data-dir", str(root), "--skip-profiles", "--skip-outlook",
                                "--run-seconds", "5"],
                               env=env, cwd=root, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                               timeout=35, check=True)
                assert received("poll") and not errors, f"{stage}: missing poll or unexpected request"
                assert received("ingest") == ([event_id] if stage == "first" else []), f"{stage}: wrong document delivery"
                assert len(received("inventory_backlog")) == int(stage == "first"), f"{stage}: Inventory backlog mismatch"
                results = received("result")
                assert len(results) == int(stage != "quiet"), f"{stage}: expected task result count {int(stage != 'quiet')}, got {len(results)}"
                if results:
                    assert results[0] == ("acknowledged", expected), f"{stage}: imported result differs from Python result"
                    if stage == "first":
                        events = [event for where, event, _ in trace if where == stage]
                        assert events.index("ingest") < events.index("result"), "task result arrived before document"
                remaining = list(markers.glob("*.json"))
                assert not list(pending.glob("*.json")) and not list(inv_pending.glob("*.json"))
                assert len(remaining) == int(stage == "first"), f"{stage}: wrong durable task state"
                observations[stage] = dict(ingest_posts=len(received("ingest")), result_posts=len(results),
                                           inventory_backlog_posts=len(received("inventory_backlog")), journals=len(remaining))
        finally:
            server.shutdown()
            thread.join()
    return {"python": AGENT_VERSION, "result": "ok", "stages": observations}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("exe", type=Path, help="published candidate under agent-dotnet/artifacts")
    args = parser.parse_args()
    exe = args.exe.resolve(strict=True)
    if not __debug__ or os.name != "nt" or exe.name.lower() != "itinventagent.exe" or not exe.is_relative_to(ARTIFACTS):
        parser.error("use normal Python on Windows and an isolated ITInventAgent.exe under agent-dotnet/artifacts")
    if (exe.parent / ".env").exists():
        parser.error("the test build directory must not contain an .env")
    with tempfile.TemporaryDirectory() as scratch:
        try:
            print(json.dumps(check(exe, Path(scratch))))
        except AssertionError as error:
            raise SystemExit(f"FAIL: {error}") from error
