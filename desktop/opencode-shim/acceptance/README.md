# Model B live acceptance harness

Reproducible end-to-end acceptance for the OpenCode Model B integration:
real HUB Desktop -> WebView2 -> Broker -> AppContainer shim -> real DeepSeek model.

## Split release through the Desktop broker (Windows)

From the repository root, point `$releaseRoot` at the trusted build tree containing
`desktop/Hub.Desktop/bin` and `desktop/opencode-shim/acceptance/fixtures`. Use
the current Desktop test project and the package pair and metadata from that build:

```powershell
$env:HUB_TEST_SPLIT_RELEASE = (Resolve-Path (Join-Path $releaseRoot 'desktop/Hub.Desktop/bin/Release/net8.0-windows10.0.17763.0/win-x64')).Path
dotnet test desktop/Hub.Desktop.Tests/Hub.Desktop.Tests.csproj -c Release --filter 'FullyQualifiedName~ReleasePackagesStartAssistantWithoutOcr' --logger 'console;verbosity=normal'
```

Require one **executed** test, not a skip. For each ZIP the test checks the
expected HTTPS URL, then routes the request to a loopback-only HTTP/1.1 server
with proxies and redirects disabled. It cuts the first response after 64 KiB
with the full Content-Length, checks cleanup, retries explicitly and verifies
an offline reopen after stopping the listener. The bytes come from `package/`
and are verified against `publish/opencode/`. This does not check IIS or TLS. The real broker starts the sealed AppContainer,
uploads a DOCX, inspects it and receives a stock question via SSE. After the
stream closes, the stock session form endpoint must return the pending question.
Five missing values are supplied in groups of four and one. A manual save must
reject changed output, export the verified copy once and return the same receipt
after a fresh AppContainer opens the persistent session. Editing the saved copy
must not allow it to be silently replaced. Only then does the separate OCR ZIP
install and process page one of the scanned PDF. All documents, receipts and
SQLite state are temporary. The model is scripted on loopback. This does not
launch the graphical shell, install the MSI or contact a corporate service.

## Offline template handoff (Windows, no portal session)

```powershell
python -B scripts/benchmark/harness/template_handoff.py $agentZip $manifest
```

Use the matching ZIP and trusted build manifest described below and a Python
environment with `openpyxl` 3.1 and `python-pptx` 1.x. This checks the
agent without OCR: wait for `docs` to connect (shim readiness alone is insufficient),
upload synthetic DOCX, XLSX and PPTX in two chunks each, submit stock attachment
references and invoke the real `docs_inspect_template` and `docs_fill_template`.
The test reopens the generated copies and checks eight Word fields, two table records,
a named Excel range with a neighbouring formula, a named slide shape and byte-identical
originals. The corporate MCP is absent and model tool calls are scripted.
The separate `Desktop template` Chromium scenario in `chat-ai-reliability.spec.js`
checks the host dialog, real local API and file digest against a simulated WebView2.
Neither scenario exercises a live model or the installed application end to end.

## Offline reminder restart (Windows, no portal session)

From the repository root, supply the optional agent ZIP and the trusted
`desktop/opencode-shim/artifact-manifest.json` from the **same build**. The default
`artifacts/opencode/runtime` may be a different kit and is not used.

```powershell
python -B scripts/benchmark/harness/reminder_restart.py $agentZip $manifest
python -B scripts/benchmark/harness/reminder_restart.py $agentZip $manifest --recurring
```

The test validates the non-OCR package files, boots three real Bun processes with
`--persistent-sqlite` in one disposable workspace, and waits for a deadline with
the first process stopped. A paused reminder must wait for resume; a deleted one
must never run. The third process must see the same messages without duplicates.
The longer variant waits just over two minutes for two missed interval slots.
No clock changes or SQLite edits. The harness invokes the internal Automation API
directly; it does not expose it to WebView2. Model responses are scripted, MCP
servers are disabled and outbound network requests are refused. This is not a
test of the installed GUI, Windows sleep or background notification delivery.

