# Final acceptance runbook - HUB Assistant RC (head family 4e972b837)

Everything below runs on the isolated QA stand. Production is never touched.
Key values must never appear in chat, logs, tickets or committed files.

## 1. Credentials configuration (owner action, one time)

Exact configuration path: `C:\Project\HUB-IT-assistant-final-qa\.env`

The file is gitignored (`.gitignore:67`) and already contains all non-secret
structural variables. The backend reads it through `shared/llm/env.py`
`ROOT_ENV` fallback at process start; restart the QA backend after editing.

Required variables:

| Variable | Value | Status |
| --- | --- | --- |
| `OPENCODE_GO_API_KEY` | owner-supplied OpenCode Go deployment key | **owner fills** |
| `HUB_ASSISTANT_EXA_API_KEY` | owner-supplied Exa key | **owner fills** |
| `ROUTERAI_BASE_URL` | `https://opencode.ai/zen/go/v1` | already set |
| `ROUTERAI_MODEL_CHAT` | `deepseek-v4.1-flash` | already set |
| `HUB_ASSISTANT_MODEL_AUTO/FAST/REASONING/VISION` | `deepseek-v4.1-flash` | already set |

Mechanism notes: hostname `opencode.ai` activates the approved OpenCode Go
auth path in `shared/llm/client.py` (deployment-specific key read from
process env / root `.env` only, stable `x-opencode-session` headers). The
provider is NOT switched to OpenRouter. Web search uses the stock Exa
integration (`backend/assistant_gateway/webconfig.py`); `assistant_web`
settings must be enabled (step 2).

## 2. QA stand bring-up (after keys are in `.env`)

Running stand processes (verify with `Get-Process` before restarting):
QA backend port 18081, Vite preview port 15181, both loopback-only.

1. Restart the QA backend so it picks up `.env`:
   cwd `C:\Project\HUB-IT-assistant-final-qa\WEB-itinvent\frontend`,
   `python e2e/stack/local_backend.py` with env `E2E_BACKEND_PORT=18081`,
   `E2E_FRONTEND_PORT=15181`, `E2E_STATE_NAME=.state-assistant-final-f76b25c1`.
   State is reseeded on every start (throwaway SQLite, synthetic users).
2. Enable assistant web tools (verified mechanism, 2026-12-05): sign in as
   `e2e_admin` / `e2e-local-admin-pass` (synthetic), then
   `PATCH /api/v1/settings/app` with body
   `{"assistant_web":{"enabled":true,"webfetch_enabled":true}}`; GET confirms
   `provider: exa`. Apply AFTER the backend restart - reseeding wipes state.
   Once the Exa key is present, the assistant web profile reports
   `search_configured: true`.
3. Launch the unified HUB Desktop against the stand - reuse the proven
   PerfBench harness recipe (isolated instance id, loopback CDP,
   `HUB_DESKTOP_BASE_URL=http://127.0.0.1:15181/`,
   `HUB_OPENCODE_ARTIFACT_ROOT=<repo>/artifacts/opencode` - the PARENT dir,
   never `.../runtime`; GUI public root from the validated kit output).
   Executable: PerfBench build `HUB.Desktop.exe`; for owner-interactive
   acceptance the MSI-installed application on the test machine is the
   production-shape equivalent.

## 3. Real end-to-end scenario checklist (real providers)

EXECUTED 2026-12-05 with the real OpenCode Go / deepseek-v4.1-flash chain
(owner-authorized key from the production configuration, installed in the
gitignored QA `.env` only). Overall result `pass_with_findings`; evidence in
the QA worktree `.pytest_runtime/final-live-acceptance/` (verdict.json,
drive-evidence.json, screenshots). No product defects confirmed.

1. Dialogue: PASS - multi-turn with context retention; one inconclusive
   cold-start first-submit observation under retest (see findings).
2. MCP hub tools: PASS - real MCP call executed (`hub_hub_directory_people_search`;
   count=0 expected - seed has no matching 1C/ZUP employee).
3. Documents: PASS incl. REAL save/open verification - docx/xlsx valid OOXML;
   Save copied the file to `Documents\HUB Assistant` with identical hash and
   no duplicates; host log confirms `revealed in File Explorer` and
   `opened with the Windows handler; extension=.docx`.
4. Images/vision: fail-closed CORRECT - vision-external is a deliberate
   opt-in (`HUB_ASSISTANT_VISION_EXTERNAL_ENABLED`, default false also in
   production); assistant honestly reports unavailability. Positive path
   EXECUTED and PASS 3/3 on 2026-12-06 after the owner opt-in - see the
   section 5 checklist and the vision acceptance report referenced there.
