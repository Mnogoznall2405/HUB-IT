## METHODOLOGY CORRECTION v2 (2026-12-09, owner-ordered after architecture audit PR #152) — supersedes all analyzer-derived numbers below

The v1 analyzer (`memsoak_analyze.py`) averaged per-process observations of each role
instead of summing all processes per tick: renderer runs as 2 processes and utility as 3,
so every whole-tree total in this ledger recorded before this correction is understated
by ~90-130 MiB (single-process roles — bun.exe, agenttools — were always correct, as were
peaks and within-run deltas at constant process count). The analyzer is fixed in PR #154
with regression tests; every number below has been recomputed from raw `processes.jsonl`
with the corrected methodology (same milestone anchoring: probeEnd + offset, ±10 s window).

**Metric definitions (binding from this point, owner directive):**

| metric | meaning | role |
|---|---|---|
| Private Working Set (PWS) | physical private RAM of the whole tree | **PRIMARY** — the 350-550 MiB target applies to PWS at typical employee work |
| Private Bytes | committed private memory (commit charge) | controlled separately; never mixed with PWS |
| peak | max instantaneous whole-tree sum | peak pressure / capacity |
| JS heap / native / churn | memstats-instrumented decomposition | separate series, never blended into tree totals |
| CPU | whole-tree utilization in cores | noise-floor check |
| startup / resume latency | launch-to-probe-end, restore time | lifecycle tradeoff input |

Never fit measurements to targets; report what the raw data says.

