using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Hub.AgentIsolation;

namespace Hub.AgentTools.Documents;

/// <summary>
/// Result of one OCR-processed page as reported by the native worker. Everything in here is
/// untrusted document content plus worker self-reporting — it is data, never instructions.
/// </summary>
public sealed record OcrPageOutcome(
    int Page,
    string Text,
    string Method,
    bool Partial,
    IReadOnlyList<string> Warnings,
    IReadOnlyList<OcrBlockOutcome>? Blocks = null);

/// <summary>
/// One structured layout block from the structure-ocr path: reading-order position, bounding box
/// in analysis-scale page coordinates, corrected and raw text, confidence and table rows when the
/// block is a recognized table. Provenance is the worker's hybrid structure pipeline (V5.x).
/// </summary>
public sealed record OcrBlockOutcome(
    string Type,
    int Order,
    double X,
    double Y,
    double Width,
    double Height,
    string Text,
    string RawText,
    double Confidence,
    IReadOnlyList<IReadOnlyList<string>> Rows);

/// <summary>
/// Aggregate outcome of one isolated worker invocation. Pages absent from <see cref="Pages"/>
/// were not recognized — error pages, empty results and unrequested output never count as success.
/// </summary>
public sealed record OcrInvocationResult(
    IReadOnlyDictionary<int, OcrPageOutcome> Pages,
    bool WorkerReportedPartial,
    IReadOnlyList<string> Warnings);

/// <summary>
/// Invokes the offline Hub.Documents.Worker through the existing Hub.AgentIsolation primitives.
/// Outside a broker container the strictest shape remains a fresh per-invocation AppContainer
/// with a sealed runtime copy and additive model grants. Inside the broker composition Windows
/// forbids nested profiles, so the worker is launched as a same-package child of the existing
/// zero-network-capability broker container and placed in a nested job before resume. Security contract:
/// - the worker never runs outside an AppContainer; if isolation cannot be established the
///   invocation fails closed — there is no plain-subprocess fallback;
/// - the ambient broker package SID is verified before resume; the broker artifact manifest and
///   worker hash pin validate the trusted executable, while model bytes remain under the
///   session-scoped read-only OCR payload grant;
/// - the input document is a hash-verified private copy inside the container workspace —
///   the original path is never exposed to the worker, closing the verify/open TOCTOU race;
/// - stdin closed, stdout drained without retention, stderr bounded by the pipe set;
/// - timeout and cancellation cover the whole lifecycle and terminate the job object tree;
/// - worker output is untrusted data: strictly typed parsing, duplicate/unknown/out-of-request
///   rejection, size budgets enforced while streaming, LLM-facing warnings length-capped.
/// </summary>
public static class DocumentOcrPipeline
{
    private const long MaxOutputFileBytes = 8L * 1024 * 1024;
    private const int MaxPagesPerInvocation = 20;
    // two concurrent workers per Windows logon session: each may hold a multi-hundred-MiB
    // working set plus saturated CPU on office hardware; beyond two, queuing is cheaper than
    // thrashing. the slot mutexes live in the Local\ kernel namespace, so the cap is
    // cross-process across every host in the same interactive session (all HUB Assistant
    // broker/agent-tools hosts of one signed-in user) — it is NOT machine-wide across separate
    // terminal/RDP sessions, which run as different users with separate desktops anyway
    private const int MaxConcurrentWorkersPerSessionUpperBound = 2;

    // weak-machine serialization: a saturated OCR worker wants roughly two physical cores
    // (measured ~1.7 cores average, 4.2 CPU-s/page). on hosts with few logical cores even one
    // worker saturates the machine, so a second concurrent worker only adds thrashing — the
    // measured cost of concurrency there is wall-time regression for zero throughput gain.
    // <=4 logical cores (or unknown) -> strictly sequential OCR; larger hosts keep the pair.
    // every host process on the same machine reads the same processor count, so the effective
    // cap is consistent across the cross-process slot mutexes below.
    private static int MaxConcurrentWorkersPerSession =>
        Environment.ProcessorCount >= 6 ? MaxConcurrentWorkersPerSessionUpperBound : 1;
    private const int MaxWarningChars = 200;
    private const int MaxWarningsPerPage = 8;
    private const int MaxPageTextChars = 100_000;
    private const long JobMemoryLimitBytes = 2L * 1024 * 1024 * 1024;

    private static readonly IReadOnlySet<string> KnownMethods = new HashSet<string>(StringComparer.Ordinal)
    {
        "ocr",
        "scan-regions-ocr",
        "text-layer",
        "skipped-pixel-limit",
        "structure-ocr",
        "error",
    };

