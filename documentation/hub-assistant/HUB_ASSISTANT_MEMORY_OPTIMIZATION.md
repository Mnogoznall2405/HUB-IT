## Security gate status update (2026-12-07, post-review-fixes)

PR #131 tip `5b0adac08`. Independent review residual findings CLOSED:
- genuine pin immutability (read-only wrapper + defensive copies)
- no-launch proof wired through lazy executor (no longer vacuous)
- disposed-executor error contract translated to provisioning-disposed
- direct OCR mode hardened: worker pin mandatory; brokered OCR is the only production surface (direct mode documented non-production residual)
- dead OcrWorkerSha256 slot removed from artifact set record
- validator pin-extraction test coverage added (standalone fixture, exact paths/sizes/hashes)

Evidence on final state: tamper matrix 21/21 green (incl. dispose race, validator extraction);
full regression 2644/2644 green pre-strip + compile-verified post-strip; real-artifact OCR 8/8 green;
publish artifacts rebuilt post-fixes; 30 cold + 30 warm readiness matrix launched against final artifacts.

Harness reconstruction (final, validated): seed credentials are the documented test-only fixture
values from WEB-itinvent/frontend/e2e/stack/local_backend.py (read them there, never copy into docs);
gui-public=artifacts/readiness-public, frontend-dist=fresh `npm run build` output of WEB-itinvent/frontend
(WARNING: artifacts/readiness-gui is NOT the portal - it is a byte-identical copy of the assistant GUI
index, passing it as frontend-dist makes the portal never reach /login; build the real portal),
vite/playwright from WEB-itinvent/frontend/node_modules, artifact-root=artifacts/opencode,
desktop=PerfBench exe path (not publish dir; must embed HUB_DESKTOP_PERF_BENCH marker).
--out dir must pre-exist.

Residual accepted risks (documented, non-blocking): same-user scratch writability (outside declared threat model),
direct-mode dependency-tree verification (production-unreachable, pin now mandatory), NTFS ADS theoretical vector,
stale-profile janitor absent (disk hygiene only).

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

## Handoff state (2026-12-07 ~15:40, post-merge)

**PR #131 MERGED to main. Final merge SHA: `df3b5f047211c76d0607ea7c6f16654477c16c9e`** (merge commit; branch tip was `9b4f95bff`).

Stage-1 closure evidence: targeted re-verification of the three single-send timeouts under documented host load (RAM 81%, CPU ~16%): all required scenarios green — fresh 7 enter, fresh 13 enter, resume 7 button, resume 13 button. No lost/duplicated messages in any run (promptPosts==1, sessionPosts correct, userMessage==1 assertions; all 20 successful-run nonces present in mock.jsonl). Root-cause finding on original timeouts: failed nonces NEVER reached the mock shim (0 entries vs 2 for successful) — submit-path failure, not slow rendering; enter-action correlation observed (4/4 historical fails on action=enter, button 58/58 clean) but not reproduced in 23 instrumented targeted launches at same load — zero single-send timeouts. Instrumented probe diagnostics now available in C:/Temp/instr_probe.cjs (sendTimeoutDiag capture) for future harness hardening; not committed pre-merge to keep the branch frozen.

**MEMORY PROGRAM — next concrete steps (owner stage order):**
1. Stage 3 baseline FIRST: comparable A/B measurement harness — (a) original main pre-startup-optimization, (b) new main post-#131 (df3b5f04), (c) clean upstream OpenCode same version, (d) lean variant builds. Same conditions/history/models/tools/scenarios. Steady-state at 30s/1m/5m/15m. Split JS heap / native / Private Bytes / Private Working Set / CPU / peak.
2. Stage 4 variant ladder V0..V5 per owner spec — physical import/dependency exclusion, not config flags. Preserve agent loop, MCP, docs, OCR, Vision, websearch, webfetch, history, streaming, approval, cancellation. Minimal upstream patches, no agent-architecture fork.
3. Stage 5 backend schema cache + compaction tool-schema exclusion with token measurements.
4. Stage 6 IPC/WebView2 items only after OpenCode pruning.
5. Every change: separate small PR from current main, A/B measured, merge only after review. Single comparative report with actual before/after numbers.

