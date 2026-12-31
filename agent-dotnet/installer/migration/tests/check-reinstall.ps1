# Windows PowerShell 5.1 uses the same .NET Framework as the embedded MSI gate.
param(
    [Parameter(Mandatory)][string]$Root,
    [Parameter(Mandatory)][ValidateSet('before','empty','installed','restored')][string]$Stage
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
# Only the disposable replay directory can receive synthetic files.
$Root = [IO.Path]::GetFullPath($Root)
$artifacts = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\..\artifacts'))
if ([IO.Path]::GetDirectoryName($Root) -ne $artifacts -or
    [IO.Path]::GetFileName($Root) -notmatch '^replay-[a-z0-9_]+$' -or
    ((Get-Item -LiteralPath $Root -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) -or
    (Get-ChildItem -LiteralPath $Root -Recurse -Force -Attributes ReparsePoint)) {
    throw 'Run this helper only from replay_reinstall.py'
}
$gate = Join-Path $Root 'Gate.exe'
$bytes = [IO.File]::ReadAllBytes($gate)
$sha = [Security.Cryptography.SHA256]::Create()
try { $digest = [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '') }
finally { $sha.Dispose() }
if ($digest -ne 'F6B0D1A3BB0F2F9B2FCA9CF52EB9795BB92B1D53A90CEC8A8BD0F77754F830CA') {
    throw 'Wrong gate'
}
$type = [Reflection.Assembly]::Load($bytes).GetType('MigrationGate', $true)
function Check-Gate([string]$Name, [object[]]$Values) {
    $method = $type.GetMethod($Name, [Reflection.BindingFlags]'Static,NonPublic')
    return $method.Invoke($null, $Values)
}

$program = "$Root\program"
$data = "$Root\data"
$backup = "$data\Update-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
$settings = "$data\Agent\.env"
$product = '{2B9424D8-D04E-41F4-B42B-4FF3F82C36E9}'
$job = "$data\ScanAgent\outbox\pending\fixture.json"
if ($Stage -in 'before','restored') {
    $exe = "$program\ITInventAgent.exe"
    $info = [Diagnostics.FileVersionInfo]::GetVersionInfo($exe)
    if (!(Check-Gate MatchesSource @($product,'1.4.26',$info.ProductVersion,$info.FileVersion,(Get-FileHash $exe).Hash))) {
        throw 'Unrecognized Python source'
    }
    if (Check-Gate CleanTree @($program,$false)) { throw 'Accepted existing Python payload' }
}
if ($Stage -eq 'before') {
    if (Test-Path -LiteralPath $data) { throw 'Fixture already in use' }
    $null = [IO.Directory]::CreateDirectory("$data\Agent")
    $null = [IO.Directory]::CreateDirectory($backup, (Check-Gate BackupSecurity @()))
    [IO.File]::WriteAllText($settings, 'REPLAY_FIXTURE=1')
    Check-Gate SaveState @($settings,"$backup\config")
    [IO.File]::WriteAllText("$backup\archive", '')
    [IO.File]::WriteAllText("$backup\prepared", $product)
}
if ($Stage -eq 'empty') {
    if (!(Check-Gate CleanTree @($program,$false))) { throw 'Empty tree rejected' }
    $leftover = "$program\unexpected.pyc"
    [IO.File]::WriteAllText($leftover, 'keep')
    if ((Check-Gate CleanTree @($program,$false)) -or [IO.File]::ReadAllText($leftover) -ne 'keep') {
        throw 'Leftover was accepted or altered'
    }
    [IO.File]::Move($leftover, "$Root\retained.pyc")
}
if ($Stage -eq 'installed') {
    $null = [IO.Directory]::CreateDirectory("$program\PackageCache")
    if (!(Check-Gate CleanTree @($program,$true))) { throw 'New tree rejected' }
    if ((Get-FileHash "$program\ITInventAgent.exe").Hash -ne 'C1DCC0923CE6CBBE0E11FC455A6579C5BCF4BB3A6E535B3F01936AD401A0C07A' -or
        (Get-FileHash "$program\patterns_strict.yaml").Hash -ne '4A4FE3964AF263700691EAE38E2CD2165629F705A4FF2AF4BBF0298D980AADF3') {
        throw 'C# payload mismatch'
    }
}
if ($Stage -ne 'restored' -and !(Check-Gate Preserved @($data,$backup,$settings))) {
    throw 'Config, identity or queue evidence changed'
}
if ($Stage -eq 'installed') {
    # Verify each guard independently. Retain the evidence outside the active queue.
    $identity = "$data\Agent\inventory_identity.json"
    [IO.File]::WriteAllText($identity, '{"fixture":true}')
    if (Check-Gate Preserved @($data,$backup,$settings)) { throw 'Missed identity change' }
    [IO.File]::Move($identity, "$Root\identity.json")
    if (!(Check-Gate Preserved @($data,$backup,$settings))) { throw 'Identity baseline not restored' }
    $inventory = "$data\Agent\Spool\inventory\pending\fixture.json"
    $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($inventory))
    [IO.File]::WriteAllText($inventory, '{"inventory":true}')
    if (Check-Gate Preserved @($data,$backup,$settings)) { throw 'Missed pending inventory' }
    [IO.File]::Move($inventory, "$Root\inventory.json")
    if (!(Check-Gate Preserved @($data,$backup,$settings))) { throw 'Inventory baseline not restored' }
    $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($job))
    [IO.File]::WriteAllText($job, '{"pending":true}')
    if (Check-Gate Preserved @($data,$backup,$settings)) { throw 'Missed new queue item' }
}
if ($Stage -eq 'restored') {
    if ([IO.File]::ReadAllText("$Root\inventory.json") -ne '{"inventory":true}' -or
        [IO.File]::ReadAllText("$Root\identity.json") -ne '{"fixture":true}') { throw 'Inventory evidence changed' }
    if (!(Check-Gate SameConfig @($backup,$settings)) -or [IO.File]::ReadAllText($job) -ne '{"pending":true}' -or
        [IO.File]::ReadAllText("$Root\retained.pyc") -ne 'keep') { throw 'Recovery evidence changed' }
}
Write-Host "Gate: $Stage passed"
