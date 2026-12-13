[CmdletBinding()]
param(
    [ValidateSet('Release')]
    [string]$Configuration = 'Release',

    [ValidateSet('Release', 'Diagnostic')]
    [string]$InstallerFlavor = 'Release',

    [string]$OpenCodeArtifactRoot,

    [switch]$SkipOpenCodeRuntime,

    [switch]$NoRestore,

    [switch]$OnDemandAgent
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ($OnDemandAgent -and $SkipOpenCodeRuntime) {
    throw 'OnDemandAgent requires a validated runtime and cannot be combined with SkipOpenCodeRuntime.'
}

$repoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
$projectPath = Join-Path $repoRoot 'desktop\Hub.Desktop\Hub.Desktop.csproj'
$runnerProjectPath = Join-Path $repoRoot 'desktop\Hub.Desktop.UpdateRunner\Hub.Desktop.UpdateRunner.csproj'
$preflightProjectPath = Join-Path $repoRoot 'desktop\Hub.Assistant.Preflight\Hub.Assistant.Preflight.csproj'
$payloadManifestScript = Join-Path $repoRoot 'scripts\desktop\New-DesktopPayloadManifest.ps1'
$projectDirectory = Split-Path -Parent $projectPath
$projectDocument = [xml](Get-Content -Raw -LiteralPath $projectPath)
$version = $projectDocument.SelectSingleNode('/Project/PropertyGroup/Version').InnerText
$targetFramework = $projectDocument.SelectSingleNode('/Project/PropertyGroup/TargetFramework').InnerText
$runtimeIdentifier = 'win-x64'
$isDiagnostic = $InstallerFlavor -eq 'Diagnostic'
$publishLeaf = if ($isDiagnostic) { 'publish-diagnostic' } else { 'publish' }
$publishDirectory = Join-Path $projectDirectory "bin\$Configuration\$targetFramework\$runtimeIdentifier\$publishLeaf"
$packageDirectory = Join-Path $projectDirectory "bin\$Configuration\$targetFramework\$runtimeIdentifier\package"
$productName = if ($isDiagnostic) { 'HUB Assistant Diagnostic' } else { 'HUB Desktop' }
$packageName = if ($isDiagnostic) {
    "HUB-Assistant-Diagnostic-$version-$runtimeIdentifier"
} else {
    "HUB-Desktop-$version-$runtimeIdentifier"
}
$stagingDirectory = Join-Path $packageDirectory $packageName
$archivePath = Join-Path $packageDirectory "$packageName.zip"
$checksumPath = "$archivePath.sha256"
$runnerPublishDirectory = Join-Path $repoRoot ".codex_tmp\desktop-update-runner\$version\$($InstallerFlavor.ToLowerInvariant())"
$preflightPublishDirectory = Join-Path $repoRoot ".codex_tmp\desktop-preflight\$version"
$packageReadme = Join-Path $repoRoot 'desktop\package\README.txt'
if ($isDiagnostic) {
    $packageReadme = Join-Path $repoRoot 'desktop\package\README-diagnostic.txt'
}

if ([string]::IsNullOrWhiteSpace($OpenCodeArtifactRoot)) {
    $OpenCodeArtifactRoot = Join-Path $repoRoot 'artifacts\opencode'
}
$OpenCodeArtifactRoot = [System.IO.Path]::GetFullPath($OpenCodeArtifactRoot)
$openCodeRuntimeSource = Join-Path $OpenCodeArtifactRoot 'runtime'
$openCodeManifestSource = Join-Path $repoRoot 'desktop\opencode-shim\artifact-manifest.json'
$openCodeGuiSource = Join-Path $repoRoot 'WEB-itinvent\frontend\public\opencode-gui'

if (-not (Test-Path -LiteralPath $packageReadme -PathType Leaf)) {
    throw "Package README is missing: $packageReadme"
}
if (-not (Test-Path -LiteralPath $payloadManifestScript -PathType Leaf)) {
    throw "Payload manifest generator is missing: $payloadManifestScript"
}
if (-not $SkipOpenCodeRuntime -and -not (Test-Path -LiteralPath (Join-Path $openCodeGuiSource 'index.html') -PathType Leaf)) {
    throw "OpenCode GUI static artifact is missing: $openCodeGuiSource"
}
if ($isDiagnostic -and -not (Test-Path -LiteralPath $preflightProjectPath -PathType Leaf)) {
    throw "Preflight project is missing: $preflightProjectPath"
}

$preflightVersion = $null
if ($isDiagnostic) {
    $preflightProjectDocument = [xml](Get-Content -Raw -LiteralPath $preflightProjectPath)
    $preflightVersion = $preflightProjectDocument.SelectSingleNode('/Project/PropertyGroup/Version').InnerText
    if ([string]::IsNullOrWhiteSpace($preflightVersion)) {
        throw "Preflight project does not declare a Version: $preflightProjectPath"
    }
}

$repoDotnet = @(
    Join-Path $repoRoot 'tools\dotnet-sdk-8\dotnet.exe'
    'C:\Project\dotnet-sdk\dotnet.exe'
    Get-ChildItem -LiteralPath (Join-Path $repoRoot 'tools') -Directory -Filter 'dotnet-sdk-8*' -ErrorAction SilentlyContinue |
        Sort-Object Name -Descending |
        ForEach-Object { Join-Path $_.FullName 'dotnet.exe' }
) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
$dotnetPath = if ($null -ne $repoDotnet) {
    [string]$repoDotnet
} else {
    (Get-Command dotnet -ErrorAction Stop).Source
}

function Assert-PackageChildPath([string]$Path) {
    $fullPackageDirectory = [System.IO.Path]::GetFullPath($packageDirectory)
    $fullPath = [System.IO.Path]::GetFullPath($Path)
    if (-not $fullPath.StartsWith(
        $fullPackageDirectory + [System.IO.Path]::DirectorySeparatorChar,
        [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Unsafe package path: $fullPath"
    }
}

function Assert-RepoChildPath([string]$Path) {
    $fullRepoRoot = [System.IO.Path]::GetFullPath($repoRoot).TrimEnd(
        [System.IO.Path]::DirectorySeparatorChar,
        [System.IO.Path]::AltDirectorySeparatorChar)
    $fullPath = [System.IO.Path]::GetFullPath($Path)
    if (-not $fullPath.StartsWith(
        $fullRepoRoot + [System.IO.Path]::DirectorySeparatorChar,
        [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Unsafe build output path: $fullPath"
    }
}

function Get-NormalizedOpenCodeRelativePath([string]$Value) {
    if ([string]::IsNullOrWhiteSpace($Value) -or
        $Value.IndexOf([char]0) -ge 0 -or
        $Value.Contains(':') -or
        $Value.StartsWith('/') -or
        $Value.StartsWith('\')) {
        throw "OpenCode artifact manifest path is not a valid relative path: $Value"
    }

    $segments = $Value.Split([char[]]@('/', '\'), [System.StringSplitOptions]::None)
    foreach ($segment in $segments) {
        if ([string]::IsNullOrWhiteSpace($segment) -or $segment -eq '.' -or $segment -eq '..') {
            throw "OpenCode artifact manifest path contains an invalid traversal segment: $Value"
        }
    }

    return [string]::Join('/', $segments)
}

function Get-OpenCodeRelativePath([string]$Root, [string]$Path) {
    $fullRoot = [System.IO.Path]::GetFullPath($Root).TrimEnd(
        [System.IO.Path]::DirectorySeparatorChar,
        [System.IO.Path]::AltDirectorySeparatorChar)
    $fullPath = [System.IO.Path]::GetFullPath($Path)
    $prefix = $fullRoot + [System.IO.Path]::DirectorySeparatorChar
    if (-not $fullPath.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "OpenCode artifact path escapes the runtime root: $fullPath"
    }

    return $fullPath.Substring($prefix.Length).Replace('\', '/')
}

function Assert-RegularOpenCodeDirectory([string]$Path) {
    $attributes = [System.IO.File]::GetAttributes($Path)
    if (($attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "OpenCode artifact directory must not be a reparse point: $Path"
    }
    if (($attributes -band [System.IO.FileAttributes]::Directory) -eq 0) {
        throw "OpenCode artifact directory is not a regular directory: $Path"
    }
}

function Test-OpenCodeRuntimeTree(
    [string]$RuntimeRoot,
    [string]$ManifestPath) {
    if (-not (Test-Path -LiteralPath $RuntimeRoot -PathType Container)) {
        throw "The OpenCode runtime artifact is missing or incomplete: $RuntimeRoot"
    }
    if (-not (Test-Path -LiteralPath $ManifestPath -PathType Leaf)) {
        throw "The OpenCode runtime artifact is missing or incomplete: $ManifestPath"
    }
    if (([System.IO.File]::GetAttributes($ManifestPath) -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "OpenCode artifact manifest must not be a reparse point: $ManifestPath"
    }

    $fullRuntimeRoot = [System.IO.Path]::GetFullPath($RuntimeRoot).TrimEnd(
        [System.IO.Path]::DirectorySeparatorChar,
        [System.IO.Path]::AltDirectorySeparatorChar)
    Assert-RegularOpenCodeDirectory $fullRuntimeRoot

    $manifest = Get-Content -LiteralPath $ManifestPath -Raw -Encoding utf8 | ConvertFrom-Json
    $manifestFiles = @($manifest.runtimeFiles)
    if ($manifestFiles.Count -eq 0) {
        throw 'OpenCode artifact manifest does not list any runtime files.'
    }

    $expectedFiles = [System.Collections.Generic.Dictionary[string, object]]::new([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($manifestFile in $manifestFiles) {
        $relativePath = Get-NormalizedOpenCodeRelativePath ([string]$manifestFile.path)
        $expectedSize = [int64]$manifestFile.sizeBytes
        $expectedHash = [string]$manifestFile.sha256
        if ($expectedSize -lt 0 -or $expectedHash -notmatch '^[0-9A-Fa-f]{64}$') {
            throw "OpenCode artifact manifest contains an invalid size or SHA256 entry for $relativePath"
        }
        if ($expectedFiles.ContainsKey($relativePath)) {
            throw "OpenCode artifact manifest contains a duplicate runtime path: $relativePath"
        }

        $expectedFiles.Add($relativePath, [pscustomobject]@{
            RelativePath = $relativePath
            SizeBytes = $expectedSize
            Sha256 = $expectedHash
        })
    }

    if (-not $expectedFiles.ContainsKey('bun.exe') -or -not $expectedFiles.ContainsKey('pipe-shim.js')) {
        throw 'The OpenCode artifact manifest must list bun.exe and pipe-shim.js at the runtime root.'
    }

    $requiredDirectories = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($relativePath in $expectedFiles.Keys) {
        $segments = $relativePath.Split('/')
        $current = ''
        for ($index = 0; $index -lt ($segments.Length - 1); $index++) {
            $current = if ($current.Length -eq 0) { $segments[$index] } else { $current + '/' + $segments[$index] }
            [void]$requiredDirectories.Add($current)
        }
    }

    $actualFiles = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
    $pendingDirectories = [System.Collections.Generic.Stack[string]]::new()
    $pendingDirectories.Push($fullRuntimeRoot)
    while ($pendingDirectories.Count -gt 0) {
        $directory = $pendingDirectories.Pop()
        Assert-RegularOpenCodeDirectory $directory
        foreach ($entry in [System.IO.Directory]::EnumerateFileSystemEntries($directory)) {
            $attributes = [System.IO.File]::GetAttributes($entry)
            if (($attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
                throw "OpenCode artifact runtime path components must not be reparse points: $entry"
            }

            $relativePath = Get-OpenCodeRelativePath $fullRuntimeRoot $entry
            if (($attributes -band [System.IO.FileAttributes]::Directory) -ne 0) {
                if (-not $requiredDirectories.Contains($relativePath)) {
                    throw "OpenCode artifact runtime contains an unlisted directory: $entry"
                }

                $pendingDirectories.Push($entry)
                continue
            }

            if (($attributes -band ([System.IO.FileAttributes]::Offline -bor [System.IO.FileAttributes]::Device)) -ne 0 -or
                -not [System.IO.File]::Exists($entry)) {
                throw "OpenCode artifact runtime entry is not a regular file or directory: $entry"
            }

            if (-not $expectedFiles.ContainsKey($relativePath)) {
                throw "OpenCode artifact runtime contains a file that is not listed in the manifest: $entry"
            }

            [void]$actualFiles.Add($relativePath)
            $expected = $expectedFiles[$relativePath]
            $fileInfo = [System.IO.FileInfo]::new($entry)
            if ($fileInfo.Length -ne [int64]$expected.SizeBytes) {
                throw "OpenCode artifact size mismatch for $entry`: expected $($expected.SizeBytes), got $($fileInfo.Length)."
            }

            $actualHash = (Get-FileHash -LiteralPath $entry -Algorithm SHA256).Hash
            if (-not $actualHash.Equals([string]$expected.Sha256, [System.StringComparison]::OrdinalIgnoreCase)) {
                throw "OpenCode artifact SHA256 mismatch for $entry`: expected $($expected.Sha256), got $actualHash."
            }
        }
    }

    foreach ($expected in $expectedFiles.Values) {
        if (-not $actualFiles.Contains($expected.RelativePath)) {
            $missingPath = Join-Path $fullRuntimeRoot ($expected.RelativePath.Replace('/', '\'))
            throw "The OpenCode runtime artifact is missing or incomplete: $missingPath"
        }
    }

    return $manifest
}

function New-OpenCodeRuntimePackage([string]$Component, [object[]]$Files) {
    if ($Files.Count -eq 0) { throw "OpenCode manifest has no files for the $Component package." }
    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $fileName = "HUB-$Component-$openCodeKitId-$runtimeIdentifier.zip"
    $destination = Join-Path $packageDirectory $fileName
    $temporary = "$destination.$([guid]::NewGuid().ToString('N')).partial"
    Assert-PackageChildPath $destination
    Assert-PackageChildPath $temporary
    New-Item -ItemType Directory -Path $packageDirectory -Force | Out-Null

    # Both ZIPs are relative to the runtime root, including the ocr/ prefix.
    try {
        $zip = [IO.Compression.ZipFile]::Open($temporary, [IO.Compression.ZipArchiveMode]::Create)
        try {
            foreach ($file in $Files) {
                $name = Get-NormalizedOpenCodeRelativePath $file.path
                if ([IO.Path]::GetExtension($name) -in @('.pdb', '.pfx', '.p12', '.key', '.pem', '.partial', '.tmp')) {
                    throw "Forbidden file in $Component package: $name"
                }
                $entry = $zip.CreateEntry($name, [IO.Compression.CompressionLevel]::Optimal)
                # Keep the package hash independent of local file timestamps.
                $entry.LastWriteTime = [DateTimeOffset]::new(1980, 1, 1, 0, 0, 0, [TimeSpan]::Zero)
                $source = [IO.File]::OpenRead((Join-Path $openCodeRuntimeSource $name))
                try {
                    $target = $entry.Open()
                    try { $source.CopyTo($target) } finally { $target.Dispose() }
                } finally { $source.Dispose() }
            }
        } finally { $zip.Dispose() }

        # Verify the actual compressed payload, including changes since source validation.
        $zip = [IO.Compression.ZipFile]::OpenRead($temporary)
        try {
            if ($zip.Entries.Count -ne $Files.Count) { throw "$Component package entry count mismatch." }
            foreach ($file in $Files) {
                $name = Get-NormalizedOpenCodeRelativePath $file.path
                $entry = $zip.GetEntry($name)
                if ($null -eq $entry -or $entry.Length -ne [int64]$file.sizeBytes) {
                    throw "Missing or incorrectly sized $Component package entry: $name"
                }
                $stream = $entry.Open()
                try {
                    $hash = (Get-FileHash -InputStream $stream -Algorithm SHA256).Hash
                } finally { $stream.Dispose() }
                if ($hash -ne $file.sha256) { throw "$Component package SHA256 mismatch: $name" }
            }
        } finally { $zip.Dispose() }

        $metadata = [ordered]@{
            schemaVersion = 1
            kitId = $openCodeKitId
            fileName = $fileName
            sizeBytes = (Get-Item -LiteralPath $temporary).Length
            sha256 = (Get-FileHash -LiteralPath $temporary -Algorithm SHA256).Hash.ToLowerInvariant()
        }
        Move-Item -LiteralPath $temporary -Destination $destination -Force
        "$($metadata.sha256)  $fileName" | Set-Content -LiteralPath "$destination.sha256" -Encoding ascii
        [IO.File]::WriteAllText(
            (Join-Path $publishDirectory "opencode\$($Component.ToLowerInvariant())-package.json"),
            ($metadata | ConvertTo-Json),
            [Text.UTF8Encoding]::new($false))
    } finally {
        if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force }
    }
}

function Copy-OpenCodePayloadToPublish {
    $openCodeTarget = Join-Path $publishDirectory 'opencode'
    $runtimeTarget = Join-Path $openCodeTarget 'runtime'
    $manifestTarget = Join-Path $openCodeTarget 'artifact-manifest.json'

    New-Item -ItemType Directory -Path $openCodeTarget -Force | Out-Null
    Copy-Item -LiteralPath $openCodeManifestSource -Destination $manifestTarget -Force
    if ($OnDemandAgent) {
        if (Test-Path -LiteralPath $runtimeTarget) {
            throw 'On-demand Desktop payload must not contain opencode/runtime.'
        }
        return (Test-OpenCodeRuntimeTree -RuntimeRoot $openCodeRuntimeSource -ManifestPath $manifestTarget)
    }

    New-Item -ItemType Directory -Path $runtimeTarget -Force | Out-Null
    foreach ($child in Get-ChildItem -LiteralPath $openCodeRuntimeSource -Force) {
        Copy-Item -LiteralPath $child.FullName -Destination $runtimeTarget -Recurse -Force
    }

    return (Test-OpenCodeRuntimeTree -RuntimeRoot $runtimeTarget -ManifestPath $manifestTarget)
}

$openCodeIncluded = -not $SkipOpenCodeRuntime
$openCodeKitId = $null
if ($openCodeIncluded) {
    . (Join-Path $repoRoot 'desktop\opencode-gui\gui-integrity.ps1')
    Assert-OpenCodeGuiBuild $repoRoot $openCodeGuiSource
    $sourceManifest = Test-OpenCodeRuntimeTree -RuntimeRoot $openCodeRuntimeSource -ManifestPath $openCodeManifestSource
    if (-not $sourceManifest.PSObject.Properties['kit'] -or
        -not $sourceManifest.kit -or -not $sourceManifest.kit.PSObject.Properties['kitId'] -or
        $sourceManifest.kit.kitId -cnotmatch '^kit-\d{8}-\d{6}-[a-f0-9]{8}$') {
        throw 'OpenCode runtime must be stamped by desktop/build-assistant-kit.ps1 before packaging.'
    }
    $openCodeKitId = [string]$sourceManifest.kit.kitId
}

foreach ($outputDirectory in @($publishDirectory, $runnerPublishDirectory, $preflightPublishDirectory)) {
    Assert-RepoChildPath $outputDirectory
    if (Test-Path -LiteralPath $outputDirectory) {
        Remove-Item -LiteralPath $outputDirectory -Recurse -Force
    }
}

$publishArguments = @(
    'publish',
    $projectPath,
    '--configuration', $Configuration,
    '--runtime', $runtimeIdentifier,
    '-p:PublishProfile=win-x64',
    '-p:DebugType=None',
    '-p:DebugSymbols=false',
    '--output', $publishDirectory
)
if ($openCodeIncluded) {
    $publishArguments += "-p:OpenCodeKitId=$openCodeKitId"
}
if ($NoRestore) {
    $publishArguments += '--no-restore'
}

& $dotnetPath @publishArguments
if ($LASTEXITCODE -ne 0) {
    throw "dotnet publish failed with exit code $LASTEXITCODE"
}

if (-not $isDiagnostic) {
    $runnerPublishArguments = @(
        'publish',
        $runnerProjectPath,
        '--configuration', $Configuration,
        '--runtime', $runtimeIdentifier,
        '--self-contained', 'true',
        '-p:PublishSingleFile=true',
        '-p:PublishTrimmed=true',
        "-p:Version=$version",
        '--output', $runnerPublishDirectory
    )
    if ($NoRestore) {
        $runnerPublishArguments += '--no-restore'
    }

    & $dotnetPath @runnerPublishArguments
    if ($LASTEXITCODE -ne 0) {
        throw "dotnet publish failed for update runner with exit code $LASTEXITCODE"
    }

    $runnerPath = Join-Path $runnerPublishDirectory 'HUB.Desktop.UpdateRunner.exe'
    if (-not (Test-Path -LiteralPath $runnerPath -PathType Leaf)) {
        throw "Published update runner is missing: $runnerPath"
    }
    Copy-Item -LiteralPath $runnerPath -Destination $publishDirectory -Force
    $runnerHash = (Get-FileHash -LiteralPath $runnerPath -Algorithm SHA256).Hash.ToLowerInvariant()
    $runnerHash | Set-Content -LiteralPath (Join-Path $publishDirectory 'HUB.Desktop.UpdateRunner.exe.sha256') -Encoding ascii -NoNewline
}

if ($isDiagnostic) {
    $preflightPublishArguments = @(
        'publish',
        $preflightProjectPath,
        '--configuration', $Configuration,
        '--runtime', $runtimeIdentifier,
        '--self-contained', 'true',
        '-p:PublishSingleFile=false',
        '-p:PublishTrimmed=false',
        '-p:DebugType=None',
        '-p:DebugSymbols=false',
        '--output', $preflightPublishDirectory
    )
    if ($NoRestore) {
        $preflightPublishArguments += '--no-restore'
    }

    & $dotnetPath @preflightPublishArguments
    if ($LASTEXITCODE -ne 0) {
        throw "dotnet publish failed for preflight checker with exit code $LASTEXITCODE"
    }

    $preflightExecutable = Join-Path $preflightPublishDirectory 'HUBIT.Assistant.Preflight.exe'
    if (-not (Test-Path -LiteralPath $preflightExecutable -PathType Leaf)) {
        throw "Published preflight executable is missing: $preflightExecutable"
    }

    $diagnosticsTarget = Join-Path $publishDirectory 'diagnostics'
    New-Item -ItemType Directory -Path $diagnosticsTarget -Force | Out-Null
    foreach ($child in Get-ChildItem -LiteralPath $preflightPublishDirectory -Force) {
        Copy-Item -LiteralPath $child.FullName -Destination $diagnosticsTarget -Recurse -Force
    }
}

if ($openCodeIncluded) {
    $publishedManifest = Copy-OpenCodePayloadToPublish
    # AssemblyMetadata stores UTF-8 serialized strings in the custom attribute blob.
    # Read the blob marker without loading a .NET 8 assembly into Windows PowerShell.
    $expectedKitAttribute = [string][char]1 + [char]0 + [char]13 + 'OpenCodeKitId' +
        [char]$openCodeKitId.Length + $openCodeKitId + [char]0 + [char]0
    $desktopBytes = [IO.File]::ReadAllBytes((Join-Path $publishDirectory 'HUB.Desktop.dll'))
    $desktopMetadata = [Text.Encoding]::ASCII.GetString($desktopBytes)
    if ($publishedManifest.kit.kitId -cne $openCodeKitId -or
        -not $desktopMetadata.Contains($expectedKitAttribute)) {
        throw 'Published OpenCode manifest kit does not match the desktop publish input.'
    }
    if ($OnDemandAgent) {
        $agentFiles = @($publishedManifest.runtimeFiles | Where-Object { $_.path.Replace('\', '/') -notlike 'ocr/*' })
        $ocrFiles = @($publishedManifest.runtimeFiles | Where-Object { $_.path.Replace('\', '/') -like 'ocr/*' })
        New-OpenCodeRuntimePackage 'Agent' $agentFiles
        New-OpenCodeRuntimePackage 'OCR' $ocrFiles
    }
    $openCodeGuiTarget = Join-Path $publishDirectory 'opencode-public\opencode-gui'
    New-Item -ItemType Directory -Path $openCodeGuiTarget -Force | Out-Null
    foreach ($child in Get-ChildItem -LiteralPath $openCodeGuiSource -Force) {
        Copy-Item -LiteralPath $child.FullName -Destination $openCodeGuiTarget -Recurse -Force
    }
    Assert-OpenCodeGuiBuild $repoRoot $openCodeGuiTarget
}

$requiredFiles = @(
    'HUB.Desktop.exe',
    'HUB.Desktop.dll',
    'appsettings.json',
    'Microsoft.Web.WebView2.Core.dll',
    'WebView2Loader.dll',
    'Microsoft.WindowsAppRuntime.dll',
    'Microsoft.WindowsAppRuntime.pri'
)
if (-not $isDiagnostic) {
    $requiredFiles += @(
        'HUB.Desktop.UpdateRunner.exe',
        'HUB.Desktop.UpdateRunner.exe.sha256'
    )
}
if ($openCodeIncluded) {
    $openCodeFiles = @(
        'opencode\artifact-manifest.json',
        'opencode-public\opencode-gui\index.html'
    )
    if ($OnDemandAgent) {
        $openCodeFiles += @('opencode\agent-package.json', 'opencode\ocr-package.json')
    } else {
        $openCodeFiles += @('opencode\runtime\bun.exe', 'opencode\runtime\pipe-shim.js')
    }
    $requiredFiles += $openCodeFiles
}
if ($isDiagnostic) {
    $requiredFiles += 'diagnostics\HUBIT.Assistant.Preflight.exe'
}
foreach ($requiredFile in $requiredFiles) {
    $requiredPath = Join-Path $publishDirectory $requiredFile
    if (-not (Test-Path -LiteralPath $requiredPath -PathType Leaf)) {
        throw "Published output is missing $requiredFile"
    }
}

$forbiddenFiles = @(Get-ChildItem -LiteralPath $publishDirectory -File -Recurse | Where-Object {
    $_.Extension -in @('.pdb', '.pfx', '.p12', '.key', '.pem') -or
    $_.Name.EndsWith('.partial', [System.StringComparison]::OrdinalIgnoreCase) -or
    $_.Name.EndsWith('.tmp', [System.StringComparison]::OrdinalIgnoreCase)
})
if ($forbiddenFiles.Count -gt 0) {
    throw "Forbidden files are present in publish output: $($forbiddenFiles.Name -join ', ')"
}

$payloadManifestPath = Join-Path $publishDirectory 'manifests\payload-manifest.json'
$payloadManifestArguments = @{
    PayloadRoot = $publishDirectory
    OutputPath = $payloadManifestPath
    ProductName = $productName
    ProductVersion = $version
    TargetFramework = $targetFramework
    Configuration = $Configuration
    InstallerFlavor = $InstallerFlavor
    RuntimeIdentifier = $runtimeIdentifier
    RepoRoot = $repoRoot
}
if ($openCodeIncluded) {
    $payloadManifestArguments.OpenCodeManifestPath = Join-Path $publishDirectory 'opencode\artifact-manifest.json'
}
if ($isDiagnostic) {
    $payloadManifestArguments.PreflightVersion = $preflightVersion
}
$payloadManifest = & $payloadManifestScript @payloadManifestArguments

New-Item -ItemType Directory -Path $packageDirectory -Force | Out-Null
foreach ($target in @($stagingDirectory, $archivePath, $checksumPath)) {
    Assert-PackageChildPath $target
    if (Test-Path -LiteralPath $target) {
        Remove-Item -LiteralPath $target -Recurse -Force
    }
}

New-Item -ItemType Directory -Path $stagingDirectory | Out-Null
Copy-Item -Path (Join-Path $publishDirectory '*') -Destination $stagingDirectory -Recurse -Force
Copy-Item -LiteralPath $packageReadme -Destination (Join-Path $stagingDirectory 'README.txt') -Force
Compress-Archive -LiteralPath $stagingDirectory -DestinationPath $archivePath -CompressionLevel Optimal

Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = [System.IO.Compression.ZipFile]::OpenRead($archivePath)
try {
    $archiveEntries = @($archive.Entries | ForEach-Object { $_.FullName.Replace('\', '/') })
    $requiredArchiveEntries = @(
        "$packageName/HUB.Desktop.exe",
        "$packageName/appsettings.json",
        "$packageName/WebView2Loader.dll",
        "$packageName/Microsoft.WindowsAppRuntime.dll",
        "$packageName/Microsoft.WindowsAppRuntime.pri",
        "$packageName/manifests/payload-manifest.json",
        "$packageName/manifests/payload-manifest.json.sha256",
        "$packageName/README.txt"
    )
    if (-not $isDiagnostic) {
        $requiredArchiveEntries += @(
            "$packageName/HUB.Desktop.UpdateRunner.exe",
            "$packageName/HUB.Desktop.UpdateRunner.exe.sha256"
        )
    }
    if ($openCodeIncluded) {
        foreach ($file in $openCodeFiles) {
            $requiredArchiveEntries += "$packageName/$($file.Replace('\', '/'))"
        }
        if ($OnDemandAgent -and ($archiveEntries -like "$packageName/opencode/runtime/*")) {
            throw 'On-demand Desktop archive must not contain opencode/runtime.'
        }
    }
    if ($isDiagnostic) {
        $requiredArchiveEntries += "$packageName/diagnostics/HUBIT.Assistant.Preflight.exe"
    }

    foreach ($requiredEntry in $requiredArchiveEntries) {
        if ($archiveEntries -notcontains $requiredEntry) {
            throw "Package archive is missing $requiredEntry"
        }
    }

    if ($archiveEntries | Where-Object { $_.EndsWith('.pdb', [System.StringComparison]::OrdinalIgnoreCase) }) {
        throw 'Package archive must not contain debug symbols'
    }
}
finally {
    $archive.Dispose()
}

$archiveHash = Get-FileHash -LiteralPath $archivePath -Algorithm SHA256
"$($archiveHash.Hash.ToLowerInvariant())  $([System.IO.Path]::GetFileName($archivePath))" |
    Set-Content -LiteralPath $checksumPath -Encoding ascii

$publishedFiles = Get-ChildItem -LiteralPath $publishDirectory -File -Recurse
$publishedBytes = ($publishedFiles | Measure-Object -Property Length -Sum).Sum

[pscustomobject]@{
    Version = $version
    InstallerFlavor = $InstallerFlavor
    Runtime = $runtimeIdentifier
    Files = $publishedFiles.Count
    PublishedMiB = [math]::Round($publishedBytes / 1MB, 2)
    ArchiveMiB = [math]::Round((Get-Item -LiteralPath $archivePath).Length / 1MB, 2)
    Archive = $archivePath
    SHA256 = $archiveHash.Hash.ToLowerInvariant()
    PayloadManifest = $payloadManifest.Path
    PayloadManifestSHA256 = $payloadManifest.SHA256
}
