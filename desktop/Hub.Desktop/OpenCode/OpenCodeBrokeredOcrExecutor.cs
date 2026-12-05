using System.IO;
using System.Security.Cryptography;
using Hub.AgentIsolation;

namespace Hub.Desktop.OpenCode;

/// <summary>
/// Trusted broker-side OCR executor. This type runs outside every assistant AppContainer and is
/// the only component allowed to turn a fixed-shape brokered OCR request into a worker process.
/// The request carries input bytes and recognition parameters only; every path, model grant and
/// argv token below is broker-owned. The worker still runs in a fresh sibling AppContainer with
/// the original strict per-invocation isolation shape.
/// </summary>
internal sealed class OpenCodeBrokeredOcrExecutor
{
    private const int MaxConcurrentWorkersPerSessionUpperBound = 2;
    private const long JobMemoryLimitBytes = 2L * 1024 * 1024 * 1024;
    private static int MaxConcurrentWorkersPerSession =>
        Environment.ProcessorCount >= 6 ? MaxConcurrentWorkersPerSessionUpperBound : 1;

    private readonly string _workerPath;
    private readonly string _modelsDir;
    private readonly string _structureModelsDir;
    private readonly string _tessdataDir;
    private readonly string _tessdataBestDir;
    private readonly string _wordlistsDir;
    private readonly string _manifestPath;
    private readonly string _workerSha256;

    private OpenCodeBrokeredOcrExecutor(
        string workerPath,
        string modelsDir,
        string structureModelsDir,
        string tessdataDir,
        string tessdataBestDir,
        string wordlistsDir,
        string manifestPath,
        string workerSha256)
    {
        _workerPath = workerPath;
        _modelsDir = modelsDir;
        _structureModelsDir = structureModelsDir;
        _tessdataDir = tessdataDir;
        _tessdataBestDir = tessdataBestDir;
        _wordlistsDir = wordlistsDir;
        _manifestPath = manifestPath;
        _workerSha256 = workerSha256;
    }

    public static OpenCodeBrokeredOcrExecutor? TryCreate(string ocrRoot, string? workerSha256)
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

        return new OpenCodeBrokeredOcrExecutor(worker, models, structure, tessdata, tessdataBest,
            Directory.Exists(wordlists) ? wordlists : "", manifest, workerSha256);
    }

    public async Task<BrokeredOcrPipeExecution> ExecuteAsync(
        BrokeredOcrRequest request,
        byte[] inputBytes,
        CancellationToken cancellationToken)
    {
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
        try
        {
            workerSlotLease = WorkerSlotLease.Acquire(MaxConcurrentWorkersPerSession, lifecycle.Token);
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

            var manifestCopy = Path.Combine(invocationDir, "manifest.json");
            File.Copy(_manifestPath, manifestCopy, overwrite: true);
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
                    ActiveProcessLimit = 8,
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

            try { await stdoutDrain.ConfigureAwait(false); }
            catch (OperationCanceledException) { }

            var exitCode = process.ExitCode;
            if (exitCode is not (0 or 5))
                throw new BrokeredOcrException("worker-exit-contract", "The OCR worker violated its fixed exit-code contract.");

            foreach (var grant in grants)
            {
                grant.Dispose();
                if (!grant.VerifyRevoked())
                    throw new BrokeredOcrException("grant-revocation-failed", "OCR isolation cleanup failed.");
            }
            grants.Clear();

            if (!File.Exists(outPath) || (File.GetAttributes(outPath) & FileAttributes.ReparsePoint) != 0)
                throw new BrokeredOcrException("output-missing", "The OCR worker produced no regular bounded result file.");
            var outputInfo = new FileInfo(outPath);
            if (outputInfo.Length == 0 || outputInfo.Length > BrokeredOcrWire.MaxOutputBytes)
                throw new BrokeredOcrException("output-invalid", "The OCR worker output is empty or exceeds the fixed budget.");
            var output = await File.ReadAllBytesAsync(outPath, lifecycle.Token).ConfigureAwait(false);
            return new BrokeredOcrPipeExecution(output, exitCode);
        }
        catch (OperationCanceledException)
        {
            throw;
        }
        catch (BrokeredOcrException)
        {
            throw;
        }
        catch (Exception)
        {
            throw new BrokeredOcrException("worker-invocation-failed", "The brokered OCR worker invocation failed.");
        }
        finally
        {
            if (process is not null && !process.HasExited)
                TerminateQuietly(process);
            process?.Dispose();
            pipes?.Dispose();
            foreach (var grant in grants)
                grant.Dispose();
            if (invocationDir is not null)
            {
                try { Directory.Delete(invocationDir, recursive: true); } catch { }
            }
            container?.Dispose();
            workerSlotLease?.Dispose();
        }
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
                            owned = slots[i];
                        }
                    }
                    if (owned is null)
                        Thread.Sleep(100);
                }
                if (owned is not null)
                {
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
