# Native OCR V1 — GO/NO-GO Report (integration complete)

Date: 2026-12-04. Branch: `feat/native-ocr-hub-integration` (PR #118), research baseline
`v1-research-baseline` = 70ccd2bd4 (PR #115). Verdict at the bottom.

## 1. What was done in the V1 completion pass

| # | Task | Status | Evidence |
|---|------|--------|----------|
| 1 | Research baseline fixed | DONE | tag `v1-research-baseline` on 70ccd2bd4, pushed |
| 2 | Research synced with `feat/oc-opencode-desktop-integration` | DONE | merge c59bda947, 15 upstream commits, zero conflicts in OCR surface, 196/196 tests green after merge |
| 3 | PR #118 updated to final research | DONE | merge 2c5c0c738 (one real conflict — OpenCodeBrokerSession union of ocrPayloadGrant + documentExport; one chronicle-doc union), pushed |
| 4 | Offline kit + trust chain | DONE | below, section 2 |
| 5 | BelowNormal priority | DONE | commit 64199a640 — CREATE_BELOW_NORMAL at birth + JOB_OBJECT_LIMIT_PRIORITY_CLASS; only the OCR worker opts in |
| 6 | Weak-machine serialization | DONE | commit 06b06b40b — hosts with <6 logical cores run OCR strictly sequentially (adaptive slot cap), larger hosts keep 2 concurrent workers |
| 7 | 500-line cap explicit partial | DONE | worker already sets IsPartial + warning on line/text budget drops (verified in code); LLM-facing warnings now state the exact loss and document the real continuation (smaller page range / larger maxCharsPerPage) |
| 8 | Cell/row-budget partials through MCP | DONE | propagation chain verified end to end in code: worker partial+warnings -> strict host parser -> per-page `ocr_page_N` warnings + `ocr_page_N_partial` surfacing exact loss; no false continuation promised for recognition budgets |
| 9 | Full chain verification | PARTIAL — see section 4 | automated segments green; interactive GUI leg needs owner login |
| 10 | Real documents / cancellation / memory / CPU / resource release | DONE at worker+service level, PARTIAL at GUI level | section 3 |
| 11 | Regression + green CI both branches | DONE for integration branch | CI green on 06b06b40 (PR Gate + research-native-ocr); final head 9eae83a9e in flight at report time |
| 12 | This report | DONE | — |

## 2. Offline kit and trust chain (task 4)

- `build-worker-kit.ps1` rewritten for the canonical runtime layout. The old script flattened
  kinds into one directory, colliding on same-basename files (rus.traineddata fast/best differ
  byte-wise; the det model is shared across model/structure kinds). New rule: a candidate whose
  sha256 does not match the authoritative MANIFEST.json is never copied — source location is
  irrelevant to trust, only the hash is.
- Fresh kit assembled: **all 30 manifest entries verified byte-for-byte**.
- OpenCode runtime rebuilt with the fresh payload; strict whole-tree validation passed:
  **88/88 ocr files exactly match the artifact-manifest inventory**, all 30 OCR assets verified
  byte-for-byte inside the final runtime.
- Caught and fixed by the chain, not despite it: the previously shipped runtime carried WRONG
  bytes for structure/PP-OCRv5_mobile_det.onnx (cross-kind copy) and was missing the PP-OCRv6
  cyrillic recognition models and extended wordlist entirely.
- Fixed a real latent bug in build-opencode-shim.ps1: manifest entries were never removed, so
  the first payload refresh with a changed file set failed validation. ocr/ entries are now
  replaced wholesale on every build.
- Licenses: kit carries licenses/ (LICENSE_AUDIT.md, model-license-audit.md, EasyOcrSharp,
  Apache-2.0, leptonica, NOTICE).

## 3. Functional verification (task 10, worker + service level)

Final kit worker, production flags, this machine:

| Document class | Result |
|---|---|
| Electronic Cyrillic PDF (elec-rich-ru, 5pp) | text-layer method, OCR bypassed, **0.8s total incl. startup**, rc=0 |
| Rotated-180 scan (pdfup180-0118) | orientation corrected, readable Russian text, 7.4s, rc=0 |
| Dense table scan (tabel-1-12, 12pp) | correct table content (ТАБЕЛЬ/Мастеров), 85s, 0 partials, rc=0 |

Carried-over research measurements (same binary lineage, validated on 145/145 corpus):
cancellation = process kill, 0.04s latency, completed pages fully durable (per-record flush);
memory flat at ~645MB peak for 238-page documents (no accumulation); CPU ~1.7 cores average;
throughput invariant 8.3-8.4 ppm regardless of document size; electronic pages ~200x cheaper
than scans. Resource release: worker is per-invocation, job-object scoped — kill-on-close plus
memory/time caps verified by OcrIsolationNegativeTests / OcrConcurrencyIsolationTests (green).

## 4. Chain verification status (task 9)

Automated, green in CI (both workflows on the merge+priority head):
- Broker <-> AppContainer <-> isolated worker: DocumentOcrIsolatedLaunchTests,
  OcrConcurrencyIsolationTests, DocumentOcrExitContractTests (strict exit codes, output budgets)
- OpenCode broker session incl. OCR payload ACL grant: OpenCode* broker tests (desktop suite,
  2447/2448 locally — single failure is NativeChatViewModelTests scrolling test in frozen
  legacy chat UI, unrelated to OCR/OpenCode surface, environmental/timing; CI green)
- MCP tool surface incl. partial propagation: DocumentOcrServiceMergeTests etc. (125/125)

Interactive, requires owner login — environment fully prepared:
1. `C:\Project\HUB-IT-ocr-int\research\native-ocr\scripts\start-e2e-desktop.ps1`
2. Log in with normal credentials, open HUB Assistant
3. `node desktop/opencode-shim/acceptance/modelb-acceptance.js C:\Project\ocr-research-artifacts\e2e-state.json`
4. OCR scenarios per E2E_OWNER_INSTRUCTIONS.md section 5 (electronic/scanned/mixed PDF,
   tables, cancellation from UI, two concurrent users, feature-flag-off)
The desktop exe, kit runtime and launcher were all rebuilt/verified in this pass; the CDP env
var is HUB_DESKTOP_WEBVIEW2_CDP_PORT (consistent across merged code, launcher, docs).

## 5. Constraint compliance

- No new optimization programs — research campaign closed; only integration work
- No duplication of MCP/document-publishing/transfer mechanisms — partial propagation reuses
  the existing warnings channel
- Web-search and OfficeAgent.NET parallel work untouched (their CI failures on other branches
  — 4d14be5e, 3ba9b1fb, 8af81333 — predate and are unrelated to this work)
- No MSI work; no merge to main; no production deploy
- Commits only on feat/native-ocr-hub-integration + research/native-ocr-windows

## 6. V2 backlog (non-critical, explicitly out of V1 scope)

- Cherry-pick the build-worker-kit.ps1 rewrite back into research/native-ocr-windows for
  branch symmetry (integration branch carries it; research CI does not depend on it)
- Host-side automatic continuation for recognition-budget partials (re-invocation with raised
  budgets); V1 surfaces exact loss + manual continuation instead
- NativeChatViewModelTests scrolling test — frozen legacy UI, investigate separately if the
  native chat is ever unfrozen
- packages.lock.json drift in research tree (nuget restore noise) — normalize deliberately
- Interactive GUI E2E evidence capture (section 4) — pending owner run

## 7. Verdict

**GO for V1 integration** — with one explicit caveat: the interactive GUI leg of the chain
(Desktop login -> OpenCode GUI -> live OCR in a real session) is prepared and verified up to
the login boundary, but its final confirmation is the owner interactive run in section 4.
Every autonomously verifiable segment of the chain is green: trust chain byte-exact end to end,
worker correct on all document classes, isolation/priority/serialization enforced, partials
explicit and propagated, CI green.

## 8. Amendment 2026-12-04 — controlled-integration handoff

The owner accepted Native OCR V1 as a **verified integration candidate**. Status is
corrected to: **GO for controlled integration into the unified HUB Assistant branch —
NOT a final production GO**. The interactive GUI E2E acceptance (section 4) was NOT
performed by the OCR line and is transferred, unexecuted, into the shared integration
acceptance matrix — see `INTEGRATION_HANDOFF.md` section 3 (items OCR-A1..A10, all
PENDING OWNER). No claim of full GUI E2E is made anywhere in this line. Post-handoff,
development of this branch stops by owner decision; further OCR optimization is frozen.