    public static async Task<OcrInvocationResult> RecognizePagesAsync(
        string pdfFullPath,
        string expectedSha256,
        IReadOnlyCollection<int> pageNumbers,
        string profile,
        DocumentOcrOptions options,
        CancellationToken cancellationToken)
    {
        if (pageNumbers.Count == 0)
            return new OcrInvocationResult(new Dictionary<int, OcrPageOutcome>(), false, Array.Empty<string>());
        if (pageNumbers.Count > MaxPagesPerInvocation)
            throw new DocumentToolException($"OCR fallback is limited to {MaxPagesPerInvocation} pages per request.");
        if (pageNumbers.Any(n => n <= 0))
            throw new DocumentToolException("OCR page numbers must be positive.");
        if (profile is not ("fast" or "structure" or "accurate"))
            throw new DocumentToolException("Unknown OCR profile requested.");
        if (!options.IsLaunchable(out var notLaunchable))
            throw new DocumentToolException($"OCR worker is not launchable: {notLaunchable}");

        // The broker artifact manifest is the trust anchor for the exact worker apphost. Validate
        // it again at launch time: same-container execution deliberately uses the verified payload
        // in place rather than paying a second 126 MiB copy for every recognition.
        var workerHash = Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(options.WorkerPath))).ToLowerInvariant();
        if (options.WorkerSha256.Length > 0 && !string.Equals(workerHash, options.WorkerSha256, StringComparison.OrdinalIgnoreCase))
            throw new DocumentToolException("OCR worker executable failed integrity validation.");

        // the input document travels as a hash-verified private copy inside the container
        // workspace: even if the original workspace file is swapped after verification, the
        // worker reads exactly the bytes the host validated
        var inputBytes = await File.ReadAllBytesAsync(pdfFullPath, cancellationToken).ConfigureAwait(false);
        var actualHash = Convert.ToHexString(SHA256.HashData(inputBytes)).ToLowerInvariant();
        if (!string.Equals(actualHash, expectedSha256, StringComparison.OrdinalIgnoreCase))
            throw new DocumentToolException("Document changed between verification and OCR processing.");

        // lifecycle-wide deadline: provisioning, sealing, ACL grants, input copy, launch, wait,
        // parsing and cleanup all run under one linked token — a slow or hostile filesystem step
        // cannot suspend the operation past the configured budget
        using var timeoutCts = new CancellationTokenSource(options.TimeoutMs);
        using var lifecycle = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, timeoutCts.Token);
        AppContainerSession? container = null;
        IsolatedProcessPipeSet? pipes = null;
        IsolatedProcess? process = null;
        var grants = new List<AppContainerReadOnlyGrant>();
        string? invocationDir = null;
        WorkerSlotLease? workerSlotLease = null;
        Stream? diagCapture = null;
        try
        {
            // bounded cross-process queue: every workspace session spawns its own agent-tools
            // host, so in-process serialization alone cannot bound total OCR load — concurrency
            // probing proved N sessions run N workers unbounded (4 simultaneous, >1 GiB aggregate).
            // slots are named mutexes rather than a counting semaphore for crash semantics: if a
            // host process dies holding a slot, the kernel abandons the mutex and the next waiter
            // acquires it (AbandonedMutexException still transfers ownership), whereas a semaphore
            // count taken by a crashed process would leak permanently. queue waiting counts
            // against the same lifecycle budget as provisioning and recognition
            workerSlotLease = WorkerSlotLease.Acquire(lifecycle.Token);

            lifecycle.Token.ThrowIfCancellationRequested();
            var useAmbientContainer = CurrentAppContainer.TryGetPackageSid(out _);
            string inputPath;
            string outPath;
            string manifestCopy;
            Dictionary<string, string?> environment;
            string workerExePath;
            string? writableRoot = null;
            IsolatedRuntime? workerRuntime = null;
            if (!useAmbientContainer)
            {
                // Direct host use keeps the original strictest shape: a fresh per-invocation
                // package SID, a sealed runtime copy and additive model grants.
                container = AppContainerSession.Create();
                invocationDir = Path.Combine(container.WorkspacePath, "ocr-inv");
                Directory.CreateDirectory(invocationDir);
                inputPath = Path.Combine(invocationDir, "input.pdf");
                await File.WriteAllBytesAsync(inputPath, inputBytes, lifecycle.Token).ConfigureAwait(false);
                outPath = Path.Combine(invocationDir, "result.jsonl");

                var workerDir = Path.GetDirectoryName(Path.GetFullPath(options.WorkerPath))
                    ?? throw new DocumentToolException("OCR worker path has no parent directory.");
                var runtime = container.SealRuntimeCopyReadExecute(workerDir);
                var workerExeName = Path.GetFileName(options.WorkerPath);

                foreach (var grantDir in GrantDirectories(options))
                {
                    lifecycle.Token.ThrowIfCancellationRequested();
                    grants.Add(AppContainerReadOnlyGrant.Grant(container, grantDir));
                }

                manifestCopy = Path.Combine(invocationDir, "manifest.json");
                File.Copy(options.ManifestPath, manifestCopy, overwrite: true);

                environment = container.CreateBaseEnvironment().ToDictionary(x => x.Key, x => x.Value, StringComparer.OrdinalIgnoreCase);
                environment["HOME"] = container.WorkspacePath;
                environment["USERPROFILE"] = container.WorkspacePath;
                environment["DOTNET_CLI_TELEMETRY_OPTOUT"] = "1";
                workerRuntime = runtime;
                workerExePath = Path.GetFullPath(options.WorkerPath);
            }
            else
            {
                if (options.WorkerSha256.Length == 0)
                    throw new DocumentToolException("OCR worker integrity pin is required inside the broker AppContainer.");

                // Hub.AgentTools is already one of the broker-pinned children inside the outer
                // broker AppContainer. Windows does not permit a container process to create a
                // nested package profile. The minimal composition-preserving boundary is therefore
                // a same-container child: the outer zero-capability package SID remains the
                // filesystem/network boundary, while the child still starts suspended in its own
                // nested job, receives only an explicit environment and is token-verified before
                // resume. There is no plain uncontained fallback. The OCR payload is not copied
                // a second time: the broker artifact validator has already hash-verified the
                // runtime tree and the session grant covers exactly that read-only payload.
                writableRoot = Path.GetFullPath(Path.GetTempPath());
                if (!Directory.Exists(writableRoot))
                    throw new DocumentToolException("OCR scratch root is unavailable inside the broker AppContainer.");
                invocationDir = Path.Combine(writableRoot, "hub-ocr-" + Guid.NewGuid().ToString("N"));
                Directory.CreateDirectory(invocationDir);
                inputPath = Path.Combine(invocationDir, "input.pdf");
                await File.WriteAllBytesAsync(inputPath, inputBytes, lifecycle.Token).ConfigureAwait(false);
                outPath = Path.Combine(invocationDir, "result.jsonl");
                manifestCopy = Path.Combine(invocationDir, "manifest.json");
                File.Copy(options.ManifestPath, manifestCopy, overwrite: true);
                environment = CreateAmbientWorkerEnvironment(invocationDir);
                workerExePath = Path.GetFullPath(options.WorkerPath);
            }

            var args = new List<string>
            {
                "--pdf", inputPath,
                "--profile", profile,
                "--pages", string.Join(",", pageNumbers.OrderBy(n => n)),
                "--models", options.ModelsDir,
                "--out", outPath,
            };
            if (options.TessdataDir.Length > 0)
            {
                args.Add("--tessdata");
                args.Add(options.TessdataDir);
            }
            if (options.TessdataBestDir.Length > 0)
            {
                args.Add("--tessdata-best");
                args.Add(options.TessdataBestDir);
            }
            if (options.StructureModelsDir.Length > 0)
            {
                args.Add("--structure-models");
                args.Add(options.StructureModelsDir);
            }
            if (options.WordlistsDir.Length > 0)
            {
                // explicit dictionary path: the worker verifies these bytes against the
                // manifest before the respacer reads them; implicit fallback resolution
                // would silently miss the grant boundary inside the container
                args.Add("--wordlists");
                args.Add(options.WordlistsDir);
            }
            args.Add("--manifest");
            args.Add(manifestCopy);

            pipes = new IsolatedProcessPipeSet();
            var processLimits = new AgentIsolationLimits
            {
                ActiveProcessLimit = 8,
                ProcessMemoryLimitBytes = JobMemoryLimitBytes,
                JobMemoryLimitBytes = JobMemoryLimitBytes,
                PerProcessUserTimeLimit = TimeSpan.FromMilliseconds(options.TimeoutMs + 30_000),
                PerJobUserTimeLimit = TimeSpan.FromMilliseconds(options.TimeoutMs + 30_000),
                // OCR is batch compute: measured foreground stalls collapse from 34.5ms to
                // the 0.5ms floor at below-normal with zero throughput cost on idle machines
                BelowNormalPriority = true,
            };
            process = useAmbientContainer
                ? IsolatedProcess.StartSameAppContainer(new SameAppContainerProcessLaunchOptions
                {
                    ExecutablePath = workerExePath,
                    Arguments = args,
                    WorkingDirectory = invocationDir,
                    WritableRoot = writableRoot!,
                    EnvironmentVariables = environment,
                    Limits = processLimits,
                    StandardPipes = pipes,
                })
                : IsolatedProcess.Start(new IsolatedProcessLaunchOptions
                {
                    Executable = workerRuntime!.GetExecutable(Path.GetFileName(workerExePath)),
                    Arguments = args,
                    WorkingDirectory = invocationDir,
                    EnvironmentVariables = environment,
                    Limits = processLimits,
                    AppContainer = container!,
                    StandardPipes = pipes,
                    AppContainerMode = AppContainerIsolationMode.Standard,
                });

            // stdin is never used by the worker — close the input side immediately
            pipes.InputWriter.Dispose();

            // test-only diagnostic capture: requires BOTH the capture directory and the explicit
            // test-mode flag. production never sets HUB_OCR_TEST_MODE, so document-derived worker
            // output can never reach disk outside a controlled test harness. the bounded wrapper
            // caps total persisted bytes so a runaway worker cannot fill the disk
            diagCapture = null;
            var diagDir = Environment.GetEnvironmentVariable("HUB_OCR_DIAG_CAPTURE_DIR") ?? "";
            var diagTestMode = string.Equals(Environment.GetEnvironmentVariable("HUB_OCR_TEST_MODE"), "1", StringComparison.Ordinal);
            if (diagTestMode && diagDir.Length > 0 && Directory.Exists(diagDir))
            {
                try
                {
                    diagCapture = new BoundedCaptureStream(new FileStream(
                        Path.Combine(diagDir, "ocr-worker-" + Guid.NewGuid().ToString("N") + ".log"),
                        FileMode.CreateNew, FileAccess.Write, FileShare.Read, 4096, useAsync: true));
                }
                catch (IOException) { /* diagnostics must never break the invocation */ }
            }
            var stdoutDrain = DrainWithoutRetentionAsync(pipes.OutputReader, lifecycle.Token, diagCapture);

            bool exited;
            try
            {
                exited = await process.WaitForExitAsync(TimeSpan.FromMilliseconds(options.TimeoutMs + 5_000), lifecycle.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                TerminateQuietly(process);
                if (cancellationToken.IsCancellationRequested)
                    throw;
                throw new DocumentToolException("OCR worker timed out.");
            }

            if (!exited)
            {
                TerminateQuietly(process);
                throw new DocumentToolException("OCR worker timed out.");
            }

            if (diagCapture is not null)
            {
                try
                {
                    var early = System.Text.Encoding.UTF8.GetBytes("[diag-early] exited=" + exited + " exitCode=" + (exited ? process.ExitCode.ToString() : "n/a") + "\n");
                    diagCapture.Write(early, 0, early.Length);
                    diagCapture.Flush();
                }
                catch { }
            }

            try
            {
                await stdoutDrain.ConfigureAwait(false);

            }
            catch (OperationCanceledException) { /* drain racing the deadline — output already bounded by job kill */ }

            // content-free diagnostics only: stderr/stdout never leave the host boundary — they can
            // carry document-derived text. What remains available for operations is counts and exit state.
            var stderrChars = pipes.GetErrorOutput()?.Length ?? 0;
            if (diagCapture is not null)
            {
                try
                {
                    var diagText = "\n[diag] exitCode=" + process.ExitCode + " stderrChars=" + stderrChars + "\n" + (pipes.GetErrorOutput() ?? "");
                    var diagBytes = System.Text.Encoding.UTF8.GetBytes(diagText);
                    diagCapture.Write(diagBytes, 0, diagBytes.Length);
                    diagCapture.Flush();
                    diagCapture.Dispose();
                }
                catch { /* best effort diagnostics */ }
            }

            // strict exit-code contract (documented in the worker CLI): 0 full success,
            // 5 partial success, 2 usage/configuration, 3 integrity/hard-limit, 4 unexpected.
            // the process has exited at this point, so ExitCode is stable.
            var exitCode = process.ExitCode;
            if (exitCode is 2 or 3 or 4)
                throw new DocumentToolException(
                    "OCR worker invocation failed.",
                    new InvalidOperationException("worker exit code: " + exitCode + ", stderrChars: " + stderrChars));
            if (exitCode is not (0 or 5))
                throw new DocumentToolException(
                    "OCR worker invocation failed.",
                    new InvalidOperationException("unknown worker exit code: " + exitCode));

            // grants are no longer needed once the process has exited — revoke BEFORE parsing and
            // fail closed when a revoke cannot be verified: leftover read access to model directories
            // is a detectable security defect, not a cleanup footnote
            foreach (var grant in grants)
            {
                grant.Dispose();
                if (!grant.VerifyRevoked())
                    throw new DocumentToolException("OCR isolation cleanup failed: access grant revocation could not be verified.");
            }
            grants.Clear();

            if (!File.Exists(outPath))
                throw new DocumentToolException(
                    "OCR worker produced no result file.",
                    new InvalidOperationException("exitState: exited, exitCode: " + exitCode + ", stderrChars: " + stderrChars));

            var parsed = await ParseOutputAsync(outPath, pageNumbers, lifecycle.Token).ConfigureAwait(false);

            // contract consistency: a clean exit (0) means every requested page was processed —
            // silent omission on exit 0 is a contract violation, not a partial result
            if (exitCode == 0 && parsed.Pages.Count < pageNumbers.Count)
                throw new DocumentToolException("OCR worker violated the output contract: clean exit with missing pages.");
            if (exitCode == 5 && !parsed.WorkerReportedPartial)
                parsed = parsed with { WorkerReportedPartial = true };
            return parsed;
        }
        catch (Exception exception) when (exception is not DocumentToolException and not OperationCanceledException)
        {
            // internal detail (container names, paths, stderr) must not reach the model context —
            // the caller-facing failure is deliberately generic
            throw new DocumentToolException("OCR worker invocation failed.", exception);
        }
        finally
        {
            // the slot is held until the worker process is dead and the invocation workspace,
            // ACL grants and container are fully cleaned up: only then are the resources the
            // slot was guarding actually free for the next worker
            if (process is not null && !process.HasExited)
                TerminateQuietly(process);
            process?.Dispose();
            pipes?.Dispose();
            foreach (var grant in grants)
                grant.Dispose();
            if (invocationDir is not null)
            {
                try { Directory.Delete(invocationDir, recursive: true); } catch { /* best effort */ }
            }
            container?.Dispose();

            workerSlotLease?.Dispose();
            try { diagCapture?.Dispose(); } catch { /* best effort */ }
        }
    }

    private static Dictionary<string, string?> CreateAmbientWorkerEnvironment(string invocationDir)
    {
        var windowsDir = Environment.GetEnvironmentVariable("SystemRoot");
        if (string.IsNullOrWhiteSpace(windowsDir))
        {
            windowsDir = Path.GetDirectoryName(Environment.SystemDirectory) ?? @"C:\Windows";
        }

        var systemDrive = Path.GetPathRoot(windowsDir)?.TrimEnd(Path.DirectorySeparatorChar) ?? "C:";
        return new Dictionary<string, string?>(StringComparer.OrdinalIgnoreCase)
        {
            ["SystemRoot"] = windowsDir,
            ["SystemDrive"] = systemDrive,
            ["PATH"] = Path.Combine(windowsDir, "System32") + Path.PathSeparator + windowsDir,
            ["TEMP"] = invocationDir,
            ["TMP"] = invocationDir,
            ["HOME"] = invocationDir,
            ["USERPROFILE"] = invocationDir,
            ["LOCALAPPDATA"] = invocationDir,
            ["DOTNET_CLI_TELEMETRY_OPTOUT"] = "1",
        };
    }

    private static IEnumerable<string> GrantDirectories(DocumentOcrOptions options)
    {
        yield return options.ModelsDir;
        if (options.TessdataDir.Length > 0)
            yield return options.TessdataDir;
        if (options.TessdataBestDir.Length > 0 && !string.Equals(options.TessdataBestDir, options.TessdataDir, StringComparison.OrdinalIgnoreCase))
            yield return options.TessdataBestDir;
        if (options.StructureModelsDir.Length > 0 && !string.Equals(options.StructureModelsDir, options.ModelsDir, StringComparison.OrdinalIgnoreCase))
            yield return options.StructureModelsDir;
        // the worker resolves correction dictionaries as <models>/../../wordlists — outside every
        // model directory. without an explicit grant the AppContainer denies the read and dictionary
        // correction silently degrades, so the directory travels as its own explicit configuration
        if (options.WordlistsDir.Length > 0)
            yield return options.WordlistsDir;
    }

    // a worker slot whose mutex is acquired and released on ONE dedicated owner thread.
    // kernel mutexes have thread affinity: the threadpool continuation the async pipeline
    // resumes on is almost never the thread that ran the synchronous acquisition, so a naive
    // ReleaseMutex in the finally block throws ApplicationException — and swallowing it leaks
    // the slot for the remaining lifetime of that threadpool thread, degrading the throttle to
    // a permanent denial after the first two invocations. the owner thread pattern keeps
    // acquire/release correctly paired while preserving the crash semantics the design needs:
    // if the host process dies, the owner thread dies with it and the kernel abandons the mutex,
    // transferring ownership to the next waiter instead of leaking the slot
    // caps persisted diagnostic bytes: writes beyond the budget are discarded so the
    // capture file stays bounded regardless of worker output volume
    private sealed class BoundedCaptureStream : Stream
    {
        private const long BudgetBytes = 64 * 1024;
        private readonly Stream _inner;
        private long _written;

        public BoundedCaptureStream(Stream inner) => _inner = inner;

        public override bool CanRead => false;
        public override bool CanSeek => false;
        public override bool CanWrite => true;
        public override long Length => _written;
        public override long Position { get => _written; set => throw new NotSupportedException(); }
        public override void Flush() => _inner.Flush();
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();

        public override void Write(byte[] buffer, int offset, int count)
        {
            var allowed = (int)Math.Min(count, Math.Max(0, BudgetBytes - _written));
            if (allowed > 0)
            {
                _inner.Write(buffer, offset, allowed);
                _written += allowed;
            }
        }

        public override async Task WriteAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken)
        {
            var allowed = (int)Math.Min(count, Math.Max(0, BudgetBytes - _written));
            if (allowed > 0)
            {
                await _inner.WriteAsync(buffer, offset, allowed, cancellationToken).ConfigureAwait(false);
                _written += allowed;
            }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing) _inner.Dispose();
            base.Dispose(disposing);
        }
    }

    private sealed class WorkerSlotLease : IDisposable
    {
        private readonly ManualResetEventSlim _releaseSignal = new(false);
        private readonly ManualResetEventSlim _acquiredSignal = new(false);
        private readonly ManualResetEventSlim _exitedSignal = new(false);
        private readonly Thread _ownerThread;
        private volatile Exception? _acquireFailure;

        private WorkerSlotLease()
        {
            _ownerThread = new Thread(OwnerThreadMain) { IsBackground = true, Name = "ocr-worker-slot-owner" };
        }

        public static WorkerSlotLease Acquire(CancellationToken cancellationToken)
        {
            var lease = new WorkerSlotLease();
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
            var slots = new Mutex[MaxConcurrentWorkersPerSession];
            Mutex? owned = null;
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
                                owned = slots[i];
                        }
                        catch (AbandonedMutexException)
                        {
                            // ownership is still transferred despite the exception — a slot whose
                            // owning host crashed is recovered, not leaked
                            owned = slots[i];
                        }
                    }
                    if (owned is null)
                        Thread.Sleep(100);
                }
                if (owned is not null)
                {
                    _acquiredSignal.Set();
                    // hold the slot until the pipeline signals release after worker cleanup;
                    // the release then happens on this same thread that acquired it
                    _releaseSignal.Wait();
                    try { owned.ReleaseMutex(); } catch (ApplicationException) { /* ownership lost */ }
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
            // bounded wait: the owner thread is background and never blocks on user input,
            // so a clean release completes in milliseconds; do not hang pipeline teardown on it
            _exitedSignal.Wait(TimeSpan.FromSeconds(10));
            _releaseSignal.Dispose();
            _acquiredSignal.Dispose();
            _exitedSignal.Dispose();
        }
    }

    private static void TerminateQuietly(IsolatedProcess process)
    {
        try { process.Terminate(); } catch { /* best effort */ }
    }

    private static async Task DrainWithoutRetentionAsync(Stream stream, CancellationToken cancellationToken, Stream? diagCapture = null)
    {
        var buffer = new byte[4096];
        try
        {
            int read;
            while ((read = await stream.ReadAsync(buffer, cancellationToken).ConfigureAwait(false)) > 0)
            {
                // progress output is deliberately discarded — it must never reach the model context.
                // the optional diagnostic capture is an explicit local-only debugging channel
                if (diagCapture is not null)
                {
                    try { await diagCapture.WriteAsync(buffer.AsMemory(0, read), cancellationToken).ConfigureAwait(false); }
                    catch { /* best effort diagnostics */ }
                }
            }
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            // pipe closed underneath the reader as the process died — not a cancellation of the operation
        }
    }

    internal static async Task<OcrInvocationResult> ParseOutputAsync(
        string outPath,
        IReadOnlyCollection<int> requestedPages,
        CancellationToken cancellationToken)
    {
        var outcomes = new Dictionary<int, OcrPageOutcome>();
        var aggregateWarnings = new List<string>();
        var workerReportedPartial = false;
        var rejected = 0;
        // every emitted page is tracked — error and empty entries included — so duplicated
        // output is detected regardless of whether the page counts as recognized
        var seenPages = new HashSet<int>();

        // streaming parser with a hard UTF-8 byte budget enforced BEFORE line allocation:
        // bytes are counted as they arrive from disk; a line is decoded only after its length
        // is already known to fit the remaining budget
        await using var stream = new FileStream(outPath, FileMode.Open, FileAccess.Read, FileShare.Read);
        var chunk = new byte[8192];
        var lineBuffer = new MemoryStream();
        long bytesSeen = 0;

        void ProcessLineBytes(MemoryStream line)
        {
            if (line.Length == 0)
                return;
            var text = Encoding.UTF8.GetString(line.ToArray());
            line.SetLength(0);
            if (text.Length == 0 || text == "\r")
                return;
            ProcessJsonLine(text.TrimEnd('\r'), outcomes, seenPages, requestedPages, ref workerReportedPartial, ref rejected);
        }

        int read;
        while ((read = await stream.ReadAsync(chunk, cancellationToken).ConfigureAwait(false)) > 0)
        {
            cancellationToken.ThrowIfCancellationRequested();
            // every byte received counts against the budget the moment it is read — regardless of
            // whether it ever becomes part of a terminated line
            bytesSeen += read;
            if (bytesSeen > MaxOutputFileBytes)
                throw new DocumentToolException("OCR worker output exceeded the size budget.");
            var lineStart = 0;
            for (var i = 0; i < read; i++)
            {
                if (chunk[i] != (byte)'\n')
                    continue;
                var segment = i - lineStart;
                if (segment > 0)
                    lineBuffer.Write(chunk, lineStart, segment);
                ProcessLineBytes(lineBuffer);
                lineStart = i + 1;
            }
            if (lineStart < read)
                lineBuffer.Write(chunk, lineStart, read - lineStart);
            if (lineBuffer.Length > MaxOutputFileBytes)
                throw new DocumentToolException("OCR worker output exceeded the size budget.");
        }

        if (lineBuffer.Length > 0)
            ProcessLineBytes(lineBuffer);

        if (rejected > 0)
            aggregateWarnings.Add($"ocr_output_rejected_lines: {rejected}");
        if (outcomes.Count < requestedPages.Count)
            workerReportedPartial = true;

        return new OcrInvocationResult(outcomes, workerReportedPartial, aggregateWarnings);
    }

    private static void ProcessJsonLine(
        string text,
        Dictionary<int, OcrPageOutcome> outcomes,
        HashSet<int> seenPages,
        IReadOnlyCollection<int> requestedPages,
        ref bool workerReportedPartial,
        ref int rejected)
    {
        JsonDocument json;
        try
        {
            json = JsonDocument.Parse(text);
        }
        catch (JsonException)
        {
            rejected++;
            return;
        }

        using (json)
        {
            var root = json.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                rejected++;
                return;
            }

            if (!root.TryGetProperty("page", out var pageEl) || pageEl.ValueKind != JsonValueKind.Number || !pageEl.TryGetInt32(out var page) || page <= 0)
            {
                rejected++;
                return;
            }

            if (!requestedPages.Contains(page) || !seenPages.Add(page))
            {
                // out-of-request or duplicated page — error/empty entries included: the worker
                // contract is broken, reject strictly
                throw new DocumentToolException("OCR worker returned pages outside the request or duplicated pages.");
            }

            var method = "ocr";
            if (root.TryGetProperty("method", out var methodEl))
            {
                if (methodEl.ValueKind != JsonValueKind.String)
                    throw new DocumentToolException("OCR worker output has malformed method entries.");
                method = methodEl.GetString() ?? "ocr";
            }

            if (!KnownMethods.Contains(method))
                throw new DocumentToolException("OCR worker returned an unknown page method.");

            var pageText = "";
            if (root.TryGetProperty("text", out var textEl))
            {
                if (textEl.ValueKind != JsonValueKind.String)
                    throw new DocumentToolException("OCR worker output has malformed text entries.");
                pageText = textEl.GetString() ?? "";
            }

            if (pageText.Length > MaxPageTextChars)
                pageText = pageText[..MaxPageTextChars];

            var partial = root.TryGetProperty("partial", out var partialEl) && partialEl.ValueKind == JsonValueKind.True;
            workerReportedPartial |= partial;

            var pageWarnings = new List<string>();
            if (root.TryGetProperty("warnings", out var warnEl))
            {
                if (warnEl.ValueKind != JsonValueKind.Array)
                    throw new DocumentToolException("OCR worker output has malformed warning entries.");
                foreach (var w in warnEl.EnumerateArray())
                {
                    if (pageWarnings.Count >= MaxWarningsPerPage)
                        break;
                    if (w.ValueKind != JsonValueKind.String)
                        continue;
                    var s = w.GetString() ?? "";
                    if (s.Length == 0)
                        continue;
                    pageWarnings.Add(s.Length > MaxWarningChars ? s[..MaxWarningChars] : s);
                }
            }

            // error pages and empty results are never successful recognitions — they are not
            // merged downstream; the invocation is marked partial so nothing is silently lost
            var blocks = ParseBlocks(root);
            if (method == "structure-ocr" && blocks.Count > 0 && pageText.Trim().Length == 0)
            {
                // structure pages carry text inside ordered blocks rather than at page level:
                // assemble reading-order text so the empty-page contract below evaluates real content
                var assembled = new StringBuilder();
                foreach (var block in blocks.OrderBy(b => b.Order))
                {
                    if (block.Text.Trim().Length == 0) continue;
                    if (assembled.Length > 0) assembled.Append('\n');
                    assembled.Append(block.Text);
                    if (assembled.Length >= MaxPageTextChars) break;
                }
                pageText = assembled.Length > MaxPageTextChars ? assembled.ToString(0, MaxPageTextChars) : assembled.ToString();
            }

            if (method == "error" || pageText.Trim().Length == 0)
            {
                workerReportedPartial = true;
                return;
            }

            outcomes[page] = new OcrPageOutcome(page, pageText, method, partial, pageWarnings, blocks);
        }
    }
    private const int MaxBlocksPerPage = 512;
    private const int MaxBlockTextChars = 16_000;
    private const int MaxTableRowsPerBlock = 256;
    private const int MaxTableRowCells = 64;

    private static List<OcrBlockOutcome> ParseBlocks(JsonElement root)
    {
        var blocks = new List<OcrBlockOutcome>();
        if (!root.TryGetProperty("blocks", out var blocksEl))
            return blocks;
        if (blocksEl.ValueKind != JsonValueKind.Array)
            throw new DocumentToolException("OCR worker output has malformed structure blocks.");
        foreach (var blockEl in blocksEl.EnumerateArray())
        {
            if (blocks.Count >= MaxBlocksPerPage)
                throw new DocumentToolException("OCR worker output exceeded the structure block budget.");
            if (blockEl.ValueKind != JsonValueKind.Object)
                throw new DocumentToolException("OCR worker output has malformed structure blocks.");

            var type = blockEl.TryGetProperty("Type", out var typeEl) && typeEl.ValueKind == JsonValueKind.String
                ? typeEl.GetString() ?? "" : "";
            if (type.Length == 0)
                type = blockEl.TryGetProperty("type", out var typeEl2) && typeEl2.ValueKind == JsonValueKind.String
                    ? typeEl2.GetString() ?? "" : "";
            var order = blockEl.TryGetProperty("Order", out var orderEl) && orderEl.ValueKind == JsonValueKind.Number
                ? orderEl.GetInt32() : 0;

            double Coord(string name)
            {
                if (!blockEl.TryGetProperty(name, out var el) || el.ValueKind != JsonValueKind.Number)
                    return 0;
                var v = el.GetDouble();
                if (double.IsNaN(v) || double.IsInfinity(v) || Math.Abs(v) > 1e7)
                    throw new DocumentToolException("OCR worker output has malformed block coordinates.");
                return v;
            }

            string BlockText(string name)
            {
                if (!blockEl.TryGetProperty(name, out var el) || el.ValueKind != JsonValueKind.String)
                    return "";
                var s = el.GetString() ?? "";
                return s.Length > MaxBlockTextChars ? s[..MaxBlockTextChars] : s;
            }

            var rows = new List<IReadOnlyList<string>>();
            if (blockEl.TryGetProperty("rows", out var rowsEl) && rowsEl.ValueKind == JsonValueKind.Array)
            {
                foreach (var rowEl in rowsEl.EnumerateArray())
                {
                    if (rows.Count >= MaxTableRowsPerBlock) break;
                    if (rowEl.ValueKind != JsonValueKind.Array)
                        throw new DocumentToolException("OCR worker output has malformed table rows.");
                    var cells = new List<string>();
                    foreach (var cellEl in rowEl.EnumerateArray())
                    {
                        if (cells.Count >= MaxTableRowCells) break;
                        cells.Add(cellEl.ValueKind == JsonValueKind.String ? cellEl.GetString() ?? "" : "");
                    }
                    rows.Add(cells);
                }
            }
            else if (blockEl.TryGetProperty("rows", out var rowsBad) && rowsBad.ValueKind != JsonValueKind.Null && rowsBad.ValueKind != JsonValueKind.Undefined)
            {
                throw new DocumentToolException("OCR worker output has malformed table rows.");
            }

            var confidence = blockEl.TryGetProperty("Confidence", out var confEl) && confEl.ValueKind == JsonValueKind.Number
                ? confEl.GetDouble() : 0;
            if (double.IsNaN(confidence) || double.IsInfinity(confidence))
                throw new DocumentToolException("OCR worker output has malformed block confidence.");

            blocks.Add(new OcrBlockOutcome(
                type, order,
                Coord("X"), Coord("Y"), Coord("Width"), Coord("Height"),
                BlockText("text"), BlockText("rawText"),
                confidence, rows));
        }
        return blocks;
    }

}
