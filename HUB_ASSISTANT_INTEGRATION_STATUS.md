# HUB Assistant integration status

**Final Release Gate: NOT PASSED. Do not merge or deploy.**

Task: user-authorized integration of the OpenCode-first HUB Assistant on
`integration/hub-assistant-release-candidate`. The release candidate starts at
`origin/main` `4ec72fba3f79b7845543c21f38684c55deeca9dd`. Work is isolated from
all existing source checkouts and deployment trees. Scope: Assistant Gateway,
corporate MCP, OpenCode Desktop/Broker, documents, web tools, OCR, Vision and
their migrations, verification and packaging. Production restart, deploy,
migration, configuration change, and changes to the frozen native chat are
out of scope.

## Source and ancestry

GitHub refs checked on 2026-12-05. These are source checkpoints, not test
results for the combined tree.

| Source | Source head | Integration state |
| --- | --- | --- |
| `main` | `4ec72fba3f79b7845543c21f38684c55deeca9dd` | First-parent baseline |
| #116 Desktop/OpenCode | `870d845a9a91930fcb0b0cdd3c9b2ffc09fd03b0` | `a0fa2f64a` |
| #125 Server MCP | `ad43719c65e236bb5c9111d072c5cfc234a83894` | `e2bfc6fbd` |
| #126 Document Tools | `bd221b013455127404125bf321b47766c5eb28d4` | `f7f201541` |
| #127 Web Tools (draft) | `6c836ea26f2380082b1b7e2f92590ed8c507f325` | `00cf02d51` |
| #115 OCR Research | `7dbf6e3d3a25b18bfb9000a7c52f7c1f3b02968a` | Contained by #118; no separate merge |
| #118 Native OCR Integration | `7dad67873284d9be93e00929b775bc80937f74d9` | `fe39ba60a` |
| #129 Native Vision (draft) | `b7d26e37a437576fc55159ef6c6ef4b2b7838b0b` | `8684b5e1c` |
| #107 OpenCode program roadmap (draft) | `406644ffd13a9daec65c13f0bb624babca82fc01` | Related documentation; pending review |
| #112 OC2 prototype (closed, unmerged) | `8c342236decfb53b8603ba4a9f7e851b72ee1ce6` | Historical donor; compare unique changes |

`3e9c38750` is the common base of the current `main` and #116.
#125 contains the Desktop line through `27bf8cf56`, not the #116 tip.
#126 contains current `main` and the Desktop line through `796b2ecfa`.
#127, #115 and #129 each contain the current #116 tip. #118 contains #115.

## Integration commits

