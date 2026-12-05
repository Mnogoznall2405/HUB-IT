using System.Diagnostics;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using RapidOCRSharpOnnx;
using RapidOCRSharpOnnx.Configurations;
using RapidOCRSharpOnnx.Providers;
using RapidOCRSharpOnnx.Utils;

namespace HubRapidOcrBench;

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
            Console.WriteLine("run --corpus <dir> --models <dir> --out <results.jsonl> [--limit N] [--split dev|holdout|all] [--save-annotated 0|1]");
            return 0;
        }

        try
        {
            if (args[0] != "run") throw new ArgumentException($"Unknown command: {args[0]}");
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
        var split = GetArg(args, "--split", "all");
        var saveAnnotated = GetArg(args, "--save-annotated", "0") == "1";
        var items = LoadCorpus(corpus, split, limit);
        Directory.CreateDirectory(Path.GetDirectoryName(outPath)!);

        var detPath = Path.Combine(models, "PP-OCRv5_mobile_det.onnx");
        var recPath = Path.Combine(models, "cyrillic_PP-OCRv5_mobile_rec.onnx");
        var clsPath = Path.Combine(models, "PP-LCNet_x0_25_textline_ori.onnx");
        foreach (var path in new[] { detPath, recPath, clsPath })
        {
            if (!File.Exists(path)) throw new FileNotFoundException("Model file missing", path);
        }

        var initSw = Stopwatch.StartNew();
        var config = new OcrConfig(detPath, recPath, LangRec.CYRILLIC, OCRVersion.PPOCRV5, clsPath)
        {
            ReturnWordBox = false,
            ReturnSingleCharBox = false
        };
        using var ocr = new RapidOCRSharp(new ExecutionProviderCPU(config));
        initSw.Stop();
        Console.WriteLine($"rapidocr init ms={initSw.ElapsedMilliseconds}");

        await using var output = new StreamWriter(outPath, false, new UTF8Encoding(false));
        var annotatedPath = Path.Combine(Path.GetDirectoryName(outPath)!, "rapidocr-annotated.png");
        var index = 0;
        long peakRss = Environment.WorkingSet;
        foreach (var item in items)
        {
            index++;
            var imagePath = Path.Combine(corpus, item.Image.Replace('/', Path.DirectorySeparatorChar));
            var result = new OcrResultRecord
            {
                Engine = "rapidocrsharponnx-1.4.0-ppocrv5-cyrillic-cpu",
                ImageId = item.Id,
                Image = item.Image,
                StartedAtUtc = DateTimeOffset.UtcNow
            };
            var sw = Stopwatch.StartNew();
            try
            {
                var ocrResult = ocr.RecognizeText(imagePath, saveAnnotated ? annotatedPath : "");
                result.Text = ocrResult.TextBlocks ?? "";
                result.Lines = ExtractLines(ocrResult);
                result.ExitCode = 0;
                peakRss = Math.Max(peakRss, Environment.WorkingSet);
                result.PeakRssBytes = peakRss;
                result.CpuMs = Process.GetCurrentProcess().TotalProcessorTime.TotalMilliseconds;
            }
            catch (Exception ex)
            {
                result.Error = ex.Message;
                result.ExitCode = -1;
            }
            sw.Stop();
            result.ElapsedMs = sw.Elapsed.TotalMilliseconds;
            result.CompletedAtUtc = DateTimeOffset.UtcNow;
            await output.WriteLineAsync(JsonSerializer.Serialize(result, JsonOptions));
            if (index % 5 == 0) Console.WriteLine($"rapidocr {index}/{items.Count}");
        }
        Console.WriteLine($"rapidocr done: pages={items.Count}, out={outPath}");
        return 0;
    }

    private static List<OcrLineRecord> ExtractLines(OcrResult ocrResult)
    {
        var lines = new List<OcrLineRecord>();
        try
        {
            var detItems = ocrResult.DetResult?.Data?.DetItems;
            var recItems = ocrResult.RecResult?.Data;
            if (detItems == null || recItems == null) return lines;
            var count = Math.Min(detItems.Length, recItems.Length);
            for (var i = 0; i < count; i++)
            {
                var box = detItems[i].Box;
                if (box == null || box.Length == 0) continue;
                var minX = box.Min(p => p.X);
                var minY = box.Min(p => p.Y);
                var maxX = box.Max(p => p.X);
                var maxY = box.Max(p => p.Y);
                lines.Add(new OcrLineRecord
                {
                    Text = recItems[i].Label ?? "",
                    Confidence = recItems[i].Score,
                    X = minX,
                    Y = minY,
                    Width = maxX - minX,
                    Height = maxY - minY
                });
            }
        }
        catch
        {
            // Coordinate extraction is diagnostic-only; OCR text remains the benchmark contract.
        }
        return lines;
    }

    private static string GetArg(string[] args, string name, string defaultValue = "")
    {
        for (var i = 1; i < args.Length - 1; i++)
        {
            if (string.Equals(args[i], name, StringComparison.OrdinalIgnoreCase))
                return args[i + 1];
        }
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

    private static List<CorpusItem> LoadCorpus(string corpusDir, string split, int limit)
    {
        var manifest = Path.Combine(corpusDir, "manifest.jsonl");
        if (!File.Exists(manifest)) throw new FileNotFoundException("manifest.jsonl not found", manifest);
        var items = new List<CorpusItem>();
        foreach (var line in File.ReadLines(manifest))
        {
            if (string.IsNullOrWhiteSpace(line)) continue;
            var item = JsonSerializer.Deserialize<CorpusItem>(line, JsonOptions);
            if (item == null) continue;
            if (!string.Equals(split, "all", StringComparison.OrdinalIgnoreCase) &&
                !string.Equals(item.Split, split, StringComparison.OrdinalIgnoreCase)) continue;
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

    private sealed class OcrResultRecord
    {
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

    private sealed class OcrLineRecord
    {
        public string Text { get; set; } = "";
        public float X { get; set; }
        public float Y { get; set; }
        public float Width { get; set; }
        public float Height { get; set; }
        public double? Confidence { get; set; }
    }
}
