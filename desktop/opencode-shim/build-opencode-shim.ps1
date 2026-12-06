[CmdletBinding()]
param(
    [string]$UpstreamRoot = "",
    [string]$DotnetExe = "C:\Project\dotnet-sdk\dotnet.exe",
    [switch]$SkipDependencyInstall,
    [switch]$AllowDependencyScripts,
    [string]$OcrPayloadRoot = ""
)

$ErrorActionPreference = "Stop"
$repoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..\..")).Path
$shimRoot = $PSScriptRoot
$artifactRoot = Join-Path $repoRoot "artifacts\opencode"
$buildRoot = Join-Path $artifactRoot "build"
$runtimeRoot = Join-Path $artifactRoot "runtime"
$manifestPath = Join-Path $shimRoot "artifact-manifest.json"
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json

function Get-Sha256Hex([string]$Path) {
    return (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash.ToUpperInvariant()
}

function Read-TextNormalizedLf([string]$Path) {
    return [System.IO.File]::ReadAllText($Path).Replace("`r`n", "`n").Replace("`r", "`n")
}

function Get-Sha256HexNormalizedLf([string]$Path) {
    $bytes = [System.Text.UTF8Encoding]::new($false).GetBytes((Read-TextNormalizedLf $Path))
    $sha256 = [System.Security.Cryptography.SHA256]::Create()
    try {
        return [System.BitConverter]::ToString($sha256.ComputeHash($bytes)).Replace('-', '').ToUpperInvariant()
    }
    finally { $sha256.Dispose() }
}

function Copy-TextNormalizedLf([string]$SourcePath, [string]$DestinationPath) {
    [System.IO.File]::WriteAllText($DestinationPath, (Read-TextNormalizedLf $SourcePath), [System.Text.UTF8Encoding]::new($false))
}

function Normalize-ManifestRelativePath([string]$Path) {
    if ([string]::IsNullOrWhiteSpace($Path) `
        -or $Path.IndexOf([char]0) -ge 0 `
        -or $Path.Contains(':') `
        -or $Path.StartsWith('/') `
        -or $Path.StartsWith('\')) {
        throw "Manifest runtime path is not a valid relative path: $Path"
    }

    $segments = $Path -split '[\\/]'
    foreach ($segment in $segments) {
        if ($segment.Length -eq 0 -or $segment -eq "." -or $segment -eq "..") {
            throw "Manifest runtime path contains an empty, current, or parent traversal segment: $Path"
        }
    }

    return ($segments -join '/')
}

function Get-RuntimeRelativePath([string]$Path) {
    $rootFull = [IO.Path]::GetFullPath($runtimeRoot).TrimEnd([char[]]@([char]92, [char]47))
    $fullPath = [IO.Path]::GetFullPath($Path)
    $prefix = $rootFull + [IO.Path]::DirectorySeparatorChar
    if (-not $fullPath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Runtime path escapes the runtime root: $Path"
    }

    return $fullPath.Substring($prefix.Length).Replace([char]92, [char]47)
}

function Assert-RegularDirectory([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "Runtime directory must not be a reparse point: $Path"
    }
    if (-not $item.PSIsContainer) {
        throw "Runtime path is not a regular directory: $Path"
    }
}

function Get-ExpectedRuntimeFiles() {
    $expected = @{}
    foreach ($file in $manifest.runtimeFiles) {
        $relativePath = Normalize-ManifestRelativePath ([string]$file.path)
        $sha256 = ([string]$file.sha256).ToUpperInvariant()
        $sizeBytes = [long]$file.sizeBytes
        if ($sizeBytes -lt 0 -or $sha256 -notmatch '^[0-9A-F]{64}$') {
            throw "Manifest contains an invalid size or SHA256 entry for $relativePath"
        }

        $key = $relativePath.ToLowerInvariant()
        if ($expected.ContainsKey($key)) { throw "Manifest contains a duplicate runtime path: $relativePath" }
        $expected[$key] = [pscustomobject]@{
            RelativePath = $relativePath
            Sha256 = $sha256
            SizeBytes = $sizeBytes
        }
    }

    if ($expected.Count -eq 0) { throw "Manifest does not list any runtime files" }
    return $expected
}

function Assert-RuntimeFileContent([string]$Path, [object]$Expected) {
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    if ($item.Length -ne [long]$Expected.SizeBytes) {
        throw "Size mismatch for ${Path}: expected $($Expected.SizeBytes), got $($item.Length)"
    }

    $hash = Get-Sha256Hex $Path
    if ($hash -ne ([string]$Expected.Sha256).ToUpperInvariant()) {
        throw "SHA256 mismatch for ${Path}: expected $($Expected.Sha256), got $hash"
    }
}

function Assert-RuntimeTree() {
    if (-not (Test-Path -LiteralPath $runtimeRoot -PathType Container)) { throw "Missing runtime directory: $runtimeRoot" }
    Assert-RegularDirectory $runtimeRoot
    $expected = Get-ExpectedRuntimeFiles
    $requiredDirectories = @{}
    foreach ($key in $expected.Keys) {
        $segments = $expected[$key].RelativePath -split '/'
        $current = ""
        for ($index = 0; $index -lt $segments.Length - 1; $index++) {
            $current = if ($current.Length -eq 0) { $segments[$index] } else { "$current/$($segments[$index])" }
            $requiredDirectories[$current.ToLowerInvariant()] = $true
        }
    }

    $actualFiles = @{}
    $pending = [System.Collections.Generic.Stack[string]]::new()
    $pending.Push($runtimeRoot)
    while ($pending.Count -gt 0) {
        $directory = $pending.Pop()
        Assert-RegularDirectory $directory
        foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($directory)) {
            $attributes = [IO.File]::GetAttributes($entry)
            if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
                throw "Runtime path components must not be symlink, junction, or other reparse points: $entry"
            }

            $relativePath = Get-RuntimeRelativePath $entry
            $key = $relativePath.ToLowerInvariant()
            if (($attributes -band [IO.FileAttributes]::Directory) -ne 0) {
                if (-not $requiredDirectories.ContainsKey($key)) {
                    throw "Runtime contains an unlisted directory: $entry"
                }

                $pending.Push($entry)
                continue
            }

            if (($attributes -band [IO.FileAttributes]::Device) -ne 0 -or -not [IO.File]::Exists($entry)) {
                throw "Runtime entry is not a regular file or directory: $entry"
            }

            if (-not $expected.ContainsKey($key)) {
                throw "Runtime contains a file that is not listed in the manifest: $entry"
            }

            Assert-RuntimeFileContent $entry $expected[$key]
            $actualFiles[$key] = $true
        }
    }

    foreach ($key in $expected.Keys) {
        if (-not $actualFiles.ContainsKey($key)) {
            throw "Missing runtime file: $(Join-Path $runtimeRoot ($expected[$key].RelativePath -replace '/', '\'))"
        }
    }
}

