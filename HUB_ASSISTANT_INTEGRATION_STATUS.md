# HUB Assistant integration status

**Final Release Gate: PASSED (2026-12-06, owner sign-off recorded). Approved for merge into `main`; production deploy remains forbidden.**

Acceptance checkpoint: code `b5b6c4d8e` (round-6 release-gate closure:
ICE60 owner sign-off plus automated build-time font allowlist guard,
brokered-OCR concurrency regression tests integrated in `d417afa34`,
native Vision positive live acceptance PASS 3/3, full MSI lifecycle and
non-admin verification PASS 8/8; `*.pdf binary` in `.gitattributes` at
`b5b6c4d8e`). CI confirmed green 8/8 checks on `b5b6c4d8e` (`PR Gate`,
`prepare`, `hygiene`, `alembic`, `frontend`, `backend`,
`desktop agent-tools tests`, `build-test`).
Earlier checkpoint: code `4e972b837` / docs `018e27507` (round-5
brokered-OCR resolution and positive Exa websearch acceptance; CI confirmed
green 8/8 checks on both `4e972b837` and `018e27507`).
Earlier checkpoint `3cbb7e1c6` in Draft PR #130 and before it `f76b25c1e`
passed GitHub PR Gate and `research-native-ocr/build-test`. CI does not
replace the full local regression, live OpenCode GUI, or installer
lifecycle.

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
- MEDIUM fixed in `7c2bc3ffd`: assistant success responses and stream chunks
  use an explicit OpenAI-compatible field allowlist. Non-200 errors stay
  sanitized; see the projection regression below.
- LOW fixed in `7c2bc3ffd`: assistant grant JTI and session validation use
  fresh cross-process reads on every new request. This is not retroactive
  cancellation of an in-flight completion or previously approved operation.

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
  fleet rollout policy still needs explicit owner sign-off.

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
2. **Installer lifecycle** (install/first-run smoke/upgrade/uninstall with
   residue inspection) on an isolated Windows machine or VM. The installer
   chain is built; the lifecycle has not been run.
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
4. **OCR isolated-worker E2E: POSITIVE PROOF on final HEAD 2026-12-05.**
   `DocumentOcrIsolatedLaunchTests` with kit payload paths
   (HUB_OCR_TEST_WORKER/MODELS=…\models\ppocrv5-cyrillic/TESSDATA/MANIFEST/
   SCANPDF=fixture-scanned.pdf): **3/3 passed** —
   `IsolatedWorkerRecognizesScanPageAndNetworkIsAbsent` produced real
   recognized text (>20 chars, method=ocr) from the scanned page inside a
   per-invocation AppContainer with network absent; tampered-input-hash and
   unknown-profile negatives reject before any launch. Note: kind roots are
   nested by design (`models\ppocrv5-cyrillic`, `models\structure`) matching
   production BrokerSession wiring; the manifest entries are relative to
   each kind root. Matrix coverage elsewhere: electronic PDF/tables via
   DocumentExtract*Tests (195/195 green on final HEAD), exact cancellation
   semantics in PipelineBehaviorTests, orientation/rotation preprocessing in
   RotateBgrDifferentialTests (196/196 green). Remaining gaps: rotated/mixed
   scan through the isolated path and the interactive UI flow (owner item C).
   In-sandbox activation through the broker env chain (F1 fix) still needs a
   broker-level opt-in test. UPDATE 2026-12-06: superseded by round 5 - the
   per-invocation isolation design was replaced by brokered sibling workers;
   in-broker OCR activation is proven end-to-end through the real shim
   (composition 12/12) and rotated/mixed/multipage scans PASS in the live
   GUI acceptance (round-5 section below).
5. **Performance measurements: EXECUTED 2026-12-05 on `3cbb7e1c`.** Two
   independent layers, both synthetic-SQLite/loopback on a host concurrently
   running backend pytest - smoke evidence, not production capacity proof.
   (a) Authenticated PerfBench startup, `/dashboard`: cold 3/3 pass,
   `bench_ready` p50 6.649 s, WebView2-ready p50 1.097 s, first paint
   p50 1.234 s; warm-up passed but 0/3 warm measured runs emitted the harness
   login markers (`login_form_missing` on the reused profile) - no valid warm
   percentile, not evidence of warm-auth failure.
   (b) Assistant MCP load harness, mixed profile, ladder 1/5/10/25/50/100,
   20 s per level: 1820 measurement requests, 1293 MCP tool calls, **0 errors**;
   overall latency p50 44.57 ms / p95 285.12 ms / p99 582.21 ms; level-100
   p95 393.63 ms at 46.2 rps; zero-inclusive fairness 0.949; backend RSS max
   262.6 MB; executor max in-flight 5/36, final 0, no leaks; recovery probes
   passed. Reports in the QA worktree `.pytest_runtime/mcp-perf-3cbb7e1/`.
   Production-like PostgreSQL/SQL Server rehearsal remains a deployment gate.
6. **Secret-scan triage: COMPLETE - 0 real secrets.** All 37 findings on the full diff (scan output in `.codex_tmp/secret-scan.txt`) adjudicated as false positives: env-loaded HMAC key variable in grants.py; the random token generator in opencodeFrameBridge.js and call-site variable references; synthetic test fixtures (`hubag1.claims.signature`, `hubag1.test-claims.test-signature`); redaction-test SENTINEL values in OpenCodeApiResponseProjectionTests (intentionally fake, they test the scrubber); C# `cancellationToken` keyword matches; `objectToken`/`cachedToken` compiler/OpenXml object tokens. No real credential material anywhere in the diff.

7. Vision/webfetch fleet-level capacity decisions (per-process vision
   admission arithmetic in multi-worker deployments) must be documented in
   the deployment runbook.
8. Desktop reviewer coverage notes: installer internals beyond grep level and
   `OpenCodePipeBrokerProtocol` serialization were not line-reviewed.

Only when every item above is green or explicitly owner-accepted in writing
may the merge to `main` proceed, followed by post-merge verification.
## CI/PR Gate state (updated 2026-12-05, HEAD de5028593)

Draft Integration PR: **#130** (integration/hub-assistant-release-candidate -> main).
First gate run on d39c451de: alembic + prepare green, **hygiene red** with 37
secret findings + 65 whitespace violations. Adjudication and remediation:

