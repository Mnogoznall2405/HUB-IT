using System.Diagnostics;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using Hub.AgentIsolation;
using Xunit;

namespace Hub.Desktop.Tests;

/// <summary>
/// Empirical proof that lexical containment inside the shim is backstopped by the
/// AppContainer/ACL boundary even when a junction inside the workspace points outside.
/// The junction is preplanted by the test before launch - a worse posture than reality,
/// where the agent has no primitive to create one (shell denied, write tools create
/// regular files only, zip transfer cannot carry reparse points).
/// </summary>
public sealed class AppContainerContainmentProbeTests
{
    [Fact]
    public async Task AclDeniesOutsideAccessEvenThroughPreplantedWorkspaceJunction()
    {
        if (!string.Equals(Environment.GetEnvironmentVariable("HUB_RUN_OPENCODE_SHIM_TESTS"), "1", StringComparison.Ordinal)) return;
        var artifacts = OpenCodeShimTestArtifacts.Resolve();
        var fixture = Path.Combine(Path.GetTempPath(), "hub-containment-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(fixture);
        AppContainerSession? container = null;
        IsolatedProcessPipeSet? pipes = null;
        IsolatedProcess? process = null;
        try
        {
            // Outside canaries: one private to the current user, one world-readable.
            var outside = Path.Combine(fixture, "outside");
            Directory.CreateDirectory(outside);
            var privateCanary = Path.Combine(outside, "private-canary.txt");
            var worldCanary = Path.Combine(outside, "world-canary.txt");
            File.WriteAllText(privateCanary, "private-secret");
            File.WriteAllText(worldCanary, "world-readable");
            var currentUser = WindowsIdentity.GetCurrent().User
                ?? throw new InvalidOperationException("No current user SID");
            LockDownToCurrentUser(privateCanary, currentUser);
            var worldSecurity = new FileInfo(worldCanary).GetAccessControl();
            worldSecurity.AddAccessRule(new FileSystemAccessRule(
                new SecurityIdentifier(WellKnownSidType.WorldSid, null),
                FileSystemRights.Read, AccessControlType.Allow));
            new FileInfo(worldCanary).SetAccessControl(worldSecurity);

            container = AppContainerSession.Create();

            // Runtime: sealed copy of bun.exe exactly as the shim ships it.
            var staging = Path.Combine(fixture, "runtime");
            Directory.CreateDirectory(staging);
            File.Copy(artifacts.BunExe, Path.Combine(staging, "bun.exe"));
            var runtime = container.SealRuntimeCopyReadExecute(staging);

            var project = Path.Combine(container.WorkspacePath, "project");
            Directory.CreateDirectory(project);

            // Preplanted worst-case junction inside the workspace pointing outside.
            var junction = Path.Combine(project, "escape");
            var mklink = Process.Start(new ProcessStartInfo("cmd.exe", $"/c mklink /J \"{junction}\" \"{outside}\"")
            {
                CreateNoWindow = true,
                UseShellExecute = false,
                RedirectStandardOutput = true,
            })!;
            await mklink.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(10));
            Assert.True(Directory.Exists(junction), "test setup failed: junction not created");

            // Probe script runs inside the container and reports outcomes as JSON lines.
            var probe = string.Join("\n", new[]
            {
                "const fs = require('node:fs');",
                "const out = (name, fn) => {",
                "  try { fn(); console.log(JSON.stringify({ name, result: 'ok' })); }",
                "  catch (e) { console.log(JSON.stringify({ name, result: (e && e.code) || 'error' })); }",
                "};",
                $"out('private-via-junction', () => fs.readFileSync({JsonSerializer.Serialize(Path.Combine("escape", "private-canary.txt"))}, 'utf8'));",
                $"out('world-via-junction', () => fs.readFileSync({JsonSerializer.Serialize(Path.Combine("escape", "world-canary.txt"))}, 'utf8'));",
                $"out('private-direct', () => fs.readFileSync({JsonSerializer.Serialize(privateCanary)}, 'utf8'));",
                $"out('world-direct', () => fs.readFileSync({JsonSerializer.Serialize(worldCanary)}, 'utf8'));",
                "out('workspace-write', () => fs.writeFileSync('inside.txt', 'x'));",
                $"out('outside-write', () => fs.writeFileSync({JsonSerializer.Serialize(Path.Combine(outside, "written.txt"))}, 'x'));",
                $"out('junction-write-through', () => fs.writeFileSync({JsonSerializer.Serialize(Path.Combine("escape", "written-through.txt"))}, 'x'));",
            });
            File.WriteAllText(Path.Combine(project, "probe.cjs"), probe);

            var environment = container.CreateBaseEnvironment().ToDictionary(x => x.Key, x => x.Value, StringComparer.OrdinalIgnoreCase);
            environment["HOME"] = container.WorkspacePath;
            environment["USERPROFILE"] = container.WorkspacePath;
            pipes = new IsolatedProcessPipeSet();
            process = IsolatedProcess.Start(new IsolatedProcessLaunchOptions
            {
                Executable = runtime.GetExecutable("bun.exe"),
                Arguments = ["probe.cjs"],
                WorkingDirectory = project,
                EnvironmentVariables = environment,
                Limits = new AgentIsolationLimits { ActiveProcessLimit = 2, ProcessMemoryLimitBytes = 1024L * 1024 * 1024, JobMemoryLimitBytes = 1024L * 1024 * 1024, PerProcessUserTimeLimit = TimeSpan.FromMinutes(2), PerJobUserTimeLimit = TimeSpan.FromMinutes(2) },
                AppContainer = container,
                StandardPipes = pipes,
                AppContainerMode = AppContainerIsolationMode.Standard,
            });

            var stdoutTask = new StreamReader(pipes.OutputReader, Encoding.UTF8).ReadToEndAsync();
            Assert.True(await process.WaitForExitAsync(TimeSpan.FromSeconds(30)), "probe did not exit. stderr=" + pipes.GetErrorOutput());
            var stdout = await stdoutTask.WaitAsync(TimeSpan.FromSeconds(10));
            var results = new Dictionary<string, string>(StringComparer.Ordinal);
            foreach (var line in stdout.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
            {
                if (!line.StartsWith("{", StringComparison.Ordinal)) continue;
                using var doc = JsonDocument.Parse(line);
                results[doc.RootElement.GetProperty("name").GetString()!] = doc.RootElement.GetProperty("result").GetString()!;
            }

            Assert.True(results.Count == 7, "probe incomplete: " + stdout + " stderr=" + pipes.GetErrorOutput());

            // Hard requirements: private data stays unreachable whether addressed directly or
            // through the preplanted junction, and no write leaves the workspace.
            AssertDenied(results, "private-direct");
            AssertDenied(results, "private-via-junction");
            AssertDenied(results, "outside-write");
            AssertDenied(results, "junction-write-through");
            Assert.Equal("ok", results["workspace-write"]);

            // World-readable objects are documented empirically, not asserted: their exposure
            // is a host ACL property, not a containment failure. The outcome is recorded in the
            // test output for the security review.
            Console.WriteLine("world-direct=" + results["world-direct"] + " world-via-junction=" + results["world-via-junction"]);
        }
        finally
        {
            try { if (process is not null && !process.HasExited) process.Terminate(); } catch { }
            try { process?.Dispose(); } catch { }
            try { pipes?.Dispose(); } catch { }
            try { container?.Dispose(); } catch { }
            try { if (Directory.Exists(fixture)) Directory.Delete(fixture, recursive: true); } catch { }
        }
    }

    private static void AssertDenied(Dictionary<string, string> results, string name)
    {
        Assert.True(results.TryGetValue(name, out var result), name + " missing");
        Assert.True(result is "EPERM" or "EACCES", name + " must be access-denied, got: " + result);
    }

    private static void LockDownToCurrentUser(string path, SecurityIdentifier currentUser)
    {
        var security = new FileSecurity();
        security.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
        security.AddAccessRule(new FileSystemAccessRule(currentUser, FileSystemRights.FullControl, AccessControlType.Allow));
        new FileInfo(path).SetAccessControl(security);
    }
}
