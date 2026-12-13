[CmdletBinding()]
param(
    [ValidateSet('Release')]
    [string]$Configuration = 'Release',
    [ValidateSet('NotSigned', 'Valid')]
    [string]$ExpectedAuthenticodeStatus = 'NotSigned',
    [ValidateSet('Stable', 'Offline')]
    [string]$Distribution = 'Stable',
    [switch]$OnDemandAgent
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
$projectPath = Join-Path $repoRoot 'desktop\Hub.Desktop\Hub.Desktop.csproj'
$publishProfilePath = Join-Path $repoRoot 'desktop\Hub.Desktop\Properties\PublishProfiles\win-x64.pubxml'
$inspectMsiScript = Join-Path $PSScriptRoot 'inspect-msi.ps1'
$projectDocument = [xml](Get-Content -Raw -LiteralPath $projectPath)
$publishProfileDocument = [xml](Get-Content -Raw -LiteralPath $publishProfilePath)
$version = $projectDocument.SelectSingleNode('/Project/PropertyGroup/Version').InnerText
$windowsAppSdkSelfContained =
    $projectDocument.SelectSingleNode('/Project/PropertyGroup/WindowsAppSDKSelfContained').InnerText
$windowsAppSdkBootstrapInitialize =
    $projectDocument.SelectSingleNode('/Project/PropertyGroup/WindowsAppSdkBootstrapInitialize').InnerText
$publishProfileWindowsAppSdkSelfContained =
    $publishProfileDocument.SelectSingleNode('/Project/PropertyGroup/WindowsAppSDKSelfContained').InnerText
$targetFramework = $projectDocument.SelectSingleNode('/Project/PropertyGroup/TargetFramework').InnerText
$runtimeIdentifier = 'win-x64'
$outputRoot = Join-Path (Split-Path -Parent $projectPath) "bin\$Configuration\$targetFramework\$runtimeIdentifier"
$publishDirectory = Join-Path $outputRoot 'publish'
$packageDirectory = Join-Path $outputRoot 'package'
$setupPath = Join-Path $packageDirectory "HUB-Desktop-Setup-$version-$runtimeIdentifier.exe"
$msiPath = Join-Path $packageDirectory "HUB-Desktop-$version-$runtimeIdentifier.msi"
$archivePath = Join-Path $packageDirectory "HUB-Desktop-$version-$runtimeIdentifier.zip"
$prerequisiteInventoryPath = Join-Path $packageDirectory 'HUB-Desktop-prerequisites.json'
$policyArchivePath = Join-Path $packageDirectory 'HUB-Desktop-Policy-Templates.zip'
$sbomPath = Join-Path $packageDirectory "HUB-Desktop-$version-$runtimeIdentifier.cdx.json"
$payloadManifestPath = Join-Path $publishDirectory 'manifests\payload-manifest.json'
$expectedUpgradeCode = '{E6CBB09A-A4C5-458B-995B-544B999F4A1F}'

function Assert-File([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw "Required release file is missing: $Path"
    }
}

function Assert-Sha256Sidecar([string]$Path) {
    $sidecarPath = "$Path.sha256"
    Assert-File $sidecarPath
    $line = (Get-Content -LiteralPath $sidecarPath -Raw -Encoding ascii).Trim()
    if ($line -notmatch '^([0-9a-f]{64})  ([^\\/]+)$') {
        throw "Invalid SHA-256 sidecar format: $sidecarPath"
    }
    if (-not $Matches[2].Equals(
            [IO.Path]::GetFileName($Path),
            [StringComparison]::Ordinal)) {
        throw "SHA-256 sidecar references a different file: $sidecarPath"
    }

    $actual = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
    if (-not $actual.Equals($Matches[1], [StringComparison]::Ordinal)) {
        throw "SHA-256 mismatch: $Path"
    }
    return $actual
}

function Assert-RuntimePackage([string]$Component, [string]$KitId, [object[]]$RuntimeFiles) {
    $descriptorPath = Join-Path $publishDirectory "opencode\$($Component.ToLowerInvariant())-package.json"
    Assert-File $descriptorPath
    $descriptor = Get-Content -LiteralPath $descriptorPath -Raw -Encoding utf8 | ConvertFrom-Json
    $fileName = "HUB-$Component-$KitId-$runtimeIdentifier.zip"
    if ($KitId -cnotmatch '^kit-\d{8}-\d{6}-[a-f0-9]{8}$' -or
        ($descriptor.schemaVersion -isnot [int] -and $descriptor.schemaVersion -isnot [long]) -or
        $descriptor.schemaVersion -ne 1 -or $KitId -cne $descriptor.kitId -or
        $fileName -cne $descriptor.fileName -or
        ($descriptor.sizeBytes -isnot [int] -and $descriptor.sizeBytes -isnot [long])) {
        throw "$Component package descriptor does not match the selected kit."
    }

    $path = Join-Path $packageDirectory $fileName
    Assert-File $path
    $size = (Get-Item -LiteralPath $path).Length
    if ($size -le 0 -or $size -gt 1GB -or $size -ne $descriptor.sizeBytes -or
        (Assert-Sha256Sidecar $path) -ne $descriptor.sha256) {
        throw "$Component package size or SHA-256 mismatch: $path"
    }

    Assert-ArchivePayload $Component $path $RuntimeFiles
}

function Assert-ArchivePayload([string]$Component, [string]$Path, [object[]]$RuntimeFiles, [string]$Prefix = '') {
    $directories = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    $remaining = [Collections.Generic.Dictionary[string,object]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($file in $RuntimeFiles) {
        $remaining.Add($file.path, $file)
        if ($Prefix) {
            $directory = $Prefix + $file.path
            while ($directory.LastIndexOf('/') -ge 0) {
                $directory = $directory.Substring(0, $directory.LastIndexOf('/'))
                if (!$directories.Add($directory + '/')) { break }
            }
        }
    }
    $archive = [IO.Compression.ZipFile]::OpenRead($path)
    try {
        foreach ($entry in $archive.Entries) {
            $name = $entry.FullName
            # Compress-Archive emits optional parent directories and Windows separators.
            # Agent and OCR packages have no prefix and still require exact file names.
            if ($Prefix) {
                $name = $name.Replace('\', '/')
                if ($entry.Length -eq 0 -and $directories.Remove($name)) { continue }
                if (!$name.StartsWith($Prefix, [StringComparison]::Ordinal)) {
                    throw "Unexpected Desktop ZIP root: $name"
                }
                $name = $name.Substring($Prefix.Length)
            }
            $expected = $remaining[$name]
            if (!$entry.Name -or !$expected -or $name -cne $expected.path) {
                throw "Unexpected or duplicate $Component ZIP entry: $name"
            }
            [void]$remaining.Remove($name)
            if ($entry.Length -ne $expected.sizeBytes) {
                throw "$Component ZIP entry size mismatch: $name"
            }
            $stream = $entry.Open()
            try {
                if ((Get-FileHash -InputStream $stream -Algorithm SHA256).Hash -ne $expected.sha256) {
                    throw "$Component ZIP entry SHA-256 mismatch: $name"
                }
            }
            finally { $stream.Dispose() }
        }
        if ($remaining.Count) {
            throw "$Component ZIP is missing files: $($remaining.Keys -join ', ')"
        }
    }
    finally { $archive.Dispose() }
}

function Assert-AuthenticodeStatus([string]$Path) {
    $signature = Get-AuthenticodeSignature -LiteralPath $Path
    if (-not $signature.Status.ToString().Equals(
            $ExpectedAuthenticodeStatus,
            [StringComparison]::Ordinal)) {
        throw "Unexpected Authenticode status for $Path`: $($signature.Status); expected $ExpectedAuthenticodeStatus"
    }

    if ($ExpectedAuthenticodeStatus -eq 'Valid' -and $null -eq $signature.SignerCertificate) {
        throw "Authenticode signer certificate is missing: $Path"
    }
}

if ($version -notmatch '^[0-9]+\.[0-9]+\.[0-9]+$') {
    throw "Desktop version must use major.minor.patch: $version"
}

if ($windowsAppSdkSelfContained -ne 'true' -or
    $windowsAppSdkBootstrapInitialize -ne 'false' -or
    $publishProfileWindowsAppSdkSelfContained -ne 'true') {
    throw 'Desktop must use self-contained Windows App SDK without the DDLM bootstrapper.'
}

foreach ($path in @($setupPath, $msiPath, $archivePath, $policyArchivePath, $sbomPath, $payloadManifestPath)) {
    Assert-File $path
}
Assert-File $prerequisiteInventoryPath
$payloadManifestSha256 = Assert-Sha256Sidecar $payloadManifestPath

$prerequisites = Get-Content -LiteralPath $prerequisiteInventoryPath -Raw -Encoding utf8 |
    ConvertFrom-Json
$expectedPrerequisiteFiles = @(
    'VC_redist.x64.exe',
    'MicrosoftEdgeWebview2Setup.exe',
    'WindowsAppRuntimeInstall-x64.exe'
)
if ($prerequisites.Count -ne $expectedPrerequisiteFiles.Count) {
    throw "Unexpected prerequisite inventory count: $($prerequisites.Count)"
}
foreach ($prerequisite in $prerequisites) {
    if ($expectedPrerequisiteFiles -notcontains $prerequisite.file_name -or
        $prerequisite.sha256 -notmatch '^[0-9a-f]{64}$' -or
        [string]::IsNullOrWhiteSpace($prerequisite.name)) {
        throw "Invalid prerequisite inventory entry"
    }
}

$setupInfo = Get-Item -LiteralPath $setupPath
# Installed clients cap update manifests at 500 MiB. Offline validation is
# explicitly separate and never changes what publish-update.ps1 can publish.
$setupLimit = if ($Distribution -eq 'Offline') { 1GB } else { 480MB }
if ($setupInfo.Length -le 0 -or $setupInfo.Length -gt $setupLimit) {
    throw "Desktop Setup size is outside the $Distribution limit of $($setupLimit / 1MB) MiB: $($setupInfo.Length)"
}

$setupSha256 = Assert-Sha256Sidecar $setupPath
$msiSha256 = Assert-Sha256Sidecar $msiPath
$archiveSha256 = Assert-Sha256Sidecar $archivePath
$policyArchiveSha256 = Assert-Sha256Sidecar $policyArchivePath
$sbomSha256 = Assert-Sha256Sidecar $sbomPath
Assert-AuthenticodeStatus $setupPath
Assert-AuthenticodeStatus $msiPath

Add-Type -AssemblyName System.IO.Compression.FileSystem
$policyArchive = [System.IO.Compression.ZipFile]::OpenRead($policyArchivePath)
try {
    $policyEntries = @($policyArchive.Entries | ForEach-Object { $_.FullName.Replace('\', '/') })
    foreach ($requiredPolicyEntry in @('HUBDesktop.admx', 'ru-RU/HUBDesktop.adml')) {
        if ($policyEntries -notcontains $requiredPolicyEntry) {
            throw "Policy archive is missing $requiredPolicyEntry"
        }
    }
}
finally {
    $policyArchive.Dispose()
}

$sbomRaw = Get-Content -LiteralPath $sbomPath -Raw -Encoding utf8
$sbom = $sbomRaw | ConvertFrom-Json
if ($sbom.bomFormat -ne 'CycloneDX' -or
    $sbom.specVersion -ne '1.5' -or
    $sbom.serialNumber -notmatch '^urn:uuid:[0-9a-f-]{36}$' -or
    $sbom.metadata.component.name -ne 'HUB Desktop' -or
    $sbom.metadata.component.version -ne $version -or
    @($sbom.components).Count -lt 3) {
    throw 'Desktop CycloneDX SBOM metadata validation failed.'
}
$bomReferences = @($sbom.components | ForEach-Object { [string]$_.'bom-ref' })
if (@($bomReferences | Where-Object { [string]::IsNullOrWhiteSpace($_) }).Count -gt 0 -or
    @($bomReferences | Sort-Object -Unique).Count -ne $bomReferences.Count) {
    throw 'Desktop CycloneDX SBOM contains missing or duplicate bom-ref values.'
}
if ($sbomRaw.IndexOf($repoRoot, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or
    $sbomRaw -match '(?i)-----BEGIN (?:RSA |EC )?PRIVATE KEY-----|\.pfx|refresh_token|access_token') {
    throw 'Desktop CycloneDX SBOM contains an absolute workspace path or forbidden secret marker.'
}

$payloadManifestRaw = Get-Content -LiteralPath $payloadManifestPath -Raw -Encoding utf8
$payloadManifest = $payloadManifestRaw | ConvertFrom-Json
if ($payloadManifest.schemaVersion -ne 1 -or
    $payloadManifest.product.name -ne 'HUB Desktop' -or
    $payloadManifest.product.version -ne $version -or
    $payloadManifest.product.installerFlavor -ne 'Release' -or
    $payloadManifest.product.runtimeIdentifier -ne $runtimeIdentifier -or
    @($payloadManifest.files).Count -lt 100) {
    throw 'Desktop payload manifest metadata validation failed.'
}
if ($payloadManifestRaw.IndexOf($repoRoot, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or
    $payloadManifestRaw -match '(?i)-----BEGIN (?:RSA |EC )?PRIVATE KEY-----|refresh_token|access_token') {
    throw 'Desktop payload manifest contains an absolute workspace path or forbidden secret marker.'
}

$manifestEntries = @($payloadManifest.files)
foreach ($entry in $manifestEntries) {
    if ([string]::IsNullOrWhiteSpace([string]$entry.path) -or
        [string]$entry.sha256 -notmatch '^[0-9a-f]{64}$' -or
        [int64]$entry.sizeBytes -lt 0 -or
        [string]::IsNullOrWhiteSpace([string]$entry.sourceArtifact) -or
        [string]::IsNullOrWhiteSpace([string]$entry.sourceArtifactVersion) -or
        [string]::IsNullOrWhiteSpace([string]$entry.authenticode.status)) {
        throw "Invalid payload manifest entry: $($entry.path)"
    }
}
$manifestPathSet = @($manifestEntries | ForEach-Object { [string]$_.path })
if (@($manifestPathSet | Sort-Object -Unique).Count -ne $manifestPathSet.Count) {
    throw 'Desktop payload manifest contains duplicate paths.'
}
$selfReferentialManifestPaths = @(
    'manifests/payload-manifest.json',
    'manifests/payload-manifest.json.sha256'
)
$payloadByPath = [Collections.Generic.Dictionary[string,object]]::new([StringComparer]::Ordinal)
foreach ($entry in $manifestEntries) { $payloadByPath.Add($entry.path, $entry) }
$actualPayloadFiles = @(Get-ChildItem -LiteralPath $publishDirectory -File -Recurse -Force)
if ($actualPayloadFiles.Count -ne ($manifestEntries.Count + $selfReferentialManifestPaths.Count)) {
    throw 'Payload manifest file count does not match publish directory.'
}
foreach ($file in $actualPayloadFiles) {
    $relative = $file.FullName.Substring($publishDirectory.Length + 1).Replace('\', '/')
    if ($selfReferentialManifestPaths -ccontains $relative) { continue }
    $entry = $payloadByPath[$relative]
    if (!$entry -or $file.Length -ne $entry.sizeBytes -or
        (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash -ne $entry.sha256) {
        throw "Published file does not match payload manifest: $relative"
    }
}
if ($OnDemandAgent) {
    # A consistent ZIP and sidecar can still belong to a different build of this version.
    $extras = foreach ($relative in ($selfReferentialManifestPaths + 'README.txt')) {
        $extraRoot = if ($relative -eq 'README.txt') { Join-Path $repoRoot 'desktop\package' } else { $publishDirectory }
        $file = Get-Item -LiteralPath (Join-Path $extraRoot $relative)
        [pscustomobject]@{ path = $relative; sizeBytes = $file.Length; sha256 = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash }
    }
    $prefix = [IO.Path]::GetFileNameWithoutExtension($archivePath) + '/'
    Assert-ArchivePayload 'Desktop' $archivePath ($manifestEntries + $extras) $prefix
}
$msi = & $inspectMsiScript -Path $msiPath
$msiFileNames = @($msi.Files | ForEach-Object {
    $parts = ([string]$_).Split('|', 2)
    $parts[$parts.Count - 1]
})
# MSI FileName contains basenames, not paths. Check multiplicity as well:
# both fast and best language packs include a file named rus.traineddata.
$msiCounts = @{}
foreach ($name in $msiFileNames) { $msiCounts[$name]++ }
$kitManifest = Join-Path $repoRoot 'desktop\opencode-shim\artifact-manifest.json'
. (Join-Path $repoRoot 'desktop\opencode-gui\gui-integrity.ps1')
Assert-OpenCodeGuiBuild $repoRoot (Join-Path $publishDirectory 'opencode-public\opencode-gui')
if ((Get-FileHash -LiteralPath $kitManifest).Hash -ne
    (Get-FileHash -LiteralPath (Join-Path $publishDirectory 'opencode\artifact-manifest.json')).Hash) {
    throw 'Published OpenCode manifest does not match the selected kit.'
}
$kit = Get-Content -LiteralPath $kitManifest -Raw -Encoding utf8 | ConvertFrom-Json
$ocrFiles = @($kit.runtimeFiles | Where-Object { $_.path -like 'ocr/*' })
if (!$ocrFiles.Count) { throw 'The selected kit has no OCR payload.' }
$requiredRuntimeFiles = @(
    'bun.exe',
    'pipe-shim.js',
    'photon_rs_bg-bq08arze.wasm',
    'node_modules/@opencode/pty-win32-x64/package.json',
    'agent-tools/Hub.AgentTools.exe',
    'ocr/MANIFEST.json',
    'ocr/worker/Hub.Documents.Worker.exe',
    'ocr/worker/Hub.Documents.Worker.dll',
    'ocr/tessdata-fast/rus.traineddata',
    'ocr/tessdata-best/rus.traineddata',
    'ocr/models/ppocrv5-cyrillic/cyrillic_PP-OCRv5_mobile_rec.onnx'
)
$requiredOpenCodeFiles = @('opencode/artifact-manifest.json')
if ($OnDemandAgent) {
    $requiredOpenCodeFiles += @(
        'opencode/agent-package.json',
        'opencode/ocr-package.json',
        'opencode-public/opencode-gui/index.html'
    )
    if ((Test-Path -LiteralPath (Join-Path $publishDirectory 'opencode\runtime')) -or
        ($manifestPathSet -like 'opencode/runtime/*')) {
        throw 'On-demand release must not include an embedded OpenCode runtime.'
    }
    foreach ($relative in $requiredRuntimeFiles) {
        if ($kit.runtimeFiles.path -cnotcontains $relative) {
            throw "Selected kit is missing required runtime file: $relative"
        }
    }
    # Some runtime DLLs also ship with Desktop. Compare the full inventory
    # with multiplicities rather than forbidding those basenames outright.
    $expectedMsiPaths = $manifestPathSet + $selfReferentialManifestPaths
    if ($msiFileNames.Count -ne $expectedMsiPaths.Count) {
        throw 'On-demand MSI file count does not match the publish inventory.'
    }
    foreach ($relative in $expectedMsiPaths) {
        $leaf = [IO.Path]::GetFileName($relative)
        if ($msiCounts[$leaf] -lt 1) { throw "Missing on-demand MSI file: $relative" }
        $msiCounts[$leaf]--
    }
    $agentFiles = @($kit.runtimeFiles | Where-Object { $_.path -notlike 'ocr/*' })
    Assert-RuntimePackage 'Agent' $kit.kit.kitId $agentFiles
    Assert-RuntimePackage 'OCR' $kit.kit.kitId $ocrFiles
}
else {
    $requiredOpenCodeFiles += @($requiredRuntimeFiles | ForEach-Object { "opencode/runtime/$_" })
    foreach ($entry in $ocrFiles) {
        $relative = 'opencode/runtime/' + $entry.path
        $leaf = [IO.Path]::GetFileName($relative)
        if ($manifestPathSet -notcontains $relative -or $msiCounts[$leaf] -lt 1) {
            throw "Missing OCR component in release inventory: $relative"
        }
        $msiCounts[$leaf]--
        if ((Get-FileHash -LiteralPath (Join-Path $publishDirectory $relative)).Hash -ne $entry.sha256) {
            throw "OCR payload checksum mismatch: $relative"
        }
    }
}
foreach ($relative in $requiredOpenCodeFiles) {
    if ($manifestPathSet -notcontains $relative) {
        throw "Payload manifest is missing required OpenCode payload file: $relative"
    }
    Assert-File (Join-Path $publishDirectory $relative)
}
$requiredMsiFiles = @(
    'HUB.Desktop.exe',
    'Microsoft.WindowsAppRuntime.dll',
    'Microsoft.WindowsAppRuntime.pri',
    'artifact-manifest.json',
    'payload-manifest.json',
    'payload-manifest.json.sha256'
)
if (-not $OnDemandAgent) {
    $requiredMsiFiles += @('bun.exe', 'pipe-shim.js', 'photon_rs_bg-bq08arze.wasm', 'Hub.AgentTools.exe')
}
foreach ($requiredMsiFile in $requiredMsiFiles) {
    if ($msiFileNames -notcontains $requiredMsiFile) {
        throw "MSI payload is missing $requiredMsiFile"
    }
}
if ($msi.ProductName -ne 'HUB Desktop' -or
    $msi.ProductVersion -ne $version -or
    $msi.Manufacturer -ne 'HUB-IT' -or
    $msi.UpgradeCode -ne $expectedUpgradeCode -or
    $msi.ProductCode -notmatch '^\{[0-9A-Fa-f-]{36}\}$') {
    throw "MSI metadata validation failed: $($msi | ConvertTo-Json -Compress)"
}

$requiredPublishFiles = @(
    'HUB.Desktop.exe',
    'HUB.Desktop.dll',
    'HUB.Desktop.UpdateRunner.exe',
    'HUB.Desktop.UpdateRunner.exe.sha256',
    'appsettings.json',
    'Microsoft.Web.WebView2.Core.dll',
    'WebView2Loader.dll',
    'Microsoft.WindowsAppRuntime.dll',
    'Microsoft.WindowsAppRuntime.pri',
    'manifests\payload-manifest.json',
    'manifests\payload-manifest.json.sha256'
)
foreach ($fileName in $requiredPublishFiles) {
    Assert-File (Join-Path $publishDirectory $fileName)
}

$forbiddenFiles = @(Get-ChildItem -LiteralPath $publishDirectory -File -Recurse | Where-Object {
    $_.Extension -in @('.pdb', '.pfx', '.p12', '.key', '.pem') -or
    $_.Name.EndsWith('.partial', [StringComparison]::OrdinalIgnoreCase) -or
    $_.Name.EndsWith('.tmp', [StringComparison]::OrdinalIgnoreCase)
})
if ($forbiddenFiles.Count -gt 0) {
    throw "Forbidden files are present in publish output: $($forbiddenFiles.Name -join ', ')"
}

[pscustomobject]@{
    Version = $version
    Distribution = $Distribution
    OnDemandAgent = $OnDemandAgent.IsPresent
    SetupWithinStableLimit = $setupInfo.Length -le 480MB
    OcrFiles = $ocrFiles.Count
    Authenticode = $ExpectedAuthenticodeStatus
    Setup = $setupPath
    SetupSHA256 = $setupSha256
    MSI = $msiPath
    MSISHA256 = $msiSha256
    ProductCode = $msi.ProductCode
    UpgradeCode = $msi.UpgradeCode
    Archive = $archivePath
    ArchiveSHA256 = $archiveSha256
    PolicyTemplates = $policyArchivePath
    PolicyTemplatesSHA256 = $policyArchiveSha256
    SBOM = $sbomPath
    SBOMSHA256 = $sbomSha256
    SBOMComponents = @($sbom.components).Count
    PayloadManifest = $payloadManifestPath
    PayloadManifestSHA256 = $payloadManifestSha256
    PayloadManifestFiles = $manifestEntries.Count
}