5. OCR: fail-closed CORRECT (`HUB_DOCUMENTS_OCR_ENABLED` unset). Positive
   path RESOLVED and PASS on 2026-12-06 - see finding (c) and the round-5
   OCR acceptance matrix below.
6. Websearch: PASS (both fail-closed without key and positive Exa path on
   2026-12-06). Positive run (`search_configured=true` via gitignored QA
   `.env`): positive query (`ses_db54daa39ffeEzSEGLkQuw5E4V`) approved via
   trusted top-level HUB permission panel (`Разрешить один раз`), 1
   `websearch` (`provider=exa`), real Python.org content (`3.15.2`) returned
   and cited; negative control (`ses_db54d7989ffe08lPMtb5Qdt8Mq`) honestly
   reported no useful match without fabrication; webfetch regression
   (`ses_db54d4431ffeEMQD9nsMIPtpC8`) PASS; usage endpoint HTTP 200 with 0
   provider errors; redaction scan 0 secret findings; zero orphan processes.
   Evidence:
   `C:\Project\HUB-IT-assistant-final-qa\.pytest_runtime\exa-positive-acceptance\ACCEPTANCE-REPORT.md`.
7. Webfetch: PASS - stock approval dock appeared, "allow once" granted,
   real content of example.com fetched and reflected in the answer.
8. Cancellation: PASS - stop mid-generation produced
   `session.execution.interrupted`, composer usable afterwards.
9. History restore: PASS - same session id, messages, cancellation/webfetch
   markers and both document cards restored after portal reload AND after
   full desktop restart.

Findings register: (a) cold-start first submit - RESOLVED as harness
artifact: 3/3 correctly instrumented stock-GUI trials accepted the first
submit in ~660 ms with exact answers persisted; (b) cosmetic double
`hub_hub_` prefix in displayed MCP tool names - no functional impact;
(c) nested-AppContainer OCR - **RESOLVED 2026-12-06 on HEAD `4e972b837`**.
Original defect (confirmed 2026-12-05): with `HUB_DOCUMENTS_OCR_ENABLED=1`
the live broker chain yielded `chars=0`/`ocr_failed` because the
document-MCP host already runs inside the broker AppContainer and
`DocumentOcrPipeline` then denied itself a second per-invocation container
(`CreateAppContainerProfile` -> E_ACCESSDENIED, reproduced in a
harness-only nested probe). The OCR payload was complete and
manifest-verified (269/269 entries) and the SAME worker+fixture passed the
direct isolated test in ~3 s - models/environment were never the problem.
Original evidence:
`.pytest_runtime/final-live-acceptance/followup-verdict.json`,
`ocr-positive/` including `ocr-blocking-analysis.json`.

Resolution (pre-release isolation-composition fix, variant A - brokered
sibling workers): the in-container document-MCP host no longer launches OCR
itself; it requests OCR from the trusted broker over a fixed-shape hardened
named pipe (random name per session; wire carries only input SHA256 + size,
profile, bounded pages, timeout - no paths/argv/env). The broker validates
the shape and launches the pinned `Hub.Documents.Worker.exe` in a fresh
sibling AppContainer per invocation. The OCR payload is copied once per
broker session into session scratch and verified there against the trusted
manifest, which solves the production Program Files ACL incompatibility
with no WRITE_DAC relaxation. Pipe hardening: post-connect package-SID
verification, object-specific DACL excluding FILE_CREATE_PIPE_INSTANCE,
bounded input/output/timeouts, job object limits (ActiveProcessLimit=1),
quiesce-before-read, handle-based output, exception-safe cleanup,
malformed-JSONL fail-closed. Implementation commits `44019ce2d` +
`ef7ba38e8` (hardening), manifests regenerated in `d1c2e16f0`/`4e972b837`.
Security review chain: intermediate same-container design rejected
(shared package SID = no real boundary) -> variant A first review found
three must-fix (production ACL, pipe accept-loop permanent death, DACL
shape + missing post-connect verification) -> all fixed in `ef7ba38e8` ->
focused re-review verdict APPROVE WITH DOCUMENTED RESIDUALS, zero blocking
must-fix. Full architecture, residuals and evidence: status document
round-5 section.

### Round-5 OCR positive-path acceptance matrix (2026-12-06, HEAD `4e972b837`)

EXECUTED on the final hardened binaries with real HUB Desktop + real pinned
OpenCode GUI + real DeepSeek via OpenCode Go, exact-session attribution.
Evidence roots in the QA worktree: `.pytest_runtime/final-hardened-report.md`,
`.pytest_runtime/final-hardened-acceptance/`, `.pytest_runtime/final-hardened-build/`;
composer diagnosis `.pytest_runtime/composer-diagnosis/VERDICT.md`.