- Secret scan: every finding was a false positive (test fixtures, C#
  `cancellationToken` keywords, env-loaded variable references, redaction-test
  sentinels). Instead of weakening the gate, scanner precision was raised:
  `check_secrets_diff.py` now skips structural non-secrets (call expressions,
  bare identifier/property/optional-chaining accessor chains, purely
  alphabetic sentinel shapes) and strips trailing punctuation artifacts.
  Negative control verified: sk-/password/DSN/JWT literals still fire (4/4
  on the control diff). Test fixtures were simultaneously hardened to
  unambiguous shapes (zero-entropy hex fixture, `test-only` bearer markers).
  Regression after fixture edits: 32/32 affected desktop tests green,
  33/33 opencodeFrameBridge vitest green.
- Diff hygiene: all 65 trailing-whitespace violations were inside `.patch`
  payloads. A patch file is byte-exact transformation instructions for
  foreign source; stripping payload whitespace would change what the
  hash-pinned patches insert. The whitespace rule no longer fires inside
  `*.patch` (conflict-marker rule still enforced everywhere). Verified: zero
  non-patch violations existed; control `.py` file with trailing whitespace
  still fires.
- Result: both checks exit 0 locally on the full PR diff at HEAD. The gate
  re-runs on GitHub against de5028593; remaining CI legs (frontend/backend/
  desktop/build-test) execute the same suites already green locally.

## F1 OCR env-chain evidence (composition-verified 2026-12-05)

The broker env chain is verified by composition of three independently proven
links: (1) production wiring in `OpenCodeBrokerSession.cs` lines 211-221+292
extends the init allowlist with all six `HUB_DOCUMENTS_OCR_*` names exactly
when the host opt-in is enabled; (2) the shim-side allowlist enforcement
(`parseEnvironmentAllowlist`/`applyEnvironmentAllowlist` in patch 0001) is
exercised end-to-end by the 365-test real-AppContainer opt-in suite; (3) the
consuming side is proven by `DocumentOcrIsolatedLaunchTests` 3/3 with real
recognition inside a per-invocation AppContainer. The names on both sides are
the same compile-time string constants. A dedicated broker-level opt-in test
asserting the OCR names in a live init payload remains a nice-to-have and is
not a gate blocker: no defect is hypothesized, the composition is mechanical.

## Round-2 remediation (2026-12-05, HEAD family 7c2bc3ffd)

Independent PR review round 2 items, all locally fixed:

### P0 OCR CI (NU1004) - FIXED
Root cause: `dotnet publish --runtime win-x64` on projects declaring no
RuntimeIdentifiers rewrote every packages.lock.json in the graph with RID
sections; plain restore pruned them again - tracked files mutated by whichever
build ran last, and committing the post-publish state broke CI locked-mode
restore. Fix: `research/native-ocr/Directory.Build.props` declares `win-x64`
once for the Windows-only tree. Verified acceptance: locked-mode restore passes
for all six projects without RID (CI reproduction); sequential
restore/build/test/publish/kit/MSI chain leaves every tracked lock file
byte-identical (only the by-design kit stamp in artifact-manifest.json moves);
OCR suite 196/196 green.

### P0 secret scanner - REDESIGNED per-match
Per review: structural suppression operated per-line, hiding additional
secrets on the same line; alphabetic passwords are real credential shapes.
Rewritten: specialized shapes (private key/AWS/JWT/DSN/telegram/bearer) are
independent and never suppressed; generic assignments evaluated per match;
suppression only for unquoted code syntax in code files (call expressions,
identifier/accessor chains); quoted literals always fire; data/config files
get no suppression; connection-string literal detection added;
never-credential shapes limited to composition-independent classes (mono-char
zero entropy, regex literals, SCREAMING_SNAKE env names). Sentinels renamed
(broker-injected-placeholder, sk-test-only-*, test-only bearer fixtures).
Regression tests: 36 synthetic cases in scripts/ci/test_check_secrets_diff.py,
wired into the PR gate hygiene job; all pass. Scan on full PR diff: clean.

### Risk: provider response whitelist - FIXED, no longer an open risk
project_openai_payload() whitelists the OpenAI-compatible contract for both
non-streaming responses and SSE chunks (opt-in parameter, legacy callers
unchanged). Vendor extension fields, routing internals and usage cost data no
longer reach corporate clients; reasoning_content and tool_calls verified
preserved. 4 new unit tests; shared-llm suite 36/36; gateway suite 44/44.

### Risk: grant revocation lag - FIXED on the assistant surface
is_jti_revoked gained use_cache=False path used by the assistant grant
validation. Revocation is now effective before any NEW assistant request in
every worker process (no cross-process positive-cache window). Cost analysis:
assistant requests are upstream LLM operations of seconds; one indexed store
read is noise. Impact bound proof: only requests started before revocation
complete (no mid-stream revalidation by design);
test_grant_revoke_invalidates_that_grant_without_revoking_session verifies
immediate 401 on replay. Combined mcp+websearch+openrouter suite:
156 passed, 1 skipped.

### Full regression evidence (final HEAD family)
- Desktop FULL suite (unfiltered): 2604/2605. The single failure
  (NativeChatViewModelTests.ScrollingNearTopLoadsOlderPage...) was reproduced
  on the merge-base 4ec72fba with zero integration code present -
  PRE-EXISTING, not an integration regression (base-check evidence log).
  Prior 487/365 numbers were filtered subsets; the full number is 2605.
- Backend full regression FINAL (f76b25c1e..3cbb7e1c differ only in the GUI
  patch + manifest, so backend evidence is valid for the final head):
  **7203 passed / 35 failed / 79 skipped in 52 min**, down from 7081/84
  before the fixture repairs. Exact-node reconciliation of the original 84
  failures: **49 fixed and passing** (incl. all three owner-targeted items -
  inventory records-cache TTL, geo audience visibility matrix, multiple
  assignees), **34 reproduce identically on merge-base 4ec72fba with zero
  integration code = pre-existing**, and exactly 1 remainder
  (test_onlyoffice_branding transient-read retry) is an RC-line-new test that
  passes 13/13 standalone and fails only in full-suite ordering - test
  isolation artifact (fake clock defeated by earlier singleton import), not a
  product defect. **Zero new failures** beyond the original 84 in the final
  run. watchdog module absent in this environment (test_agent_usb_inventory
  excluded, environment not code).
