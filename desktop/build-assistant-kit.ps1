#Requires -Version 5.1
<#
.SYNOPSIS
    Unified reproducible build of the complete HUB Assistant kit.

.DESCRIPTION
    Builds and publishes the full compatible kit in one pass:
      1. OpenCode runtime (bun, pipe-shim.js, pty metadata) via build-opencode-shim.ps1
      2. Hub.AgentTools document-MCP payload (inside the shim build)
      3. Offline native OCR worker, models, tessdata and redistribution notices
      4. OpenCode GUI static artifact via build-opencode-gui.ps1
      5. Desktop shell, compiled with the kit identifier embedded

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
$ocrWorkerProject = Join-Path $repoRoot "research\native-ocr\src\Hub.Documents.Worker\Hub.Documents.Worker.csproj"
$ocrTesseractProject = Join-Path $repoRoot "research\native-ocr\src\Hub.Documents.Ocr.Tesseract\Hub.Documents.Ocr.Tesseract.csproj"
$ocrModelManifestPath = Join-Path $repoRoot "research\native-ocr\MANIFEST.json"
$ocrModelSourceRoot = Join-Path $repoRoot "research\native-ocr\models"
$ocrBuildRoot = Join-Path $artifactRoot "build"
$ocrWorkerPublishRoot = Join-Path $ocrBuildRoot "ocr-worker-publish"
$ocrPayloadRoot = Join-Path $ocrBuildRoot "ocr-runtime-stage\ocr"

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

function Get-Sha256Hex([string]$Path) {
    return (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash.ToUpperInvariant()
}

function Assert-RegularDirectory([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "Directory must not be a reparse point: $Path"
    }
    if (-not $item.PSIsContainer) {
        throw "Path is not a regular directory: $Path"
    }
}

function Assert-NoReparsePointsBelow([string]$Root) {
    $pending = [System.Collections.Generic.Stack[string]]::new()
    $pending.Push($Root)
    while ($pending.Count -gt 0) {
        $current = $pending.Pop()
        $attributes = [IO.File]::GetAttributes($current)
        if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw "Refusing to use a tree containing a reparse point: $current"
        }
        if (($attributes -band [IO.FileAttributes]::Directory) -ne 0) {
            foreach ($child in [IO.Directory]::EnumerateFileSystemEntries($current)) {
                $pending.Push($child)
            }
        }
    }
}

function Reset-ArtifactDirectory([string]$Path) {
    $fullArtifactRoot = [IO.Path]::GetFullPath($artifactRoot).TrimEnd([char[]]@([char]92, [char]47))
    $fullPath = [IO.Path]::GetFullPath($Path)
    $prefix = $fullArtifactRoot + [IO.Path]::DirectorySeparatorChar
    if (-not $fullPath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Refusing to clean a path outside the artifact root: $fullPath"
    }

    if (Test-Path -LiteralPath $fullPath) {
        Assert-RegularDirectory $fullPath
        Assert-NoReparsePointsBelow $fullPath
        Remove-Item -LiteralPath $fullPath -Recurse -Force
    }
    New-Item -ItemType Directory -Force -Path $fullPath | Out-Null
}

