[CmdletBinding()]
param(
    [string]$UpstreamRoot = "",
    [string]$BunExe = "",
    [string]$PreviewOutputRoot = "",
    [switch]$SkipDependencyInstall,
    [switch]$KeepWorkspace
)

$ErrorActionPreference = "Stop"
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$guiRoot = $PSScriptRoot
$artifactRoot = Join-Path $repoRoot "artifacts\opencode-gui"
$runRoot = Join-Path $artifactRoot ("run-" + [DateTime]::UtcNow.ToString("yyyyMMddHHmmss") + "-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
$workspace = Join-Path $runRoot "upstream"
$distRoot = Join-Path $runRoot "dist"
$outputRoot = if ($PreviewOutputRoot) {
    $previewPath = [System.IO.Path]::GetFullPath($PreviewOutputRoot)
    if (Test-Path -LiteralPath $previewPath) { throw "Preview output must be a new directory: $previewPath" }
    $previewPath
} else {
    Join-Path $repoRoot "WEB-itinvent\frontend\public\opencode-gui"
}
$manifestPath = Join-Path $guiRoot "artifact-manifest.json"
. (Join-Path $guiRoot 'gui-integrity.ps1')
$manifestHash = (Get-FileHash -LiteralPath $manifestPath -Algorithm SHA256).Hash
$manifest = Get-Content $manifestPath -Raw | ConvertFrom-Json

function Get-Sha256Hex([string]$Path) {
    return (Get-FileHash -Algorithm SHA256 -Path $Path).Hash.ToUpperInvariant()
}

function Assert-ManifestFile([string]$RelativePath, [string]$ExpectedHash, [long]$ExpectedSize) {
    $path = Join-Path $guiRoot ($RelativePath -replace '/', '\')
    if (-not (Test-Path $path -PathType Leaf)) { throw "Missing build input: $path" }
    if ((Get-Item $path).Length -ne $ExpectedSize) { throw "Size mismatch for ${path}: expected $ExpectedSize" }
    $hash = Get-Sha256Hex $path
    if ($hash -ne $ExpectedHash.ToUpperInvariant()) { throw "SHA256 mismatch for ${path}: expected $ExpectedHash, got $hash" }
    return $path
}

function Reset-Directory([string]$Path, [switch]$NoRecreate) {
    if (Test-Path $Path) {
        # Bun's nested .bun dependency layout exceeds the legacy Remove-Item path limit on Windows.
        # Empty it with robocopy first, then remove the now-shallow directory normally.
        $emptyMirror = Join-Path $artifactRoot ("empty-" + [guid]::NewGuid().ToString("N"))
        New-Item -ItemType Directory -Force $emptyMirror | Out-Null
        & robocopy $emptyMirror $Path /MIR /NFL /NDL /NJH /NJS /NP | Out-Null
        Remove-Item -Recurse -Force $emptyMirror -ErrorAction SilentlyContinue
        Remove-Item -Recurse -Force $Path -ErrorAction SilentlyContinue
        if (Test-Path $Path) { throw "Could not reset directory: $Path" }
    }
    if (-not $NoRecreate) { New-Item -ItemType Directory -Force $Path | Out-Null }
}

if ([string]::IsNullOrWhiteSpace($UpstreamRoot)) {
    $UpstreamRoot = Join-Path $artifactRoot "opencode-upstream"
    if (-not (Test-Path (Join-Path $UpstreamRoot ".git"))) {
        if (Test-Path $UpstreamRoot) { Remove-Item -Recurse -Force $UpstreamRoot }
        git clone --filter=blob:none --config core.autocrlf=false $manifest.opencode.repository $UpstreamRoot | Out-Host
        if ($LASTEXITCODE -ne 0) { throw "git clone failed with exit code $LASTEXITCODE" }
    }
}
if (-not (Test-Path $UpstreamRoot -PathType Container)) { throw "OpenCode upstream checkout not found: $UpstreamRoot" }
$UpstreamRoot = (Resolve-Path $UpstreamRoot).Path
git -C $UpstreamRoot fetch --filter=blob:none origin $manifest.opencode.commit | Out-Host
if ($LASTEXITCODE -ne 0) { throw "git fetch failed with exit code $LASTEXITCODE" }
$head = (git -C $UpstreamRoot rev-parse HEAD).Trim()
if ($head -ne $manifest.opencode.commit) {
    git -C $UpstreamRoot checkout --detach $manifest.opencode.commit | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "git checkout failed with exit code $LASTEXITCODE" }
    $head = (git -C $UpstreamRoot rev-parse HEAD).Trim()
}
if ($head -ne $manifest.opencode.commit) {
    throw "OpenCode commit mismatch: expected $($manifest.opencode.commit), got $head"
}

foreach ($patchInfo in $manifest.patches) {
    [void](Assert-ManifestFile $patchInfo.path $patchInfo.sha256 ([long]$patchInfo.sizeBytes))
}

New-Item -ItemType Directory -Force $workspace | Out-Null
New-Item -ItemType Directory -Force $distRoot | Out-Null

$archivePath = Join-Path $artifactRoot "opencode-$($manifest.opencode.commit).tar"
if (Test-Path $archivePath) { Remove-Item -Force $archivePath }
git -C $UpstreamRoot archive --format=tar --output=$archivePath $manifest.opencode.commit | Out-Host
if ($LASTEXITCODE -ne 0) { throw "git archive failed with exit code $LASTEXITCODE" }
tar -xf $archivePath -C $workspace
if ($LASTEXITCODE -ne 0) { throw "tar extraction failed with exit code $LASTEXITCODE" }
Remove-Item -Force $archivePath

# The artifact workspace is a throwaway copy. Initializing git metadata there lets `git apply` validate and apply
# the reviewed upstream patch without ever modifying the read-only upstream checkout.
git -C $workspace init | Out-Null
if ($LASTEXITCODE -ne 0) { throw "git init failed in artifact workspace" }

foreach ($patchInfo in $manifest.patches) {
    $patch = Join-Path $guiRoot ($patchInfo.path -replace '/', '\')
    git -C $workspace apply --check $patch | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "Patch does not apply cleanly: $patch" }
    git -C $workspace apply $patch | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "Patch application failed: $patch" }
}

