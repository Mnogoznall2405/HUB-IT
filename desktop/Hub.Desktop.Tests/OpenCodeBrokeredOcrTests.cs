using System.Collections.Concurrent;
using System.Diagnostics;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Text;
using Hub.AgentIsolation;
using Hub.Desktop.OpenCode;
using Xunit;
using Xunit.Abstractions;

namespace Hub.Desktop.Tests;

public sealed class OpenCodeBrokeredOcrTests
{
    private readonly ITestOutputHelper _output;

    public OpenCodeBrokeredOcrTests(ITestOutputHelper output) => _output = output;

    [Theory]
    [InlineData(null, true, true)]
    [InlineData(null, false, false)]
    [InlineData("0", true, false)]
    [InlineData("false", true, false)]
    [InlineData("invalid", true, false)]
    [InlineData("1", false, true)]
    [InlineData("True", false, true)]
    public void PackagedOcrDefaultRespectsExplicitOverrides(string? setting, bool packaged, bool expected)
    {
        Assert.Equal(expected, OpenCodeBrokerSession.IsOcrEnabled(setting, packaged));
    }

    [Fact]
    public void MissingWorkerPinPreventsBrokerExecutorCreation()
    {
        var layout = RealOcrLayoutOrNull();
        if (layout is null) return;
        // Fail-closed pin contract: without immutable pins for the complete ocr/** tree the
        // executor cannot prove executed bytes match the shipped kit, so creation yields null.
        Assert.Null(OpenCodeBrokeredOcrExecutor.TryCreate(layout.Value.OcrRoot, null));
        Assert.Null(OpenCodeBrokeredOcrExecutor.TryCreate(
            layout.Value.OcrRoot,
            new Dictionary<string, OpenCodeRuntimeArtifactManifestEntry>(StringComparer.OrdinalIgnoreCase)));
        Assert.Null(LazyBrokeredOcrExecutor.TryCreate(layout.Value.OcrRoot, new string('0', 64), null));
    }

    [Fact]
    public void LazyPreflightMirrorsEagerNullContract()
    {
        var layout = RealOcrLayoutOrNull();
        if (layout is null) return;
        var manifestHash = HashFile(Path.Combine(layout.Value.OcrRoot, "MANIFEST.json"));
        var pins = BuildOcrTreePins(layout.Value.OcrRoot);
        Assert.Null(LazyBrokeredOcrExecutor.TryCreate(layout.Value.OcrRoot, null, pins));
        Assert.Null(LazyBrokeredOcrExecutor.TryCreate(layout.Value.OcrRoot, "", pins));
        Assert.Null(LazyBrokeredOcrExecutor.TryCreate(layout.Value.OcrRoot, new string('0', 32), pins));
        // A missing/malformed manifest pin or a pin mismatch must disable OCR before any pipe exists.
        Assert.Null(LazyBrokeredOcrExecutor.TryCreate(layout.Value.OcrRoot, null, pins));
        Assert.Null(LazyBrokeredOcrExecutor.TryCreate(layout.Value.OcrRoot, new string('0', 64), pins));
        using var lazy = LazyBrokeredOcrExecutor.TryCreate(layout.Value.OcrRoot, manifestHash, pins);
        Assert.NotNull(lazy);
    }

    [Fact]
    public void LazyDisposeBeforeFirstUseIsSafeAndProvisionsNothing()
    {
        var layout = RealOcrLayoutOrNull();
        if (layout is null) return;
        var pins = BuildOcrTreePins(layout.Value.OcrRoot);
        var manifestHash = HashFile(Path.Combine(layout.Value.OcrRoot, "MANIFEST.json"));
        var lazy = LazyBrokeredOcrExecutor.TryCreate(layout.Value.OcrRoot, manifestHash, pins);
        Assert.NotNull(lazy);
        lazy.Dispose();
        lazy.Dispose();
    }

    [Fact]
    public async Task TamperedInputHashStillRejectedBeforeAnyWorkerLaunch()
    {
        var layout = RealOcrLayoutOrNull();
        if (layout is null) return;
        var pins = BuildOcrTreePins(layout.Value.OcrRoot);
        using var executor = OpenCodeBrokeredOcrExecutor.TryCreate(layout.Value.OcrRoot, pins);
        Assert.NotNull(executor);
        var input = await File.ReadAllBytesAsync(layout.Value.ScanPdf);
        var request = new BrokeredOcrRequest(new string('0', 64), "fast", [1], input.LongLength, 10_000);

        var failure = await Assert.ThrowsAsync<BrokeredOcrException>(() => executor.ExecuteAsync(request, input, CancellationToken.None));
        Assert.Equal("input-hash-mismatch", failure.Code);
    }

    // === Tamper matrix over a deterministic synthetic worker dependency tree ===
    //
    // CreateTamperOcrPayload deliberately does NOT copy the test-host tree into the worker
    // directory: the worker directory contains only the fake executable plus deterministic
    // stand-ins for every production dependency class the security audit proved must be
    // content-verified (coreclr, clrjit, onnxruntime, libSkiaSharp, the managed worker
    // assembly, deps.json and runtimeconfig.json). Stand-in names match the production names
    // exactly; no conflict with test-host runtime files can exist because the test-host tree
    // is absent. Pins are built once over the complete finished tree, before any tampering.
    //
    // Every negative scenario proves three things:
    //   1. the exact failure stage — the direct executor creation throws InvalidOperationException
    //      whose message names the specific violated invariant (not merely "some exception");
    //   2. fail-closed end to end — the lazy executor surfaces only provisioning-failed;
    //   3. no worker launch — the worker-slot acquisition hook is wired through the lazy
    //      executor's provisioning path; a tamper scenario that reaches a worker launch would
    //      acquire a slot, and every scenario asserts the flag stays unset.

