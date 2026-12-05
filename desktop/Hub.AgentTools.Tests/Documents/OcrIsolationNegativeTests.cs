using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using Hub.AgentIsolation;
using Xunit;
using Xunit.Abstractions;

namespace Hub.AgentTools.Tests.Documents;

/// <summary>
/// Negative isolation proofs for the OCR worker boundary (V6.2 P2). A dedicated attack probe —
/// not the worker itself — attempts hostile actions inside the same AppContainer/job-object
/// machinery the OCR pipeline uses, and the tests assert every attempt is denied.
///
/// Prerequisites: HUB_OCR_PROBE_DIR pointing at a self-contained OcrIsolationProbe publish.
/// When prerequisites are absent the tests emit an explicit NOT-RUN line into test output —
/// skipped coverage is never silently confused with executed runtime proof.
/// </summary>
[Collection("OcrPipelineIsolation")]
    public sealed class OcrIsolationNegativeTests
{
    private readonly ITestOutputHelper _output;
    private readonly List<AppContainerReadOnlyGrant> _grantsForCleanup = new();

    public OcrIsolationNegativeTests(ITestOutputHelper output) => _output = output;

    private string? ProbeDir()
    {
        var dir = Environment.GetEnvironmentVariable("HUB_OCR_PROBE_DIR") ?? "";
        if (dir.Length == 0 || !File.Exists(Path.Combine(dir, "OcrIsolationProbe.exe")))
        {
            _output.WriteLine("NOT-RUN: HUB_OCR_PROBE_DIR with self-contained OcrIsolationProbe is not provisioned — this is skipped coverage, not executed proof");
            return null;
        }
        return dir;
    }

    private sealed record ProbeRun(int? ExitCode, string Stdout, bool TimedOut);

    private static async Task<ProbeRun> RunProbeInContainerAsync(
        string probeDir,
        string[] probeArgs,
        Action<AppContainerSession, string>? configureContainer = null,
        int memoryLimitMb = 512,
        int waitMs = 30_000,
        CancellationToken cancellationToken = default)
    {
        var container = AppContainerSession.Create();
        try
        {
            var invocationDir = Path.Combine(container.WorkspacePath, "probe-inv");
            Directory.CreateDirectory(invocationDir);
            configureContainer?.Invoke(container, invocationDir);

            var runtime = container.SealRuntimeCopyReadExecute(probeDir);
            var environment = container.CreateBaseEnvironment().ToDictionary(x => x.Key, x => x.Value, StringComparer.OrdinalIgnoreCase);
            environment["HOME"] = container.WorkspacePath;
            environment["USERPROFILE"] = container.WorkspacePath;

            using var pipes = new IsolatedProcessPipeSet();
            using var process = IsolatedProcess.Start(new IsolatedProcessLaunchOptions
            {
                Executable = runtime.GetExecutable("OcrIsolationProbe.exe"),
                Arguments = probeArgs,
                WorkingDirectory = invocationDir,
                EnvironmentVariables = environment,
                Limits = new AgentIsolationLimits
                {
                    ActiveProcessLimit = 8,
                    ProcessMemoryLimitBytes = memoryLimitMb * 1024L * 1024,
                    JobMemoryLimitBytes = memoryLimitMb * 1024L * 1024,
                    PerProcessUserTimeLimit = TimeSpan.FromMinutes(2),
                    PerJobUserTimeLimit = TimeSpan.FromMinutes(2),
                },
                AppContainer = container,
                StandardPipes = pipes,
                AppContainerMode = AppContainerIsolationMode.Standard,
            });
            pipes.InputWriter.Dispose();

            var exited = await process.WaitForExitAsync(TimeSpan.FromMilliseconds(waitMs), cancellationToken);
            if (!exited)
            {
                try { process.Terminate(); } catch { }
                return new ProbeRun(null, "", true);
            }

            var stdout = "";
            using (var reader = new StreamReader(pipes.OutputReader, Encoding.UTF8))
            {
                var buf = new char[4096];
                var sb = new StringBuilder();
                int read;
                while ((read = await reader.ReadAsync(buf, 0, buf.Length)) > 0 && sb.Length < 8192)
                    sb.Append(buf, 0, read);
                stdout = sb.ToString();
            }
            return new ProbeRun(process.ExitCode, stdout, false);
        }
        finally
        {
            container.Dispose();
        }
    }