$overlay = Join-Path $guiRoot ($manifest.packageOverlay -replace '/', '\')
if (-not (Test-Path $overlay -PathType Container)) { throw "Missing package overlay: $overlay" }
$overlayHash = Get-OpenCodeGuiTreeHash $overlay
Copy-Item (Join-Path $overlay "*") $workspace -Recurse -Force

foreach ($relative in @($manifest.build.htmlEntry, $manifest.build.appEntry, $manifest.build.viteConfig)) {
    $path = Join-Path $workspace ($relative -replace '/', '\')
    if (-not (Test-Path $path -PathType Leaf)) { throw "Overlay did not provide $relative" }
}

if ([string]::IsNullOrWhiteSpace($BunExe) -or -not (Test-Path $BunExe -PathType Leaf)) {
    $downloadDir = Join-Path $artifactRoot "downloads"
    $zipPath = Join-Path $downloadDir "bun-windows-x64-$($manifest.bun.version).zip"
    $bunRoot = Join-Path $artifactRoot "bun-$($manifest.bun.version)"
    New-Item -ItemType Directory -Force $downloadDir | Out-Null
    if (-not (Test-Path $zipPath -PathType Leaf)) { Invoke-WebRequest -Uri $manifest.bun.downloadUrl -OutFile $zipPath }
    if ((Get-Sha256Hex $zipPath) -ne $manifest.bun.archiveSha256) { throw "Unexpected Bun archive SHA256: $zipPath" }
    if (Test-Path $bunRoot) { Remove-Item -Recurse -Force $bunRoot }
    Expand-Archive -Path $zipPath -DestinationPath $bunRoot
    $BunExe = Join-Path $bunRoot "bun-windows-x64\bun.exe"
}
if ((Get-Item $BunExe).Length -ne [long]$manifest.bun.executableSizeBytes) { throw "Unexpected bun.exe size: $BunExe" }
if ((Get-Sha256Hex $BunExe) -ne $manifest.bun.executableSha256.ToUpperInvariant()) { throw "Unexpected bun.exe SHA256: $BunExe" }
$bunVersion = (& $BunExe --version).Trim()
if ($bunVersion -ne $manifest.bun.version) { throw "Bun version mismatch: expected $($manifest.bun.version), got $bunVersion" }

if (-not $SkipDependencyInstall) {
    Push-Location $workspace
    try {
        & $BunExe install --frozen-lockfile --ignore-scripts | Out-Host
        if ($LASTEXITCODE -ne 0) { throw "bun install failed with exit code $LASTEXITCODE" }
    }
    finally { Pop-Location }
}

$appRoot = Join-Path $workspace "packages\app"
$viteBin = Join-Path $appRoot "node_modules\vite\bin\vite.js"
if (-not (Test-Path $viteBin -PathType Leaf)) { throw "Vite binary not found: $viteBin" }

Push-Location $appRoot
try {
    & $BunExe $viteBin build --config vite.hub.config.ts --base=$($manifest.build.base) --outDir $distRoot --emptyOutDir | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "OpenCode GUI vite build failed with exit code $LASTEXITCODE" }
}
finally { Pop-Location }

if (-not (Test-Path (Join-Path $distRoot "hub.html") -PathType Leaf)) { throw "Build did not emit hub.html in $distRoot" }
if (Test-Path (Join-Path $distRoot "sw.js") -PathType Leaf) { throw "Build unexpectedly emitted a service worker" }

if ($PreviewOutputRoot) {
    New-Item -ItemType Directory -Path $outputRoot -ErrorAction Stop | Out-Null
} else {
    Reset-Directory $outputRoot
}
Copy-Item (Join-Path $distRoot "*") $outputRoot -Recurse -Force
Rename-Item (Join-Path $outputRoot "hub.html") "index.html"

$webConfig = @'
<?xml version="1.0" encoding="utf-8"?>
<configuration>
  <system.webServer>
    <httpProtocol>
      <customHeaders>
        <remove name="Access-Control-Allow-Origin" />
        <add name="Access-Control-Allow-Origin" value="*" />
        <remove name="Cross-Origin-Resource-Policy" />
        <add name="Cross-Origin-Resource-Policy" value="cross-origin" />
      </customHeaders>
    </httpProtocol>
  </system.webServer>
</configuration>
'@
$webConfig | Set-Content (Join-Path $outputRoot "web.config") -Encoding UTF8

$provenance = [ordered]@{
    schemaVersion = 2
    manifestSha256 = $manifestHash
    overlaySha256 = $overlayHash
    outputSha256 = Get-OpenCodeGuiTreeHash $outputRoot
    generatedUtc = [DateTime]::UtcNow.ToString("o")
    upstreamCommit = $head
    bunVersion = $bunVersion
    artifactRoot = $artifactRoot
    outputRoot = $outputRoot
    base = $manifest.build.base
    patches = @($manifest.patches)
    serviceWorker = $false
    mockBackend = $false
}
$receipt = if ($PreviewOutputRoot) { "$(Split-Path $runRoot -Leaf)-provenance.json" } else { 'provenance.json' }
$provenance | ConvertTo-Json -Depth 8 | Set-Content (Join-Path $artifactRoot $receipt) -Encoding UTF8

# The upstream/node_modules workspace is a multi-GB throwaway build input. Keep it
# only for explicit diagnostics; successful reproducible builds must not accumulate
# one workspace per run on the system drive.
if (-not $KeepWorkspace) {
    Reset-Directory $workspace -NoRecreate
    Reset-Directory $distRoot -NoRecreate
    Remove-Item -LiteralPath $runRoot -Force -ErrorAction SilentlyContinue
}

Write-Host "OpenCode GUI prototype is ready in $outputRoot"
