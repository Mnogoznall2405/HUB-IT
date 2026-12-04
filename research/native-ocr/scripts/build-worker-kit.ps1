# build-worker-kit.ps1 - reproducible OCR worker kit assembly.
#
# Produces the canonical offline kit layout consumed by the OpenCode runtime
# (runtime/ocr/...): worker publish + models/ppocrv5-cyrillic + models/structure
# + tessdata-fast/best + wordlists + licenses + MANIFEST.json, with every
# manifest-listed asset verified byte-for-byte against the authoritative
# repo MANIFEST.json sha256 BEFORE the kit is accepted.
#
# Usage:
#   scripts\build-worker-kit.ps1 -OutDir <kit-out> -AssetsDir <models-source> [-SupplementalDir <fallback-source>]
#
# -AssetsDir points at the offline asset cache containing kit-multi-models/,
# wordlists/, tessdata-fast/, tessdata-best/. Binary assets are NOT in git -
# they arrive through the offline asset channel. -SupplementalDir optionally
# names a second source tree (e.g. a previously verified runtime) consulted
# only for files absent from the primary cache; every byte still has to match
# the manifest, so the source location never weakens the trust chain.
#
# -RegenerateManifest is a maintainer-only mode for intentional model updates.
# Never use it to "fix" a verification failure - that defeats the chain.

param(
    [Parameter(Mandatory = $true)][string]$OutDir,
    [Parameter(Mandatory = $true)][string]$AssetsDir,
    [string]$SupplementalDir = "",
    [string]$DotnetExe = "dotnet",
    [switch]$RegenerateManifest
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot   # research/native-ocr
$manifestPath = Join-Path $root 'MANIFEST.json'
if (-not (Test-Path $manifestPath)) { throw "MANIFEST.json not found at $manifestPath" }

function Get-Sha256([string]$p) {
    $h = [System.Security.Cryptography.SHA256]::Create()
    try {
        $fs = [System.IO.File]::OpenRead($p)
        try { return ($h.ComputeHash($fs) | ForEach-Object { $_.ToString('x2') }) -join '' }
        finally { $fs.Dispose() }
    } finally { $h.Dispose() }
}

$manifest = Get-Content $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json

# canonical layout: where each kind lives inside the kit
$kindTarget = @{
    'model'        = 'models\ppocrv5-cyrillic'
    'structure'    = 'models\structure'
    'dictionary'   = 'wordlists'
    'tessdata'     = 'tessdata-fast'
    'tessdatabest' = 'tessdata-best'
}
# candidate source dirs per kind, in priority order; the sha check is what
# actually trusts a candidate - ordering only controls preference
function Get-KindSources([string]$kind, [string]$assets, [string]$supp) {
    $primary = switch ($kind) {
        'model'        { @((Join-Path $assets 'kit-multi-models')) }
        'structure'    { @((Join-Path $assets 'kit-multi-models')) }
        'dictionary'   { @((Join-Path $assets 'wordlists')) }
        'tessdata'     { @((Join-Path $assets 'tessdata-fast')) }
        'tessdatabest' { @((Join-Path $assets 'tessdata-best')) }
        default        { @($assets) }
    }
    $dirs = [System.Collections.Generic.List[string]]::new()
    foreach ($d in $primary) { $dirs.Add($d) }
    if ($supp -ne '') {
        $suppKindDir = switch ($kind) {
            'model'        { Join-Path $supp 'models\ppocrv5-cyrillic' }
            'structure'    { Join-Path $supp 'models\structure' }
            'dictionary'   { Join-Path $supp 'wordlists' }
            'tessdata'     { Join-Path $supp 'tessdata-fast' }
            'tessdatabest' { Join-Path $supp 'tessdata-best' }
            default        { $supp }
        }
        $dirs.Add($suppKindDir)
    }
    return $dirs
}

Write-Host "[1/5] publish worker"
$workerOut = Join-Path $OutDir 'worker'
& $DotnetExe publish (Join-Path $root 'src\Hub.Documents.Worker\Hub.Documents.Worker.csproj') `
    -c Release -r win-x64 --self-contained false --nologo -v q -o $workerOut
if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed rc=$LASTEXITCODE" }
# debug symbols never ship in the offline kit
Get-ChildItem $workerOut -Filter *.pdb -Recurse | Remove-Item -Force

Write-Host "[2/5] resolve + layout $($manifest.files.Count) manifest assets"
foreach ($f in $manifest.files) {
    $kind = [string]$f.kind
    if (-not $kindTarget.ContainsKey($kind)) { throw "unknown manifest kind: $kind" }
    $destDir = Join-Path $OutDir $kindTarget[$kind]
    New-Item -ItemType Directory -Force -Path $destDir | Out-Null
    $dest = Join-Path $destDir $f.file
    $expected = [string]$f.sha256
    $placed = $false
    foreach ($srcDir in (Get-KindSources $kind $AssetsDir $SupplementalDir)) {
        $cand = Join-Path $srcDir $f.file
        if (-not (Test-Path $cand)) { continue }
        if ((Get-Sha256 $cand) -ne $expected) { continue }   # wrong bytes - never copy
        Copy-Item $cand $dest -Force
        $placed = $true
        break
    }
    if (-not $placed) {
        if ($RegenerateManifest) {
            throw "cannot regenerate: no source file found for $($f.file) ($kind)"
        }
        throw "asset unresolvable or sha-mismatched everywhere: $($f.file) ($kind) - kit NOT assembled"
    }
}

Write-Host "[3/5] verify every placed asset byte-for-byte"
$bad = @()
foreach ($f in $manifest.files) {
    $dest = Join-Path $OutDir (Join-Path $kindTarget[[string]$f.kind] $f.file)
    if (-not (Test-Path $dest)) { $bad += "missing: $($f.file)"; continue }
    if ((Get-Sha256 $dest) -ne [string]$f.sha256) { $bad += "sha mismatch: $($f.file)" }
}
if ($bad.Count -gt 0) {
    $bad | ForEach-Object { Write-Host "  FAIL $_" }
    throw "integrity verification failed - kit NOT assembled"
}
Write-Host "  all $($manifest.files.Count) entries verified byte-for-byte"

Write-Host "[4/5] licenses + notice"
$licOut = Join-Path $OutDir 'licenses'
New-Item -ItemType Directory -Force -Path $licOut | Out-Null
foreach ($lic in @('LICENSE_AUDIT.md', 'model-license-audit.md')) {
    $src = Join-Path $root $lic
    if (Test-Path $src) { Copy-Item $src $licOut -Force }
}
$extLic = Join-Path $root 'ext\EasyOcrSharp\LICENSE.upstream'
if (Test-Path $extLic) { Copy-Item $extLic (Join-Path $licOut 'EasyOcrSharp-LICENSE.txt') -Force }
# framework-level license texts carried in every previously verified kit;
# sourced from the supplemental tree when present (they are static legal text)
if ($SupplementalDir -ne '') {
    $suppLic = Join-Path $SupplementalDir 'licenses'
    if (Test-Path $suppLic) {
        foreach ($extra in @('Apache-2.0.txt', 'leptonica-LICENSE.txt', 'NOTICE.txt')) {
            $cand = Join-Path $suppLic $extra
            if (Test-Path $cand) { Copy-Item $cand $licOut -Force }
        }
    }
}

Write-Host "[5/5] copy authoritative manifest into kit"
Copy-Item $manifestPath (Join-Path $OutDir 'MANIFEST.json') -Force
Write-Host "kit assembled at $OutDir"