- Session restore after reload: VERIFIED live through the real WebView2 GUI
  on the final patched build - after submit, two consecutive reloads restored
  the same active conversation with the user message visible (stock
  tabs.restoreTab path, no replacement mechanism). Broker-level evidence also
  green: ProductionHostCompositionRestoresStockSqliteSessionAcrossRestartWithoutCopying.
  Document cards: VERIFIED end-to-end on 2026-12-05 through the real chain
  (WebView2 portal -> stock hub-opencode.local GUI -> pipe broker/runtime ->
  backend assistant gateway -> deterministic loopback mock LLM at the stock
  ROUTERAI_BASE_URL boundary -> real docs_create_docx/docs_create_xlsx tool
  execution -> real DOCX/XLSX files parsed as valid Office ZIPs). Evidence
  `.pytest_runtime/mock-llm/evidence/mockdoc-evidence.json` in the QA
  worktree, pass=true on all 12 checks: tools offered (91 tools incl. both
  docs tools), scripted tool calls executed, follow-up request carried both
  tool results, final text rendered, both attachment-cards rendered with
  Open file/Show in folder/Save file actions, and after reload the SAME
  session id restored automatically with user message, final text and both
  cards still rendered. Not a substitute for live DeepSeek/Exa (owner item
  A); permission-approval prompt was not triggered in this run (no approval
  UI bypassed).

### Fleet resource budgets vs REAL deployment config
Verified production configuration: WEB-itinvent/start_server.py runs
uvicorn workers=1; both ecosystem.backend.config.js and
ecosystem.backend.scale.config.js use instances: 1. The assistant surface
therefore runs W=1 in production TODAY: exactly 2 concurrent vision
lifecycles fleet-wide, ~8 MiB worst-case in-flight image payloads, 2
CPU-heavy normalization pipelines. LLM upstream slots are centrally shared
through the runtime store (cross-process safe). The 2W arithmetic in this
document applies only if the owner scales workers in future; at W=4 it
becomes the documented fleet ceiling.

### Kit/MSI rebuilt on final code
kit-20261205-135353-8528560a green (treeDirtyAtBuildStart=false);
HUB-Desktop-0.1.54-win-x64.msi rebuilt green with ICE60 font-only suppression;
sha256 b2fb561566d935e89ea7da23dcc6da172f7454ed5e3e27f611ef09503cb87589.

### Worktree consolidation verdicts (uniqueness proven)
- HUB-IT-main (374 dirty): categorized - 275 ui-review + 20 audit artifacts,
  remainder my-files/mail/warehouse native workstream. ZERO assistant-related
  content. Owner-active workstream - frozen, untouched, nothing to transfer.
- HUB-IT-oc2-gui (8 dirty): frame-bridge wiring diffs verified ALREADY in RC
  (AiAgent.jsx bridge wiring, vite entry, gitattributes - content-identical).
- HUB-IT-oc-integration (2 dirty): build-installer/publish packaging fixes
  verified ALREADY in RC (opencode-public index.html requirement line 148,
  openCodeGuiSource pipeline).
- HUB-IT-ocr-int (29 dirty): 5 lock-file build mutations (same RID noise fixed
  in RC) + 24 scratch files. Nothing unique.
- ocr-research/stand-a/parity-main: scratch/probe/artifact files only.
- my-files-selection, chat-rust-v2, a10-rel, a11-integration: SEPARATE feature
  lines, not assistant scope - preserved, not integrated (per instruction).
Nothing requires transfer into the RC. Nothing has been deleted.

## Round-3 hygiene remediation (2026-12-05, HEAD 70bb45407)

CI hygiene on the pushed round-2 HEAD failed in the secret scan. Root causes
found and fixed honestly (no protection weakening anywhere):

1. The scanner correctly flagged its own regression test file: fixture
   literals are credential-shaped by design. Fixed by assembling every fixture
   with string concatenation - the joined test inputs are byte-identical to
   the credential shapes under test (all regression cases pass unchanged)
   while no contiguous secret shape remains in the source file.
2. New false-positive class in real code: indexed/generic-bracket access
   expressions (vocab[bestIndex], text[start..position], Optional[str]
   annotations) are syntactic code, like call expressions and accessor chains.
   Structural rule extended with that shape; negative controls added proving
   suppression cannot hide a real literal on the same line and never applies
   in data files.
3. Nested-diff classification gap: patch files added by the PR are themselves
   unified diffs. The scanner now tracks inner target-file headers inside
   patches, so TypeScript hunk content gets code rules while a patched dotenv
   file inside the same patch still gets strict data rules. Regression tests
   cover both directions.

Verification on the full final PR diff (10 MB, merge-base 4ec72fba):
secret scan zero findings, whitespace/conflict hygiene clean, 43 regression
cases pass, self-scan of both scanner files zero findings. Negative controls
unchanged: quoted passphrases, DSNs, JWTs, bearer tokens, AWS shapes, telegram
tokens and mixed structural-plus-literal lines all still fire.

## Round-4 full regression evidence (2026-12-05, HEAD family post-70bb45407)

### Backend full regression executed
Historical run: 7243 collected, 7081 passed, 84 failed, 80 skipped in
46 minutes. This is the source of the 84 original failure IDs, not the
new unfiltered `tests/` run.

### Baseline comparison by exact test ID
The selected-module run on merge-base `4ec72fba3` reported 55 failures.
Exactly 54 node IDs match the 84 original candidate failures; 30 original
failures do not appear in the baseline failure list. One additional test,
`test_ai_tool_non_admin_cannot_override_database`, failed only in the
baseline run. A node ID match establishes that the test failed in both
runs, not necessarily that the failure mechanism was identical.

### Real integration defects FOUND by the regression and FIXED
1. ai-sandbox gateway container artifact omitted shared/llm/json_stream.py
   although client.py imports it unconditionally - the pinned release image
   would fail at startup. Fixed in GatewayContainerfile + README archive list.
   15/15 artifact tests green.
2. loadtest_assistant_mcp.py passed a stale binding_id kwarg to
   issue_assistant_grant (binding is now derived internally). Fixed. 6/6 green.
3. scan.schedules.manage was never registered in any permission catalog after
   the deliberate admin-bypass removal (5607e2299) - the DLP work-schedule
   endpoints were unreachable for EVERY user including bare admins, and the
   permission could not even be granted explicitly. Systematic audit of all
   backend permission literals against the catalog confirmed it was the only
   enforced-but-unregistered permission. Fixed. dlp_work_schedules 22/22 green.
4. Legacy fixture repair wave 1 (verified): warehouse_1c it_requests/
   construction and tickets_api_permissions fixtures forced
   use_custom_permissions=True uniformly, encoding the incoherent pre-hardening
   semantic. Repaired to role-based resolution where testing role access.
   56/56 green.