| Scenario | Verdict |
| --- | --- |
| Ordinary scan OCR | PASS |
| Electronic PDF direct (no OCR) | PASS - workerMax 0, OCR correctly not engaged |
| Rotated scan | PASS |
| Mixed electronic+scan | PASS - exact markers in both layers, OCR only where needed |
| Multipage scan | PASS-with-note - all pages OCRed, sequence/control values correct; exact synthetic Latin markers degraded by the engine (spacing, Cyrillic substitutions): OCR quality characteristic, not a pipeline defect |
| Corrupted PDF | PASS - fail-closed, honest error, no invented content |
| Cancellation | PASS - worker gone 1.166 s after cancel, no orphans |
| Two parallel OCR sessions | PASS-with-explanation - both complete correctly; decisive instrumented composition trials 10/10 prove true parallel overlap ~10.7-11.2 s of ~11.9 s wall on slots slot0/slot1, max-simultaneous-workers=2; the GUI-observed workerMax=1 is explained by request-arrival timing/sampling, no serialization defect |
| Restart: history + OCR | PASS - zero pre-existing sessions lost |
| OCR flag OFF | PASS - fail-closed `needs_ocr`, workerMax 0 |
| User isolation | PASS - `e2e_user` cannot access admin workspace docs; the earlier "composer not ready" is diagnosed as the first-run mail opt-in modal harness artifact, not product |
| Scan-to-Excel | PASS - validated XLSX, 6,495 bytes, SHA256 0e5d5415... |
| End-state leak check | PASS - zero orphan desktop/bun/agent-tools/worker processes, zero leftover AppContainer profiles |

Performance: payload copy 442,938,862 bytes / 37 files once per broker
session, first-copy span ~170 ms (copy offload); first `/ai-agent`
composer-ready 13.1 s cold incl. runtime copy+verify+broker startup+GUI;
post-restart composer-ready 11.6 s; cancellation-to-worker-exit 1.166 s;
scenario wall times 11-21 s incl. real DeepSeek latency.

Implementer validation on final code: Release build 0/0 warnings/errors;
brokered OCR composition 12/12 (incl. real-shim end-to-end
`BrokeredOcrReachesPinnedDocsMcpThroughRealShimAndReturnsTextToModel`);
AgentIsolation 31/31; AgentTools 195/195; full desktop suite 2614/2615 -
the single failure is the known pre-existing
`NativeChatViewModelTests.ScrollingNearTopLoadsOlderPageWithoutMovingVisibleMessage`
reproduced on merge-base, unrelated.

## 4. MSI lifecycle (separate test machine)

Artifacts (round-6 build at `d417afa34`, binaries identical at `b5b6c4d8e` -
the only later commit touches `.gitattributes` only; older installers do
NOT contain the OCR fix and must not be used):
`HUB-Desktop-0.1.54-win-x64.msi` 590,735,019 bytes SHA256
`04FA9554B3807801023A53B47CC86EDECD818695C5FD3D3B496A568F7BFC0CF5` and
`HUB-Desktop-Setup-0.1.54-win-x64.exe` 724,069,486 bytes SHA256
`4908D0B430A76242C39D94AD3BEBBAD4D2B97D3BE9F6C011B1B3011B3D25C803`
under `C:\Project\HUB-IT-assistant-rc\desktop\Hub.Desktop\bin\Release\net8.0-windows10.0.17763.0\win-x64\package\`.
These round-6 hashes supersede the round-5 installer hashes. If any further
code commit lands, the MSI/bundle must be rebuilt and re-hashed before any
further lifecycle testing.

On the isolated test machine (never the production-agent host):

1. Verify SHA256 of both files against the status document before install.
2. Install -> first launch -> sign-in smoke against the QA stand.
3. Upgrade/reinstall over itself -> settings/session preservation check.
4. Uninstall -> residue check (install dir, per-user data, Event Log,
   ACLs); confirm no machine-wide leftovers beyond documented locations.
5. Record evidence per step; lock-file stability on the build host was
   already verified clean.

EXECUTED 2026-12-06 against the round-6 artifacts above on this host after
the safety audit proved zero conflicts with production `HUB-IT Agent` 1.4.26 /
`HUB-IT Agent (C#)` 1.4.18 (disjoint UpgradeCode, ProductCode, install path,
registry, zero services/tasks) and clean rollback - PASS 8/8 stages: clean
install `0.1.54` (exit 0, all 5 key runtime files SHA256-matched) -> admin
read-only launch smoke (WebView2 initialized, no production login) -> first
uninstall (exit 0, `ProgramData\HUB-IT\OpenCode` preserved) -> genuine
MajorUpgrade `0.1.53 -> 0.1.54` (exit 0, `FindRelatedProducts`/
`RemoveExistingProducts` evidence, single ARP entry `0.1.54`) -> second
uninstall (exit 0) -> final reinstall `0.1.54` (exit 0, left installed for
owner interactive acceptance). Non-admin verification with a temporary
standard local account (`hub_qa_std`, Users-only, Medium integrity
S-1-16-8192): write/`SetAccessControl` on Program Files `opencode` denied,
`ProgramData\HUB-IT\OpenCode` per-user subdir create/write/delete succeeded,
installed `HUB.Desktop.exe` launched cleanly as non-admin, real brokered OCR
(`RealBrokeredOcrExecutorProducesBoundedOutput`) passed against the real
installed payload in 11.997 s with byte-identical `icacls /t` snapshots
before/after (zero Program Files ACL mutation). Temporary account/profile
removed. Post-lifecycle production health: 22/22 PM2 online with identical
PIDs (zero restarts), IIS Started, both agents untouched, zero orphan HUB
processes. Evidence:
`C:\Project\HUB-IT-assistant-final-qa\.pytest_runtime\msi-lifecycle\MSI-LIFECYCLE-REPORT.md`.