For the full WebView2 and broker path, use the isolated
[Desktop PerfBench runbook](../../../documentation/hub-assistant/DESKTOP-PROFILE-RUNBOOK.md#напоминание-после-закрытия-desktop)
with `--pairs 0 --reminder`. It checks the original conversation, scheduler lease
release on shutdown, one overdue delivery and a second reopen without a model call.

## Live prerequisites

1. Backend running on `http://127.0.0.2:15176` (standard local environment).
2. HUB Desktop built in Release and started with WebView2 remote debugging enabled.
   The debugging endpoint plus frontend/backend URLs are passed through a state file:
   `{"cdp":"http://127.0.0.1:<port>","frontend":"http://127.0.0.2:15176/","backend":"http://127.0.0.2:15176"}`
3. A logged-in QA portal session inside that Desktop instance (the GUI requires auth).
   `modelb-acceptance.js` only accepts loopback URLs and refuses to navigate a
   WebView on a different origin.
4. Node.js on PATH; Playwright is resolved from `WEB-itinvent/frontend/node_modules`.

## Usage

Run from the repository root:

```
node desktop/opencode-shim/acceptance/modelb-acceptance.js <state-file.json> [scenario-filter]
node desktop/opencode-shim/acceptance/modelb-combined-attach.js <state-file.json>
node desktop/opencode-shim/acceptance/modelb-cancel-test.js <state-file.json>
node desktop/opencode-shim/acceptance/document-live-acceptance.js <state-file.json> [scenario-filter]
python desktop/opencode-shim/acceptance/mcp-document-inventory.py
```

`document-live-acceptance.js` drives the document-format matrix through the real
Desktop/OpenCode/model path. It records tool outcome stage, session/tool ids,
cards, workspace files and host-mediated publication evidence after every scenario
in `artifacts/acceptance-evidence/document-live-acceptance.json`. The scenario
filter is comma-separated; useful focused runs are `docx-create-edit`,
`xlsx-create-edit`, `pptx-create-edit`, `template-fill`, `pdf-create-edit`,
`eml-create-read`, `txt-csv-tsv-convert` and `document-review`.

`mcp-document-inventory.py` performs controlled direct MCP inventory and writes
machine-readable registration/schema/call evidence to
`artifacts/acceptance-evidence/document-mcp-inventory.json`. It uses an isolated
temporary workspace and fixtures, including the generated `template-order.docx`.

For an isolated search run, use `write-read,edit,glob,grep-probe` as the
scenario filter. The first two scenarios create and update `qa-note.txt` in
the current workspace. Glob and Grep require correlated successful tool
events with the expected filename and, for Grep, the expected matching
text. A missing result makes the driver exit nonzero.

- `modelb-acceptance.js` drives 9 scenarios: write-read, edit, glob, grep-probe,
  question (with a real GUI answer), subagent-explore, combined-mcp, negative-shell,
  negative-outside. The optional second argument is a comma-separated scenario filter.
- `modelb-combined-attach.js` attaches `fixtures/fixture-inventory.xlsx` through the
  real GUI upload pipeline, then requires document-MCP extraction plus stock write
  in one task; verifies `output/inventory-count.txt` on disk.
- `modelb-cancel-test.js` starts a long generation and cancels it through the UI.

Evidence (tool events, token usage, replies) lands in the gitignored
`artifacts/acceptance-evidence/`. File-state proof is checked with:

```
python desktop/opencode-shim/acceptance/verify-workspace-files.py qa-note.txt
```

Memory and CPU of the Desktop process tree (Desktop, WebView2, Bun, AgentTools)
are sampled with:

```
powershell -File desktop/opencode-shim/acceptance/memory-sampler.ps1 -DesktopPid <pid>
```

Use `-MaxSamples 3` for a bounded sanity check. `cpuCorePercent` is normalized
to one logical core (100% = one core); `cpuTracked` counts processes observed
in both samples. Short-lived children can be missed, so sampled CPU is a lower
bound. Capture idle and active samples from the same QA instance.

## Evidence model

Three independent evidence types per scenario:
1. SSE tool events captured transport-agnostically from the bridge traffic
   (the product SSE transport is never modified).
2. DOM state of the real GUI (tool chips, question forms, interruption markers).
3. Actual file state inside the AppContainer workspace profiles.

## Fixtures

`fixtures/` holds small generated office/pdf/text documents used by the combined
and document scenarios. They contain no real corporate data.
