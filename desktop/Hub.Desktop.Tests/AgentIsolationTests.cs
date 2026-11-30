using System.Diagnostics;
using System.Net;
using System.Security.AccessControl;
using Hub.AgentIsolation;
using Xunit;

namespace Hub.Desktop.Tests;

public sealed class AgentIsolationTests
{
    [Fact]
    public void LauncherStartsSuspendedAssignsJobAndReturnsControlledProcessExit()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create();
        var marker = WorkspaceFile(container, "normal.txt");
        using var process = StartHost(
            container,
            fixture,
            ["write-file", marker, "ok"],
            Limits());

        Assert.True(process.WaitForExit(TimeSpan.FromSeconds(10)), "The controlled process did not exit.");
        Assert.Equal(42, process.ExitCode);
        Assert.Equal("ok", File.ReadAllText(marker));
    }

    [Fact]
    public void ActiveProcessLimitOnePreventsChildProcessExecution()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create(AppContainerCapabilities.RegistryRead);
        var controlMarker = WorkspaceFile(container, "child-control.txt");
        using (var control = StartHost(
            container,
            fixture,
            ["spawn-child-write", controlMarker],
            Limits(activeProcessLimit: 16)))
        {
            Assert.True(control.WaitForExit(TimeSpan.FromSeconds(10)), "The positive-control parent did not finish.");
            var controlError = File.Exists(controlMarker + ".parent-error") ? File.ReadAllText(controlMarker + ".parent-error") : "no parent diagnostic";
            var copiedExe = Path.Combine(fixture.PathFor("runtime"), "Hub.AgentIsolation.TestHost.exe");
            var acl = new FileInfo(copiedExe).GetAccessControl().GetSecurityDescriptorSddlForm(AccessControlSections.Access);
            Assert.True(File.Exists(controlMarker), "Positive control failed: the child could not execute even without the restrictive limit. " + controlError + " ACL: " + acl);
        }

        var marker = WorkspaceFile(container, "child.txt");
        using var process = StartHost(
            container,
            fixture,
            ["spawn-child-write", marker],
            Limits(activeProcessLimit: 1));

        Assert.True(process.WaitForExit(TimeSpan.FromSeconds(10)), "The limited parent process did not finish.");
        Assert.False(File.Exists(marker), "A child process executed despite the active-process limit.");
    }

    [Fact]
    public void ProcessMemoryLimitStopsAllocationBeforeMarkerWrite()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create();
        var controlMarker = WorkspaceFile(container, "allocation-control.txt");
        using (var control = StartHost(
            container,
            fixture,
            ["allocate-megabytes", "32", controlMarker],
            Limits()))
        {
            Assert.True(control.WaitForExit(TimeSpan.FromSeconds(10)), "The positive-control allocation did not finish.");
            Assert.True(File.Exists(controlMarker), "Positive control failed: a bounded allocation could not complete without the restrictive limit.");
        }

        var marker = WorkspaceFile(container, "allocation.txt");
        using var process = StartHost(
            container,
            fixture,
            ["allocate-megabytes", "256", marker],
            Limits(processMemoryMegabytes: 96, jobMemoryMegabytes: 128));

        Assert.True(process.WaitForExit(TimeSpan.FromSeconds(10)), "The allocation process did not finish.");
        Assert.False(File.Exists(marker), "The process survived a memory allocation above the job limit.");
    }

    [Fact]
    public void UserTimeLimitStopsCpuBusyProcessBeforeMarkerWrite()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create();
        var controlMarker = WorkspaceFile(container, "busy-control.txt");
        using (var control = StartHost(
            container,
            fixture,
            ["busy-write", "100", controlMarker],
            Limits()))
        {
            Assert.True(control.WaitForExit(TimeSpan.FromSeconds(10)), "The positive-control CPU probe did not finish.");
            Assert.True(File.Exists(controlMarker), "Positive control failed: a short CPU probe could not complete without the restrictive limit.");
        }

        var marker = WorkspaceFile(container, "busy.txt");
        using var process = StartHost(
            container,
            fixture,
            ["busy-write", "30000", marker],
            Limits(perProcessUserTime: TimeSpan.FromSeconds(1), perJobUserTime: TimeSpan.FromSeconds(2)));

        Assert.True(process.WaitForExit(TimeSpan.FromSeconds(8)), "The CPU-busy process was not stopped by the user-time limit.");
        Assert.False(File.Exists(marker), "The CPU-busy process survived past the user-time limit.");
    }

    [Fact]
    public void ClosingJobKillsChildProcessTree()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create(AppContainerCapabilities.RegistryRead);
        var pidFile = WorkspaceFile(container, "child.pid");
        int childPid;
        using (var process = StartHost(
            container,
            fixture,
            ["spawn-sleeping-child", pidFile],
            Limits(activeProcessLimit: 4)))
        {
            Assert.True(process.WaitForExit(TimeSpan.FromSeconds(10)), "The parent process did not start the child and exit.");
            childPid = int.Parse(File.ReadAllText(pidFile));
            Assert.True(ProcessExists(childPid), "The child process should still be running while the job handle is open.");
        }

        var deadline = Environment.TickCount64 + 5000;
        while (Environment.TickCount64 < deadline && ProcessExists(childPid))
        {
            Thread.Sleep(50);
        }

        Assert.False(ProcessExists(childPid), "Closing the job did not kill the child process tree.");
    }


    [Fact]
    public void WorkspaceWriteSucceedsButRuntimeAndOutsideWritesAreDenied()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create();
        var workspaceMarker = WorkspaceFile(container, "workspace-write.txt");
        using (var positive = StartHost(
            container,
            fixture,
            ["write-file", workspaceMarker, "allowed"],
            Limits()))
        {
            Assert.True(positive.WaitForExit(TimeSpan.FromSeconds(10)), "The workspace positive control did not finish.");
            Assert.Equal("allowed", File.ReadAllText(workspaceMarker));
        }

        var runtimeWrite = Path.Combine(fixture.PathFor("runtime"), "runtime-write.txt");
        using (var runtimeAttempt = StartHost(
            container,
            fixture,
            ["write-file", runtimeWrite, "denied"],
            Limits()))
        {
            Assert.True(runtimeAttempt.WaitForExit(TimeSpan.FromSeconds(10)), "The runtime write probe did not finish.");
            Assert.False(File.Exists(runtimeWrite), "The sandboxed process wrote into the read-only runtime tree.");
        }

        var outsideWrite = fixture.PathFor("outside-write.txt");
        using var outsideAttempt = StartHost(
            container,
            fixture,
            ["write-file", outsideWrite, "denied"],
            Limits());
        Assert.True(outsideAttempt.WaitForExit(TimeSpan.FromSeconds(10)), "The outside write probe did not finish.");
        Assert.False(File.Exists(outsideWrite), "The sandboxed process wrote outside its workspace.");
    }

    [Fact]
    public void WorkspaceReadSucceedsButOutsideWorkspaceReadIsDenied()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create();
        var insideInput = WorkspaceFile(container, "inside-input.txt");
        var insideOutput = WorkspaceFile(container, "inside-output.txt");
        File.WriteAllText(insideInput, "inside-value");
        using (var positive = StartHost(
            container,
            fixture,
            ["read-file", insideInput, insideOutput],
            Limits()))
        {
            Assert.True(positive.WaitForExit(TimeSpan.FromSeconds(10)), "The workspace read positive control did not finish.");
            Assert.Equal("inside-value", File.ReadAllText(insideOutput));
        }

        var outsideInput = fixture.PathFor("outside-secret.txt");
        var outsideOutput = WorkspaceFile(container, "outside-output.txt");
        File.WriteAllText(outsideInput, "outside-secret");
        using var attempt = StartHost(
            container,
            fixture,
            ["read-file", outsideInput, outsideOutput],
            Limits());
        Assert.True(attempt.WaitForExit(TimeSpan.FromSeconds(10)), "The outside read probe did not finish.");
        Assert.False(File.Exists(outsideOutput) && File.ReadAllText(outsideOutput).Contains("outside-secret"), "The sandboxed process read a file outside its workspace.");
    }


    [Fact]
    public void HostEnvironmentSecretsAreNotInherited()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create();
        var variable = "HUB_OC1_SECRET_" + Guid.NewGuid().ToString("N");
        var output = WorkspaceFile(container, "env-value.txt");
        Environment.SetEnvironmentVariable(variable, "host-secret");
        try
        {
            using var process = StartHost(
                container,
                fixture,
                ["write-env", variable, output],
                Limits());
            Assert.True(process.WaitForExit(TimeSpan.FromSeconds(10)), "The environment probe did not finish.");
            Assert.Equal("<missing>", File.ReadAllText(output));
        }
        finally
        {
            Environment.SetEnvironmentVariable(variable, null);
        }
    }

    [Fact]
    public void LoopbackConnectionIsDeniedWithoutNetworkCapabilities()
    {
        using var fixture = new TempDirectory();
        using var container = AppContainerSession.Create();
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var port = ((IPEndPoint)listener.LocalEndpoint).Port;
        var marker = WorkspaceFile(container, "loopback-connected.txt");
        using var process = StartHost(
            container,
            fixture,
            ["connect-write", "127.0.0.1", port.ToString(), "750", marker],
            Limits());

        Assert.True(process.WaitForExit(TimeSpan.FromSeconds(5)), "The loopback probe did not finish.");
        Assert.False(File.Exists(marker), "The sandboxed process connected to a host loopback listener without network capabilities.");
    }

    private static IsolatedProcess StartHost(AppContainerSession container, TempDirectory fixture, string[] arguments, AgentIsolationLimits limits)
    {
        return IsolatedProcess.Start(new IsolatedProcessLaunchOptions
        {
            ExecutablePath = CopyTestHostIntoRuntime(container, fixture),
            Arguments = arguments,
            WorkingDirectory = container.WorkspacePath,
            EnvironmentVariables = container.CreateBaseEnvironment(),
            Limits = limits,
            AppContainer = container,
        });
    }


    private static string CopyTestHostIntoRuntime(AppContainerSession container, TempDirectory fixture)
    {
        var sourceDirectory = Path.GetDirectoryName(TestHostPath())
            ?? throw new InvalidOperationException("Test host directory is unavailable.");
        var targetDirectory = fixture.PathFor("runtime");
        Directory.CreateDirectory(targetDirectory);
        container.GrantRuntimeReadExecute(targetDirectory);
        container.SetLowIntegrityLabel(targetDirectory);
        CopyDirectory(sourceDirectory, targetDirectory);
        return Path.Combine(targetDirectory, Path.GetFileName(TestHostPath()));
    }

    private static void CopyDirectory(string sourceDirectory, string targetDirectory)
    {
        Directory.CreateDirectory(targetDirectory);
        foreach (var file in Directory.EnumerateFiles(sourceDirectory, "*", SearchOption.AllDirectories))
        {
            var relative = Path.GetRelativePath(sourceDirectory, file);
            var target = Path.Combine(targetDirectory, relative);
            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            File.Copy(file, target, overwrite: true);
        }
    }

    private static string WorkspaceFile(AppContainerSession container, string name)
    {
        return Path.Combine(container.WorkspacePath, name);
    }

    private static AgentIsolationLimits Limits(
        int activeProcessLimit = 1,
        long processMemoryMegabytes = 512,
        long jobMemoryMegabytes = 768,
        TimeSpan? perProcessUserTime = null,
        TimeSpan? perJobUserTime = null)
    {
        return new AgentIsolationLimits
        {
            ActiveProcessLimit = activeProcessLimit,
            ProcessMemoryLimitBytes = processMemoryMegabytes * 1024 * 1024,
            JobMemoryLimitBytes = jobMemoryMegabytes * 1024 * 1024,
            PerProcessUserTimeLimit = perProcessUserTime ?? TimeSpan.FromSeconds(10),
            PerJobUserTimeLimit = perJobUserTime ?? TimeSpan.FromSeconds(20),
        };
    }

    private static string TestHostPath()
    {
        var desktopRoot = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "..", "..", "..", ".."));
        var configuration = AppContext.BaseDirectory.Contains($"{Path.DirectorySeparatorChar}Release{Path.DirectorySeparatorChar}", StringComparison.OrdinalIgnoreCase)
            ? "Release"
            : "Debug";
        var path = Path.Combine(
            desktopRoot,
            "Hub.AgentIsolation.TestHost",
            "bin",
            configuration,
            "net8.0",
            "win-x64",
            "Hub.AgentIsolation.TestHost.exe");
        Assert.True(File.Exists(path), $"Isolation test host was not built at {path}.");
        return path;
    }

    private static bool ProcessExists(int processId)
    {
        try
        {
            using var process = Process.GetProcessById(processId);
            return !process.HasExited;
        }
        catch (ArgumentException)
        {
            return false;
        }
        catch (InvalidOperationException)
        {
            return false;
        }
    }

    private sealed class TempDirectory : IDisposable
    {
        public TempDirectory()
        {
            Path = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "hub-agent-isolation-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(Path);
        }

        public string Path { get; }

        public string PathFor(string name) => System.IO.Path.Combine(Path, name);

        public void Dispose()
        {
            try
            {
                Directory.Delete(Path, recursive: true);
            }
            catch (IOException)
            {
            }
            catch (UnauthorizedAccessException)
            {
            }
        }
    }
}
