"""OpenAI-compatible fixture; private listener and synthetic messages only."""

import argparse
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
from threading import Lock


def document_step(payload, text):
    """Advance only on the real tool results; never supply a substitute input path."""
    source = re.search(r"Attached file: `(input/[0-9a-f]{32}\.docx)`", text)
    tools = {tool["function"]["name"] for tool in payload["tools"]}
    if not source or not {"docs_inspect_template", "question", "docs_create_docx", "docs_fill_template"} <= tools:
        raise ValueError("missing file or tools")
    results = [str(item["content"]) for item in payload["messages"] if item["role"] == "tool"]
    if not results:
        return "docs_inspect_template", {"path": source[1]}
    if len(results) == 1 and "DepartmentName" in results[0]:
        return "question", {"questions": [{
            "header": "Подразделение", "question": "Какое подразделение указать в приказе?",
            "options": [{"label": name, "description": ""} for name in ("Снабжение", "Бухгалтерия")],
        }]}
    if len(results) == 2 and "Снабжение" in results[1]:
        return "docs_create_docx", {"path": "output/report.docx", "title": "Черновик", "paragraphs": ["QA"]}
    if len(results) == 3 and "output/report.docx" in results[2]:
        values = {
            "EmployeeName": "Мария Орлова", "EmployeePosition": "Инженер", "ManagerName": "Анна Климова",
            "DepartmentName": "Снабжение", "DocumentNumber": "QA-38", "DocumentDate": "03.12.2026",
            "CityName": "Москва", "SubjectMatter": "Передача оборудования",
        }
        row = {"Item": "Монитор", "Quantity": "2", "Amount": "45000"}
        return "docs_fill_template", {
            "path": source[1], "outputPath": "output/final-report.docx",
            "scalarValues": [{"name": k, "value": v} for k, v in values.items()],
            "repeatingTables": [{"tablePath": "table#0", "templateRowIndex": 1,
                                 "records": [{"fields": [{"name": k, "value": v} for k, v in row.items()]}]}],
            "missingValueBehavior": "Fail", "rejectUnknownValues": True,
        }
    if len(results) == 4 and "output/final-report.docx" in results[3]:
        return None
    raise ValueError("unexpected document result")


def reminder_step(payload, nonce):
    results = [str(item["content"]) for item in payload["messages"] if item["role"] == "tool"]
    if results:
        if len(results) != 1 or "active" not in results[0] or "nextDueAt" not in results[0]:
            return None, "Не удалось проверить таймер."
        return None, f"Напоминание для заявки №{nonce} установлено в этом чате."
    if not any(t["function"]["name"] == "execute" for t in payload["tools"]):
        return None, "Нет инструмента для напоминаний."
    due = datetime.now(timezone(timedelta(hours=3))) + timedelta(seconds=20)
    timer = {
        "name": "Напоминание: проверить заявку",
        "trigger": {"type": "at", "at": due.strftime("%Y-%m-%dT%H:%M:%S"), "tz": "Europe/Moscow"},
        "action": {"type": "prompt", "prompt": f"Напомни проверить заявку №{nonce}."},
    }
    code = ("const existing = await tools.automation.list({});\n"
            "if (existing.automations.length !== 0) return 'Unexpected existing timer';\n"
            f"return await tools.automation.create({json.dumps(timer)})")
    return ("execute", {"code": code}), ""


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
            order = re.search(r"^(?:Бланк: )?Заполни бланк на командировку: заявка №([a-f0-9]{12})\.", text)
            reminder = re.fullmatch(r"Напомни через 20 секунд проверить заявку №([a-f0-9]{12})\.", text)
            delivery = re.fullmatch(r"Напомни проверить заявку №([a-f0-9]{12})\.", text)
            match = order or reminder or delivery or re.search(r"\bHUBQA-ASK-([a-z0-9]+)\b", text)
            nonce = match.group(1) if match else None
            image_parts = sum(part.get("type") == "image_url" for part in parts) if isinstance(parts, list) else 0
        except (ValueError, TypeError, KeyError, StopIteration):
            self.json_response(400, {"error": "invalid synthetic fixture"})
            return

        base = {"id": "chatcmpl-hubqa", "created": 1, "model": payload.get("model", "qa-fixture")}
        answer = f"HUBQA-ACK-{nonce}" if nonce else "HUB QA"
        step = None
        if reminder and payload.get("tools"):
            step, answer = reminder_step(payload, nonce)
        if delivery:
            answer = f"Пора проверить заявку №{nonce}."
        if order:
            answer = "Приказ на командировку"
        if order and payload.get("tools"):
            try:
                step = document_step(payload, text)
                answer = "Заполнил приказ № QA-38. Подразделение — Снабжение. Готовый файл: `final-report.docx`."
            except ValueError:
                answer = "HUBQA-DOCS: unexpected tool result"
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

        delta = {"role": "assistant", "content": answer}
        if step:
            name, arguments = step
            delta = {"role": "assistant", "tool_calls": [{
                "index": 0, "id": "call_" + name, "type": "function",
                "function": {"name": name, "arguments": json.dumps(arguments, ensure_ascii=False)},
            }]}
        body = (chunk(delta) + chunk({}, "tool_calls" if step else "stop") + "data: [DONE]\n\n").encode()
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
