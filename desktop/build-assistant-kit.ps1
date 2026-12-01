#Requires -Version 5.1
<#
.SYNOPSIS
    Unified reproducible build of the complete HUB Assistant kit.

.DESCRIPTION
    Builds and publishes the full compatible kit in one pass:
      1. OpenCode runtime (bun, pipe-shim.js, pty metadata) via build-opencode-shim.ps1
      2. Hub.AgentTools document-MCP payload (inside the shim build)
      3. OpenCode GUI static artifact via build-opencode-gui.ps1
      4. Desktop shell, compiled with the kit identifier embedded

    The kit identifier ties the binary and the artifacts together: it is stamped into
    OpenCodeKitIdentity.cs before the desktop compile (and restored afterwards), and into
    the kit object of the artifact manifest. At runtime the artifact provider refuses
    mismatched or unstamped combinations, so a partial or stale publish can never run
    silently. Never publish individual files in arbitrary order: publish the artifact
    roots produced by a single orchestrator run as one unit.
#>
[CmdletBinding()]
param(
    [string]$DotnetExe = "C:\Project\HUB-IT-main\tools\dotnet-sdk-8\dotnet.exe",
    [ValidateSet("PerfBench", "Release")]
    [string]$Configuration = "PerfBench",
    [switch]$SkipShim,
    [switch]$SkipGui,
    [switch]$SkipDesktop,
    [switch]$AllowDirty
)

# Windows PowerShell 5.1 turns native-command stderr (git fetch progress, dotnet warnings) into
# terminating error records under ErrorActionPreference=Stop even when redirected, which kills
# the child builds mid-flight. Re-invoke under pwsh 7 where that behavior is fixed.
if ($PSVersionTable.PSVersion.Major -lt 7) {
    $pwshExe = (Get-Command pwsh -ErrorAction SilentlyContinue).Source
    if (-not $pwshExe) { throw "This build requires PowerShell 7 (pwsh); Windows PowerShell 5.1 cannot survive native stderr in child builds." }
    & $pwshExe -NoProfile -ExecutionPolicy Bypass -File $PSCommandPath @PSBoundParameters
    exit $LASTEXITCODE
}

$ErrorActionPreference = "Stop"
$desktopRoot = $PSScriptRoot
$repoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..")).Path
$shimScript = Join-Path $desktopRoot "opencode-shim\build-opencode-shim.ps1"
$guiScript = Join-Path $desktopRoot "opencode-gui\build-opencode-gui.ps1"
$manifestPath = Join-Path $desktopRoot "opencode-shim\artifact-manifest.json"
$identityPath = Join-Path $desktopRoot "Hub.Desktop\OpenCode\OpenCodeKitIdentity.cs"
$artifactRoot = Join-Path $repoRoot "artifacts\opencode"
$desktopProject = Join-Path $desktopRoot "Hub.Desktop\Hub.Desktop.csproj"

# Child builds must run in a shell that survives native-command stderr: Windows PowerShell 5.1
# turns it into terminating error records under ErrorActionPreference=Stop even with 2>$null,
# while pwsh 7 does not. The original scripts were written and verified under pwsh.
$shellExe = (Get-Command pwsh -ErrorAction SilentlyContinue).Source
if (-not $shellExe) { $shellExe = (Get-Command powershell -ErrorAction SilentlyContinue).Source }
Write-Host "Shell for child builds: $shellExe"

if (-not (Test-Path -LiteralPath $DotnetExe -PathType Leaf)) { throw "dotnet SDK executable not found: $DotnetExe" }
if (-not (Test-Path -LiteralPath $shimScript -PathType Leaf)) { throw "Shim build script not found: $shimScript" }
if (-not (Test-Path -LiteralPath $guiScript -PathType Leaf)) { throw "GUI build script not found: $guiScript" }
if (-not (Test-Path -LiteralPath $identityPath -PathType Leaf)) { throw "Kit identity source not found: $identityPath" }

$hubitSha = (git -C $repoRoot rev-parse HEAD).Trim()
if ($LASTEXITCODE -ne 0 -or $hubitSha -notmatch '^[0-9a-f]{40}$') { throw "Could not resolve the HUB-IT HEAD commit" }
$dirty = [bool](git -C $repoRoot status --porcelain | Where-Object { $_ -notmatch '^\?\? artifacts/' })
if ($dirty -and -not $AllowDirty) {
    throw "The working tree is dirty. Commit or stash first, or pass -AllowDirty for a development kit (the dirty flag is recorded in provenance)."
}

$kitId = "kit-" + [DateTime]::UtcNow.ToString("yyyyMMdd-HHmmss") + "-" + $hubitSha.Substring(0, 8)
Write-Host "Build kit: $kitId (HUB-IT $hubitSha, configuration $Configuration)"

if (-not $SkipShim) {
    Write-Host "==> Building OpenCode runtime (bun, pipe-shim, Hub.AgentTools)"
    & $shellExe -NoProfile -ExecutionPolicy Bypass -File $shimScript -DotnetExe $DotnetExe | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "Shim runtime build failed with exit code $LASTEXITCODE" }
}

if (-not $SkipGui) {
    Write-Host "==> Building OpenCode GUI artifact"
    & $shellExe -NoProfile -ExecutionPolicy Bypass -File $guiScript | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "GUI build failed with exit code $LASTEXITCODE" }
}

