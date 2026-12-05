using System.Security.Cryptography;
using Hub.AgentIsolation;
using Hub.Desktop.OpenCode;
using Xunit;

namespace Hub.Desktop.Tests;

public sealed class OpenCodeBrokeredOcrTests
{
    [Fact]
    public void MissingWorkerPinPreventsBrokerExecutorCreation()
    {
        var layout = RealOcrLayoutOrNull();
        if (layout is null) return;
        Assert.Null(OpenCodeBrokeredOcrExecutor.TryCreate(layout.Value.OcrRoot, null));
        Assert.Null(OpenCodeBrokeredOcrExecutor.TryCreate(layout.Value.OcrRoot, ""));
    }

    [Fact]
    public async Task WrongWorkerPinFailsClosedBeforeAnyWorkerLaunch()
    {
        var layout = RealOcrLayoutOrNull();
        if (layout is null) return;
        var executor = OpenCodeBrokeredOcrExecutor.TryCreate(layout.Value.OcrRoot, new string('0', 64));
        Assert.NotNull(executor);
        var input = await File.ReadAllBytesAsync(layout.Value.ScanPdf);
        var hash = Convert.ToHexString(SHA256.HashData(input)).ToLowerInvariant();
        var request = new BrokeredOcrRequest(hash, "fast", [1], input.LongLength, 10_000);

        var failure = await Assert.ThrowsAsync<BrokeredOcrException>(() => executor.ExecuteAsync(request, input, CancellationToken.None));
        Assert.Equal("worker-pin-mismatch", failure.Code);
    }

    [Fact]
    public async Task BrokerPipeRejectsInputHashMismatchBeforeAnyWorkerLaunch()
    {
        var layout = RealOcrLayoutOrNull();
        if (layout is null) return;
        var executor = OpenCodeBrokeredOcrExecutor.TryCreate(layout.Value.OcrRoot, layout.Value.WorkerHash);
        Assert.NotNull(executor);
        using var container = AppContainerSession.Create();
        await using var server = BrokeredOcrPipeServer.Create(container, executor.ExecuteAsync);
        var input = await File.ReadAllBytesAsync(layout.Value.ScanPdf);

        var failure = await Assert.ThrowsAsync<BrokeredOcrException>(() => BrokeredOcrPipeClient.InvokeAsync(
            server.PipeName,
            input,
            new string('0', 64),
            [1],
            "fast",
            10_000,
            CancellationToken.None));
        Assert.Equal("input-hash-mismatch", failure.Code);

        // The listener must create a fresh ACL-identical pipe instance after every accepted
        // connection; a one-shot pipe would silently disable later OCR requests in the session.
        var second = await Assert.ThrowsAsync<BrokeredOcrException>(() => BrokeredOcrPipeClient.InvokeAsync(
            server.PipeName,
            input,
            new string('0', 64),
            [1],
            "fast",
            10_000,
            CancellationToken.None));
        Assert.Equal("input-hash-mismatch", second.Code);
    }

    [Fact]
    public async Task CancellationStopsBrokeredWorkerInvocationWithinTeardownBudget()
    {
        var layout = RealOcrLayoutOrNull();
        if (layout is null) return;
        var executor = OpenCodeBrokeredOcrExecutor.TryCreate(layout.Value.OcrRoot, layout.Value.WorkerHash);
        Assert.NotNull(executor);
        var input = await File.ReadAllBytesAsync(layout.Value.ScanPdf);
        var hash = Convert.ToHexString(SHA256.HashData(input)).ToLowerInvariant();
        var request = new BrokeredOcrRequest(hash, "fast", [1], input.LongLength, 600_000);
        using var cancellation = new CancellationTokenSource(TimeSpan.FromMilliseconds(500));
        var started = Environment.TickCount64;

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => executor.ExecuteAsync(request, input, cancellation.Token));
        Assert.True(Environment.TickCount64 - started < 10_000, "brokered OCR cancellation/teardown exceeded the bounded budget");
    }

    [Fact]
    public async Task PipeAclRejectsADifferentAppContainerPackageSid()
    {
        using var allowed = AppContainerSession.Create();
        using var denied = AppContainerSession.Create();
        await using var server = BrokeredOcrPipeServer.Create(
            allowed,
            static (_, _, _) => Task.FromResult(new BrokeredOcrPipeExecution([1], 0)));

        var testHostDirectory = Path.GetDirectoryName(TestHostPath())
            ?? throw new InvalidOperationException("Test host directory is unavailable.");
        var runtime = denied.SealRuntimeCopyReadExecute(testHostDirectory);
        var executable = runtime.GetExecutable(Path.GetFileName(TestHostPath()));
        var marker = Path.Combine(denied.WorkspacePath, "pipe-probe.txt");
        using var process = IsolatedProcess.Start(new IsolatedProcessLaunchOptions
        {
            Executable = executable,
            Arguments = ["probe-pipe-connect", server.PipeName, marker],
            WorkingDirectory = denied.WorkspacePath,
            EnvironmentVariables = denied.CreateBaseEnvironment(),
            Limits = new AgentIsolationLimits
            {
                ActiveProcessLimit = 1,
                ProcessMemoryLimitBytes = 512L * 1024 * 1024,
                JobMemoryLimitBytes = 768L * 1024 * 1024,
                PerProcessUserTimeLimit = TimeSpan.FromSeconds(10),
                PerJobUserTimeLimit = TimeSpan.FromSeconds(20),
            },
            AppContainer = denied,
            AppContainerMode = AppContainerIsolationMode.Standard,
        });

        Assert.True(process.WaitForExit(TimeSpan.FromSeconds(10)), "The cross-container pipe probe did not finish.");
        var outcome = File.Exists(marker) ? File.ReadAllText(marker) : "missing-marker";
        Assert.NotEqual("connected", outcome);
        Assert.Equal(24, process.ExitCode);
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

    private static (string OcrRoot, string ScanPdf, string WorkerHash)? RealOcrLayoutOrNull()
    {
        if (!string.Equals(Environment.GetEnvironmentVariable("HUB_RUN_OPENCODE_SHIM_TESTS"), "1", StringComparison.Ordinal)) return null;
        var artifacts = OpenCodeShimTestArtifacts.Resolve();
        var root = FindRepositoryRoot();
        var scan = Path.Combine(root, "desktop", "opencode-shim", "acceptance", "fixtures", "fixture-scanned.pdf");
        var manifest = OpenCodeShimTestArtifacts.ReadManifest(Path.Combine(root, "desktop", "opencode-shim", "artifact-manifest.json"));
        if (!File.Exists(scan)) return null;
        return (Path.Combine(artifacts.RuntimeRoot, "ocr"), scan, manifest["ocr/worker/Hub.Documents.Worker.exe"].Sha256);
    }

    private static string FindRepositoryRoot()
    {
        var directory = new DirectoryInfo(AppContext.BaseDirectory);
        while (directory is not null)
        {
            if (File.Exists(Path.Combine(directory.FullName, "desktop", "Hub.Desktop.sln"))) return directory.FullName;
            directory = directory.Parent;
        }

        throw new InvalidOperationException("Could not locate the repository root.");
    }
}
