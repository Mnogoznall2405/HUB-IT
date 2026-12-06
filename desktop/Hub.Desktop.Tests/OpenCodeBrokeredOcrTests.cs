using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Text;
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
        using var executor = OpenCodeBrokeredOcrExecutor.TryCreate(layout.Value.OcrRoot, new string('0', 64));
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
        using var executor = OpenCodeBrokeredOcrExecutor.TryCreate(layout.Value.OcrRoot, layout.Value.WorkerHash);
        Assert.NotNull(executor);
        using var container = AppContainerSession.Create();
        await using var server = BrokeredOcrPipeServer.Create(container, executor.ExecuteAsync);
        var input = await File.ReadAllBytesAsync(layout.Value.ScanPdf);
        var inputCopy = Path.Combine(container.WorkspacePath, "input.pdf");
        await File.WriteAllBytesAsync(inputCopy, input);
        var runtime = container.SealRuntimeCopyReadExecute(TestHostDirectory());

        // The listener must create a fresh ACL-identical pipe instance after every accepted
        // connection; a one-shot pipe would silently disable later OCR requests in the session.
        for (var attempt = 0; attempt < 2; attempt++)
        {
            var marker = Path.Combine(container.WorkspacePath, "ocr-client-" + attempt + ".txt");
            using var process = StartBrokeredOcrClient(container, runtime, server.PipeName, inputCopy, marker, new string('0', 64));
            Assert.True(await process.WaitForExitAsync(TimeSpan.FromSeconds(15)), "The in-container OCR pipe client did not finish.");
            Assert.Equal("brokered:input-hash-mismatch", File.ReadAllText(marker));
        }
    }

    [Fact]
    public async Task RealBrokeredOcrExecutorProducesBoundedOutput()
    {
        var layout = RealOcrLayoutOrNull();
        if (layout is null) return;
        using var executor = OpenCodeBrokeredOcrExecutor.TryCreate(layout.Value.OcrRoot, layout.Value.WorkerHash);
        Assert.NotNull(executor);
        var input = await File.ReadAllBytesAsync(layout.Value.ScanPdf);
        var hash = Convert.ToHexString(SHA256.HashData(input)).ToLowerInvariant();
        var failure = await Record.ExceptionAsync(() => executor.ExecuteAsync(
            new BrokeredOcrRequest(hash, "fast", [1], input.LongLength, 120_000),
            input,
            CancellationToken.None));
        if (failure is not null)
            throw new InvalidOperationException("real brokered OCR failed: " + failure.GetType().Name + " " + failure.Message, failure);
    }

    [Fact]
    public async Task CancellationStopsBrokeredWorkerInvocationWithinTeardownBudget()
    {
        var layout = RealOcrLayoutOrNull();
        if (layout is null) return;
        using var executor = OpenCodeBrokeredOcrExecutor.TryCreate(layout.Value.OcrRoot, layout.Value.WorkerHash);
        Assert.NotNull(executor);
        var input = await File.ReadAllBytesAsync(layout.Value.ScanPdf);
        var hash = Convert.ToHexString(SHA256.HashData(input)).ToLowerInvariant();
        var request = new BrokeredOcrRequest(hash, "fast", [1], input.LongLength, 240_000);
        using var cancellation = new CancellationTokenSource(TimeSpan.FromMilliseconds(500));
        var started = Environment.TickCount64;

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => executor.ExecuteAsync(request, input, cancellation.Token));
        Assert.True(Environment.TickCount64 - started < 10_000, "brokered OCR cancellation/teardown exceeded the bounded budget");
    }

    [Fact]
    public async Task SameUserNonContainerClientIsRejectedAfterConnect()
    {
        using var container = AppContainerSession.Create();
        var executorCalls = 0;
        await using var server = BrokeredOcrPipeServer.Create(
            container,
            (_, _, _) =>
            {
                executorCalls++;
                return Task.FromResult(new BrokeredOcrPipeExecution([1], 0));
            });
        var input = new byte[] { 1, 2, 3, 4 };
        var hash = Convert.ToHexString(SHA256.HashData(input)).ToLowerInvariant();

        var failure = await Record.ExceptionAsync(() => BrokeredOcrPipeClient.InvokeAsync(
            server.PipeName,
            input,
            hash,
            [1],
            "fast",
            10_000,
            CancellationToken.None));

        Assert.NotNull(failure);
        Assert.True(failure is IOException or BrokeredOcrException, "unexpected failure type: " + failure.GetType().FullName);
        if (failure is BrokeredOcrException brokered)
            Assert.Equal("client-container-mismatch", brokered.Code);
        Assert.Equal(0, executorCalls);
    }

    [Fact]
    public async Task PipeListenerSurvivesFourHeldConnections()
    {
        using var container = AppContainerSession.Create();
        var inputPath = Path.Combine(container.WorkspacePath, "input.bin");
        await File.WriteAllBytesAsync(inputPath, Enumerable.Range(1, 64).Select(x => (byte)x).ToArray());
        var runtime = container.SealRuntimeCopyReadExecute(TestHostDirectory());
        var started = 0;
        var allStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var server = BrokeredOcrPipeServer.Create(
            container,
            async (_, _, cancellation) =>
            {
                var generation = Interlocked.Increment(ref started);
                if (generation <= 4)
                {
                    if (generation == 4) allStarted.TrySetResult();
                    await release.Task.WaitAsync(cancellation);
                }
                return new BrokeredOcrPipeExecution([1], 0);
            });

        var processes = new List<IsolatedProcess>();
        try
        {
            for (var index = 0; index < 4; index++)
            {
                processes.Add(StartBrokeredOcrClient(
                    container,
                    runtime,
                    server.PipeName,
                    inputPath,
                    Path.Combine(container.WorkspacePath, "held-" + index + ".txt")));
            }

            await Task.Delay(500);
            var earlyOutcomes = Enumerable.Range(0, 4)
                .Select(index => Path.Combine(container.WorkspacePath, "held-" + index + ".txt"))
                .Where(File.Exists)
                .Select(path => Path.GetFileName(path) + "=" + File.ReadAllText(path))
                .ToArray();
            if (earlyOutcomes.Length > 0)
                throw new InvalidOperationException("held OCR clients exited before executor start: " + string.Join(";", earlyOutcomes));
            await allStarted.Task.WaitAsync(TimeSpan.FromSeconds(15));
            // Let the accept loop reach replacement-instance creation while all four bounded
            // connection slots are genuinely held. The pre-fix listener died permanently here.
            await Task.Delay(400);
            release.TrySetResult();
            for (var index = 0; index < processes.Count; index++)
            {
                Assert.True(await processes[index].WaitForExitAsync(TimeSpan.FromSeconds(10)), "held client " + index + " did not finish");
                Assert.Equal("ok:0:1", File.ReadAllText(Path.Combine(container.WorkspacePath, "held-" + index + ".txt")));
            }

            var finalMarker = Path.Combine(container.WorkspacePath, "after-release.txt");
            using var finalProcess = StartBrokeredOcrClient(container, runtime, server.PipeName, inputPath, finalMarker);
            Assert.True(await finalProcess.WaitForExitAsync(TimeSpan.FromSeconds(10)), "post-release OCR client did not finish");
            Assert.Equal("ok:0:1", File.ReadAllText(finalMarker));
        }
        finally
        {
            release.TrySetResult();
            foreach (var process in processes)
            {
                try { if (!process.HasExited) process.Terminate(); } catch { }
                try { process.Dispose(); } catch { }
            }
        }
    }

    [Fact]
    public async Task ReadOnlySourcePayloadExecutesWithoutMutatingSourceAcls()
    {
        var fixture = Path.Combine(Path.GetTempPath(), "ocr-readonly-payload-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(fixture);
        OpenCodeBrokeredOcrExecutor? executor = null;
        try
        {
            var ocrRoot = CreateFakeOcrPayload(fixture);
            SetReadOnlyRecursive(ocrRoot);
            var aclsBefore = CaptureAclSnapshot(ocrRoot);
            var workerPath = Path.Combine(ocrRoot, "worker", "Hub.Documents.Worker.exe");
            var workerHash = Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(workerPath))).ToLowerInvariant();
            executor = OpenCodeBrokeredOcrExecutor.TryCreate(ocrRoot, workerHash);
            Assert.NotNull(executor);
            var input = Encoding.UTF8.GetBytes("%PDF-1.4 fake fixture");
            var hash = Convert.ToHexString(SHA256.HashData(input)).ToLowerInvariant();
            var result = await executor.ExecuteAsync(
                new BrokeredOcrRequest(hash, "fast", [1], input.LongLength, 10_000),
                input,
                CancellationToken.None);
            Assert.Equal(0, result.WorkerExitCode);
            Assert.Contains("fake brokered ocr", Encoding.UTF8.GetString(result.OutputBytes));
            Assert.Equal(aclsBefore, CaptureAclSnapshot(ocrRoot));
        }
        finally
        {
            try { executor?.Dispose(); } catch { }
            try { SetNormalRecursive(fixture); Directory.Delete(fixture, recursive: true); } catch { }
        }
    }

    [Fact]
    public async Task ExactContainerCannotCreateRoguePipeInstance()
    {
        using var container = AppContainerSession.Create();
        await using var server = BrokeredOcrPipeServer.Create(
            container,
            static (_, _, _) => Task.FromResult(new BrokeredOcrPipeExecution([1], 0)));
        var runtime = container.SealRuntimeCopyReadExecute(TestHostDirectory());
        var marker = Path.Combine(container.WorkspacePath, "rogue-pipe.txt");
        using var process = IsolatedProcess.Start(new IsolatedProcessLaunchOptions
        {
            Executable = runtime.GetExecutable(Path.GetFileName(TestHostPath())),
            Arguments = ["probe-create-pipe-instance", server.PipeName, marker],
            WorkingDirectory = container.WorkspacePath,
            EnvironmentVariables = container.CreateBaseEnvironment(),
            Limits = new AgentIsolationLimits
            {
                ActiveProcessLimit = 1,
                ProcessMemoryLimitBytes = 512L * 1024 * 1024,
                JobMemoryLimitBytes = 768L * 1024 * 1024,
                PerProcessUserTimeLimit = TimeSpan.FromSeconds(10),
                PerJobUserTimeLimit = TimeSpan.FromSeconds(20),
            },
            AppContainer = container,
            AppContainerMode = AppContainerIsolationMode.Standard,
        });
        Assert.True(process.WaitForExit(TimeSpan.FromSeconds(10)), "The rogue pipe-instance probe did not finish.");
        Assert.NotEqual("created", File.ReadAllText(marker));
    }

    [Fact]
    public async Task PipeAclRejectsADifferentAppContainerPackageSid()
    {
        using var allowed = AppContainerSession.Create();
        using var denied = AppContainerSession.Create();
        await using var server = BrokeredOcrPipeServer.Create(
            allowed,
            static (_, _, _) => Task.FromResult(new BrokeredOcrPipeExecution([1], 0)));

        var runtime = denied.SealRuntimeCopyReadExecute(TestHostDirectory());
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

    private static IsolatedProcess StartBrokeredOcrClient(
        AppContainerSession container,
        IsolatedRuntime runtime,
        string pipeName,
        string inputPath,
        string markerPath,
        string? expectedHash = null)
    {
        var arguments = new List<string> { "brokered-ocr-invoke", pipeName, inputPath, markerPath, "10000" };
        if (expectedHash is not null) arguments.Add(expectedHash);
        return IsolatedProcess.Start(new IsolatedProcessLaunchOptions
        {
            Executable = runtime.GetExecutable(Path.GetFileName(TestHostPath())),
            Arguments = arguments,
            WorkingDirectory = container.WorkspacePath,
            EnvironmentVariables = container.CreateBaseEnvironment(),
            Limits = new AgentIsolationLimits
            {
                ActiveProcessLimit = 1,
                ProcessMemoryLimitBytes = 512L * 1024 * 1024,
                JobMemoryLimitBytes = 768L * 1024 * 1024,
                PerProcessUserTimeLimit = TimeSpan.FromSeconds(20),
                PerJobUserTimeLimit = TimeSpan.FromSeconds(30),
            },
            AppContainer = container,
            AppContainerMode = AppContainerIsolationMode.Standard,
        });
    }

    private static string CreateFakeOcrPayload(string fixture)
    {
        var root = Path.Combine(fixture, "ocr");
        var workerTarget = Path.Combine(root, "worker");
        CopyDirectory(TestHostDirectory(), workerTarget);
        File.Copy(TestHostPath(), Path.Combine(workerTarget, "Hub.Documents.Worker.exe"), overwrite: true);
        var entries = new List<(string Kind, string Relative, string Path)>
        {
            ("model", "model.onnx", WritePayloadFile(root, "models/ppocrv5-cyrillic/model.onnx", "model")),
            ("structure", "structure.onnx", WritePayloadFile(root, "models/structure/structure.onnx", "structure")),
            ("tessdata", "eng.traineddata", WritePayloadFile(root, "tessdata-fast/eng.traineddata", "fast")),
            ("tessdatabest", "eng.traineddata", WritePayloadFile(root, "tessdata-best/eng.traineddata", "best")),
            ("dictionary", "ru.txt", WritePayloadFile(root, "wordlists/ru.txt", "dictionary")),
        };
        var manifest = new StringBuilder("{\"files\":[");
        for (var index = 0; index < entries.Count; index++)
        {
            var entry = entries[index];
            var bytes = File.ReadAllBytes(entry.Path);
            if (index > 0) manifest.Append(',');
            manifest.Append("{\"kind\":\"").Append(entry.Kind).Append("\",\"file\":\"").Append(entry.Relative)
                .Append("\",\"bytes\":").Append(bytes.LongLength).Append(",\"sha256\":\"")
                .Append(Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant()).Append("\"}");
        }
        manifest.Append("]}");
        File.WriteAllText(Path.Combine(root, "MANIFEST.json"), manifest.ToString());
        return root;
    }

    private static string WritePayloadFile(string root, string relative, string content)
    {
        var path = Path.Combine(root, relative.Replace('/', Path.DirectorySeparatorChar));
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllText(path, content);
        return path;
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

    private static Dictionary<string, string> CaptureAclSnapshot(string root)
    {
        var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var path in Directory.EnumerateFileSystemEntries(root, "*", SearchOption.AllDirectories).Append(root))
        {
            FileSystemSecurity security = Directory.Exists(path)
                ? new DirectoryInfo(path).GetAccessControl()
                : new FileInfo(path).GetAccessControl();
            result[Path.GetRelativePath(root, path)] = security.GetSecurityDescriptorSddlForm(AccessControlSections.Access);
        }
        return result;
    }

    private static void SetReadOnlyRecursive(string root)
    {
        foreach (var path in Directory.EnumerateFileSystemEntries(root, "*", SearchOption.AllDirectories).Append(root))
            File.SetAttributes(path, File.GetAttributes(path) | FileAttributes.ReadOnly);
    }

    private static void SetNormalRecursive(string root)
    {
        if (!Directory.Exists(root)) return;
        foreach (var path in Directory.EnumerateFileSystemEntries(root, "*", SearchOption.AllDirectories).Append(root))
        {
            try { File.SetAttributes(path, FileAttributes.Normal); } catch { }
        }
    }

    private static string TestHostDirectory() => Path.GetDirectoryName(TestHostPath())
        ?? throw new InvalidOperationException("Test host directory is unavailable.");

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
            "net8.0-windows10.0.17763.0",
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
