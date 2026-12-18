"""Functional loopback regression for durable scan task/result delivery."""

import hashlib
import json
import os
import secrets
import subprocess
import sys
import tempfile
import threading
import time
from email import policy
from email.parser import BytesParser
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path


def read_json_post(handler):
    raw = handler.rfile.read(int(handler.headers["Content-Length"]))
    if handler.path.endswith("/pdf-slice"):
        mime = BytesParser(policy=policy.default).parsebytes(
            b"Content-Type: " + handler.headers["Content-Type"].encode() + b"\r\n\r\n" + raw)
        fields = {part.get_param("name", header="content-disposition"): part.get_payload(decode=True)
                  for part in mime.iter_parts()}
        return json.loads(fields["metadata_json"])
    return json.loads(raw)


class Scenario:
    def __init__(self):
        self.stage = "initial"
        self.polls = {}
        self.ingests = []
        self.results = []
        self.events = []
        self.errors = []
        self.lock = threading.Lock()

    def tasks(self):
        if self.polls.get(self.stage, 0):
            return []
        self.polls[self.stage] = self.polls.get(self.stage, 0) + 1
        if self.stage == "initial":
            return [
                {"task_id": "A", "command": "scan_now", "attempt_count": 1,
                 "payload": {"force_rescan": True, "scan_extensions": [".pdf"]}},
                {"task_id": "B", "command": "scan_now", "attempt_count": 1,
                 "payload": {"force_rescan": True, "scan_extensions": [".txt"]}},
            ]
        if self.stage == "redelivered":
            return [{"task_id": "A", "command": "scan_now", "attempt_count": 2,
                     "payload": {"force_rescan": True, "scan_extensions": [".pdf"]}}]
        if self.stage == "permanent422":
            return [{"task_id": "C", "command": "scan_now", "attempt_count": 1,
                     "payload": {"force_rescan": True, "scan_extensions": [".pdf"]}}]
        return []

    def ingest_response(self):
        if self.stage == "initial":
            return 503, {"success": False}, {"Retry-After": "1"}
        if self.stage == "permanent422":
            return 422, {"success": False}, {}
        return 200, {"success": True}, {}

    def result_response(self, task):
        if self.stage == "redelivered":
            return 503, {"success": False}
        if self.stage == "falseack":
            return 200, {"success": False}
        return 200, {"success": True}


def wait_for(predicate, timeout, description):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.05)
    raise AssertionError("timed out waiting for " + description)


def pending_items(data):
    root = Path(data) / "HUB-IT" / "ScanAgent" / "outbox" / "pending"
    if not root.exists():
        return []
    return sorted(root.glob("*.json"))


def dead_items(data):
    root = Path(data) / "HUB-IT" / "ScanAgent" / "outbox" / "dead_letter"
    if not root.exists():
        return []
    return sorted(root.glob("*.json"))


def marker_items(data):
    root = Path(data) / "HUB-IT" / "ScanAgent" / "outbox" / "task_results"
    if not root.exists():
        return []
    return sorted(path for path in root.glob("*.json") if path.name != "delivery.lock")


def marker_file(data, task):
    name = hashlib.sha256(task.encode()).hexdigest().upper() + ".json"
    return Path(data) / "HUB-IT" / "ScanAgent" / "outbox" / "task_results" / name


def task_results(scenario, task):
    return [item for item in scenario.results if item["task"] == task]


def final_or_true(item):
    result = item["body"].get("result") or {}
    return item["body"].get("status") == "completed" or result.get("ingest_complete") is True


def run_agent(exe, data, env, run_seconds=25):
    proc = subprocess.Popen(
        [str(exe), "--allow-send", "--skip-profiles", "--skip-outlook", "--data-dir", str(data),
         "--run-seconds", str(run_seconds)],
        cwd=str(data), env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        creationflags=subprocess.CREATE_NO_WINDOW)
    return proc


def stop_agent(proc):
    if proc.poll() is None:
        proc.terminate()
    try:
        proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait(timeout=5)


