using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using Microsoft.ML.OnnxRuntime;
using Microsoft.ML.OnnxRuntime.Tensors;
using Hub.Documents.Ocr;

namespace LiteOnnxBench;

// Thin ONNX adapter for PP-OCRv5 mobile det + cyrillic rec.
// No OpenCV/Emgu: decode via GDI+ (in-box on Windows), manual bilinear resize,
// connected-components DB-lite postprocess, greedy CTC decode.
internal static class Program
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web)
    {
        WriteIndented = false,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
    };

    public static async Task<int> Main(string[] args)
    {
        if (args.Length == 0 || args[0] is "-h" or "--help")
        {
            Console.WriteLine("run --corpus <dir> --models <dir> --out <results.jsonl> [--limit N] [--threads 4] [--maxside 960]");
            return 0;
        }
        try
        {
            return await RunAsync(args);
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"ERROR: {ex.GetType().Name}: {ex.Message}");
            return 2;
        }
    }

    private static async Task<int> RunAsync(string[] args)
    {
        var corpus = Path.GetFullPath(Required(args, "--corpus"));
        var models = Path.GetFullPath(Required(args, "--models"));
        var outPath = Path.GetFullPath(Required(args, "--out"));
        var limit = GetIntArg(args, "--limit", 0);
        var threads = GetIntArg(args, "--threads", 4);
        var maxSide = GetIntArg(args, "--maxside", 768);
        var items = LoadCorpus(corpus, limit);
        Directory.CreateDirectory(Path.GetDirectoryName(outPath)!);

        var initSw = Stopwatch.StartNew();
        using var engine = new LiteOcrEngine(models, threads, maxSide);
        initSw.Stop();
        Console.WriteLine($"liteonnx init ms={initSw.ElapsedMilliseconds}; threads={threads}");

        await using var output = new StreamWriter(outPath, false, new UTF8Encoding(false));
        var index = 0;
        long peakRss = Environment.WorkingSet;
        foreach (var item in items)
        {
            index++;
            var imagePath = Path.Combine(corpus, item.Image.Replace('/', Path.DirectorySeparatorChar));
            var result = new OcrResultRecord
            {
                Engine = $"liteonnx-ppocrv5-mobile-cyrillic-t{threads}-ms{maxSide}",
                ImageId = item.Id,
                Image = item.Image,
                StartedAtUtc = DateTimeOffset.UtcNow
            };
            var sw = Stopwatch.StartNew();
            var cpuBefore = Process.GetCurrentProcess().TotalProcessorTime.TotalMilliseconds;
            try
            {
                var ocr = engine.Recognize(imagePath);
                result.Text = AssembleRows(ocr);
                result.Lines = ocr;
                var table = Hub.Documents.Ocr.TableExtractor.ExtractTable(ocr);
                if (table != null) result.Table = table;
                result.ExitCode = 0;
                peakRss = Math.Max(peakRss, Environment.WorkingSet);
                result.PeakRssBytes = peakRss;
                result.CpuMs = Process.GetCurrentProcess().TotalProcessorTime.TotalMilliseconds - cpuBefore;
            }
            catch (Exception ex)
            {
                result.Error = ex.ToString().Substring(0, Math.Min(600, ex.ToString().Length));
                result.ExitCode = -1;
            }
            sw.Stop();
            result.ElapsedMs = sw.Elapsed.TotalMilliseconds;
            result.CompletedAtUtc = DateTimeOffset.UtcNow;
            await output.WriteLineAsync(JsonSerializer.Serialize(result, JsonOptions));
            // batch-worker memory hygiene: OCR pages allocate tens of MB transients into LOH;
            // without a full compacting GC the runtime retains committed segments (measured
            // peak 2.8 GB over 100 sequential pages). Per-page cost ~10-30ms vs ~650ms/page.
            // Controlled by OCR_PAGE_GC=1 — sequential batch workers should enable it.
            if (Environment.GetEnvironmentVariable("OCR_PAGE_GC") != "0")
            {
                GC.Collect(2, GCCollectionMode.Aggressive, blocking: true, compacting: true);
                GC.WaitForPendingFinalizers();
            }
            if (index % 5 == 0) Console.WriteLine($"liteonnx {index}/{items.Count} managedMB={GC.GetTotalMemory(false) / 1048576}");
        }
        Console.WriteLine($"liteonnx done: pages={items.Count}, out={outPath}");
        return 0;
    }

    private static string GetArg(string[] args, string name, string defaultValue = "")
    {
        for (var i = 1; i < args.Length - 1; i++)
            if (string.Equals(args[i], name, StringComparison.OrdinalIgnoreCase)) return args[i + 1];
        return defaultValue;
    }

    private static int GetIntArg(string[] args, string name, int defaultValue)
    {
        var value = GetArg(args, name);
        return int.TryParse(value, out var parsed) ? parsed : defaultValue;
    }

    private static string Required(string[] args, string name)
    {
        var value = GetArg(args, name);
        if (string.IsNullOrWhiteSpace(value)) throw new ArgumentException($"Missing required argument {name}");
        return value;
    }

    private static List<CorpusItem> LoadCorpus(string corpusDir, int limit)
    {
        var manifest = Path.Combine(corpusDir, "manifest.jsonl");
        var items = new List<CorpusItem>();
        foreach (var line in File.ReadLines(manifest))
        {
            if (string.IsNullOrWhiteSpace(line)) continue;
            var item = JsonSerializer.Deserialize<CorpusItem>(line, JsonOptions);
            if (item == null) continue;
            items.Add(item);
            if (limit > 0 && items.Count >= limit) break;
        }
        return items;
    }

    private sealed class CorpusItem
    {
        public string Id { get; set; } = "";
        public string Split { get; set; } = "";
        public string Image { get; set; } = "";
    }

    // Join boxes sharing a visual row with spaces instead of newlines — preserves
    // table rows and multi-box text lines. Lines arrive in reading order.
    internal static string AssembleRows(List<OcrLineRecord> lines)
    {
        var sb = new StringBuilder();
        float rowY = float.MinValue, rowH = 0;
        bool first = true;
        foreach (var l in lines)
        {
            float cy = l.Y + l.Height / 2f;
            bool sameRow = !first && Math.Abs(cy - rowY) <= Math.Max(rowH, l.Height) * 0.55f;
            if (sameRow) sb.Append(' ');
            else
            {
                if (!first) sb.Append('\n');
                rowY = cy; rowH = l.Height;
            }
            sb.Append(l.Text);
            rowH = Math.Max(rowH, l.Height);
            first = false;
        }
        return sb.ToString();
    }


    private sealed class OcrResultRecord
    {
        public Hub.Documents.Ocr.TableGrid? Table { get; set; }
        public string Engine { get; set; } = "";
        public string ImageId { get; set; } = "";
        public string Image { get; set; } = "";
        public DateTimeOffset StartedAtUtc { get; set; }
        public DateTimeOffset CompletedAtUtc { get; set; }
        public double ElapsedMs { get; set; }
        public double CpuMs { get; set; }
        public long PeakRssBytes { get; set; }
        public int ExitCode { get; set; }
        public string Error { get; set; } = "";
        public string Text { get; set; } = "";
        public List<OcrLineRecord> Lines { get; set; } = new();
    }
}