function Normalize-OcrRelativePath([string]$Path) {
    if ([string]::IsNullOrWhiteSpace($Path) `
        -or $Path.IndexOf([char]0) -ge 0 `
        -or $Path.Contains(':') `
        -or $Path.StartsWith('/') `
        -or $Path.StartsWith('\')) {
        throw "OCR manifest path is not a valid relative path: $Path"
    }

    $segments = $Path -split '[\\/]'
    foreach ($segment in $segments) {
        if ($segment.Length -eq 0 -or $segment -eq "." -or $segment -eq "..") {
            throw "OCR manifest path contains an empty, current, or parent traversal segment: $Path"
        }
    }

    return ($segments -join '/')
}

function Copy-OcrModelInventory([string]$PayloadRoot) {
    if (-not (Test-Path -LiteralPath $ocrModelManifestPath -PathType Leaf)) {
        throw "OCR model integrity manifest not found: $ocrModelManifestPath"
    }
    if (-not (Test-Path -LiteralPath $ocrModelSourceRoot -PathType Container)) {
        throw "OCR model source directory not found: $ocrModelSourceRoot. Provision the exact files listed in research/native-ocr/MANIFEST.json before building the offline kit; the build does not download model weights."
    }
    Assert-RegularDirectory $ocrModelSourceRoot
    Assert-NoReparsePointsBelow $ocrModelSourceRoot

    $kindMap = @{}
    foreach ($set in @(
        [pscustomobject]@{ Kind = "model"; Source = "ppocrv5-cyrillic"; Target = "models\ppocrv5-cyrillic" },
        [pscustomobject]@{ Kind = "dictionary"; Source = "wordlists"; Target = "wordlists" },
        [pscustomobject]@{ Kind = "structure"; Source = "structure"; Target = "models\structure" },
        [pscustomobject]@{ Kind = "tessdata"; Source = "tessdata-fast"; Target = "tessdata-fast" },
        [pscustomobject]@{ Kind = "tessdatabest"; Source = "tessdata-best"; Target = "tessdata-best" }
    )) {
        $kindMap[$set.Kind] = $set
    }

    $modelManifest = Get-Content -LiteralPath $ocrModelManifestPath -Raw | ConvertFrom-Json
    $entries = @($modelManifest.files)
    if ($entries.Count -eq 0) { throw "OCR model integrity manifest has no file entries" }

    $seen = @{}
    $seenKinds = @{}
    $copiedFiles = 0
    $copiedBytes = [long]0
    foreach ($entry in $entries) {
        $kind = ([string]$entry.kind).Trim().ToLowerInvariant()
        if (-not $kindMap.ContainsKey($kind)) { throw "OCR model manifest contains an unknown kind: $kind" }
        $relativePath = Normalize-OcrRelativePath ([string]$entry.file)
        $key = $kind + "/" + $relativePath
        if ($seen.ContainsKey($key)) { throw "OCR model manifest contains a duplicate entry: $key" }
        $seen[$key] = $true
        $seenKinds[$kind] = $true

        $set = $kindMap[$kind]
        $relativeOsPath = $relativePath -replace '/', '\'
        $sourcePath = Join-Path (Join-Path $ocrModelSourceRoot $set.Source) $relativeOsPath
        if (-not (Test-Path -LiteralPath $sourcePath -PathType Leaf)) {
            throw "OCR model file missing: $sourcePath (manifest entry $key)"
        }
        $sourceItem = Get-Item -LiteralPath $sourcePath -Force
        if (($sourceItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw "OCR model file must not be a reparse point: $sourcePath"
        }
        if ($sourceItem.Length -ne [long]$entry.bytes) {
            throw "OCR model size mismatch for ${sourcePath}: expected $($entry.bytes), got $($sourceItem.Length)"
        }
        $sourceHash = Get-Sha256Hex $sourcePath
        if ($sourceHash -ne ([string]$entry.sha256).ToUpperInvariant()) {
            throw "OCR model SHA256 mismatch for ${sourcePath}: expected $($entry.sha256), got $sourceHash"
        }

        $targetPath = Join-Path (Join-Path $PayloadRoot $set.Target) $relativeOsPath
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $targetPath) | Out-Null
        Copy-Item -LiteralPath $sourcePath -Destination $targetPath -Force
        if ((Get-Item -LiteralPath $targetPath).Length -ne $sourceItem.Length -or (Get-Sha256Hex $targetPath) -ne $sourceHash) {
            throw "OCR model copy verification failed for $targetPath"
        }
        $copiedFiles++
        $copiedBytes += $sourceItem.Length
    }

    foreach ($kind in $kindMap.Keys) {
        if (-not $seenKinds.ContainsKey($kind)) { throw "OCR model manifest has no entries for required backend kind: $kind" }
    }

    Copy-Item -LiteralPath $ocrModelManifestPath -Destination (Join-Path $PayloadRoot "MANIFEST.json") -Force
    return [pscustomobject]@{ Files = $copiedFiles; Bytes = $copiedBytes }
}

function Publish-OcrWorkerPayload([string]$PayloadRoot) {
    if (-not (Test-Path -LiteralPath $ocrWorkerProject -PathType Leaf)) {
        throw "OCR worker project not found: $ocrWorkerProject"
    }

    Reset-ArtifactDirectory $ocrWorkerPublishRoot
    & $DotnetExe publish $ocrWorkerProject `
        --configuration Release `
        --runtime win-x64 `
        --self-contained true `
        --output $ocrWorkerPublishRoot `
        --nologo `
        -p:DebugType=None `
        -p:DebugSymbols=false | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "OCR worker publish failed with exit code $LASTEXITCODE" }

    $publishedWorker = Join-Path $ocrWorkerPublishRoot "Hub.Documents.Worker.exe"
    if (-not (Test-Path -LiteralPath $publishedWorker -PathType Leaf)) {
        throw "OCR worker publish did not produce $publishedWorker"
    }

    # The desktop publish pipeline rejects .pdb files, and neither the .NET runtime nor the
    # native OCR dependencies need them at runtime. In particular libSkiaSharp.pdb is an
    # 89 MiB symbol artifact that is copied by the SDK even with DebugType=None.
    foreach ($symbol in @(Get-ChildItem -LiteralPath $ocrWorkerPublishRoot -File -Recurse -Filter *.pdb)) {
        Remove-Item -LiteralPath $symbol.FullName -Force
    }

    Assert-NoReparsePointsBelow $ocrWorkerPublishRoot
    $workerTarget = Join-Path $PayloadRoot "worker"
    New-Item -ItemType Directory -Force -Path $workerTarget | Out-Null
    # The publish directory is a single-use staging area on the same volume; moving avoids
    # a transient second copy of the 120+ MiB self-contained worker while the rest of the kit builds.
    foreach ($child in Get-ChildItem -LiteralPath $ocrWorkerPublishRoot -Force) {
        Move-Item -LiteralPath $child.FullName -Destination $workerTarget -Force
    }
}

function Copy-OcrLicensePayload([string]$PayloadRoot) {
    $licensesRoot = Join-Path $PayloadRoot "licenses"
    New-Item -ItemType Directory -Force -Path $licensesRoot | Out-Null

    foreach ($copy in @(
        [pscustomobject]@{ Source = (Join-Path $repoRoot "research\native-ocr\model-license-audit.md"); Name = "model-license-audit.md" },
        [pscustomobject]@{ Source = (Join-Path $repoRoot "research\native-ocr\LICENSE_AUDIT.md"); Name = "LICENSE_AUDIT.md" },
        [pscustomobject]@{ Source = (Join-Path $repoRoot "research\native-ocr\ext\EasyOcrSharp\LICENSE.upstream"); Name = "EasyOcrSharp-LICENSE.txt" }
    )) {
        if (-not (Test-Path -LiteralPath $copy.Source -PathType Leaf)) { throw "OCR license input not found: $($copy.Source)" }
        Copy-Item -LiteralPath $copy.Source -Destination (Join-Path $licensesRoot $copy.Name) -Force
    }

    [xml]$tesseractProjectXml = [IO.File]::ReadAllText($ocrTesseractProject)
    $packageNode = $tesseractProjectXml.SelectSingleNode("//PackageReference[@Include='TesseractOCR']")
    if ($null -eq $packageNode -or [string]::IsNullOrWhiteSpace([string]$packageNode.Version)) {
        throw "Could not resolve the pinned TesseractOCR package version from $ocrTesseractProject"
    }
    $nugetPackages = $env:NUGET_PACKAGES
    if ([string]::IsNullOrWhiteSpace($nugetPackages)) {
        $nugetPackages = Join-Path $env:USERPROFILE ".nuget\packages"
    }
    $licenseDir = Join-Path (Join-Path (Join-Path $nugetPackages "tesseractocr") ([string]$packageNode.Version)) "native-licenses"
    foreach ($copy in @(
        [pscustomobject]@{ Source = (Join-Path $licenseDir "tesseract.txt"); Name = "Apache-2.0.txt" },
        [pscustomobject]@{ Source = (Join-Path $licenseDir "leptonica.txt"); Name = "leptonica-LICENSE.txt" }
    )) {
        if (-not (Test-Path -LiteralPath $copy.Source -PathType Leaf)) { throw "Redistribution license input not found: $($copy.Source)" }
        Copy-Item -LiteralPath $copy.Source -Destination (Join-Path $licensesRoot $copy.Name) -Force
    }

    $notice = (@(
        "HUB native OCR third-party notices",
        "",
        "The per-file attribution, provenance, license family, byte size and SHA256 inventory",
        "for redistributed OCR model weights, dictionaries and tessdata is in",
        "model-license-audit.md. The executable integrity inventory for this kit is in",
        "opencode/artifact-manifest.json; the worker model trust root is ocr/MANIFEST.json.",
        "",
        "PaddleOCR model weights and ppocr dictionaries: Copyright (c) PaddlePaddle Authors /",
        "Baidu, Inc., licensed under Apache-2.0. EasyOCR CRAFT/CRNN language weights:",
        "Copyright (c) Jaided AI, licensed under Apache-2.0. tessdata_fast/tessdata_best",
        "rus+eng data: licensed under Apache-2.0. The full Apache-2.0 text is in",
        "Apache-2.0.txt. EasyOcrSharp source code is MIT-licensed; see",
        "EasyOcrSharp-LICENSE.txt. Leptonica redistribution terms are in",
        "leptonica-LICENSE.txt.",
        "",
        "These files are bundled for offline use. Neither the worker nor the kit downloads",
        "model weights, dictionaries, tessdata or license texts at runtime."
    ) -join "`n") + "`n"
    [IO.File]::WriteAllText((Join-Path $licensesRoot "NOTICE.txt"), $notice, [System.Text.UTF8Encoding]::new($false))
}

function Build-OcrRuntimePayload() {
    Reset-ArtifactDirectory $ocrPayloadRoot
    [void](Copy-OcrModelInventory $ocrPayloadRoot)
    Publish-OcrWorkerPayload $ocrPayloadRoot
    Copy-OcrLicensePayload $ocrPayloadRoot

    foreach ($required in @(
        "worker\Hub.Documents.Worker.exe",
        "MANIFEST.json",
        "models\ppocrv5-cyrillic\PP-OCRv5_mobile_det.onnx",
        "models\ppocrv5-cyrillic\cyrillic_PP-OCRv5_mobile_rec.onnx",
        "models\structure\PP-DocLayoutV3.onnx",
        "models\structure\SLANet_plus.onnx",
        "wordlists\ru.txt",
        "wordlists\en.txt",
        "tessdata-fast\rus.traineddata",
        "tessdata-fast\eng.traineddata",
        "tessdata-best\rus.traineddata",
        "tessdata-best\eng.traineddata",
        "licenses\NOTICE.txt",
        "licenses\model-license-audit.md"
    )) {
        $requiredPath = Join-Path $ocrPayloadRoot $required
        if (-not (Test-Path -LiteralPath $requiredPath -PathType Leaf)) {
            throw "OCR payload is incomplete; missing $requiredPath"
        }
    }

    Assert-RegularDirectory $ocrPayloadRoot
    Assert-NoReparsePointsBelow $ocrPayloadRoot
    $files = @(Get-ChildItem -LiteralPath $ocrPayloadRoot -File -Recurse -Force)
    if ($files.Count -eq 0) { throw "OCR payload is empty" }
    $symbols = @($files | Where-Object { $_.Extension -eq ".pdb" })
    if ($symbols.Count -gt 0) { throw "OCR payload must not contain debug symbols: $($symbols[0].FullName)" }
    $bytes = ($files | Measure-Object -Property Length -Sum).Sum
    return [pscustomobject]@{ Root = $ocrPayloadRoot; Files = $files.Count; Bytes = [long]$bytes }
}

$hubitSha = (git -C $repoRoot rev-parse HEAD).Trim()
if ($LASTEXITCODE -ne 0 -or $hubitSha -notmatch '^[0-9a-f]{40}$') { throw "Could not resolve the HUB-IT HEAD commit" }
$dirty = [bool](git -C $repoRoot status --porcelain | Where-Object { $_ -notmatch '^\?\? artifacts/' })
if ($dirty -and -not $AllowDirty) {
    throw "The working tree is dirty. Commit or stash first, or pass -AllowDirty for a development kit (the dirty flag is recorded in provenance)."
}

$kitId = "kit-" + [DateTime]::UtcNow.ToString("yyyyMMdd-HHmmss") + "-" + $hubitSha.Substring(0, 8)
Write-Host "Build kit: $kitId (HUB-IT $hubitSha, configuration $Configuration)"

$ocrPayload = $null
if (-not $SkipShim) {
    Write-Host "==> Building offline native OCR payload (worker, models, tessdata, licenses)"
    $ocrPayload = Build-OcrRuntimePayload
    Write-Host "    OCR payload staged: $($ocrPayload.Files) files, $([math]::Round($ocrPayload.Bytes / 1MB, 2)) MiB uncompressed"

    Write-Host "==> Building OpenCode runtime (bun, pipe-shim, Hub.AgentTools, OCR)"
    & $shellExe -NoProfile -ExecutionPolicy Bypass -File $shimScript -DotnetExe $DotnetExe -OcrPayloadRoot $ocrPayload.Root | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "Shim runtime build failed with exit code $LASTEXITCODE" }
}

if (-not $SkipGui) {
    Write-Host "==> Building OpenCode GUI artifact"
    & $shellExe -NoProfile -ExecutionPolicy Bypass -File $guiScript | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "GUI build failed with exit code $LASTEXITCODE" }
}

# Stamp the kit metadata into the artifact manifest. Only the per-build field values are
# replaced in place: the manifest is a hand-formatted trust anchor whose exact shape the
# shim build's own surgical hash updates depend on, and the kit structure is part of the
# committed anchor. Missing structure is a hard error, never a rewrite.
Write-Host "==> Stamping kit metadata into the artifact manifest"
$manifestJson = [System.IO.File]::ReadAllText($manifestPath)
foreach ($field in @('kitId', 'hubitSha', 'generatedUtc')) {
    if (-not [regex]::IsMatch($manifestJson, '"' + $field + '":\s*"')) { throw "Artifact manifest is missing the kit.$field field - the committed trust anchor is incomplete" }
}
$generatedUtc = [DateTime]::UtcNow.ToString("o")
$manifestJson = [regex]::Replace($manifestJson, '("kitId":\s*")[^"]*(")', '${1}' + $kitId.Replace('$', '$$') + '${2}')
$manifestJson = [regex]::Replace($manifestJson, '("hubitSha":\s*")[^"]*(")', '${1}' + $hubitSha + '${2}')
$manifestJson = [regex]::Replace($manifestJson, '("generatedUtc":\s*")[^"]*(")', '${1}' + $generatedUtc + '${2}')
$script:manifest = $manifestJson | ConvertFrom-Json
[System.IO.File]::WriteAllText($manifestPath, $manifestJson, [System.Text.UTF8Encoding]::new($false))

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
        ocr = ($null -ne $ocrPayload)
    }
    ocrPayload = if ($null -ne $ocrPayload) {
        [ordered]@{
            files = $ocrPayload.Files
            sizeBytes = $ocrPayload.Bytes
            runtimePath = "ocr"
            featureFlag = "HUB_DOCUMENTS_OCR_ENABLED (disabled by default)"
            layout = "worker + models/ppocrv5-cyrillic + models/structure + wordlists + tessdata-fast/best + licenses"
        }
    } else { $null }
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
