# Diagnostic kit design — HUB Assistant stage D

Research report (agent ba017eb4). Authority note: `HUB-IT-oc-integration` is the implementation authority for Desktop/broker; `HUB-IT-oc-minimal` contains stale runtime/GUI artifacts (legacy patches, MockLlmPort) — do not use them.

## 1. Recommendation

**Diagnostic MSI/setup payload (existing WiX lineage) + portable preflight checker ZIP. NOT MSIX** (adds identity/signing/redirection variables without solving WDAC; poor iteration format).

Kit shape:
1. `HUBIT-Assistant-Preflight-<version>-win-x64.zip` — portable, no Python/PowerShell, signed first-party `HUBIT.Assistant.Preflight.exe`, writes sanitized JSON+ZIP report.
2. Diagnostic MSI (optionally in existing WiX Burn setup) — side-by-side `HUB Assistant Diagnostic` in Program Files, updates disabled, separate AppUserModelID/data root.
3. Exact `payload-manifest.json` (size+SHA256+signer per file) — must become a build artifact; does not exist today.

Key rationale: AppLocker default rules allow Program Files but NOT user-profile paths; portable ZIP execution would be denied under enforce-mode rules. And critically: **the broker copies the runtime into the per-user AppContainer profile and executes the copy there** — so even Program Files path rules don't cover the executed `bun.exe` copy. Publisher or hash exceptions are mandatory.

## 2. Runtime inventory

### HUB Desktop shell
- `net8.0-windows10.17763.0`, win-x64, WPF+WinForms, unpackaged, self-contained folder publish (`PublishProfiles/win-x64.pubxml`: SelfContained=true, SingleFile=false, Trimmed=false).
- Deps: WebView2 `1.4078.44`, WindowsAppSDK.Foundation `1.260709000`; refs Hub.AgentIsolation + Hub.Desktop.UpdateCore.
- `scripts/desktop/publish.ps1` requires at minimum: HUB.Desktop.exe/dll, UpdateRunner.exe + .sha256, appsettings.json, Microsoft.Web.WebView2.Core.dll, WebView2Loader.dll, Microsoft.WindowsAppRuntime.dll/.pri.
- No .NET runtime/SDK needed on target. Update runner: net8.0 win-x64 self-contained single-file trimmed — prefer omit/disable in diagnostic flavor.

### OpenCode sealed runtime payload (pinned manifest)
| File | Size | Notes |
|---|---:|---|
| `bun.exe` | 115,281,496 | Bun 1.4, sha256 CB1D8E65…C244 |
| `pipe-shim.js` | 18,983,159 | sha256 DF5B25A6…C146 |
| `photon_rs_bg-bq08arze.wasm` | 1,881,634 | WASM asset |
| `@opencode/pty-win32-x64/package.json` | 538 | metadata only (native PTY deliberately withheld — shell outside allowlist) |

**Total ≈129.84 MiB uncompressed.** Each live broker session copies the whole tree into the per-user AppContainer profile (SealRuntimeCopyReadExecute) — central to startup cost, disk I/O, Defender scanning. Executes `bun.exe pipe-shim.js`; job limits 4 processes / 1536 MiB per process / 2048 MiB job / 2h user time.

### GUI assets
Static web assets served by corporate frontend (WebView2 cache), currently NOT in installer/SBOM. Legacy output `/opencode-gui/`, v3 output `/hub-assistant/` — **decide authoritative pipeline before building kit** (integration in progress resolves this).

### Hub.AgentTools (currently only in oc4 worktree)
- net8.0, framework-dependent today — must publish **folder-based self-contained win-x64**; no single-file unless extraction tested under AppLocker/WDAC; no trimming initially (MCP/serialization reflection risk); sign.
- Pinned deps: ClosedXML 0.105.1, DocumentFormat.OpenXml 3.1, Microsoft.Extensions.Hosting 10.14, ModelContextProtocol 2.0, PdfPig 0.17-alpha.
- Baseline (scenario 2): startup RSS ~45.6 MiB, peak ~125 MiB, CPU ~2.6 s, wall 20 s.

### System prerequisites
Windows 10/11 x64 ≥17763; WebView2 Evergreen; Windows App SDK 1.8 runtime component (notifications); VC++ x64 redist. Existing Burn bundle downloads/verifies Microsoft-signed prerequisites.

## 3. Packaging state vs gaps

**Exists:** folder publish ZIP pipeline; WiX per-machine MSI into `Program Files\HUB-IT\HUB Desktop`; WiX Burn with prereq detection; release scripts incl. SBOM generation and ADMX packaging.

