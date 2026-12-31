# Exercise the bundled C# readiness/exit protocol with a synthetic authorization callback.
#Requires -Version 7.4
param([Parameter(Mandatory)][string]$Root)
$ErrorActionPreference = 'Stop'
# Only the disposable replay directory can receive synthetic files.
$Root = [IO.Path]::GetFullPath($Root)
$artifacts = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\..\artifacts'))
if ([IO.Path]::GetDirectoryName($Root) -ne $artifacts -or
    [IO.Path]::GetFileName($Root) -notmatch '^replay-[a-z0-9_]+$' -or
    ((Get-Item -LiteralPath $Root -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) -or
    (Get-ChildItem -LiteralPath $Root -Recurse -Force -Attributes ReparsePoint)) {
    throw 'Run this helper only from replay_reinstall.py'
}
$core = Join-Path $Root 'Hub.Agent.Core.dll'
$bytes = [IO.File]::ReadAllBytes($core)
if ([Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)) -ne '13CE6DDC687BD088D7E49B5B544DE0D37B6A9D2C7CCD37C327AB761040117732') {
    throw 'Agent core mismatch'
}
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Reflection;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

public static class ReinstallStartup
{
    private delegate Task<bool> Wait(string root, CancellationToken token,
        Func<string, string, CancellationToken, Task<string>> authorize, Action<string> persist, Func<string> read);

    public static async Task Run(byte[] core, string root)
    {
        var asm = Assembly.Load(core);
        var wait = asm.GetType("Hub.Agent.Core.Runtime.UpdateStartup", true)
            .GetMethod("WaitAsync").CreateDelegate<Wait>();
        const string anchor = "02-00-00-00-00-01";
        const string sha = "82daf1671ba841c139139cefc49953f5988d38dd3671468e4f8467784dcc5a14";
        foreach (string scenario in new[] { "denied", "1603", "cancel", "0", "3010" })
        {
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(8));
            string data = Path.Combine(root, "startup-" + scenario);
            string folder = Directory.CreateDirectory(Path.Combine(data, "AgentUpgrade", "package")).FullName;
            string id = Guid.NewGuid().ToString("N");
            string backup = Directory.CreateDirectory(Path.Combine(data, "Update-" + id)).FullName;
            string ready = Path.Combine(backup, "ready");
            string exit = Path.Combine(folder, "msiexec-1798500000.exitcode");
            File.WriteAllText(Path.Combine(backup, "prepared"), "{2B9424D8-D04E-41F4-B42B-4FF3F82C36E9}");
            File.WriteAllText(Path.Combine(data, "AgentUpgrade", "pending_update.json"), JsonSerializer.Serialize(new {
                previous_version = "1.4.26", expected_version = "1.4.58", launched_at = 1798500000,
                task_id = id, exit_code_path = exit, msi_sha256 = sha
            }));
            int calls = 0, persisted = 0;
            string Authorize(string task, string digest) {
                calls++;
                if (task != id || digest != sha) throw new Exception("Task drift");
                return scenario == "denied" ? null : anchor;
            }
            void Persist(string value) {
                if (value != anchor || !File.Exists(exit)) throw new Exception("Premature binding");
                persisted++;
            }
            var pending = wait(data, deadline.Token, (t, d, _) => Task.FromResult(Authorize(t, d)), Persist, () => null);
            if (scenario != "denied")
            {
                while (!File.Exists(ready) && !pending.IsCompleted) await Task.Delay(10, deadline.Token);
                if (!File.Exists(ready) || persisted != 0) throw new Exception("Invalid ready state");
                if (scenario == "cancel") deadline.Cancel();
                else File.WriteAllText(exit, scenario);
            }
            bool accepted;
            try { accepted = await pending; }
            catch (OperationCanceledException) when (scenario == "cancel") { accepted = false; }
            bool success = scenario == "0" || scenario == "3010";
            if (calls != 1 || accepted != success || persisted != (success ? 1 : 0) || File.Exists(ready))
                throw new Exception("Wrong cutover outcome: " + scenario);
            if (scenario == "1603" && await wait(data, deadline.Token,
                (t, d, _) => throw new Exception("Reauthorized failed task"), Persist, () => null))
                throw new Exception("Restart accepted failed migration");
            Console.WriteLine("Agent readiness: " + scenario + " passed");
        }
    }
}
'@
$null = [ReinstallStartup]::Run($bytes, $Root).GetAwaiter().GetResult()
