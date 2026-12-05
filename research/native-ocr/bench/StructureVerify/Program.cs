using System.Diagnostics;
using System.Drawing;
using System.Text.Json;
using Hub.Documents.Ocr;
using Hub.Documents.Structure;

// verifies Hub.Documents.Structure end-to-end: runs analyzer on table images,
// emits corrected cell matrices as jsonl for metric evaluation.
// when a 4th arg "cells" is passed, wires LiteOcrEngine as the cell re-recognition
// engine (P2 hybrid measurement)
var imagesDir = args[0];
var modelsDir = args[1];
var outPath = args[2];
var useCells = args.Length > 3 && args[3] == "cells";

LiteOcrEngine? cellEngine = null;
if (useCells)
    cellEngine = new LiteOcrEngine(modelsDir, threads: 2, maxSide: 1650);

using var analyzer = new DocumentStructureAnalyzer(modelsDir)
{
    CellRecognizer = useCells
        ? png =>
        {
            using var ms = new MemoryStream(png);
            using var bmp = new Bitmap(ms);
            var lines = cellEngine!.RecognizeBitmap(bmp, out _);
            var text = string.Join(" ", lines.Select(l => l.Text)).Trim();
            var conf = lines.Count > 0 ? lines.Where(l => l.Confidence.HasValue).Select(l => l.Confidence!.Value).DefaultIfEmpty(0).Average() : 0;
            return new CellRecognitionResult(text, conf, "liteonnx-hub");
        }
        : null
};
using var output = new StreamWriter(outPath, false, new System.Text.UTF8Encoding(false));
var files = Directory.GetFiles(imagesDir, "*.png").OrderBy(f => f).ToList();
Console.WriteLine($"verifying {files.Count} images");
foreach (var file in files)
{
    var id = Path.GetFileNameWithoutExtension(file);
    var sw = Stopwatch.StartNew();
    try
    {
        var page = await analyzer.AnalyzeAsync(file);
        sw.Stop();
        var tables = page.Blocks.Where(b => b.Type == "Table").ToList();
        output.WriteLine(JsonSerializer.Serialize(new
        {
            imageId = id,
            elapsedMs = sw.Elapsed.TotalMilliseconds,
            blocks = page.Blocks.Count,
            tables = tables.Select(t => new
            {
                rows = t.TableRows,
                correctedRows = t.CorrectedTableRows
            }),
            peakRssBytes = Environment.WorkingSet,
            error = ""
        }));
    }
    catch (Exception ex)
    {
        output.WriteLine(JsonSerializer.Serialize(new { imageId = id, elapsedMs = sw.Elapsed.TotalMilliseconds, blocks = 0, tables = Array.Empty<object>(), peakRssBytes = 0L, error = ex.Message.Split('\n')[0] }));
    }
}
Console.WriteLine("done");
