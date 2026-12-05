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

Execute on one build, in order, recording evidence per step:

1. Dialogue: multi-turn conversation, follow-up context retention.
2. MCP hub tools: tasks/search calls with real answers.
3. Documents: docx/xlsx creation, then ACTUAL download and open of the
   generated files (not just card buttons): open in the associated
   application, verify content matches the request.
4. Images: image understanding through the vision path.
5. OCR: scanned-document OCR through the native OCR path.
6. Websearch: Exa-backed search results visible in the answer.
7. Webfetch: URL content fetch and summarization.
8. Cancellation: abort a long-running generation; verify clean stop, no
   orphan tool executions, no phantom output files.
9. History restore: reload and full restart; active session, messages and
   document cards all restore (stock tabs mechanism).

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
- [ ] Real DeepSeek/Exa end-to-end scenarios (section 3) - blocked on keys.
- [ ] MSI install/upgrade/uninstall on isolated machine (section 4).
- [ ] Owner sign-off on ICE60 font-only suppression justification
      (wixproj comment; only third-party GUI font assets affected).
- [ ] Owner interactive UI acceptance sign-off.

Merge into `main` only after every box is checked. Production deploy remains
forbidden regardless.
