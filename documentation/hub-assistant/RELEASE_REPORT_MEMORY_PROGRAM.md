# HUB-IT Memory Program — Final Release Report (2026-12-12)

## Exact coordinates

| coordinate | SHA / value |
|---|---|
| main baseline | `a82ae5b7d6ac6eb5bf6450d64cdf4e553af30110` |
| integration branch | `integration/memory-release-245` |
| integration HEAD | `d87016a458f2a95fa83122ff10c1c9f5ded88421` (PR #156 CI gate: all checks green) |
| upstream opencode base | v2.4.5 (`891bb1ba`) |
| pinned runtime | Bun 1.4.4 |
| kit artifacts | shim runtime EXITCODE=0 + GUI assets EXITCODE=0 — both built from integration HEAD; runtime smoke PASS |
| artifact sha256 | pipe-shim.js `E2C6B946504C8428DBD9…` (7 188 185 B); bun.exe `CB1D8E6564E655E49D30…` (115 281 496 B, pinned Bun 1.4.4); GUI assets 2109 files |

## Verification results (all evidence reproducible)

### Compile and unit level — PASS
- Hub.Desktop / Hub.AgentIsolation compile Release: **0 errors / 0 warnings** (integrated tree, .NET SDK 8.0.428)
- `OpenCodeInstanceCoordinatorTests` 11/11 PASS (post-currency fix)
- `OpenCodePipeBrokerTests` **103/103 PASS** including 5 new egress accounting regressions
- v2.4.5 patched tree `bun check`: **zero type errors** (531-file server project)
- analyzer regression tests 12/12 PASS (methodology v2)

### Patch chain level — PASS
- Shim chain (13 patches, incl. 0011 provider pruning) and GUI chain (16 patches) both apply clean in series order onto pristine v2.4.5
- Artifact manifest self-consistency: **13/13 shim + 16/16 GUI entries** hash/size verified
- Structural equivalence v2.4.2↔v2.4.5 verified for every ported patch

### Runtime level — PASS
- Official kit pipe-shim bundle driven over the binary pipe protocol: **Ready handshake + API roundtrip (GET /config) PASS**
- Upload regression harness **11/11 PASS** on pinned Bun 1.4.4: byte-exact roundtrip, split signatures, no-clobber, no partial published files, concurrent finalize exactly-one-wins, size cap, admission quota 4×204+4×429, abandoned-zero-residue, finalize memory delta ~0.1 MiB (was ~8 with concat), **workspace-failure quota restoration** (8×8 MiB failed finalizes then successful retry)
- egress accounting: aggregate cap rejects second concurrent stream at correct threshold; quota fully released after completion

### Security posture — verified
- restrictive Config layer: `project:false, claude:false, global:false, system:false` — the v2.4.5 system-level source (`%ProgramData%\opencode`) suppressed by construction, not incidental coupling
- `Effect.catchAll` runtime hazard (nonexistent in effect@4.1.0) found by typecheck and fixed before it could fire
- provider pruning: stock cloud plugins unreachable by policy are out of the import graph — bundle 16.4→13.0 MiB (6.86 MiB minified in official build), aws-sdk optional-peer resolution failure eliminated

## Accepted optimizations (merged into integration branch)

| PR | what | verdict |
|---|---|---|
| #137 | streamed document-upload finalize (no concat), quota-restore fix | accepted after remediation |
| #141 | IPC base64 decode direct from utf-8 | accepted |
| #142/#143 | OCR input/output streaming | accepted |
| #144 | WebView2 post backpressure bound + post-currency probe | accepted after remediation |
| #145 | SSE coalescing | accepted |
| #146 | zero-copy egress segments + honest 2× assembly accounting | accepted after remediation |
| #147 | document stream-once in agent-tools | accepted |
| #148 | readiness soak harness | accepted |
| #150 | exact-size pipe frame payloads | accepted |
| #152/#154/#139 | audit, analyzer v2 methodology, corrected ledger | accepted (documentation) |
| #140 | v2.4.5 migration incl. effect@4 completion + provider pruning | accepted — ported once, last in sequence |

## Rejected / deferred

| item | verdict |
|---|---|
| #149 idle watchdog | **deferred unmerged** — owner does not accept residual check-then-shutdown race; lazy reconnect is not exactly-once proof. Research preserved on branch. No custom MCP lifecycle will be built |
| #151 compaction strip | closed unmerged — dependencies verified absent |
| async spool subsystem (#137 original) | rejected — mutex/watchdog complexity not justified for 8 MiB marginal saving; variant D strictly simpler |
| shim 0007/0008 removal | rejected with evidence — no stock equivalence exists; one-line patches stay |
| GUI chain removals | none — no evidenced removal candidates; mostly HUB-feature code |

## Metrics policy (owner-binding)

- **PWS** is the primary operational resident-memory metric; 350–550 MiB band applies to whole-tree PWS in typical use
- **Private Bytes** remains an independent mandatory commit metric; the original PB goal is not re-declared achieved by substitution
- corrected baseline reference points (analyzer v2): light-open PWS 404–426 MiB, PB 619–639 MiB; close floor 166 PWS / 216 PB

## Honest open items — NOT completed in this program

1. **Interactive installed-application acceptance** (real providers, MCP+RBAC, documents/templates, OCR, Vision, websearch/webfetch, approval, cancellation, session history/restore, long compaction dialog, employee isolation, orphan-free close): requires the corporate desktop environment with real gateway credentials. The kit artifact is ready and runtime-smoke-proven; the acceptance session itself is the remaining owner-side gate. QA_ACCEPTANCE_RUNBOOK.md covers the procedure.
2. **Final comparable memory benchmark** on the integrated kit: infrastructure ready (`scripts/perf/memory_soak.py` + corrected analyzer v2 + 12/12 regression tests); needs the same desktop harness session. Historical runs are recomputed and ledgered for comparison.
3. ~~GUI kit build~~ — **DONE after report filing**: `build-opencode-gui.ps1` EXITCODE=0, assets staged into `WEB-itinvent/frontend/public/opencode-gui`. Both kit artifacts are now built from the integrated branch.
4. Kit ceremony note: OCR payload is externally provisioned by design (no in-repo build); the rebuild reused the official payload from the production kit unchanged, which is correct because no merged PR touches OCR worker binaries.

## Merge constraints

Nothing is merged to main. `integration/memory-release-245` is the single review artifact. Production untouched throughout.