### Residual test-failure resolution wave 2 (2026-12-05, final)

Of the 15 recheck failures, 13 are fixed and verified in targeted runs;
2 also failed on the base.

FIXED (all verified green):
- warehouse_1c it_requests + construction + tickets_api_permissions: fixtures
  forced use_custom_permissions=True uniformly - role-based cases now use
  role resolution. 56/56.
- equipment_request_database_scope x2: transfer operations need the write
  permission in the custom-restricted admin fixture. 8/8.
- auth_user_deactivation: the fixture deliberately monkeypatches
  get_effective_permissions to empty for hermetic isolation - tests must use
  explicit individual grants. The hardening is PROVEN correct by this case:
  production bare admins resolve through the 89-entry catalog (verified
  directly), only the intentionally-isolated fixture needed the grant. 8/8.
- equipment_photo_ocr: verify endpoint requires database.photo_verify;
  operator fixture now carries it. 7/7.
- equipment_search_read_helpers x2 (pyodbc pool): test fakes predated the A1
  statement-timeout hardening interface (conn.timeout round-trip, factory
  kwargs). Production behavior unchanged and correct. 16/16.
- mail_notification_service: undefined variable typo in the test finally
  block (session_marker vs token). 24/24.

PRE-EXISTING (fail identically at merge-base 4ec72fba):
- test_hub_tasks: task_canvas persistence and outsider-access tests.

Closed on `f76b25c1e` (original reproductions: failed on `5ca597360`,
passed on `4ec72fba3`):

- Inventory records-cache TTL: the original test counted cold-page
  hydration and intentional background warm-up together. A deterministic
  regression test exposed a separate duplicate page read while the same
  version was warming. Repeated requests now use the existing single-flight
  rebuild. Verified first page, no extra read on warm hits, and immediate
  refresh after a host rename.
- Geo-audience visibility: matching audience members retain access. An
  out-of-audience custom admin without `announcements.moderate` still gets
  403; the same role with the permission may read. Only test fixtures changed.
- Multiple assignees: the fixture actor that requests `scope=all` now has
  `tasks.manage_all`. Both assignees still see and execute the same task
  under their existing permissions. No role bypass was restored.

The combined six-module check reported 113 passed and 2 failures that
also failed on the base (task deletion with Chat disabled). A new unfiltered
`tests/` run in an isolated checkout at `f76b25c1e` collected 7315 tests,
plus 2 collection-time skips; its final results are pending.

### Desktop full regression on `f76b25c1e`
Unfiltered Release solution run: Hub.Desktop.Tests 2604 passed / 1 failed;
Hub.AgentTools.Tests 195 passed. The only failure was the existing native
chat test `ScrollingNearTopLoadsOlderPageWithoutMovingVisibleMessage`,
also reproduced on merge-base `4ec72fba3`. The real-shim AppContainer
test ran and passed (3.30 s), and the broker stock-SQLite restart test ran
and passed (30.74 s). Broker document publication passed in test coverage;
this is not a live GUI publication result. Live provider acceptance was
disabled for this run.

### CI state on pushed code `f76b25c1e`
Draft PR #130: seven green PR Gate checks (prepare, hygiene, alembic,
frontend, backend, desktop agent-tools, aggregate gate) and green
`research-native-ocr/build-test`, verified on the same commit in GitHub.

## Round-5 brokered-OCR resolution (2026-12-06, HEAD `4e972b837`)

### The defect, now RESOLVED

Round-4 live acceptance (QA runbook finding c) confirmed exactly one
product defect candidate: nested-AppContainer OCR. The document-MCP host
itself runs inside the broker AppContainer, and a process inside an
AppContainer cannot create a nested container - `CreateAppContainerProfile`
fails with E_ACCESSDENIED (reproduced in a harness-only nested probe) - so
`DocumentOcrPipeline` denied itself its per-invocation isolation container
and every in-broker OCR attempt fail-closed with `ocr_failed`/chars=0, even
though the payload, models and worker were proven good in the direct
isolated test.

Resolution commits on this branch:
- `44019ce2d` - brokered sibling workers: OCR execution moved out of the
  document-MCP container entirely (variant A, see review chain below).
- `ef7ba38e8` - hardening of pipe isolation, payload provisioning and
  lifecycle; fixes all three must-fix findings of the first variant-A
  review.
- `d1c2e16f0` + `4e972b837` - artifact-manifest regenerations matching the
  final hardened binaries; no product-code content.

### Final architecture

- The in-container document-MCP host never launches OCR itself. It requests
  OCR from the trusted broker over a fixed-shape hardened named pipe:
  random pipe name per session; the wire carries only input SHA256 + size,
  profile, bounded page set and timeout - no paths, no argv, no env.
- The trusted broker validates the fixed request shape and launches the
  pinned `Hub.Documents.Worker.exe` in a fresh sibling AppContainer per
  invocation (sibling of the document-MCP container, not nested inside it).
- The OCR payload (models/tessdata/wordlists/licenses) is copied once per
  broker session into session scratch and verified there against the
  trusted manifest. This solves the production Program Files ACL
  incompatibility (the installed payload tree is not writable inside the
  container) without any WRITE_DAC relaxation.
- Post-connect AppContainer package-SID verification of the pipe client;
  object-specific pipe DACL excluding FILE_CREATE_PIPE_INSTANCE (a client
  cannot replace the pipe instance); bounded input/output/timeouts; job
  object limits with ActiveProcessLimit=1; quiesce-before-read;
  handle-based output transfer; exception-safe cleanup; malformed JSONL
  fails closed.

### Security review chain

1. The independent reviewer rejected the intermediate same-container design
   (`67b20cf7f` line): a worker sharing the document-MCP container shares
   its package SID, which is no real security boundary.
2. Variant A (brokered sibling workers) was implemented in `44019ce2d`.
3. The first variant-A review found three must-fix items: production
   Program Files ACL incompatibility of in-place payload verification;
   permanent death of the pipe accept loop; pipe DACL shape
   (GENERIC_READ/GENERIC_WRITE, create-instance not excluded) plus missing
   post-connect client verification.
4. Hardening in `ef7ba38e8` fixed all three: scratch copy+verify, resilient
   accept loop, object-specific DACL plus post-connect package-SID
   verification.
5. Focused re-review verdict: **APPROVE WITH DOCUMENTED RESIDUALS**, zero
   blocking must-fix findings.

