param([switch]$WhatIf)
$ErrorActionPreference = 'Stop'
$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
. (Join-Path $PSScriptRoot 'runtime-operations.ps1')
Initialize-HubitRuntime -ProjectRoot $projectRoot
$name = 'itinvent-preview-worker'
$pm2Cmd = Join-Path $env:APPDATA 'npm\pm2.cmd'
function Get-PreviewWorker {
    $result = Invoke-HubitPm2 -Pm2Command $pm2Cmd -Arguments @('jlist') -TimeoutSeconds 30
    if ($result.ExitCode -ne 0 -or $result.TimedOut) { throw 'Cannot inspect PM2.' }
    $json = [string]$result.Output
    $start = $json.IndexOf('[')
    $end = $json.LastIndexOf(']')
    if ($start -lt 0 -or $end -le $start) { throw 'Invalid PM2 snapshot.' }
    $json = $json.Substring($start, $end - $start + 1)
    try {
        if ($PSVersionTable.PSVersion.Major -ge 7) {
            $snapshot = ConvertFrom-Json -InputObject $json -AsHashtable
        } else {
            Add-Type -AssemblyName System.Web.Extensions
            $serializer = New-Object System.Web.Script.Serialization.JavaScriptSerializer
            $serializer.MaxJsonLength = [int]::MaxValue
            $snapshot = $serializer.DeserializeObject($json)
        }
    } catch {
        throw 'Invalid PM2 snapshot.'
    }
    $entries = @($snapshot | Where-Object { $_['name'] -eq $name })
    if ($entries.Count -ne 1 -or $entries[0]['pm2_env']['status'] -ne 'online' -or [int]$entries[0]['pid'] -le 0) { throw 'Expected one online preview worker.' }
    $pm = $entries[0]['pm2_env']
    if ($pm['pm_cwd'] -ne (Join-Path $projectRoot 'WEB-itinvent') -or ($pm['args'] -join ' ') -ne 'start_preview_worker.py') { throw 'Unexpected preview worker target.' }
    if ($pm['APP_DATABASE_URL'] -or $pm['CHAT_DATABASE_URL'] -or $env:APP_DATABASE_URL -or $env:CHAT_DATABASE_URL) { throw 'Database overrides prevent safe queue verification.' }
    $workers = @(Get-CimInstance Win32_Process -Filter "Name = 'python.exe'" | Where-Object { $_.CommandLine -match '(^|[\\/\s"])start_preview_worker\.py([\s"]|$)' })
    $managed = [int]$entries[0]['pid']
    $executors = @(Get-HubitPythonExecutionProcesses -Processes $workers)
    if ($executors.Count -ne 1 -or -not (Test-HubitProcessDescendant -ManagedProcessId $managed -CandidateProcessId $executors[0].ProcessId -Processes $workers)) { throw 'Unverified preview worker PID.' }
    return $managed
}
$mutex = New-Object System.Threading.Mutex($false, 'Global\HUB-IT-PM2-Operations')
$locked = $false
try {
    $locked = $mutex.WaitOne(0)
    if (-not $locked) { throw 'Another PM2 operation is running.' }
    $old = Get-PreviewWorker
    # Samples are not an atomic drain: schedule a quiet window and check for stranded jobs after restart.
    foreach ($sample in 1,2) {
        if ($sample -eq 2) { Start-Sleep -Seconds 2; if ((Get-PreviewWorker) -ne $old) { throw 'Worker changed during preflight.' } }
        $result = @(& python -B (Join-Path $PSScriptRoot 'preview_worker_idle.py'))
        if ($LASTEXITCODE -ne 0 -or $result.Count -ne 1 -or $result[0] -ne 'idle') { throw 'Preview work is active or queue state is unknown.' }
    }
    if ($WhatIf) { Write-Host "[WhatIf] idle $name PID=$old"; return }
    Restart-HubitWorker -Name $name -Pm2Command $pm2Cmd -ProjectRoot $projectRoot
    Start-Sleep -Seconds 12
    $new = Get-PreviewWorker
    Start-Sleep -Seconds 3
    if ($new -eq $old -or (Get-PreviewWorker) -ne $new) { throw 'New preview worker is not stable.' }
    Write-Host "$name stable PID=$new previous=$old"
} finally {
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