function Assert-NoReparsePointsBelow([string]$Root) {
    $pending = [System.Collections.Generic.Stack[string]]::new()
    $pending.Push($Root)
    while ($pending.Count -gt 0) {
        $current = $pending.Pop()
        $attributes = [IO.File]::GetAttributes($current)
        if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw "Refusing to clean a runtime tree containing a reparse point: $current"
        }

        if (($attributes -band [IO.FileAttributes]::Directory) -ne 0) {
            foreach ($child in [IO.Directory]::EnumerateFileSystemEntries($current)) {
                $pending.Push($child)
            }
        }
    }
}

function Clear-RuntimeRoot() {
    if (-not (Test-Path -LiteralPath $runtimeRoot)) {
        New-Item -ItemType Directory -Force -Path $runtimeRoot | Out-Null
        return
    }

    Assert-RegularDirectory $runtimeRoot
    Assert-NoReparsePointsBelow $runtimeRoot
    foreach ($child in Get-ChildItem -LiteralPath $runtimeRoot -Force) {
        Remove-Item -LiteralPath $child.FullName -Recurse -Force
    }
}

function Install-OcrRuntimePayload([string]$SourceRoot) {
    if ([string]::IsNullOrWhiteSpace($SourceRoot)) { return @() }
    if (-not (Test-Path -LiteralPath $SourceRoot -PathType Container)) { throw "OCR payload directory not found: $SourceRoot" }

    $fullSource = [IO.Path]::GetFullPath((Resolve-Path -LiteralPath $SourceRoot).Path).TrimEnd([char[]]@([char]92, [char]47))
    $fullRuntime = [IO.Path]::GetFullPath($runtimeRoot).TrimEnd([char[]]@([char]92, [char]47))
    if ($fullSource.StartsWith($fullRuntime + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
        throw "OCR payload must be staged outside the runtime root: $fullSource"
    }
    Assert-RegularDirectory $fullSource
    Assert-NoReparsePointsBelow $fullSource

    $targetRoot = Join-Path $runtimeRoot "ocr"
    New-Item -ItemType Directory -Force -Path $targetRoot | Out-Null
    # The orchestrator stages this payload on the same volume inside artifacts/opencode/build.
    # Moving avoids a transient second 460+ MiB copy of the model set; the staged input is a
    # single-use build artifact and is rebuilt from verified sources on every orchestrator run.
    foreach ($child in Get-ChildItem -LiteralPath $fullSource -Force) {
        Move-Item -LiteralPath $child.FullName -Destination $targetRoot -Force
    }
    Assert-NoReparsePointsBelow $targetRoot

    $files = @(Get-ChildItem -LiteralPath $targetRoot -File -Recurse -Force | Sort-Object FullName)
    if ($files.Count -eq 0) { throw "OCR payload is empty: $fullSource" }
    $entries = [System.Collections.Generic.List[object]]::new()
    foreach ($file in $files) {
        if ($file.Extension -eq ".pdb") { throw "OCR payload must not contain debug symbols: $($file.FullName)" }
        $relativePath = Get-RuntimeRelativePath $file.FullName
        if (-not $relativePath.StartsWith("ocr/", [StringComparison]::Ordinal)) {
            throw "OCR payload escaped its runtime directory: $($file.FullName)"
        }
        $entries.Add([pscustomobject]@{ RelativePath = $relativePath; FilePath = $file.FullName; Required = $false })
    }
    return $entries.ToArray()
}

function Publish-AgentToolsPayload() {
    if (-not (Test-Path -LiteralPath $DotnetExe -PathType Leaf)) {
        throw "dotnet SDK executable not found: $DotnetExe"
    }

    $project = Join-Path $repoRoot "desktop\Hub.AgentTools\Hub.AgentTools.csproj"
    if (-not (Test-Path -LiteralPath $project -PathType Leaf)) {
        throw "Hub.AgentTools project not found: $project"
    }

    $publishRoot = Join-Path $buildRoot "agent-tools-publish"
    if (Test-Path -LiteralPath $publishRoot) { Remove-Item -LiteralPath $publishRoot -Recurse -Force }
    New-Item -ItemType Directory -Force $publishRoot | Out-Null
    & $DotnetExe publish $project `
        --configuration Release `
        --runtime win-x64 `
        --self-contained true `
        --output $publishRoot `
        --nologo `
        -p:PublishSingleFile=true `
        -p:EnableCompressionInSingleFile=true `
        -p:DebugType=None `
        -p:DebugSymbols=false | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "Hub.AgentTools publish failed with exit code $LASTEXITCODE" }

    $published = Join-Path $publishRoot "Hub.AgentTools.exe"
    if (-not (Test-Path -LiteralPath $published -PathType Leaf)) { throw "Hub.AgentTools publish did not produce $published" }
    $targetDirectory = Join-Path $runtimeRoot "agent-tools"
    New-Item -ItemType Directory -Force $targetDirectory | Out-Null
    Copy-Item -LiteralPath $published -Destination (Join-Path $targetDirectory "Hub.AgentTools.exe") -Force
    return (Join-Path $targetDirectory "Hub.AgentTools.exe")
}

function Remove-OcrManifestEntries() {
    $json = Read-TextNormalizedLf $manifestPath
    $entryPattern = '(?ms)    \{\r?\n      "path": "ocr/[^\r\n"]+",\r?\n      "sha256": "[0-9A-Fa-f]{64}",\r?\n      "sizeBytes": \d+\r?\n    \}'
    $matches2 = [regex]::Matches($json, $entryPattern)
    if ($matches2.Count -eq 0) { return }
    # walk entries backwards: drop the block and exactly one adjoining comma so the
    # array stays valid JSON regardless of position (first/middle/last)
    for ($mi = $matches2.Count - 1; $mi -ge 0; $mi--) {
        $m = $matches2[$mi]
        $start = $m.Index
        $len = $m.Length
        $after = $start + $len
        if ($after -lt $json.Length -and $json[$after] -eq ',') {
            $len += 1
            if ($after + 1 -lt $json.Length -and $json[$after + 1] -eq "`n") { $len += 1 }
            elseif ($after + 2 -lt $json.Length -and $json.Substring($after + 1, 2) -eq "`r`n") { $len += 2 }
        }
        elseif ($start -ge 1 -and $json[$start - 1] -eq ',') {
            $start -= 1
            $len += 1
        }
        elseif ($start -ge 2 -and $json[$start - 2] -eq ',') {
            # comma followed by newline before the entry indentation
            $start -= 2
            $len += 2
        }
        $json = $json.Substring(0, $start) + $json.Substring($start + $len)
    }
    [IO.File]::WriteAllText($manifestPath, $json, [System.Text.UTF8Encoding]::new($false))
}

