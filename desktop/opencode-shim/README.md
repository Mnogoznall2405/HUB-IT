# OpenCode pipe-shim artifacts

This directory contains the small, reviewable inputs for the OpenCode isolation runtime. Large binaries and generated files are **not committed**.

## Trust inputs

- `artifact-manifest.json` — pinned OpenCode/Bun/PTY versions, upstream commit, patch hashes and exact runtime file hashes.
- `upstream-patches/v2.4.5/` — reviewed shim patch chain (pipe protocol, restricted
  spawner, and document transfer). The manifest is the build's source of patch order and hashes.
- `ripgrep-pin.json` — verified Windows Ripgrep 15.1.0 archive and executable pins.
- `tools/build-pipe-shim.ts` — deterministic Bun bundle build. It uses the upstream-required NodeWS workaround, minifies the bundle and replaces machine-specific build-root strings with an unavailable placeholder. The shim boots OpenCode with no local execution plane, so those package-manager paths must not be runtime dependencies.
- `build-opencode-shim.ps1` — Windows bootstrap/rebuild script.

OpenCode itself is upstream `v2.4.5`. The `v2.4.2` patch directory records the origin of the patch series. The number `2` in the pipe Ready frame is the HUB-IT pipe protocol version, not the OpenCode version.

## Generated runtime layout

The default artifact root is outside git at `<repo>/artifacts/opencode` (already ignored by `/artifacts/`):

```text
artifacts/opencode/
  runtime/
    bun.exe
    pipe-shim.js
    photon_rs_bg-bq08arze.wasm
    node_modules/@opencode/pty-win32-x64/package.json   # metadata only; no PTY executable
    agent-tools/Hub.AgentTools.exe
    agent-tools/rg.exe
  build/       # transient upstream/dependency cache
  downloads/   # public download cache
  provenance.json
```

`provenance.json` is diagnostic evidence only. The trust anchor is the committed `artifact-manifest.json`; tests validate file sizes and SHA256 hashes against it and reject reparse points.

## Build

On Windows with git and network access:

```powershell
powershell -ExecutionPolicy Bypass -File desktop\opencode-shim\build-opencode-shim.ps1
```

The script validates the upstream Git root and exact commit, verifies and applies
the patch chain, provisions pinned Bun and Ripgrep, installs dependencies with
`--frozen-lockfile --ignore-scripts`, builds the bundle, and validates the full
runtime tree against the manifest. The native `opencode-pty.exe` is deliberately
withheld. The restricted spawner permits only the pinned local document worker
and Ripgrep, not a general shell or PTY. Validation rejects unlisted
files/directories and reparse points along runtime path components.

Use `-AllowDependencyScripts` only after a separate dependency/security review demonstrates that lifecycle scripts are required. Use `-UpstreamRoot` for a local clean diagnostic checkout; the script refuses to overwrite an existing shim file that does not match the reviewed patch.

## Opt-in tests

```powershell
$env:HUB_RUN_OPENCODE_SHIM_TESTS='1'
dotnet test desktop/Hub.Desktop.Tests/Hub.Desktop.Tests.csproj -c Release --filter FullyQualifiedName~OpenCodePipeBrokerProcessTests
```

`HUB_OPENCODE_ARTIFACT_ROOT` may point to an alternate outer artifact root containing `runtime/`; relative values resolve from the repository root. The legacy per-file `HUB_TEST_BUN`, `HUB_TEST_PIPE_SHIM` and `HUB_TEST_PTY_PACKAGE` overrides are intentionally not part of the supported contract.

The generated bundle was verified byte-identical for two output directories and for upstream reached through a junction alias. It contains no embedded `opencode-upstream`, repository or artifact-root paths. Example strings such as `C:/Projects/...` inside upstream help text are unrelated literals.
