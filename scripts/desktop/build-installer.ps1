[CmdletBinding()]
param(
    [ValidateSet('Release')]
    [string]$Configuration = 'Release',

    [ValidateSet('Release', 'Diagnostic')]
    [string]$InstallerFlavor = 'Release',

    [string]$OpenCodeArtifactRoot,

    [switch]$NoRestore,

    [switch]$SuppressMsiValidation,

    [switch]$SkipBundle,

    [switch]$OnDemandAgent
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
$desktopProject = Join-Path $repoRoot 'desktop\Hub.Desktop\Hub.Desktop.csproj'
$msiProject = Join-Path $repoRoot 'desktop\Hub.Desktop.Installer\Hub.Desktop.Installer.wixproj'
$bundleProject = Join-Path $repoRoot 'desktop\Hub.Desktop.Setup\Hub.Desktop.Setup.wixproj'
$nugetConfig = Join-Path $repoRoot 'desktop\NuGet.Config'
$publishScript = Join-Path $repoRoot 'scripts\desktop\publish.ps1'
$iconPath = Join-Path $repoRoot 'desktop\Hub.Desktop\Assets\hub-icon.ico'
$setupLogoPath = Join-Path $repoRoot 'desktop\Hub.Desktop.Setup\Assets\hub-setup-logo.png'
$policySourceDirectory = Join-Path $repoRoot 'desktop\policy'
$projectDocument = [xml](Get-Content -Raw -LiteralPath $desktopProject)
$version = $projectDocument.SelectSingleNode('/Project/PropertyGroup/Version').InnerText
$targetFramework = $projectDocument.SelectSingleNode('/Project/PropertyGroup/TargetFramework').InnerText
$runtimeIdentifier = 'win-x64'
$isDiagnostic = $InstallerFlavor -eq 'Diagnostic'
$publishLeaf = if ($isDiagnostic) { 'publish-diagnostic' } else { 'publish' }
$artifactPrefix = if ($isDiagnostic) { 'HUB-Assistant-Diagnostic' } else { 'HUB-Desktop' }
$publishDirectory = Join-Path (Split-Path -Parent $desktopProject) "bin\$Configuration\$targetFramework\$runtimeIdentifier\$publishLeaf"
$packageDirectory = Join-Path (Split-Path -Parent $desktopProject) "bin\$Configuration\$targetFramework\$runtimeIdentifier\package"
$buildDirectory = if ($isDiagnostic) {
    Join-Path $repoRoot ".codex_tmp\desktop-installer\$version-diagnostic"
} else {
    Join-Path $repoRoot ".codex_tmp\desktop-installer\$version"
}
$prerequisiteDirectory = Join-Path $repoRoot '.codex_tmp\desktop-installer\prerequisites'
$msiBuildDirectory = Join-Path $buildDirectory 'msi'
$bundleBuildDirectory = Join-Path $buildDirectory 'bundle'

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

function Test-MicrosoftSignature([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        return $false
    }

    $signature = Get-AuthenticodeSignature -LiteralPath $Path
    return $signature.Status -eq [System.Management.Automation.SignatureStatus]::Valid `
        -and $null -ne $signature.SignerCertificate `
        -and $signature.SignerCertificate.Subject -match '(^|, )CN=Microsoft Corporation(,|$)'
}

function Assert-Ice60FontAllowlist([string]$MsiPath) {
    $installer = $null
    $db = $null
    $view = $null
    try {
        $installer = New-Object -ComObject WindowsInstaller.Installer
        $db = $installer.OpenDatabase($MsiPath, 0)
        $view = $db.OpenView('SELECT FileName, Version FROM File WHERE Version IS NOT NULL AND Language IS NULL')
        $view.Execute()
        $unexpected = @()
        $total = 0
        while ($true) {
            $record = $null
            try {
                $record = $view.Fetch()
                if ($null -eq $record) { break }
                $total++
                $fileName = [string]$record.StringData(1)
                $longName = $fileName
                if ($fileName.Contains('|')) {
                    $longName = $fileName.Substring($fileName.LastIndexOf('|') + 1)
                }
                if (-not ($longName -eq 'Inter.ttf' -or $longName -match '^KaTeX_[A-Za-z0-9_-]+\.ttf$')) {
                    $unexpected += $longName
                }
            } finally {
                if ($null -ne $record) {
                    [void][System.Runtime.InteropServices.Marshal]::FinalReleaseComObject($record)
                }
            }
        }
        if ($unexpected.Count -gt 0 -or $total -gt 21) {
            $unexpectedList = if ($unexpected.Count -gt 0) { $unexpected -join ', ' } else { 'none' }
            throw "ICE60 font allowlist violation: $total versioned files without language; expected at most 21 approved GUI font assets. Unexpected files: $unexpectedList"
        }
        Write-Host "ICE60 font allowlist verified: $total third-party GUI font assets, 0 unexpected files."
    } finally {
        if ($null -ne $view) {
            [void][System.Runtime.InteropServices.Marshal]::FinalReleaseComObject($view)
        }
        if ($null -ne $db) {
            [void][System.Runtime.InteropServices.Marshal]::FinalReleaseComObject($db)
        }
        if ($null -ne $installer) {
            [void][System.Runtime.InteropServices.Marshal]::FinalReleaseComObject($installer)
        }
        [GC]::Collect()
        [GC]::WaitForPendingFinalizers()
    }
}

function Get-MicrosoftPrerequisite(
    [string]$Uri,
    [string]$Destination
) {
    if (Test-MicrosoftSignature $Destination) {
        return
    }

    Assert-ChildPath $prerequisiteDirectory $Destination
    $downloadPath = "$Destination.download"
    Assert-ChildPath $prerequisiteDirectory $downloadPath
    if (Test-Path -LiteralPath $downloadPath) {
        Remove-Item -LiteralPath $downloadPath -Force
    }

    Invoke-WebRequest -Uri $Uri -OutFile $downloadPath -UseBasicParsing
    if (-not (Test-MicrosoftSignature $downloadPath)) {
        Remove-Item -LiteralPath $downloadPath -Force
        throw "Downloaded prerequisite is not validly signed by Microsoft: $Uri"
    }

    Move-Item -LiteralPath $downloadPath -Destination $Destination -Force
}

function Invoke-DotnetBuild(
    [string]$Project,
    [string[]]$Properties
) {
    $arguments = @('build', $Project, '--configuration', $Configuration, '--no-restore')
    $arguments += $Properties
    & $dotnetPath @arguments
    if ($LASTEXITCODE -ne 0) {
        throw "dotnet build failed for $Project with exit code $LASTEXITCODE"
    }
}

function Invoke-DotnetClean([string]$Project) {
    & $dotnetPath clean $Project --configuration $Configuration
    if ($LASTEXITCODE -ne 0) {
        throw "dotnet clean failed for $Project with exit code $LASTEXITCODE"
    }
}

function Invoke-DotnetRestore([string]$Project) {
    & $dotnetPath restore $Project --configfile $nugetConfig
    if ($LASTEXITCODE -ne 0) {
        throw "dotnet restore failed for $Project with exit code $LASTEXITCODE"
    }
}

$publishParameters = @{
    InstallerFlavor = $InstallerFlavor
    OnDemandAgent = $OnDemandAgent.IsPresent
}
if ($OpenCodeArtifactRoot) {
    $publishParameters.OpenCodeArtifactRoot = $OpenCodeArtifactRoot
}
if ($NoRestore) {
    $publishParameters.NoRestore = $true
}
& $publishScript @publishParameters

if (-not (Test-Path -LiteralPath (Join-Path $publishDirectory 'HUB.Desktop.exe') -PathType Leaf)) {
    throw "Published desktop executable is missing: $publishDirectory"
}

$requiredPayloadFiles = @(
    'opencode\artifact-manifest.json',
    'opencode-public\opencode-gui\index.html',
    'manifests\payload-manifest.json',
    'manifests\payload-manifest.json.sha256'
)
$requiredRuntimeFiles = @(
    'bun.exe',
    'pipe-shim.js',
    'ocr/MANIFEST.json',
    'ocr/worker/Hub.Documents.Worker.exe',
    'ocr/worker/Hub.Documents.Worker.dll',
    'ocr/tessdata-fast/rus.traineddata',
    'ocr/tessdata-best/rus.traineddata',
    'ocr/models/ppocrv5-cyrillic/cyrillic_PP-OCRv5_mobile_rec.onnx'
)
if ($OnDemandAgent) {
    $requiredPayloadFiles += @('opencode\agent-package.json', 'opencode\ocr-package.json')
    if (Test-Path -LiteralPath (Join-Path $publishDirectory 'opencode\runtime')) {
        throw 'On-demand MSI payload must not contain opencode/runtime.'
    }
} else {
    foreach ($file in $requiredRuntimeFiles) {
        $requiredPayloadFiles += "opencode\runtime\$($file.Replace('/', '\'))"
    }
}
if ($isDiagnostic) {
    $requiredPayloadFiles += 'diagnostics\HUBIT.Assistant.Preflight.exe'
} else {
    $requiredPayloadFiles += @(
        'HUB.Desktop.UpdateRunner.exe',
        'HUB.Desktop.UpdateRunner.exe.sha256'
    )
}
foreach ($requiredPayloadFile in $requiredPayloadFiles) {
    $requiredPayloadPath = Join-Path $publishDirectory $requiredPayloadFile
    if (-not (Test-Path -LiteralPath $requiredPayloadPath -PathType Leaf)) {
        throw "Published installer payload is missing $requiredPayloadFile"
    }
}

if ($OnDemandAgent) {
    $manifest = Get-Content -LiteralPath (Join-Path $publishDirectory 'opencode\artifact-manifest.json') -Raw -Encoding utf8 | ConvertFrom-Json
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    foreach ($component in @('Agent', 'OCR')) {
        $descriptorPath = Join-Path $publishDirectory "opencode\$($component.ToLowerInvariant())-package.json"
        $descriptor = Get-Content -LiteralPath $descriptorPath -Raw -Encoding utf8 | ConvertFrom-Json
        if ($descriptor.schemaVersion -ne 1 -or $descriptor.kitId -cne $manifest.kit.kitId -or
            $descriptor.fileName -cne "HUB-$component-$($manifest.kit.kitId)-$runtimeIdentifier.zip") {
            throw "$component package metadata does not match the published OpenCode kit."
        }
        $zipPath = Join-Path $packageDirectory $descriptor.fileName
        Assert-ChildPath $packageDirectory $zipPath
        if ((Get-Item -LiteralPath $zipPath).Length -ne $descriptor.sizeBytes -or
            (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash -ne $descriptor.sha256 -or
            (Get-Content -LiteralPath "$zipPath.sha256" -Raw).Trim() -cne "$($descriptor.sha256)  $($descriptor.fileName)") {
            throw "$component package size or checksum mismatch."
        }
        $zip = [IO.Compression.ZipFile]::OpenRead($zipPath)
        try {
            $isOcr = $component -eq 'OCR'
            foreach ($entry in $zip.Entries) {
                if (($entry.FullName -like 'ocr/*') -ne $isOcr) {
                    throw "Unexpected entry in $component package: $($entry.FullName)"
                }
            }
            foreach ($file in $requiredRuntimeFiles) {
                if (($file -like 'ocr/*') -eq $isOcr -and $null -eq $zip.GetEntry($file)) {
                    throw "$component package is missing $file"
                }
            }
        } finally { $zip.Dispose() }
    }
}

foreach ($brandingAsset in @($iconPath, $setupLogoPath)) {
    if (-not (Test-Path -LiteralPath $brandingAsset -PathType Leaf)) {
        throw "Desktop branding asset is missing: $brandingAsset"
    }
}

foreach ($target in @($msiBuildDirectory, $bundleBuildDirectory)) {
    Assert-ChildPath $buildDirectory $target
    if (Test-Path -LiteralPath $target) {
        Remove-Item -LiteralPath $target -Recurse -Force
    }
    New-Item -ItemType Directory -Path $target | Out-Null
}

Invoke-DotnetRestore $msiProject
if (-not $SkipBundle) {
    Invoke-DotnetRestore $bundleProject
}
Invoke-DotnetClean $msiProject
if (-not $SkipBundle) {
    Invoke-DotnetClean $bundleProject
}

$msiBuildProperties = @(
    "-p:DesktopVersion=$version",
    "-p:PublishDir=$publishDirectory",
    "-p:IconPath=$iconPath",
    "-p:InstallerFlavor=$InstallerFlavor",
    "-p:OutputPath=$msiBuildDirectory"
)
if ($SuppressMsiValidation) {
    Write-Warning 'MSI ICE validation is suppressed for this build.'
    $msiBuildProperties += '-p:SuppressValidation=true'
}
Invoke-DotnetBuild $msiProject $msiBuildProperties

$msiFiles = @(Get-ChildItem -LiteralPath $msiBuildDirectory -Filter '*.msi' -File -Recurse)
if ($msiFiles.Count -ne 1) {
    throw "Expected exactly one MSI output, found $($msiFiles.Count)"
}
$msi = $msiFiles[0]
if (-not $SuppressMsiValidation) {
    Assert-Ice60FontAllowlist $msi.FullName
}

$bundle = $null
$prerequisiteInventory = @()
if (-not $SkipBundle) {
    New-Item -ItemType Directory -Path $prerequisiteDirectory -Force | Out-Null
    $vcRedist = Join-Path $prerequisiteDirectory 'VC_redist.x64.exe'
    $webView2Bootstrapper = Join-Path $prerequisiteDirectory 'MicrosoftEdgeWebview2Setup.exe'
    $windowsAppRuntime = Join-Path $prerequisiteDirectory 'WindowsAppRuntimeInstall-x64.exe'

    Get-MicrosoftPrerequisite `
        'https://aka.ms/vs/17/release/vc_redist.x64.exe' `
        $vcRedist
    Get-MicrosoftPrerequisite `
        'https://go.microsoft.com/fwlink/p/?LinkId=2124703' `
        $webView2Bootstrapper
    Get-MicrosoftPrerequisite `
        'https://download.microsoft.com/download/712421b4-6f72-47fc-acb8-2ebf030b2260/WindowsAppRuntimeInstall-x64.exe' `
        $windowsAppRuntime

    Invoke-DotnetBuild $bundleProject @(
        "-p:DesktopVersion=$version",
        "-p:MsiPath=$($msi.FullName)",
        "-p:WebView2BootstrapperPath=$webView2Bootstrapper",
        "-p:WindowsAppRuntimePath=$windowsAppRuntime",
        "-p:VCRedistPath=$vcRedist",
        "-p:IconPath=$iconPath",
        "-p:LogoPath=$setupLogoPath",
        "-p:InstallerFlavor=$InstallerFlavor",
        "-p:OutputPath=$bundleBuildDirectory"
    )

    $bundleFiles = @(Get-ChildItem -LiteralPath $bundleBuildDirectory -Filter '*.exe' -File -Recurse)
    if ($bundleFiles.Count -ne 1) {
        throw "Expected exactly one setup EXE output, found $($bundleFiles.Count)"
    }
    $bundle = $bundleFiles[0]

    $prerequisiteInventory = @(
        [ordered]@{ name = 'Microsoft Visual C++ Redistributable x64'; file = $vcRedist },
        [ordered]@{ name = 'Microsoft Edge WebView2 Evergreen Bootstrapper x64'; file = $webView2Bootstrapper },
        [ordered]@{ name = 'Microsoft Windows App SDK Runtime 1.8 x64'; file = $windowsAppRuntime }
    ) | ForEach-Object {
        $file = Get-Item -LiteralPath $_.file
        [ordered]@{
            name = $_.name
            file_name = $file.Name
            file_version = $file.VersionInfo.FileVersion
            sha256 = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
        }
    }
}

New-Item -ItemType Directory -Path $packageDirectory -Force | Out-Null
$finalMsi = Join-Path $packageDirectory $msi.Name
$expectedMsiName = "$artifactPrefix-$version-$runtimeIdentifier.msi"
if ($msi.Name -ne $expectedMsiName) {
    throw "Unexpected MSI output name $($msi.Name); expected $expectedMsiName"
}
$finalBundle = Join-Path $packageDirectory "$artifactPrefix-Setup-$version-$runtimeIdentifier.exe"
$policyArchive = Join-Path $packageDirectory "$artifactPrefix-Policy-Templates.zip"
$prerequisiteInventoryPath = Join-Path $packageDirectory "$artifactPrefix-prerequisites.json"
foreach ($artifact in @(
    $finalMsi,
    $finalBundle,
    "$finalMsi.sha256",
    "$finalBundle.sha256",
    $policyArchive,
    "$policyArchive.sha256",
    $prerequisiteInventoryPath
)) {
    Assert-ChildPath $packageDirectory $artifact
    if (Test-Path -LiteralPath $artifact) {
        Remove-Item -LiteralPath $artifact -Force
    }
}

Copy-Item -LiteralPath $msi.FullName -Destination $finalMsi
if ($null -ne $bundle) {
    if ($bundle.Name -ne [System.IO.Path]::GetFileName($finalBundle)) {
        throw "Unexpected setup output name $($bundle.Name); expected $([System.IO.Path]::GetFileName($finalBundle))"
    }
    Copy-Item -LiteralPath $bundle.FullName -Destination $finalBundle
}
if (-not (Test-Path -LiteralPath (Join-Path $policySourceDirectory 'HUBDesktop.admx') -PathType Leaf) -or
    -not (Test-Path -LiteralPath (Join-Path $policySourceDirectory 'ru-RU\HUBDesktop.adml') -PathType Leaf)) {
    throw 'Desktop policy templates are incomplete'
}
Compress-Archive `
    -Path (Join-Path $policySourceDirectory '*') `
    -DestinationPath $policyArchive `
    -CompressionLevel Optimal

$msiHash = Get-FileHash -LiteralPath $finalMsi -Algorithm SHA256
$policyArchiveHash = Get-FileHash -LiteralPath $policyArchive -Algorithm SHA256
if (-not $SkipBundle) {
    $prerequisiteInventory |
        ConvertTo-Json -Depth 3 |
        Set-Content -LiteralPath $prerequisiteInventoryPath -Encoding utf8
}
"$($msiHash.Hash.ToLowerInvariant())  $([System.IO.Path]::GetFileName($finalMsi))" |
    Set-Content -LiteralPath "$finalMsi.sha256" -Encoding ascii
"$($policyArchiveHash.Hash.ToLowerInvariant())  $([System.IO.Path]::GetFileName($policyArchive))" |
    Set-Content -LiteralPath "$policyArchive.sha256" -Encoding ascii

$bundleHash = $null
if ($null -ne $bundle) {
    $bundleHash = Get-FileHash -LiteralPath $finalBundle -Algorithm SHA256
    "$($bundleHash.Hash.ToLowerInvariant())  $([System.IO.Path]::GetFileName($finalBundle))" |
        Set-Content -LiteralPath "$finalBundle.sha256" -Encoding ascii
}

[pscustomobject]@{
    Version = $version
    InstallerFlavor = $InstallerFlavor
    Runtime = $runtimeIdentifier
    SetupMiB = if ($null -ne $bundle) { [math]::Round((Get-Item -LiteralPath $finalBundle).Length / 1MB, 2) } else { $null }
    Setup = if ($null -ne $bundle) { $finalBundle } else { $null }
    SetupSHA256 = if ($null -ne $bundleHash) { $bundleHash.Hash.ToLowerInvariant() } else { $null }
    MsiMiB = [math]::Round((Get-Item -LiteralPath $finalMsi).Length / 1MB, 2)
    Msi = $finalMsi
    MsiSHA256 = $msiHash.Hash.ToLowerInvariant()
    Prerequisites = if (-not $SkipBundle) { $prerequisiteInventoryPath } else { $null }
    PolicyTemplates = $policyArchive
    BundleSkipped = [bool]$SkipBundle
}
