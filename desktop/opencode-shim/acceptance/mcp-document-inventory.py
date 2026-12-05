import json, pathlib, queue, shutil, subprocess, tempfile, threading, time

ROOT = pathlib.Path(__file__).resolve().parents[3]
EXE = ROOT / "artifacts" / "opencode" / "runtime" / "agent-tools" / "Hub.AgentTools.exe"
REPORT = ROOT / "artifacts" / "acceptance-evidence" / "document-mcp-inventory.json"
FIXTURES = ROOT / "desktop" / "opencode-shim" / "acceptance" / "fixtures"
TEMPLATE_FIXTURE = FIXTURES / "template-order.docx"

workspace = pathlib.Path(tempfile.mkdtemp(prefix="hub-doc-mcp-inventory-"))
for name in ["fixture-office.txt", "fixture-office.csv", "fixture-office.tsv", "fixture-text.pdf"]:
    shutil.copy2(FIXTURES / name, workspace / name)
if TEMPLATE_FIXTURE.exists():
    shutil.copy2(TEMPLATE_FIXTURE, workspace / "template-order.docx")

proc = subprocess.Popen([str(EXE), "--workspace", "."], cwd=workspace, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8", errors="replace", bufsize=1)
responses = queue.Queue()
stderr_lines = []
threading.Thread(target=lambda: [responses.put(line) for line in proc.stdout], daemon=True).start()
threading.Thread(target=lambda: [stderr_lines.append(line) for line in proc.stderr], daemon=True).start()
next_id = 0

def request(method, params=None, timeout=30):
    global next_id
    next_id += 1
    ident = next_id
    proc.stdin.write(json.dumps({"jsonrpc":"2.0","id":ident,"method":method,"params":params or {}}, ensure_ascii=False) + "\n")
    proc.stdin.flush()
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            line = responses.get(timeout=max(0.1, deadline-time.time()))
        except queue.Empty:
            break
        if not line.strip():
            continue
        message = json.loads(line)
        if message.get("id") == ident:
            return message
    raise TimeoutError(method)

def notify(method, params=None):
    proc.stdin.write(json.dumps({"jsonrpc":"2.0","method":method,"params":params or {}}, ensure_ascii=False) + "\n")
    proc.stdin.flush()

def text_of(result):
    return "\n".join(item.get("text", "") for item in result.get("content", []) if item.get("type") == "text")

def call(tool, arguments, check=None):
    started = time.time()
    entry = {"tool": tool, "argumentsKeys": sorted(arguments), "sessionId": "direct-mcp", "toolCallId": f"direct-{len(results)+1}"}
    results.append(entry)
    try:
        response = request("tools/call", {"name": tool, "arguments": arguments}, timeout=45)
        entry["durationMs"] = round((time.time()-started)*1000)
        if "error" in response:
            entry.update(status="failed", failureStage="protocol_error", error=response["error"])
            return None
        result = response.get("result", {})
        text = text_of(result)
        entry["textPreview"] = text[:240]
        if result.get("isError"):
            entry.update(status="failed", failureStage="execution_error", error=text[:500])
            return None
        if check and not check(text):
            entry.update(status="failed", failureStage="invalid_result", error="controlled result validation failed")
            return None
        entry.update(status="success", failureStage="none")
        return text
    except Exception as exc:
        entry["durationMs"] = round((time.time()-started)*1000)
        entry.update(status="failed", failureStage="timeout_or_transport", error=str(exc)[:300])
        return None

results = []
inventory = {"generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "workspace": str(workspace), "server": {}, "tools": [], "calls": results}
try:
    init = request("initialize", {"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"hub-document-mcp-inventory","version":"1.0"}})
    inventory["server"] = init.get("result", {}).get("serverInfo", {})
    notify("notifications/initialized")
    listed = request("tools/list")
    tools = listed.get("result", {}).get("tools", [])
    inventory["tools"] = [{"name": t.get("name"), "registered": True, "schemaKeys": sorted((t.get("inputSchema") or {}).get("properties", {}).keys()), "required": (t.get("inputSchema") or {}).get("required", [])} for t in tools]

    has_valid = lambda text: '"valid":true' in text or '"valid": true' in text
    def payload(text):
        try:
            return json.loads(text)
        except Exception:
            return {}
    call("create_docx", {"path":"output/direct-memo.docx","title":"Контроль","paragraphs":["Исходный текст","Проверка документов проведена."]}, has_valid)
    call("read_document", {"path":"output/direct-memo.docx"}, lambda text: "Исходный текст" in payload(text).get("text", ""))
    inspection_text = call("inspect_document", {"path":"output/direct-memo.docx"}, lambda text: "paragraphs" in text)
    paragraphs = payload(inspection_text or "").get("inspection", {}).get("paragraphs", [])
    target = next((item for item in paragraphs if item.get("text") == "Проверка документов проведена."), {})
    docx_plan = json.dumps([{"op":"changeText","target":{"paraId":target.get("paraId", "auto-0002"),"expect":"Проверка документов проведена."},"with":"Проверка завершена.","mode":"Direct"}], ensure_ascii=False)
    call("edit_docx", {"path":"output/direct-memo.docx","outputPath":"output/direct-memo-edited.docx","planJson":docx_plan}, lambda text: '"committed":true' in text)
    call("create_xlsx", {"path":"output/direct-inventory.xlsx","rows":[["Предмет","Количество"],["Ноутбук","2"],["Монитор","3"]],"numericColumns":[2]}, has_valid)
    call("extract_tables", {"path":"output/direct-inventory.xlsx"}, lambda text: "Ноутбук" in json.dumps(payload(text), ensure_ascii=False))
    xlsx_plan = json.dumps([{"op":"setCell","target":{"sheetId":1,"address":"B2"},"value":"4","valueKind":"Number"}], ensure_ascii=False)
    call("edit_xlsx", {"path":"output/direct-inventory.xlsx","outputPath":"output/direct-inventory-edited.xlsx","planJson":xlsx_plan}, lambda text: '"committed":true' in text)
    pptx_plan = json.dumps([{"op":"insertSlide","slide":{"layout":"titleAndContent","title":"Отчёт","body":["Первый пункт"]}}], ensure_ascii=False)
    call("create_pptx", {"path":"output/direct-deck.pptx","planJson":pptx_plan}, lambda text: '"committed":true' in text or '"valid":true' in text)
    pptx_inspection_text = call("inspect_document", {"path":"output/direct-deck.pptx"}, lambda text: "slides" in text.lower() or "shape" in text.lower())
    pptx_paragraphs = payload(pptx_inspection_text or "").get("inspection", {}).get("paragraphs", [])
    pptx_target = next((item for item in pptx_paragraphs if "Первый пункт" in item.get("text", "")), {})
    pptx_edit_plan = json.dumps([{"op":"changeText","target":{"paraId":pptx_target.get("paraId", ""),"expect":"Первый пункт"},"with":"Проверка завершена","mode":"Direct"}], ensure_ascii=False)
    call("edit_pptx", {"path":"output/direct-deck.pptx","outputPath":"output/direct-deck-edited.pptx","planJson":pptx_edit_plan}, lambda text: '"committed":true' in text)
    call("create_pdf", {"path":"output/direct-report.pdf","title":"Отчёт","paragraphs":["Первая строка"],"addPageNumbers":True}, has_valid)
    call("read_pages", {"path":"output/direct-report.pdf","pages":"1"}, lambda text: "Отчёт" in json.dumps(payload(text), ensure_ascii=False) or "Первая" in json.dumps(payload(text), ensure_ascii=False))
    call("edit_pdf", {"path":"output/direct-report.pdf","outputPath":"output/direct-report-final.pdf","edit":{"operation":"watermark","watermarkText":"ЧЕРНОВИК","addPageNumbers":True}}, has_valid)
    call("convert_document", {"path":"fixture-office.csv","outputPath":"output/direct-csv.xlsx","conversion":"csv-to-xlsx"}, has_valid)
    if TEMPLATE_FIXTURE.exists():
        call("inspect_template", {"path":"template-order.docx"}, lambda text: "slots" in text.lower() or "scalar" in text.lower())
        call("fill_template", {"path":"template-order.docx","outputPath":"output/direct-order-filled.docx","scalarValues":[],"repeatingTables":[],"missingValueBehavior":"Empty","rejectUnknownValues":True}, lambda text: '"committed":true' in text or '"valid":true' in text)
    call("create_eml", {"path":"output/direct-letter.eml","subject":"Проверка","from":"sender@example.test","to":["recipient@example.test"],"textBody":"Подтвердите получение."}, has_valid)
    call("read_eml", {"path":"output/direct-letter.eml"}, lambda text: "Проверка" in json.dumps(payload(text), ensure_ascii=False))
    call("validate_artifact", {"path":"output/direct-memo-edited.docx"}, has_valid)
finally:
    inventory["stderrTail"] = stderr_lines[-8:]
    REPORT.parent.mkdir(parents=True, exist_ok=True)
    REPORT.write_text(json.dumps(inventory, ensure_ascii=False, indent=2), encoding="utf-8")
    try:
        proc.kill()
    except Exception:
        pass
print(json.dumps({"report": str(REPORT), "registered": len(inventory["tools"]), "failed": [r["tool"] for r in results if r.get("status") != "success"]}, ensure_ascii=False))
raise SystemExit(1 if any(r.get("status") != "success" for r in results) else 0)