function Update-RuntimeManifestEntries([object[]]$Entries) {
    $json = Read-TextNormalizedLf $manifestPath
    foreach ($item in $Entries) {
        $relativePath = [string]$item.RelativePath
        $filePath = [string]$item.FilePath
        $sha256 = Get-Sha256Hex $filePath
        $sizeBytes = [string](Get-Item -LiteralPath $filePath).Length
        $escapedPath = [regex]::Escape($relativePath)
        $pattern = '(?ms)(    \{\r?\n      "path": "' + $escapedPath + '",\r?\n      "sha256": ")[0-9A-Fa-f]{64}(",\r?\n      "sizeBytes": )\d+(\r?\n    \})'
        if ([regex]::IsMatch($json, $pattern)) {
            $replacement = '${1}' + $sha256 + '${2}' + $sizeBytes + '${3}'
            $json = [regex]::Replace($json, $pattern, $replacement)
            continue
        }

        if ([bool]$item.Required) { throw "Manifest is missing required runtime entry: $relativePath" }
        $tail = "`n  ]`n}"
        $insertAt = $json.LastIndexOf($tail, [StringComparison]::Ordinal)
        if ($insertAt -lt 0) { throw "Manifest runtimeFiles closing shape is not recognized" }
        $entryText = "    {`n      `"path`": `"$relativePath`",`n      `"sha256`": `"$sha256`",`n      `"sizeBytes`": $sizeBytes`n    }"
        $json = $json.Substring(0, $insertAt) + ",`n" + $entryText + $json.Substring($insertAt)
    }

    $current = Read-TextNormalizedLf $manifestPath
    if ($json -ne $current) {
        [IO.File]::WriteAllText($manifestPath, $json, [System.Text.UTF8Encoding]::new($false))
    }
    $script:manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
}