**Gaps:**
1. No MSIX project (don't create one).
2. **OpenCode runtime not in publish/installer** — production resolver expects `<app>/opencode/runtime` + `<app>/opencode/artifact-manifest.json` (`OpenCodeRuntimeArtifactValidator.cs:223-242`); publish.ps1 doesn't include them.
3. GUI artifacts server-side, absent from SBOM.
4. Hub.AgentTools not yet in integration at all.
5. **Authenticode absent** — Setup/MSI unsigned ("unknown publisher").
6. SBOM doesn't inventory OpenCode runtime or AgentTools.
7. No diagnostic flavor; Release can't disable updates.
8. Installer writes Explorer taskbar-pinning policy keys (`Package.wxs:149-158`) — remove for diagnostic flavor.

## 4. Corporate policy compatibility

Facts: AppLocker collections are explicit allowlists, implicit deny; defaults allow Windows/Program Files for Everyone; DLL rules off by default; WDAC enforced blocks unallowed PE/DLL (audit 3076, enforced 3077; AppLocker 8003/8004).

| Component | Posture | Action |
|---|---|---|
| HUB.Desktop.exe | Unsigned; WDAC default-deny blocks even in Program Files | Sign or hash/publisher-allowlist for station |
| UpdateRunner.exe | Same; single-file extraction scrutiny | Omit/disable in diag; sign if shipped |
| Hub.AgentTools.exe | Unsigned, child process independently evaluated | Self-contained folder build + sign |
| bun.exe | Authenticode-signed upstream (reportedly Codeblog CORP) but publisher not corporately trusted; hash pinned | Inventory signer+hash; publisher or hash rule; test BOTH install-dir and AppContainer-copy execution |
| pipe-shim.js | Unsigned JS consumed as input data — unclear whether script rules apply to Bun | Black-box canary must launch real `bun.exe pipe-shim.js` in AppContainer |
| photon wasm | Data-like | Hash inventory; check Defender quarantine |
| msedgewebview2.exe | Microsoft-signed; corp Edge policies may block install/update or alter selection | Detect via actual API + real environment creation |
| WebView2Loader.dll | Ships with app; DLL rules may apply | Sign/inventory |
| WinAppSDK/VC++ installers | Microsoft-signed; per-machine install needs elevation, may be restricted | Degrade gracefully; report, don't bypass |
| MSI/Burn | Unsigned; MSI collection/WDAC can block installer itself | Sign for realistic test |

**Critical AppLocker path issue:** broker executes the COPIED runtime in per-user AppContainer profile — `%programfiles%*` rules don't cover it. Publisher/hash exception mandatory unless design changes.

**AppContainer/job/pipes:** CreateAppContainerProfile needs no admin/packaging in normal same-user case, but `E_ACCESSDENIED` possible; proc-thread attributes + job + suspended create + pipe inheritance are exactly what EDRs monitor — black-box canaries authoritative, not registry inference. App runs `asInvoker`.

**Network:** no loopback TCP listener needed (anonymous pipes). Broker egress: `UseProxy=false`, no redirects, exact-URI. Corporate proxy mismatch risk: browser may pass while broker fails — preflight must test direct vs system-proxy to exact corporate hosts: `hubit.zsgp.ru`, `sso.zsgp.ru`, unauthenticated POST to gateway expecting 401/403 (no model invocation), static GUI route expecting 200.

**WebView2 detection gap:** current provider checks HKLM only; per-user installs exist (HKCU). Preflight should use `GetAvailableBrowserVersionString()` + real environment creation; inventory EdgeUpdate/WebView2 policies.

## 5. Diagnostic build design

**Compile-time separation (D-14):** PERF_BENCH already compile-gated (good precedent). Violations today: CDP enabled by runtime env var in normal code; frontend `hubTransport=mock` runtime-visible. Proposed configurations: `Release` (production — no diagnostic constants at all) vs `Diagnostic` (optimized, `HUB_DIAGNOSTIC` + granular `HUB_DIAG_CDP/MOCK_LLM/TRACE/PERF`); even in Diagnostic, features need explicit local activation; production fails closed.

**Identity isolation:** product `HUB Assistant Diagnostic`; folder `C:\Program Files\HUB-IT\HUB Assistant Diagnostic`; AUMID `HUBIT.Assistant.Diagnostic`; data `%LOCALAPPDATA%\HUB-IT\AssistantDiag`; updates disabled or `diag` channel; no autostart; no taskbar pinning policy.

**Preflight checker** (buildable NOW, independent): `HUBIT.Assistant.Preflight.exe` — net8.0 win-x64 self-contained folder, console-first + hidden STA path for WebView2 test, no admin/devtools. Test sequence: (1) environment inventory; (2) artifact hash/signature inventory vs manifest; (3) FS/ACL probe; (4) AppContainer create/SID/workspace/delete probe; (5) job+pipe canary in AppContainer with handshake; (6) real `bun.exe pipe-shim.js` canary in AppContainer — init/ready handshake, no LLM; (7) MCP stdio canary `Hub.AgentTools.exe --workspace` initialize/tools/list; (8) WebView2 API-version + real hidden instance navigation; (9) network direct-vs-proxy to exact corporate hosts (no model invocation); (10) best-effort AppLocker/CodeIntegrity event evidence correlated by timestamp. Output: `preflight-report.json` + html/text + sanitized `support-bundle.zip`; pass/warn/fail/blocked per check with Win32/HRESULT; NO tokens/documents/prompt contents/credentials.

**Kit layout:**
```
HUB Assistant Diagnostic\
  HUB.Desktop.exe / .dll / appsettings.diagnostic.json / self-contained files...
  opencode\artifact-manifest.json
  opencode\runtime\bun.exe, pipe-shim.js, photon wasm, pty package.json
  agent-tools\Hub.AgentTools.exe + self-contained files...
  diagnostics\HUBIT.Assistant.Preflight.exe + files...
  manifests\payload-manifest.json + .sha256 + third-party-notices.txt
```

## 6. Measurement plan

Reuse existing: `run-performance-benchmark.ps1` (cold/warm, 5-run medians), compile-gated DesktopPerfBench, DesktopMemoryMetrics (10 s sampling), Job Object peak memory/CPU accounting. Measure: Desktop startup phases; broker startup (artifact validation, runtime copy time/bytes, AppContainer creation, handshake); memory per process incl. WebView2 split, bun, AgentTools, job peaks; CPU TTFT/streaming/idle; per-session incremental cost + cleanup residue; 20 open/close rapid-iteration cycles (no orphan processes/profiles, memory slope, Defender scan cost); broker overhead vs direct baseline; document MCP startup/tool latency. Record into BENCHMARKS.md per its existing rules.

## 7. Top-3 corporate policy risks

1. **Application control blocks first-party/runtime executables** — unsigned artifacts; WDAC doesn't care about Program Files; bun executes from per-user copy. Mitigation: signing cert or publisher/hash supplemental policy; never disable AppLocker/WDAC.
2. **AppContainer/job/pipe chain blocked by EDR/policy** — legitimate primitives but EDR-monitored. Mitigation: black-box canary evidence with exact error codes + event correlation.
3. **WebView2/prerequisite management or proxy mismatch** — enterprise policy may block WebView2 install/redirect; broker bypasses proxy while browser uses it. Mitigation: real creation tests, dual direct/proxy probes, coordinated prereq deployment.

Honorable mention: Defender scan cost of 115 MB bun.exe + repeated 130 MiB per-session copies may dominate startup even when nothing is blocked.

## 8. Effort/parallelization

**Start now (integration-independent):** preflight checker foundation 4–6 dev-days; payload manifest generator 1–2; diagnostic MSI scaffolding 2–3; signing/policy exception package 1 eng-day + 1–3 weeks external coordination.
**After integration:** installer inclusion of final runtime layout 2–3; AgentTools packaging+canary 1–2; compile-time diagnostic split 2–4; perf measurements 2–3 + ≥1 day on sanctioned station.
Total ~8–14 dev-days parallelizable; signing approval lead time is the bigger schedule risk.

## 9. Immediate actions

1. Build preflight checker now as independent .NET project.
2. Add payload-manifest.json generation to publish.ps1.
3. Extend installer to include `opencode\artifact-manifest.json` + `opencode\runtime\**`.
4. Decide authoritative GUI pipeline before kit build (integration resolves).
5. Port AgentTools as folder-based self-contained win-x64.
6. Obtain code-signing certificate/approved diagnostic signing process.
7. Compile-gate CDP/mock per D-14.
8. Diagnostic installer side-by-side, update-disabled, no taskbar policy.
9. Black-box canaries authoritative; registry only supplemental.
10. Measure runtime-copy cost; if high, evaluate executing ACL-sealed runtime read-only directly from Program Files without weakening isolation.
