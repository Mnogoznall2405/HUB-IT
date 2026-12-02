param(
    [Parameter(Mandatory)][int]$DesktopPid
)

$ErrorActionPreference = 'Stop'
$desktop = Get-Process -Id $DesktopPid
if ($desktop.ProcessName -ne 'HUB.Desktop' -or ($desktop.Path -notlike '*\artifacts\shim-harness\*' -and $desktop.Path -notlike '*\desktop\Hub.Desktop\bin\*')) {
    throw "Not a QA Desktop process"
}
while ($null -ne (Get-Process -Id $DesktopPid -ErrorAction SilentlyContinue)) {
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
    $memory = foreach ($group in (Get-Process -Id @($ids) -ErrorAction SilentlyContinue | Group-Object ProcessName)) {
        [ordered]@{
            name = $group.Name
            count = $group.Count
            privateMiB = [math]::Round(($group.Group | Measure-Object PrivateMemorySize64 -Sum).Sum / 1MB, 1)
            workingMiB = [math]::Round(($group.Group | Measure-Object WorkingSet64 -Sum).Sum / 1MB, 1)
        }
    }
    [ordered]@{ at = $at; desktopPid = $DesktopPid; memory = @($memory) } | ConvertTo-Json -Depth 4 -Compress
    Start-Sleep -Seconds 1
}