Key measurement prerequisites already in tree: PerfBench harness (`scripts/desktop/run-performance-benchmark.ps1`), PID-scoped sampling support in readiness harness (`--sample-interval`), research findings sections below (agents 0b372719 broker/IPC, 983bab10 OpenCode/Bun subsystems, 94c8476d MCP catalog, 0666507e WebView2, 404a3659 Vision/Photon). Baseline numbers section at top of file.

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


## FINDINGS: Broker/IPC copy chain (agent 0b372719, verified file:line evidence)

Main conclusion: cost is not postMessage itself but multiple full materializations of the same payload across processes. Protocol change NOT required — biggest wins are implementation discipline: streaming spools, bounded backpressure, ownership-safe buffers.

Key structural facts:
- Upload path: 64 KiB chunks, 8 MiB file limit. shim hub-documents accumulates chunks[] + final Buffer.concat = 2 full copies in Bun heap (16 MiB for 8 MiB file). Evidence: 0003-hub-document-transfer.patch:54-85
- One 64 KiB chunk = 9 materialization points before broker pipe (slice/arrayBuffer/binary string/base64/structured clone/WebView2 JSON/.NET string/JsonElement string/decoded byte[])
- OCR input PDF: minimum 3 full managed copies (LoadedDocument.Bytes + second File.ReadAllBytes + pipe server input) — DocumentToolService.cs:1157-1175, DocumentOcrPipeline.cs:121-127, BrokeredOcrPipeServer.cs:129-138
- OCR output: minimum 2 full managed copies before parse, despite wire format already being length+raw-bytes — OpenCodeBrokeredOcrExecutor.cs:315-330, BrokeredOcrPipeClient.cs:42-48
- LLM egress: broker fully buffers body + ToArray copy = up to 12 MiB per 6 MiB multimodal body — OpenCodePipeBroker.Egress.cs:157-170,233-235
- SSE: pipe-shim does NOT whole-buffer responses (good), but one SSE event block can be up to 8 MiB atomic unit in projector; WebView2 host posting has NO backpressure — can queue nearly whole response as base64 JSON strings in UI queue (~21 MiB UTF-16 for 8 MiB response) — DesktopBridgeHost.cs:401-428,1748-1756
- MCP/tool results multiplier: .NET result + MCP JSON + opencode object + model stringify + SQLite + hydrated base64 + SSE + GUI state — publish-llm-event.ts:88-91, session/blob.ts:106-116

### Prioritized opportunities (P0 first)

1. P0 incremental upload spool in hub-documents.ts (write chunks to temp file incrementally, hash incrementally, rename on last) — saves ~8-16 MiB retained per large upload; low/medium risk; keep atomic visibility+cleanup+limits
2. P0 bounded backpressure Desktop pump to WebView2 posting (bounded outbound queue/window per request) — converts potential ~20+ MiB queued base64 into bounded few hundred KiB; must not deadlock UI
3. P0 OCR input streaming: reuse verified bytes, streaming write with incremental SHA256 to invocation file — saves 16-24 MiB managed peak per 8 MiB PDF; hash valid only at EOF, worker starts after full verify
4. P0 OCR output streaming broker to client direct to temp jsonl (same length+raw-bytes contract) — saves up to 16 MiB per 8 MiB result
5. P1 remove duplicate .NET copies in pipe write path (ToArray in validation, write-pump defensive copy, immutable ReadOnlyMemory ownership) — allocation churn x128 chunks
6. P1 JsonElement.GetBytesFromBase64 instead of GetString+Convert.FromBase64String — saves ~170 KiB UTF-16 per 64 KiB chunk; low risk
7. P1 SSE block coalescing up to 16 KiB per responseData — fewer postMessages/clones; keep ordering, never mix partial blocks
8. P1 egress body spool to temp file or StreamContent — saves 6-12 MiB per multimodal request; keep byte cap+cancellation+host-side auth injection
9. P2 DocumentToolService stream-once with incremental hash into parsers (seekable stream where required)
10. P2 MCP media refs without eager base64 hydration; bounded projection of bulky tool outputs (keep ownership/session checks)
11. P2 release attachment ArrayBuffers after postMessage in composer

Verification method needed before optimization: baseline capture for upload-8MiB/OCR-20pg/multimodal-6MiB/MCP-large-output/long-SSE scenarios with memory-sampler; compare peak/private per process.


