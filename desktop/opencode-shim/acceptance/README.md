# Model B live acceptance harness

Reproducible end-to-end acceptance for the OpenCode Model B integration:
real HUB Desktop -> WebView2 -> Broker -> AppContainer shim -> real DeepSeek model.

## Prerequisites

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
