using System.IO;
using System.Security.Cryptography;
using System.Text.Json;
using Hub.AgentIsolation;
using Hub.Desktop.Diagnostics;

namespace Hub.Desktop.OpenCode;

/// <summary>
/// Trusted broker-side OCR executor. This type runs outside every assistant AppContainer and is
/// the only component allowed to turn a fixed-shape brokered OCR request into a worker process.
/// The request carries input bytes and recognition parameters only; every path, model grant and
/// argv token below is broker-owned. The worker still runs in a fresh sibling AppContainer with
/// the original strict per-invocation isolation shape.
/// </summary>
internal sealed class OpenCodeBrokeredOcrExecutor : IDisposable
{
    private const int MaxConcurrentWorkersPerSessionUpperBound = 2;
    private const long JobMemoryLimitBytes = 2L * 1024 * 1024 * 1024;
    // The worker contract needs input.pdf, manifest.json and result.jsonl. Rendering is in-memory;
    // anything beyond this small overhead is treated as hostile scratch amplification when the
    // quiesced workspace is inspected before output is read.
    private const long ScratchOverheadAllowanceBytes = 16L * 1024 * 1024;
    private static int MaxConcurrentWorkersPerSession =>
        Environment.ProcessorCount >= 6 ? MaxConcurrentWorkersPerSessionUpperBound : 1;

    private readonly string _verifiedWorkerDir;
    private readonly string _modelsDir;
    private readonly string _structureModelsDir;
    private readonly string _tessdataDir;
    private readonly string _tessdataBestDir;
    private readonly string _wordlistsDir;
    private readonly byte[] _manifestBytes;
    private readonly AppContainerSession _payloadScratchSession;
    private readonly Action<int, DateTimeOffset>? _workerSlotAcquired;
    private int _disposed;

    private OpenCodeBrokeredOcrExecutor(
        string verifiedWorkerDir,
        string modelsDir,
        string structureModelsDir,
        string tessdataDir,
        string tessdataBestDir,
        string wordlistsDir,
        byte[] manifestBytes,
        AppContainerSession payloadScratchSession,
        Action<int, DateTimeOffset>? workerSlotAcquired)
    {
        _verifiedWorkerDir = verifiedWorkerDir;
        _modelsDir = modelsDir;
        _structureModelsDir = structureModelsDir;
        _tessdataDir = tessdataDir;
        _tessdataBestDir = tessdataBestDir;
        _wordlistsDir = wordlistsDir;
        _manifestBytes = manifestBytes;
        _payloadScratchSession = payloadScratchSession;
        _workerSlotAcquired = workerSlotAcquired;
    }

