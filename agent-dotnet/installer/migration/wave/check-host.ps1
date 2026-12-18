# Read-only local companion. Deliberately no task stop, MSI launch or remote execution.
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'layout.ps1')
$target = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'target.json') -Raw | ConvertFrom-Json
if ($target.expires -isnot [long] -and $target.expires -isnot [int]) { throw 'Invalid expiry' }
if ($target.anchor -cnotmatch '^[0-9a-f]{64}$' -or $target.binding -cnotmatch '^[0-9a-f]{64}$' -or
    $target.approval -cnotmatch '^[0-9a-f]{64}$') { throw 'Incomplete ticket' }
if ($target.host -cne [Environment]::MachineName.ToUpperInvariant()) { throw 'Wrong computer' }
$now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
if ($target.observed -isnot [long] -and $target.observed -isnot [int]) { throw 'Invalid observation' }
if ($now -lt $target.observed -or ($now - $target.observed) -gt 720 -or $now -ge $target.expires) { throw 'Refresh the server check' }
if (-not [Environment]::Is64BitProcess -or -not [Environment]::Is64BitOperatingSystem) { throw 'Requires x64' }
Assert-Pin (Join-Path $PSScriptRoot 'migration.msi') '5238cbbe674aa97eb7a8432fe9624b2b4c154c168f6e21fe2921c31892125803'
Assert-Pin (Join-Path $PSScriptRoot 'recovery.msi') 'dd39c72e42ab6f39ca991e25dc4dd91c5ceb0645b1ea168aabbcb1f33b9798f3'
Assert-Pin (Join-Path $PSScriptRoot 'MigrationGate.exe') 'e8d5a0104f2cbaf8a02cb2ae159c3db788c3a03b05a283af3e9a47617fed8cc9'
$pins = Join-Path $PSScriptRoot 'Python1426.tsv'
Assert-Pin $pins 'fd85a450c1ec270227494f5a28362412b126b4d66d4b70352ad9858ed6ede52c'
$programs = [Environment]::GetFolderPath('ProgramFiles')
$data = Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'HUB-IT'
if ($PSScriptRoot -ne (Join-Path $data 'AgentUpgrade\package')) { throw 'Use canonical private package directory only' }
if (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'started.json')) { throw 'Attempt already recorded' }
if (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'result.json')) { throw 'Result already recorded' }
foreach ($key in @('HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending',
    'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired')) {
    if (Test-Path -LiteralPath $key) { throw 'Pending reboot' }
}
$session = Get-Item -LiteralPath 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager'
if ($session.GetValue('PendingFileRenameOperations')) { throw 'Pending file operations' }
foreach ($path in @($programs, $data, $PSScriptRoot)) {
    Assert-PlainPath $path
    $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($path))
    if ($drive.DriveType -ne 'Fixed' -or $drive.AvailableFreeSpace -lt 5GB) { throw 'Unsafe storage or insufficient space' }
}
$agent = Join-Path $data 'Agent'
Assert-PlainPath $agent
if (@(Get-ChildItem -LiteralPath $agent -Force -Filter 'inventory_identity*').Count) { throw 'Unexpected identity state' }
$installer = New-Object -ComObject WindowsInstaller.Installer
$products = @(Get-InstallerProperty $installer 'RelatedProducts' @('{A285621C-4B2F-4BE6-9AD3-799896D4F901}'))
if ($products.Count -ne 1 -or $products[0] -ne '{2B9424D8-D04E-41F4-B42B-4FF3F82C36E9}' -or
    (Get-InstallerProperty $installer 'ProductState' @($products[0])) -ne 5 -or
    (Get-InstallerProperty $installer 'ProductInfo' @($products[0], 'VersionString')) -ne '1.4.26' -or
    @(Get-InstallerProperty $installer 'RelatedProducts' @('{5C1E5A0E-8D2B-4A6F-9E77-3B8E1B0C6A41}')).Count -or
    @(Get-InstallerProperty $installer 'RelatedProducts' @('{475BF873-3F64-4D71-8A12-95418D96B687}')).Count) { throw 'Wrong or mixed product state' }
Assert-Layout (Join-Path $programs 'HUB-IT\Agent') $pins
$first = [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() | Where-Object {
    $_.NetworkInterfaceType -ne 'Loopback' -and $_.Name -notmatch 'loopback|virtual' -and $_.GetPhysicalAddress().GetAddressBytes().Length -gt 0
} | Select-Object -First 1
if (!$first) { throw 'No reliable anchor' }
$mac = $first.GetPhysicalAddress().ToString().ToUpperInvariant()
if ($mac -notmatch '^[A-F0-9][02468ACE][A-F0-9]{10}$' -or $mac -eq '000000000000') { throw 'Ambiguous initial adapter' }
$sha = [Security.Cryptography.SHA256]::Create()
try { $anchor = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::ASCII.GetBytes($mac))).Replace('-', '').ToLowerInvariant() } finally { $sha.Dispose() }
if ($anchor -cne $target.anchor) { throw 'Initial C# adapter differs from the bound card' }
& (Join-Path $PSScriptRoot 'MigrationGate.exe') check
if ($LASTEXITCODE -ne 0) { throw 'Task, source, storage or queues are not ready' }
Write-Output 'LOCAL_CHECK_OK: manual maintenance review only. No installation performed.'