# HUB Assistant: memory & resource optimization program

Status: IN PROGRESS. Baseline measurement infrastructure validated; research fleet findings being integrated.
PR dependency: #131 (startup waterfall, CI green, mergeable) — memory work lands as separate small PRs.

## Baseline (owner-provided, MiB private)

| component | private MiB |
|---|---:|
| HUB Desktop without assistant | 213.75 |
| **HUB Desktop with assistant open** | **824.65** |
| after assistant closed | 222.91 |
| OpenCode/Bun | 465.04 |
| WebView2 renderers | 162.97 |
| WebView2 browser | 39.91 |
| WebView2 GPU | 31.64 |
| WPF/Broker | 57.12 |
| AgentTools/Document MCP | 31.20 |

Research target: 350–550 MiB total with assistant open, no functionality loss. Not a fitting exercise — rejected optimizations get documented as rejected.

## Measurement infrastructure

`run_assistant_readiness.py --sample-interval N` captures per-role private/rss/cpu/io/handles into
`processes.jsonl` per attempt, with WebView2 role decomposition (renderer/gpu/utility/browser),
bun.exe, hub.desktop.exe, hub.agenttools.exe, hub.documents.worker.exe. Cold-profile pairs isolate
startup; steady-state needs timed soak extension (backlog item).

## Research directions (fleet findings integrated below as they land)

1. OCR security + lifecycle verification (PR gate) — agent findings pending
2. OpenCode/Bun subsystem inventory — pending
3. MCP catalog memory — pending
4. Vision/Photon lazy init — pending
5. WebView2/frontend memory — pending
6. Broker/IPC copy chain — pending

## Verification gates for every optimization

- functional: readiness harness faults 7/7 + smoke; OCR real-unit test; security suite 18/18
- security: no integrity/lifecycle regression (see OCR gate), RBAC untouched, ownership checks intact
- measurement: A/B pairs >= 10 per change, private bytes + peak + CPU + IO, honest ledger


## First measured decomposition (2026-12-07, final artifacts of PR #131, QA harness cold fresh)

`C:/Temp/perf-mem-smoke/readiness-3e3542bd2f/01-fresh-normal/processes.jsonl` — peak == steady at +11.2 s (17 samples, 1 s interval, probe completes fast so true idle steady-state is NOT yet captured — measurement limitation):

| role | private MiB (harness, post-strip build) | owner baseline MiB (installed, pre-opt build) |
|---|---:|---:|
| bun.exe (OpenCode) | 358.1 | 465.04 |
| WebView2 renderer | 218.1 | 162.97 |
| hub.desktop.exe (WPF/Broker) | 58.7 | 57.12 |
| WebView2 browser | 39.4 | 39.91 |
| hub.agenttools.exe | 30.4 | 31.20 |
| WebView2 utility | 28.8 | — |
| WebView2 gpu | 27.3 | 31.64 |
| other+crashpad | 14.7 | — |
| **total** | **~776** | **824.65** |

Caution: not apples-to-apples — baseline was measured on the installed app in real usage, harness is cold-profile first-message. Bun −107 MiB vs baseline MAY partly reflect the models.dev snapshot strip (−10.7 MiB parse+heap expected only) plus measurement conditions — DO NOT claim yet. Required: measure the pre-optimization build in the same harness for honest A/B. Renderer 218 > baseline 163 needs explanation (QA page content? first-run JIT? measurement timing?).

## Handoff state (2026-12-07 ~09:30)

Completed this session:
- PR #131 verified: head a4caeeff2 (QA credential rename incorporated), CI all green, mergeable
- Memory measurement path validated end-to-end (--sample-interval works, role decomposition correct)
- Research fleet launched (6 background explore agents): OCR security+lifecycle, OpenCode subsystems, MCP memory, Vision/Photon, WebView2 memory, IPC copy chain — findings pending integration below. Agent IDs for read_subagent in continued session: OCR-security=924ca283, opencode-subsystems=983bab10, mcp-memory=94c8476d, vision-photon=404a3659, webview2=0666507e, ipc-copies=0b372719

Next actions in priority order:
1. Integrate fleet findings into this document; verify agent claims against evidence
2. OCR security gate verdict (PR #131 completion item) — agent report + spot-check
3. Honest A/B: measure PRE-optimization build in harness vs current (baseline truth)
4. Steady-state/idle measurement extension (probe completes too fast for idle capture)
5. Live acceptance re-run: OCR, Vision, MCP, documents, websearch/webfetch (PR gate)
6. Full cold/warm matrix on final artifacts (PR gate)
7. Then execute memory optimizations as small separate PRs per the fleet findings
