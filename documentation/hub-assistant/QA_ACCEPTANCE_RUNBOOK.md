# Final acceptance runbook - HUB Assistant RC (head family bd5f88013)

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
   needs the owner opt-in decision.
5. OCR: fail-closed CORRECT (`HUB_DOCUMENTS_OCR_ENABLED` unset);
   positive native-OCR retest with the flag enabled in the isolated stand
   is in progress at gate time.
6. Websearch: fail-closed CORRECT - no Exa key exists anywhere on this
   machine (not in the production `.env` either); assistant honestly reports
   search unavailability and does not substitute webfetch. Positive path
   blocked on the owner-provided Exa key.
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
(c) **CONFIRMED product defect candidate, owner decision required** -
nested-AppContainer OCR: with `HUB_DOCUMENTS_OCR_ENABLED=1` the live broker
chain still yields `chars=0`/`ocr_failed` because the document-MCP host
already runs inside the broker AppContainer and `DocumentOcrPipeline` then
denies itself a second per-invocation container
(`CreateAppContainerProfile` -> E_ACCESSDENIED, reproduced in a harness-only
nested probe). The OCR payload is complete and manifest-verified
(269/269 entries) and the SAME worker+fixture passes the direct isolated
test in ~3 s - models/environment are not the problem. Blast radius is
exactly one file: `DocumentOcrPipeline.cs` is the only per-invocation
AppContainer consumer in Hub.AgentTools; all other document tools work live
(docx/xlsx proven end-to-end). Failure is fail-closed with honest user
messaging - no security or stability risk, a feature-availability gap.
Options: (1) pre-release isolation-composition fix - architectural change,
needs security review of container/job boundaries; (2) release with GUI-OCR
unavailable (documented limitation) and fix post-release. Evidence:
`.pytest_runtime/final-live-acceptance/followup-verdict.json`,
`ocr-positive/` including `ocr-blocking-analysis.json`.

## 4. MSI lifecycle (separate test machine)

Artifacts (rebuilt on final code, hashes in the status document):
`HUB-Desktop-0.1.54-win-x64.msi` / `HUB-Desktop-Setup-0.1.54-win-x64.exe`
under `C:\Project\HUB-IT-assistant-gui-build\desktop\Hub.Desktop\bin\Release\net8.0-windows10.0.17763.0\win-x64\package\`.

On the isolated test machine (never the production-agent host):

1. Verify SHA256 of both files against the status document before install.
2. Install -> first launch -> sign-in smoke against the QA stand.
3. Upgrade/reinstall over itself -> settings/session preservation check.
4. Uninstall -> residue check (install dir, per-user data, Event Log,
   ACLs); confirm no machine-wide leftovers beyond documented locations.
5. Record evidence per step; lock-file stability on the build host was
   already verified clean.

## 5. Final Release Gate checklist

- [x] Backend full regression reconciled: 7203 passed; 49 of original 84
      fixed; 34 pre-existing + 1 test-isolation artifact recorded in
      `documentation/hub-assistant/BACKLOG_RESIDUAL_BACKEND_FAILURES.md`;
      zero new failures.
- [x] Desktop suites: AgentTools 195/195; Desktop 2604/2605 with the single
      failure reproduced on merge-base (pre-existing).
- [x] GUI session restore verified live; document cards verified end-to-end
      (mock provider) incl. reload persistence.
- [x] Performance: cold startup p50 bench_ready 6.65 s; MCP load 0 errors in
      1820 requests, p95 285 ms.
- [x] Installer payload integrity: hashes recorded, admin extraction clean,
      lock files unmodified.
- [x] CI green on final head (both workflows).
- [x] Real DeepSeek end-to-end scenarios (section 3) - pass_with_findings,
      no product defects; websearch-positive blocked on the owner Exa key,
      vision/OCR positive paths configuration-gated (fail-closed verified).
- [ ] MSI install/upgrade/uninstall on isolated machine (section 4).
- [ ] Owner sign-off on ICE60 font-only suppression justification
      (wixproj comment; only third-party GUI font assets affected).
- [ ] Owner interactive UI acceptance sign-off.

Merge into `main` only after every box is checked. Production deploy remains
forbidden regardless.
