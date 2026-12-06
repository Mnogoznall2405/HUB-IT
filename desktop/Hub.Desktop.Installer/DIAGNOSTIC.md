# HUB Assistant Diagnostic installer

The diagnostic flavor is a side-by-side MSI/Setup variant of the normal desktop payload. It is built from the same WiX authoring with `-InstallerFlavor Diagnostic`; there are no forked `.wxs` files.

## Installed layout

```text
C:\Program Files\HUB-IT\HUB Assistant Diagnostic\
  HUB.Desktop.exe and the self-contained desktop shell files
  opencode\artifact-manifest.json
  opencode\runtime\bun.exe
  opencode\runtime\pipe-shim.js
  opencode\runtime\photon_rs_bg-bq08arze.wasm
  opencode\runtime\node_modules\@opencode\pty-win32-x64\package.json
  opencode\runtime\agent-tools\Hub.AgentTools.exe
  diagnostics\HUBIT.Assistant.Preflight.exe and its self-contained files
  manifests\payload-manifest.json
  manifests\payload-manifest.json.sha256
```

`payload-manifest.json` inventories every regular file in the publish payload except the self-referential manifest and its sidecar. Each entry carries path, size, lower-hex SHA-256, file/product version where present, source artifact id/version/revision, and Authenticode status/signer fields.

## Flavor differences

- Product name: `HUB Assistant Diagnostic`
- MSI upgrade code: `D192F4DD-0F7A-431D-891E-EAD0B3294493`
- Burn upgrade code: `DA1F03CC-7F1A-4AB8-8CA5-A8D0AF2AEE50`
- Shortcut AppUserModelID: `HUBIT.Assistant.Diagnostic`
- Install folder: `C:\Program Files\HUB-IT\HUB Assistant Diagnostic`
- Installer registry state: `HKLM\Software\HUB-IT\AssistantDiagnostic`
- `HUB.Desktop.UpdateRunner.exe` is omitted
- Explorer taskbar-pinning policy keys and `taskbar-layout.xml` are not installed
- The `hubit:` protocol registration is not installed by the diagnostic MSI
- The diagnostic MSI writes the existing HUB policy values `UpdatesEnabled=0` and `AutostartMode=2` (`ForcedOff`)

**Policy isolation limitation:** the current application reads `HKLM\Software\Policies\HUB-IT\Desktop` as a machine-wide key. Those two policy values therefore also affect a production HUB Desktop installation on the same station while the diagnostic MSI is installed, and overwrite/removal semantics apply to the values owned by the diagnostic MSI. Use controlled diagnostic stations only. Per-flavor policy identity, process AppUserModelID and `%LOCALAPPDATA%\HUB-IT\AssistantDiag` require the compile-time Diagnostic split from design item D-14 and are not implemented by installer authoring alone.

## Build

Prerequisites on the build machine:

1. Windows x64.
2. .NET 8 SDK. This repository accepts `tools\dotnet-sdk-8\dotnet.exe`, then `C:\Project\dotnet-sdk\dotnet.exe`, then `dotnet` on `PATH`.
3. NuGet access or a populated cache for `WixToolset.Sdk/5.0.2` and desktop dependencies.
4. The pinned OpenCode runtime already reproduced in `artifacts\opencode\runtime` and matching `desktop\opencode-shim\artifact-manifest.json`:

   ```powershell
   powershell -ExecutionPolicy Bypass -File desktop\opencode-shim\build-opencode-shim.ps1 `
     -DotnetExe C:\Project\dotnet-sdk\dotnet.exe
   ```

Diagnostic MSI only (no Microsoft prerequisite downloads and no Burn setup):

```powershell
powershell -ExecutionPolicy Bypass -File scripts\desktop\build-installer.ps1 `
  -InstallerFlavor Diagnostic -SkipBundle
```

Diagnostic MSI plus offline Burn setup:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\desktop\build-installer.ps1 `
  -InstallerFlavor Diagnostic
```

Use `-NoRestore` only after a normal restore has already been completed for the exact source tree.

Outputs are written to:

```text
desktop\Hub.Desktop\bin\Release\net8.0-windows10.0.17763.0\win-x64\package\
  HUB-Assistant-Diagnostic-<version>-win-x64.msi
  HUB-Assistant-Diagnostic-<version>-win-x64.msi.sha256
  HUB-Assistant-Diagnostic-Setup-<version>-win-x64.exe      (unless -SkipBundle)
  HUB-Assistant-Diagnostic-Setup-<version>-win-x64.exe.sha256
  HUB-Assistant-Diagnostic-<version>-win-x64.zip
  HUB-Assistant-Diagnostic-<version>-win-x64.zip.sha256
```

## Verification and signing handoff

Before signing, inspect the MSI metadata and payload:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\desktop\inspect-msi.ps1 `
  -Path desktop\Hub.Desktop\bin\Release\net8.0-windows10.0.17763.0\win-x64\package\HUB-Assistant-Diagnostic-<version>-win-x64.msi
```

Expected metadata: product `HUB Assistant Diagnostic`, upgrade code `{D192F4DD-0F7A-431D-891E-EAD0B3294493}`, payload files `artifact-manifest.json`, `bun.exe`, `pipe-shim.js`, `Hub.AgentTools.exe`, `HUBIT.Assistant.Preflight.exe`, `payload-manifest.json` and `payload-manifest.json.sha256`.

Authenticode signing is intentionally not performed by these scripts. After the owner-approved certificate/process exists, sign at minimum:

1. first-party EXE/DLL files in the publish trees before packaging, especially `HUB.Desktop.exe` and `HUBIT.Assistant.Preflight.exe`;
2. the generated MSI;
3. the Burn setup EXE after the MSI is embedded (signing order/tooling must follow the WiX Burn signing guidance);
4. redistribute `manifests\payload-manifest.json` regenerated or validated after any file-level signing because file bytes and hashes change when Authenticode signatures are embedded.

Do not sign with ad-hoc certificates for sanctioned corporate stations; the diagnostic result must reflect the approved production-signing trust chain.