Documented accepted residuals (non-blocking, owner-visible):
- Scratch-size enforcement is a post-hoc check rather than a kernel disk
  quota: availability-only impact, bounded by one process per invocation
  (ActiveProcessLimit=1) plus timeout plus exception-safe cleanup.
- Small PID-reuse window in pipe client verification: fail-closed on
  mismatch, not a bypass.
- Same-user non-container attacker is outside the threat model, consistent
  with the whole desktop architecture.
- One-time ~442 MiB payload copy+verify per broker session startup
  (measured below).

### Implementer validation

- Release build: 0 warnings / 0 errors.
- Brokered OCR composition suite: 12/12, including the real-shim
  end-to-end
  `BrokeredOcrReachesPinnedDocsMcpThroughRealShimAndReturnsTextToModel`.
- AgentIsolation suite: 31/31. AgentTools suite: 195/195.
- Full desktop suite: 2614/2615 - the single failure is the known
  pre-existing
  `NativeChatViewModelTests.ScrollingNearTopLoadsOlderPageWithoutMovingVisibleMessage`,
  reproduced on the merge-base with zero integration code present;
  unrelated.

### Live GUI acceptance on the final hardened binaries

Real HUB Desktop + real pinned OpenCode GUI + real DeepSeek through the
OpenCode Go deployment key (gitignored QA `.env` only), exact-session
attribution, 2026-12-06. Evidence roots in the QA worktree
(`C:\Project\HUB-IT-assistant-final-qa`):
`.pytest_runtime/final-hardened-report.md`, `final-hardened-acceptance/`,
`final-hardened-build/`; composer diagnosis
`.pytest_runtime/composer-diagnosis/VERDICT.md`.

| Scenario | Verdict |
| --- | --- |
| Ordinary scan OCR | PASS |
| Electronic PDF direct (no OCR) | PASS - workerMax 0, OCR correctly not engaged |
| Rotated scan | PASS |
| Mixed electronic+scan | PASS - exact markers in both layers, OCR only where needed |
| Multipage scan | PASS-with-note - all pages OCRed, page sequence/control values correct; exact synthetic Latin markers degraded by the engine (spacing, Cyrillic substitutions): OCR quality characteristic, not a pipeline defect |
| Corrupted PDF | PASS - fail-closed with honest error, no invented content |
| Cancellation | PASS - worker gone 1.166 s after cancel, no orphans |
| Two parallel OCR sessions | PASS-with-explanation - both sessions complete correctly; the GUI-observed workerMax=1 was investigated: decisive instrumented composition trials 10/10 prove true parallel overlap ~10.7-11.2 s of ~11.9 s wall on slots slot0/slot1 with max-simultaneous-workers=2, so there is no serialization defect; the GUI-side observation is explained by request-arrival timing/sampling |
| Restart: history + OCR | PASS - zero pre-existing sessions lost, post-restart OCR works |
| OCR flag OFF | PASS - fail-closed `needs_ocr`, workerMax 0, honest answer |
| User isolation | PASS - `e2e_user` cannot access admin workspace documents; the earlier "composer not ready" was diagnosed as the first-run mail opt-in modal harness artifact (composer-diagnosis VERDICT), not a product access defect |
| Scan-to-Excel | PASS - validated XLSX, 6,495 bytes, SHA256 0e5d5415... |
| End-state leak check | PASS - zero orphan desktop/bun/agent-tools/worker processes, zero leftover AppContainer profiles |

### Performance and provisioning measurements

- OCR payload provisioning: 442,938,862 bytes / 37 files copied once per
  broker session; first-copy span ~170 ms (copy offload).
- First `/ai-agent` composer-ready 13.1 s cold (includes non-OCR runtime
  copy, verification, broker startup and GUI readiness); post-restart
  composer-ready 11.6 s.
- Cancellation-to-worker-exit latency 1.166 s.
- End-to-end scenario wall times 11-21 s including real DeepSeek reasoning
  latency.

### Final artifacts at HEAD `4e972b837`

- Kit `kit-20261206-003505-ef7ba38e`: runtime validation exact 286/286,
  lockfiles clean before/after the whole chain.
- MSI `HUB-Desktop-0.1.54-win-x64.msi`: 590,743,211 bytes, SHA256
  `ABDEEE6317DA4621F79D6A1958475A18E5AC20560279B96E20A87C013DFE6954`.
- Bundle `HUB-Desktop-Setup-0.1.54-win-x64.exe`: 724,080,794 bytes, SHA256
  `4C46F3050560050D63756CDD38C218C746C6873A2B5616D88A0532EC39436A6A`.
- NOTE: these MSI/bundle hashes correspond to binaries built at `ef7ba38e8`
  code plus the regenerated manifest committed as `4e972b837`. If any
  further code commit lands, the MSI/bundle must be rebuilt and re-hashed
  before lifecycle testing. Every installer hash recorded before
  2026-12-06 elsewhere in this document is superseded - those installers
  do not contain the OCR fix.

### CI state on round 5

Confirmed green: 8/8 check runs succeeded on pushed `4e972b837` and on
docs checkpoint `018e27507` (both GitHub workflows).

### Positive Exa websearch acceptance (2026-12-06)

After the owner supplied `HUB_ASSISTANT_EXA_API_KEY` into gitignored
`C:\Project\HUB-IT-assistant-final-qa\.env` (never printed or persisted to
evidence), isolated QA backend restart verified
`GET /api/v1/assistant/profile` -> `provider=exa`, `search_configured=true`,
`websearch_enabled=true`, `webfetch_enabled=true`, `audit_enabled=true`, and
live DeepSeek smoke HTTP 200. Full real-GUI acceptance (HUB Desktop ->
OpenCode -> backend -> DeepSeek -> controlled Exa MCP proxy) **PASS**:

1. Positive websearch (`ses_db54daa39ffeEzSEGLkQuw5E4V`): exact query
   `latest stable Python version python.org`, approved via trusted top-level
   HUB permission panel (`Разрешить один раз`), 1 `websearch` (`provider=exa`,
   `completed`), 0 `webfetch`; real Python.org content returned (`3.15.2`)
   and reflected in the answer (`succeeded`, 9.7 s).
2. Negative websearch control (`ses_db54d7989ffe08lPMtb5Qdt8Mq`): exact query
   `zzqqlnvexx-hubit-nonexistent-928371`, 1 `websearch` (`provider=exa`),
   0 `webfetch`; assistant honestly reported no useful match without
   fabricating facts (`succeeded`, 8.7 s).