    public static OpenCodeBrokeredOcrExecutor? TryCreate(
        string ocrRoot,
        IReadOnlyDictionary<string, OpenCodeRuntimeArtifactManifestEntry>? ocrTreePins,
        Action<int, DateTimeOffset>? workerSlotAcquired = null,
        byte[]? pinnedManifestBytes = null)
    {
        // The immutable bind-time pins for the complete ocr/** tree are the trust root for the
        // copied-tree verification below. Without them the executor cannot prove the executed
        // bytes match the shipped kit, so OCR stays disabled (fail-closed) rather than falling
        // back to unverified execution.
        if (ocrTreePins is null || ocrTreePins.Count == 0)
            return null;
        var worker = Path.Combine(ocrRoot, "worker", "Hub.Documents.Worker.exe");
        var models = Path.Combine(ocrRoot, "models", "ppocrv5-cyrillic");
        var structure = Path.Combine(ocrRoot, "models", "structure");
        var tessdata = Path.Combine(ocrRoot, "tessdata-fast");
        var tessdataBest = Path.Combine(ocrRoot, "tessdata-best");
        var wordlists = Path.Combine(ocrRoot, "wordlists");
        var manifest = Path.Combine(ocrRoot, "MANIFEST.json");
        if (!File.Exists(worker) || !Directory.Exists(models) || !Directory.Exists(structure)
            || !Directory.Exists(tessdata) || !Directory.Exists(tessdataBest) || !File.Exists(manifest))
        {
            return null;
        }

        // The manifest is the trust root for the copied-payload rehash below and for every worker
        // invocation. When the caller pins its bytes (captured and hash-verified at bind time), those
        // bytes are used verbatim; otherwise the source manifest is read once here, at provisioning
        // time, and frozen for the lifetime of this executor. Either way the executor never re-reads
        // the mutable source manifest afterwards.
        var manifestBytes = pinnedManifestBytes ?? File.ReadAllBytes(manifest);

        // Production installs the payload under Program Files, where the non-elevated broker cannot
        // WRITE_DAC. Copy the large non-executable payload once into a session-scoped scratch profile
        // owned by the user, exactly like the outer runtime copy pattern, then grant worker containers
        // only the scratch copies. The scratch profile is never used to launch a process; it exists to
        // reuse the existing AppContainer profile lifecycle and copy/seal helpers. The measured release
        // payload copied here is about 422 MiB (models 356 MiB, tessdata 37 MiB, wordlists 29 MiB);
        // doing this once per broker session avoids repeating it for every OCR invocation.
        var phaseErrorMark = "opencode_bind_ocr_error";
        DesktopPerfBench.Mark("opencode_bind_ocr_appcontainer_start");
        phaseErrorMark = "opencode_bind_ocr_appcontainer_error";
        var scratchSession = AppContainerSession.Create();
        DesktopPerfBench.Mark("opencode_bind_ocr_appcontainer_end");
        phaseErrorMark = "opencode_bind_ocr_error";
        try
        {
            phaseErrorMark = "opencode_bind_ocr_copy_seal_error";
            DesktopPerfBench.Mark("opencode_bind_ocr_copy_seal_start");
            // The whole tree — payload AND the worker dependency tree — is copied into the
            // session scratch. The copy is what gets verified and what every invocation executes
            // from; the mutable install tree is never read again after this point.
            var scratchRuntime = scratchSession.SealRuntimeCopyReadExecute(ocrRoot);
            DesktopPerfBench.Mark("opencode_bind_ocr_copy_seal_end");
            phaseErrorMark = "opencode_bind_ocr_error";
            var scratchRoot = scratchRuntime.RootPath;
            var copiedModels = Path.Combine(scratchRoot, "models", "ppocrv5-cyrillic");
            var copiedStructure = Path.Combine(scratchRoot, "models", "structure");
            var copiedTessdata = Path.Combine(scratchRoot, "tessdata-fast");
            var copiedTessdataBest = Path.Combine(scratchRoot, "tessdata-best");
            var copiedWordlists = Path.Combine(scratchRoot, "wordlists");
            if (!Directory.Exists(copiedModels) || !Directory.Exists(copiedStructure)
                || !Directory.Exists(copiedTessdata) || !Directory.Exists(copiedTessdataBest))
            {
                throw new InvalidOperationException("The brokered OCR scratch payload copy is incomplete.");
            }

            phaseErrorMark = "opencode_bind_ocr_rehash_error";
            VerifyCopiedTreeAgainstArtifactPins(scratchRoot, ocrTreePins);
            AssertPayloadManifestConsistentWithPins(manifestBytes, ocrTreePins);
            phaseErrorMark = "opencode_bind_ocr_error";
            var verifiedWorkerDir = Path.Combine(scratchRoot, "worker");
            return new OpenCodeBrokeredOcrExecutor(
                verifiedWorkerDir,
                copiedModels,
                copiedStructure,
                copiedTessdata,
                copiedTessdataBest,
                Directory.Exists(copiedWordlists) ? copiedWordlists : "",
                manifestBytes,
                scratchSession,
                workerSlotAcquired);
        }
        catch
        {
            DesktopPerfBench.Mark(phaseErrorMark);
            try { scratchSession.Dispose(); } catch { }
            throw;
        }
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0) return;
        _payloadScratchSession.Dispose();
    }

    public async Task<BrokeredOcrPipeExecution> ExecuteAsync(
        BrokeredOcrRequest request,
        byte[] inputBytes,
        CancellationToken cancellationToken)
    {
        ObjectDisposedException.ThrowIf(_disposed != 0, this);
        BrokeredOcrWire.ValidateRequest(request);
        if (inputBytes.LongLength != request.InputLength)
            throw new BrokeredOcrException("input-length-mismatch", "The OCR input byte count does not match the fixed request header.");
        var actualInputHash = Convert.ToHexString(SHA256.HashData(inputBytes)).ToLowerInvariant();
        if (!string.Equals(actualInputHash, request.ExpectedSha256, StringComparison.OrdinalIgnoreCase))
            throw new BrokeredOcrException("input-hash-mismatch", "The OCR input bytes do not match the verified document hash.");

        // No per-invocation rehash of the mutable install tree: the worker executed below is
        // copied exclusively from the session scratch tree whose exact file set, sizes and
        // SHA-256 were verified against the immutable bind-time artifact pins at provisioning.
        // Rehashing the source EXE here would be a hash-to-copy TOCTOU shim over a tree this
        // method never uses.
        using var timeout = new CancellationTokenSource(request.TimeoutMs);
        using var lifecycle = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, timeout.Token);
        AppContainerSession? container = null;
        IsolatedProcessPipeSet? pipes = null;
        IsolatedProcess? process = null;
        var grants = new List<AppContainerReadOnlyGrant>();
        string? invocationDir = null;
        WorkerSlotLease? workerSlotLease = null;
        var bodyExceptionSeen = false;
        try
        {
            workerSlotLease = WorkerSlotLease.Acquire(MaxConcurrentWorkersPerSession, lifecycle.Token);
            _workerSlotAcquired?.Invoke(workerSlotLease.SlotIndex, workerSlotLease.AcquiredUtc);
            lifecycle.Token.ThrowIfCancellationRequested();
            container = AppContainerSession.Create();
            invocationDir = Path.Combine(container.WorkspacePath, "ocr-inv");
            Directory.CreateDirectory(invocationDir);
            var inputPath = Path.Combine(invocationDir, "input.pdf");
            await File.WriteAllBytesAsync(inputPath, inputBytes, lifecycle.Token).ConfigureAwait(false);
            var outPath = Path.Combine(invocationDir, "result.jsonl");

            var runtime = container.SealRuntimeCopyReadExecute(_verifiedWorkerDir);
            foreach (var grantDir in GrantDirectories())
            {
                lifecycle.Token.ThrowIfCancellationRequested();
                grants.Add(AppContainerReadOnlyGrant.Grant(container, grantDir));
            }

            // The manifest is written from the executor's frozen trusted bytes — captured at
            // provisioning time and, in the production lazy path, hash-pinned at bind time — never
            // re-read from the mutable source tree. The worker re-hashes every load-bearing model
            // file it is about to use against this trusted copy, so a duplicate broker-side hash
            // pass per invocation would only multiply disk I/O without adding a trust boundary.
            // The whole copied tree is hash-verified once when the session scratch is provisioned.
            var manifestCopy = Path.Combine(invocationDir, "manifest.json");
            await File.WriteAllBytesAsync(manifestCopy, _manifestBytes, lifecycle.Token).ConfigureAwait(false);
            File.SetAttributes(manifestCopy, FileAttributes.Normal);
            var environment = container.CreateBaseEnvironment().ToDictionary(x => x.Key, x => x.Value, StringComparer.OrdinalIgnoreCase);
            environment["HOME"] = container.WorkspacePath;
            environment["USERPROFILE"] = container.WorkspacePath;
            environment["DOTNET_CLI_TELEMETRY_OPTOUT"] = "1";

            var args = new List<string>
            {
                "--pdf", inputPath,
                "--profile", request.Profile,
                "--pages", string.Join(",", request.Pages.OrderBy(page => page)),
                "--models", _modelsDir,
                "--out", outPath,
            };
            if (_tessdataDir.Length > 0)
            {
                args.Add("--tessdata");
                args.Add(_tessdataDir);
            }
            if (_tessdataBestDir.Length > 0)
            {
                args.Add("--tessdata-best");
                args.Add(_tessdataBestDir);
            }
            if (_structureModelsDir.Length > 0)
            {
                args.Add("--structure-models");
                args.Add(_structureModelsDir);
            }
            if (_wordlistsDir.Length > 0)
            {
                args.Add("--wordlists");
                args.Add(_wordlistsDir);
            }
            args.Add("--manifest");
            args.Add(manifestCopy);

            pipes = new IsolatedProcessPipeSet();
            process = IsolatedProcess.Start(new IsolatedProcessLaunchOptions
            {
                Executable = runtime.GetExecutable("Hub.Documents.Worker.exe"),
                Arguments = args,
                WorkingDirectory = invocationDir,
                EnvironmentVariables = environment,
                Limits = new AgentIsolationLimits
                {
                    // OCR inference (ONNX/Tesseract/PDF rendering) is in-process; source inspection found
                    // no Process.Start/helper child in the worker path. One active process prevents a
                    // compromised worker from multiplying disk-write amplification through children.
                    ActiveProcessLimit = 1,
                    ProcessMemoryLimitBytes = JobMemoryLimitBytes,
                    JobMemoryLimitBytes = JobMemoryLimitBytes,
                    PerProcessUserTimeLimit = TimeSpan.FromMilliseconds(request.TimeoutMs + 30_000),
                    PerJobUserTimeLimit = TimeSpan.FromMilliseconds(request.TimeoutMs + 30_000),
                    BelowNormalPriority = true,
                },
                AppContainer = container,
                StandardPipes = pipes,
                AppContainerMode = AppContainerIsolationMode.Standard,
            });
            pipes.InputWriter.Dispose();
            var stdoutDrain = DrainWithoutRetentionAsync(pipes.OutputReader, lifecycle.Token);

            bool exited;
            try
            {
                exited = await process.WaitForExitAsync(TimeSpan.FromMilliseconds(request.TimeoutMs + 5_000), lifecycle.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                TerminateQuietly(process);
                if (cancellationToken.IsCancellationRequested)
                    throw;
                throw new BrokeredOcrException("worker-timeout", "The OCR worker timed out.");
            }

            if (!exited)
            {
                TerminateQuietly(process);
                throw new BrokeredOcrException("worker-timeout", "The OCR worker timed out.");
            }

            // Capture the root exit code, then quiesce/terminate the whole job tree before touching
            // worker output. A child that survived the root process cannot keep rewriting result.jsonl
            // or the scratch while the broker validates and reads it. Dispose is idempotent and the
            // final cleanup path can call it again safely.
            var exitCode = process.ExitCode;
            process.Dispose();

            try { await stdoutDrain.ConfigureAwait(false); }
            catch (OperationCanceledException) { }

            if (exitCode is not (0 or 5))
                throw new BrokeredOcrException("worker-exit-contract", "The OCR worker violated its fixed exit-code contract.");

            var revocationFailed = false;
            foreach (var grant in grants)
            {
                try { grant.Dispose(); } catch { revocationFailed = true; }
                try { if (!grant.VerifyRevoked()) revocationFailed = true; } catch { revocationFailed = true; }
            }
            grants.Clear();
            if (revocationFailed)
                throw new BrokeredOcrException("grant-revocation-failed", "OCR isolation cleanup failed.");

            AssertInvocationScratchBounded(invocationDir, request.InputLength);
            byte[] output;
            try
            {
                output = container.CreateOutputAccess().ReadAllBytes(
                    Path.Combine("ocr-inv", "result.jsonl"),
                    BrokeredOcrWire.MaxOutputBytes);
            }
            catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or ArgumentException)
            {
                throw new BrokeredOcrException("output-missing", "The OCR worker produced no regular bounded result file.");
            }

            if (output.Length == 0)
                throw new BrokeredOcrException("output-invalid", "The OCR worker output is empty or exceeds the fixed budget.");
            return new BrokeredOcrPipeExecution(output, exitCode);
        }
        catch (OperationCanceledException)
        {
            bodyExceptionSeen = true;
            throw;
        }
        catch (BrokeredOcrException)
        {
            bodyExceptionSeen = true;
            throw;
        }
        catch (Exception)
        {
            bodyExceptionSeen = true;
            throw new BrokeredOcrException("worker-invocation-failed", "The brokered OCR worker invocation failed.");
        }
        finally
        {
            // Every cleanup step is isolated: a failing process/job teardown must not prevent pipe
            // closure, ACL revocation, profile deletion, or release of the cross-process worker slot.
            var cleanupFailures = new List<Exception>();
            CleanupStep(() =>
            {
                try
                {
                    if (process is not null && !process.HasExited)
                        TerminateQuietly(process);
                }
                catch (ObjectDisposedException)
                {
                }
                process?.Dispose();
            }, cleanupFailures);
            CleanupStep(() => pipes?.Dispose(), cleanupFailures);
            foreach (var grant in grants)
            {
                var current = grant;
                CleanupStep(() => current.Dispose(), cleanupFailures);
            }
            if (invocationDir is not null)
            {
                CleanupStep(() => Directory.Delete(invocationDir, recursive: true), cleanupFailures);
            }
            CleanupStep(() => container?.Dispose(), cleanupFailures);
            CleanupStep(() => workerSlotLease?.Dispose(), cleanupFailures);
            if (cleanupFailures.Count > 0 && !bodyExceptionSeen)
            {
                throw new AggregateException("Brokered OCR cleanup failed.", cleanupFailures);
            }
        }
    }

    private static void CleanupStep(Action action, List<Exception> failures)
    {
        try
        {
            action();
        }
        catch (Exception exception)
        {
            failures.Add(exception);
        }
    }

    private static void AssertInvocationScratchBounded(string invocationDir, long inputLength)
    {
        var limit = inputLength + BrokeredOcrWire.MaxOutputBytes + ScratchOverheadAllowanceBytes;
        long total = 0;
        foreach (var file in Directory.EnumerateFiles(invocationDir, "*", SearchOption.AllDirectories))
        {
            total += new FileInfo(file).Length;
            if (total > limit)
            {
                throw new BrokeredOcrException(
                    "scratch-write-amplification",
                    "The OCR worker wrote unexpected data beyond the bounded invocation scratch.");
            }
        }
    }

    /// <summary>
    /// Verifies the freshly copied scratch tree — every payload byte AND the complete worker
    /// dependency tree — against the immutable bind-time artifact pins. Exact file set both
    /// ways (no missing pinned file, no extra copied file), then size+SHA256 per file with the
    /// same parallel fail-closed semantics as the artifact validator. Verification runs on the
    /// copied bytes, which are the only bytes any invocation will ever execute or grant: the
    /// install tree is never consulted again after the copy, so no hash-to-copy TOCTOU exists.
    /// </summary>
    private static void VerifyCopiedTreeAgainstArtifactPins(
        string copiedTreeRoot,
        IReadOnlyDictionary<string, OpenCodeRuntimeArtifactManifestEntry> ocrTreePins)
    {
        DesktopPerfBench.Mark("opencode_bind_ocr_rehash_start");
        var fullRoot = Path.GetFullPath(copiedTreeRoot).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
        var pendingValidation = new List<(string Path, OpenCodeRuntimeArtifactManifestEntry Expected)>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var file in Directory.EnumerateFiles(fullRoot, "*", SearchOption.AllDirectories))
        {
            if ((File.GetAttributes(file) & FileAttributes.ReparsePoint) != 0)
                throw new InvalidOperationException("The copied OCR tree contains a reparse point.");
            var relative = file[fullRoot.Length..].Replace(Path.DirectorySeparatorChar, '/').Replace(Path.AltDirectorySeparatorChar, '/');
            var pinKey = "ocr/" + relative;
            if (!ocrTreePins.TryGetValue(pinKey, out var expected))
                throw new InvalidOperationException("The copied OCR tree contains a file that is not listed in the artifact pins: " + relative);
            if (!seen.Add(pinKey))
                throw new InvalidOperationException("The copied OCR tree contains a duplicate path: " + relative);
            pendingValidation.Add((file, expected));
        }

        foreach (var pin in ocrTreePins)
        {
            if (!seen.Contains(pin.Key))
                throw new InvalidOperationException("The copied OCR tree is missing a pinned file: " + pin.Key);
        }

        if (pendingValidation.Count < 4 || Environment.ProcessorCount < 2)
        {
            foreach (var item in pendingValidation)
                VerifyCopiedPinnedFile(item.Path, item.Expected);
        }
        else
        {
            Exception? firstFailure = null;
            Parallel.ForEach(
                pendingValidation,
                new ParallelOptions { MaxDegreeOfParallelism = Environment.ProcessorCount },
                (item, state) =>
                {
                    if (Volatile.Read(ref firstFailure) is not null)
                    {
                        state.Stop();
                        return;
                    }

                    try
                    {
                        VerifyCopiedPinnedFile(item.Path, item.Expected);
                    }
                    catch (Exception error)
                    {
                        if (Interlocked.CompareExchange(ref firstFailure, error, null) is null)
                        {
                            state.Stop();
                        }
                    }
                });

            if (firstFailure is not null)
            {
                System.Runtime.ExceptionServices.ExceptionDispatchInfo.Throw(firstFailure);
            }
        }

        DesktopPerfBench.RecordFields(
            "opencode_bind_ocr_rehash_end",
            new Dictionary<string, long?>
            {
                ["file_count"] = pendingValidation.Count,
            });
    }

    private static void VerifyCopiedPinnedFile(string copiedFile, OpenCodeRuntimeArtifactManifestEntry expected)
    {
        var info = new FileInfo(copiedFile);
        if (info.Length != expected.SizeBytes)
            throw new InvalidOperationException("The copied OCR tree has a size mismatch: " + expected.RelativePath);
        using var stream = File.OpenRead(copiedFile);
        var hash = Convert.ToHexString(SHA256.HashData(stream));
        if (!string.Equals(hash, expected.Sha256, StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("The copied OCR tree failed SHA256 verification: " + expected.RelativePath);
    }

    /// <summary>
    /// Metadata-only consistency proof between the OCR payload manifest (the worker-side trust
    /// root, frozen and hash-pinned at bind) and the artifact pins that just verified the copied
    /// bytes: every manifest-listed file must resolve to an artifact pin with identical size and
    /// SHA256. Since the copy already matches the pins byte-for-byte, agreement of the two roots
    /// proves the copy matches the payload manifest as well — without a redundant ~422 MiB
    /// second hashing pass. Any disagreement is a kit build defect and fails closed.
    /// </summary>
    private static void AssertPayloadManifestConsistentWithPins(
        byte[] manifestBytes,
        IReadOnlyDictionary<string, OpenCodeRuntimeArtifactManifestEntry> ocrTreePins)
    {
        var entries = ReadOcrManifest(manifestBytes);
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var entry in entries)
        {
            if (!seen.Add(entry.Kind + "\n" + entry.File))
                throw new InvalidOperationException("The OCR manifest contains a duplicate file entry.");
            var baseDirectory = entry.Kind switch
            {
                "model" => "models/ppocrv5-cyrillic",
                "dictionary" => "wordlists",
                "structure" => "models/structure",
                "tessdata" => "tessdata-fast",
                "tessdatabest" => "tessdata-best",
                _ => throw new InvalidOperationException("The OCR manifest contains an unknown file kind."),
            };
            var pinKey = "ocr/" + baseDirectory + "/" + entry.File;
            if (!ocrTreePins.TryGetValue(pinKey, out var pin))
                throw new InvalidOperationException("The OCR manifest lists a file that is missing from the artifact pins: " + pinKey);
            if (pin.SizeBytes != entry.SizeBytes || !string.Equals(pin.Sha256, entry.Sha256, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("The OCR payload manifest disagrees with the artifact pins: " + pinKey);
        }
    }

    private sealed record OcrManifestEntry(string Kind, string File, long SizeBytes, string Sha256);

    private static IReadOnlyList<OcrManifestEntry> ReadOcrManifest(byte[] manifestBytes)
    {
        using var document = JsonDocument.Parse(manifestBytes, new JsonDocumentOptions { MaxDepth = 8 });
        var files = document.RootElement.GetProperty("files");
        if (files.ValueKind != JsonValueKind.Array)
            throw new InvalidOperationException("The OCR manifest files collection is malformed.");
        var result = new List<OcrManifestEntry>();
        foreach (var item in files.EnumerateArray())
        {
            var kind = item.GetProperty("kind").GetString()?.Trim().ToLowerInvariant() ?? "";
            var file = NormalizeManifestRelativePath(item.GetProperty("file").GetString() ?? "");
            var size = item.GetProperty("bytes").GetInt64();
            var sha256 = item.GetProperty("sha256").GetString() ?? "";
            if (size < 0 || sha256.Length != 64 || !sha256.All(Uri.IsHexDigit))
                throw new InvalidOperationException("The OCR manifest contains an invalid size or SHA256 entry.");
            result.Add(new OcrManifestEntry(kind, file, size, sha256));
        }

        if (result.Count == 0)
            throw new InvalidOperationException("The OCR manifest contains no file entries.");
        return result;
    }

    private static string NormalizeManifestRelativePath(string value)
    {
        if (string.IsNullOrWhiteSpace(value) || value.IndexOf('\0') >= 0 || value.Contains(':', StringComparison.Ordinal)
            || value.StartsWith('/') || value.StartsWith('\\'))
        {
            throw new InvalidOperationException("The OCR manifest contains an unsafe relative path.");
        }

        var segments = value.Split(['/', '\\'], StringSplitOptions.None);
        if (segments.Any(segment => segment.Length == 0 || segment is "." or ".."))
            throw new InvalidOperationException("The OCR manifest contains a traversal path.");
        return string.Join('/', segments);
    }

    private IEnumerable<string> GrantDirectories()
    {
        yield return _modelsDir;
        if (_tessdataDir.Length > 0)
            yield return _tessdataDir;
        if (_tessdataBestDir.Length > 0 && !string.Equals(_tessdataBestDir, _tessdataDir, StringComparison.OrdinalIgnoreCase))
            yield return _tessdataBestDir;
        if (_structureModelsDir.Length > 0 && !string.Equals(_structureModelsDir, _modelsDir, StringComparison.OrdinalIgnoreCase))
            yield return _structureModelsDir;
        if (_wordlistsDir.Length > 0)
            yield return _wordlistsDir;
    }

    private static async Task DrainWithoutRetentionAsync(Stream stream, CancellationToken cancellationToken)
    {
        var buffer = new byte[4096];
        try
        {
            while (await stream.ReadAsync(buffer, cancellationToken).ConfigureAwait(false) > 0)
            {
            }
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
        }
    }

    private static void TerminateQuietly(IsolatedProcess process)
    {
        try { process.Terminate(); } catch { }
    }

    // Same kernel mutex names and crash semantics as the direct document-host path: the cap is
    // shared across direct hosts and broker executors in the interactive session. Mutex acquire
    // and release stay on one dedicated owner thread because Windows mutexes have thread affinity.
    private sealed class WorkerSlotLease : IDisposable
    {
        private readonly ManualResetEventSlim _releaseSignal = new(false);
        private readonly ManualResetEventSlim _acquiredSignal = new(false);
        private readonly ManualResetEventSlim _exitedSignal = new(false);
        private readonly Thread _ownerThread;
        private volatile Exception? _acquireFailure;

        private WorkerSlotLease(int slotCount)
        {
            SlotCount = slotCount;
            _ownerThread = new Thread(OwnerThreadMain) { IsBackground = true, Name = "broker-ocr-worker-slot-owner" };
        }

        private int SlotCount { get; }
        public int SlotIndex { get; private set; } = -1;
        public DateTimeOffset AcquiredUtc { get; private set; }

        public static WorkerSlotLease Acquire(int slotCount, CancellationToken cancellationToken)
        {
            var lease = new WorkerSlotLease(slotCount);
            lease._ownerThread.Start();
            try
            {
                while (!lease._acquiredSignal.Wait(100))
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    if (lease._acquireFailure is not null)
                        throw lease._acquireFailure;
                }
                if (lease._acquireFailure is not null)
                    throw lease._acquireFailure;
                return lease;
            }
            catch
            {
                lease.Dispose();
                throw;
            }
        }

        private void OwnerThreadMain()
        {
            var slots = new Mutex[SlotCount];
            Mutex? owned = null;
            var ownedIndex = -1;
            try
            {
                for (var i = 0; i < slots.Length; i++)
                    slots[i] = new Mutex(false, @"Local\HubIT.OC1.OcrWorker.Slot" + i);
                while (owned is null && !_releaseSignal.Wait(0))
                {
                    for (var i = 0; i < slots.Length && owned is null; i++)
                    {
                        try
                        {
                            if (slots[i].WaitOne(0))
                            {
                                owned = slots[i];
                                ownedIndex = i;
                            }
                        }
                        catch (AbandonedMutexException)
                        {
                            owned = slots[i];
                            ownedIndex = i;
                        }
                    }
                    if (owned is null)
                        Thread.Sleep(100);
                }
                if (owned is not null)
                {
                    SlotIndex = ownedIndex;
                    AcquiredUtc = DateTimeOffset.UtcNow;
                    _acquiredSignal.Set();
                    _releaseSignal.Wait();
                    try { owned.ReleaseMutex(); } catch (ApplicationException) { }
                }
            }
            catch (Exception exception)
            {
                _acquireFailure = exception;
                _acquiredSignal.Set();
            }
            finally
            {
                foreach (var slot in slots)
                    slot.Dispose();
                _exitedSignal.Set();
            }
        }

        public void Dispose()
        {
            _releaseSignal.Set();
            _exitedSignal.Wait(TimeSpan.FromSeconds(10));
            _releaseSignal.Dispose();
            _acquiredSignal.Dispose();
            _exitedSignal.Dispose();
        }
    }
}
