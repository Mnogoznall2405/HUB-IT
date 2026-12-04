using System.Diagnostics;
using System.Text.Json;
using TesseractOCR;
using TesseractOCR.Enums;

// TesseractBench — harness producing results in the SAME jsonl shape as the liteonnx runner,
// so the fixed OcrBench scorer evaluates all engines identically.
// usage: TesseractBench --images <dir> --tessdata <dir> --out <results.jsonl> [--langs rus+eng] [--limit N]
var args1 = args;
string GetArg(string name, string def = "")
{
    for (var i = 0; i < args1.Length - 1; i++)
        if (string.Equals(args1[i], name, StringComparison.OrdinalIgnoreCase)) return args1[i + 1];
    return def;
}

var imagesDir = GetArg("--images");
var tessdata = GetArg("--tessdata");
var outPath = GetArg("--out");
var langs = GetArg("--langs", "rus+eng");
var limit = int.TryParse(GetArg("--limit", "0"), out var lim) ? lim : 0;
if (imagesDir.Length == 0 || tessdata.Length == 0 || outPath.Length == 0)
{
    Console.Error.WriteLine("usage: --images <dir> --tessdata <dir> --out <jsonl> [--langs rus+eng] [--limit N]");
    return 2;
}

var jsonOptions = new JsonSerializerOptions { WriteIndented = false };
var files = Directory.GetFiles(imagesDir, "*.png").OrderBy(f => f, StringComparer.Ordinal).ToList();
if (limit > 0) files = files.Take(limit).ToList();
Console.WriteLine($"tesseract bench: {files.Count} images, langs={langs}");

using var output = new StreamWriter(outPath, false, new System.Text.UTF8Encoding(false));
using var engine = new Engine(tessdata, langs, EngineMode.Default);

foreach (var file in files)
{
    var id = Path.GetFileNameWithoutExtension(file);
    var sw = Stopwatch.StartNew();
    var peakBefore = Environment.WorkingSet;
    string text = "";
    var lines = new List<object>();
    var words = new List<object>();
    var error = "";
    float meanConf = 0;
    try
    {
        using var image = TesseractOCR.Pix.Image.LoadFromFile(file);
        using var page = engine.Process(image);
        text = page.Text?.Trim() ?? "";
        meanConf = page.MeanConfidence;
        // structural output via TSV (word-level positions+confidence) — the mandated evaluation target
        var tsv = page.TsvText ?? "";
        foreach (var row in tsv.Split('\n'))
        {
            var cols = row.Split('\t');
            // tsv: level page block par line word left top width height conf text
            if (cols.Length == 12 && cols[0] == "5" && !string.IsNullOrWhiteSpace(cols[11]))
            {
                words.Add(new
                {
                    text = cols[11].Trim(),
                    x = int.Parse(cols[6]),
                    y = int.Parse(cols[7]),
                    w = int.Parse(cols[8]),
                    h = int.Parse(cols[9]),
                    conf = float.Parse(cols[10], System.Globalization.CultureInfo.InvariantCulture),
                    block = int.Parse(cols[2]),
                    line = int.Parse(cols[4])
                });
            }
        }
        // group words into line objects matching the liteonnx OcrLineResult shape the scorer expects
        var wordList = words.Cast<dynamic>().Select(w => new
        {
            text = (string)w.text,
            x = (double)w.x,
            y = (double)w.y,
            w = (double)w.w,
            h = (double)w.h,
            conf = (double)w.conf,
            block = (int)w.block,
            line = (int)w.line
        }).ToList();
        foreach (var grp in wordList.GroupBy(w => (w.block, w.line)).OrderBy(g => g.Min(w => w.y)))
        {
            var ordered = grp.OrderBy(w => w.x).ToList();
            var x1 = ordered.Min(w => w.x);
            var y1 = ordered.Min(w => w.y);
            var x2 = ordered.Max(w => w.x + w.w);
            var y2 = ordered.Max(w => w.y + w.h);
            lines.Add(new
            {
                text = string.Join(' ', ordered.Select(w => w.text)),
                rawText = string.Join("", ordered.Select(w => w.text)),
                x = x1,
                y = y1,
                width = x2 - x1,
                height = y2 - y1,
                confidence = ordered.Average(w => w.conf) / 100.0
            });
        }
    }
    catch (Exception ex)
    {
        error = ex.GetType().Name + ": " + ex.Message.Split('\n')[0];
    }
    sw.Stop();
    var record = new
    {
        engine = $"tesseract-{langs.Replace("+", "-")}",
        imageId = id,
        image = "images/" + id + ".png",
        text,
        lines,
        words,
        meanConfidence = meanConf,
        elapsedMs = sw.Elapsed.TotalMilliseconds,
        peakRssBytes = Environment.WorkingSet,
        error,
        exitCode = error.Length == 0 ? 0 : 1,
        startedAtUtc = DateTimeOffset.UtcNow - sw.Elapsed,
        completedAtUtc = DateTimeOffset.UtcNow,
        cpuMs = 0.0
    };
    output.WriteLine(JsonSerializer.Serialize(record, jsonOptions));
    if (files.IndexOf(file) % 10 == 9) Console.WriteLine($"  {files.IndexOf(file) + 1}/{files.Count}");
}
Console.WriteLine("done");
return 0;
