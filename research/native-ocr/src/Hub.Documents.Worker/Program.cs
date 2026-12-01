using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using Hub.Documents.Ocr;
using Hub.Documents.Pdf;

namespace Hub.Documents.Worker;

// Isolated OCR/PDF worker process — designed for Hub.AgentIsolation IsolatedProcess
// launch with AgentIsolationLimits (memory/process/time) and no network access.
//
// Protocol: single-invocation batch mode.
//   hub-documents-worker --pdf <path> --models <dir> --out <jsonl> [--dpi 200] [--maxpages N]
//   hub-documents-worker --image <path> --models <dir> --out <jsonl>
//
// Output: one JSON object per line, page order preserved. All document text is
// untrusted data — never interpreted, never executed, only serialized.
// Exit codes: 0 ok, 2 bad args/input, 3 input limits exceeded, 4 processing failure.
internal static class Program
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web)
    {
        WriteIndented = false,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
    };

    public static int Main(string[] args)
    {
        try
        {
            if (args.Length == 0)
            {
                Console.Error.WriteLine("usage: --pdf <path> | --image <path>  plus --models <dir> --out <jsonl>");
                return 2;
            }

            var models = Required(args, "--models");
            var outPath = Required(args, "--out");
            var dpi = GetInt(args, "--dpi", 200);
            var maxPages = GetInt(args, "--maxpages", 500);
            var wordlists = GetArg(args, "--wordlists");

            if (wordlists.Length > 0 && Directory.Exists(wordlists) && LiteOcrEngine.RespacerInstance == null)
                LiteOcrEngine.RespacerInstance = new WordRespacer(wordlists);

            using var engine = new LiteOcrEngine(models, threads: 2, maxSide: 768);
            Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(outPath))!);

            var pdfPath = GetArg(args, "--pdf");
            var imagePath = GetArg(args, "--image");

            if (pdfPath.Length > 0) return RunPdf(pdfPath, engine, outPath, dpi, maxPages);
            if (imagePath.Length > 0) return RunImage(imagePath, engine, outPath);
            Console.Error.WriteLine("either --pdf or --image required");
            return 2;
        }
        catch (InvalidDataException ex)
        {
            Console.Error.WriteLine($"LIMITS: {ex.Message}");
            return 3;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"ERROR: {ex.GetType().Name}: {ex.Message}");
            return 4;
        }
    }

    private static int RunPdf(string pdfPath, LiteOcrEngine engine, string outPath, int dpi, int maxPages)
    {
        var pdfBytes = File.ReadAllBytes(pdfPath);
        var processor = new PdfDocumentProcessor(engine, new PdfPipelineOptions { Dpi = dpi, MaxPages = maxPages });
        var results = processor.Process(pdfBytes);

        using var output = new StreamWriter(outPath, false, new UTF8Encoding(false));
        foreach (var r in results)
        {
            output.WriteLine(JsonSerializer.Serialize(new
            {
                pdf = Path.GetFileName(pdfPath),
                page = r.Page,
                method = r.Method,
                nativeChars = r.NativeChars,
                nativeValidity = r.NativeValidity,
                imageCoverage = r.ImageCoverage,
                orientationDegrees = r.OrientationDegrees,
                skewDegrees = r.SkewDegrees,
                pageWidthPt = r.PageWidthPt,
                pageHeightPt = r.PageHeightPt,
                pageRotation = r.PageRotation,
                renderDpi = r.RenderDpi,
                lines = r.Lines,
                table = r.Table,
                warnings = r.Warnings,
                elapsedMs = r.ElapsedMs,
                chars = r.Text.Length,
                text = r.Text
            }, JsonOptions));
        }
        Console.WriteLine($"done: pages={results.Count}");
        return 0;
    }

    private static int RunImage(string imagePath, LiteOcrEngine engine, string outPath)
    {
        var lines = engine.Recognize(imagePath, out var transform);
        using var output = new StreamWriter(outPath, false, new UTF8Encoding(false));
        output.WriteLine(JsonSerializer.Serialize(new
        {
            image = Path.GetFileName(imagePath),
            orientationDegrees = transform.OrientationDegrees,
            skewDegrees = transform.SkewDegrees,
            lines = lines.Select(l => new { l.Text, l.X, l.Y, l.Width, l.Height }).ToArray(),
            table = TableExtractor.ExtractTable(lines),
            text = string.Join("\n", lines.Select(l => l.Text))
        }, JsonOptions));
        Console.WriteLine("done: 1 image");
        return 0;
    }

    private static string GetArg(string[] args, string name)
    {
        for (var i = 0; i < args.Length - 1; i++)
            if (string.Equals(args[i], name, StringComparison.OrdinalIgnoreCase)) return args[i + 1];
        return "";
    }

    private static int GetInt(string[] args, string name, int def)
    {
        var v = GetArg(args, name);
        return int.TryParse(v, out var p) ? p : def;
    }

    private static string Required(string[] args, string name)
    {
        var v = GetArg(args, name);
        if (v.Length == 0) throw new ArgumentException($"missing {name}");
        return v;
    }
}
