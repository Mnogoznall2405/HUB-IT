[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [string]$PayloadRoot,

    [Parameter(Mandatory)]
    [string]$OutputPath,

    [Parameter(Mandatory)]
    [string]$ProductName,

    [Parameter(Mandatory)]
    [string]$ProductVersion,

    [Parameter(Mandatory)]
    [string]$TargetFramework,

    [ValidateSet('Release')]
    [string]$Configuration = 'Release',

    [ValidateSet('Release', 'Diagnostic')]
    [string]$InstallerFlavor = 'Release',

    [ValidateSet('win-x64')]
    [string]$RuntimeIdentifier = 'win-x64',

    [string]$RepoRoot,

    [string]$OpenCodeManifestPath,

    [string]$PreflightVersion
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Assert-ChildPath([string]$Parent, [string]$Path) {
    $fullParent = [System.IO.Path]::GetFullPath($Parent).TrimEnd(
        [System.IO.Path]::DirectorySeparatorChar,
        [System.IO.Path]::AltDirectorySeparatorChar)
    $fullPath = [System.IO.Path]::GetFullPath($Path)
    if (-not $fullPath.StartsWith(
        $fullParent + [System.IO.Path]::DirectorySeparatorChar,
        [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Unsafe child path: $fullPath"
    }
}

function Get-RepoRelativePath([string]$Path) {
    if ([string]::IsNullOrWhiteSpace($Path)) {
        return $null
    }

    $fullPath = [System.IO.Path]::GetFullPath($Path)
    if (-not [string]::IsNullOrWhiteSpace($RepoRoot)) {
        $fullRepoRoot = [System.IO.Path]::GetFullPath($RepoRoot).TrimEnd(
            [System.IO.Path]::DirectorySeparatorChar,
            [System.IO.Path]::AltDirectorySeparatorChar)
        $prefix = $fullRepoRoot + [System.IO.Path]::DirectorySeparatorChar
        if ($fullPath.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) {
            return $fullPath.Substring($prefix.Length).Replace('\', '/')
        }
    }

    return 'external/' + [System.IO.Path]::GetFileName($fullPath)
}

function Get-RelativePayloadPath([string]$Root, [string]$Path) {
    $fullRoot = [System.IO.Path]::GetFullPath($Root).TrimEnd(
        [System.IO.Path]::DirectorySeparatorChar,
        [System.IO.Path]::AltDirectorySeparatorChar)
    $fullPath = [System.IO.Path]::GetFullPath($Path)
    $prefix = $fullRoot + [System.IO.Path]::DirectorySeparatorChar
    if (-not $fullPath.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Payload path escapes the payload root: $fullPath"
    }

    return $fullPath.Substring($prefix.Length).Replace('\', '/')
}

function Get-PayloadFileInfos([string]$Root) {
    $files = [System.Collections.Generic.List[System.IO.FileInfo]]::new()
    $pendingDirectories = [System.Collections.Generic.Stack[string]]::new()
    $pendingDirectories.Push($Root)

    while ($pendingDirectories.Count -gt 0) {
        $directory = $pendingDirectories.Pop()
        foreach ($entry in [System.IO.Directory]::EnumerateFileSystemEntries($directory)) {
            $attributes = [System.IO.File]::GetAttributes($entry)
            if (($attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
                throw "Payload path components must not be reparse points: $entry"
            }

            if (($attributes -band [System.IO.FileAttributes]::Directory) -ne 0) {
                $pendingDirectories.Push($entry)
                continue
            }

            if (($attributes -band ([System.IO.FileAttributes]::Offline -bor [System.IO.FileAttributes]::Device)) -ne 0 -or
                -not [System.IO.File]::Exists($entry)) {
                throw "Payload entry is not a regular file or directory: $entry"
            }

            $files.Add([System.IO.FileInfo]::new($entry))
        }
    }

    return $files.ToArray()
}

function Select-FirstNonEmpty([string[]]$Values) {
    foreach ($value in $Values) {
        if (-not [string]::IsNullOrWhiteSpace($value)) {
            return $value.Trim()
        }
    }

    return $null
}

function Get-OptionalProperty([object]$InputObject, [string]$Name) {
    if ($null -eq $InputObject) {
        return $null
    }

    $property = $InputObject.PSObject.Properties[$Name]
    if ($null -eq $property) {
        return $null
    }

    return $property.Value
}

function Get-PayloadFileType([string]$RelativePath) {
    $extension = [System.IO.Path]::GetExtension($RelativePath).ToLowerInvariant()
    switch ($extension) {
        '.exe' { return 'exe' }
        '.dll' { return 'dll' }
        '.js' { return 'js' }
        '.wasm' { return 'wasm' }
        '.json' { return 'json' }
        '.pri' { return 'resource-index' }
        '.png' { return 'image' }
        '.ico' { return 'image' }
        '.xml' { return 'xml' }
        '.txt' { return 'text' }
        '.sha256' { return 'checksum' }
        default { return 'asset' }
    }
}

function Get-AuthenticodeInventory([string]$Path) {
    $status = 'Unavailable'
    $signatureType = $null
    $isValid = $false
    $signerSubject = $null
    $signerIssuer = $null
    $signerThumbprint = $null
    $errorType = $null

    try {
        $signature = Get-AuthenticodeSignature -LiteralPath $Path -ErrorAction Stop
        $status = $signature.Status.ToString()
        $signatureType = $signature.SignatureType.ToString()
        $isValid = $signature.Status -eq [System.Management.Automation.SignatureStatus]::Valid
        if ($null -ne $signature.SignerCertificate) {
            $signerSubject = [string]$signature.SignerCertificate.Subject
            $signerIssuer = [string]$signature.SignerCertificate.Issuer
            $signerThumbprint = [string]$signature.SignerCertificate.Thumbprint
        }
    }
    catch {
        $errorType = $_.Exception.GetType().Name
    }

    return [ordered]@{
        status = $status
        signatureType = $signatureType
        isValid = $isValid
        signerSubject = $signerSubject
        signerIssuer = $signerIssuer
        signerThumbprint = $signerThumbprint
        errorType = $errorType
    }
}

function Get-SourceArtifactInfo(
    [string]$RelativePath,
    [System.Diagnostics.FileVersionInfo]$VersionInfo,
    [object]$OpenCodeManifest,
    [string]$DesktopVersion,
    [string]$PreflightProjectVersion) {
    $fileVersion = Select-FirstNonEmpty @([string]$VersionInfo.FileVersion)
    $productVersion = Select-FirstNonEmpty @([string]$VersionInfo.ProductVersion)
    $productName = Select-FirstNonEmpty @([string]$VersionInfo.ProductName)
    $opencodeVersion = Select-FirstNonEmpty @([string](Get-OptionalProperty (Get-OptionalProperty $OpenCodeManifest 'opencode') 'version'), 'unknown')
    $opencodeCommit = Select-FirstNonEmpty @([string](Get-OptionalProperty (Get-OptionalProperty $OpenCodeManifest 'opencode') 'commit'))
    $bunVersion = Select-FirstNonEmpty @([string](Get-OptionalProperty (Get-OptionalProperty $OpenCodeManifest 'bun') 'version'), 'unknown')
    $ptyVersion = Select-FirstNonEmpty @([string](Get-OptionalProperty (Get-OptionalProperty $OpenCodeManifest 'pty') 'version'), 'unknown')
    $artifactSet = Select-FirstNonEmpty @([string](Get-OptionalProperty $OpenCodeManifest 'artifactSet'), 'hub-opencode-pipe-shim')

    $artifact = $null
    $version = $null
    $revision = $null
    $evidence = $null

    if ($RelativePath.StartsWith('opencode/runtime/', [System.StringComparison]::OrdinalIgnoreCase)) {
        $runtimeRelativePath = $RelativePath.Substring('opencode/runtime/'.Length)
        $evidence = 'opencode-artifact-manifest'
        if ($runtimeRelativePath.Equals('bun.exe', [System.StringComparison]::OrdinalIgnoreCase)) {
            $artifact = 'bun'
            $version = $bunVersion
        }
        elseif ($runtimeRelativePath.Equals('pipe-shim.js', [System.StringComparison]::OrdinalIgnoreCase)) {
            $artifact = $artifactSet + '/pipe-shim'
            $version = $opencodeVersion
            $revision = $opencodeCommit
        }
        elseif ($runtimeRelativePath.StartsWith('node_modules/@opencode/pty-win32-x64/', [System.StringComparison]::OrdinalIgnoreCase)) {
            $artifact = '@opencode/pty-win32-x64'
            $version = $ptyVersion
        }
        elseif ($runtimeRelativePath.StartsWith('agent-tools/', [System.StringComparison]::OrdinalIgnoreCase)) {
            $artifact = 'Hub.AgentTools'
            $version = Select-FirstNonEmpty @($productVersion, $fileVersion, 'unknown')
        }
        else {
            $artifact = $artifactSet
            $version = $opencodeVersion
            $revision = $opencodeCommit
        }
    }
    elseif ($RelativePath.Equals('opencode/artifact-manifest.json', [System.StringComparison]::OrdinalIgnoreCase)) {
        $artifact = $artifactSet + '/artifact-manifest'
        $version = $opencodeVersion
        $revision = $opencodeCommit
        $evidence = 'opencode-artifact-manifest'
    }
    elseif ($RelativePath.StartsWith('diagnostics/', [System.StringComparison]::OrdinalIgnoreCase)) {
        $artifact = 'HUBIT.Assistant.Preflight'
        $version = Select-FirstNonEmpty @($PreflightProjectVersion, $productVersion, $fileVersion, 'unknown')
        $evidence = 'preflight-project'
    }
    elseif ($RelativePath.StartsWith('HUB.Desktop.UpdateRunner', [System.StringComparison]::OrdinalIgnoreCase)) {
        $artifact = 'HUB.Desktop.UpdateRunner'
        $version = $DesktopVersion
        $evidence = 'desktop-project'
    }
    elseif ($RelativePath.Equals('appsettings.json', [System.StringComparison]::OrdinalIgnoreCase) -or
        $RelativePath.StartsWith('HUB.Desktop', [System.StringComparison]::OrdinalIgnoreCase)) {
        $artifact = 'HUB.Desktop'
        $version = $DesktopVersion
        $evidence = 'desktop-project'
    }
    elseif (-not [string]::IsNullOrWhiteSpace($productName)) {
        $artifact = $productName
        $version = Select-FirstNonEmpty @($productVersion, $fileVersion, $DesktopVersion)
        $evidence = 'file-version-info'
    }
    else {
        $artifact = 'HUB.Desktop self-contained payload'
        $version = $DesktopVersion
        $evidence = 'desktop-project'
    }

    if ([string]::IsNullOrWhiteSpace($artifact) -or [string]::IsNullOrWhiteSpace($version)) {
        throw "Unable to determine source artifact identity for payload file: $RelativePath"
    }

    return [ordered]@{
        artifact = $artifact
        version = $version
        revision = $revision
        evidence = $evidence
    }
}

$resolvedPayloadRoot = (Resolve-Path -LiteralPath $PayloadRoot -ErrorAction Stop).Path
Assert-ChildPath $resolvedPayloadRoot $OutputPath
if (-not [string]::IsNullOrWhiteSpace($RepoRoot)) {
    Assert-ChildPath $RepoRoot $resolvedPayloadRoot
}

$resolvedOutputPath = [System.IO.Path]::GetFullPath($OutputPath)
$outputFileName = [System.IO.Path]::GetFileName($resolvedOutputPath)
if ($outputFileName -ne 'payload-manifest.json') {
    throw "Payload manifest output must be named payload-manifest.json: $resolvedOutputPath"
}

$opencodeManifest = $null
$opencodeManifestEvidence = $null
$opencodeManifestHash = $null
if (-not [string]::IsNullOrWhiteSpace($OpenCodeManifestPath)) {
    if (-not (Test-Path -LiteralPath $OpenCodeManifestPath -PathType Leaf)) {
        throw "OpenCode artifact manifest is missing: $OpenCodeManifestPath"
    }
    $opencodeManifest = Get-Content -LiteralPath $OpenCodeManifestPath -Raw -Encoding utf8 | ConvertFrom-Json
    $opencodeManifestEvidence = Get-RepoRelativePath $OpenCodeManifestPath
    $opencodeManifestHash = (Get-FileHash -LiteralPath $OpenCodeManifestPath -Algorithm SHA256).Hash.ToLowerInvariant()
}

$excludedManifestPaths = @(
    'manifests/payload-manifest.json',
    'manifests/payload-manifest.json.sha256'
)
$payloadFiles = @(Get-PayloadFileInfos $resolvedPayloadRoot | Where-Object {
    $relative = Get-RelativePayloadPath $resolvedPayloadRoot $_.FullName
    $excludedManifestPaths -notcontains $relative
})
$payloadFiles = @($payloadFiles | Sort-Object { (Get-RelativePayloadPath $resolvedPayloadRoot $_.FullName) })

if ($payloadFiles.Count -eq 0) {
    throw "Payload root contains no files: $resolvedPayloadRoot"
}

$fileEntries = [System.Collections.Generic.List[object]]::new()
$seenPaths = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
foreach ($file in $payloadFiles) {
    $relativePath = Get-RelativePayloadPath $resolvedPayloadRoot $file.FullName
    if (-not $seenPaths.Add($relativePath)) {
        throw "Duplicate payload relative path: $relativePath"
    }

    $sha256 = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    $versionInfo = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($file.FullName)
    $inventoryFileVersion = Select-FirstNonEmpty @([string]$versionInfo.FileVersion)
    $inventoryProductVersion = Select-FirstNonEmpty @([string]$versionInfo.ProductVersion)
    $source = Get-SourceArtifactInfo `
        -RelativePath $relativePath `
        -VersionInfo $versionInfo `
        -OpenCodeManifest $opencodeManifest `
        -DesktopVersion $ProductVersion `
        -PreflightProjectVersion $PreflightVersion

    $fileEntries.Add([ordered]@{
        path = $relativePath
        sizeBytes = $file.Length
        sha256 = $sha256
        fileType = Get-PayloadFileType $relativePath
        fileVersion = $inventoryFileVersion
        productVersion = $inventoryProductVersion
        sourceArtifact = $source.artifact
        sourceArtifactVersion = $source.version
        sourceArtifactRevision = $source.revision
        sourceArtifactEvidence = $source.evidence
        authenticode = Get-AuthenticodeInventory $file.FullName
    })
}

$hasOpenCodeRuntime = @($fileEntries | Where-Object {
    [string]$_.path -like 'opencode/runtime/*'
}).Count -gt 0
if ($hasOpenCodeRuntime -and $null -eq $opencodeManifest) {
    throw 'Payload contains opencode/runtime files, but no OpenCode artifact manifest was supplied.'
}

$requiredRuntimePaths = @(
    'opencode/runtime/bun.exe',
    'opencode/runtime/pipe-shim.js'
)
if ($hasOpenCodeRuntime) {
    foreach ($requiredRuntimePath in $requiredRuntimePaths) {
        if (-not $seenPaths.Contains($requiredRuntimePath)) {
            throw "Payload manifest is missing required OpenCode runtime file: $requiredRuntimePath"
        }
    }
}

$sourceArtifacts = [System.Collections.Generic.List[object]]::new()
$sourceArtifacts.Add([ordered]@{
    id = 'HUB.Desktop'
    kind = 'desktop-shell'
    version = $ProductVersion
    evidence = 'desktop/Hub.Desktop/Hub.Desktop.csproj'
})
if ($null -ne $opencodeManifest) {
    $opencodeInfo = Get-OptionalProperty $opencodeManifest 'opencode'
    $bunInfo = Get-OptionalProperty $opencodeManifest 'bun'
    $ptyInfo = Get-OptionalProperty $opencodeManifest 'pty'
    $sourceArtifacts.Add([ordered]@{
        id = [string](Get-OptionalProperty $opencodeManifest 'artifactSet')
        kind = 'opencode-runtime'
        version = [string](Get-OptionalProperty $opencodeInfo 'version')
        revision = [string](Get-OptionalProperty $opencodeInfo 'commit')
        evidence = $opencodeManifestEvidence
        sha256 = $opencodeManifestHash
    })
    $sourceArtifacts.Add([ordered]@{
        id = 'bun'
        kind = 'opencode-runtime-dependency'
        version = [string](Get-OptionalProperty $bunInfo 'version')
        evidence = $opencodeManifestEvidence
    })
    $sourceArtifacts.Add([ordered]@{
        id = '@opencode/pty-win32-x64'
        kind = 'opencode-runtime-dependency'
        version = [string](Get-OptionalProperty $ptyInfo 'version')
        evidence = $opencodeManifestEvidence
    })
}
if (-not [string]::IsNullOrWhiteSpace($PreflightVersion)) {
    $sourceArtifacts.Add([ordered]@{
        id = 'HUBIT.Assistant.Preflight'
        kind = 'diagnostics'
        version = $PreflightVersion
        evidence = 'desktop/Hub.Assistant.Preflight/Hub.Assistant.Preflight.csproj'
    })
}

$totalBytes = [int64]0
foreach ($entry in $fileEntries) {
    $totalBytes += [int64]$entry['sizeBytes']
}
$manifest = [ordered]@{
    schemaVersion = 1
    generatedUtc = [DateTime]::UtcNow.ToString('o')
    product = [ordered]@{
        name = $ProductName
        version = $ProductVersion
        configuration = $Configuration
        installerFlavor = $InstallerFlavor
        targetFramework = $TargetFramework
        runtimeIdentifier = $RuntimeIdentifier
    }
    inventoryRules = [ordered]@{
        fileCoverage = 'all regular files in the payload root except the self-referential payload manifest and its SHA-256 sidecar'
        excludedPaths = $excludedManifestPaths
        pathsUseForwardSlashes = $true
        sha256LowerHex = $true
    }
    sourceArtifacts = @($sourceArtifacts)
    files = @($fileEntries)
    summary = [ordered]@{
        fileCount = $fileEntries.Count
        totalBytes = [int64]$totalBytes
    }
}

$json = $manifest | ConvertTo-Json -Depth 12
if ($json.IndexOf($resolvedPayloadRoot, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -or
    (-not [string]::IsNullOrWhiteSpace($RepoRoot) -and $json.IndexOf([System.IO.Path]::GetFullPath($RepoRoot), [System.StringComparison]::OrdinalIgnoreCase) -ge 0)) {
    throw 'Payload manifest contains an absolute workspace path.'
}

foreach ($entry in $fileEntries) {
    if ([string]::IsNullOrWhiteSpace([string]$entry.path) -or
        [string]::IsNullOrWhiteSpace([string]$entry.sha256) -or
        [string]$entry.sha256 -notmatch '^[0-9a-f]{64}$' -or
        [string]::IsNullOrWhiteSpace([string]$entry.sourceArtifact) -or
        [string]::IsNullOrWhiteSpace([string]$entry.sourceArtifactVersion) -or
        [string]::IsNullOrWhiteSpace([string]$entry.authenticode.status)) {
        throw "Payload manifest entry validation failed for $($entry.path)"
    }
}

$outputDirectory = Split-Path -Parent $resolvedOutputPath
New-Item -ItemType Directory -Path $outputDirectory -Force | Out-Null
[System.IO.File]::WriteAllText($resolvedOutputPath, $json, [System.Text.UTF8Encoding]::new($false))
$manifestHash = (Get-FileHash -LiteralPath $resolvedOutputPath -Algorithm SHA256).Hash.ToLowerInvariant()
"$manifestHash  $outputFileName" |
    Set-Content -LiteralPath "$resolvedOutputPath.sha256" -Encoding ascii

[pscustomobject]@{
    Path = $resolvedOutputPath
    SHA256 = $manifestHash
    Files = $fileEntries.Count
    TotalBytes = [int64]$totalBytes
}
