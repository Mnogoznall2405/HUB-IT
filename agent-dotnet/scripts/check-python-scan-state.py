"""Check file-history compatibility using Python 1.4.26, a published EXE and a loopback receiver."""

import argparse
import hashlib
import json
import os
import secrets
import subprocess
import sys
import tempfile
import threading
import time
from collections import Counter
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest.mock import patch


REPO = Path(__file__).resolve().parents[2]
ARTIFACTS = REPO / "agent-dotnet" / "artifacts"
TASK = "scan-history-roundtrip"
FORCE_TASK = "scan-history-forced"
RULES = ["internal_use_only"]
EXTENSIONS = [".txt"]
ACCEPT = {"new-analysis.txt", "new-selection.txt", "missing-hash.txt"}
RETRY = "transient.txt"
REJECT = "rejected.txt"


def check(exe, scratch):
    data, inputs = scratch / "data", scratch / "files"
    data.mkdir()
    inputs.mkdir()
    os.environ.update(ProgramData=str(data), TEMP=str(scratch), TMP=str(scratch))
    sys.path.insert(0, str(REPO))
    from agent_version import AGENT_VERSION
    from scan_agent import agent as scan

    assert AGENT_VERSION == "1.4.26"
    assert scan.STATE_PATH == data / "HUB-IT/ScanAgent/scan_agent_state.json"
    # Exercise the real state writer/reader and invalidation rules, not a translation.
    producer = scan.ScanAgent.__new__(scan.ScanAgent)
    producer.state = {"files": {}, "hashes": {}}
    producer.agent_id = scan._hostname().lower()
    scope = scan._analysis_scope(RULES, EXTENSIONS)
    for name in sorted(ACCEPT | {RETRY, REJECT, "unchanged.txt", "history-only.txt"}):
        file = (scratch if name == "history-only.txt" else inputs) / name
        file.write_text(f"Internal Use Only: synthetic fixture {name}", encoding="utf-8")
        if name in {RETRY, REJECT}:
            continue
        digest = hashlib.sha256(file.read_bytes()).hexdigest()
        initial_version = "older-rules" if name == "new-analysis.txt" else scan.ANALYSIS_VERSION
        initial_scope = scan._analysis_scope([], EXTENSIONS) if name == "new-selection.txt" else scope
        with patch.object(scan, "ANALYSIS_VERSION", initial_version):
            event = producer._build_event_id(file, digest, file.stat(), pattern_ids=RULES)
            producer._register_scanned(file, digest, file.stat(), event_id=event,
                                       source_kind="text", analysis_scope=initial_scope)
        producer.state["files"][scan._norm_path(file)]["extra_history"] = ["keep", name]
        if name == "missing-hash.txt":
            del producer.state["hashes"][digest]
    producer.state["extra_root"] = {"keep": True}
    scan._save_state(producer.state)
    original = scan._load_state()

    scan_key, inventory_key = secrets.token_hex(32), secrets.token_hex(32)
    stage = "first"
    polls = Counter()
    posts, errors = [], []

    class Receiver(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, status, obj):
            body = json.dumps(obj).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if not self.path.startswith("/scan/tasks/poll?") or self.headers.get("X-API-Key") != scan_key:
                errors.append("unexpected poll or key")
                return self.reply(403, {})
            polls[stage] += 1
            task = {"task_id": FORCE_TASK if stage == "forced" else TASK, "command": "scan_now",
                    "payload": {"agent_pattern_ids": RULES, "scan_extensions": EXTENSIONS, "force_rescan": stage == "forced"}}
            self.reply(200, {"tasks": [task] if stage != "restart" and polls[stage] == 1 else []})

        def do_POST(self):
            key = inventory_key if self.path == "/inventory" else scan_key
            if key != self.headers.get("X-API-Key"):
                errors.append("unexpected test key")
                return self.reply(403, {})
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if self.path == "/scan/ingest" and body.get("scan_task_id") == (FORCE_TASK if stage == "forced" else TASK):
                name = body["file_name"]
                file = Path(body["file_path"])
                if file.parent != inputs or body["agent_id"] != producer.agent_id:
                    errors.append("unexpected file or agent")
                    return self.reply(400, {})
                expected_id = producer._build_event_id(file, hashlib.sha256(file.read_bytes()).hexdigest(),
                                                       file.stat(), pattern_ids=RULES)
                if body["event_id"] != expected_id:
                    errors.append(f"{name}: event identity differs from Python")
                posts.append((stage, name, body["event_id"], body["metadata"].get("analysis_scope")))
                if name == REJECT:
                    return self.reply(422, {"success": False})
                if name == RETRY and stage == "first":
                    return self.reply(200, {"success": False})
            elif self.path not in {"/inventory", "/scan/heartbeat", f"/scan/tasks/{TASK}/result", f"/scan/tasks/{FORCE_TASK}/result"}:
                errors.append("unexpected request")
                return self.reply(404, {})
            self.reply(200, {"success": True})

    def verify_history(accepted_names):
        raw = json.loads(scan.STATE_PATH.read_text(encoding="utf-8-sig"))
        assert raw.get("extra_root") == {"keep": True}, "unknown Python state was lost"
        consumer = scan.ScanAgent.__new__(scan.ScanAgent)
        consumer.state = scan._load_state()
        rows = consumer.state["files"]
        for name in ("history-only.txt", "unchanged.txt"):
            key = scan._norm_path((scratch if name == "history-only.txt" else inputs) / name)
            if stage != "forced" or name == "history-only.txt":
                assert rows[key] == original["files"][key], f"{name}: unrelated history changed"
            else:
                assert rows[key]["event_id"] == original["files"][key]["event_id"] and rows[key]["extra_history"] == ["keep", name]
        for name in accepted_names | {"unchanged.txt"}:
            file = inputs / name
            assert consumer._already_scanned(file, file.stat(), analysis_scope=scope), f"{name}: Python cache miss"
            assert not consumer._already_scanned(file, file.stat(), analysis_scope="all"), f"{name}: false scope hit"
            if name in accepted_names:
                row = rows[scan._norm_path(file)]
                assert row["event_id"] == [item[2] for item in posts if item[1] == name][-1], f"{name}: wrong event"
                assert row["hash"] == hashlib.sha256(file.read_bytes()).hexdigest() and row["source_kind"] == "text"
                if name in ACCEPT:
                    assert row.get("extra_history") == ["keep", name], f"{name}: extra row fields were lost"
        for name in {RETRY, REJECT} - accepted_names:
            file = inputs / name
            assert scan._norm_path(file) not in rows, f"{name}: unaccepted document entered scan history"

    with HTTPServer(("127.0.0.1", 0), Receiver) as server:
        base = f"http://127.0.0.1:{server.server_port}"
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith(("ITINV_", "SCAN_"))}
        env.update(NO_PROXY="*", ITINV_AGENT_DATA_ROOT=str(data), ITINV_AGENT_SERVER_URL=base + "/inventory",
                   ITINV_AGENT_API_KEY=inventory_key, ITINV_SCAN_ENABLED="1", SCAN_AGENT_SERVER_BASE=base + "/scan",
                   SCAN_AGENT_API_KEY=scan_key, SCAN_AGENT_ROOTS=str(inputs), ITINV_REBOOT_REMINDER_ENABLED="0",
                   ITINV_OUTLOOK_SEARCH_ROOTS=str(scratch / "empty"), ITINV_PORTABLE_SOFTWARE_PATHS=str(scratch / "empty"),
                   ITINV_SOFTWARE_INVENTORY_INTERVAL_HOURS="0")
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            for stage in ("first", "restart", "forced"):
                subprocess.run([str(exe), "--allow-send", "--data-dir", str(data), "--skip-profiles", "--skip-outlook",
                                "--run-seconds", "5"],
                               cwd=scratch, env=env, check=True, timeout=35, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                assert polls[stage], f"{stage}: no poll"
                current = [e for e in posts if e[0] == stage]
                expected = ACCEPT | {RETRY, REJECT} if stage == "first" else {RETRY}
                if stage == "forced":
                    expected = ACCEPT | {RETRY, REJECT, "unchanged.txt"}
                actual = Counter(e[1] for e in current)
                assert actual == Counter(expected), f"{stage}: expected {sorted(expected)}, got {dict(actual)}"
                assert not errors, f"{stage}: {errors}"
                assert all(e[3] == scope for e in current), "wire scope differs from Python"
                verify_history(ACCEPT if stage == "first" else ACCEPT | {RETRY})
                if stage == "first":
                    queued, = scan.OUTBOX_PENDING_PATH.glob("*.json")
                    envelope = json.loads(queued.read_text(encoding="utf-8"))
                    assert envelope["payload"]["file_name"] == RETRY
                    wait = envelope["next_attempt_at"] - time.time()
                    assert wait < 15, "unexpected fixture backoff"
                    time.sleep(max(0, wait) + 0.1)
            retry_ids = [e[2] for e in posts if e[1] == RETRY]
            assert len(retry_ids) == 3 and len(set(retry_ids)) == 1
            assert not list(scan.OUTBOX_PENDING_PATH.glob("*.json")) and len(list(scan.OUTBOX_DEAD_PATH.glob("*.json"))) == 2
        finally:
            server.shutdown()
            thread.join()
    return {"result": "ok", "python": AGENT_VERSION, "reanalyzed": sorted(ACCEPT),
            "unchanged_skipped": True, "retry_cached_only_after_ack": True, "rejected_cached": False,
            "force_preserves_python_event_id": True}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("exe", type=Path)
    exe = parser.parse_args().exe.resolve(strict=True)
    if not __debug__ or os.name != "nt" or exe.name.lower() != "itinventagent.exe" or not exe.is_relative_to(ARTIFACTS):
        parser.error("use normal Python on Windows and a published ITInventAgent.exe under agent-dotnet/artifacts")
    if (exe.parent / ".env").exists():
        parser.error("use a test build directory without an .env")
    with tempfile.TemporaryDirectory() as temp:
        try:
            print(json.dumps(check(exe, Path(temp))))
        except AssertionError as error:
            raise SystemExit(f"FAIL: {error}") from error
