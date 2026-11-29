using System.Diagnostics;
using Hub.AgentIsolation;
using Xunit;

namespace Hub.Desktop.Tests;

public sealed class AgentIsolationTests
{
    [Fact]
    public void LauncherStartsSuspendedAssignsJobAndReturnsControlledProcessExit()
    {
        using var fixture = new TempDirectory();
        var marker = fixture.PathFor("normal.txt");
        using var process = StartHost(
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
        var controlMarker = fixture.PathFor("child-control.txt");
        using (var control = StartHost(
            fixture,
            ["spawn-child-write", controlMarker],
            Limits(activeProcessLimit: 4),
            allowChildProcesses: true))
        {
            Assert.True(control.WaitForExit(TimeSpan.FromSeconds(10)), "The positive-control parent did not finish.");
            Assert.True(File.Exists(controlMarker), "Positive control failed: the child could not execute even without the restrictive limit.");
        }

        var marker = fixture.PathFor("child.txt");
        using var process = StartHost(
            fixture,
            ["spawn-child-write", marker],
            Limits(activeProcessLimit: 1),
            allowChildProcesses: true);

        Assert.True(process.WaitForExit(TimeSpan.FromSeconds(10)), "The limited parent process did not finish.");
        Assert.False(File.Exists(marker), "A child process executed despite the active-process limit.");
    }

    [Fact]
    public void ProcessMemoryLimitStopsAllocationBeforeMarkerWrite()
    {
        using var fixture = new TempDirectory();
        var controlMarker = fixture.PathFor("allocation-control.txt");
        using (var control = StartHost(
            fixture,
            ["allocate-megabytes", "32", controlMarker],
            Limits()))
        {
            Assert.True(control.WaitForExit(TimeSpan.FromSeconds(10)), "The positive-control allocation did not finish.");
            Assert.True(File.Exists(controlMarker), "Positive control failed: a bounded allocation could not complete without the restrictive limit.");
        }

        var marker = fixture.PathFor("allocation.txt");
        using var process = StartHost(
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
        var controlMarker = fixture.PathFor("busy-control.txt");
        using (var control = StartHost(
            fixture,
            ["busy-write", "100", controlMarker],
            Limits()))
        {
            Assert.True(control.WaitForExit(TimeSpan.FromSeconds(10)), "The positive-control CPU probe did not finish.");
            Assert.True(File.Exists(controlMarker), "Positive control failed: a short CPU probe could not complete without the restrictive limit.");
        }

        var marker = fixture.PathFor("busy.txt");
        using var process = StartHost(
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
        var pidFile = fixture.PathFor("child.pid");
        int childPid;
        using (var process = StartHost(
            fixture,
            ["spawn-sleeping-child", pidFile],
            Limits(activeProcessLimit: 4),
            allowChildProcesses: true))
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

    private static IsolatedProcess StartHost(TempDirectory fixture, string[] arguments, AgentIsolationLimits limits, bool allowChildProcesses = false)
    {
        return IsolatedProcess.Start(new IsolatedProcessLaunchOptions
        {
            ExecutablePath = TestHostPath(),
            Arguments = arguments,
            WorkingDirectory = fixture.Path,
            EnvironmentVariables = new Dictionary<string, string?>
            {
                ["SystemRoot"] = Environment.GetEnvironmentVariable("SystemRoot"),
                ["TEMP"] = fixture.Path,
                ["TMP"] = fixture.Path,
                ["DOTNET_CLI_TELEMETRY_OPTOUT"] = "1",
            },
            Limits = limits,
            ChildProcessPolicy = allowChildProcesses ? AgentChildProcessPolicy.Allowed : AgentChildProcessPolicy.Restricted,
        });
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