New-Item -ItemType Directory -Force $buildRoot,$runtimeRoot | Out-Null

if ([string]::IsNullOrWhiteSpace($UpstreamRoot)) {
    $UpstreamRoot = Join-Path $buildRoot "opencode-upstream"
    if (-not (Test-Path -LiteralPath $UpstreamRoot)) {
        git clone --filter=blob:none --config core.autocrlf=false $manifest.opencode.repository $UpstreamRoot | Out-Host
        if ($LASTEXITCODE -ne 0) { throw "OpenCode clone failed with exit code $LASTEXITCODE" }
    }
}
$UpstreamRoot = (Resolve-Path -LiteralPath $UpstreamRoot).Path

# Validate before fetch or checkout, including when the patchset stamp matches.
$gitTopLevel = git -C $UpstreamRoot rev-parse --show-toplevel
if ($LASTEXITCODE -ne 0) { throw "Cannot resolve OpenCode git root (exit code $LASTEXITCODE)" }
$treeRoot = [IO.Path]::GetFullPath($UpstreamRoot).TrimEnd('\')
$gitTopLevel = [IO.Path]::GetFullPath($gitTopLevel).TrimEnd('\')
if ($gitTopLevel -ne $treeRoot -or $treeRoot -eq $repoRoot) {
    throw "OpenCode requires a separate checkout root; '$treeRoot' resolves to '$gitTopLevel'. Pass an existing upstream checkout with -UpstreamRoot."
}

# GitHub does not always serve an arbitrary unadvertised SHA as a direct want.
# Fetch the immutable version tag first so the pinned commit object exists locally;
# the strict commit equality check below still rejects any tag that does not resolve
# to the pinned commit.
git -C $UpstreamRoot fetch --filter=blob:none origin ("refs/tags/v" + $manifest.opencode.version) | Out-Host

$head = git -C $UpstreamRoot rev-parse HEAD
if ($LASTEXITCODE -ne 0) { throw "Cannot resolve OpenCode HEAD (exit code $LASTEXITCODE)" }
if ($head -ne $manifest.opencode.commit) {
    git -C $UpstreamRoot fetch --filter=blob:none origin $manifest.opencode.commit | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "OpenCode fetch failed with exit code $LASTEXITCODE" }
    git -C $UpstreamRoot checkout --detach $manifest.opencode.commit | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "OpenCode checkout failed with exit code $LASTEXITCODE" }
    $head = git -C $UpstreamRoot rev-parse HEAD
    if ($LASTEXITCODE -ne 0) { throw "Cannot resolve OpenCode HEAD (exit code $LASTEXITCODE)" }
}
if ($head -ne $manifest.opencode.commit) { throw "OpenCode commit mismatch: expected $($manifest.opencode.commit), got $head" }

