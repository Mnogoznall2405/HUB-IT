[CmdletBinding()]
param(
    [string]$UpstreamRoot = "",
    [string]$BunExe = "",
    [switch]$SkipDependencyInstall,
    [switch]$PrepareOnly
)

$ErrorActionPreference = "Stop"
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$guiRoot = $PSScriptRoot
$artifactRoot = Join-Path $repoRoot "artifacts\hub-assistant-gui-v3"
$runRoot = Join-Path $artifactRoot ("run-" + [DateTime]::UtcNow.ToString("yyyyMMddHHmmss") + "-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
$workspace = Join-Path $runRoot "upstream"
$distRoot = Join-Path $runRoot "dist"
$manifestPath = Join-Path $guiRoot "artifact-manifest.json"
$manifest = Get-Content $manifestPath -Raw | ConvertFrom-Json

function Get-Sha256Hex([string]$Path) { (Get-FileHash -Algorithm SHA256 -Path $Path).Hash.ToUpperInvariant() }
function Assert-ManifestFile([string]$RelativePath, [string]$ExpectedHash, [long]$ExpectedSize) {
    $path = Join-Path $guiRoot ($RelativePath -replace '/', '\')
    if (-not (Test-Path $path -PathType Leaf)) { throw "Missing build input: $path" }
    if ((Get-Item $path).Length -ne $ExpectedSize) { throw "Size mismatch for ${path}: expected $ExpectedSize" }
    $hash = Get-Sha256Hex $path
    # LF bytes are significant: patches are hashed byte-for-byte before git apply.
    if ($hash -ne $ExpectedHash.ToUpperInvariant()) { throw "SHA256 mismatch for ${path}: expected $ExpectedHash, got $hash" }
    return $path
}

if ([string]::IsNullOrWhiteSpace($UpstreamRoot)) { $UpstreamRoot = "C:\Project\opencode-upstream" }
if (-not (Test-Path (Join-Path $UpstreamRoot ".git"))) { throw "Pinned OpenCode upstream checkout not found: $UpstreamRoot" }
$UpstreamRoot = (Resolve-Path $UpstreamRoot).Path
$head = (git -C $UpstreamRoot rev-parse HEAD).Trim()
if ($head -ne $manifest.opencode.commit) { throw "OpenCode commit mismatch: expected $($manifest.opencode.commit), got $head" }

foreach ($patchInfo in $manifest.patches) { [void](Assert-ManifestFile $patchInfo.path $patchInfo.sha256 ([long]$patchInfo.sizeBytes)) }
New-Item -ItemType Directory -Force $workspace, $distRoot | Out-Null

$archivePath = Join-Path $runRoot "opencode.tar"
git -C $UpstreamRoot archive --format=tar --output=$archivePath $manifest.opencode.commit | Out-Host
if ($LASTEXITCODE -ne 0) { throw "git archive failed" }
tar -xf $archivePath -C $workspace
if ($LASTEXITCODE -ne 0) { throw "tar extraction failed" }
Remove-Item -Force $archivePath
git -C $workspace init | Out-Null

foreach ($patchInfo in $manifest.patches) {
    $patch = Join-Path $guiRoot ($patchInfo.path -replace '/', '\')
    git -C $workspace apply --check $patch | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "Patch does not apply cleanly: $patch" }
    git -C $workspace apply $patch | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "Patch application failed: $patch" }
}

$overlay = Join-Path $guiRoot ($manifest.packageOverlay -replace '/', '\')
Copy-Item (Join-Path $overlay "*") $workspace -Recurse -Force
foreach ($relative in @($manifest.build.htmlEntry, $manifest.build.appEntry, $manifest.build.viteConfig)) {
    if (-not (Test-Path (Join-Path $workspace ($relative -replace '/', '\')) -PathType Leaf)) { throw "Overlay did not provide $relative" }
}

if ($PrepareOnly) { Write-Host "Prepared minimal HUB Assistant GUI tree in $workspace"; exit 0 }

if ([string]::IsNullOrWhiteSpace($BunExe) -or -not (Test-Path $BunExe -PathType Leaf)) {
    throw "Pass -BunExe to a verified Bun $($manifest.bun.version) executable; automatic download is intentionally not part of this skeleton."
}
if ((Get-Item $BunExe).Length -ne [long]$manifest.bun.executableSizeBytes) { throw "Unexpected bun.exe size" }
if ((Get-Sha256Hex $BunExe) -ne $manifest.bun.executableSha256.ToUpperInvariant()) { throw "Unexpected bun.exe SHA256" }

if (-not $SkipDependencyInstall) {
    Push-Location $workspace
    try { & $BunExe install --frozen-lockfile --ignore-scripts | Out-Host; if ($LASTEXITCODE -ne 0) { throw "bun install failed" } }
    finally { Pop-Location }
}

$appRoot = Join-Path $workspace "packages\app"
$viteBin = Join-Path $appRoot "node_modules\vite\bin\vite.js"
Push-Location $appRoot
try {
    & $BunExe $viteBin build --config vite.hub.config.ts --base=$($manifest.build.base) --outDir $distRoot --emptyOutDir | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "vite build failed" }
}
finally { Pop-Location }

if (-not (Test-Path (Join-Path $distRoot "hub.html") -PathType Leaf)) { throw "Build did not emit hub.html" }
Write-Host "HUB Assistant GUI v3 build is ready in $distRoot"
