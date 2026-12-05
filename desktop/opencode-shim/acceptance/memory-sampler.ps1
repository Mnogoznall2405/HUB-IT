param(
    [Parameter(Mandatory)][int]$DesktopPid,
    [ValidateRange(0, 86400)][int]$MaxSamples = 0
)

$ErrorActionPreference = 'Stop'
$desktop = Get-Process -Id $DesktopPid
if ($desktop.ProcessName -ne 'HUB.Desktop' -or ($desktop.Path -notlike '*\artifacts\shim-harness\*' -and $desktop.Path -notlike '*\desktop\Hub.Desktop\bin\*')) {
    throw "Not a QA Desktop process"
}
$desktopStart = $desktop.StartTime
$previousCpu = @{}
$clock = [Diagnostics.Stopwatch]::StartNew()
$previousTime = $null
for ($sample = 0; $MaxSamples -eq 0 -or $sample -lt $MaxSamples; $sample++) {
    $currentDesktop = Get-Process -Id $DesktopPid -ErrorAction SilentlyContinue
    if ($null -eq $currentDesktop -or $currentDesktop.StartTime -ne $desktopStart) { break }
    $at = [DateTime]::UtcNow.ToString('o')
    $all = Get-CimInstance Win32_Process -Filter "Name='HUB.Desktop.exe' OR Name='msedgewebview2.exe' OR Name='bun.exe' OR Name='Hub.AgentTools.exe'"
    $ids = [Collections.Generic.HashSet[int]]::new()
    [void]$ids.Add($DesktopPid)
    do {
        $old = $ids.Count
        foreach ($proc in $all) {
            if ($ids.Contains($proc.ParentProcessId)) { [void]$ids.Add($proc.ProcessId) }
        }
    } while ($ids.Count -gt $old)
    $currentTime = $clock.Elapsed.TotalSeconds
    $intervalSeconds = if ($null -ne $previousTime) { $currentTime - $previousTime }
    $currentCpu = @{}
    $memory = foreach ($group in (Get-Process -Id @($ids) -ErrorAction SilentlyContinue | Group-Object ProcessName)) {
        $cpuSeconds = 0.0
        $cpuTracked = 0
        foreach ($proc in $group.Group) {
            try {
                $identity = "$($proc.Id):$($proc.StartTime.Ticks)"
                $total = $proc.TotalProcessorTime.TotalSeconds
            }
            catch {
                # A child can exit between enumeration and sampling.
                continue
            }
            $currentCpu[$identity] = $total
            if ($previousCpu.ContainsKey($identity) -and $total -ge $previousCpu[$identity]) {
                $cpuSeconds += $total - $previousCpu[$identity]
                $cpuTracked++
            }
        }
        [ordered]@{
            name = $group.Name
            count = $group.Count
            privateMiB = [math]::Round(($group.Group | Measure-Object PrivateMemorySize64 -Sum).Sum / 1MB, 1)
            workingMiB = [math]::Round(($group.Group | Measure-Object WorkingSet64 -Sum).Sum / 1MB, 1)
            cpuTracked = $cpuTracked
            cpuSeconds = if ($cpuTracked -gt 0) { [math]::Round($cpuSeconds, 3) }
            cpuCorePercent = if ($cpuTracked -gt 0 -and $intervalSeconds -gt 0) {
                [math]::Round(100 * $cpuSeconds / $intervalSeconds, 1)
            }
        }
    }
    [ordered]@{ at = $at; desktopPid = $DesktopPid; intervalSeconds = $intervalSeconds; memory = @($memory) } | ConvertTo-Json -Depth 4 -Compress
    $previousCpu = $currentCpu
    $previousTime = $currentTime
    if ($MaxSamples -ne 0 -and $sample + 1 -ge $MaxSamples) { break }
    Start-Sleep -Seconds 1
}
