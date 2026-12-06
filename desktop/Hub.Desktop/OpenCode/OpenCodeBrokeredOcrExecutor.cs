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
    private static readonly IReadOnlySet<string> ScratchCopyExcludedTopLevelDirectories =
        new HashSet<string>(StringComparer.Ordinal) { "worker" };

    private static int MaxConcurrentWorkersPerSession =>
        Environment.ProcessorCount >= 6 ? MaxConcurrentWorkersPerSessionUpperBound : 1;

    private readonly string _workerPath;
    private readonly string _modelsDir;
    private readonly string _structureModelsDir;
    private readonly string _tessdataDir;
    private readonly string _tessdataBestDir;
    private readonly string _wordlistsDir;
    private readonly byte[] _manifestBytes;
    private readonly string _workerSha256;
    private readonly AppContainerSession _payloadScratchSession;
    private readonly Action<int, DateTimeOffset>? _workerSlotAcquired;
    private int _disposed;

    private OpenCodeBrokeredOcrExecutor(
        string workerPath,
        string modelsDir,
        string structureModelsDir,
        string tessdataDir,
        string tessdataBestDir,
        string wordlistsDir,
        byte[] manifestBytes,
        string workerSha256,
        AppContainerSession payloadScratchSession,
        Action<int, DateTimeOffset>? workerSlotAcquired)
    {
        _workerPath = workerPath;
        _modelsDir = modelsDir;
        _structureModelsDir = structureModelsDir;
        _tessdataDir = tessdataDir;
        _tessdataBestDir = tessdataBestDir;
        _wordlistsDir = wordlistsDir;
        _manifestBytes = manifestBytes;
        _workerSha256 = workerSha256;
        _payloadScratchSession = payloadScratchSession;
        _workerSlotAcquired = workerSlotAcquired;
    }

    public static OpenCodeBrokeredOcrExecutor? TryCreate(
        string ocrRoot,
        string? workerSha256,
        Action<int, DateTimeOffset>? workerSlotAcquired = null,
        byte[]? pinnedManifestBytes = null)
    {
        if (string.IsNullOrWhiteSpace(workerSha256) || workerSha256.Length != 64)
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
            var scratchRuntime = scratchSession.SealRuntimeCopyReadExecute(ocrRoot, ScratchCopyExcludedTopLevelDirectories);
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
            VerifyCopiedPayloadAgainstManifest(manifestBytes, scratchRoot);
            phaseErrorMark = "opencode_bind_ocr_error";
            return new OpenCodeBrokeredOcrExecutor(
                worker,
                copiedModels,
                copiedStructure,
                copiedTessdata,
                copiedTessdataBest,
                Directory.Exists(copiedWordlists) ? copiedWordlists : "",
                manifestBytes,
                workerSha256,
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

        var actualWorkerHash = Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(_workerPath))).ToLowerInvariant();
        if (!string.Equals(actualWorkerHash, _workerSha256, StringComparison.OrdinalIgnoreCase))
            throw new BrokeredOcrException("worker-pin-mismatch", "The pinned OCR worker executable failed integrity validation.");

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

            var workerDir = Path.GetDirectoryName(Path.GetFullPath(_workerPath))
                ?? throw new InvalidOperationException("OCR worker path has no parent directory.");
            var runtime = container.SealRuntimeCopyReadExecute(workerDir);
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
                Executable = runtime.GetExecutable(Path.GetFileName(_workerPath)),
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

    private static void VerifyCopiedPayloadAgainstManifest(byte[] manifestBytes, string copiedPayloadRoot)
    {
        DesktopPerfBench.Mark("opencode_bind_ocr_rehash_start");
        var entries = ReadOcrManifest(manifestBytes);
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var resolved = new List<string>(entries.Count);
        foreach (var entry in entries)
        {
            if (!seen.Add(entry.Kind + "\n" + entry.File))
                throw new InvalidOperationException("The OCR manifest contains a duplicate file entry.");
            var baseDirectory = entry.Kind switch
            {
                "model" => Path.Combine(copiedPayloadRoot, "models", "ppocrv5-cyrillic"),
                "dictionary" => Path.Combine(copiedPayloadRoot, "wordlists"),
                "structure" => Path.Combine(copiedPayloadRoot, "models", "structure"),
                "tessdata" => Path.Combine(copiedPayloadRoot, "tessdata-fast"),
                "tessdatabest" => Path.Combine(copiedPayloadRoot, "tessdata-best"),
                _ => throw new InvalidOperationException("The OCR manifest contains an unknown file kind."),
            };
            var copiedFile = ResolveInside(baseDirectory, entry.File);
            if (!File.Exists(copiedFile))
                throw new InvalidOperationException("The copied OCR payload is missing a manifest-listed file.");
            resolved.Add(copiedFile);
        }

        // Per-file size+hash verification is order-independent and dominates provisioning cost on
        // the first OCR invocation (~422 MiB), so it runs across all logical cores with the same
        // fail-closed semantics as the artifact validator: the first mismatch stops the sweep and
        // is rethrown. Manifest structural checks above stay sequential and deterministic.
        if (resolved.Count < 4 || Environment.ProcessorCount < 2)
        {
            for (var index = 0; index < resolved.Count; index++)
                VerifyCopiedFile(resolved[index], entries[index]);
        }
        else
        {
            Exception? firstFailure = null;
            Parallel.ForEach(
                Enumerable.Range(0, resolved.Count),
                new ParallelOptions { MaxDegreeOfParallelism = Environment.ProcessorCount },
                (index, state) =>
                {
                    if (Volatile.Read(ref firstFailure) is not null)
                    {
                        state.Stop();
                        return;
                    }

                    try
                    {
                        VerifyCopiedFile(resolved[index], entries[index]);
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
                ["file_count"] = entries.Count,
            });
    }

    private static void VerifyCopiedFile(string copiedFile, OcrManifestEntry entry)
    {
        var info = new FileInfo(copiedFile);
        if (info.Length != entry.SizeBytes)
            throw new InvalidOperationException("The copied OCR payload has a manifest size mismatch.");
        using var stream = File.OpenRead(copiedFile);
        var hash = Convert.ToHexString(SHA256.HashData(stream));
        if (!string.Equals(hash, entry.Sha256, StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("The copied OCR payload failed SHA256 verification.");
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

    private static string ResolveInside(string baseDirectory, string relativeFile)
    {
        var baseFull = Path.GetFullPath(baseDirectory).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
        var candidate = Path.GetFullPath(Path.Combine(baseFull, relativeFile.Replace('/', Path.DirectorySeparatorChar)));
        if (!candidate.StartsWith(baseFull, StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("The OCR manifest entry escapes its payload directory.");
        return candidate;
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
