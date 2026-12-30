param([switch]$WhatIf)

$ErrorActionPreference = 'Stop'
$root = 'C:\Project\Image_scan'
$ecosystem = Join-Path $root 'scripts\pm2\ecosystem.bot.config.js'
$pm2 = Join-Path $env:APPDATA 'npm\pm2.cmd'
$name = 'itinvent-bot'
if (-not (Test-Path -LiteralPath $ecosystem -PathType Leaf)) { throw 'Bot ecosystem missing' }
if (-not (Test-Path -LiteralPath $pm2 -PathType Leaf)) { throw 'PM2 not found' }
if (-not (Get-Command node.exe -ErrorAction SilentlyContinue)) {
    $env:Path = "$root\tools\node-v24.14.0-win-x64-full;$env:Path"
}

function Get-HubBotPid {
    $result = @(& $pm2 pid $name)
    if ($LASTEXITCODE -ne 0) { throw 'PM2 status unavailable' }
    $ids = @($result | Where-Object { "$_" -match '^\d+$' })
    if ($ids.Count -ne 1 -or [int]$ids[0] -le 0) { throw 'Expected one bot PID' }
    return [int]$ids[0]
}

function Get-HubBotWorkers {
    Get-CimInstance Win32_Process -Filter "Name='python.exe' OR Name='pythonw.exe'" |
        Where-Object { $_.CommandLine -match '\s-m\s+bot\.main(\s|$)' }
}

$mutex = New-Object System.Threading.Mutex($false, 'Global\HUB-IT-PM2-Operations')
if (-not $mutex.WaitOne(0)) { throw 'Another PM2 operation is running' }
try {
    $old = Get-HubBotPid
    $workers = @(Get-HubBotWorkers)
    if ($workers.Count -ne 1 -or $workers[0].ProcessId -ne $old) { throw 'Unexpected bot process' }
    if ($WhatIf) {
        Write-Output "Only $name PID $old would be replaced"
        return
    }
    & $pm2 stop $name | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Bot stop failed' }
    Start-Sleep -Seconds 2
    if (@(Get-HubBotWorkers).Count -ne 0) { throw 'Old bot still running' }
    & $pm2 start $ecosystem --only $name --update-env | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Bot start failed' }
    Start-Sleep -Seconds 4
    $started = Get-HubBotPid
    Start-Sleep -Seconds 7
    $workers = @(Get-HubBotWorkers)
    if ($started -eq $old -or (Get-HubBotPid) -ne $started -or $workers.Count -ne 1 -or
        $workers[0].ProcessId -ne $started) { throw 'Bot did not stabilize' }
    Write-Output "$name stable PID $started"
} finally {
    $mutex.ReleaseMutex()
    $mutex.Dispose()
}