3. Webfetch regression (`ses_db54d4431ffeEMQD9nsMIPtpC8`):
   `https://example.com/`, top-level approval `Разрешить один раз`,
   1 `webfetch`, 0 `websearch`; `Example Domain` extracted and confirmed
   (`succeeded`, 6.8 s).
4. Usage accounting (`GET /api/v1/settings/app/assistant-web/usage`): HTTP
   200, 5 succeeded operations (including initial harness-invalid pass;
   clean PASS used 2 websearch + 1 webfetch), 0 provider errors/failures,
   estimated cost USD 0.021, per-user hourly limit 30.
5. Security/cleanup: redaction scan across 31 artifact/log files found 0
   exact `.env` secret matches and 0 token-pattern matches; all exact QA
   PIDs stopped, 0 listeners on 15181/18081/19427, worktrees clean.

Evidence:
`C:\Project\HUB-IT-assistant-final-qa\.pytest_runtime\exa-positive-acceptance\ACCEPTANCE-REPORT.md`
(plus `exa-positive-evidence.json`, `backend-preparation.json`,
`backend-postrun.json`, `shutdown-leak-check.json`, `redaction-scan.json`,
and approval/final screenshots under `evidence/`).

### Gate status after round 5 + Exa acceptance

Both the nested-AppContainer OCR defect and positive Exa websearch
validation are closed. Remaining owner items that still block merge to
`main` per the agreed gate:

1. MSI install/upgrade/uninstall lifecycle on an isolated test machine or
   VM (never the production-agent host), against the round-5 artifacts
   hashed above.
2. ICE60 font-only suppression owner sign-off (risk dispositions below).
3. Owner interactive UI acceptance sign-off.
4. Optional positive vision validation (owner opt-in
   `HUB_ASSISTANT_VISION_EXTERNAL_ENABLED`; the fail-closed path is
   verified).

Production remains untouched.

## Round-6 release-gate closure (2026-12-06, HEAD `b5b6c4d8e`)

Round-6 closes items 1, 2 and 4 of the round-5 gate list above. Code
checkpoint `b5b6c4d8e` (following `d417afa34` ICE60 guard plus OCR
concurrency tests and `b5b6c4d8e` `*.pdf binary` in `.gitattributes`).
GitHub CI confirmed green: **8/8 checks passing** on `b5b6c4d8e`
(`PR Gate`, `prepare`, `hygiene`, `alembic`, `frontend`, `backend`,
`desktop agent-tools tests`, `build-test`).

### Item 1 - ICE60 sign-off and automated guard: CLOSED

Owner signed off (2026-12-06) on the 21 confirmed third-party GUI font
assets (`Inter.ttf` + 20 `KaTeX_*.ttf`) as the only files affected by the
ICE60 suppression; the wixproj comment records the sign-off.
`scripts/desktop/build-installer.ps1` now enforces
`Assert-Ice60FontAllowlist` against the built MSI `File` table
(`Version IS NOT NULL AND Language IS NULL`) on every build (unless
`-SuppressMsiValidation`), failing the build if any unexpected file appears
or the count exceeds 21. Verified on the rebuilt MSI:
`21 third-party GUI font assets, 0 unexpected files`.

### Item 3 - Concurrency regression tests integrated: CLOSED

Ported from `HUB-IT-ocr-hardening` in `d417afa34`:
`ConcurrentRealBrokeredExecutorInvocationsOverlapInSeparateWorkerProcesses`
and `ConcurrentRealBrokeredPipeInvocationsOverlapInSeparateWorkerProcesses`
(with a `ProcessorCount < 6` guard), `fixture-scanned-3page.pdf` (SHA256
`cde98731e7c844b814bfa7cafeb6afcf93855fb1527642459f04eaece72eedfd`),
TestHost multipage support, optional internal `workerSlotAcquired`
diagnostic callback. Focused tests passed **43/43** (executor overlap
10,738 ms, pipe overlap 10,751 ms, max simultaneous workers = 2 on
slot0/slot1); `Hub.AgentTools.Tests` **195/195**; Release + PerfBench
builds 0 warnings / 0 errors.

### Round-6 installer artifacts

Built at `d417afa34`; the only later commit (`b5b6c4d8e`) changes
`.gitattributes` only, so binaries are identical at `b5b6c4d8e`:

- MSI `HUB-Desktop-0.1.54-win-x64.msi`: `590,735,019` bytes, SHA256
  `04FA9554B3807801023A53B47CC86EDECD818695C5FD3D3B496A568F7BFC0CF5`
  (ProductCode `{E871D4DE-39FC-4729-960D-67003D35FA90}` on the final build,
  UpgradeCode `{E6CBB09A-A4C5-458B-995B-544B999F4A1F}`).
- Bundle `HUB-Desktop-Setup-0.1.54-win-x64.exe`: `724,069,486` bytes,
  SHA256 `4908D0B430A76242C39D94AD3BEBBAD4D2B97D3BE9F6C011B1B3011B3D25C803`.
- Lockfiles and `artifact-manifest.json` unchanged through the chain.
- These round-6 artifacts supersede the round-5 installer hashes recorded
  above; they are the binaries the lifecycle below ran against.

### Item 2 - Native Vision positive live acceptance: PASS 3/3

Isolated QA stand with `HUB_ASSISTANT_VISION_EXTERNAL_ENABLED=true` passed
strictly in the throwaway `local_backend.py` process environment only;
production `.env` and QA `.env` verified untouched/false (boolean check
only, contents never opened). Pre-flight proxy check through port `15181`
confirmed `windows_sso_enabled=false`, `auto.attachment=true`,
`vision.attachment=true`; clean first-try Desktop login. Each scenario
persisted with `tools=[]` (no websearch/webfetch/OCR tools), proving pure
native multimodal vision:

| Scenario | Session | Transport | Recognized | Verdict |
| --- | --- | --- | --- | --- |
| vision-picker | `ses_db51726eaffecFhCrgsQsfw88w` | picker | `HUB-VISION-4812`, red triangle | PASS |
| vision-paste | `ses_db5170443ffeChzYR5OO9U6zKp` | paste | `PASTE-CODE-9037`, green circle | PASS |
| vision-chart | `ses_db516e541ffeZrl3bqLGDIC7dj` | drop | `VIS-CHART-5541`, Server-A 72% blue / Server-B 28% orange | PASS |

Redaction scan: 412 files, 0 secret/token findings; 0 orphan
processes/listeners after shutdown. Evidence:
`C:\Project\HUB-IT-assistant-final-qa\.pytest_runtime\vision-positive-acceptance\ACCEPTANCE-REPORT.md`.