# The patchset is a chain: later patches may modify files created by earlier ones, so
# per-patch reverse checking can never prove the applied state of earlier patches once a
# later one landed. The only meaningful idempotence test is reverse-checking the whole
# chain in reverse order; anything short of that is either a pristine tree (apply all in
# order) or a mixed state that must be wiped rather than silently continued.
$normalizedPatches = @()
foreach ($patchInfo in $manifest.patches) {
    $patch = Join-Path $shimRoot $patchInfo.path
    $hash = Get-Sha256HexNormalizedLf $patch
    if ($hash -ne $patchInfo.sha256) { throw "Patch hash mismatch for $($patchInfo.path): expected $($patchInfo.sha256), got $hash" }
    New-Item -ItemType Directory -Force $buildRoot | Out-Null
    $normalizedPatch = Join-Path $buildRoot (([IO.Path]::GetFileNameWithoutExtension($patchInfo.path)) + '.lf.patch')
    Copy-TextNormalizedLf $patch $normalizedPatch
    $normalizedPatches += ,([pscustomobject]@{ Path = $normalizedPatch; Info = $patchInfo })
}

# Reverse-checking individual patches cannot work for a chain (later patches modify files
# created by earlier ones), so applied-state detection uses a stamp file written into the
# build clone after successful application. The stamp carries the normalized patch hashes,
# so any patch change forces re-application from a pristine tree.
$stampPath = Join-Path $UpstreamRoot '.hub-patchset-stamp'
$stampValue = ($normalizedPatches | ForEach-Object { (Get-Sha256HexNormalizedLf $_.Path) }) -join '|'
$skipPatching = $false
if ((Test-Path $stampPath) -and ([System.IO.File]::ReadAllText($stampPath).Trim() -eq $stampValue)) {
    $skipPatching = $true
    Write-Host "Patchset stamp matches; skipping patch application."
}

