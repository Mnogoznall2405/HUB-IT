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
    IReadOnlyList<string> Warnings);

/// <summary>
/// Aggregate outcome of one isolated worker invocation. Pages absent from <see cref="Pages"/>
/// were not recognized — error pages, empty results and unrequested output never count as success.
/// </summary>
public sealed record OcrInvocationResult(
    IReadOnlyDictionary<int, OcrPageOutcome> Pages,
    bool WorkerReportedPartial,
    IReadOnlyList<string> Warnings);

/// <summary>
/// Invokes the offline Hub.Documents.Worker inside a per-invocation AppContainer through the
/// existing Hub.AgentIsolation primitives. Security contract:
/// - the worker never runs outside an AppContainer; if isolation cannot be established the
///   invocation fails closed — there is no plain-subprocess fallback;
/// - the container is created with no capabilities (no network), the runtime is a sealed
///   read-execute copy, models are additive read-only grants revoked after use;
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

        // the input document travels as a hash-verified private copy inside the container
        // workspace: even if the original workspace file is swapped after verification, the
        // worker reads exactly the bytes the host validated
        var inputBytes = await File.ReadAllBytesAsync(pdfFullPath, cancellationToken).ConfigureAwait(false);
        var actualHash = Convert.ToHexString(SHA256.HashData(inputBytes)).ToLowerInvariant();
        if (!string.Equals(actualHash, expectedSha256, StringComparison.OrdinalIgnoreCase))
            throw new DocumentToolException("Document changed between verification and OCR processing.");

        AppContainerSession? container = null;
        IsolatedProcessPipeSet? pipes = null;
        IsolatedProcess? process = null;
        var grants = new List<AppContainerReadOnlyGrant>();
        string? invocationDir = null;
        try
        {
            container = AppContainerSession.Create();
            invocationDir = Path.Combine(container.WorkspacePath, "ocr-inv");
            Directory.CreateDirectory(invocationDir);
            var inputPath = Path.Combine(invocationDir, "input.pdf");
            await File.WriteAllBytesAsync(inputPath, inputBytes, cancellationToken).ConfigureAwait(false);
            var outPath = Path.Combine(invocationDir, "result.jsonl");

            var workerDir = Path.GetDirectoryName(Path.GetFullPath(options.WorkerPath))
                ?? throw new DocumentToolException("OCR worker path has no parent directory.");
            var runtime = container.SealRuntimeCopyReadExecute(workerDir);
            var workerExeName = Path.GetFileName(options.WorkerPath);

            foreach (var grantDir in GrantDirectories(options))
                grants.Add(AppContainerReadOnlyGrant.Grant(container, grantDir));

            // the manifest is small and security-critical: hand the worker a private copy
            // inside the workspace rather than granting the original location
            var manifestCopy = Path.Combine(invocationDir, "manifest.json");
            File.Copy(options.ManifestPath, manifestCopy, overwrite: true);

            var environment = container.CreateBaseEnvironment().ToDictionary(x => x.Key, x => x.Value, StringComparer.OrdinalIgnoreCase);
            environment["HOME"] = container.WorkspacePath;
            environment["USERPROFILE"] = container.WorkspacePath;
            environment["DOTNET_CLI_TELEMETRY_OPTOUT"] = "1";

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
            args.Add("--manifest");
            args.Add(manifestCopy);

            pipes = new IsolatedProcessPipeSet();
            process = IsolatedProcess.Start(new IsolatedProcessLaunchOptions
            {
                Executable = runtime.GetExecutable(workerExeName),
                Arguments = args,
                WorkingDirectory = invocationDir,
                EnvironmentVariables = environment,
                Limits = new AgentIsolationLimits
                {
                    ActiveProcessLimit = 8,
                    ProcessMemoryLimitBytes = JobMemoryLimitBytes,
                    JobMemoryLimitBytes = JobMemoryLimitBytes,
                    PerProcessUserTimeLimit = TimeSpan.FromMilliseconds(options.TimeoutMs + 30_000),
                    PerJobUserTimeLimit = TimeSpan.FromMilliseconds(options.TimeoutMs + 30_000),
                },
                AppContainer = container,
                StandardPipes = pipes,
                AppContainerMode = AppContainerIsolationMode.Standard,
            });

            // stdin is never used by the worker — close the input side immediately
            pipes.InputWriter.Dispose();

            using var timeoutCts = new CancellationTokenSource(options.TimeoutMs);
            using var linked = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, timeoutCts.Token);
            var stdoutDrain = DrainWithoutRetentionAsync(pipes.OutputReader, linked.Token);

            bool exited;
            try
            {
                exited = await process.WaitForExitAsync(TimeSpan.FromMilliseconds(options.TimeoutMs), linked.Token).ConfigureAwait(false);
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

            try { await stdoutDrain.ConfigureAwait(false); }
            catch (OperationCanceledException) { /* drain racing the deadline — output already bounded by job kill */ }

            var stderrForDiagnostics = pipes.GetErrorOutput() ?? "";
            var debugDir = Environment.GetEnvironmentVariable("HUB_OCR_DEBUG_DIR");
            if (!string.IsNullOrEmpty(debugDir) && stderrForDiagnostics.Length > 0)
            {
                try
                {
                    Directory.CreateDirectory(debugDir);
                    File.WriteAllText(
                        Path.Combine(debugDir, "ocr-worker-stderr-" + DateTimeOffset.UtcNow.ToString("HHmmss") + ".log"),
                        stderrForDiagnostics[..Math.Min(4000, stderrForDiagnostics.Length)]);
                }
                catch { /* diagnostics must never break the pipeline */ }
            }

            if (!File.Exists(outPath))
            {
                // stderr travels only inside the inner exception for host-side diagnostics —
                // the LLM-facing outer message stays generic and path-free
                var stderrTail = pipes.GetErrorOutput() is { Length: > 0 } err ? err[..Math.Min(600, err.Length)] : "(empty)";
                throw new DocumentToolException("OCR worker produced no result file.", new InvalidOperationException("worker stderr tail: " + stderrTail));
            }

            if (!string.IsNullOrEmpty(debugDir) && File.Exists(outPath))
            {
                try
                {
                    Directory.CreateDirectory(debugDir!);
                    File.Copy(outPath, Path.Combine(debugDir!, "ocr-worker-out-" + DateTimeOffset.UtcNow.ToString("HHmmss") + ".jsonl"), overwrite: true);
                }
                catch { }
            }

            return await ParseOutputAsync(outPath, pageNumbers, cancellationToken).ConfigureAwait(false);
        }
        catch (Exception exception) when (exception is not DocumentToolException and not OperationCanceledException)
        {
            // internal detail (container names, paths, stderr) must not reach the model context —
            // the caller-facing failure is deliberately generic
            throw new DocumentToolException("OCR worker invocation failed.", exception);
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
                try { Directory.Delete(invocationDir, recursive: true); } catch { /* best effort */ }
            }
            container?.Dispose();
        }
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
    }

    private static void TerminateQuietly(IsolatedProcess process)
    {
        try { process.Terminate(); } catch { /* best effort */ }
    }

    private static async Task DrainWithoutRetentionAsync(Stream stream, CancellationToken cancellationToken)
    {
        var buffer = new byte[4096];
        try
        {
            while (await stream.ReadAsync(buffer, cancellationToken).ConfigureAwait(false) > 0)
            {
                // progress output is deliberately discarded — it must never reach the model context
            }
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            // pipe closed underneath the reader as the process died — not a cancellation of the operation
        }
    }

    private static async Task<OcrInvocationResult> ParseOutputAsync(
        string outPath,
        IReadOnlyCollection<int> requestedPages,
        CancellationToken cancellationToken)
    {
        var outcomes = new Dictionary<int, OcrPageOutcome>();
        var aggregateWarnings = new List<string>();
        var workerReportedPartial = false;
        var rejected = 0;

        await using var stream = new FileStream(outPath, FileMode.Open, FileAccess.Read, FileShare.Read);
        using var reader = new StreamReader(stream, Encoding.UTF8);
        long bytesSeen = 0;
        string? line;
        while ((line = await reader.ReadLineAsync(cancellationToken).ConfigureAwait(false)) is not null)
        {
            cancellationToken.ThrowIfCancellationRequested();
            bytesSeen += line.Length + 2;
            if (bytesSeen > MaxOutputFileBytes)
                throw new DocumentToolException("OCR worker output exceeded the size budget.");
            if (line.Length == 0)
                continue;

            JsonDocument json;
            try
            {
                json = JsonDocument.Parse(line);
            }
            catch (JsonException)
            {
                rejected++;
                continue;
            }

            using (json)
            {
                var root = json.RootElement;
                if (root.ValueKind != JsonValueKind.Object)
                {
                    rejected++;
                    continue;
                }

                if (!root.TryGetProperty("page", out var pageEl) || pageEl.ValueKind != JsonValueKind.Number || !pageEl.TryGetInt32(out var page) || page <= 0)
                {
                    rejected++;
                    continue;
                }

                if (!requestedPages.Contains(page) || outcomes.ContainsKey(page))
                {
                    // out-of-request or duplicated page: the worker contract is broken — reject strictly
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

                var text = "";
                if (root.TryGetProperty("text", out var textEl))
                {
                    if (textEl.ValueKind != JsonValueKind.String)
                        throw new DocumentToolException("OCR worker output has malformed text entries.");
                    text = textEl.GetString() ?? "";
                }

                if (text.Length > MaxPageTextChars)
                    text = text[..MaxPageTextChars];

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
                if (method == "error" || text.Trim().Length == 0)
                {
                    workerReportedPartial = true;
                    continue;
                }

                outcomes[page] = new OcrPageOutcome(page, text, method, partial, pageWarnings);
            }
        }

        if (rejected > 0)
            aggregateWarnings.Add($"ocr_output_rejected_lines: {rejected}");
        if (outcomes.Count < requestedPages.Count)
            workerReportedPartial = true;

        return new OcrInvocationResult(outcomes, workerReportedPartial, aggregateWarnings);
    }
}