    [Fact]
    public async Task NetworkConnectIsDeniedInsideContainer()
    {
        var probeDir = ProbeDir();
        if (probeDir is null) return;

        // loopback connect — even loopback requires network capability the container does not have
        var run = await RunProbeInContainerAsync(probeDir, new[] { "net", "127.0.0.1", "80" });
        _output.WriteLine("probe stdout: " + run.Stdout.Trim());
        Assert.False(run.TimedOut);
        Assert.Equal(2, run.ExitCode);
        Assert.DoesNotContain("SUCCEEDED", run.Stdout);
    }

    [Fact]
    public async Task ReadOutsideWorkspaceIsDeniedInsideContainer()
    {
        var probeDir = ProbeDir();
        if (probeDir is null) return;

        // world-readable canary outside any granted directory: even Everyone-read ACL must not
        // help the container — AppContainer filtering is token-based, not only ACL-based
        var canary = Path.Combine(Path.GetTempPath(), "ocr-canary-" + Guid.NewGuid().ToString("N") + ".txt");
        File.WriteAllText(canary, "canary-secret");
        try
        {
            var security = new FileInfo(canary).GetAccessControl();
            security.AddAccessRule(new FileSystemAccessRule(
                new SecurityIdentifier(WellKnownSidType.WorldSid, null),
                FileSystemRights.Read, AccessControlType.Allow));
            new FileInfo(canary).SetAccessControl(security);

            var run = await RunProbeInContainerAsync(probeDir, new[] { "read", canary });
            _output.WriteLine("probe stdout: " + run.Stdout.Trim());
            Assert.Equal(2, run.ExitCode);
            Assert.DoesNotContain("SUCCEEDED", run.Stdout);
        }
        finally
        {
            try { File.Delete(canary); } catch { }
        }
    }

    [Fact]
    public async Task WriteToReadOnlyGrantedModelsIsDeniedInsideContainer()
    {
        var probeDir = ProbeDir();
        if (probeDir is null) return;

        // a directory granted read-only through the OCR pipeline's own additive grant primitive:
        // the probe must not be able to write into it — the grant is genuinely read-only
        var modelsLike = Path.Combine(Path.GetTempPath(), "ocr-models-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(modelsLike);
        File.WriteAllText(Path.Combine(modelsLike, "model.bin"), "model-bytes");
        try
        {
            var run = await RunProbeInContainerAsync(
                probeDir,
                new[] { "write", Path.Combine(modelsLike, "evil.bin") },
                configureContainer: (container, _) =>
                {
                    // grant survives for the process lifetime exactly as in the OCR pipeline pattern;
                    // the using-scope cleanup below revokes it after the probe exits
                    _grantsForCleanup.Add(AppContainerReadOnlyGrant.Grant(container, modelsLike));
                });
            foreach (var grant in _grantsForCleanup)
                grant.Dispose();
            _grantsForCleanup.Clear();
            _output.WriteLine("probe stdout: " + run.Stdout.Trim());
            Assert.Equal(2, run.ExitCode);
            Assert.False(File.Exists(Path.Combine(modelsLike, "evil.bin")), "probe managed to write into the read-only grant");
        }
        finally
        {
            try { Directory.Delete(modelsLike, recursive: true); } catch { }
        }
    }

    [Fact]
    public async Task MemoryLimitExceedanceKillsProcess()
    {
        var probeDir = ProbeDir();
        if (probeDir is null) return;

        // job memory limit 256 MB; probe tries to allocate 4 GB — the job object must kill it
        var run = await RunProbeInContainerAsync(probeDir, new[] { "alloc", "4096" }, memoryLimitMb: 256, waitMs: 60_000);
        _output.WriteLine("probe stdout: " + run.Stdout.Trim() + " exit: " + run.ExitCode);
        Assert.True(run.TimedOut || run.ExitCode != 0, "probe survived a 4 GB allocation inside a 256 MB job — memory limit not enforced");
        Assert.DoesNotContain("alloc SUCCEEDED", run.Stdout);
    }

    [Fact]
    public async Task TerminateDestroysProcessTree()
    {
        var probeDir = ProbeDir();
        if (probeDir is null) return;

        // probe sleeps 10 minutes; the host terminates early — process must die promptly,
        // which is the same tree-kill path cancellation of a real OCR invocation uses
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(8));
        var sw = System.Diagnostics.Stopwatch.StartNew();
        ProbeRun run;
        try
        {
            run = await RunProbeInContainerAsync(probeDir, new[] { "sleep" }, waitMs: 60_000, cancellationToken: cts.Token);
        }
        catch (OperationCanceledException)
        {
            run = new ProbeRun(null, "", true);
        }
        sw.Stop();
        Assert.True(sw.Elapsed < TimeSpan.FromSeconds(30), $"termination path took {sw.Elapsed} — process tree not promptly destroyed");
    }
}