## FINDINGS: OpenCode/Bun subsystems (agent 983bab10, verified)

CRITICAL GAP: `plugins: []` disables only external package plugins — built-in plugins still ALL activate on first Location boot. Hardcoded lists plugin/internal.ts:210-281 include ~30 provider plugins, browser integration, video/machine/codemode tools, git plugins. Smoke timeline: bun 4.8 MiB at spawn, 106.6 after bundle read, 333.7 one second later — bundle compile + service/plugin activation dominate.

Already disabled/eliminated: models.dev payload (0008, major win done), filewatchers/fff (config), LSP (absent in v2), CLI/TUI/desktop (not entrypoints), external plugins, Photon (already lazy), auto-update. Shim enforces exactly-one-provider, update disable, automations/snapshots off (patch 0001:371-463).

Top elimination candidates (small upstream patches, accepted mechanism):
1. HUB built-in plugin allowlist + PHYSICAL import pruning (activation-skip alone does not reduce parse/compile memory) — highest-confidence large win; validate catalog/session/MCP/documents/permissions. Risk medium-high: ordering/hidden deps.
2. Provider plugin+package pruning: 30 provider plugins for exactly 1 used provider (openai-compatible); builtins map provider.ts:31-194 reduce to openai-compatible only. Shim already rejects non-hub provider configs — unusually safe. Most plausible remaining fixed-cost lever.
3. Editor/execution tool surface removal: shell/PTY/edit/write/patch/machine/codemode/video/automation/browser/git tools (services still instantiate: routes.ts:81-83, instance.ts:89-98) — keep minimal workspace filesystem for document transfer.
4. Stub global control planes: VideoGeneration (polls every 5s! video-generation.ts:311-315), Push* (fibers+subscriptions), BrowserTunnel, Machines/Identity, V1Migration — routes.ts:71-121.
5. Finish models.dev dead-code elimination (caveat: patch 0007 was ineffective server-side — routes.ts:187 replaces the node; 0008 did the real work).

Measurement methodology required: variant builds differing in ONE pruning dimension each, n>=10 paired samples; separate bundle parse/eval from service activation (private bytes at spawn/after ready/after catalog/after first prompt + peak + bundle size).

## FINDINGS: MCP catalog memory/tokens (agent 94c8476d, verified)

Config confirmed: codemode:false + protocol legacy for both servers (OpenCodeAssistantRuntime.cs:176-211) — deliberate decision: direct tool exposure for DeepSeek quality. Catalog fixed by policy (mcp.use * deny + allow hub/docs only).

TOKEN cost dominant: all ~84 tools (66 hub + 18 docs) serialize into EVERY model request at EVERY agent step (~20-30k tokens/request). Document scenario 8-12 steps = 160-350k tokens just repeating schemas. Compaction requests also carry full catalog (compaction.ts:891-898) despite no-tool-use instruction. Per-step schema re-serialization+deep-copy sanitization = ~75-95 KiB garbage per step (tool-schema.ts:103-109, compaction.ts:1289).

MEMORY: 4+ simultaneous copies of each server catalog (raw/sanitize/connected/server-tagged/registry) ~1.5-2.5 MB heap held for process lifetime (idleTimeToLive infinity, location-services.ts:165). Hub.AgentTools.exe separate .NET process 30-60 MB resident — biggest single MCP-tract item, not catalog-related. Docs server duplicates every result: structuredContent + JSON text in content[0] (UseStructuredContent=true, HubDocumentToolsMcpTests.cs:59-64) — 2x wire+parse per call.

Backend: full pydantic schema rebuild per tools/list per client connect (~60 KiB JSON, mcp.py:724, base.py:51-57) — cacheable nearly to zero (schemas static per class; RBAC filter per-user preserved).

Verified negatives: title generation carries no catalog; session switch does not recreate MCP connections (per-Location not per-session); no re-listing storms; websearch is call-proxy without listing.

Priorities:
1. P0 cache pydantic schemas backend (cheap, safe)
2. P0/P1 strip tools from compaction requests (upstream patch, pure saving, low risk)
3. P1 merge 6 itinvent.directory.* into one kind-param tool + similar pairs; compress verbose Russian descriptions 30-40% — needs DeepSeek tool-selection A/B quality check
4. P2 upstream memoization of schema sanitization (CPU/GC)
5. P2 strip docs outputSchema at registration + evaluate UseStructuredContent=false (verify result.structured path first)
6. P3 lazy/deferred exposure NOT worth it — snapshot must exist before first request; invest in catalog reduction instead. Hub.AgentTools.exe footprint as separate backlog line.