    [Fact]
    public async Task DisposeDuringLazyProvisioningNeverDeadlocksAndStaysFailClosed()
    {
        // The provisioning race window is made deterministic by payload weight: a ~192 MiB model
        // file makes the scratch copy+verify take long enough that Dispose reliably lands
        // mid-flight. Regardless of which side wins each iteration, the observable contract is:
        // no deadlock, no unhandled exception type, no retry storm, and the disposed executor
        // stays fail-closed afterwards.
        var fixture = Path.Combine(Path.GetTempPath(), "ocr-dispose-race-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(fixture);
        try
        {
            var ocrRoot = CreateTamperOcrPayload(fixture);
            var bigModel = Path.Combine(ocrRoot, "models", "ppocrv5-cyrillic", "model.onnx");
            var chunk = new byte[1024 * 1024];
            new Random(42).NextBytes(chunk);
            using (var stream = new FileStream(bigModel, FileMode.Create, FileAccess.Write))
            {
                for (var index = 0; index < 192; index++)
                {
                    stream.Write(chunk, 0, chunk.Length);
                }
            }

            // Regenerate the payload manifest and pins over the final weighted tree.
            var entries = new List<string>();
            foreach (var (kind, dir, file) in new[]
            {
                ("model", "models/ppocrv5-cyrillic", "model.onnx"),
                ("structure", "models/structure", "structure.onnx"),
                ("tessdata", "tessdata-fast", "eng.traineddata"),
                ("tessdatabest", "tessdata-best", "eng.traineddata"),
                ("dictionary", "wordlists", "ru.txt"),
            })
            {
                var path = Path.Combine(ocrRoot, dir.Replace('/', Path.DirectorySeparatorChar), file);
                var bytes = File.ReadAllBytes(path);
                entries.Add("{\"kind\":\"" + kind + "\",\"file\":\"" + file + "\",\"bytes\":" + bytes.LongLength
                    + ",\"sha256\":\"" + Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant() + "\"}");
            }

            File.WriteAllText(Path.Combine(ocrRoot, "MANIFEST.json"), "{\"files\":[" + string.Join(",", entries) + "]}");
            var pins = BuildOcrTreePins(ocrRoot);
            var manifestHash = HashFile(Path.Combine(ocrRoot, "MANIFEST.json"));

            var unexpectedExceptionTypes = new ConcurrentBag<string>();
            for (var iteration = 0; iteration < 6; iteration++)
            {
                var lazy = LazyBrokeredOcrExecutor.TryCreate(ocrRoot, manifestHash, pins);
                Assert.NotNull(lazy);
                var input = Encoding.UTF8.GetBytes("%PDF-1.4 fake fixture");
                var hash = Convert.ToHexString(SHA256.HashData(input)).ToLowerInvariant();
                using var cancellation = new CancellationTokenSource(TimeSpan.FromSeconds(60));
                var execution = lazy.ExecuteAsync(
                    new BrokeredOcrRequest(hash, "fast", [1], input.LongLength, 20_000),
                    input,
                    cancellation.Token);
                // Dispose immediately — the weighted copy guarantees the flight is still running.
                lazy.Dispose();
                try
                {
                    await execution.WaitAsync(TimeSpan.FromSeconds(60));
                }
                catch (BrokeredOcrException)
                {
                }
                catch (OperationCanceledException)
                {
                }
                catch (Exception exception)
                {
                    unexpectedExceptionTypes.Add(exception.GetType().FullName ?? exception.GetType().Name);
                }

                // After dispose the executor must stay fail-closed: no retry, no resurrection.
                var postDispose = await Assert.ThrowsAsync<BrokeredOcrException>(() => lazy.ExecuteAsync(
                    new BrokeredOcrRequest(hash, "fast", [1], input.LongLength, 20_000),
                    input,
                    cancellation.Token));
                Assert.True(
                    postDispose.Code is "provisioning-disposed" or "provisioning-failed",
                    "Unexpected post-dispose error code: " + postDispose.Code);
            }

            Assert.Empty(unexpectedExceptionTypes);
        }
        finally
        {
            try { Directory.Delete(fixture, recursive: true); } catch { }
        }
    }

    [Fact]
    public void MeasureFirstOcrProvisioningCostAfterD1Fix()
    {
        // Opt-in measurement: real artifacts only. Times the full post-D1 provisioning (copy+verify
        // of payload AND worker tree) against a manual replication of the pre-D1 cost (copy of the
        // tree excluding worker + hash of only the manifest-listed payload files), alternating the
        // order across iterations so disk-cache warmth cannot favor either side. Results are
        // appended to %TEMP%\ocr-provisioning-cost.csv for the final report.
        var layout = RealOcrLayoutOrNull();
        if (layout is null) return;
        var pins = BuildOcrTreePins(layout.Value.OcrRoot);
        var rows = new List<string>();
        for (var iteration = 0; iteration < 3; iteration++)
        {
            TimeSpan postD1;
            TimeSpan preD1;
            if (iteration % 2 == 0)
            {
                postD1 = MeasurePostD1(layout.Value.OcrRoot, pins);
                preD1 = MeasurePreD1ProvisioningCost(layout.Value.OcrRoot);
            }
            else
            {
                preD1 = MeasurePreD1ProvisioningCost(layout.Value.OcrRoot);
                postD1 = MeasurePostD1(layout.Value.OcrRoot, pins);
            }

            rows.Add(iteration + ";" + postD1.TotalMilliseconds.ToString("F0") + ";" + preD1.TotalMilliseconds.ToString("F0")
                + ";" + (postD1 - preD1).TotalMilliseconds.ToString("F0"));
        }

        var reportPath = Path.Combine(Path.GetTempPath(), "ocr-provisioning-cost.csv");
        File.AppendAllLines(reportPath, rows);
    }

    private static TimeSpan MeasurePostD1(
        string ocrRoot,
        IReadOnlyDictionary<string, OpenCodeRuntimeArtifactManifestEntry> pins)
    {
        var watch = System.Diagnostics.Stopwatch.StartNew();
        using var executor = OpenCodeBrokeredOcrExecutor.TryCreate(ocrRoot, pins);
        watch.Stop();
        Assert.NotNull(executor);
        return watch.Elapsed;
    }

    private static TimeSpan MeasurePreD1ProvisioningCost(string ocrRoot)
    {
        // Manual replication of the pre-D1 lazy provisioning cost model: copy the payload tree
        // without the worker directory, then hash only the manifest-listed payload files.
        var watch = System.Diagnostics.Stopwatch.StartNew();
        var scratch = Path.Combine(Path.GetTempPath(), "ocr-pred1-measure-" + Guid.NewGuid().ToString("N"));
        try
        {
            foreach (var topLevel in Directory.EnumerateDirectories(ocrRoot))
            {
                if (string.Equals(Path.GetFileName(topLevel), "worker", StringComparison.OrdinalIgnoreCase))
                    continue;
                foreach (var file in Directory.EnumerateFiles(topLevel, "*", SearchOption.AllDirectories))
                {
                    var relative = Path.GetRelativePath(ocrRoot, file);
                    var target = Path.Combine(scratch, relative);
                    Directory.CreateDirectory(Path.GetDirectoryName(target)!);
                    File.Copy(file, target);
                }
            }

            Parallel.ForEach(
                Directory.EnumerateFiles(scratch, "*", SearchOption.AllDirectories),
                new ParallelOptions { MaxDegreeOfParallelism = Environment.ProcessorCount },
                file =>
                {
                    using var stream = File.OpenRead(file);
                    SHA256.HashData(stream);
                });

            watch.Stop();
            return watch.Elapsed;
        }
        finally
        {
            try { Directory.Delete(scratch, recursive: true); } catch { }
        }
    }

    [Fact]
    public void GenuineTreeProvisionsSuccessfullyWithoutLaunchingAnyWorker()
    {
        var fixture = Path.Combine(Path.GetTempPath(), "ocr-genuine-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(fixture);
        try
        {
            var ocrRoot = CreateTamperOcrPayload(fixture);
            var pins = BuildOcrTreePins(ocrRoot);
            var slotAcquired = false;
            using var executor = OpenCodeBrokeredOcrExecutor.TryCreate(
                ocrRoot,
                pins,
                (slot, acquiredUtc) => slotAcquired = true);
            Assert.NotNull(executor);
            Assert.False(slotAcquired, "Provisioning alone must never launch an OCR worker.");
        }
        finally
        {
            try { Directory.Delete(fixture, recursive: true); } catch { }
        }
    }

    [Fact]
    public Task TamperedCoreclrDependencyFailsClosedAtProvisioning() =>
        AssertProvisioningFailsClosed(
            (root, pins) => FlipFirstByte(RequirePinnedFile(pins, root, "worker/coreclr.dll")),
            "SHA256 verification");

    [Fact]
    public Task TamperedClrjitDependencyFailsClosedAtProvisioning() =>
        AssertProvisioningFailsClosed(
            (root, pins) => FlipFirstByte(RequirePinnedFile(pins, root, "worker/clrjit.dll")),
            "SHA256 verification");

    [Fact]
    public Task TamperedOnnxRuntimeDependencyFailsClosedAtProvisioning() =>
        AssertProvisioningFailsClosed(
            (root, pins) => FlipFirstByte(RequirePinnedFile(pins, root, "worker/onnxruntime.dll")),
            "SHA256 verification");

    [Fact]
    public Task TamperedSkiaSharpDependencyFailsClosedAtProvisioning() =>
        AssertProvisioningFailsClosed(
            (root, pins) => FlipFirstByte(RequirePinnedFile(pins, root, "worker/libSkiaSharp.dll")),
            "SHA256 verification");

    [Fact]
    public Task TamperedManagedWorkerAssemblyFailsClosedAtProvisioning() =>
        AssertProvisioningFailsClosed(
            (root, pins) => FlipFirstByte(RequirePinnedFile(pins, root, "worker/Hub.Documents.Worker.dll")),
            "SHA256 verification");

    [Fact]
    public Task TamperedDepsJsonFailsClosedAtProvisioning() =>
        AssertProvisioningFailsClosed(
            (root, pins) => FlipFirstByte(RequirePinnedFile(pins, root, "worker/Hub.Documents.Worker.deps.json")),
            "SHA256 verification");

    [Fact]
    public Task TamperedRuntimeConfigFailsClosedAtProvisioning() =>
        AssertProvisioningFailsClosed(
            (root, pins) => FlipFirstByte(RequirePinnedFile(pins, root, "worker/Hub.Documents.Worker.runtimeconfig.json")),
            "SHA256 verification");

    [Fact]
    public Task TruncatedWorkerDependencyFailsClosedAtProvisioning() =>
        AssertProvisioningFailsClosed(
            (root, pins) =>
            {
                var path = RequirePinnedFile(pins, root, "worker/onnxruntime.dll");
                using var stream = new FileStream(path, FileMode.Open, FileAccess.Write);
                stream.SetLength(stream.Length - 1);
            },
            "size mismatch");

    [Fact]
    public Task ExtraFileInWorkerTreeFailsClosedAtProvisioning() =>
        AssertProvisioningFailsClosed(
            (root, pins) => File.WriteAllText(Path.Combine(root, "worker", "rogue-injected.dll"), "rogue"),
            "not listed in the artifact pins");

    [Fact]
    public Task MissingPinnedWorkerFileFailsClosedAtProvisioning() =>
        AssertProvisioningFailsClosed(
            (root, pins) => File.Delete(RequirePinnedFile(pins, root, "worker/coreclr.dll")),
            "missing a pinned file");

    [Fact]
    public Task ExtraPayloadFileFailsClosedAtProvisioning() =>
        AssertProvisioningFailsClosed(
            (root, pins) => File.WriteAllText(Path.Combine(root, "models", "ppocrv5-cyrillic", "rogue.onnx"), "rogue"),
            "not listed in the artifact pins");

    [Fact]
    public Task TamperedPayloadModelFailsClosedAtProvisioning() =>
        AssertProvisioningFailsClosed(
            (root, pins) => FlipFirstByte(RequirePinnedFile(pins, root, "models/ppocrv5-cyrillic/model.onnx")),
            "SHA256 verification");

    [Fact]
    public void ManifestPinsDisagreementFailsClosedAtProvisioning()
    {
        // The copied tree matches the pins, but the worker-side payload manifest disagrees with
        // them — a kit build defect that must fail closed at the consistency check.
        var fixture = Path.Combine(Path.GetTempPath(), "ocr-manifest-drift-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(fixture);
        try
        {
            var ocrRoot = CreateTamperOcrPayload(fixture);
            var pins = BuildOcrTreePins(ocrRoot);
            var manifestPath = Path.Combine(ocrRoot, "MANIFEST.json");
            var manifest = File.ReadAllText(manifestPath);
            var idx = manifest.IndexOf("\"sha256\":\"", StringComparison.Ordinal) + "\"sha256\":\"".Length;
            Assert.True(idx > "\"sha256\":\"".Length - 1, "The fixture manifest must contain a sha256 entry.");
            var chars = manifest.ToCharArray();
            chars[idx] = chars[idx] == '0' ? '1' : '0';
            File.WriteAllText(manifestPath, new string(chars));
            // Repin only MANIFEST.json so tree verification passes and the consistency check is
            // the invariant under test.
            var mutatedBytes = File.ReadAllBytes(manifestPath);
            var key = "ocr/MANIFEST.json";
            Assert.True(pins.ContainsKey(key), "The pins must cover MANIFEST.json.");
            pins[key] = new OpenCodeRuntimeArtifactManifestEntry(
                key,
                mutatedBytes.LongLength,
                Convert.ToHexString(SHA256.HashData(mutatedBytes)).ToLowerInvariant());
            var failure = Assert.Throws<InvalidOperationException>(() => OpenCodeBrokeredOcrExecutor.TryCreate(ocrRoot, pins));
            Assert.Contains("disagrees with the artifact pins", failure.Message);
        }
        finally
        {
            try { Directory.Delete(fixture, recursive: true); } catch { }
        }
    }

    private static async Task AssertProvisioningFailsClosed(
        Action<string, IReadOnlyDictionary<string, OpenCodeRuntimeArtifactManifestEntry>> tamper,
        string expectedMessageFragment)
    {
        var fixture = Path.Combine(Path.GetTempPath(), "ocr-tamper-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(fixture);
        try
        {
            var ocrRoot = CreateTamperOcrPayload(fixture);
            var pins = BuildOcrTreePins(ocrRoot);
            tamper(ocrRoot, pins);

            // Proof 1 — exact failure stage: the direct executor construction throws with a
            // message naming the specific violated invariant.
            var failure = Assert.Throws<InvalidOperationException>(() => OpenCodeBrokeredOcrExecutor.TryCreate(ocrRoot, pins));
            Assert.Contains(expectedMessageFragment, failure.Message);

            // Proof 2+3 — end-to-end fail-closed with no worker launch: the lazy executor wires
            // the worker-slot acquisition hook through the real provisioning path; the scenario
            // must surface only provisioning-failed and must never acquire a worker slot.
            var slotAcquired = false;
            var manifestHash = HashFile(Path.Combine(ocrRoot, "MANIFEST.json"));
            using var lazy = LazyBrokeredOcrExecutor.TryCreate(
                ocrRoot,
                manifestHash,
                pins,
                (slot, acquiredUtc) => slotAcquired = true);
            Assert.NotNull(lazy);
            var input = Encoding.UTF8.GetBytes("%PDF-1.4 fake fixture");
            var hash = Convert.ToHexString(SHA256.HashData(input)).ToLowerInvariant();
            var lazyFailure = await Assert.ThrowsAsync<BrokeredOcrException>(() => lazy.ExecuteAsync(
                new BrokeredOcrRequest(hash, "fast", [1], input.LongLength, 10_000),
                input,
                CancellationToken.None));
            Assert.Equal("provisioning-failed", lazyFailure.Code);
            Assert.False(slotAcquired, "A tampered OCR tree must never reach an OCR worker launch.");
        }
        finally
        {
            try { Directory.Delete(fixture, recursive: true); } catch { }
        }
    }

    private static string RequirePinnedFile(
        IReadOnlyDictionary<string, OpenCodeRuntimeArtifactManifestEntry> pins,
        string ocrRoot,
        string relativePath)
    {
        var path = Path.Combine(ocrRoot, relativePath.Replace('/', Path.DirectorySeparatorChar));
        Assert.True(File.Exists(path), "The tamper fixture is missing the expected file: " + relativePath);
        Assert.True(pins.ContainsKey("ocr/" + relativePath), "The pins are missing the expected entry: ocr/" + relativePath);
        return path;
    }

    private static void FlipFirstByte(string path)
    {
        Assert.True(File.Exists(path), "FlipFirstByte requires an existing file: " + path);
        var bytes = File.ReadAllBytes(path);
        Assert.True(bytes.Length > 0, "FlipFirstByte requires a non-empty file: " + path);
        bytes[0] = (byte)(bytes[0] ^ 0xFF);
        File.WriteAllBytes(path, bytes);
    }

    private static string CreateTamperOcrPayload(string fixture)
    {
        var root = Path.Combine(fixture, "ocr");
        var workerTarget = Path.Combine(root, "worker");
        Directory.CreateDirectory(workerTarget);
        File.Copy(TestHostPath(), Path.Combine(workerTarget, "Hub.Documents.Worker.exe"), overwrite: true);
        // Deterministic stand-ins for the production worker dependency classes. Content is
        // fixed text so pin generation is reproducible; only structure matters here because
        // tamper scenarios must fail before any worker execution.
        File.WriteAllText(Path.Combine(workerTarget, "coreclr.dll"), "standin coreclr runtime");
        File.WriteAllText(Path.Combine(workerTarget, "clrjit.dll"), "standin clrjit compiler");
        File.WriteAllText(Path.Combine(workerTarget, "onnxruntime.dll"), "standin onnxruntime native");
        File.WriteAllText(Path.Combine(workerTarget, "libSkiaSharp.dll"), "standin skia native");
        File.WriteAllText(Path.Combine(workerTarget, "Hub.Documents.Worker.dll"), "standin managed worker assembly");
        File.WriteAllText(Path.Combine(workerTarget, "Hub.Documents.Worker.deps.json"), "{}");
        File.WriteAllText(Path.Combine(workerTarget, "Hub.Documents.Worker.runtimeconfig.json"), "{}");
        WritePayloadFilesAndManifest(root);
        return root;
    }

    private static string HashFile(string path)
    {
        return Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(path))).ToLowerInvariant();
    }

    private static Dictionary<string, OpenCodeRuntimeArtifactManifestEntry> BuildOcrTreePins(string ocrRoot)
    {
        var fullRoot = Path.GetFullPath(ocrRoot).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
        var pins = new Dictionary<string, OpenCodeRuntimeArtifactManifestEntry>(StringComparer.OrdinalIgnoreCase);
        foreach (var file in Directory.EnumerateFiles(fullRoot, "*", SearchOption.AllDirectories))
        {
            var relative = file[fullRoot.Length..].Replace(Path.DirectorySeparatorChar, '/');
            var key = "ocr/" + relative;
            pins[key] = new OpenCodeRuntimeArtifactManifestEntry(
                key,
                new FileInfo(file).Length,
                Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(file))).ToLowerInvariant());
        }

        return pins;
    }

