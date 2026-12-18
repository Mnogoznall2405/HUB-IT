"""Measure one real scan_now per disposable agent, from loopback poll to final result."""

import argparse
import json
import os
import runpy
import secrets
import statistics
import subprocess
import tempfile
import threading
import time
from email import policy
from email.parser import BytesParser
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path


def scan(exe, folder, cases, hits=None, *, check_incomplete=False):
    start = end = None
    full = threading.Event()
    done = threading.Event()
    token = secrets.token_hex(32)
    seen = {}
    errors = []

    class Receiver(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, obj):
            self.send_response(200)
            self.end_headers()
            self.wfile.write(json.dumps(obj).encode())

        def do_GET(self):
            nonlocal start
            if self.headers.get("X-API-Key") != token or not self.path.startswith("/scan/tasks/poll?"):
                self.send_error(403)
                return
            if start is None:
                start = time.perf_counter()
                self.reply({"tasks": [{"task_id": "fixture", "command": "scan_now",
                                       "payload": {"force_rescan": True, "scan_extensions": [".pdf"]}}]})
            else:
                self.reply({"tasks": []})

        def do_POST(self):
            nonlocal end
            if self.headers.get("X-API-Key") != token:
                self.send_error(403)
                return
            raw = self.rfile.read(int(self.headers["Content-Length"]))
            try:
                if self.path == "/inventory":
                    if json.loads(raw)["report_type"] != "full_snapshot":
                        raise ValueError("unexpected inventory event")
                    full.set()
                elif self.path.startswith("/scan/ingest"):
                    if self.path == "/scan/ingest/pdf-slice":
                        mime = BytesParser(policy=policy.default).parsebytes(
                            b"Content-Type: " + self.headers["Content-Type"].encode() + b"\r\n\r\n" + raw)
                        fields = {p.get_param("name", header="content-disposition"): p.get_payload(decode=True)
                                  for p in mime.iter_parts()}
                        item = json.loads(fields["metadata_json"])
                        if not fields["pdf_slice"].startswith(b"%PDF") or item["source_kind"] != "pdf_slice":
                            raise ValueError("bad multipart slice")
                    else:
                        item = json.loads(raw)
                        if item["source_kind"] != "analysis_incomplete":
                            raise ValueError("unexpected JSON ingest")
                    path = Path(item["file_path"])
                    if path not in cases or path in seen or item["scan_task_id"] != "fixture":
                        raise ValueError("unexpected file or duplicate delivery")
                    if item["file_hash"] != cases[path][0]:
                        raise ValueError("wrong input digest")
                    seen[path] = item["source_kind"]
                    if hits is not None:
                        hits[path.stem] = sorted({hit["pattern"] for hit in item.get("local_pattern_hits", [])})
                elif self.path == "/scan/tasks/fixture/result":
                    data = json.loads(raw)
                    result = data["result"]
                    if (data["status"] == "acknowledged" and result.get("phase") in ("agent_outbox", "local_scan")
                            and result.get("ingest_complete") is False):
                        self.reply({"success": True})
                        return
                    finished = data["status"] == "completed" or (
                        data["status"] == "acknowledged" and result.get("phase") == "server_processing"
                        and result.get("ingest_complete") is True)
                    if not finished or len(seen) != len(cases):
                        raise ValueError("scan did not deliver all fixtures")
                    if check_incomplete:
                        incomplete = sum(value == "analysis_incomplete" for value in seen.values())
                        if any(result.get(field) != incomplete for field in ("analysis_incomplete", "local_incomplete")):
                            raise ValueError("task lost the count of incomplete documents")
                    end = time.perf_counter()
                    done.set()
                elif self.path != "/scan/heartbeat":
                    raise ValueError("unexpected endpoint")
                self.reply({"success": True})
            except Exception as exc:
                errors.append(type(exc).__name__ + ": " + str(exc))
                self.send_error(400)
                done.set()

    with tempfile.TemporaryDirectory() as data, HTTPServer(("127.0.0.1", 0), Receiver) as server:
        base = f"http://127.0.0.1:{server.server_port}"
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith(("ITINV_", "SCAN_"))}
        env.update(ITINV_AGENT_SERVER_URL=base + "/inventory", ITINV_AGENT_API_KEY=token,
                   ITINV_SCAN_ENABLED="1", SCAN_AGENT_SERVER_BASE=base + "/scan", SCAN_AGENT_API_KEY=token,
                   SCAN_AGENT_ROOTS=str(folder), ITINV_AGENT_DATA_ROOT=data, NO_PROXY="*",
                   ITINV_SOFTWARE_INVENTORY_INTERVAL_HOURS="0", ITINV_PORTABLE_SOFTWARE_PATHS=str(Path(data) / "empty"),
                   ITINV_REBOOT_REMINDER_ENABLED="0", ITINV_OUTLOOK_SEARCH_ROOTS=str(Path(data) / "empty"))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        with subprocess.Popen([str(exe), "--allow-send", "--skip-profiles", "--skip-outlook", "--data-dir", data,
                               "--run-seconds", "90"],
                              cwd=data, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                              creationflags=subprocess.CREATE_NO_WINDOW) as proc:
            try:
                if not done.wait(60) or errors or not full.wait(20):
                    raise RuntimeError(errors or "local scan/Inventory did not complete")
                if seen[folder / "broken.pdf"] != "analysis_incomplete":
                    raise ValueError("bad PDF reported as complete")
                return round(1000 * (end - start), 2)
            finally:
                if proc.poll() is None:
                    proc.terminate()
                    proc.wait(timeout=10)
                server.shutdown()
                thread.join()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("compressed", type=Path)
    parser.add_argument("candidate", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--check-incomplete", action="store_true", help="verify incomplete counts for the candidate")
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[1] / "artifacts"
    exes = [p.resolve(strict=True) for p in (args.compressed, args.candidate)]
    if not all(p.is_relative_to(root) for p in exes):
        parser.error("only isolated benchmark builds under agent-dotnet/artifacts are accepted")
    rows = [[], []]
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp)
        cases = runpy.run_path(str(Path(__file__).with_name("compare-worker-bundles.py")))["corpus"](folder)
        for i in range(7):
            for j in ([0, 1] if i % 2 == 0 else [1, 0]):
                elapsed = scan(exes[j], folder, cases, check_incomplete=(j == 1 and args.check_incomplete))
                if i:
                    rows[j].append(elapsed)
    with args.output.open("x", encoding="utf-8") as file:
        json.dump(dict(zip(("compressed_ms", "candidate_ms"), rows)), file)
    print("samples:", rows, "medians:", [statistics.median(row) for row in rows])