function Reset-PatchChainTargets([array]$Patches, [string]$TreeRoot) {
    # Scoped recovery for a dirty build clone: restore exactly the upstream files the
    # chain modifies and delete exactly the files the chain creates. Nothing else in the
    # tree is touched; if the tree still refuses the first patch afterwards, the build
    # stops instead of silently continuing in a mixed state.
    $chainCreated = @{}
    $entries = @()
    foreach ($entry in $Patches) {
        $lines = [System.IO.File]::ReadAllText($entry.Path).Split("`n")
        for ($i = 0; $i -lt $lines.Length; $i++) {
            $m = [regex]::Match($lines[$i], '^diff --git a/(.+) b/(.+)$')
            if (-not $m.Success) { continue }
            $target = $m.Groups[2].Value
            if ($target.Contains('..') -or $target.StartsWith('/') -or $target.Contains(':') -or $target.Contains([char]0)) {
                throw "Patch chain contains an unsafe target path: $target"
            }
            $isNewFile = $false
            for ($j = $i + 1; $j -lt $lines.Length -and -not $lines[$j].StartsWith('diff --git'); $j++) {
                if ($lines[$j].StartsWith('new file mode')) { $isNewFile = $true; break }
            }
            if ($isNewFile) { $chainCreated[$target] = $true }
            $entries += ,([pscustomobject]@{ Target = $target; IsNewFile = $isNewFile })
        }
    }
    $handled = @{}
    foreach ($item in $entries) {
        if ($handled.ContainsKey($item.Target)) { continue }
        $handled[$item.Target] = $true
        $absolute = Join-Path $TreeRoot ($item.Target -replace '/', '\')
        if ($chainCreated.ContainsKey($item.Target)) {
            # Files the chain creates never exist in upstream HEAD: later patches only
            # modify them, so deleting the artifact once resets every patch touching it.
            if (Test-Path -LiteralPath $absolute) { Remove-Item -LiteralPath $absolute -Force }
        }
        else {
            $previousPreference = $ErrorActionPreference
            try {
                $ErrorActionPreference = 'Continue'
                git -C $TreeRoot checkout HEAD -- $item.Target 2>$null | Out-Null
                $restored = $LASTEXITCODE -eq 0
            }
            finally {
                $ErrorActionPreference = $previousPreference
            }
            if (-not $restored) { throw "Failed to restore upstream file '$($item.Target)' before re-applying the patch chain" }
        }
    }
}

function Test-PatchApplicable([string]$TreeRoot, [string]$PatchPath) {
    # git apply --check writes diagnostics to stderr on an expected failure, and Windows
    # PowerShell turns any native stderr into a terminating error under
    # $ErrorActionPreference='Stop' even when redirected. The exit code is the only
    # signal needed here, so stderr is detached through cmd instead.
    # Windows PowerShell turns native stderr into a terminating error under
    # $ErrorActionPreference='Stop' even when redirected, so the preference is relaxed
    # inside this function scope; only the exit code matters here.
    $ErrorActionPreference = 'Continue'
    git -C $TreeRoot apply --check $PatchPath 2>$null | Out-Null
    return $LASTEXITCODE -eq 0
}

if (-not $skipPatching) {
    $firstPatchApplicable = Test-PatchApplicable $UpstreamRoot $normalizedPatches[0].Path
    if (-not $firstPatchApplicable) {
        Reset-PatchChainTargets $normalizedPatches $UpstreamRoot
        Remove-Item -LiteralPath $stampPath -Force -ErrorAction SilentlyContinue
        $firstPatchApplicable = Test-PatchApplicable $UpstreamRoot $normalizedPatches[0].Path
        if (-not $firstPatchApplicable) {
            throw "Upstream checkout is in a mixed patch state: it neither carries a valid patchset stamp nor accepts the first patch even after resetting the chain targets. Pass a pristine checkout with -UpstreamRoot."
        }
    }

    foreach ($entry in $normalizedPatches) {
        git -C $UpstreamRoot apply $entry.Path | Out-Host
        if ($LASTEXITCODE -ne 0) { throw "Failed to apply $($entry.Info.path) (exit code $LASTEXITCODE). Pass a pristine checkout with -UpstreamRoot." }
    }
    # Proof of application: the chain creates pipe-shim.ts, so its absence after a
    # successful apply loop means git silently skipped every patch (wrong repo root).
    # A git-based re-check is avoided on purpose: an expected failure writes to stderr,
    # which terminates the script under $ErrorActionPreference='Stop'.
    if (-not (Test-Path (Join-Path $UpstreamRoot 'packages\server\src\pipe-shim.ts') -PathType Leaf)) {
        throw "The patch chain applied without error but pipe-shim.ts does not exist: git silently skipped the patchset instead of writing files. Inspect the upstream tree before rebuilding."
    }
    [System.IO.File]::WriteAllText($stampPath, $stampValue, [System.Text.UTF8Encoding]::new($false))
}

$buildTool = Join-Path $shimRoot ([string]$manifest.build.tool -replace '/', '\')
$buildToolHash = Get-Sha256HexNormalizedLf $buildTool
if ($buildToolHash -ne ([string]$manifest.build.toolSha256).ToUpperInvariant()) {
    throw "Build tool hash mismatch: expected $($manifest.build.toolSha256), got $buildToolHash"
}

$bunRoot = Join-Path $buildRoot "bun-$($manifest.bun.version)"
$bunExe = Join-Path $bunRoot "bun-windows-x64\bun.exe"
if (-not (Test-Path -LiteralPath $bunExe -PathType Leaf)) {
    $downloadDir = Join-Path $artifactRoot "downloads"
    $zipPath = Join-Path $downloadDir "bun-windows-x64.zip"
    New-Item -ItemType Directory -Force $downloadDir | Out-Null
    if (-not (Test-Path -LiteralPath $zipPath -PathType Leaf)) { Invoke-WebRequest -Uri $manifest.bun.downloadUrl -OutFile $zipPath }
    if (Test-Path $bunRoot) { Remove-Item -Recurse -Force $bunRoot }
    Expand-Archive -Path $zipPath -DestinationPath $bunRoot
}
if ((Get-Item -LiteralPath $bunExe).Length -ne [long]$manifest.bun.executableSizeBytes) { throw "Unexpected bun.exe size" }
if ((Get-Sha256Hex $bunExe) -ne ([string]$manifest.bun.executableSha256).ToUpperInvariant()) { throw "Unexpected bun.exe SHA256" }
$bunVersion = (& $bunExe --version).Trim()
if ($bunVersion -ne $manifest.bun.version) { throw "Bun version mismatch: expected $($manifest.bun.version), got $bunVersion" }

Clear-RuntimeRoot
Copy-Item -LiteralPath $bunExe -Destination (Join-Path $runtimeRoot "bun.exe") -Force

if (-not $SkipDependencyInstall) {
    Push-Location $UpstreamRoot
    try {
        if ($AllowDependencyScripts) { & $bunExe install --frozen-lockfile | Out-Host }
        else { & $bunExe install --frozen-lockfile --ignore-scripts | Out-Host }
        if ($LASTEXITCODE -ne 0) { throw "bun install failed with exit code $LASTEXITCODE" }
    }
    finally { Pop-Location }
}

& $bunExe $buildTool $UpstreamRoot $runtimeRoot | Out-Host
if ($LASTEXITCODE -ne 0) { throw "pipe shim build failed with exit code $LASTEXITCODE" }

$ptyCandidates = @(
    (Join-Path $UpstreamRoot "node_modules\.bun\node_modules\@opencode\pty-win32-x64"),
    (Join-Path $UpstreamRoot "node_modules\@opencode\pty-win32-x64")
)
$ptySource = $ptyCandidates | Where-Object { Test-Path -LiteralPath $_ -PathType Container } | Select-Object -First 1
if (-not $ptySource) { throw "Could not locate @opencode/pty-win32-x64" }
$ptyTarget = Join-Path $runtimeRoot "node_modules\@opencode\pty-win32-x64"
New-Item -ItemType Directory -Force $ptyTarget | Out-Null
# The module loader needs package metadata for require.resolve(.../package.json). The native
# opencode-pty executable is deliberately withheld: shell/PTY routes are outside the broker
# allowlist and the shim is booted without a local execution plane.
[IO.File]::Copy((Join-Path $ptySource "package.json"), (Join-Path $ptyTarget "package.json"), $true)

$agentToolsExe = Publish-AgentToolsPayload
$ocrEntries = Install-OcrRuntimePayload $OcrPayloadRoot

# Pinned ripgrep provisioning: the same trust model as bun - a pinned release URL,
# exact zip SHA256 pinned by upstream itself (packages/core/src/ripgrep/binary.ts),
# plus exact exe SHA256/size verification from ripgrep-pin.json. The binary is the
# only rg the restricted spawner will ever launch (exact-path mediation), so the
# hash chain matters end to end.
function Publish-RipgrepPayload() {
    $pinPath = Join-Path $shimRoot "ripgrep-pin.json"
    if (-not (Test-Path -LiteralPath $pinPath -PathType Leaf)) { throw "ripgrep pin manifest not found: $pinPath" }
    $pin = Get-Content -LiteralPath $pinPath -Raw | ConvertFrom-Json
    $downloadDir = Join-Path $artifactRoot "downloads"
    New-Item -ItemType Directory -Force $downloadDir | Out-Null
    $zipPath = Join-Path $downloadDir "ripgrep-$($pin.version)-x86_64-pc-windows-msvc.zip"
    if (-not (Test-Path -LiteralPath $zipPath -PathType Leaf)) { Invoke-WebRequest -Uri $pin.url -OutFile $zipPath }
    if ((Get-Sha256Hex $zipPath) -ne ([string]$pin.zipSha256).ToUpperInvariant()) {
        throw "ripgrep zip SHA256 mismatch: expected $($pin.zipSha256); delete '$zipPath' and rebuild"
    }
    $extractRoot = Join-Path $buildRoot "ripgrep-extract"
    if (Test-Path -LiteralPath $extractRoot) { Remove-Item -LiteralPath $extractRoot -Recurse -Force }
    Expand-Archive -Path $zipPath -DestinationPath $extractRoot
    $extracted = Get-ChildItem -LiteralPath $extractRoot -Recurse -Filter "rg.exe" | Select-Object -First 1
    if (-not $extracted) { throw "rg.exe not found inside the pinned ripgrep archive" }
    if ((Get-Item -LiteralPath $extracted.FullName).Length -ne [long]$pin.exeSize) { throw "Unexpected rg.exe size" }
    if ((Get-Sha256Hex $extracted.FullName) -ne ([string]$pin.exeSha256).ToUpperInvariant()) { throw "Unexpected rg.exe SHA256" }
    $targetDirectory = Join-Path $runtimeRoot "agent-tools"
    New-Item -ItemType Directory -Force $targetDirectory | Out-Null
    $target = Join-Path $targetDirectory "rg.exe"
    Copy-Item -LiteralPath $extracted.FullName -Destination $target -Force
    return $target
}
$ripgrepExe = Publish-RipgrepPayload
$skillDirectory = Join-Path $runtimeRoot "skills"
New-Item -ItemType Directory -Force $skillDirectory | Out-Null
$skillManifestEntries = @()
foreach ($skillSource in Get-ChildItem -LiteralPath $shimRoot -Filter "hub-*.md" -File | Sort-Object Name) {
    $skillTarget = Join-Path $skillDirectory $skillSource.Name
    Copy-TextNormalizedLf $skillSource.FullName $skillTarget
    $skillManifestEntries += [pscustomobject]@{ RelativePath = "skills/$($skillSource.Name)"; FilePath = $skillTarget; Required = $false }
}
# pipe-shim.js is content-derived from the pinned upstream+patchset and therefore
# stable for a fixed patchset/build tool, but its bytes still enter the same exact
# runtime manifest as every other executable payload.
$runtimeManifestEntries = @(
    [pscustomobject]@{ RelativePath = "agent-tools/Hub.AgentTools.exe"; FilePath = $agentToolsExe; Required = $false },
    [pscustomobject]@{ RelativePath = "agent-tools/rg.exe"; FilePath = $ripgrepExe; Required = $false },
    [pscustomobject]@{ RelativePath = "pipe-shim.js"; FilePath = (Join-Path $runtimeRoot "pipe-shim.js"); Required = $true },
    [pscustomobject]@{ RelativePath = "photon-worker.js"; FilePath = (Join-Path $runtimeRoot "photon-worker.js"); Required = $true }
) + $skillManifestEntries + $ocrEntries
if ($ocrEntries.Count -gt 0) { Remove-OcrManifestEntries }
Update-RuntimeManifestEntries $runtimeManifestEntries
Assert-RuntimeTree

$provenance = [ordered]@{
    schemaVersion = 1
    generatedUtc = [DateTime]::UtcNow.ToString("o")
    upstreamCommit = $head
    bunVersion = $bunVersion
    artifactRoot = $artifactRoot
    nativePtyExecutablePresent = $false
    runtimeFiles = @($manifest.runtimeFiles)
}
$provenance | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $artifactRoot "provenance.json") -Encoding UTF8
Write-Host "OpenCode shim runtime is ready in $runtimeRoot"
