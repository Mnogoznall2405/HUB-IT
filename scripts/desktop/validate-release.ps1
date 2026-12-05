[CmdletBinding()]
param(
    [ValidateSet('Release')]
    [string]$Configuration = 'Release',
    [ValidateSet('NotSigned', 'Valid')]
    [string]$ExpectedAuthenticodeStatus = 'NotSigned'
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
if ($setupInfo.Length -le 0 -or $setupInfo.Length -gt 480MB) {
    throw "Desktop Setup size is outside the release limit of 480 MiB: $($setupInfo.Length)"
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
$actualPayloadPaths = @(Get-ChildItem -LiteralPath $publishDirectory -File -Recurse | ForEach-Object {
    $_.FullName.Substring($publishDirectory.Length + 1).Replace('\', '/')
} | Where-Object { $selfReferentialManifestPaths -notcontains $_ })
if ($actualPayloadPaths.Count -ne $manifestPathSet.Count) {
    throw "Payload manifest file count mismatch: manifest=$($manifestPathSet.Count), publish=$($actualPayloadPaths.Count)"
}
foreach ($actualPayloadPath in $actualPayloadPaths) {
    if ($manifestPathSet -notcontains $actualPayloadPath) {
        throw "Payload manifest does not inventory publish file: $actualPayloadPath"
    }
}
foreach ($requiredManifestedPayload in @(
    'opencode/artifact-manifest.json',
    'opencode/runtime/bun.exe',
    'opencode/runtime/pipe-shim.js',
    'opencode/runtime/photon_rs_bg-bq08arze.wasm',
    'opencode/runtime/node_modules/@opencode/pty-win32-x64/package.json',
    'opencode/runtime/agent-tools/Hub.AgentTools.exe'
)) {
    if ($manifestPathSet -notcontains $requiredManifestedPayload) {
        throw "Payload manifest is missing required OpenCode payload file: $requiredManifestedPayload"
    }
}

$msi = & $inspectMsiScript -Path $msiPath
$msiFileNames = @($msi.Files | ForEach-Object {
    $parts = ([string]$_).Split('|', 2)
    $parts[$parts.Count - 1]
})
foreach ($requiredMsiFile in @(
    'HUB.Desktop.exe',
    'Microsoft.WindowsAppRuntime.dll',
    'Microsoft.WindowsAppRuntime.pri',
    'artifact-manifest.json',
    'bun.exe',
    'pipe-shim.js',
    'photon_rs_bg-bq08arze.wasm',
    'Hub.AgentTools.exe',
    'payload-manifest.json',
    'payload-manifest.json.sha256'
)) {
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
    'opencode\artifact-manifest.json',
    'opencode\runtime\bun.exe',
    'opencode\runtime\pipe-shim.js',
    'opencode\runtime\photon_rs_bg-bq08arze.wasm',
    'opencode\runtime\node_modules\@opencode\pty-win32-x64\package.json',
    'opencode\runtime\agent-tools\Hub.AgentTools.exe',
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