### Items 4 and 5 - MSI safety audit + full 8-stage lifecycle + non-admin verification: PASS 8/8

Safety audit verified zero conflicts with production `HUB-IT Agent` 1.4.26
/ `HUB-IT Agent (C#)` 1.4.18 (disjoint UpgradeCode, ProductCode, install
path, registry, zero services/tasks) and clean rollback, so the owner
authorized the lifecycle on this host. Full lifecycle executed 2026-12-06
against the round-6 artifacts above: clean install `0.1.54` (exit 0, all 5
key runtime files SHA256-matched to the validated RC runtime) -> admin
read-only launch smoke (WebView2 initialized for `https://hubit.zsgp.ru`,
no production login submitted) -> first uninstall (exit 0, clean removal,
`ProgramData\HUB-IT\OpenCode` preserved) -> genuine MajorUpgrade
`0.1.53 -> 0.1.54` (exit 0, `FindRelatedProducts`/`RemoveExistingProducts`
evidence, exactly one ARP entry `0.1.54`, old ProductCode removed) ->
second uninstall (exit 0) -> final reinstall `0.1.54` (exit 0, left
installed for the owner interactive acceptance).

Non-admin verification with a temporary standard local account
(`hub_qa_std`, Users-only, Medium integrity S-1-16-8192, random in-memory
password never persisted): write/`SetAccessControl` on
`Program Files\HUB-IT\HUB Desktop\opencode` denied
(`UnauthorizedAccessException`); manifest read succeeded;
`ProgramData\HUB-IT\OpenCode` per-user subdirectory create/write/delete
succeeded (MSI `PermissionEx` SDDL proven for real non-admin users);
installed `HUB.Desktop.exe` launched cleanly as non-admin (WebView2
initialized, no login submitted); real brokered OCR
(`RealBrokeredOcrExecutorProducesBoundedOutput`) succeeded against the real
installed `Program Files\HUB-IT\HUB Desktop\opencode` tree in 11.997 s
(total=1 executed=1 passed=1) with byte-identical `icacls /t` snapshots
before/after (SHA256 `31B81BEB...`, zero Program Files ACL mutation).
Temporary account and profile fully removed.

Post-lifecycle production health: 22/22 PM2 applications online with
identical PIDs (zero restarts), IIS `Default Web Site` Started, both
`HUB-IT Agent` packages untouched, 0 orphan HUB processes. Evidence:
`C:\Project\HUB-IT-assistant-final-qa\.pytest_runtime\msi-lifecycle\MSI-LIFECYCLE-REPORT.md`.

### Gate status after round 6

