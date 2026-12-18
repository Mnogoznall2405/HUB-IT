# Interactive maintenance only. No remote delivery, process stop, task edits or automatic retry.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][ValidatePattern('^[a-fA-F0-9]{64}$')][string]$TicketSha256)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'layout.ps1')
function New-Record([string]$Name, $Record) {
    $bytes = [Text.Encoding]::UTF8.GetBytes(($Record | ConvertTo-Json -Compress))
    $stream = [IO.File]::Open((Join-Path $PSScriptRoot $Name), 'CreateNew', 'Write', 'None')
    try { $stream.Write($bytes,0,$bytes.Length); $stream.Flush($true) } finally { $stream.Dispose() }
}
function Get-TextHash([string]$Value) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::ASCII.GetBytes($Value))).Replace('-', '').ToLowerInvariant() } finally { $sha.Dispose() }
}
$ticket = Join-Path $PSScriptRoot 'target.json'
Assert-Pin $ticket $TicketSha256
$target = Get-Content -LiteralPath $ticket -Raw | ConvertFrom-Json
if ($target.host -cne [Environment]::MachineName.ToUpperInvariant()) { throw 'Wrong computer' }
if ((Read-Host "Type INSTALL $($target.host) to confirm the approved snapshot and local 1.4.26 to 1.4.37 migration") -cne "INSTALL $($target.host)") { throw 'Cancelled' }
& (Join-Path $PSScriptRoot 'check-host.ps1')
Assert-Pin $ticket $TicketSha256
$msi = Join-Path $PSScriptRoot 'migration.msi'
$started = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
if ($started -lt $target.observed -or $started -ge $target.expires) { throw 'Expired hand-off' }
$result = [ordered]@{host=$target.host; ticket=$TicketSha256.ToLowerInvariant(); binding=$target.binding; anchor=$target.anchor;
    started=$started; msi=(Get-FileHash -LiteralPath $msi -Algorithm SHA256).Hash.ToLowerInvariant();
    finished=$null; exit=$null; task_ok=$false; exe=$null; identity=$null}
if ($result.msi -cne '5238cbbe674aa97eb7a8432fe9624b2b4c154c168f6e21fe2921c31892125803') { throw 'Package changed' }
New-Record 'started.json' $result
try {
    $proc = Start-Process -FilePath (Join-Path ([Environment]::SystemDirectory) 'msiexec.exe') -ArgumentList @('/i',('"' + $msi + '"'),'/passive','/norestart') -PassThru -Wait
    $result.exit = $proc.ExitCode
    $result.finished = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    if ($result.exit -ne 0) { throw 'MSI failure or reboot required; stop wave' }
    $exe = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'HUB-IT\Agent\ITInventAgent.exe'
    $result.exe = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($result.exe -cne '435106a6c398965b3b1ec46861701489791d6db4dc3fafd5f92db35adbc7eb2e') { throw 'Unexpected target EXE' }
    $installer = New-Object -ComObject WindowsInstaller.Installer
    if ((Get-InstallerProperty $installer 'ProductState' @('{BDB742C0-5F5A-429E-8B0A-B471E4752CD8}')) -ne 5) { throw 'Missing target product' }
    $file = Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'HUB-IT\Agent\inventory_identity.json'
    $end = [DateTimeOffset]::UtcNow.AddSeconds(90)
    while (!(Test-Path -LiteralPath $file) -and [DateTimeOffset]::UtcNow -lt $end) { Start-Sleep -Seconds 2 }
    Assert-PlainPath $file
    if ((Get-Item -LiteralPath $file).Length -gt 1024) { throw 'Invalid identity' }
    $identity = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json
    if ((Get-TextHash ($identity.AnchorMac.Replace('-','').ToUpperInvariant())) -cne $target.anchor) { throw 'Wrong anchor' }
    $uuid = [guid](Get-CimInstance -ClassName Win32_ComputerSystemProduct -Property UUID).UUID
    if ($uuid -eq [guid]::Empty -or $uuid.ToString('N') -eq ('f'*32)) { throw 'No usable hardware identity' }
    $hardware = Get-TextHash ('hub-it/inventory/v1:' + $uuid.ToString('N'))
    $result.identity = Get-TextHash ($identity.Id + ':' + $hardware)
    $task = Get-ScheduledTask -TaskName 'HUB-IT Agent' -TaskPath '\'
    $running = @(Get-Process -Name 'ITInventAgent' -ErrorAction Stop)
    if ($task.State -ne 'Running' -or $task.Actions.Count -ne 1 -or $task.Actions[0].Execute -ne $exe -or
        $task.Actions[0].Arguments -or $running.Count -ne 1 -or $running[0].Path -ne $exe) { throw 'Unexpected task or process' }
    $result.task_ok = $true
} finally {
    New-Record 'result.json' $result
}
Write-Output 'Local checks passed. Await separate Inventory and Scan acceptance.'