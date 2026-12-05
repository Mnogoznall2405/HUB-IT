# OCR Integration Handoff — consolidation of HUB Assistant streams

Date: 2026-12-04. Author: OCR integration line (PR #118). Audience: the integrator merging
PR #118 together with PR #125, #126, #127, #129 into the unified HUB Assistant branch.
Status of the OCR line: **GO for controlled integration — NOT a final production GO**
(interactive GUI E2E acceptance is pending, see the acceptance matrix section).

## 1. Checkpoints and dependencies (fixed)

| Checkpoint | Value |
|---|---|
| Research baseline tag | `v1-research-baseline` = `70ccd2bd4` (immutable) |
| Research HEAD (PR #115) | `7dbf6e3d3` — CI green (PR Gate + research-native-ocr) |
| Integration HEAD (PR #118) | `c752f95f9` — contains ALL of research, zero divergence |
| Integration CI | green at `7ecc711a`; re-run expected green on `c752f95f9` (merge-only commit) |
| Base branch of PR #118 | `research/native-ocr-windows` (chained); research base is `feat/oc-opencode-desktop-integration` |

Dependency fact that simplifies consolidation: **PR #118 is a strict superset of PR #115**.
Merging `feat/native-ocr-hub-integration` alone brings in the entire OCR line — there is no
separate research-only remainder. Verified 2026-12-04: rev-list divergence is 0/40 (nothing
research-only; integration is 40 commits ahead).

## 2. Per-PR collision analysis and merge guidance

### PR #125 (backend MCP read tools) — LOW collision risk
WEB-itinvent/backend heavy (36 files), no shared surface with OCR. Merge independently.
One touchpoint to verify: `tests/test_assistant_gateway.py` — OCR does not touch it.

### PR #126 (local document tools) — MEDIUM collision risk
255 files, mostly frontend/backend, but it expands *local document tools* — the same MCP
document surface the OCR fallback hangs off. Verify after merge:
- `DocumentToolService` warning strings are additive in OCR (`ocr_page_N`, `ocr_page_N_partial`,
  `ocr_applied`, `extraction_truncated` continuation hint). If #126 reshapes the result
  contract, keep the OCR warnings flowing — they are the partial-result channel, dropping
  them reintroduces silent text loss.
- OCR never changed any schema — additive warnings only, so the burden is on preserving them.

### PR #127 (brokered stock web tools) — HIGH collision risk
Touches `desktop/Hub.AgentIsolation`(11), `desktop/opencode-shim`(6), `desktop/Hub.Desktop`(9),
`desktop/Hub.Desktop.Tests`(12) — the exact OCR integration surface. Specific guidance:
- `Hub.AgentIsolation`: OCR adds `BelowNormalPriority` to `AgentIsolationLimits` (optional,
  default false), two constants in NativeMethods, job-limit wiring in WindowsJobObject,
  creation-flag wiring in IsolatedProcess. All additive — merge union, never drop the
  creation-flag half (without it the priority is racy) nor the job-cap half (without it a
  child could raise its priority).
- `OpenCodeBrokerSession.cs`: the union-merge pattern is already established —
  constructor takes BOTH `ocrPayloadGrant` and `documentExport`. Any further parameter
  introduced by #127 must be added the same way. Invariants that must survive:
  (a) `ocrPayloadGrant` is session-scoped, created only when the payload exists, disposed in
  the catch path AND with the session; (b) export lifetime binding; (c) the OCR environment
  variables are set only when ALL payload pieces verify present (fail-closed).
- `artifact-manifest.json` in opencode-shim: **never hand-merge this file** — it is
  machine-generated. Post-merge resolution is always: rerun
  `desktop/opencode-shim/build-opencode-shim.ps1 -OcrPayloadRoot <staging>` and commit the
  regenerated manifest. Textual conflict resolution of hashes is guaranteed-wrong by design.

### PR #129 (vision input, DRAFT) — HIGH collision risk, draft status
Touches opencode-shim(7), AgentIsolation(6), opencode-gui(4). Same rules as #127. Being a
draft, prefer landing it AFTER the stable streams. Its MCP additions (image input) are
orthogonal to OCR output contracts — no semantic conflict expected, but the shim patchset
will overlap textually; see patch guidance below.

### Shared opencode shim patches (upstream-patches/v2.4.2/)
Multiple streams add numbered patches to the same directory. The patch series is applied in
filename order with a stamp mechanism (`Patchset stamp matches; skipping`). If two streams
both add patches:
- renumber to a single consistent series; never leave duplicate numbers;
- after renumbering, the stamp invalidates automatically (content-derived) and the patchset
  re-applies on the next kit build — verify with a clean build, not just inspection;
- the pipe-shim.js bytes are content-derived from upstream+patches, so ANY patch change
  requires a kit rebuild for the artifact manifest to be honest again.

### MCP contracts (cross-cutting)
- OCR worker output contract is additive-only: new diagnostic fields (escOutcome, baseRects,
  hiRects, respacerScoreBest) may appear; host parsers must ignore unknown fields. The host
  pipeline enforces a method-name whitelist (`ocr`, `scan-regions-ocr`, `text-layer`,
  `skipped-pixel-limit`, `structure-ocr`, `error`) — extend it consciously, never silently.
- rc semantics: 0 = complete, 5 = explicit partial (some pages/values incomplete), 2/3/4 =
  hard failure. Silent omission is a hard violation enforced by the strict exit contract tests.
- Partial propagation: worker partial+warnings -> host warnings -> AI-visible tool warnings.
  This is the ONLY sanctioned channel; do not duplicate it inside other MCP plumbing.

### Offline kit (cross-cutting)
- Canonical builder: `research/native-ocr/scripts/build-worker-kit.ps1` — kind-aware,
  sha-verified, canonical layout (`worker/`, `models/ppocrv5-cyrillic`, `models/structure`,
  `tessdata-fast|best`, `wordlists`, `licenses/`, `MANIFEST.json`).
- NEVER regenerate MANIFEST.json hashes to make verification pass — that defeats the chain.
- Assets are NOT in git; they arrive via the offline asset cache (`C:\Project\ocr-research-artifacts`).
- After ANY merge touching the worker sources, rebuild kit AND runtime; verification is
  byte-exact end to end (30/30 assets, 88/88 inventory) — cheap and catch-everything.

## 3. Integration acceptance matrix (seed — extend per stream)

Interactive GUI E2E acceptance of the OCR line is **PENDING OWNER RUN** — it has NOT been
performed. Do not mark it done without actually running it. Environment is prepared and
verified up to the login boundary (fresh desktop exe, verified kit runtime, consistent
launcher).

| ID | Scenario | Level | Status | Owner |
|---|---|---|---|---|
| OCR-A1 | Chain smoke: GUI write-read, edit, glob, grep via modelb-acceptance.js | interactive | PENDING | owner |
| OCR-A2 | Electronic PDF: text-layer extraction, no OCR | interactive | PENDING | owner |
| OCR-A3 | Scanned PDF: OCR recognition, correct Cyrillic | interactive | PENDING | owner |
| OCR-A4 | Mixed PDF: native text + scan-regions OCR, no duplication | interactive | PENDING | owner |
| OCR-A5 | Dense table invoice; serial-number lookup | interactive | PENDING | owner |
| OCR-A6 | Cancellation from UI mid-OCR; resources released | interactive | PENDING | owner |
| OCR-A7 | Two concurrent user OCR requests (two windows/sessions) | interactive | PENDING | owner |
| OCR-A8 | Feature flag OFF: OCR unavailable, other documents fine | interactive | PENDING | owner |
| OCR-A9 | Cyrillic filename document | interactive | PENDING | owner |
| OCR-A10 | Missing models (renamed copy of kit) — fail-closed behavior | interactive | PENDING | owner |
| OCR-N1 | Worker-level: electronic/rotated-scan/dense-table verified | automated | DONE 2026-12-04 | OCR line |
| OCR-N2 | Isolation: launch/exit-contract/concurrency/negative tests | automated | DONE — CI green | OCR line |
| OCR-N3 | Trust chain: 30/30 byte-exact, 88/88 inventory | automated | DONE 2026-12-04 | OCR line |

Runbook for OCR-A1..A10: `research/native-ocr/E2E_OWNER_INSTRUCTIONS.md`
(launcher `research/native-ocr/scripts/start-e2e-desktop.ps1`, harness
`desktop/opencode-shim/acceptance/modelb-acceptance.js`, evidence into
`C:\Project\ocr-research-artifacts\e2e-evidence\`). CDP env var:
`HUB_DESKTOP_WEBVIEW2_CDP_PORT` (consistent across merged code, launcher, docs).

## 4. Explicit non-claims

- Full GUI E2E has NOT been executed; no claim otherwise. Automated coverage ends at the
  login boundary.
- The NativeChatViewModelTests scrolling failure observed locally is environmental (frozen
  legacy chat UI, untouched by this line, green in CI) — not an OCR regression.
- Production readiness is not asserted: this is a controlled-integration GO only.

## 5. Post-handoff state

The OCR development line stops here by owner decision. Research results and open
optimizations are preserved in `research/native-ocr/PERFORMANCE_BACKLOG.md` (closed campaign,
diminishing-returns verdict, all refuted/accepted hypotheses with evidence). Final report:
`research/native-ocr/V1_GO_NOGO_REPORT.md`.