## FINDINGS: WebView2/frontend memory (agent 0666507e, verified)

Positive surprises (verified, no action): real timeline virtualization exists (@tanstack/solid-virtual, overscan 2, offscreen unmounted); portal does NOT retain conversation copy (bounded metadata only, opencodeFrameBridge.js:877-881); iframe DESTROYED on navigation away + broker revoked (AiAgent.jsx:270-278); detached-DOM risk low (WeakMaps, cleanup in markdown.tsx:1317-1342); IndexedDB drafts already lazy/chunked.

Real costs:
1. Eager GUI module graph: index.html preloads 39 modules + main hub chunk (5-15 MiB est). Employee lockdown HIDES settings/automation/routes but they still load — patch 0009 vs GUI-BUILD/index.html:18-57.
2. Markdown worker: lazy START but never idles out (markdown-worker-machine.ts:65-68 — no idle transition). Once any markdown renders: full pipeline loads — @pierre/highlights WASM (80 languages, wasm init at import) + KaTeX static (marked-parser.tsx:1-2). Worker asset ~0.6-0.8 MiB minified. Restored session preloads immediately (message-timeline.tsx:136-140).
3. Pierre/diff worker pools: poolSize 2 x potentially 2 pools = 4 workers, each with duplicated highlighter state; permanent singletons (pierre/worker.ts:5-45). 3-8 MiB after diffs.
4. Layered transcript/render caches: Solid store + worker projections + main-thread mirror + 200-entry markdown LRU (raw+src+html each, markdown-cache.tsx:17-20,397,540) + 200 highlight streams + 64 fragment cache. 1-10+ MiB content-dependent.
5. localStorage in-memory mirror bounded 8 MiB duplicating strings already in storage (storage.ts:72-80) — redundant given user-scoped canonical WebView2 storage.

Opportunities prioritized:
1. Employee/HUB lean bundle: remove/lazy settings, automations, project management, review panels, plugin surfaces — est 5-15 MiB, HIGH risk/effort, needs bundle-visualizer first
2. Pierre pools: poolSize 2 to 1, idle-terminate, share highlighter with markdown worker — 3-8 MiB, medium risk
3. Split markdown plain-text from KaTeX/highlighting (dynamic import on first code/math block) + idle-terminate worker 30-120s — 2-5 MiB text-only sessions, medium-high risk (parser currently sync protocol)
4. Cache tightening: markdown LRU 200 to 50-100, highlight cap 200 down, fragments 64 to 16, transcript retention 3 to 1 non-tab — 2-10+ MiB, medium risk (scroll jank tradeoff)
5. Reduce/disable localStorage mirror in canonical build — 0.5-2 MiB typical, low-medium risk

Validation order: measure 4 states first (empty composer/restored plain/code-heavy/after-diff+navigate-away), bundle-visualizer report, per-process attribution portal vs iframe renderer, then low-risk caches, then worker lifetime, then invasive bundle split last.


## FINDINGS: Vision/Photon (agent 404a3659, verified)

VERIFIED POSITIVE: Photon/WASM already lazy — separate photon-worker.js entrypoint, WASM instantiates only on first image normalization (image.ts:171-182 cached dynamic import, photon.ts:97-113 spawn on demand), worker force-terminated after 10s idle returning heap to OS (photon.ts:103-108, tested image-photon.test.ts:145-167). Text-only sessions cost ZERO photon memory. .free() called on decoded/resized objects.

