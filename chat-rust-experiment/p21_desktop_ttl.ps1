# Run in a fresh pwsh -NoProfile process with an isolated Release test build and policy copy.
param(
    [Parameter(Mandatory)][string]$Bin,
    [Parameter(Mandatory)][string]$Policy
)
$ErrorActionPreference = 'Stop'
$bin = (Resolve-Path $Bin).Path
$null = [Reflection.Assembly]::LoadFrom("$bin/HUB.Desktop.dll")
$tests = [Reflection.Assembly]::LoadFrom("$bin/Hub.Desktop.Tests.dll")
function New-Fixture($name) {
    $type = $tests.GetType("Hub.Desktop.Tests.DesktopSystemLifecycleTests+$name", $true)
    [Activator]::CreateInstance($type, $true)
}

function Measure-Delivery($kind, $fraction, $delay) {
    $clock = [DateTimeOffset]::Parse('2026-01-01T00:00:00Z').AddMilliseconds($fraction)
    $now = [Func[DateTimeOffset]]{ $clock }
    $windows = [Hub.Desktop.Lifecycle.DesktopWindowManager]::new([uri]'https://unit.invalid/')
    $bus = [Hub.Desktop.Lifecycle.DesktopSystemLifecycleBroadcaster]::new($windows, $now)
    $windows.AttachLifecycleBroadcaster($bus)
    $window = New-Fixture DesktopWindowManagerTestsWindow
    $windows.RegisterPrimary($window)
    $scheduler = New-Fixture ManualDelayScheduler
    $source = [Hub.Desktop.Lifecycle.DesktopSystemLifecycleCoalescer]::new($scheduler, $now)
    try {
        $source.add_Coalesced({param($sender, $eventArgs) $windows.PublishSystemLifecycle($eventArgs)})
        foreach ($i in 1..100) {
            if ($kind -eq 'resume') { $source.HandleResume() }
            else { $source.HandleNetworkAvailability($kind -eq 'online') }
        }
        $clock = $clock.Add([Hub.Desktop.Lifecycle.DesktopSystemLifecycleCoalescer]::Debounce)
        $scheduler.RunPending()
        $message = $bus.CurrentMessage
        if (!$message -or $source.Generation -ne 1 -or $window.LifecycleMessages.Count) { throw 'Debounce/ready' }
        # Serialize before expiry so JS can independently judge even the cases C# drops.
        $json = [Hub.Desktop.Interop.DesktopBridgeProtocol]::CreateSystemLifecycleMessage($message)
        $clock = $clock.AddMilliseconds($delay)
        $window.BridgeReady = $true
        $windows.NotifyBridgeReady($window)
        $count = $window.LifecycleMessages.Count
        foreach ($i in 2..5) { $windows.NotifyBridgeReady($window) }
        $bus.Publish($message)
        if ($count -gt 1 -or $window.LifecycleMessages.Count -ne $count) { throw 'Duplicate or late replay' }
        if ($count -and $window.LifecycleMessages[0] -ne $message) { throw 'Different message delivered' }
        @{ kind=$kind; fraction=$fraction; delay=$delay; now=$clock.ToUnixTimeMilliseconds()
           json=$json; delivered=($count -eq 1) }
    } finally { $source.Dispose() }
}

$rows = foreach ($kind in 'resume','online','offline') {
    foreach ($fraction in 0,1,750,999) {
        $end = 120000 - $fraction
        foreach ($delay in (0,5000,30000,($end-1),$end,($end+1),119999,120000,120001 | Sort-Object -Unique)) {
            Measure-Delivery $kind $fraction $delay
        }
    }
}
$env:NODE_OPTIONS = ''
$env:NODE_DISABLE_COMPILE_CACHE = '1'
$policy64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes((Resolve-Path $Policy).Path))
$program = "import {isLifecycleEventFresh, isPendingLifecycleEnvelopeFresh} from 'data:text/javascript;base64,$policy64';`n" +
    'const rows = ' + ($rows | ConvertTo-Json -Compress) + ";`n" + @'
import assert from 'node:assert/strict';
let delivered = 0, fresh = 0, mismatch = 0;
for (const row of rows) {
  const {kind, fraction, delay, now, json} = row;
  const event = JSON.parse(json);
  const expected = { type: kind === 'resume' ? 'desktop.system.resume' : 'desktop.network.changed',
    version: 1, generation: 1, occurredUtc: '2026-01-01T00:00:02Z' };
  if (kind !== 'resume') expected.available = kind === 'online';
  assert.deepEqual(event, expected);
  const js = isLifecycleEventFresh(event, now);
  assert.equal(js, delay + fraction <= 120000);
  assert.equal(isPendingLifecycleEnvelopeFresh({event, receivedAt: now}, now), js);
  delivered += Number(row.delivered);
  fresh += Number(js);
  if (js !== row.delivered) {
    mismatch++;
    console.log({kind, fraction, delay, delivered: row.delivered, js});
  }
}
console.log({cases: rows.length, delivered, fresh, mismatch});
assert.equal(mismatch, 0);
'@
$program | node --permission --input-type=module -
if ($LASTEXITCODE) { throw "Node exited $LASTEXITCODE" }
