# build-worker-kit.ps1 — reproducible OCR worker kit assembly (P0).
#
# Produces an offline kit directory identical in configuration to the validated
# research kit: published worker + model/wordlist/tessdata layout + integrity
# verification of every byte against the authoritative repo MANIFEST.json.
#
# Usage:
#   scripts\build-worker-kit.ps1 -OutDir <kit-out> -AssetsDir <models-source>
#
# -AssetsDir points at the offline asset cache containing: kit-multi-models/,
# wordlists/, tessdata-fast/, tessdata-best/. These binary assets are NOT in git
# (size) — they arrive through the offline asset channel; this script verifies
# every file byte-for-byte against MANIFEST.json sha256 before packaging, so a
# corrupted or substituted asset fails the build loudly.
#
# -RegenerateManifest is a maintainer-only mode for when models are intentionally
# updated: rewrites MANIFEST.json hashes from the asset directory. Never use it
# to "fix" a verification failure — that defeats the integrity chain.

param(
    [Parameter(Mandatory = $true)][string]$OutDir,
    [Parameter(Mandatory = $true)][string]$AssetsDir,
    [string]$DotnetExe = "dotnet",
    [switch]$RegenerateManifest
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot   # research/native-ocr
$manifestPath = Join-Path $root 'MANIFEST.json'
if (-not (Test-Path $manifestPath)) { throw "MANIFEST.json not found at $manifestPath" }

Write-Host "[1/4] publish worker"
& $DotnetExe publish (Join-Path $root 'src\Hub.Documents.Worker\Hub.Documents.Worker.csproj') `
    -c Release -r win-x64 --self-contained false --nologo -v q -o $OutDir
if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed rc=$LASTEXITCODE" }

Write-Host "[2/4] layout assets"
$modelsOut = Join-Path $OutDir 'models'
$wordlistsOut = Join-Path $OutDir 'wordlists'
New-Item -ItemType Directory -Force -Path $modelsOut, $wordlistsOut | Out-Null
Copy-Item (Join-Path $AssetsDir 'kit-multi-models\*') $modelsOut -Recurse -Force
Copy-Item (Join-Path $AssetsDir 'wordlists\*') $wordlistsOut -Recurse -Force

function Get-Sha256([string]$p) {
    $h = [System.Security.Cryptography.SHA256]::Create()
    try {
        $fs = [System.IO.File]::OpenRead($p)
        try { return ($h.ComputeHash($fs) | ForEach-Object { $_.ToString('x2') }) -join '' }
        finally { $fs.Dispose() }
    } finally { $h.Dispose() }
}

$manifest = Get-Content $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json

if ($RegenerateManifest) {
    Write-Host "[3/4] REGENERATE manifest hashes (maintainer mode)"
    foreach ($f in $manifest.files) {
        $cand = Join-Path $modelsOut $f.file
        if (-not (Test-Path $cand)) { $cand = Join-Path $wordlistsOut $f.file }
        if (-not (Test-Path $cand)) {
            # kind-aware resolution: identical basenames live in different source dirs
            # (rus.traineddata in tessdata-fast AND tessdata-best with different bytes).
            # Resolve inside the kind-matching tree first; never across kind boundaries.
            $kindDirHint = switch ($f.kind) {
                'tessdata'    { 'tessdata-fast' }
                'tessdatabest'{ 'tessdata-best' }
                'dictionary'  { 'wordlists' }
                'structure'   { 'structure' }
                default       { '' }
            }
            $searchRoots = @()
            if ($kindDirHint -ne '') {
                $hinted = Get-ChildItem -Path $AssetsDir -Recurse -Directory -Filter $kindDirHint -ErrorAction SilentlyContinue | Select-Object -First 1
                if ($hinted) { $searchRoots += $hinted.FullName }
            }
            $searchRoots += $AssetsDir
            $hit = $null
            foreach ($srch in $searchRoots) {
                $hit = Get-ChildItem -Path $srch -Recurse -Filter $f.file -File -ErrorAction SilentlyContinue | Select-Object -First 1
                if ($hit) { break }
            }
            if ($hit) {
                $destDir = switch ($f.kind) {
                    'dictionary' { $wordlistsOut }
                    default      { $modelsOut }
                }
                Copy-Item $hit.FullName $destDir -Force
                $cand = Join-Path $destDir $f.file
            }
        }
        if (Test-Path $cand) {
            $f.sha256 = Get-Sha256 $cand
            $f.bytes = (Get-Item $cand).Length
        }
    }
    $manifest | ConvertTo-Json -Depth 6 | Set-Content $manifestPath -Encoding UTF8
    Write-Host "  manifest rewritten — review and commit deliberately"
}
else {
    Write-Host "[3/4] verify every asset against MANIFEST sha256"
    $bad = @()
    foreach ($f in $manifest.files) {
        $cand = Join-Path $modelsOut $f.file
        if (-not (Test-Path $cand)) { $cand = Join-Path $wordlistsOut $f.file }
        if (-not (Test-Path $cand)) {
            # kind-aware resolution: identical basenames live in different source dirs
            # (rus.traineddata in tessdata-fast AND tessdata-best with different bytes).
            # Resolve inside the kind-matching tree first; never across kind boundaries.
            $kindDirHint = switch ($f.kind) {
                'tessdata'    { 'tessdata-fast' }
                'tessdatabest'{ 'tessdata-best' }
                'dictionary'  { 'wordlists' }
                'structure'   { 'structure' }
                default       { '' }
            }
            $searchRoots = @()
            if ($kindDirHint -ne '') {
                $hinted = Get-ChildItem -Path $AssetsDir -Recurse -Directory -Filter $kindDirHint -ErrorAction SilentlyContinue | Select-Object -First 1
                if ($hinted) { $searchRoots += $hinted.FullName }
            }
            $searchRoots += $AssetsDir
            $hit = $null
            foreach ($srch in $searchRoots) {
                $hit = Get-ChildItem -Path $srch -Recurse -Filter $f.file -File -ErrorAction SilentlyContinue | Select-Object -First 1
                if ($hit) { break }
            }
            if ($hit) {
                $destDir = switch ($f.kind) {
                    'dictionary' { $wordlistsOut }
                    default      { $modelsOut }
                }
                Copy-Item $hit.FullName $destDir -Force
                $cand = Join-Path $destDir $f.file
            }
        }
        if (-not (Test-Path $cand)) { $bad += "missing: $($f.file)"; continue }
        $actual = Get-Sha256 $cand
        if ($actual -ne $f.sha256) { $bad += "sha mismatch: $($f.file)" }
    }
    if ($bad.Count -gt 0) {
        $bad | ForEach-Object { Write-Host "  FAIL $_" }
        throw "integrity verification failed — kit NOT assembled"
    }
    Write-Host "  all $($manifest.files.Count) entries verified byte-for-byte"
}

Write-Host "[4/4] copy authoritative manifest into kit"
Copy-Item $manifestPath (Join-Path $OutDir 'MANIFEST.json') -Force
Write-Host "kit assembled at $OutDir"