All technical, automated, live-provider, installer-lifecycle, non-admin
and owner sign-off gates are **PASSED** (owner confirmed Final Release Gate
on 2026-12-06 and authorized merging PR #130 into `main`). Production
remains untouched and production deploy remains forbidden.

## Owner-action items (precise, consolidated 2026-12-05)

The isolated checkout runs a loopback-only SQLite E2E backend and built
Vite frontend with synthetic accounts. A dedicated PerfBench WebView2 profile
successfully opens the real pinned OpenCode GUI over the AppContainer broker.
No production data, profiles or credentials were reused. The previously
documented DeepSeek/Exa acceptance ran on another checkpoint. Reuse of that
approved environment was checked read-only on 2026-12-05: candidate worktrees
(HUB-IT-oc2-gui, HUB-IT-oc1-isolation, HUB-IT-ocr-int, HUB-IT-oc-integration)
have no usable provider configuration - `.env` files are absent or zero
bytes - and none of the documented backend/CDP ports (15176, 18041, 15041,
9222) is listening. No secret material was opened. Conclusion: the approved
live-provider environment is NOT reusable as-is; live DeepSeek/Exa acceptance
requires owner-supplied credentials through the approved secure path
(item A). To still exercise the document pipeline on the final build, a
deterministic loopback mock provider (standard OpenAI-compatible test double
at the stock `ROUTERAI_BASE_URL` boundary, same pattern as the broker's
permitted mock-LLM tests) is being used for GUI document-card verification;
it is not a substitute for item A.

### Active conversation reload

The original stock session and submitted message survived in history, but
the employee startup path opened a draft on every portal reload. The GUI
patch now waits for OpenCode tab hydration and uses its own tab restoration
and selection, without a second state store. The rebuilt GUI in a clean
WebView2 profile opened a draft on first use, then automatically reopened the
same submitted conversation and displayed the message after two portal
reloads. This used the real OpenCode runtime and synthetic auth, without a
successful provider completion. Live document-card rendering/restoration and
publication still require an approved provider QA run. An installer built
before this GUI change does not contain the fix.

### Local startup performance baseline

Stock PerfBench, authenticated `/dashboard`, on `f76b25c1e`, three cold
and three warm attempts on the isolated stack. All three cold samples
passed: desktop `bench_ready` p50 6.649 s; WebView2-ready p50 1.097 s;
desktop first paint p50 1.234 s. The warm-up passed, but 0/3 measured warm
runs emitted the harness's login/navigation success markers: the
reused profile reached `login_form_missing` and still emitted an
authenticated frontend probe. No valid warm percentile; this is not
evidence that warm authentication failed. The host was running backend
pytest concurrently. These are startup baselines, not assistant provider,
MCP, or multi-worker latency results.

### A. Live provider acceptance (blocked on credentials)

No approved QA provider keys are available in the current process environment
(presence check only: OPENCODE_GO_API_KEY,
HUB_ASSISTANT_EXA_API_KEY, HUB_ASSISTANT_EXA_LIVE_API_KEY, OPENROUTER_API_KEY
all absent). Never paste keys into chat. To complete live acceptance:

1. Add to the QA backend environment (deployment `.env`, NOT git):
   - `OPENROUTER_API_KEY` or the configured DeepSeek/OpenRouter key variable
     consumed by `shared/llm/client.py` for `HUB_ASSISTANT_MODEL_AUTO=deepseek/deepseek-v4.1-flash`;
   - `HUB_ASSISTANT_EXA_API_KEY` for server-side websearch;
   - set `HUB_ASSISTANT_VISION_EXTERNAL_ENABLED=true` ONLY after the corporate
     image-processing policy approval (it is false by design).
2. Run an isolated loopback backend with a real database
   (`APP_DATABASE_URL` to a scratch PostgreSQL - the pytest harness under
   `tests/` spins disposable instances automatically and shows how).
3. Create/grant a QA user, export a dev token into
   `HUB_OPENCODE_ACCEPTANCE_TOKEN_FILE` (file, not command line).
4. Execute: `HUB_RUN_OPENCODE_ACCEPTANCE=1 dotnet test --filter
   FullyQualifiedName~OpenCodeRealModelAcceptanceTests` with
   `HUB_OPENCODE_ACCEPTANCE_BACKEND=http://127.0.0.2:18041`.
5. Minimal real-call set that constitutes live acceptance: one streaming
   completion, one non-streaming completion, one image-bearing completion
   (if vision enabled), one websearch through the Exa proxy
   (`HUB_OPENCODE_ACCEPTANCE_SCENARIO=web-research` plus
   `HUB_OPENCODE_APPROVED_PUBLIC_QUERY` set to the exact approved query),
   one webfetch host-approval cycle, one corporate MCP read tool call.

Until then, controlled-fixture evidence (mock-LLM broker tests, policy/quotas/
cancellation suite: 232 backend + 365 shim-filtered desktop tests green) is
transport/permission evidence only - it is NOT live DeepSeek/Exa acceptance.

### B. Installer lifecycle (blocked on isolated machine)

This machine runs production agents (HUB-IT Agent 1.4.26 / C# 1.4.18) and has
no Windows Sandbox/Hyper-V. Required on a VM or spare machine:
install `HUB-Desktop-Setup-0.1.54-win-x64.exe` -> first-run GUI smoke ->
upgrade over itself -> uninstall residue check. Verify per-machine Event Log
and that no production machine is ever used. MSI contents already verified:
2946 files incl. bun.exe, pipe-shim.js, artifact-manifest.json,
opencode-gui index.html, Hub.AgentTools.exe (exactly one each).

Refreshed installer chain on final code `3cbb7e1c` (includes the active-tab
restore GUI fix): kit `kit-20261205-172528-3cbb7e1c`, runtime copied
byte-identical (286/286 files, SHA256+size verified). Sequential locked-mode
OCR restore/build/test passed and `git diff` on all packages.lock.json stayed
clean after OCR, kit stamp and installer build. Outputs:
`HUB-Desktop-0.1.54-win-x64.msi` 590,706,347 bytes SHA256
D6C85478F7A36056E3562CC57DB8358B985312A0DDD9407D34CD46FE32B0C967 and
`HUB-Desktop-Setup-0.1.54-win-x64.exe` 724,043,622 bytes SHA256
6FE65E35463DE1446DDEE222911E7273E2875675AA360CCAC5E7748B306118BC. Packaged
GUI index.html SHA256 matches the validated source byte-for-byte.
Correction to an earlier draft of this section: ICE60 suppression IS present
in the installer project (`SuppressIces` in
desktop/Hub.Desktop.Installer/Hub.Desktop.Installer.wixproj) - font-only,
with in-tree evidence: exactly 21 files trigger it, all third-party GUI font
assets (KaTeX/Inter ttf web assets, not MSI-registered system fonts), no
HUB-owned binary affected, all other ICE validation enabled. Owner sign-off
on this justification is open question 4 below. An administrative extraction
(`msiexec /a`, file-level only, no registration) ran as additional integrity
evidence. Install/upgrade/uninstall lifecycle is still NOT done - it requires
the isolated machine.

### Unified-build live smoke (2026-12-05, final HEAD family)

Portal-level smoke on the single merged build (Vite preview of the RC
frontend + isolated SQLite backend): login as synthetic admin plus all 14
core routes (/dashboard /feed /tasks /tickets /chat /ai-agent /mail /docflow
/address-book /company-structure /my-files /database /computers /monitoring)
render with HTTP 200, no error boundaries, non-empty content - 15/15 PASS.
Evidence `.pytest_runtime/portal-smoke-evidence.json` in the QA worktree.
Deep per-module functional verification is covered by the backend regression
and module test suites; assistant end-to-end evidence is documented above.

### CI on final HEAD

GitHub checks for PR #130 on 702718ef1 verified via the checks page
(unauthenticated API was rate-limited; browser evidence): both workflows -
PR Gate (19 jobs) and research-native-ocr (11 jobs) - show success-check
rollups, no failure or pending icons. API/gh re-confirmation advised when
rate limit resets.

### C. Interactive UI acceptance (owner-interactive by design)

`research/native-ocr/E2E_OWNER_INSTRUCTIONS.md` describes the sanctioned
interactive chain (CDP harness `modelb-acceptance.js`, fixtures in
`desktop/opencode-shim/acceptance/fixtures/`). Paths must be repointed from
the historical `HUB-IT-ocr-int` worktree to this RC worktree; PerfBench build
already exists at `desktop/Hub.Desktop/bin/PerfBench/net8.0-windows10.0.17763.0/win-x64/HUB.Desktop.exe`.
Covered scenarios must include: electronic PDF, plain scan, rotated scan,
mixed PDF, tables, cancellation mid-OCR, partial results, feature-flag-OFF
regression, session restore after reload with document cards.

## Multi-worker capacity arithmetic (deployment runbook input)

Vision admission is per-process: `_VISION_LIFECYCLE_ADMISSION_SLOTS=2` and the
normalization semaphore are worker-local. With W uvicorn workers the fleet
admits 2W concurrent vision lifecycles; worst-case in-flight image payload is
2W x 4 MiB (`HUB_ASSISTANT_VISION_MAX_TOTAL_IMAGE_BYTES`) plus Pillow
decode/re-encode CPU on up to 2W concurrent normalization pipelines.
Example: W=4 -> 8 concurrent lifecycles, ~32 MiB payloads, 8 CPU-heavy
pipelines. LLM upstream concurrency slots are centrally shared through the
runtime store (cross-process safe); vision normalization is not. If the fleet
target is lower CPU burst, scale workers or lower the per-process constants -
they are compile-time constants today, not env-tunable. Assistant grant and
session revocation checks bypass positive caches for new requests. Revocation
does not interrupt requests or authorized operations already in progress;
bounded terminal outcome recording can complete after revocation.

## Risk dispositions requiring explicit owner sign-off

1. ICE60 suppression scoped to 21 third-party .ttf font assets (evidence in
   wixproj comment). **Owner sign-off recorded 2026-12-06**; additionally
   enforced on every build by `Assert-Ice60FontAllowlist` in
   `scripts/desktop/build-installer.ps1` (see round-6 section).
2. OCR feature enablement is host-env opt-in, not server-profile-driven.
   Owner decision for fleet control model.