- `8684b5e1c` merge: Native Vision (#129) — deliberate combined semantics for
  gateway tests, OpenCodeApiPolicy/runtime, shim patch series (see commit body).
- `17f27cb18` fix(opencode): kit stamp carried through MSBuild publish as
  assembly metadata; dev overrides gated to PerfBench.
- `aef87c621` docs(integration): status document.
- `3ffea7d6d` fix(assistant): close independent-review findings (below).

## Recovery and decisions

- Frozen local recovery namespace: `refs/recovery/hub-assistant-20261205/`
  (18 refs). Includes the existing full document publication stash `79109cc7c`,
  prior UI/document/research tips, and the unrelated dirty root's original HEAD.
- ACL-restricted local snapshots record original tracked diffs, worktree
  status, and five identified untracked GUI/runtime sources.
- #116 retains the `main` compile-time guard for WebView2 CDP: only `PerfBench`
  with explicit opt-in may pass the debug port. Production `Release` does not.
- #125 brings in server-side ACL/identity hardening; the four legacy DLP
  collector implementation files stay unchanged and excluded.
- Migrations: merge-only revision `20261205_0189` with parents
  `20261202_0187`, `20261128_0187`, `20261204_0188`; single head verified;
  fresh install, upgrade from base, downgrade to common ancestor, re-upgrade
  all rehearsed on isolated local PostgreSQL.

## Verification evidence (candidate HEAD family)

Python/backend (isolated dev config, no production data):
- Combined assistant suite after review fixes: **232 passed, 1 skipped**
  (test_assistant_mcp + test_assistant_websearch + test_assistant_gateway +
  test_openrouter_client + test_shared_llm_openai_gateway), exit=0,
  log `backend-security-fixes-rerun.log`.
- Prior pairwise runs: websearch+MCP 128 passed; gateway+MCP 139 passed.
- The single earlier flake (slot-cancellation cleanup) was timing, not
  semantics: owner-fenced exactly-once release is scheduling-independent;
  cleanup deadline raised 3s -> 10s for shared-executor drain under load;
  full combined suite then green twice in a row.

.NET desktop:
- `Hub.Desktop.Tests` filtered OpenCode/DesktopBridgeProtocol: **487 passed**
  after the MSBuild kit-stamping hardening (exit=0).
- `Hub.AgentTools.Tests` full: **195 passed** incl. generated-PPTX external
  relationship regression.
- OpenCode shim integration tests require `HUB_RUN_OPENCODE_SHIM_TESTS=1` plus
  a validated artifact root; they early-return otherwise and are counted as
  passed. Evidence of real AppContainer execution must come from an opt-in
  run; see gaps below.

Frontend:
- `opencodeFrameBridge.test.js` 33/33, `AiAgent.test.jsx` 18/18 after clean
  `npm ci` (949 packages).

OpenCode patch chains:
- All 14 GUI patches and all 7 shim patches apply to pinned upstream v2.4.3
  commit `4e517ca4987fd57daffef1b47dd16c31c165b114` with no failed hunks
  (series order in `series` file governs the duplicate numeric prefixes).

OCR:
- Six OCR workflow projects restored `--locked-mode`, Release build,
  **196 passed, 0 failed**; Tesseract 5.5.5; worker kit 88 files / 502053968
  bytes, all 30 manifest assets byte-exact.

Kit builds (orchestrator `desktop/build-assistant-kit.ps1`):
- `kit-20261205-114346-aef87c62` at `aef87c621` — first green end-to-end kit.
- `kit-20261205-120441-3ffea7d6` at `3ffea7d6d` — final kit including all
  review fixes; provenance `treeDirtyAtBuildStart=false`, Release, runtime
  manifest 286/286 files exact; OCR payload 269 files / 575599160 bytes.

## Independent reviews and their disposition

Two independent differential reviews ran against the integration diff.

Backend review — verdict REJECT-until-fixed, now addressed:
- HIGH fixed in `3ffea7d6d`: `mcp.py` buffered `request.body()` before its
  256 KiB cap (chunked memory DoS, no idle timeout) — now uses
  `read_body_limited` with 15s idle timeout, 408 on stall/disconnect.
- MEDIUM fixed: `websearch.py` body loop had no idle timeout — same primitive.
- MEDIUM fixed: `webaudit.py` accepted numeric IPv4 obfuscation (`127.1`,
  `0177.1`, `0x7f.1`) that browser-style parsers canonicalize to loopback —
  now rejected; `example.com`-style names unaffected (verified live).
- MEDIUM openly accepted, documented: provider success/chunk payloads forward
  non-whitelisted extension fields (provider-metadata channel). Normal non-200
  provider errors are already sanitized; the residual requires a misbehaving
  or compromised provider returning 200-shaped diagnostics. Follow-up:
  response-schema whitelist for `id/object/created/model/choices/usage` +
  reasoning fields.
- LOW accepted: cross-process grant JTI revocation propagation bounded at ~3s
  by the documented positive-cache TTL; fresh session ownership checks are
  unaffected (use_cache=False everywhere in grant paths).

Desktop review — verdict CONDITIONAL, no exploitable finding, all nine stated
security invariants PASS (exact manifest validation, kit binding fail-closed,
dev surface compile-time eliminated in Release, exact-URI default-deny egress
with connect-time IP pinning, zero network capability in the AppContainer,
server-confirmed grant binding, host-exclusive web permission decisions,
hash-pinned offline build chains, no hardcoded secrets):
- F1 fixed in `3ffea7d6d`: OCR env vars were scrubbed by the shim init
  allowlist so OCR could never activate end-to-end; the eight
  `HUB_DOCUMENTS_OCR_*` names are now allowlisted when the payload is
  provisioned. Consumption side verified present (`DocumentOcrOptions`).
  End-to-end OCR activation inside the sandbox still needs an opt-in runtime
  test — see gaps.
- F2 fixed: upload provenance tracker now accepts `pptx`/`eml`, matching the
  API policy (was fail-closed stricter).
- O1 fixed: GUI virtual host refuses reparse-point files.
- H1 accepted as cosmetic: duplicate numeric prefixes in the shim series file
  (explicit series order governs); dead `IsLoopbackOrPrivateHost` helper;
  upstream version string naming. Non-blocking hygiene.
- O2 noted: OCR enablement is host-env opt-in, not server-profile-driven;
  owner decision recorded here as accepted for this release.

## Installer/packaging state

- `scripts/desktop/publish.ps1` validates the exact runtime tree against the
  manifest, stamps `OpenCodeKitId` as assembly metadata through
  `dotnet publish`, copies the GUI into `opencode-public\opencode-gui`, and
  verifies the published manifest still carries the same kit id.
- Installer chain COMPLETED green on 2026-12-05 (`installer-build2.log`):
  MSI `HUB-Desktop-0.1.54-win-x64.msi` 563.33 MiB sha256
  `626c31e601456791d6a73ddb6c6ef53620a21d647af94d310d7ee475eefb56a8`;
  bundle `HUB-Desktop-Setup-0.1.54-win-x64.exe` 690.49 MiB sha256
  `a74150da6e84094b47f8a87afbf45589cd91a0e08688e23ac8f7d7e803b30436`;
  zero build errors. Artifacts under
  `desktop/Hub.Desktop/bin/Release/net8.0-windows10.0.17763.0/win-x64/package/`.
- ICE60 resolution (commit `58df5a3e5`): all 21 triggering files proven via
  the built MSI File table to be third-party GUI font assets (.ttf KaTeX/Inter)
  only; zero executables, zero HUB-owned files, zero signed binaries affected;
  all other ICE checks remain enabled.
- Lifecycle tests: this machine HAS production agents installed (HUB-IT Agent
  1.4.26, HUB-IT Agent (C#) 1.4.18, C:\Program Files\HUB-IT) and has NO
  Windows Sandbox/Hyper-V. Install/upgrade/uninstall therefore requires an
  owner-provided isolated machine or VM - not performed locally by design.
## Remaining gate gaps (blocking merge)

1. **Real-model/web live acceptance** (`HUB_RUN_OPENCODE_ACCEPTANCE=1`)
   requires a loopback dev backend plus provider credentials
   (`OPENCODE_GO_API_KEY`/DeepSeek, Exa). No such credentials exist in this
   environment and secrets must not be harvested. BLOCKED on owner-supplied
   credentials through an approved secure path.
2. **Installer lifecycle** (install/upgrade/uninstall) on an isolated machine
   or VM, plus GUI smoke inside the installed layout — pending installer
   chain completion.
3. **Opt-in shim integration tests: EXECUTED FOR REAL on 2026-12-05.**
   `HUB_RUN_OPENCODE_SHIM_TESTS=1` + validated artifact root were verifiably
   exported into the test process; filtered run (`FullyQualifiedName~OpenCode`):
   365 passed, 0 failed, 0 skipped in 2m43s (`desktop-shim-optin.log`).
   Real-execution proof, not early-return: individual rerun of
   `BrokerCanUseCoreApisFromShimInsideStandardAppContainerWithoutNetworkCapabilities`
   took 7 seconds wall time (millisecond-scale if the env gate had
   early-returned) and passed. The suite covers: real pinned shim in a
   standard AppContainer with zero network capabilities, broker core APIs,
   permitted mock-LLM egress through the broker, pinned docs-MCP restricted
   spawner, repeated create/shutdown resource-release cycles, persistent
   sqlite session reopening. Artifact validation temp evidence at
   `%TEMP%\opencode-artifact-validation-*`.
4. **OCR end-to-end activation** inside the sandbox after the F1 fix —
   requires an opt-in runtime test with `HUB_DOCUMENTS_OCR_ENABLED=1`.
5. **Performance measurements** (startup, session restore, broker overhead)
   not yet captured for the final HEAD.
6. **Secret-scan triage: COMPLETE - 0 real secrets.** All 37 findings on the full diff (scan output in `.codex_tmp/secret-scan.txt`) adjudicated as false positives: env-loaded HMAC key variable in grants.py; the random token generator in opencodeFrameBridge.js and call-site variable references; synthetic test fixtures (`hubag1.claims.signature`, `hubag1.test-claims.test-signature`); redaction-test SENTINEL values in OpenCodeApiResponseProjectionTests (intentionally fake, they test the scrubber); C# `cancellationToken` keyword matches; `objectToken`/`cachedToken` compiler/OpenXml object tokens. No real credential material anywhere in the diff.

7. Vision/webfetch fleet-level capacity decisions (per-process vision
   admission arithmetic in multi-worker deployments) must be documented in
   the deployment runbook.
8. Desktop reviewer coverage notes: installer internals beyond grep level and
   `OpenCodePipeBrokerProtocol` serialization were not line-reviewed.

Only when every item above is green or explicitly owner-accepted in writing
may the merge to `main` proceed, followed by post-merge verification.