def main():
    if len(sys.argv) != 2:
        raise SystemExit("usage: check-scan-delivery.py <artifact-exe>")
    exe = Path(sys.argv[1]).resolve(strict=True)
    artifacts = (Path(__file__).resolve().parents[1] / "artifacts").resolve()
    if not exe.is_relative_to(artifacts):
        raise SystemExit("only executables under agent-dotnet/artifacts are accepted")

    scenario = Scenario()

    class Receiver(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, status, obj, headers=None):
            self.send_response(status)
            for name, value in (headers or {}).items():
                self.send_header(name, value)
            self.end_headers()
            self.wfile.write(json.dumps(obj).encode())

        def do_GET(self):
            if self.headers.get("X-API-Key") != token or not self.path.startswith("/scan/tasks/poll?"):
                self.send_error(403)
                return
            with scenario.lock:
                tasks = scenario.tasks()
            self.reply(200, {"tasks": tasks})

        def do_POST(self):
            if self.headers.get("X-API-Key") != token:
                self.send_error(403)
                return
            try:
                if self.path == "/inventory":
                    self.reply(200, {"success": True})
                    return
                if self.path == "/scan/heartbeat":
                    self.reply(200, {"success": True})
                    return
                if self.path.startswith("/scan/ingest"):
                    item = read_json_post(self)
                    status, body, headers = scenario.ingest_response()
                    with scenario.lock:
                        scenario.ingests.append({"event_id": item.get("event_id"), "stage": scenario.stage,
                                                 "status": status, "task": item.get("scan_task_id")})
                        scenario.events.append({"type": "ingest", "task": item.get("scan_task_id"),
                                                "stage": scenario.stage, "response": status})
                    self.reply(status, body, headers)
                    return
                if self.path.startswith("/scan/tasks/") and self.path.endswith("/result"):
                    task = self.path.split("/scan/tasks/", 1)[1].rsplit("/result", 1)[0]
                    raw = self.rfile.read(int(self.headers["Content-Length"]))
                    body = json.loads(raw)
                    status, reply = scenario.result_response(task)
                    with scenario.lock:
                        scenario.results.append({"task": task, "body": body, "stage": scenario.stage,
                                                 "response": status, "reply": reply})
                        result = body.get("result") or {}
                        scenario.events.append({"type": "result", "task": task, "stage": scenario.stage,
                                                "status": body.get("status"), "phase": result.get("phase"),
                                                "ingest_complete": result.get("ingest_complete"),
                                                "response": status})
                    self.reply(status, reply)
                    return
                raise ValueError("unexpected endpoint " + self.path)
            except Exception as exc:
                with scenario.lock:
                    scenario.errors.append(type(exc).__name__ + ": " + str(exc))
                self.send_error(400)

    token = secrets.token_hex(32)
    server = HTTPServer(("127.0.0.1", 0), Receiver)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base = f"http://127.0.0.1:{server.server_port}"

    try:
        with tempfile.TemporaryDirectory() as tmp:
            scan_folder = Path(tmp) / "scan-input"
            scan_folder.mkdir()
            (scan_folder / "broken.pdf").write_bytes(b"%PDF-1.4\n% deliberately broken\n")
            data = Path(tmp) / "data"
            data.mkdir()
            env = {k: v for k, v in os.environ.items() if not k.upper().startswith(("ITINV_", "SCAN_"))}
            empty = str(Path(tmp) / "empty")
            env.update(
                ITINV_AGENT_SERVER_URL=base + "/inventory", ITINV_AGENT_API_KEY=token,
                ITINV_SCAN_ENABLED="1", SCAN_AGENT_SERVER_BASE=base + "/scan", SCAN_AGENT_API_KEY=token,
                SCAN_AGENT_ROOTS=str(scan_folder), ITINV_AGENT_DATA_ROOT=str(data), NO_PROXY="*",
                ITINV_REBOOT_REMINDER_ENABLED="0", ITINV_OUTLOOK_SEARCH_ROOTS=empty,
                ITINV_SOFTWARE_INVENTORY_INTERVAL_HOURS="0", ITINV_SOFTWARE_STORE_APPS_ENABLED="0",
                ITINV_PORTABLE_SOFTWARE_PATHS=empty, ITINV_AGENT_HEARTBEAT_SEC="600",
                ITINV_AGENT_INTERVAL_SEC="3600")

            # Run 1: A cannot ingest (503), B is an empty .txt traversal.
            scenario.stage = "initial"
            proc = run_agent(exe, data, env)
            try:
                wait_for(lambda: (any((r["body"].get("result") or {}).get("phase") == "agent_outbox"
                                       and (r["body"].get("result") or {}).get("ingest_complete") is False
                                       for r in task_results(scenario, "A"))
                                  and any(r["body"].get("status") == "completed" for r in task_results(scenario, "B"))
                                  and not marker_file(data, "B").exists())
                                 or any(final_or_true(item) for item in task_results(scenario, "A")),
                         18, "A outbox progress, B completion/marker removal, or legacy premature completion")
            finally:
                stop_agent(proc)

            if scenario.errors:
                raise AssertionError("receiver errors: " + "; ".join(scenario.errors))
            a_results = task_results(scenario, "A")
            if any(final_or_true(item) for item in a_results):
                raise AssertionError("A reached final/ingest_complete=true while its only ingest was 503")
            progress = [item for item in a_results if (item["body"].get("result") or {}).get("phase") == "agent_outbox"]
            if not progress:
                raise AssertionError("A missing acknowledged/agent_outbox progress after 503")
            if not (progress[-1]["body"]["result"].get("local_incomplete")
                    == progress[-1]["body"]["result"].get("analysis_incomplete") == 1):
                raise AssertionError("A did not preserve local_incomplete=1")
            if (progress[-1]["body"].get("status") != "acknowledged"
                    or progress[-1]["body"]["result"].get("outbox_pending") != 1):
                raise AssertionError("A progress was not acknowledged with outbox_pending=1")
            b_results = task_results(scenario, "B")
            if len(b_results) != 1 or b_results[0]["body"].get("status") != "completed":
                raise AssertionError("B result was not posted exactly once as completed")
            if (b_results[0]["body"].get("result") or {}).get("ingest_complete") is not True:
                raise AssertionError("B empty traversal did not complete with ingest_complete=true")
            pending = pending_items(data)
            if len(pending) != 1:
                raise AssertionError(f"expected one raw pending item after 503, got {len(pending)}")
            initial_envelope = json.loads(pending[0].read_text(encoding="utf-8"))
            original_event = initial_envelope["payload"]["event_id"]
            next_attempt_at = initial_envelope.get("next_attempt_at", 0)
            while time.time() < next_attempt_at:
                time.sleep(0.05)

            # Restart: redelivery must not rescan; ingest ACK is checkpointed before result retry.
            scenario.stage = "redelivered"
            before_ingests = len(scenario.ingests)
            proc = run_agent(exe, data, env)
            try:
                wait_for(lambda: len(scenario.ingests) > before_ingests
                                 and any((r["body"].get("result") or {}).get("phase") == "server_processing"
                                         and (r["body"].get("result") or {}).get("ingest_complete") is True
                                         and r["response"] == 503
                                         for r in task_results(scenario, "A")),
                         18, "ACKed ingest then rejected server_processing result")
            finally:
                stop_agent(proc)
            accepted = [item for item in scenario.ingests if item["status"] == 200]
            if len(accepted) != 1 or accepted[0]["event_id"] != original_event:
                raise AssertionError("redelivery duplicated or changed the scan event")
            if pending_items(data):
                raise AssertionError("ACKed raw document remained pending")
            if not marker_items(data):
                raise AssertionError("task result marker did not survive result HTTP 503")
            first_server_processing = next(item for item in task_results(scenario, "A")
                                           if (item["body"].get("result") or {}).get("phase") == "server_processing")
            final_result = first_server_processing["body"]["result"]

            # Restart without tasks: a 200 success:false result ACK is not acceptance.
            scenario.stage = "falseack"
            result_count = len(task_results(scenario, "A"))
            proc = run_agent(exe, data, env, run_seconds=5)
            try:
                wait_for(lambda: len(task_results(scenario, "A")) > result_count
                                 and task_results(scenario, "A")[-1]["reply"].get("success") is False,
                         15, "success:false result retry")
                proc.wait(timeout=18)
            finally:
                stop_agent(proc)
            if proc.returncode != 0:
                raise AssertionError(f"falseack agent did not exit normally: {proc.returncode}")
            if len([item for item in scenario.ingests if item["status"] == 200]) != 1:
                raise AssertionError("result-only retry re-sent a document")
            if not marker_items(data):
                raise AssertionError("success:false incorrectly removed the result marker")

            # Restart without tasks: strict positive ACK removes the marker without another ingest.
            scenario.stage = "finalack"
            result_count = len(task_results(scenario, "A"))
            proc = run_agent(exe, data, env)
            try:
                wait_for(lambda: len(task_results(scenario, "A")) > result_count
                                 and task_results(scenario, "A")[-1]["reply"].get("success") is True
                                 and not marker_file(data, "A").exists(),
                         15, "positive final result ACK and marker removal")
            finally:
                stop_agent(proc)
            last = task_results(scenario, "A")[-1]["body"]["result"]
            for key in ("scanned", "queued", "skipped", "analysis_incomplete", "local_incomplete"):
                if last.get(key) != final_result.get(key):
                    raise AssertionError("final retry changed scan stats")
            if marker_items(data):
                raise AssertionError("positive result ACK did not remove the marker")
            if len([item for item in scenario.ingests if item["status"] == 200]) != 1:
                raise AssertionError("final result retry re-sent a document")

            # Another restart has no durable work and must produce no further A report.
            scenario.stage = "quiet"
            result_count = len(task_results(scenario, "A"))
            proc = run_agent(exe, data, env, run_seconds=5)
            try:
                wait_for(lambda: scenario.polls.get("quiet", 0) > 0, 10, "quiet-stage poll")
                proc.wait(timeout=18)
            finally:
                stop_agent(proc)
            if proc.returncode != 0:
                raise AssertionError(f"quiet agent did not exit normally: {proc.returncode}")
            if len(task_results(scenario, "A")) != result_count:
                raise AssertionError("acknowledged task result was reported again")

        # Permanent ingest failure in a fresh isolated tree becomes an explicit task failure.
        with tempfile.TemporaryDirectory() as tmp:
            scan_folder = Path(tmp) / "scan-input"
            scan_folder.mkdir()
            (scan_folder / "broken.pdf").write_bytes(b"%PDF-1.4\n% deliberately broken\n")
            data = Path(tmp) / "data"
            data.mkdir()
            env["SCAN_AGENT_ROOTS"] = str(scan_folder)
            env["ITINV_AGENT_DATA_ROOT"] = str(data)
            scenario.stage = "permanent422"
            proc = run_agent(exe, data, env)
            try:
                wait_for(lambda: any(r["body"].get("status") == "failed"
                                      and (r["body"].get("result") or {}).get("ingest_complete") is False
                                      for r in task_results(scenario, "C")),
                         18, "422 explicit failure")
            finally:
                stop_agent(proc)
            c_results = task_results(scenario, "C")
            if any(final_or_true(item) for item in c_results):
                raise AssertionError("422 task reached a successful/final result")
            failure = [item for item in c_results if item["body"].get("status") == "failed"]
            if not failure or failure[-1]["body"].get("error_text") != "OUTBOX_DELIVERY_FAILED":
                raise AssertionError("422 task did not fail with OUTBOX_DELIVERY_FAILED")
            if not dead_items(data):
                raise AssertionError("422 raw payload was not retained in dead_letter")
            if pending_items(data):
                raise AssertionError("422 raw payload remained pending after permanent failure")

        if scenario.errors:
            raise AssertionError("receiver errors: " + "; ".join(scenario.errors))
        print(json.dumps({
            "result": "ok",
            "stable_event_id": original_event,
            "ingest_posts": len(scenario.ingests),
            "result_posts": len(scenario.results),
            "http_sequence": scenario.events,
        }, sort_keys=True))
        return 0
    finally:
        server.shutdown()
        thread.join()
        server.server_close()


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except AssertionError as exc:
        print("FAIL: " + str(exc), file=sys.stderr)
        raise SystemExit(1)
