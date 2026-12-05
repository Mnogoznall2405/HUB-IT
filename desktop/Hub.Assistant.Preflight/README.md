# HUB Assistant preflight checker (foundation)

Portable Windows diagnostic checker for the HUB Assistant diagnostic kit. It is intentionally a standalone project: it does **not** reference `Hub.Desktop` or `Hub.AgentIsolation` while those projects are being integrated.

## Build and run

Use the repository-local SDK, for example:

```powershell
C:\Project\dotnet-sdk\dotnet.exe build desktop/Hub.Assistant.Preflight -c Release
C:\Project\dotnet-sdk\dotnet.exe publish desktop/Hub.Assistant.Preflight -c Release -r win-x64 --self-contained true -o <publish-dir>
```

The output is a folder-based self-contained `win-x64` console application (not single-file, not trimmed). It does not require admin rights, Python or PowerShell at runtime.

```powershell
HUBIT.Assistant.Preflight.exe [--out <dir>] [--hosts a,b]
```

Defaults:

- report directory: `%LOCALAPPDATA%\HUB-IT\AssistantPreflight`
- network hosts: `hubit.zsgp.ru,sso.zsgp.ru`
- report file: `preflight-report.json` (atomic replace in the output directory)

Exit codes:

- `0`: pass or warn
- `2`: any check failed or was blocked, or the report could not be written
- `3`: command-line usage error

`--canary-child` is an internal re-exec mode used by the AppContainer/job/pipe canary; it is not a diagnostic operation by itself.

## Implemented check order

The ordering follows design §5 with unavailable artifact-dependent stages omitted:

1. `environment.inventory` — Windows build/architecture, elevation/integrity, user/profile paths, Defender service state (best effort), AppLocker/WDAC service/registry indicators explicitly marked non-authoritative.
2. `filesystem.acl-probe` — temporary tree create/write/read/hash/execute/delete probe, including execution of a copied binary from the user temp tree.
3. `appcontainer.profile-probe` — uniquely named `CreateAppContainerProfile`, derived SID verification, profile folder verification, delete and residue verification; exact `HRESULT:0x........` is reported on API failure.
4. `isolation.job-pipe-canary` — copies the folder-based self-contained preflight runtime into the disposable AppContainer profile, ACL-seals it read/execute, starts `HUBIT.Assistant.Preflight.exe --canary-child` suspended in a standard (non-LPAC) AppContainer plus job object with inherited anonymous stdin/stdout/stderr pipes, verifies token/job membership before resume, performs a nonce handshake, verifies controlled exit code `42`, job quiescence and no profile residue.
5. `webview2.runtime-detection` — bundled native `WebView2Loader.dll` dynamic export `GetAvailableCoreWebView2BrowserVersionString`, with HKLM/HKCU EdgeUpdate registry fallback. It does not instantiate WebView2.
6. `network.direct-proxy-canary` — unauthenticated HTTPS DNS, TCP/TLS, HEAD and header-only GET probes using direct (`UseProxy=false`) and system-proxy HTTP clients. No POST, no LLM endpoint invocation, no credentials, no redirects and no response bodies.

The report contains machine-readable `pass`/`warn`/`fail`/`blocked`/`skipped` status values, per-check duration, error codes and evidence. `blocked` is treated as a failing overall result for exit-code purposes because a required platform primitive could not be validated.

## Tests

```powershell
C:\Project\dotnet-sdk\dotnet.exe test desktop/Hub.Assistant.Preflight.Tests -c Release
```

The default test run covers the report schema contract, exit-code mapping, check ordering and sequential pipeline behavior. The real AppContainer/job/pipe canary is opt-in, following the repository's env-gated shim-test pattern:

```powershell
$env:HUB_RUN_PREFLIGHT_CANARY='1'
C:\Project\dotnet-sdk\dotnet.exe test desktop/Hub.Assistant.Preflight.Tests -c Release
Remove-Item Env:\HUB_RUN_PREFLIGHT_CANARY
```

`HUBIT_PREFLIGHT_EXE` may point at a specific apphost when the normal sibling-project layout is unavailable.

## Native-code attribution

The minimal Win32 interop and process-isolation flow in `Isolation/` are diagnostic-only reimplementations derived from the same repository's:

- `desktop/Hub.AgentIsolation/NativeMethods.cs`
- `desktop/Hub.AgentIsolation/AppContainerSession.cs`
- `desktop/Hub.AgentIsolation/AppContainerDirectorySecurity.cs`
- `desktop/Hub.AgentIsolation/AppContainerTokenVerifier.cs`
- `desktop/Hub.AgentIsolation/WindowsJobObject.cs`
- `desktop/Hub.AgentIsolation/IsolatedProcess.cs`
- `desktop/Hub.AgentIsolation/IsolatedProcessPipeSet.cs`

They are copied/adapted with attribution comments rather than referenced because the shared desktop projects are concurrently changing. This project intentionally implements only the preflight canary subset, not production feature parity.

## Explicit follow-up gaps

Recorded in every JSON report:

1. `payload-manifest.verification` — needs generated payload/artifact manifests.
2. `opencode.bun-shim-canary` — needs pinned OpenCode runtime artifact wiring; must not invoke an LLM.
3. `agenttools.mcp-stdio-canary` — needs packaged self-contained `Hub.AgentTools.exe`.
4. `webview2.hidden-instance-navigation` — needs STA/windowing and a real hidden WebView2 environment/navigation.
5. `policy.event-log-correlation` — needs timestamp-correlated AppLocker/CodeIntegrity event evidence; registry indicators remain non-authoritative.