    [Fact]
    public async Task BrokerPipeRejectsInputHashMismatchBeforeAnyWorkerLaunch()
    {
        var layout = RealOcrLayoutOrNull();
        if (layout is null) return;
        var pins = BuildOcrTreePins(layout.Value.OcrRoot);
        using var executor = OpenCodeBrokeredOcrExecutor.TryCreate(layout.Value.OcrRoot, pins);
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
    public async Task LazyRealBrokeredOcrExecutorProducesBoundedOutput()
    {
        var layout = RealOcrLayoutOrNull();
        if (layout is null) return;
        var pins = BuildOcrTreePins(layout.Value.OcrRoot);
        var manifestHash = HashFile(Path.Combine(layout.Value.OcrRoot, "MANIFEST.json"));
        // Positive control for the tamper matrix: the worker-slot hook MUST fire through the
        // lazy provisioning path when a real invocation happens. If the plumbing is ever broken,
        // the negative no-launch assertions would silently become vacuous again — this test fails
        // instead.
        var slotAcquired = false;
        using var lazy = LazyBrokeredOcrExecutor.TryCreate(
            layout.Value.OcrRoot,
            manifestHash,
            pins,
            (slot, acquiredUtc) => slotAcquired = true);
        Assert.NotNull(lazy);
        var input = await File.ReadAllBytesAsync(layout.Value.ScanPdf);
        var hash = Convert.ToHexString(SHA256.HashData(input)).ToLowerInvariant();
        var execution = await lazy.ExecuteAsync(
            new BrokeredOcrRequest(hash, "fast", [1], input.LongLength, 120_000),
            input,
            CancellationToken.None);
        Assert.True(execution.OutputBytes.Length > 0, "lazy brokered OCR returned an empty bounded result");
        Assert.Contains("\"page\":1", Encoding.UTF8.GetString(execution.OutputBytes), StringComparison.Ordinal);
        Assert.True(slotAcquired, "worker slot hook never fired through the lazy path — tamper matrix no-launch assertions would be vacuous");
    }

    [Fact]
    public async Task RealBrokeredOcrExecutorProducesBoundedOutput()
    {
        var layout = RealOcrLayoutOrNull();
        if (layout is null) return;
        var pins = BuildOcrTreePins(layout.Value.OcrRoot);
        using var executor = OpenCodeBrokeredOcrExecutor.TryCreate(layout.Value.OcrRoot, pins);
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
    public async Task ConcurrentRealBrokeredExecutorInvocationsOverlapInSeparateWorkerProcesses()
    {
        var layout = RealOcrLayoutOrNull();
        if (layout is null) return;
        if (Environment.ProcessorCount < 6) return;
        var multipageScan = Path.Combine(
            Path.GetDirectoryName(layout.Value.ScanPdf) ?? throw new InvalidOperationException("The scanned fixture has no parent directory."),
            "fixture-scanned-3page.pdf");
        Assert.True(File.Exists(multipageScan), "The three-page scanned OCR fixture is missing: " + multipageScan);

        // Two executor instances mirror two independent broker sessions: each owns a separate
        // payload scratch AppContainer, while the worker slots remain the intentional cross-process
        // coordination point. The input is three OCR pages, measured at roughly ten seconds per worker
        // on the reference host, so even ordinary provisioning jitter cannot masquerade as overlap.
        var slotAcquisitions = new ConcurrentBag<(string Label, int Slot, DateTimeOffset AcquiredUtc)>();
        var pins = BuildOcrTreePins(layout.Value.OcrRoot);
        using var executorA = OpenCodeBrokeredOcrExecutor.TryCreate(
            layout.Value.OcrRoot,
            pins,
            (slot, acquiredUtc) => slotAcquisitions.Add(("A", slot, acquiredUtc)));
        using var executorB = OpenCodeBrokeredOcrExecutor.TryCreate(
            layout.Value.OcrRoot,
            pins,
            (slot, acquiredUtc) => slotAcquisitions.Add(("B", slot, acquiredUtc)));
        Assert.NotNull(executorA);
        Assert.NotNull(executorB);
        var input = await File.ReadAllBytesAsync(multipageScan);
        var hash = Convert.ToHexString(SHA256.HashData(input)).ToLowerInvariant();
        var request = new BrokeredOcrRequest(hash, "fast", [1, 2, 3], input.LongLength, 180_000);

        var workerObservation = WorkerObservationSession.Start();
        await workerObservation.Ready.WaitAsync(TimeSpan.FromSeconds(5));

        using var invocationTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(180));
        var startGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var invocationStarts = new ConcurrentDictionary<string, DateTimeOffset>(StringComparer.Ordinal);
        var invocationEnds = new ConcurrentDictionary<string, DateTimeOffset>(StringComparer.Ordinal);
        async Task<BrokeredOcrPipeExecution> InvokeAsync(OpenCodeBrokeredOcrExecutor executor, string label)
        {
            await startGate.Task;
            invocationStarts[label] = DateTimeOffset.UtcNow;
            try
            {
                return await executor.ExecuteAsync(request, input, invocationTimeout.Token);
            }
            finally
            {
                invocationEnds[label] = DateTimeOffset.UtcNow;
            }
        }

        BrokeredOcrPipeExecution[]? results = null;
        Exception? failure;
        WorkerObservationReport? workerReport = null;
        var invocationStopwatch = Stopwatch.StartNew();
        try
        {
            var taskA = Task.Run(() => InvokeAsync(executorA, "A"));
            var taskB = Task.Run(() => InvokeAsync(executorB, "B"));
            startGate.TrySetResult();
            failure = await Record.ExceptionAsync(async () =>
            {
                results = await Task.WhenAll(taskA, taskB).WaitAsync(TimeSpan.FromSeconds(220));
            });
        }
        finally
        {
            workerReport = await workerObservation.StopAsync();
            invocationStopwatch.Stop();
        }

        var invocationAStart = invocationStarts.TryGetValue("A", out var startA) ? startA.ToString("HH:mm:ss.fff") : "?";
        var invocationBStart = invocationStarts.TryGetValue("B", out var startB) ? startB.ToString("HH:mm:ss.fff") : "?";
        var invocationAEnd = invocationEnds.TryGetValue("A", out var endA) ? endA.ToString("HH:mm:ss.fff") : "?";
        var invocationBEnd = invocationEnds.TryGetValue("B", out var endB) ? endB.ToString("HH:mm:ss.fff") : "?";
        _output.WriteLine($"invocations: wall-ms={invocationStopwatch.ElapsedMilliseconds} A={invocationAStart}..{invocationAEnd} B={invocationBStart}..{invocationBEnd}");
        _output.WriteLine("worker slots: " + FormatSlotAcquisitions(slotAcquisitions));
        WriteWorkerObservationReport(workerReport);

        if (failure is not null)
            throw new InvalidOperationException("concurrent real brokered OCR failed: " + failure.GetType().Name + " " + failure.Message, failure);
        Assert.NotNull(results);
        Assert.All(results, result =>
        {
            Assert.True(result.OutputBytes.Length > 0, "brokered OCR returned an empty bounded result");
            var jsonl = Encoding.UTF8.GetString(result.OutputBytes);
            Assert.Contains("\"page\":1", jsonl, StringComparison.Ordinal);
            Assert.Contains("\"page\":2", jsonl, StringComparison.Ordinal);
            Assert.Contains("\"page\":3", jsonl, StringComparison.Ordinal);
        });
        Assert.True(workerReport.Workers.Count >= 2, "fewer than two worker processes were observed; concurrent execution evidence is incomplete");
        Assert.Equal(2, slotAcquisitions.Select(item => item.Slot).Distinct().Count());
        Assert.True(
            workerReport.MaxSimultaneousNewWorkers >= 2 && workerReport.BestOverlapMs > 0,
            $"brokered OCR worker lifetimes did not overlap: maxSimultaneous={workerReport.MaxSimultaneousNewWorkers}, bestOverlapMs={workerReport.BestOverlapMs:F0}");
    }

    [Fact]
    public async Task ConcurrentRealBrokeredPipeInvocationsOverlapInSeparateWorkerProcesses()
    {
        var layout = RealOcrLayoutOrNull();
        if (layout is null) return;
        if (Environment.ProcessorCount < 6) return;
        var multipageScan = Path.Combine(
            Path.GetDirectoryName(layout.Value.ScanPdf) ?? throw new InvalidOperationException("The scanned fixture has no parent directory."),
            "fixture-scanned-3page.pdf");
        Assert.True(File.Exists(multipageScan), "The three-page scanned OCR fixture is missing: " + multipageScan);

        // End-to-end cross-session analogue: two independent trusted executors, two independent
        // outer assistant containers and two independent ACL-restricted broker pipes. Each client
        // is pinned inside the matching container, so the only possible cross-session serialization
        // is production shared state below the pipe boundary (or the intentional worker-slot cap).
        var slotAcquisitions = new ConcurrentBag<(string Label, int Slot, DateTimeOffset AcquiredUtc)>();
        var pins = BuildOcrTreePins(layout.Value.OcrRoot);
        using var executorA = OpenCodeBrokeredOcrExecutor.TryCreate(
            layout.Value.OcrRoot,
            pins,
            (slot, acquiredUtc) => slotAcquisitions.Add(("A", slot, acquiredUtc)));
        using var executorB = OpenCodeBrokeredOcrExecutor.TryCreate(
            layout.Value.OcrRoot,
            pins,
            (slot, acquiredUtc) => slotAcquisitions.Add(("B", slot, acquiredUtc)));
        Assert.NotNull(executorA);
        Assert.NotNull(executorB);
        using var containerA = AppContainerSession.Create();
        using var containerB = AppContainerSession.Create();
        await using var serverA = BrokeredOcrPipeServer.Create(containerA, executorA.ExecuteAsync);
        await using var serverB = BrokeredOcrPipeServer.Create(containerB, executorB.ExecuteAsync);
        var input = await File.ReadAllBytesAsync(multipageScan);
        var inputA = Path.Combine(containerA.WorkspacePath, "input.pdf");
        var inputB = Path.Combine(containerB.WorkspacePath, "input.pdf");
        await File.WriteAllBytesAsync(inputA, input);
        await File.WriteAllBytesAsync(inputB, input);
        var runtimeA = containerA.SealRuntimeCopyReadExecute(TestHostDirectory());
        var runtimeB = containerB.SealRuntimeCopyReadExecute(TestHostDirectory());
        var markerA = Path.Combine(containerA.WorkspacePath, "ocr-result.txt");
        var markerB = Path.Combine(containerB.WorkspacePath, "ocr-result.txt");

        var workerObservation = WorkerObservationSession.Start();
        await workerObservation.Ready.WaitAsync(TimeSpan.FromSeconds(5));
        var invocationStarts = new ConcurrentDictionary<string, DateTimeOffset>(StringComparer.Ordinal);
        var invocationEnds = new ConcurrentDictionary<string, DateTimeOffset>(StringComparer.Ordinal);
        var startGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        Task<IsolatedProcess> StartClient(string label) => Task.Run(async () =>
        {
            await startGate.Task;
            invocationStarts[label] = DateTimeOffset.UtcNow;
            return label == "A"
                ? StartBrokeredOcrClient(containerA, runtimeA, serverA.PipeName, inputA, markerA, timeoutMs: 180_000, pages: "1,2,3")
                : StartBrokeredOcrClient(containerB, runtimeB, serverB.PipeName, inputB, markerB, timeoutMs: 180_000, pages: "1,2,3");
        });

        async Task<(bool Exited, int? ExitCode, string Outcome)> WaitForClientAsync(IsolatedProcess process, string label, string marker)
        {
            try
            {
                var exited = await process.WaitForExitAsync(TimeSpan.FromSeconds(90));
                var outcome = File.Exists(marker) ? File.ReadAllText(marker) : "missing-marker";
                return (exited, exited ? process.ExitCode : null, outcome);
            }
            finally
            {
                invocationEnds[label] = DateTimeOffset.UtcNow;
            }
        }

        IsolatedProcess? processA = null;
        IsolatedProcess? processB = null;
        (bool Exited, int? ExitCode, string Outcome)? outcomeA = null;
        (bool Exited, int? ExitCode, string Outcome)? outcomeB = null;
        Exception? failure;
        WorkerObservationReport? workerReport = null;
        var invocationStopwatch = Stopwatch.StartNew();
        try
        {
            var startTaskA = StartClient("A");
            var startTaskB = StartClient("B");
            startGate.TrySetResult();
            processA = await startTaskA.WaitAsync(TimeSpan.FromSeconds(10));
            processB = await startTaskB.WaitAsync(TimeSpan.FromSeconds(10));
            var waitA = WaitForClientAsync(processA, "A", markerA);
            var waitB = WaitForClientAsync(processB, "B", markerB);
            failure = await Record.ExceptionAsync(async () =>
            {
                var outcomes = await Task.WhenAll(waitA, waitB).WaitAsync(TimeSpan.FromSeconds(100));
                outcomeA = outcomes[0];
                outcomeB = outcomes[1];
            });
        }
        finally
        {
            foreach (var process in new[] { processA, processB })
            {
                try { if (process is not null && !process.HasExited) process.Terminate(); } catch { }
                try { process?.Dispose(); } catch { }
            }
            workerReport = await workerObservation.StopAsync();
            invocationStopwatch.Stop();
        }

        var invocationAStart = invocationStarts.TryGetValue("A", out var startA) ? startA.ToString("HH:mm:ss.fff") : "?";
        var invocationBStart = invocationStarts.TryGetValue("B", out var startB) ? startB.ToString("HH:mm:ss.fff") : "?";
        var invocationAEnd = invocationEnds.TryGetValue("A", out var endA) ? endA.ToString("HH:mm:ss.fff") : "?";
        var invocationBEnd = invocationEnds.TryGetValue("B", out var endB) ? endB.ToString("HH:mm:ss.fff") : "?";
        _output.WriteLine($"pipe invocations: wall-ms={invocationStopwatch.ElapsedMilliseconds} A={invocationAStart}..{invocationAEnd} B={invocationBStart}..{invocationBEnd}");
        _output.WriteLine($"pipe clients: A={FormatClientOutcome(outcomeA)} B={FormatClientOutcome(outcomeB)}");
        _output.WriteLine("worker slots: " + FormatSlotAcquisitions(slotAcquisitions));
        WriteWorkerObservationReport(workerReport);

        if (failure is not null)
            throw new InvalidOperationException("concurrent brokered OCR pipe invocation failed: " + failure.GetType().Name + " " + failure.Message, failure);
        Assert.True(outcomeA?.Exited == true && outcomeB?.Exited == true, "one of the concurrent in-container OCR clients did not finish");
        Assert.StartsWith("ok:0:", outcomeA!.Value.Outcome, StringComparison.Ordinal);
        Assert.StartsWith("ok:0:", outcomeB!.Value.Outcome, StringComparison.Ordinal);
        Assert.True(workerReport.Workers.Count >= 2, "fewer than two worker processes were observed; concurrent pipe evidence is incomplete");
        Assert.Equal(2, slotAcquisitions.Select(item => item.Slot).Distinct().Count());
        Assert.True(
            workerReport.MaxSimultaneousNewWorkers >= 2 && workerReport.BestOverlapMs > 0,
            $"brokered pipe OCR worker lifetimes did not overlap: maxSimultaneous={workerReport.MaxSimultaneousNewWorkers}, bestOverlapMs={workerReport.BestOverlapMs:F0}");
    }

    [Fact]
    public async Task CancellationStopsBrokeredWorkerInvocationWithinTeardownBudget()
    {
        var layout = RealOcrLayoutOrNull();
        if (layout is null) return;
        var pins = BuildOcrTreePins(layout.Value.OcrRoot);
        using var executor = OpenCodeBrokeredOcrExecutor.TryCreate(layout.Value.OcrRoot, pins);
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
            var pins = BuildOcrTreePins(ocrRoot);
            executor = OpenCodeBrokeredOcrExecutor.TryCreate(ocrRoot, pins);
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

    private sealed class ObservedWorkerProcess
    {
        public ObservedWorkerProcess(
            Process process,
            int processId,
            DateTimeOffset? startTimeUtc,
            string? executablePath,
            DateTimeOffset firstSeenUtc)
        {
            Process = process;
            ProcessId = processId;
            StartTimeUtc = startTimeUtc;
            ExecutablePath = executablePath;
            FirstSeenUtc = firstSeenUtc;
            LastSeenUtc = firstSeenUtc;
        }

        public Process Process { get; }
        public int ProcessId { get; }
        public DateTimeOffset? StartTimeUtc { get; }
        public string? ExecutablePath { get; }
        public DateTimeOffset FirstSeenUtc { get; }
        public DateTimeOffset LastSeenUtc { get; set; }
    }

    private sealed record WorkerProcessTiming(
        int ProcessId,
        DateTimeOffset StartUtc,
        DateTimeOffset FirstSeenUtc,
        DateTimeOffset LastSeenUtc,
        DateTimeOffset? EndUtc,
        DateTimeOffset? FirstMissingUtc,
        string? ExecutablePath);

    private sealed record WorkerSampleRound(
        int Count,
        int ContainerResidentCount,
        DateTimeOffset SampleTimeUtc,
        HashSet<int> ActiveProcessIds);

    private sealed record WorkerObservationReport(
        IReadOnlyList<WorkerProcessTiming> Workers,
        int MaxSimultaneousNewWorkers,
        int MaxSimultaneousContainerWorkers,
        double BestOverlapMs,
        string BestOverlapWindow);

    private sealed class WorkerObservationSession
    {
        private readonly HashSet<int> _baselineWorkerPids;
        private readonly ConcurrentDictionary<int, ObservedWorkerProcess> _observedWorkers = new();
        private readonly ConcurrentDictionary<int, DateTimeOffset> _firstMissingUtc = new();
        private readonly CancellationTokenSource _stop = new();
        private readonly TaskCompletionSource _ready = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private Task? _observer;
        private int _maxSimultaneousNewWorkers;
        private int _maxSimultaneousContainerWorkers;

        private WorkerObservationSession()
        {
            _baselineWorkerPids = SnapshotWorkerProcessIds();
        }

        public Task Ready => _ready.Task;

        public static WorkerObservationSession Start()
        {
            var session = new WorkerObservationSession();
            session._observer = Task.Run(session.RunAsync);
            return session;
        }

        private async Task RunAsync()
        {
            var first = true;
            while (!_stop.IsCancellationRequested)
            {
                var round = SampleNewWorkerProcessesOnce(_baselineWorkerPids, _observedWorkers);
                foreach (var processId in _observedWorkers.Keys)
                {
                    if (!round.ActiveProcessIds.Contains(processId))
                        _firstMissingUtc.TryAdd(processId, round.SampleTimeUtc);
                }

                _maxSimultaneousNewWorkers = Math.Max(_maxSimultaneousNewWorkers, round.Count);
                _maxSimultaneousContainerWorkers = Math.Max(_maxSimultaneousContainerWorkers, round.ContainerResidentCount);
                if (first)
                {
                    first = false;
                    _ready.TrySetResult();
                }

                try
                {
                    await Task.Delay(75, _stop.Token);
                }
                catch (OperationCanceledException) when (_stop.IsCancellationRequested)
                {
                }
            }
        }

        public async Task<WorkerObservationReport> StopAsync()
        {
            _stop.Cancel();
            if (_observer is not null)
            {
                try { await _observer; } catch { }
            }

            var workers = FinishWorkerObservation(_observedWorkers, _firstMissingUtc);
            var report = BuildReport(workers, _maxSimultaneousNewWorkers, _maxSimultaneousContainerWorkers);
            _stop.Dispose();
            return report;
        }

        private static WorkerObservationReport BuildReport(
            IReadOnlyList<WorkerProcessTiming> workers,
            int maxSimultaneousNewWorkers,
            int maxSimultaneousContainerWorkers)
        {
            var containerWorkers = workers.Where(worker => IsHubContainerPath(worker.ExecutablePath)).ToArray();
            var overlapWorkers = containerWorkers.Length >= 2 ? containerWorkers : workers.ToArray();
            var bestOverlapMs = double.NegativeInfinity;
            var bestOverlapWindow = "none";
            for (var leftIndex = 0; leftIndex < overlapWorkers.Length; leftIndex++)
            {
                for (var rightIndex = leftIndex + 1; rightIndex < overlapWorkers.Length; rightIndex++)
                {
                    var left = overlapWorkers[leftIndex];
                    var right = overlapWorkers[rightIndex];
                    var overlapStart = left.StartUtc > right.StartUtc ? left.StartUtc : right.StartUtc;
                    // Without FirstMissing/ExitTime access, LastSeen is a conservative lower bound:
                    // the process was definitely alive then. FirstMissing is reported separately as
                    // the upper bound of the 75 ms disappearance window.
                    var leftEnd = left.EndUtc ?? left.LastSeenUtc;
                    var rightEnd = right.EndUtc ?? right.LastSeenUtc;
                    var overlapEnd = leftEnd < rightEnd ? leftEnd : rightEnd;
                    var overlapMs = (overlapEnd - overlapStart).TotalMilliseconds;
                    if (overlapMs > bestOverlapMs)
                    {
                        bestOverlapMs = overlapMs;
                        bestOverlapWindow = $"{left.ProcessId}/{right.ProcessId} {overlapStart:HH:mm:ss.fff}..{overlapEnd:HH:mm:ss.fff}";
                    }
                }
            }

            return new WorkerObservationReport(
                workers,
                maxSimultaneousNewWorkers,
                maxSimultaneousContainerWorkers,
                bestOverlapMs,
                bestOverlapWindow);
        }
    }

    private static HashSet<int> SnapshotWorkerProcessIds()
    {
        var result = new HashSet<int>();
        foreach (var process in Process.GetProcessesByName("Hub.Documents.Worker"))
        {
            try
            {
                result.Add(process.Id);
            }
            finally
            {
                process.Dispose();
            }
        }
        return result;
    }

    private static WorkerSampleRound SampleNewWorkerProcessesOnce(
        HashSet<int> baselineWorkerPids,
        ConcurrentDictionary<int, ObservedWorkerProcess> observedWorkers)
    {
        var count = 0;
        var containerResidentCount = 0;
        var sampleTimeUtc = DateTimeOffset.UtcNow;
        var activeProcessIds = new HashSet<int>();
        Process[] processes;
        try
        {
            processes = Process.GetProcessesByName("Hub.Documents.Worker");
        }
        catch
        {
            return new WorkerSampleRound(0, 0, sampleTimeUtc, activeProcessIds);
        }

        foreach (var process in processes)
        {
            var keepProcessObject = false;
            try
            {
                if (baselineWorkerPids.Contains(process.Id) || process.HasExited)
                    continue;
                var now = DateTimeOffset.UtcNow;
                if (!observedWorkers.TryGetValue(process.Id, out var observed))
                {
                    observed = CreateObservedWorkerProcess(process, now);
                    observedWorkers.TryAdd(process.Id, observed);
                    keepProcessObject = true;
                }

                observed.LastSeenUtc = now;
                count++;
                activeProcessIds.Add(process.Id);
                if (IsHubContainerPath(observed.ExecutablePath))
                    containerResidentCount++;
            }
            catch
            {
                // A process may exit while it is being interrogated; the next sample round is
                // only 75 ms later and the retained Process object still supplies start/exit times.
            }
            finally
            {
                if (!keepProcessObject)
                    process.Dispose();
            }
        }
        return new WorkerSampleRound(count, containerResidentCount, sampleTimeUtc, activeProcessIds);
    }

    private static ObservedWorkerProcess CreateObservedWorkerProcess(Process process, DateTimeOffset firstSeenUtc)
    {
        DateTimeOffset? startTimeUtc = null;
        try { startTimeUtc = process.StartTime.ToUniversalTime(); } catch { }
        string? executablePath = null;
        try { executablePath = process.MainModule?.FileName; } catch { }
        return new ObservedWorkerProcess(process, process.Id, startTimeUtc, executablePath, firstSeenUtc);
    }

    private static List<WorkerProcessTiming> FinishWorkerObservation(
        ConcurrentDictionary<int, ObservedWorkerProcess> observedWorkers,
        ConcurrentDictionary<int, DateTimeOffset> firstMissingUtc)
    {
        var result = new List<WorkerProcessTiming>();
        foreach (var pair in observedWorkers.OrderBy(pair => pair.Key))
        {
            var observed = pair.Value;
            DateTimeOffset? exitTimeUtc = null;
            try
            {
                observed.Process.Refresh();
                if (observed.Process.HasExited)
                    exitTimeUtc = observed.Process.ExitTime.ToUniversalTime();
            }
            catch
            {
            }
            finally
            {
                observed.Process.Dispose();
            }

            result.Add(new WorkerProcessTiming(
                observed.ProcessId,
                observed.StartTimeUtc ?? observed.FirstSeenUtc,
                observed.FirstSeenUtc,
                observed.LastSeenUtc,
                exitTimeUtc,
                firstMissingUtc.TryGetValue(observed.ProcessId, out var missingUtc) ? missingUtc : null,
                observed.ExecutablePath));
        }
        return result.OrderBy(worker => worker.StartUtc).ToList();
    }

    private static bool IsHubContainerPath(string? path) =>
        path?.IndexOf("hubit.oc1.", StringComparison.OrdinalIgnoreCase) >= 0;

    private void WriteWorkerObservationReport(WorkerObservationReport report)
    {
        _output.WriteLine(
            $"worker sampling: max-simultaneous-new={report.MaxSimultaneousNewWorkers} " +
            $"max-simultaneous-container-resident={report.MaxSimultaneousContainerWorkers} observed-pids={report.Workers.Count}");
        foreach (var worker in report.Workers)
        {
            var endKind = worker.EndUtc is not null ? "exit" : worker.FirstMissingUtc is not null ? "missing-by" : "last-seen";
            var endUtc = worker.EndUtc ?? worker.FirstMissingUtc;
            var durationMs = endUtc is null ? -1 : (endUtc.Value - worker.StartUtc).TotalMilliseconds;
            _output.WriteLine(
                $"worker pid={worker.ProcessId} start={worker.StartUtc:HH:mm:ss.fff} first-seen={worker.FirstSeenUtc:HH:mm:ss.fff} " +
                $"last-seen={worker.LastSeenUtc:HH:mm:ss.fff} {endKind}={(endUtc?.ToString("HH:mm:ss.fff") ?? "?")} duration-ms={durationMs:F0} " +
                $"exe={worker.ExecutablePath ?? "(path unreadable)"}");
        }
        _output.WriteLine($"best worker-lifetime overlap: ms={report.BestOverlapMs:F0} pair-window={report.BestOverlapWindow}");
    }

    private static string FormatSlotAcquisitions(IEnumerable<(string Label, int Slot, DateTimeOffset AcquiredUtc)> acquisitions) =>
        string.Join(" ", acquisitions
            .OrderBy(item => item.Label, StringComparer.Ordinal)
            .Select(item => $"{item.Label}=slot{item.Slot}@{item.AcquiredUtc:HH:mm:ss.fff}"));

    private static string FormatClientOutcome((bool Exited, int? ExitCode, string Outcome)? outcome) =>
        outcome is null
            ? "no-result"
            : $"exited={outcome.Value.Exited} exit={(outcome.Value.ExitCode?.ToString() ?? "?")} outcome={outcome.Value.Outcome}";

    private static IsolatedProcess StartBrokeredOcrClient(
        AppContainerSession container,
        IsolatedRuntime runtime,
        string pipeName,
        string inputPath,
        string markerPath,
        string? expectedHash = null,
        int timeoutMs = 10_000,
        string pages = "1")
    {
        var arguments = new List<string> { "brokered-ocr-invoke", pipeName, inputPath, markerPath, timeoutMs.ToString() };
        if (expectedHash is not null || pages != "1") arguments.Add(expectedHash ?? "");
        if (pages != "1") arguments.Add(pages);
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
        WritePayloadFilesAndManifest(root);
        return root;
    }

    private static void WritePayloadFilesAndManifest(string root)
    {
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