**Corrected consolidated matrix** (private bytes unless marked; "n/c" = pws not captured
in that era's sampler):

| config | peak | +30s | +1m | +5m | +15m | PWS@15m | bun@15m | renderer@15m |
|---|---|---|---|---|---|---|---|---|
| A-preopt | 892 | 838 | 806 | 770 | 769 | n/c | 425 | 150 |
| B-post131 original (f47e6dea, pre-conhost kit) | 783 | 728 | 681 | 657 | 638 | n/c | 291 | 159 |
| B replication (41d3ab1d, post-#135/#136 kit) | 734 | 693 | 649 | 622 | 619 | 407 | 274 | 160 |
| C-clean upstream | 830 | 775 | 733 | 709 | 705 | n/c | 401 | 148 |
| D5-multiturn | 825 | 706 | 681 | 663 | 639 | 426 | 278 | 171 |
| V0-discrim teardown experiment | 762 | 718 | 670 | 293 | 219 | n/c | absent | 88 |
| B245 v2.4.5 preview | 731 | 686 | 641 | 619 | 620 | 404 | 279 | 156 |
| CLOSE state (assistant closed) | 667 | 225 | 217 | 216 | 216 | 166 | absent | 74 |
| V1-providers (both runs) | 740-765 | — | — | — | 640-649 | 405 | 290 | 156-158 |

**Corrected headline findings:**

1. PR #131 cut steady-state idle private bytes by **131 MiB** (769 -> 638, was misrecorded
   as 136) and peak by 109 (peaks were unaffected by the defect). bun.exe 425 -> 291
   unchanged (single-process role).
2. **On the primary metric the light-open state is already inside the target band**:
   PWS 404-426 MiB across light configurations vs the 350-550 target. In private bytes
   the same states read 619-639 — above the band, controlled separately as commit.
3. Optimized HUB is lighter than clean upstream by **67 MiB** (638 vs 705; was misrecorded
   as 79). Direction unchanged.
4. Multi-turn no-leak holds: 639 vs 638 at 15m.
5. The V0 teardown floor corrects to **219 MiB private** (was 210) — the standby prize
   vs B is ~400 MiB private / ~240 MiB PWS. CLOSE-state floor verified correct as-recorded
   (216 private / 166 PWS — post-close the tree collapses to a single renderer, so the
   averaging defect barely applied).
6. The original B matrix row and its replication were **not same-binary replications**:
   the replication ran with the post-#135/#136 merged kit, so ~12-13 MiB of the recorded
   533->520 "spread" is the conhost-elimination saving itself, not noise.
7. Heavy/upload arms corrected: UPL10MB @15m 657/665 private but **PWS 260-268** — lower
   than the light control's 348 — because post-transient released memory trims out of the
   working set; the control arm itself was still decaying at 15m (691->623->563), so
   cross-arm standing-cost comparisons are unreliable as run and the earlier "+28/+37 MiB
   standing document cost" claim is withdrawn pending a corrected same-pair re-measurement.
   The transient finding is unaffected (within-run constant-process-count delta):
   **+181/+189 MiB renderer-dominated per 7.7 MiB upload, dissipating in ~60 s, replicated**.
8. The "PWS ~405-407 vs private ~520-524, gap ~115 MiB" note corrects to: PWS 404-407 vs
   private 619-620, gap **~215 MiB** — at idle roughly a third of committed memory is
   nonresident. Interpretation unchanged: private bytes is commit/capacity, PWS is the
   physical-pressure metric.
9. v2.4.5 migration memory-neutrality holds after correction: 620 vs the 619 replication
   (PWS 404 vs 407).
10. V1-providers pruning rejection holds: corrected 640-649 vs B band 619-638 — no benefit.

Everything below this section is the historical record as-written; where it conflicts
with the corrected numbers above, the correction wins. Sections deriving from the v1
analyzer are marked where they were load-bearing.

---

## PR #151 perf/compaction-tools-strip — Stage 5 compaction tool-schema exclusion shipped

Research priority P0/P1 from the MCP/token research synthesis, the last unimplemented
Stage 5 item. One-line upstream patch (0009 in the shim chain): stop passing
context.tools into requests.compaction. Compaction prompts explicitly forbid tool use
("Do not continue the task or call tools.", compaction.ts:222), upstream supports
tool-less requests by design (SessionModelRequest.prepare optional-tools fallback), and
the shrink path already sends tools: [] at request level (compaction.ts:818) — the patch
selects a configuration upstream already treats as valid. Savings per compaction call:
~20-30k input tokens of schema serialization (~84 tools, research-measured) plus ~75-95
KiB deep-copy sanitization garbage. Transcript construction unchanged (baseTranscript
consumes only tool names); estimatePrompt sizes the primary runner request and correctly
keeps tools. Verification: git apply --check clean vs pinned v2.4.3 tree, TypeScript
transpile 0 errors, no HUB compaction-hook consumers, .gitattributes eol=lf keeps the
manifest hash stable. Merge-order: append-only manifest interaction with #137; if #140
(upstream bump) lands first the hunk must be re-validated against the bumped tree.
Post-merge validation follow-up (documented, non-blocking): capture a forced-compaction
request against the real backend to confirm wire-format absence of tool schemas —
compaction never triggers in short mock soaks, so harness A/B is not meaningful.

Environment regression note: the machine .NET SDK is missing in this environment
(earlier sessions ran 2649/2649 desktop tests). Desktop-local verification of
patch-only changes is unaffected in substance (no desktop binaries touched), but any
future desktop-code work needs the SDK restored first — check `dotnet --list-sdks`
before planning local suite runs.

Owner review queue is now 14 PRs: #137 #139 #140 #141 #142 #143 #144 #145 #146 #147
#148 #149 #150 #151.

## OCR-path coverage gap (documented, affects #142 validation design)

Process-role census of the heavy upload runs shows no OCR/photon worker ever spawned —
the upload ingress pipeline is exercised end-to-end, but optical character recognition
never fires in the soak scenario. Two independent reasons: (1) the generated fixture is
text-only docx (no images to OCR), (2) extraction/OCR in opencode is model-driven — the
mock LLM never issues document-extraction tool calls. Consequence: the heavy baselines
cover the upload/ingress/base64/copy-chain surface (#137/#141/#146/#144/#145 validation)
but NOT the OCR output path that #142 (OCR output streaming) optimizes. Post-merge
validation of #142 therefore needs an OCR-driving scenario: either an image-bearing
document plus a scripted mock tool call chain (the controlModelReply mechanism exists for
fault scenarios but does not script tool invocations today), or validation at the broker
level with the OCR acceptance harness (desktop/opencode-shim/acceptance already exercises
real OCR end-to-end — adapting it for memory measurement is likely cheaper than scripting
the mock).

## Shim hibernation decision package — restore cost measured, tradeoff now exact (owner input)

The remaining owner design decision (open-idle shim hibernation) is now fully quantified
from existing probe evidence — no new experiments needed:

- **restore cost: ~3.7-4.2 s** — openToComposerMs measured consistently across runs
  (3706/3691/3768/4159/3700), i.e. cold shim spawn + GUI boot + session init to
  composer-ready. Hibernation restore IS this same cold start, so reopening a hibernated
  assistant costs exactly what opening it fresh already costs the user today.
- **save: ~300 MiB standing** — close-state measurement proved the teardown machinery
  reclaims bun+agenttools within 1-4 s and holds a 216 MiB floor with zero respawn over
  15 min. Hibernation reuses that exact machinery for the open-idle case.
- **tradeoff, sharpened**: memory-wise the open-idle shim is pure standing cost; UX-wise
  the only price is a one-time ~3.7 s restore when the user returns to a hibernated
  assistant — identical to the cost they already pay on every fresh open. The real design
  question is therefore narrow: idle threshold choice and whether any background
  functionality (session notifications, scheduled automation) must stay warm — in the HUB
  corporate configuration automations/snapshots are already off, so nothing needs the
  shim while the user is not interacting.
- composition note: #149 (AgentTools idle watchdog) is independently valuable regardless
  of the hibernation decision — it covers the case where the shim stays alive for other
  reasons; hibernation covers the whole-shim case.

## Close-state measurement: close-triggered teardown works, no dormant respawn, 216 MiB floor (CLOSE-post131)

New close-scenario probe variant (memsoak-close-probe.cjs — standard flow then real user
navigation away so the assistant iframe unmounts; assistantIframeGone evidence confirmed).
Full 15-minute post-close soak, probe rc=0. Sample-level lifecycle reconstruction:

- probe window t1.7-13.7s; shim+agenttools active during the agent loop (total peak 667);
  close navigation ~t9.5; **bun.exe AND hub.agenttools.exe fully exited by t9.9 — teardown
  completes within ~1-4 seconds of the close**
- for the remaining **15 minutes** (t10-913): bun/agenttools NEVER reappear — the
  dormant-respawn anomaly is NOT reproduced under the close-protocol; MONITOR verdict
  strengthens toward non-issue
- post-close tree settles at **213-218 MiB** total private bytes, flat for 15 minutes
  (renderer 74-76, desktop 55, utility 28, browser 38, gpu 18) — replicates the V0
  idle-teardown floor of 210 in a REAL user-close flow, not a harness kill

Program implications, now evidence-backed:
1. Close already reclaims ~300 MiB within seconds — the 350-550 target framing "assistant
   OPEN" is correct: the optimization problem is the open-idle state, not close behavior.
2. The shim teardown path is fast and complete — proves the lifecycle machinery works when
   invoked; shim hibernation (owner design review) would reuse exactly this machinery for
   the open-idle case, so the UX tradeoff is the only open question, not feasibility.
3. AgentTools idle watchdog (#149) composes cleanly: close-teardown covers the close case,
   the watchdog covers the open-idle case.

## Large-document ingress measurement: +180 MiB renderer-dominated transient per 7.7 MiB upload (UPL10MB-post131)

Validated pipeline (7,718 KiB ZIP-valid docx confirmed in shim workspace input/; probe rc=0).
Sample-level reconstruction around the upload window, calibrated against the light baseline
at identical wall times (critical: the renderer is intrinsically hot at startup in BOTH arms,
so raw peaks overstate the upload effect — the deltas below are arm-to-arm at equal wall time):

| wall time | light renderer | heavy renderer | delta |
|---|---:|---:|---:|
| t=20s (upload window) | 214 | 395 | **+181** |
| t=60s | 172 | 189 | +17 |
| t=120s | 155 | 169 | +14 |

Bun stays 303-337 in both arms throughout the window — the ingress amplification is
**renderer-dominated**, consistent with the copy-chain anatomy: file bytes are read into
WebView memory, base64-inflated (x1.33) and chunked through the GUI->desktop->broker IPC
with per-hop buffering before the shim spool ever sees them. ~180 MiB transient on a
7.7 MiB payload is ~23x amplification. The transient dissipates by ~60s — this is peak
pressure, not a leak. Standing effect confirms the 36 KiB run: +29 MiB total / +23 bun
at 15m (document session state). Milestones: peak 932.9 (vs 733.9 light), +30s 621.0,
+1m 554.4, +5m 543.7, +15m 548.6. Replication UPL10MBrep2 CONFIRMS every finding (independent run, probe rc=0, 7,718 KiB
upload verified in workspace): renderer transient delta at the upload window +181 vs
**+189 MiB** (4% spread); peak 932.9 vs 966.3 — both far above the 733.9 light peak;
standing +29 vs +37 MiB total at 15m; dissipation to +17/+23 by 60s in both. The
renderer-dominated ingress amplification is now two-run verified at ~+185 MiB transient
per 7.7 MiB upload (~24x payload). Note: the first replication attempt died at t=35s —
the harness does not survive its launching shell being cleaned up; long soaks must be
launched and awaited within one session turn. Post-merge validation design is now concrete: re-run this exact
scenario on merged main and compare the t=20s renderer delta — it is the direct A/B probe
of #137 (spool), #141/#146 (base64/copy chain) and #144/#145 (backpressure/coalescing).

## Heavy-scenario baseline: document sessions cost +28 MiB standing memory (UPLB-post131)

> STANDING-COST CLAIM WITHDRAWN — v1 analyzer defect plus non-settled control arm; see METHODOLOGY CORRECTION v2 item 7 (top). The transient measurements in this section remain valid (within-run constant-process-count deltas).

First heavy measurement with the validated upload-driving probe (fixture-act.docx 36 KiB,
real docx through the genuine pipeline — upload confirmed in shim workspace input/).
Probe-anchored milestones vs the light B-post131 replication run:

| milestone | UPLB heavy | B light | delta |
|---|---:|---:|---:|
| peak | 759.3 | 733.9 | +25 (startup peak, pre-upload — not document-related) |
| +30s | 587.7 | 583.5 | +4 |
| +1m | 559.1 | 549.0 | +10 |
| +5m | 530.5 | 524.0 | +7 |
| +15m | **548.2** | **520.1** | **+28** |
| bun@15m | 310.9 | 273.8 | **+37** |

Interpretation caveats: single run per arm (not yet replicated); the 36 KiB document itself
explains none of the delta — the +37 MiB bun growth is document-session STATE (extraction
artifacts, session context, document catalog), not payload bytes. Odd +5m→+15m rise
(530→548) needs replication before over-reading. Even taken at face value this is a standing
memory effect, not the transient ingress pressure the copy-chain PRs attack — that transient
scales with document SIZE, so a 7.7 MiB valid docx fixture (generated, ZIP-valid OOXML with
high-entropy text) is being measured as UPL10MB-post131 for ingress discrimination.

## Heavy-scenario upload soak — execution playbook (pre-staged, not yet run)

Goal: heavy "до" baseline for copy-chain post-merge validation (document upload ingress +
shim document handling memory profile). All pieces pre-staged this session:

1. Probe variant READY at `C:\Temp\memsoak-upload-probe.cjs` — byte-copy of
   assistant_readiness_probe.cjs plus an env-gated attach block inserted immediately before
   the `HUBQA-ASK` prompt fill: when `HUB_MEMSOAK_UPLOAD_FIXTURE` is set, it drives
   `frame.locator('input[type=file]').first().setInputFiles(fixture)`, waits 5s, sets
   evidence.uploadFixtureAttached. Prompt/scenario otherwise unchanged (mock echo contract
   preserved). Attach mechanics verified against working acceptance code
   (desktop/opencode-shim/acceptance/modelb-combined-attach.js — same GUI frame selectors).
2. Fixture: `desktop/opencode-shim/acceptance/fixtures/fixture-act.docx` (36 KB, real docx)
   or fixture-inventory.xlsx (5 KB). Copy to a stable Temp path before the run.
3. Harness wiring: memory_soak.py copies parent env into the probe env, so exporting
   `HUB_MEMSOAK_PROBE=C:\Temp\memsoak-upload-probe.cjs` and
   `HUB_MEMSOAK_UPLOAD_FIXTURE=<fixture path>` is sufficient — no harness edits.
4. Harness inputs VERIFIED end-to-end (validation runs UPLVAL2/UPLVAL4, probe rc=0,
   uploadFixtureAttached evidence present, uploaded docx observed in shim workspace
   `profile/workspace/.../project/input/<hash>.docx`):
   `--artifact-root C:\Temp\memsoak-kits\main-merged\kit` — NOT kit\runtime: the validator
   resolves `<root>\runtime` itself and walks ancestors for desktop/opencode-shim/
   artifact-manifest.json; `--gui-public C:\Temp\portal-dist-readiness` (a dir containing
   opencode-gui/ statics; v245-era alternative C:\Temp\gui245-public); frontend-dist/vite-entry/
   playwright-module from the readiness repo checkout as before. TRAP: the harness sanitizes the
   child env through a SAFE_ENV whitelist — HUB_MEMSOAK_UPLOAD_FIXTURE does NOT propagate to the
   probe; the fixture path is therefore hardcoded as fallback default inside
   C:\Temp\memsoak-upload-probe.cjs (env override still works when set). HUB_MEMSOAK_PROBE must
   be exported in the SAME shell that launches the harness. `--out` must be an EXISTING parent
   dir (C:\Temp\memsoak-out) — the harness creates the run subdir itself.
   upload soak inputs VERIFIED — this paragraph supersedes the earlier uncertain spec.

5. Suggested sequence: short validation soak first (--soak-minutes 2) checking
   probe rc=0 + evidence.uploadFixtureAttached + mock.jsonl showing document traffic; then
   the full 15-minute baseline; replicate once. Compare bun.exe/agenttools private memory at
   milestones vs the light B-post131 baseline — the delta is the document-path footprint the
   copy-chain PRs attack.

## Measurement coverage note: heavy-scenario coverage gap (documented, not time-sensitive)

The consolidated baseline matrix is light-conversation only: the standardized soak scenario
(fresh/normal/enter) produces no document-upload traffic (mock.jsonl shows tools:0/images:0
auxiliary requests only; neither readiness nor memsoak probe attaches documents in the happy
path). The copy-chain PRs (#137/#142/#143/#146/#150) optimize document/upload/OCR/response
paths whose heavy-scenario memory profile is therefore not yet baselined. This is NOT urgent:
frozen soak kits preserve every pre-merge state, so the heavy "до" column can be measured
retroactively at validation time — exactly as A-preopt was. Required when post-merge validation
becomes imminent: a probe variant that drives a real document upload through the UI (the fault
scenarios slow-doc/slow-image control model timing but need verification of actual attach
behaviour) plus one 18-minute soak per frozen kit.

## Copy-chain backlog item 5 shipped (PR #150)

The last measured pipe-copy is eliminated. Root cause refinement vs the original deferral
analysis: the copy existed NOT because channels are byte[]-typed, but because frame payloads
were slices of a header-prefixed backing array (body.AsMemory(HeaderBytes)) — extraction of
an exact byte[] was structurally impossible regardless of channel types. PipeFrameCodec now
reads header/payload separately (exact-size payload array, wire format unchanged), and
PipeFramePayload.Materialize adopts the fresh-per-read backing array zero-copy via
MemoryMarshal with copy fallback. Measured: 16408 -> 0 bytes allocated per 16 KiB response
chunk (process-wide precise allocation counter; 8.2 MB per 500 chunks). No conflict with
#144/#145/#146 — the byte[] channel contract is untouched. Request-side request.Body copy
deliberately kept: caller-owned array, ownership boundary, once-per-request path. Suite
2644/2644 green. The copy-chain backlog is hereby complete: every item either shipped with
measured evidence or explicitly rejected with attribution evidence.

---

## Methodology correction v2 (2026-12-12, supersedes earlier measurement framing)

Owner-directed metric redefinition, binding for every number in this document:

- **Private Working Set (PWS)** is the primary operational metric of resident private
  physical memory. The 350-550 MiB target band applies to **PWS of the whole process tree
  during typical employee use**.
- **Private Bytes (PB)** remains an independent mandatory commit metric. It is tracked and
  controlled separately; the original PB goal is **not** declared achieved by substituting
  the metric.
- Peak memory, JS heap, native memory, allocation churn, CPU, startup/resume latency are
  tracked as separate non-interchangeable indicators.

**Analyzer defect corrected.** The original memsoak analyzer averaged same-role processes
instead of summing per tick: renderer figures were undercounted ~2x, utility processes ~3x.
All historical raw measurements have been recomputed with analyzer v2 (12/12 regression
tests; per-run `summary.json` regenerated; aggregate `recomputed-v2.json`). Corrected key
values (PB / PWS at +15m idle, MiB):

| state | PB | PWS | note |
|---|---:|---:|---|
| light-open, post-conhost kit | 619-639 | 404-426 | run-to-run band |
| assistant closed | 216.5 | 165.5 | close path works |

**Consequence for the target assessment below:** light-open PWS 404-426 MiB is already
inside the 350-550 band on the primary metric. Earlier sections that conclude the target is
"structurally unreachable" or quote a "~625-630 MiB floor" were written before metric
separation and mix commit-side and resident-side figures; their PB-flavored totals remain
valid as **commit** numbers, not as verdicts against the band. The honest split: the
resident-side goal is met in the light-open state; the commit side (PB 619-639) stays an
open, separately-controlled figure. Sections below are kept as historical record; where
they conflict with this section, this section wins.

---

---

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

1. P0 incremental upload spool — **DONE in PR #137 (perf/upload-spool)**: measured -67% upload peak for the large-file path. Original backlog text: write chunks to temp file incrementally, hash incrementally, rename on last — saves ~8-16 MiB retained per large upload; low/medium risk; keep atomic visibility+cleanup+limits
2. P0 bounded backpressure — **DONE in PR #144 (perf/webview-post-backpressure)**: BoundedUiPostGate, 8 outstanding posts ~= worst-case ~350 KiB queued chunk envelopes vs unbounded ~21 MiB/8 MiB response; deadlock safety structural (UI-thread bypass, dispose-before-teardown, finally-release); regression test proves hard cap at window with lossless drain; 2649/2649 desktop green. Original backlog text: Desktop pump to WebView2 posting (bounded outbound queue/window per request) — converts potential ~20+ MiB queued base64 into bounded few hundred KiB; must not deadlock UI
3. P0 OCR input streaming — **DONE in PR #142 (perf/ocr-input-streaming)**: two-pass streaming (incremental-SHA256 verify pass, then chunked 64 KiB pipe write); zero wire/broker change, broker re-hash remains the enforcement point, direct mode keeps frozen-in-memory semantics. Measured: input-preparation allocations 8,391,952 -> 133,154 bytes per 8 MiB invocation (-98.4%, -8.26 MiB peak churn in the agent-tools host). Note the original 16-24 MiB estimate assumed eliminating the deliberate verification re-read; the shipped design keeps verify-before-send ordering exactly, so the realized saving is the single materialized copy. Original backlog text: reuse verified bytes, streaming write with incremental SHA256 to invocation file — saves 16-24 MiB managed peak per 8 MiB PDF; hash valid only at EOF, worker starts after full verify
4. P0 OCR output streaming — **DONE in PR #143 (perf/ocr-output-streaming, stacked on #142)**: output streams pipe->file in 64 KiB chunks, zero wire/broker change, byte[] overloads delegate so all roundtrip tests cover the new loop. Measured: output-handling allocations 8,389,401 -> 66,491 bytes per 8 MiB result (-99.2%). Combined with #142 the agent-tools host avoids ~16.6 MiB transient LOH churn per 8 MiB OCR invocation. Original backlog text: broker to client direct to temp jsonl (same length+raw-bytes contract) — saves up to 16 MiB per 8 MiB result
5. P1 pipe write path duplicate copies — **ANALYZED, deferred on merge-order dependency (2026-12-08)**: the concrete waste is `acceptedChunk = frame.Payload.ToArray()` in OpenCodePipeBroker.Api.cs:228 — one 64 KiB copy per API response data frame (~8 MiB gen0 churn per 8 MiB response, SOH not LOH). The copy is provably unnecessary: PipeFrameCodec.ReadAsync allocates a fresh backing array per frame with zero buffer reuse, so the frame already owns its payload exclusively. Fix shape: channel element type byte[] -> ReadOnlyMemory<byte> in ApiStreamState, remove the ToArray. Why deferred rather than shipped: the change ripples into the DesktopBridgeHost pump consumers (PostOpenCodeDataChunks/coalescer/write paths) that PRs #144 and #145 modify in overlapping lines — shipping now would create rebase conflicts inside the owner review queue for the smallest-impact item in the backlog (transient gen0 churn, not retention, not LOH). Correct sequencing: implement immediately after #144/#145 merge decisions, before or alongside the lifecycle epics. Original backlog text: remove duplicate .NET copies in pipe write path (ToArray in validation, write-pump defensive copy, immutable ReadOnlyMemory ownership) — allocation churn x128 chunks
6. P1 JsonElement.GetBytesFromBase64 instead of GetString+Convert.FromBase64String — saves ~170 KiB UTF-16 per 64 KiB chunk; low risk
7. P1 SSE block coalescing — **DONE in PR #145 (perf/sse-coalescing)**: opportunistic zero-latency coalescing up to 16 KiB frames in the desktop pump; 200 token-sized burst deltas emit 5 posts instead of 200 (-97.5%); bit-exact reassembly proven across arbitrary chunkings; 2651/2651 green. Original backlog text: up to 16 KiB per responseData — fewer postMessages/clones; keep ordering, never mix partial blocks
8. P1 egress body copies — **DONE in PR #146 (perf/egress-body-copies)**: zero-copy segment retention + single exact-size assembly at end-of-stream instead of MemoryStream+ToArray. Pipe frame payloads are backed by per-read arrays never reused, so retention costs nothing; final assembly is exactly 1 copy per byte into an exact-size array. Measured A/B (6 MiB body in 24x256 KiB frames, release): 22,806,754 -> 6,292,564 bytes/op (-72.4%). The before number is worse than the visible two copies because MemoryStream doubling re-copies accumulated content at every resize. The x2 aggregate accounting is unchanged because it still exactly reflects peak (segments ~1x + assembly copy ~1x); byte[] consumer surface, policy checks, drain/cancel semantics all unchanged. Deeper redesign (stream segments straight to socket without the one assembly copy) deliberately rejected: custom HttpContent + segment-aware permission parsing in security-critical code, gain partially erased by HttpClient send buffering. Original backlog text: spool to temp file or StreamContent — saves 6-12 MiB per multimodal request; keep byte cap+cancellation+host-side auth injection
9. P2 DocumentToolService stream-once — **DONE in PR #147 (perf/document-stream-once)**: freeze-hold FileStream (FileShare.Read write-denial + write-once workspace = OS-level frozen bytes) + incremental SHA-256 in 80 KiB chunks; parse passes read the frozen file directly, inherently byte-oriented conversion paths materialize on demand with unchanged profile. Measured: document load allocations 8,391,734 -> 83,409 bytes per 8 MiB document (-99.0%); copy no longer retained for minutes during OCR-heavy operations. Consistency strictly stronger than before: hash pass, parse passes and OCR re-verify all observe the same frozen file. Original backlog text: stream-once with incremental hash into parsers (seekable stream where required)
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

### Verification addendum 2026-12-08: variant-ladder static composition evidence (measured on v2.4.5 chain tree, oc-build245)

Correction to candidate ordering above — measured BEFORE building variants, per owner methodology (reject variants without proven wins):

1. **models-dev/ is 10,045 KB = 68.4% of the 14.34 MB packages/core/src tree** (3 files) — already eliminated from the shipped bundle by patch 0008 (bundle total is only 8.94 MB including all node_modules deps, so the payload cannot be inside). Confirms the biggest single pruning win is LANDED, not pending.
2. **Provider plugins are a weak parse-cost lever, contradicting the agent guess above**: all 31-35 provider plugin files total only 349.9 KB (2.4% of core source) and statically import almost nothing outside @opencode internal packages + effect/http — the ai-sdk provider adapters are NOT statically bundled per-plugin (core depends only on the tiny @ai-sdk/provider interface; adapters are runtime-imported). Physical removal saves at most low-single-digit MiB of parse/compile; activation-cost saving unproven. Reprioritize V1 expectations accordingly; measure before adopting.
3. Remaining core tree is diffuse — plugin/ 824.9 KB (5.6%, 161 files), session/ 748.0 KB (5.1%), tool/ 383.0 KB (2.6%), mcp/ 246.8 KB (1.7%), database/ 239.9 KB (1.6%), codemode/ 183.1 KB, machine/ 166.5 KB, shell/ 151.4 KB — no other single block exceeds 6%. Implication: after models-dev, bundle-size-driven pruning yields diminishing returns; the ~287 MiB bun private residency is dominated by runtime instantiation (effect layers/fibers/schemas per activated plugin+service), not parse of any one feature block. Variant measurements must therefore compare ACTIVATED-footprint deltas (private bytes after ready), not just bundle bytes.
4. Tool/plugin surface inventory for V2-V3 confirmed in plugin/internal.ts:210-281: pre-list includes ImageGenerateTool, VideoGenerateTool, MachineTools, AutomationTools, ShellTool, CdTool, WriteTool/EditTool/PatchTool, browser/git plugins, 31-entry ProviderPlugins array, WebSearchPlugins — removable candidate set matches the agent list; VideoGeneration polls every 5 s (video-generation.ts:311-315) making it a runtime-fiber cost even when idle.

Next measurement step (unblocked, does not depend on pending reviews): V2-variant build with built-in plugin allowlist patch restricted to the HUB-required set, measuring private bytes at spawn/ready/idle + bundle bytes vs unmodified v2.4.5 chain, n>=5 paired boots, using the existing handshake harness (C:/Temp/handshake_245.py) for controlled boot termination.

### Verification addendum 2026-12-08 (2): variant-ladder EMPIRICAL results — shim code pruning rejected as standing-memory lever

Paired boot measurements completed (n=5 alternating, same runtime dir, pinned bun 1.4.4, full HUB security-config init handshake, private bytes at spawn/ready/idle+10/idle+30). Harness: C:/Temp/variant_bench.py — reusable. Experiment log: C:/Temp/variant_experiments_log.md.

**Experiment A — tool-plugin physical removal** (PatchTool, EditTool, WriteTool, ShellTool, CdTool, MachineTools, AutomationTools, ImageGenerateTool, VideoGenerateTool, CodeModeAgentsPlugin removed from plugin/internal.ts with imports — physical exclusion, compiled clean first try):

- bundle 8.94 -> 8.89 MB (-59 KB)
- idle+30 median: stock 210.3 vs experiment 210.5 MiB — **delta -0.2 MiB = noise. REJECTED.**
- spawn transient -8.9 MiB consistent in 4/5 iters (parse-time only, helps startup peak marginally)
- interpretation: plugin activation allocates transient garbage, GC-evicted within 30 s; dead plugins hold no standing memory

**Experiment B — + provider builtins pruning** (provider.ts builtins Map 98 static-import entries -> only the 2 openai-compatible ones the hub provider actually resolves; mechanism discovery: this static-import map, not the provider plugin files, is what drags all provider adapters into the bundle):

- additional bundle -102 KB (total -161 KB, -1.8%)
- idle+30: **delta +1.0 MiB = noise. REJECTED.**

**Runtime floor measurement**: empty bun.exe (setTimeout only) = **76.6 MiB private** (RSS only 17 — most is JSC-arena reservation, committed but untouched). shim idle ~210 = bun floor 77 + opencode core machinery ~133. The floor is structural (115 MB statically-linked binary, JSC heap arenas, thread pools).

**--smol probe**: empty bun -2.5 MiB (marginal), but shim booted with --smol idles at 222-229 vs 209-211 normal — **+12-18 MiB WORSE, REJECTED** (heap compression causes GC churn/fragmentation, not savings).

**Program-direction consequence (decision-critical)**: the owner's 350-550 MiB target CANNOT be reached by pruning OpenCode code — the shim's standing memory is core agent machinery (effect runtime, schemas, services, database) plus the irreducible bun floor. The shim can perhaps reach ~200-250 in production workload via workload-memory work, but the 350-550 total-tree target must come from: (1) lifecycle levers — Stage 3 MCP idle shutdown (-30 standing, proven direction), dormant/standby renderer modes; (2) workload memory — MCP catalog copies (~1.5-2.5 MB x multiple), document/OCR copy chains (P0 items, peak reduction); (3) renderers 152-168 MiB and WebView2 tuning; (4) Stage 5 heap-snapshot attribution of the remaining 133 MiB app portion before any further shim-side attempts. Variant ladder V3/V4 should NOT be built without new evidence that control-plane services hold standing memory — current evidence says they do not.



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


---

# STAGE 3 — COMPARABLE A/B/C MEMORY BASELINE (measured 2026-12-07)

> Note: v1 analyzer numbers — see METHODOLOGY CORRECTION v2 (top) for corrected values.

Measurement infrastructure (to be committed with the first memory PR; currently staged in C:\Temp):
`memory_soak.py` driver replicates the readiness harness orchestration (mock LLM :18199, loopback
backend :18081, vite preview :15181, scratch PerfBench desktop + REAL bun/opencode shim, CDP :19447),
runs the standard readiness scenario (login, open assistant, one mock-LLM roundtrip), then soaks
idle with assistant open for 15 minutes sampling the whole process tree at 1s interval
(private/rss/cpu/io/handles per role). Analyzer `memsoak_deep.py` extracts milestones 30s/1m/5m/15m
anchored to probe end. All kits staged in isolated trees with era-correct trust anchors
(`<root>/kit/runtime` + `<root>/desktop/opencode-shim/artifact-manifest.json` — the dev-layout
resolver walks up from HUB_OPENCODE_ARTIFACT_ROOT; staging inside the repo resolves the WRONG
era manifest and the shim silently never boots — hard-won knowledge).

Probe era-compatibility: post-merge probe asserts first-non-empty catalogs (guarantee added by
patch 0006 await-hub-catalog-activation). Pre-merge/clean upstream legitimately return empty first
catalogs (upstream async plugin activation). Measurement probe `memsoak_probe.cjs` records
catalogFirstCounts as evidence instead of asserting; action sequence byte-identical. Evidence:
preopt catalogs provider=0 model=0 — direct proof of the behavioral era difference.

## Results — private MiB per role at milestones (bun.exe is the lever)

| config | bun +30s | bun +1m | bun +5m | bun +15m | bun peak | total +15m | total peak |
|---|---:|---:|---:|---:|---:|---:|---:|
| (a) preopt @7840f3eb8, kit 18.6 MiB 7-patch | 476.5 | 460.0 | 426.9 | 426.6 | 489.0 | 770.5 | 891.9 |
| (c) clean v2.4.3 + transport only, kit 18.6 MiB | 438.4 | 418.3 | 396.4 | 397.9 | 454.0 | 702.3* | 830.0 |
| (b) post-merge @df3b5f047, kit 8.8 MiB 10-patch | 352.3 | 332.0 | 302.3 | 292.7 | 365.8 | 639.6 | 783.2 |

*config (c) total misses ~31 MiB agenttools (never spawned — its startup is driven by HUB-patched
document pathways absent in clean upstream); bun-to-bun comparison unaffected.

## Findings

1. **Upstream itself is the biggest lever**: clean v2.4.3 bun idles at ~398-438 MiB private.
   Removing ALL HUB patches does not yield a small runtime.
2. **Preopt HUB patches cost +30-38 MiB over clean** (hub-documents, catalog machinery, MCP
   mediation, websearch proxy). The merged era more than recovered this.
3. **Post-merge already cut 124-134 MiB of bun memory vs preopt** (and 105-126 vs clean upstream)
   at every milestone; total tree cut ~110-131 MiB. models.dev strip (0007/0008) is the largest
   single suspect; exact attribution needs a strip-only variant (V-series).
4. **Drain behavior**: (a)/(c) bun plateaus ~400-427 after 5m; (b) keeps draining (352->293 at
   +15m, still falling). Smaller heap changes GC steady state.
5. Renderer (~148-162 x2), hub.desktop (~52-58), browser (~38-40), utility (~28), agenttools (~31)
   are config-invariant within noise. All shim leverage is inside bun.exe; the second independent
   front is the WebView2 renderer population.
6. CPU/IO era effect: desktop cumulative cpu 14.3s (a) vs 8.6s (b); desktop IO read 1769.7 MiB (a)
   vs 356.5 MiB (b) — waterfall eliminated ~1.4 GiB of startup reads.
7. Owner target check: post-merge total at +15m idle = 639.6 MiB (target range 350-550).
   Gap ~90-290 MiB. bun is 292.7 of it; renderers 158.7; the rest ~190.

## Methodology gaps (documented, not hidden)

- JS heap vs native split inside bun not yet instrumented (pipe protocol has no memory endpoint;
  measurement-only protocol extension planned during variant work).
- Sampling tick rate degrades under machine load (1s nominal -> up to 5s worst); milestone placement
  error bounded +-3s by nearest-tick extraction. Private-bytes values immune to external memory
  pressure; rss can show trim noise.
- Idle-soak scenario is lighter than owner's real-usage baseline (824.65/465.04) — era deltas are
  the comparable signal, absolute values are scenario-specific. No fitting attempted.

# STAGE 4 — LEAN RUNTIME VARIANTS (in progress)

## V1 — provider plugin pruning (first variant, measured pending)

Design facts: HUB init config enforces exactly-one-provider "hub" (pipe-shim.ts:637-639) backed by
the DYNAMIC package `@opencode/ai/providers/openai-compatible` (OpenCodeAssistantRuntime.cs:257) —
NOT any built-in provider plugin. Policy denies provider.use for everything else. 28 of 30 entries
in ProviderPlugins (packages/core/src/plugin/provider.ts) are therefore dead weight. Kept:
OpencodePlugin (referenced by internal.ts guarded set — inlining its id is a further micro-win),
PromptCacheKeyPlugin (functional for hub prompt caching). optimize.ts exports its OWN unrelated
OpenAIPlugin (prompt optimizer, name collision — not a hidden dep, verified).
No other module imports the dropped plugins (verified across packages/*/src).

Bundle result: pipe-shim.js 6.76 MiB vs V0 8.82 MiB (-23%). Runtime memory measurement in progress.

Variant build pipeline (repeatable): git worktree of opencode-upstream at 4e517ca4 -> apply 10
standard patches in manifest order -> apply variant edit -> bun install --frozen-lockfile
--ignore-scripts (~61s warm cache, pinned bun 1.4.4) -> bun tools/build-pipe-shim.ts <tree> <out>
-> assemble_kit.py (copies reference runtime, swaps pipe-shim.js, regenerates manifest hashes)
-> memory_soak.py measurement. upstream-patches dir name "v2.4.2" is legacy — actual pinned
upstream is v2.4.3 commit 4e517ca4987fd57daffef1b47dd16c31c165b114 (no v2.4.3 tag exists upstream).


## V1 measured verdict (2026-12-07, memsoak-V1-providers-431c4bd5)

| milestone | V0 bun | V1 bun | V0 total | V1 total |
|---|---:|---:|---:|---:|
| +30s  | 352.3 | 340.0 | 719.6 | 712.2 |
| +1m   | 332.0 | 308.8 | 679.3 | 666.2 |
| +5m   | 302.3 | 282.8 | 652.9 | 639.9 |
| +15m  | 292.7 | 290.3 | 639.6 | 649.3 |
| peak  | 365.8 | 347.4 | 783.2 | 765.0 |

VERDICT: real but small win — boot/transient lighter (-18 MiB peak, -23 MiB +1m), bundle -2.06 MiB;
steady-state bun converges ~290 in BOTH. Retained idle memory is NOT provider-driven. V1 is a
boot-cost lever, not an idle-RAM lever. Probe rc=0 full scenario (agent loop + hub provider intact).

## JS heap instrumentation — BREAKTHROUGH methodology unlock + first data

Pipe protocol extension rejected (requires desktop changes). Solution: measurement-only patch
`make_memstats.py` inserts a 1s-interval process.memoryUsage() writer into pipe-shim.ts writing
`hub-shim-memstats-<pid>.jsonl` into the container cwd (workspace/project — guaranteed writable;
TEMP is allowlisted but ACL-uncertain). Driver collects files into run dir post-soak. Uniform across
measurement builds; never in production chains.

FIRST DATA (v0instr, mid-soak): heapUsed 45.9 / heapTotal 54.3 MiB while bun private ~290 —
JS heap is only ~19% of bun private. The dominant idle cost is NATIVE (compiled code, runtime,
sqlite, stacks), not JS objects. bun runtime floor measured: trivial idle script = 55.7 MiB
private (rss only 16 — most commit is reserved-never-touched); trivial serve 56.9. Decomposition
of the ~290 idle floor: ~56 runtime baseline + ~235 shim/opencode-specific native+heap.
PROGRAM IMPLICATION: pruning attacks compile volume and activation; whether the idle floor shrinks
depends on retained compiled-code volume per module, which JSC may not release — measure per variant,
do not assume. heap-vs-native time series at milestones: see memstats artifacts per run.

# INFRASTRUCTURE HANDOFF (session-continuation-critical)

## Locations
- Measurement scripts committed-in-worktree (uncommitted, for first memory PR): scripts/perf/
  memory_soak.py, memsoak_deep.py, memsoak_probe.cjs, memsoak_analyze.py, assemble_kit.py,
  memsoak_kill.py, memsoak_free_ports.py
- Full evidence + ledger: C:\Temp\memsoak-out\ (BASELINE_LEDGER.md is the authoritative ledger;
  per-run dirs hold processes.jsonl/timeline.json/memstats)
- Master copies of tools: C:\Temp\make_v1.py, make_memstats.py, memstats_analyze.py, bun_floor.py,
  build_config_c.ps1, update_memdoc*.py (copy into repo when committing)
- Upstream worktrees: C:\Project\opencode-upstream (v2.4.3 + hub patches, build clone),
  opencode-clean-243 (clean + transport 0001), opencode-v1 (chain + provider prune),
  opencode-v0instr (chain + memstats)
- Staged kits: C:\Temp\memsoak-kits\{a-preopt,c-clean,v0instr,v1-providers}\kit
- Era preopt worktree: C:\Project\HUB-IT-preopt @7840f3eb8 (PerfBench built, frontend dist built)

## Harness hard-won facts
- artifact-root for memsoak = <kitroot>/kit WITHOUT trailing /runtime: the provider appends
  runtime/ itself (OpenCodeRuntimeArtifactProvider.ResolveAndValidate). Passing .../kit/runtime
  validates .../runtime/runtime -> validate_error in ~1 ms -> UI runtime-not-ready, zero bun spawn.
  Kit manifest walk-up finds <root>/desktop/opencode-shim/artifact-manifest.json from <root>/kit.

- Fixture credentials are the public test values documented in local_backend.py header
  (e2e_admin/e2e_user + their fixture passwords) — the probe reads them from
  HUB_QA_SYNTHETIC_ADMIN_PASSWORD/HUB_QA_SYNTHETIC_OPERATOR_PASSWORD env; values must match the
  fixture seeds exactly or login fails silently (probe ok:False with loginPosts=1).
- Killing the soak driver orphans the whole tree (desktop/webview/backend/vite); cleanup =
  memsoak_kill.py then memsoak_free_ports.py (port-owner-tree kill). All 4 ports must be free
  before relaunch.
- PowerShell: NEVER inline python with quotes/heredocs — write scripts to files and run them.
- Readiness probe scenario phases: ready-phase includes catalog assertions; openToReady measured
  after send-enabled; single-send is the mock roundtrip.

## Pending immediate queue
1. v0instr soak completion -> memstats_analyze.py -> heap split at milestones into ledger+doc
2. Decide V2 (built-in plugin pruning) scope using heap-split evidence; reference-scan per plugin
   before pruning (hidden deps like internal.ts guarded set)
3. V3 dev services / V4 control planes (VideoGeneration 5s polling!, Push*, BrowserTunnel,
   Machines/Identity, V1Migration per research) / V5 combination
4. Cherry-pick handoff commit 3540445cd into first memory PR; commit measurement infra + doc
5. Owner review before any merge; production untouched throughout


## JS heap vs native split — measured (v0instr, memsoak-V0-instr-099aa052, probe rc=0)

| milestone | bun private | heapTotal | heapUsed | external | native~ | heap share |
|---|---:|---:|---:|---:|---:|---:|
| +30s  | 316.4 | 54.7 | 61.9 | 25.1 | 261.7 | 17% |
| +60s  | 300.9 | 54.7 | 61.9 | 25.1 | 246.1 | 18% |
| +5m   | 275.4 | 54.3 | 46.0 | 11.8 | 221.0 | 20% |
| +15m  | 277.3 | 54.3 | 46.0 | 12.0 | 223.1 | 20% |

heapUsed peaks 62.0 at ~105s then settles EXACTLY stable at 46.0 from t~137s — zero idle churn.
rss ~160 vs private ~277 — ~117 MiB of bun commit is committed-never-resident (relevant for
interpreting the owner baseline metric). bun runtime floor: trivial idle script 55.7 private /
16.0 rss; --smol zero effect at baseline.

Idle bun floor decomposition: ~54 heap arena + ~12 external + ~56 runtime baseline +
~150-160 native residual (bytecode/JIT of loaded module graph, sqlite, zones, stacks, ICU).
Consequences: (1) JS-object retention work attacks at most ~50 MiB — small; (2) provider pruning
(V1) contributed ~0-15 native — the core agent-loop module graph is the bulk, and lazy-loading it
would be an upstream architecture change (out of scope); (3) realistic target path must include
the WebView2 renderer front (~148-158 MiB — separate lever: cache tightening, worker lifecycle,
bundle split) plus modest bun wins; bun alone cannot reach 350-550 total.

## Comparative baseline summary (all measured, identical scenario/harness)

| config | bun +15m | total +15m | total peak | note |
|---|---:|---:|---:|---|
| (a) preopt | 426.6 | 770.5 | 891.9 | era kit 18.6 MiB |
| (c) clean upstream+transport | 397.9 | 702.3* | 830.0 | *agenttools absent (~31) |
| (b) post-merge | 292.7 | 639.6 | 783.2 | current shipping |
| V1 provider-pruned | 290.3 | 649.3 | 765.0 | boot -18 peak, floor neutral |
| v0instr (heap-split) | 277.3 | 630.1 | 743.9 | run variance ±15 MiB |

Next session starts at: V2 built-in plugin pruning scope decision (with reference-scan automation),
then V3/V4/V5 per owner plan. All infrastructure, kits, scripts, ledger and methodology documented
here + scripts/perf/ + C:\Temp\memsoak-out\BASELINE_LEDGER.md (authoritative full-detail ledger).


## V2 — built-in plugin pruning (measurement in progress, run memsoak-V2-plugins-2365ed71)

Reference scan (scan_plugin_refs.py) established per-plugin cross-references before any pruning.
Pruned (clean single-point references): ImageGenerateTool, MachineTools, AutomationTools,
BrowserPlugin, CodeModeAgentsPlugin, ForkNoticePlugin, HomeMemoryPlugin, WarmingPlugin,
VcsHgPlugin, McpCodeModeDefaultsPlugin — 9 imports + 10 array entries from internal.ts pre/post.
EXCLUDED with documented reasons: VideoGenerateTool (wired into session/execution/restart.ts
recovery — session core, deferred to V4 control-plane evaluation), QuestionTool (approval flow:
referenced by model-request.ts + runner/step.ts — REQUIRED), SubagentTool (agent architecture),
VcsGitPlugin (diff/snapshot machinery unclear), IdentityPlugin (OptimizePlugin chain),
PlanPlugin/GoalPlugin (agent-loop-adjacent), TodoTool (already opt-in-off).

Bundle: 8.78 MiB vs V0 8.82 (-40 KiB only — these plugins are thin effect wrappers whose heavy
deps are shared; bundle size is NOT the memory mechanism here — activation/instantiation is).
Boot evidence: probe rc=0 full scenario, bun peak 336.5 MiB (V0 365.8 / V1 347.4 — lowest yet).
memstats instrumentation included — heap split comes free with this measurement.

Milestones + verdict: PENDING soak completion — see BASELINE_LEDGER.md when done.


## V2 verdict + cross-variant synthesis (measured, final)

V2 milestones: bun +15m 275.9 / total 643.6 / peak bun 336.5 — vs instrumented control 277.3 /
630.1 / 327.6. Native residual IDENTICAL (222.7 vs 223.1). Marginal small rss/heap reductions
(-6.7 rss, -3 heapUsed) within single-run noise. VERDICT: no durable private-bytes win, same as V1.

SYNTHESIS (falsification, twice replicated): physical import pruning of leaf plugins/providers
does NOT move the steady-state private floor, because those modules are never activated in the
steady-state scenario and their unactivated retained cost is small. The floor is the core
agent-loop module graph + bun runtime reservations. Measurement-integrity note: quick analyzer
under-counted vs deep by omitting infrastructure roles (utility x3, gpu-process, crashpad, other
= ~64 MiB) and renderer multiplicity — deep analyzer is canonical, quick deprecated.

V3 prediction (documented as scientific control BEFORE measurement): null, same mechanism —
dev services are activation-gated leaf plugins, never activated at steady state.

V4 analysis: control-plane removal requires patching server startup wiring (routes.ts,
process.ts, handlers, middleware — VideoGeneration referenced in 7+ server files including
session restart recovery). This crosses the owner constraint of minimal upstream patches /
no agent-architecture fork, AND idle bun CPU is ~0.4% (nothing actively polls at steady state),
so the expected steady-state win is the same compiled-footprint mechanism as V2 — falsified.
V4 physical removal: REJECTED on mechanism evidence + constraint risk, before measurement.
What remains live in bun space: nothing with a proven mechanism. Evidence-based pivot:
renderer/WebView2 front (x2 renderers 150-175 MiB — noisy, grew in some runs; CDP port 19447
already available for heap capture) + commit-reservation behavior + Stage 5/6 items.


## Renderer decomposition (CDP sidecar, memsoak-V0-renderer-534a2560)

JS heap flat ~10.5/11-12 MiB, nodes constant 467 — renderer private 161-175 MiB x2 is
chromium-native, not JS. DEFECT-CLASS: JSEventListeners grows linearly at idle (458->658/12min,
never plateaus) — unbounded listener leak, small memory cost but must be fixed (Stage 6).
agenttools constant 30.8 MiB idle despite zero OCR — idle-shutdown candidate. Full detail in
scripts/perf/MEMORY_BASELINE_LEDGER.md. Program synthesis: BOTH bun and renderers are
native/runtime-dominated with small flat JS heaps — the floor is runtime baselines, so the
remaining levers are structural (process count/lifecycle, commit reservations, IPC copies),
not object retention and not leaf-module pruning.


## Endgame state (post Stage 3-6 execution) and owner decision framework

### Where the floor stands

Post-merge baseline (corrected, methodology v2): **619-638 MiB** total tree private bytes /
**~407 MiB PWS** (idle assistant open, 15 min steady state, post-#135/#136 kit). The 639.6/627
figures previously here were inconsistent intermediate computations — superseded.

### Lever accounting — complete and evidence-backed

| lever | MiB | verdict | evidence |
|---|---:|---|---|
| PR #131 shim memory hygiene | −134 bun | MERGED | baseline matrix |
| conhost family (PR #135+136) | −12.4 | PRs open, proven | mechanism + A/B soak |
| pruning V1/V2 (providers/plugins) | ~0 | FALSIFIED | module-graph mechanism, twice replicated |
| audio utility removal | 0 | REJECTED | real voice features in use (LiveKit, mic, sounds) |
| agenttools idle shutdown | −30.8 | BLOCKED | upstream MCP no-reconnect-on-demand |
| .NET GC tuning | −5..15 | unproven | low confidence |
| IPC copy reduction | peaks only | — | not floor |
| **same-origin renderer collapse** | **~−90** | **OWNER DECISION** | discriminator experiment |

### The one decision that determines target achievability

Gap to the 550 MiB upper bound after all proven levers: **~77 MiB**. Only the same-origin
collapse (~90 MiB, assistant OOPIF elimination) closes it. Everything else combined cannot.

**Option A — keep cross-origin isolation**: accept ~625-630 MiB floor. The 350-550 target is
structurally unreachable without the forbidden agent-architecture fork. Honest outcome:
program delivers −12.4 MiB + tooling + the falsification evidence base.

**Option B — collapse to same-origin with compensating controls**: −90 MiB → ~537 MiB, inside
the target band. Requires: strict CSP on the assistant origin path, HTML sanitization audit of
LLM-rendered content, owner sign-off on the weakened isolation boundary.

**Option C — hybrid**: investigate chromium site-isolation exceptions or process-sharing
configurations that preserve some isolation at reduced cost. Unproven, research-grade.

### Second-order question: metric interpretation

Private Bytes counts ~117 MiB of bun committed-never-resident memory. RSS (physical pressure)
is materially lower (~545-595 total). If the target is about physical RAM, first-class RSS
reporting changes the picture without any optimization. Owner decision on interpretation —
no measurement manipulation implied.

### Token/cost axis (Stage 5) — separate from memory floor

- tools/list schema cache: PR #134 open (CPU/alloc churn elimination)
- 85% of every agent-step request body is tool schemas; 87% of those are HUB corporate MCP —
  schema size reduction is HUB-controlled, needs tool-selection quality validation
- compaction first-attempt carries full schemas (structural, compaction.ts exact call graph) —
  upstream patch candidate, owner decision

## STAGE 4 DESIGN FOUNDATION: adaptive lifecycle (2026-12-08, evidence-assembled, not yet implemented)

Program-direction consequence said pruning cannot reach 350-550 — lifecycle levers must carry it.
This section assembles the verified facts that shape the design BEFORE implementation, so no
session re-derives them.

### Verified facts (sources: DESKTOP-PROFILE-BASELINE.md, first decomposition, ledger sections above)

1. **Dormant teardown already works**: navigating away from /ai-agent destroys the iframe, revokes
   the broker binding and disposes the session (RevokeAsync -> DisposeCurrentSessionLocked);
   Bun+AgentTools exit within 1.15-1.48 s; ~555-602 MiB private released. Portal-only tree ~210 MiB.
2. **Idle memory does NOT decay**: 40-minute installed soak — median 693.72 -> 681.96 MiB over the
   visible idle window (noise-level flat); JS heap separately measured stable at 46.0 MiB heapUsed
   from t~137s with zero idle churn. Whatever the assistant touches while open stays resident.
3. **UNRESOLVED ANOMALY**: in one soak, NEW Bun/AgentTools PIDs appeared ~6 min 50 s AFTER the
   assistant was closed; a 600 s control run with route tracking did not reproduce. If real, this
   is a dormant-state regression — memory returning without user action. Investigate FIRST in the
   lifecycle epic: find the respawn trigger (keep-alive timer? retry path? binding recreation on
   portal focus?) before designing standby states on top of it.
   **Static-analysis verdict (2026-12-08)**: no autonomous respawn path found in code — desktop
   broker host/bridge contain zero watchdog/restart/reconnect/timer logic (bind happens ONLY on
   an inbound frontend open command), AiAgent mount/unmount lifecycle is clean (unmount ->
   controller.dispose -> revoke, effect re-runs only while mounted), the route is lazy and
   mounted exclusively at /ai-agent. Remaining hypotheses: (a) external interaction in the
   original installed-app soak (no route tracking there), (b) observation artifact. Verdict:
   insufficient evidence of a defect — MONITOR, do not block lifecycle work. Reproduction
   protocol for the live phase: installed-app soak with route tracking AND broker-session
   creation logging correlated by timestamp; if Bun spawns without an open command, capture the
   bridge host message log before treating it as real.
4. **Restart cost is high**: cold bind+spawn-to-composer ~10-13 s fresh / ~2.9-9.7 s warm-profile;
   dominated by manifest crypto (~4.3 s) + OCR tree rehash (~3.3 s, now lazy post-#131) + spawn.
   A standby-resume that pays full bind cost is a user-visible regression — design must either
   cache/reuse validation trust or accept the latency only after long idle.
5. MCP initialize is cheap (2.14 s) and AgentTools is only 30-31 MiB — small lever, do after shim.
6. Shim standing ~358-465 MiB is the dominant component and empirically irreducible by pruning;
   renderer 163-218 MiB second.

### State model to implement

- **Active**: assistant open + interaction within the window — everything hot (today's behavior).
- **Standby**: assistant open but idle — the 350-550 target is measured HERE (assistant open).
  Levers in order of value/risk:
  a. MCP idle shutdown (AgentTools exit after N minutes without tool traffic; shim drops the
     connection; re-spawn on next tool need — initialize 2.14 s, per-tool-call latency amortized).
     ~30 MiB standing. BLOCKED on #140 merge (patch-chain touch) — implement immediately after.
  b. Renderer standby trim: markdown worker idle-out (never idles today — markdown-worker-machine.ts:65-68),
     layered cache reduction, image buffer release, WebView2 MemoryUsageTargetLevel=low when hidden/idle.
     Target significant part of 163-218 MiB. Upstream-patch surface — sequence with #140 chain.
  c. Shim hibernation (the big one, hardest): state IS persisted (SQLite sessions), so a stop+restart
     cycle is transparent EXCEPT latency. Needs: validation-trust reuse to cut resume cost below ~2-3 s,
     in-flight protection (never hibernate mid-request), exact resume triggers. Design separately
     after a+b measured — do not bundle.
- **Dormant**: closed — already works (fact 1); the anomaly (fact 3) is the only open correctness question.

### Measurement gate (prerequisite, owner stage order)

Baseline matrix BEFORE any lifecycle claims, all in one harness with --soak-seconds (PR #148):
30s/1m/5m/15m steady-state per configuration: (a) current main, (b) upstream same-version,
(c) each lifecycle lever as it lands. Split per-role private/RSS/CPU; RSS reported first-class
(owner's interpretation question documented above — private bytes counts ~117 MiB of bun
committed-never-resident memory; physical pressure is materially lower).

### Sequencing (dependency-ordered)

1. Investigate dormant-respawn anomaly (fact 3) — correctness before optimization.
2. Baseline soak matrix on current main (machine time, harness ready post-#148).
3. MCP idle shutdown after #140 merges (or rebase-based implementation if review stalls —
   owner decision, do not stack uninvited).
4. Renderer standby trim items as separate small PRs.
5. Shim hibernation design review with owner before implementation — UX latency tradeoff is a
   product decision, not purely technical.

## MCP IDLE SHUTDOWN — concrete implementation design (2026-12-08, v2.4.5 source-verified)

Analysis of the v2.4.5 upstream MCP layer (packages/core/src/mcp/) shows the resilience contract
already provides everything idle shutdown needs — the implementation can be almost entirely
hub-side with **zero upstream patches**:

Verified upstream facts (file:line in packages/core/src/mcp/index.ts):
1. `revive` (index.ts:660-667): "Reconnect only when a request needs the server" — reconnection
   is already lazy/on-demand under the server lock, with backoff preventing reconnect storms.
2. Retained tools (lifecycle.ts phases + resilience.ts:730): when a server disconnects, its tool
   catalog, instructions and skills are RETAINED and stay registered — the model still sees the
   tools while the server is down; KV-persisted listing (`mcp/tools/` prefix, 30-day TTL) even
   survives shim restarts.
3. callTool (index.ts:1358+) routes through `connected(server)` which triggers `revive`; local
   server start spawns the child process fresh, so a killed server transparently respawns on the
   next tool call (initialize handshake measured at 2.14 s — acceptable amortized cost).
4. ReplyLost semantics protect correctness: a call interrupted mid-flight by a reconnect is NOT
   blindly retried (index.ts:1362-1373).

Design — self-terminating AgentTools (hub-owned .NET, no upstream change):
- Hub.AgentTools.exe implements its own idle watchdog: if no MCP request arrives for N minutes
  (proposal: 10 min, owner-tunable), the process exits cleanly.
- The shim observes the transport close and walks the standard disconnect path: tools retained,
  no error surfacing to the user, next tool call revives a fresh process.
- In-flight safety is structural: the watchdog only fires after N minutes of zero traffic, so no
  request can be in flight when it triggers. OCR invocations run through AgentTools pipe
  connections — the watchdog must count pipe activity too, not just MCP messages (verify during
  implementation: brokered OCR pipes are separate connections into the same process).
- Measured standing saving: ~30 MiB private whenever the assistant is open but documents/MCP go
  unused for the window — the single biggest standby lever after the shim itself.

Implementation status (2026-12-08): steps 1+2a **DONE in PR #149 (perf/agenttools-idle-watchdog)** —
opt-in watchdog (HUB_AGENTTOOLS_IDLE_SHUTDOWN_MINUTES, disabled by default pre-v2.4.5),
stdin-bytes + in-flight-call accounting (in-flight is the load-bearing signal; brokered OCR
runs inside in-flight calls so it needs no separate accounting), graceful host-stop shutdown,
14 new clock-injected tests, 209/209 green. Remaining when unblocked (post-#140 merge):
1. Integration proof that the v2.4.5 shim revives a killed server with retained tools and the
   replayed call succeeds — the upstream contract is verified in source but needs one
   end-to-end confirmation on our harness.
2. Enablement flip (shim-side env wiring for the spawned server) — deliberate separate step.
3. A/B measurement: assistant open + idle 15 min, AgentTools absent vs present, harness soak.
4. Watch for the edge: sessions where the model is mid-conversation with document context —
   revive latency lands inside a tool call the user is waiting on; 2.14 s initialize is the
   worst-case addition, only on the first call after the window.

---

## Consolidated baseline comparison matrix (2026-12-08, harness: scripts/perf/memory_soak.py)

> SUPERSEDED — v1 analyzer defect: multi-process roles undercounted ~2-3x. Corrected matrix and findings are in the METHODOLOGY CORRECTION v2 section at the top of this file. The tables below are the historical v1 record.


Owner-ordered A/B/C measurement, one standardized probe scenario per config (fresh profile,
normal mode, mock LLM), full process tree sampled at 1 Hz, milestones anchored to probe end.
All runs: probe exit 0, no early desktop death, ~900 samples over the full 15-minute idle soak.
Private bytes, whole tree totals unless noted.

| config | peak MiB | +30s | +1m | +5m | +15m | bun@15m | renderer@15m |
|---|---|---|---|---|---|---|---|
| A-preopt (main before startup optimization) | 892 | 732 | 705 | 672 | 669 | 425 | 75 |
| B-post131 (main after PR #131) | 783 | 614 | 578 | 555 | 533 | 291 | 79 |
| C-clean (upstream OpenCode, same version) | 830 | 671 | 638 | 616 | 612 | 401 | 74 |
| D5-multiturn (B + multi-turn conversation) | 825 | 593 | 576 | 559 | 535 | 278 | 85 |
| V0-discrim (idle bun teardown experiment) | 762 | 600 | 562 | 274 | 210 | absent | 88 |
| B245-post131 (B + v2.4.5 runtime, pre-merge preview of #140) | 731 | 578 | 542 | 523 | 524 | 279 | 78 |

Per-role detail at +30s for B-post131 (private MiB): bun.exe 351.9, renderer 89.1,
hub.desktop.exe 54.7, browser 39.8, hub.agenttools.exe 30.9, gpu-process 28.2, utility 9.8,
crashpad 3.1, other 6.2.

### Findings

1. **PR #131 cut steady-state idle by 136 MiB (669 -> 533) and peak by 109 MiB**, far beyond
   a pure latency effect: deferred/lazy work during startup also means memory never touched
   is memory never retained. bun.exe steady-state dropped 425 -> 291 MiB.
2. **B-post131 already sits at the top edge of the 350-550 MiB target band** — before any of
   the 12 queued optimization PRs merge. The copy-chain PRs mostly attack transient peaks;
   the remaining steady-state levers are the lifecycle items below.
3. **Optimized HUB is lighter than clean upstream** (533 vs 612 at 15m): upstream carries
   ~79 MiB more standing weight in the identical scenario, so the corporate additions
   (documents, OCR, MCP tools) are not the regression source — the startup optimization
   more than compensates them.
4. **Multi-turn conversation does not leak** (D5 vs B: 535 vs 533 at 15m, within noise) —
   steady-state is conversation-length-independent in this window.
5. **The lifecycle lever is the biggest single remaining prize**: in the V0 idle-teardown
   experiment bun exits and the tree settles at **210 MiB** — a ~320 MiB standby saving
   potential vs B. This is exactly what MCP idle shutdown (#149, ~30 MiB slice), renderer
   standby trim and shim hibernation attack incrementally.
6. Memory settles fast then goes flat: most decay happens in the first 5 minutes
   (614 -> 555 in B), 5m -> 15m is only -22 MiB. Idle memory does not meaningfully
   self-release beyond the settle — standing memory must be removed by lifecycle design,
   not waited out.
7. hub.agenttools.exe holds ~31 MiB private regardless of activity — the target of PR #149.

8. **JS heap vs native split inside bun.exe (memstats-instrumented runs T1/T2, convergent
   across both)**: at idle steady-state heapUsed stabilizes at ~46 MiB, heapTotal ~56 MiB,
   external+arrayBuffers ~12 MiB — against bun.exe private bytes of ~274-291 MiB in the
   matrix. Decomposition: the entire JavaScript heap is only ~16% of bun's idle footprint;
   external/arrayBuffers add ~4%; the remaining **~200 MiB is native memory** — the Bun
   runtime itself (compiler infrastructure, sqlite, native bindings, thread stacks).
   Decisive consequence for sequencing: renderer/JS-level trims (caches, markdown worker,
   image buffers) attack at most the ~58 MiB heap+external slice — even perfect elimination
   of all of it saves <20% of bun. The native floor is irreducible while bun runs, which is
   exactly why the lifecycle path (V0 experiment: 210 MiB whole-tree floor with bun absent)
   outranks every in-process optimization. Shim hibernation/idle teardown is not one option
   among many — it is the only mechanism that touches the dominant term.

Replication CONFIRMED (2026-12-08, memsoak-B-post131-41d3ab1d, fresh PerfBench desktop
build + main-merged kit, probe rc=0, no early death): peak 734 MiB, +30s 584, +1m 549,
+5m 524, +15m 520 (bun 274, renderer 80). vs the original B run (783/533): run-to-run
spread is ~50 MiB at peak and ~13 MiB (2.4%) at the 15-minute steady-state milestone —
the matrix ordering (A > C > B >> V0-idle-teardown) is stable far beyond noise.

v2.4.5 migration posture (2026-12-08, memsoak-B245-post131-e620bc76, probe rc=0, no early
death, identical scenario): peak 731 MiB, +15m steady-state 524 MiB (bun 279) — inside the
B replication band (520-533). **The #140 migration is memory-neutral**: it neither helps
nor hurts the memory posture, so the owner decision can rest purely on resilience/feature
merits — and it carries no memory-regression risk while unblocking the MCP idle-shutdown
path (PR #149 enablement).

## Token payload measurement (Этап 5 evidence, mock-LLM captured request bodies)

Source: memsoak-T1-tokens / T2-pertool runs (2026-12-07), mock LLM logging exact request
sizes on the wire — convergent across both runs.

| request kind | bodyBytes | toolsBytes | messagesBytes | tools | messages |
|---|---|---|---|---|---|
| main agent loop call | 84,250 | **71,827 (85.2%)** | 12,240 | 73 | 2 |
| auxiliary tools=0 call (title/compaction-class) | 2,220 | 0 | 2,048 | 0 | 2 |

Findings:
1. **Tool schemas dominate every agent-loop request: 71.8 KB of 84.3 KB (85%)** with only
   2 messages in context. At ~3.5-4 bytes/token for JSON, that is roughly **18-20k tokens
   of tool schema per request** before any conversation content — 73 tools averaging ~984
   bytes of schema each.
2. The constant cost scales badly in the *cost* dimension but is fixed in the *context*
   dimension: messagesBytes grows with the conversation while toolsBytes stays pinned at
   71.8 KB on every single call, cached or not (DeepSeek prompt caching reduces the *price*
   of the repeated prefix; the tokens still occupy the context window on every request).
3. **Upstream already issues some calls with tools=0** (2.2 KB total — a 38x size
   difference): the tools=0 request shape exists in the runtime, so excluding tool schemas
   from compaction-class requests — where tool selection is impossible by construction —
   is aligned with an existing upstream pattern rather than a foreign architecture.
4. Schema-cache status: backend schema cache already landed (merged PR #134); the remaining
   Этап 5 question is purely the compaction-exclusion measurement and the DeepSeek
   tool-choice quality guardrail — measurement must compare identical tasks with/without
   schema exclusion before any merge decision (owner instruction: do not degrade DeepSeek
   tool selection quality).

## Private Working Set and idle CPU dimensions (completing the Этап 3 measurement matrix)

PWS collection was added mid-program (D3 experiment), so only the two newest runs carry it —
they agree tightly: **PWS ~405-407 MiB against private bytes ~520-524 MiB at the 15-minute
idle milestone**. Roughly 115 MiB of private memory is outside the working set at idle
(paged-out or never-touched commit) — private bytes overstate the physical RAM pressure of
the idle assistant by ~22%, though private remains the correct capacity-planning metric
since any touch can re-fault it.

Idle CPU (whole tree, user+kernel, averaged over the last minute of each 15-minute soak):
all measured configs sit at **~0.5-1.7% of one core** — there is no idle busy-loop or
runaway background timer in any variant; CPU is not a memory-program concern. Small
differences between configs at this scale are within sampling noise and are not claimed
as optimization effects.

## Tool-schema ownership attribution (2026-12-08, live MCP tools/list probe of the shipping Hub.AgentTools.exe)

The 71.8 KB per-request tool-schema payload decomposes by ownership:

| owner | tools | schema bytes | share of 71.8 KB |
|---|---|---|---|
| **HUB MCP server (Hub.AgentTools)** | 18 | **35,165** | **49%** |
| upstream OpenCode builtin | ~55 | ~36,662 | 51% |

Per-tool HUB schema sizes (bytes): fill_template 3,171; create_eml 3,089; create_xlsx 2,692;
create_docx 2,638; create_pdf 2,388; edit_pdf 2,241; convert_document 2,152; edit_xlsx 2,087;
edit_pptx 2,009; edit_docx 1,988; create_pptx 1,981; extract_tables 1,879; read_eml 1,323;
read_pages 1,304; validate_artifact 1,286; read_document 1,141; inspect_document 977;
inspect_template 819.

Consequences:
1. **Half the tool-schema overhead is HUB-owned** — no upstream patch, no conflict with the
   #140 migration: description/parameter slimming, schema reuse via $ref-style consolidation,
   or dropping rarely used tools are all purely hub-side levers.
2. The owner guardrail applies in full: schema text is what DeepSeek reads to pick tools —
   any slimming requires the identical-task tool-selection quality A/B before merge
   (Этап 8 measurement). Unmeasured slimming is rejected by construction.
3. Compaction-exclusion remains orthogonal and strictly larger in scope: it removes all
   71.8 KB from compaction-class calls regardless of ownership.

## Lean-build tree-level verdict (closing Этап 4 pruning line with full-soak evidence)

V1-providers full 15-minute tree soak (memsoak-V1-providers-431c4bd5, probe rc=0, 898 samples):
peak 765 MiB, +15m steady-state **545.7 MiB (bun 290.6)** — statistically indistinguishable from
the B-post131 baseline band (520-533, bun 274-291) and if anything marginally worse. Combined with
the heap/native attribution (native floor ~200 MiB dominates bun regardless of loaded JS), the
provider/plugin pruning line is now rejected at every measurement level: micro (bun_floor),
memstats, and full tree. Physical removal of unused packages cannot pay because unimported code
never enters memory in the first place — bundle size is a disk/installer concern, not a RAM one.
A second replication soak is archived in memsoak-out for completeness. Do not reopen without a
mechanism hypothesis that addresses the native floor.

## MCP revival contract — classification question CLOSED by source verification (2026-12-08)

The one remaining design risk for idle self-termination (PR #149) was whether a GRACEFUL
exit of the MCP server process would classify differently from a crash — potentially
landing in a terminal state without revival. Verified in v2.4.5 source
(packages/core/src/mcp/index.ts):

1. When the connection ends on its own — stdin/stdout close, which is exactly what a
   graceful host stop produces, indistinguishable at transport level from a crash — the
   `drop` handler fires: phase becomes `Failed` with `retained` tools preserved and
   `retry: { failures: 0, retryAt: 0 }`.
2. `retryAt: 0` means the revival predicate (`currentTime >= retryAt`) is immediately
   satisfied — **no backoff delay on the first revival**.
3. Upstream's own comment states the design intent verbatim: "A connection that ended on
   its own keeps its last tools unless it needs auth. Only a request may revive it."
4. `revive` runs only when a request needs the server, under the server lock; local server
   start spawns a fresh child process.

Conclusion: the graceful-shutdown path chosen in #149 (host stop rather than kill) is the
correct one — clean exit is revival-compatible BY DESIGN, not by accident, and the first
post-idle tool call pays only the process spawn + initialize cost (~2.1 s measured) with
zero backoff penalty. The remaining post-#140 checklist item shrinks to a single
end-to-end confirmation run; the design risk is retired by source.

HARNESS FACTS (hard-won, migration verification 2026-12-08):
- \--artifact-root\ for memory_soak takes the kit root WITHOUT the /runtime suffix; the desktop
  provider appends runtime/ itself. Passing .../kit/runtime makes validation fail in ~1 ms.
- \--gui-public\ must point at the PARENT directory containing the opencode-gui/ subdirectory,
  not at the artifact directory itself: OpenCodeGuiVirtualHost.ResolvePublicRoot requires
  <root>/opencode-gui to exist, else the virtual host never attaches and the assistant iframe
  fails navigation with chrome-error://chromewebdata/ (probe fails open-assistant 45 s timeout).
- Probe evidence lands in <run>/browser.json (not stdout); browser.log stays empty by design.