# Stamp the kit object into the artifact manifest. The shim build only rewrites runtimeFiles
# entries, so this survives subsequent incremental shim rebuilds within the same kit iteration.
Write-Host "==> Stamping kit metadata into the artifact manifest"
$manifestJson = [System.IO.File]::ReadAllText($manifestPath)
$manifest = $manifestJson | ConvertFrom-Json
$kitObject = [ordered]@{
    kitId = $kitId
    hubitSha = $hubitSha
    generatedUtc = [DateTime]::UtcNow.ToString("o")
    protocols = [ordered]@{ frame = 1; pipe = 2 }
    dependencies = [ordered]@{
        bun = [string]$manifest.bun.version
        dotnet = "8.0"
        opencode = [string]$manifest.opencode.version
    }
}
if ($manifest.PSObject.Properties.Name -contains 'kit') {
    $manifest.kit = $kitObject
} else {
    $manifest | Add-Member -NotePropertyName kit -NotePropertyValue $kitObject
}
# Preserve the committed field order: kit before runtimeFiles.
$ordered = [ordered]@{}
foreach ($key in @('schemaVersion', 'artifactSet', 'platform', 'opencode', 'bun', 'patches', 'pty', 'build', 'kit', 'runtimeFiles')) {
    if ($manifest.PSObject.Properties.Name -contains $key) { $ordered[$key] = $manifest.$key }
}
foreach ($prop in $manifest.PSObject.Properties) {
    if (-not $ordered.Contains($prop.Name)) { $ordered[$prop.Name] = $prop.Value }
}
$orderedJson = ($ordered | ConvertTo-Json -Depth 8).Replace("`r`n", "`n")
[System.IO.File]::WriteAllText($manifestPath, $orderedJson + "`n", [System.Text.UTF8Encoding]::new($false))

$originalIdentity = [System.IO.File]::ReadAllBytes($identityPath)
$stamped = $false
try {
    if (-not $SkipDesktop) {
        Write-Host "==> Stamping OpenCodeKitIdentity with $kitId"
        $identitySource = [System.IO.File]::ReadAllText($identityPath)
        $stampedSource = [regex]::Replace(
            $identitySource,
            'public const string ExpectedKitId = "[^"]*";',
            'public const string ExpectedKitId = "' + $kitId + '";')
        if ($stampedSource -notmatch [regex]::Escape('"' + $kitId + '"')) { throw "Kit identity stamping did not take effect" }
        [System.IO.File]::WriteAllText($identityPath, $stampedSource, [System.Text.UTF8Encoding]::new($false))
        $stamped = $true

        Write-Host "==> Building HUB Desktop ($Configuration)"
        & $DotnetExe build $desktopProject --configuration $Configuration --nologo | Out-Host
        if ($LASTEXITCODE -ne 0) { throw "Desktop build failed with exit code $LASTEXITCODE" }
    }
}
finally {
    if ($stamped) {
        # The committed source keeps the unstamped development default; the kit id lives in the
        # compiled binary and in the artifact manifest, not in the git tree.
        [System.IO.File]::WriteAllBytes($identityPath, $originalIdentity)
    }
}

if (-not $SkipDesktop) {
    Write-Host "==> Verifying the kit binding in the compiled binary"
    $desktopDll = Join-Path $desktopRoot "Hub.Desktop\bin\$Configuration\net8.0-windows10.0.17763.0\win-x64\Hub.Desktop.dll"
    if (-not (Test-Path -LiteralPath $desktopDll -PathType Leaf)) {
        $desktopDll = Join-Path $desktopRoot "Hub.Desktop\bin\$Configuration\net8.0-windows\win-x64\Hub.Desktop.dll"
    }
    if (-not (Test-Path -LiteralPath $desktopDll -PathType Leaf)) { throw "Compiled desktop binary not found under bin\$Configuration" }
    # .NET string literals live in the #US metadata heap as UTF-16LE; blob alignment is not
    # guaranteed even, so probe both alignments through a managed conversion.
    $binaryBytes = [System.IO.File]::ReadAllBytes($desktopDll)
    $found = $false
    foreach ($start in 0, 1) {
        $length = $binaryBytes.Length - $start
        if ($length % 2 -eq 1) { $length-- }
        $asText = [System.Text.Encoding]::Unicode.GetString($binaryBytes, $start, $length)
        if ($asText.Contains($kitId)) { $found = $true; break }
    }
    if (-not $found) { throw "The compiled desktop binary does not carry the kit id $kitId - the stamp did not reach the binary" }
    Write-Host "    verified: $desktopDll carries $kitId"
}

$provenance = [ordered]@{
    schemaVersion = 1
    kitId = $kitId
    generatedUtc = [DateTime]::UtcNow.ToString("o")
    hubitSha = $hubitSha
    treeDirtyAtBuildStart = $dirty
    configuration = $Configuration
    components = [ordered]@{
        shimRuntime = -not $SkipShim
        gui = -not $SkipGui
        desktop = -not $SkipDesktop
        agentTools = -not $SkipShim
        documentLibraries = "ClosedXML/OpenXml/PdfPig inside Hub.AgentTools.exe"
        ocr = $false
    }
    publishUnits = @(
        "artifacts/opencode/runtime",
        "WEB-itinvent/frontend/public/opencode-gui",
        "desktop/Hub.Desktop/bin/$Configuration"
    )
}
$provenanceJson = ($provenance | ConvertTo-Json -Depth 8).Replace("`r`n", "`n")
[System.IO.File]::WriteAllText((Join-Path $artifactRoot "kit-provenance.json"), $provenanceJson + "`n", [System.Text.UTF8Encoding]::new($false))
Write-Host ""
Write-Host "Kit $kitId is ready. Publish the artifact roots listed in kit-provenance.json as one unit."
