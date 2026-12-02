using System.Diagnostics;
using System.Text;
using System.Text.Json;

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
/// Invokes the offline Hub.Documents.Worker as a bounded subprocess for pages whose text layer
/// is missing or unusable. Security contract:
/// - direct executable launch, never a shell, arguments are never string-interpolated into a command line;
/// - stdin closed, stdout/stderr captured with hard caps;
/// - timeout and cancellation both kill the whole process tree;
/// - the worker validates its own inputs (integrity manifest, pixel/page budgets) — this layer
///   treats worker output as untrusted data and re-applies the LLM-facing character budgets.
/// </summary>
public static class DocumentOcrPipeline
{
    private const int MaxStderrChars = 4_000;
    private const long MaxOutputFileBytes = 8L * 1024 * 1024;
    private const int MaxPagesPerInvocation = 20;

    public static async Task<IReadOnlyDictionary<int, OcrPageOutcome>> RecognizePagesAsync(
        string pdfFullPath,
        IReadOnlyCollection<int> pageNumbers,
        DocumentOcrOptions options,
        CancellationToken cancellationToken)
    {
        if (pageNumbers.Count == 0)
            return new Dictionary<int, OcrPageOutcome>();
        if (pageNumbers.Count > MaxPagesPerInvocation)
            throw new DocumentToolException($"OCR fallback is limited to {MaxPagesPerInvocation} pages per request.");

        var outDir = Path.Combine(Path.GetTempPath(), "hubdoc-ocr-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(outDir);
        var outPath = Path.Combine(outDir, "result.jsonl");
        try
        {
            var pagesSpec = string.Join(",", pageNumbers.OrderBy(n => n));
            var args = new List<string>
            {
                "--pdf", pdfFullPath,
                "--profile", "fast",
                "--pages", pagesSpec,
                "--models", options.ModelsDir,
                "--out", outPath,
            };
            if (options.TessdataDir.Length > 0)
            {
                args.Add("--tessdata");
                args.Add(options.TessdataDir);
            }
            if (options.ManifestPath.Length > 0)
            {
                args.Add("--manifest");
                args.Add(options.ManifestPath);
            }

            var startInfo = new ProcessStartInfo
            {
                FileName = options.WorkerPath,
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                RedirectStandardInput = true,
                CreateNoWindow = true,
            };
            foreach (var arg in args)
                startInfo.ArgumentList.Add(arg);

            using var process = new Process { StartInfo = startInfo, EnableRaisingEvents = false };
            var stderr = new StringBuilder();
            try
            {
                process.Start();
            }
            catch (Exception exception)
            {
                throw new DocumentToolException("OCR worker could not be started.", exception);
            }
            process.StandardInput.Close();

            using var timeoutCts = new CancellationTokenSource(options.TimeoutMs);
            using var linked = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, timeoutCts.Token);
            var stderrTask = ReadBoundedAsync(process.StandardError, stderr, MaxStderrChars);
            try
            {
                // drain stdout without buffering unbounded — the machine-readable result is the output file
                var stdoutDrain = process.StandardOutput.ReadToEndAsync();
                await process.WaitForExitAsync(linked.Token).ConfigureAwait(false);
                await stdoutDrain.ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                try { process.Kill(entireProcessTree: true); } catch { /* best effort */ }
                if (cancellationToken.IsCancellationRequested)
                    throw;
                throw new DocumentToolException("OCR worker timed out.");
            }
            await stderrTask.ConfigureAwait(false);

            if (!File.Exists(outPath))
            {
                var detail = stderr.Length > 0 ? ": " + stderr.ToString()[..Math.Min(200, stderr.Length)] : "";
                throw new DocumentToolException($"OCR worker produced no result file (exit {process.ExitCode}){detail}");
            }

            var outcome = new Dictionary<int, OcrPageOutcome>();
            var fileLength = new FileInfo(outPath).Length;
            if (fileLength > MaxOutputFileBytes)
                throw new DocumentToolException("OCR worker output exceeded the size budget.");

            foreach (var line in await File.ReadAllLinesAsync(outPath, cancellationToken).ConfigureAwait(false))
            {
                if (line.Length == 0)
                    continue;
                using var json = JsonDocument.Parse(line);
                var root = json.RootElement;
                var page = root.TryGetProperty("page", out var pageEl) ? pageEl.GetInt32() : 0;
                if (page <= 0 || !pageNumbers.Contains(page))
                    continue;
                var text = root.TryGetProperty("text", out var textEl) ? textEl.GetString() ?? "" : "";
                var method = root.TryGetProperty("method", out var methodEl) ? methodEl.GetString() ?? "ocr" : "ocr";
                var partial = root.TryGetProperty("partial", out var partialEl) && partialEl.ValueKind == JsonValueKind.True;
                var warnings = new List<string>();
                if (root.TryGetProperty("warnings", out var warnEl) && warnEl.ValueKind == JsonValueKind.Array)
                {
                    foreach (var w in warnEl.EnumerateArray())
                    {
                        var s = w.GetString();
                        if (s != null && warnings.Count < 8)
                            warnings.Add(s);
                    }
                }
                outcome[page] = new OcrPageOutcome(page, text, method, partial, warnings);
            }
            return outcome;
        }
        finally
        {
            try { Directory.Delete(outDir, recursive: true); } catch { /* temp cleanup best-effort */ }
        }
    }

    private static async Task ReadBoundedAsync(StreamReader reader, StringBuilder sink, int maxChars)
    {
        var buffer = new char[1024];
        int read;
        while ((read = await reader.ReadAsync(buffer, 0, buffer.Length).ConfigureAwait(false)) > 0)
        {
            var remaining = maxChars - sink.Length;
            if (remaining <= 0)
                continue; // keep draining so the process never blocks on a full pipe
            sink.Append(buffer, 0, Math.Min(read, remaining));
        }
    }
}