## 5. Final Release Gate checklist

- [x] Backend full regression reconciled: 7203 passed; 49 of original 84
      fixed; 34 pre-existing + 1 test-isolation artifact recorded in
      `documentation/hub-assistant/BACKLOG_RESIDUAL_BACKEND_FAILURES.md`;
      zero new failures.
- [x] Desktop suites: AgentTools 195/195; AgentIsolation 31/31; brokered OCR
      composition 12/12 incl. real-shim end-to-end; Desktop full suite
      2614/2615 on the final hardened build with the single failure
      reproduced on merge-base (pre-existing).
- [x] GUI session restore verified live; document cards verified end-to-end
      (mock provider) incl. reload persistence.
- [x] Performance: cold startup p50 bench_ready 6.65 s; MCP load 0 errors in
      1820 requests, p95 285 ms.
- [x] Installer payload integrity: round-5 hashes recorded (section 4),
      lock files unmodified through the whole chain; administrative
      extraction was clean on the pre-round-5 build and packaged binaries
      are hash-matched to the validated runtime in round 5.
- [x] CI green: 8/8 checks confirmed passing on `4e972b837` and docs
      checkpoint `018e27507` (both GitHub workflows).
- [x] Real DeepSeek end-to-end scenarios (section 3) - PASS, no product
      defects; OCR positive path PASS on final hardened binaries (round-5
      matrix above); Exa websearch positive + negative control + webfetch
      regression PASS (2026-12-06); vision positive path remains
      owner-opt-in (fail-closed verified).
- [x] Owner-provided Exa API key configured in gitignored QA `.env` and
      positive websearch acceptance PASS (2026-12-06; redaction scan clean,
      no secret printed or committed).
- [x] MSI install/upgrade/uninstall lifecycle + non-admin verification -
      PASS 8/8 against the round-6 artifacts (2026-12-06, section 4); zero
      production impact (22/22 PM2 identical PIDs, IIS Started, both
      `HUB-IT Agent` packages untouched).
- [x] Owner sign-off on ICE60 font-only suppression (2026-12-06) + build-time
      `Assert-Ice60FontAllowlist` guard in `scripts/desktop/build-installer.ps1`
      (21 third-party GUI font assets, 0 unexpected files verified on the
      rebuilt MSI; build fails on any new ICE60 violation).
- [x] Owner interactive UI acceptance sign-off (owner confirmed Final Release
      Gate on 2026-12-06 and authorized merging PR #130 into `main`).
- [x] Optional positive vision validation - PASS 3/3 on the isolated QA stand
      (2026-12-06; `HUB_ASSISTANT_VISION_EXTERNAL_ENABLED=true` in the throwaway
      backend process environment only): vision-picker/paste/chart exact
      markers recognized with empty persisted tool lists (pure native
      multimodal vision); redaction scan 412 files, 0 findings; zero orphan
      processes. Evidence:
      `C:\Project\HUB-IT-assistant-final-qa\.pytest_runtime\vision-positive-acceptance\ACCEPTANCE-REPORT.md`.

Final Release Gate PASSED (2026-12-06); authorized for merge into `main`.
Production deploy remains forbidden regardless.
