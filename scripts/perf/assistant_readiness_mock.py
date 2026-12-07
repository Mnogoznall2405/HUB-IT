"""OpenAI-compatible fixture; private listener and synthetic messages only."""

import argparse
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
from threading import Lock


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    log_lock = Lock()

    def log_message(self, *_args):
        pass

    def json_response(self, status, value):
        body = json.dumps(value).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self.json_response(200 if self.path == "/health" else 404, {"qa_mock": True})

    def do_POST(self):
        if self.path not in {"/api/v1/chat/completions", "/chat/completions"}:
            self.json_response(404, {"error": "unexpected path"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 8 * 1024 * 1024:
                raise ValueError
            payload = json.loads(self.rfile.read(length))
            user = next(message for message in reversed(payload["messages"]) if message["role"] == "user")
            parts = user["content"]
            text = parts if isinstance(parts, str) else " ".join(
                part.get("text", "") for part in parts if part.get("type") == "text"
            )
            match = re.search(r"\bHUBQA-ASK-([a-z0-9]+)\b", text)
            nonce = match.group(1) if match else None
            image_parts = sum(part.get("type") == "image_url" for part in parts) if isinstance(parts, list) else 0
        except (ValueError, TypeError, KeyError, StopIteration):
            self.json_response(400, {"error": "invalid synthetic fixture"})
            return

        base = {"id": "chatcmpl-hubqa", "created": 1, "model": payload.get("model", "qa-fixture")}
        answer = f"HUBQA-ACK-{nonce}" if nonce else "HUB QA"
        started = datetime.now(timezone.utc).isoformat(timespec="milliseconds")
        with self.log_lock, self.server.report.open("a", encoding="ascii") as log:
            log.write(json.dumps({
                "utc": started, "nonce": nonce, "tools": len(payload.get("tools") or []), "images": image_parts,
            }) + "\n")
        if not payload.get("stream"):
            self.json_response(200, {**base, "object": "chat.completion", "choices": [
                {"index": 0, "message": {"role": "assistant", "content": answer}, "finish_reason": "stop"},
            ], "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}})
            return

        def chunk(delta, finish=None):
            return "data: " + json.dumps({**base, "object": "chat.completion.chunk", "choices": [
                {"index": 0, "delta": delta, "finish_reason": finish},
            ]}) + "\n\n"

        body = (chunk({"role": "assistant", "content": answer}) + chunk({}, "stop") + "data: [DONE]\n\n").encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", required=True, type=Path)
    args = parser.parse_args()
    with ThreadingHTTPServer(("127.0.0.1", 18199), Handler) as server:
        server.report = args.report
        server.serve_forever()