Real risks/actions:
1. P0 verify sealed v2.4.3 bundle facts: photon-worker.js exists next to pipe-shim.js in kit runtime, main bundle never calls PhotonNormalize.load() at module eval, idle terminate actually happens — artifacts absent in checkout, needs kit inspection
2. P1 in-process fallback hazard: if worker unavailable, photon loads in main shim process and WASM heap retained for PROCESS LIFETIME (photon.ts:114-118) — telemetry/guard needed, treat fallback event as memory regression; consider fail-closed (product decision: large images would error instead)
3. P2 streaming upload confirms IPC findings (Buffer.concat double-copy)
4. P3 base64 roundtrip before Photon: file read as bytes then base64 then decoded again in worker (prompt.ts:138, photon-normalize.ts:65) — transferable Uint8Array would cut 1-2 full-size string copies; medium-high risk upstream interface change
5. P4 path-image preview object URLs revoked only at composer model cleanup, not per-attachment removal/send (composer/model.ts:81-86, 439-446) — bounded LRU or revoke-on-remove; real retention opportunity
6. P5 media_blob experimental flag decision: default off means base64 inline in message rows duplicating storage — investigate whether HUB config should enable (needs compat verification, do not enable blindly)

Pixel math for validation planning: RGBA decode of 24MP image = 96 MiB; worker peak for 8 MiB/24MP image easily 110-140+ MiB transient — returns to OS only at worker terminate; continuous image flow keeps heap alive indefinitely.


## OCR SECURITY GATE VERDICT (agent 924ca283) — PR #131 GATE BLOCKED on D1

D1 HIGH gate-blocking: M4 validator change made all ocr/** files structural+size-only at bind (OpenCodeRuntimeArtifactValidator.cs:205-232). Worker dir EXCLUDED from verified scratch copy (OpenCodeBrokeredOcrExecutor.cs:24-25); per-invocation hash covers ONLY Hub.Documents.Worker.exe (:168-170) while the WHOLE unverified worker directory is copied and executed (:193-195). 231/232 worker files — coreclr.dll, clrjit.dll, hostfxr/hostpolicy, onnxruntime.dll, libSkiaSharp.dll, managed DLLs, .deps.json, .runtimeconfig.json — never content-verified at any point. Pins exist in artifact-manifest.json but are unused. Contradicts the validators own "every consumed byte" comment. Mitigations (Program Files ACL, AppContainer+Job sandbox) reduce impact but do not restore tamper-evidence regression vs pre-M4 whole-tree bind hashing.

D2 MEDIUM: EXE hash-to-copy TOCTOU — hash checked on mutable source, execution uses the copy (:168-170 vs :193-195).
D3 MEDIUM conditional: legacy direct pipeline allows pinless worker + unpinned manifest (DocumentOcrPipeline.cs:114-119, DocumentOcrOptions.cs:86-90) — not production-reachable in broker composition but supported code violating invariant if direct mode is a product surface.
D4 LOW: copied payload rehash does not enforce exact file set (extras not rejected).
D5 LOW: app-close 2s wait vs uncancellable 422 MiB provisioning copy can orphan scratch profiles (no trust hole — fresh GUID per session — but resource litter; 42 stale/6.9 GB precedent documented). No janitor exists.
D6 test gap: validator fixtures lack ocr entries; real OCR tests opt-in gated; no tamper-matrix tests.
D-SECURE: isolation itself verified SECURE — per-invocation fresh AppContainer+Job, created suspended into job, KillOnJobClose, limits, ACL pipe, bounded output. No regression there.

CORRECT design verified working (keep): pinned manifest bytes frozen at bind (LazyBrokeredOcrExecutor.cs:72-92); model/tessdata payload copied+rehashed at first use vs frozen pins; worker-internal ModelIntegrity second layer; single-flight provisioning fail-closed; dispose-during-provisioning handled.

REQUIRED FIX preserving perf win (agent-recommended, sound): (1) at bind load immutable pins for all ocr/worker/** entries from artifact-manifest.json (232 small metadata entries, cheap); (2) at first-use provisioning copy worker dir into session scratch like model payload, verify exact file set + size + SHA256 per file vs frozen pins; (3) invoke only the verified scratch worker copy for all invocations; (4) per-invocation EXE rehash then redundant — remove or verify copied bytes. Cost stays off non-OCR sessions; first-OCR cost grows by worker-tree copy+hash (~100+ MiB self-contained runtime) — acceptable one-time per session, measure it.

Tests required for re-gate: validator fixture with ocr entries; dependency tamper matrix (Worker.dll/coreclr/onnxruntime/deps/runtimeconfig must fail-closed before launch); proof verified copy is launch source; dispose-during-provisioning race; direct-mode negative test.

STATUS: PR #131 must not merge until D1 fixed + re-gated. Full agent report in session history; this summary is the actionable core.
