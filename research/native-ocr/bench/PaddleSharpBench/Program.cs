using System.Diagnostics;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using OpenCvSharp;
using Sdcb.PaddleInference;
using Sdcb.PaddleOCR;
using Sdcb.PaddleOCR.Models.Local;

namespace HubPaddleSharpBench;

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
            Console.WriteLine("run --corpus <dir> --out <results.jsonl> [--limit N] [--split dev|holdout|all] [--threads 4] [--rotate 1|0] [--cls180 1|0]");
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
        var outPath = Path.GetFullPath(Required(args, "--out"));
        var limit = GetIntArg(args, "--limit", 0);
        var threads = GetIntArg(args, "--threads", 4);
        var rotate = GetArg(args, "--rotate", "1") == "1";
        var cls180 = GetArg(args, "--cls180", "0") == "1";
        var split = GetArg(args, "--split", "all");
        var modelSet = GetArg(args, "--modelset", "cyrillic");
        var items = LoadCorpus(corpus, split, limit);
        Directory.CreateDirectory(Path.GetDirectoryName(outPath)!);

        var initSw = Stopwatch.StartNew();
        using var ocr = new PaddleOcrAll(modelSet.Equals("eastslavic", StringComparison.OrdinalIgnoreCase) ? LocalFullModels.EastSlavicV5 : LocalFullModels.CyrillicV5, PaddleDevice.Mkldnn(cpuMathThreadCount: threads))
        {
            AllowRotateDetection = rotate,
            Enable180Classification = cls180
        };
        initSw.Stop();
        Console.WriteLine($"paddlesharp init ms={initSw.ElapsedMilliseconds}; threads={threads}; rotate={rotate}; cls180={cls180}");

        await using var output = new StreamWriter(outPath, false, new UTF8Encoding(false));
        var index = 0;
        long peakRss = Environment.WorkingSet;
        foreach (var item in items)
        {
            index++;
            var imagePath = Path.Combine(corpus, item.Image.Replace('/', Path.DirectorySeparatorChar));
            var result = new OcrResultRecord
            {
                Engine = $"paddlesharp-3.3.1-{modelSet}v5-mkldnn-t{threads}-rot{(rotate ? 1 : 0)}-cls{(cls180 ? 1 : 0)}",
                ImageId = item.Id,
                Image = item.Image,
                StartedAtUtc = DateTimeOffset.UtcNow
            };
            var sw = Stopwatch.StartNew();
            var cpuBefore = Process.GetCurrentProcess().TotalProcessorTime.TotalMilliseconds;
            try
            {
                using Mat src = Cv2.ImRead(imagePath, ImreadModes.Color);
                if (src.Empty()) throw new InvalidOperationException("image decode returned empty Mat");
                PaddleOcrResult ocrResult = ocr.Run(src);
                result.Text = ocrResult.Text ?? "";
                result.Lines = ocrResult.Regions.Select(region =>
                {
                    var box = region.Rect.BoundingRect();
                    return new OcrLineRecord
                    {
                        Text = region.Text ?? "",
                        Confidence = float.IsFinite(region.Score) ? region.Score : null,
                        X = box.X,
                        Y = box.Y,
                        Width = box.Width,
                        Height = box.Height
                    };
                }).ToList();
                result.ExitCode = 0;
                peakRss = Math.Max(peakRss, Environment.WorkingSet);
                result.PeakRssBytes = peakRss;
                result.CpuMs = Process.GetCurrentProcess().TotalProcessorTime.TotalMilliseconds - cpuBefore;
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
            if (index % 5 == 0) Console.WriteLine($"paddlesharp {index}/{items.Count}");
        }
        Console.WriteLine($"paddlesharp done: pages={items.Count}, out={outPath}");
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






