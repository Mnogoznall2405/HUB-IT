[CmdletBinding()]
param(
    [string]$UpstreamRoot = "",
    [switch]$SkipDependencyInstall,
    [switch]$AllowDependencyScripts
)

$ErrorActionPreference = "Stop"
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$shimRoot = $PSScriptRoot
$artifactRoot = Join-Path $repoRoot "artifacts\opencode"
$buildRoot = Join-Path $artifactRoot "build"
$runtimeRoot = Join-Path $artifactRoot "runtime"
$manifestPath = Join-Path $shimRoot "artifact-manifest.json"
$manifest = Get-Content $manifestPath -Raw | ConvertFrom-Json

function Get-Sha256Hex([string]$Path) {
    return (Get-FileHash -Algorithm SHA256 -Path $Path).Hash.ToUpperInvariant()
}

function Assert-RuntimeFile([string]$RelativePath, [string]$ExpectedHash, [long]$ExpectedSize) {
    $path = Join-Path $runtimeRoot ($RelativePath -replace '/', '\')
    if (-not (Test-Path $path -PathType Leaf)) { throw "Missing runtime file: $path" }
    if ((Get-Item $path).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Runtime file must not be a reparse point: $path" }
    $size = (Get-Item $path).Length
    if ($size -ne $ExpectedSize) { throw "Size mismatch for ${path}: expected $ExpectedSize, got $size" }
    $hash = Get-Sha256Hex $path
    if ($hash -ne $ExpectedHash.ToUpperInvariant()) { throw "SHA256 mismatch for ${path}: expected $ExpectedHash, got $hash" }
}

New-Item -ItemType Directory -Force $buildRoot,$runtimeRoot | Out-Null

if ([string]::IsNullOrWhiteSpace($UpstreamRoot)) {
    $UpstreamRoot = Join-Path $buildRoot "opencode-upstream"
    if (-not (Test-Path (Join-Path $UpstreamRoot ".git"))) {
        if (Test-Path $UpstreamRoot) { Remove-Item -Recurse -Force $UpstreamRoot }
        git clone --filter=blob:none --config core.autocrlf=false $manifest.opencode.repository $UpstreamRoot | Out-Host
    }
}
$UpstreamRoot = (Resolve-Path $UpstreamRoot).Path

git -C $UpstreamRoot fetch --filter=blob:none origin $manifest.opencode.commit | Out-Host
$head = (git -C $UpstreamRoot rev-parse HEAD).Trim()
if ($head -ne $manifest.opencode.commit) {
    git -C $UpstreamRoot checkout --detach $manifest.opencode.commit | Out-Host
    $head = (git -C $UpstreamRoot rev-parse HEAD).Trim()
}
if ($head -ne $manifest.opencode.commit) { throw "OpenCode commit mismatch: expected $($manifest.opencode.commit), got $head" }

foreach ($patchInfo in $manifest.patches) {
    $patch = Join-Path $shimRoot $patchInfo.path
    $hash = Get-Sha256Hex $patch
    if ($hash -ne $patchInfo.sha256) { throw "Patch hash mismatch for $($patchInfo.path): expected $($patchInfo.sha256), got $hash" }
    $target = Join-Path $UpstreamRoot $patchInfo.appliesTo
    if (Test-Path $target) {
        git -C $UpstreamRoot apply --reverse --check $patch 2>$null | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Patch target already exists but does not match the reviewed patch: $target" }
    }
    else {
        git -C $UpstreamRoot apply --check $patch | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Patch does not apply cleanly: $patch" }
        git -C $UpstreamRoot apply $patch | Out-Host
    }
}

$bunRoot = Join-Path $buildRoot "bun-$($manifest.bun.version)"
$bunExe = Join-Path $bunRoot "bun-windows-x64\bun.exe"
if (-not (Test-Path $bunExe -PathType Leaf)) {
    $downloadDir = Join-Path $artifactRoot "downloads"
    $zipPath = Join-Path $downloadDir "bun-windows-x64.zip"
    New-Item -ItemType Directory -Force $downloadDir | Out-Null
    if (-not (Test-Path $zipPath -PathType Leaf)) { Invoke-WebRequest -Uri $manifest.bun.downloadUrl -OutFile $zipPath }
    if (Test-Path $bunRoot) { Remove-Item -Recurse -Force $bunRoot }
    Expand-Archive -Path $zipPath -DestinationPath $bunRoot
}
if ((Get-Item $bunExe).Length -ne [long]$manifest.bun.executableSizeBytes) { throw "Unexpected bun.exe size" }
if ((Get-Sha256Hex $bunExe) -ne $manifest.bun.executableSha256) { throw "Unexpected bun.exe SHA256" }
$bunVersion = (& $bunExe --version).Trim()
if ($bunVersion -ne $manifest.bun.version) { throw "Bun version mismatch: expected $($manifest.bun.version), got $bunVersion" }

if (-not $SkipDependencyInstall) {
    Push-Location $UpstreamRoot
    try {
        if ($AllowDependencyScripts) { & $bunExe install --frozen-lockfile | Out-Host }
        else { & $bunExe install --frozen-lockfile --ignore-scripts | Out-Host }
        if ($LASTEXITCODE -ne 0) { throw "bun install failed with exit code $LASTEXITCODE" }
    }
    finally { Pop-Location }
}

New-Item -ItemType Directory -Force $runtimeRoot | Out-Null
& $bunExe (Join-Path $shimRoot "tools\build-pipe-shim.ts") $UpstreamRoot $runtimeRoot | Out-Host
if ($LASTEXITCODE -ne 0) { throw "pipe shim build failed with exit code $LASTEXITCODE" }

$ptyCandidates = @(
    (Join-Path $UpstreamRoot "node_modules\.bun\node_modules\@opencode\pty-win32-x64"),
    (Join-Path $UpstreamRoot "node_modules\@opencode\pty-win32-x64")
)
$ptySource = $ptyCandidates | Where-Object { Test-Path $_ -PathType Container } | Select-Object -First 1
if (-not $ptySource) { throw "Could not locate @opencode/pty-win32-x64" }
$ptyParent = Join-Path $runtimeRoot "node_modules\@opencode"
New-Item -ItemType Directory -Force $ptyParent | Out-Null
Copy-Item $ptySource $ptyParent -Recurse -Force

foreach ($file in $manifest.runtimeFiles) {
    Assert-RuntimeFile $file.path $file.sha256 ([long]$file.sizeBytes)
}

$provenance = [ordered]@{
    schemaVersion = 1
    generatedUtc = [DateTime]::UtcNow.ToString("o")
    upstreamCommit = $head
    bunVersion = $bunVersion
    artifactRoot = $artifactRoot
    runtimeFiles = @($manifest.runtimeFiles)
}
$provenance | ConvertTo-Json -Depth 8 | Set-Content (Join-Path $artifactRoot "provenance.json") -Encoding UTF8
Write-Host "OpenCode shim runtime is ready in $runtimeRoot"
