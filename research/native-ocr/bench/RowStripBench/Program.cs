// RowStripBench — V4.4 P1 experiment: row-level recognition + geometric word-to-cell segmentation.
// Hypothesis (evidence-backed in V4.3): isolated cell crops are unreliable because SLANet bounds
// clip glyphs; full-row recognition preserves context and rows read correctly. This harness
// measures whether row recognition + x-coordinate word segmentation beats upstream cell text.
using System.Drawing;
using System.Drawing.Imaging;
using System.Text.Json;
using Hub.Documents.Ocr.Tesseract;
using Hub.Documents.Structure;
using Hub.Documents.Ocr;

static string Arg(string[] a, string name, string def = "")
{
    var i = Array.IndexOf(a, name);
    return i >= 0 && i + 1 < a.Length ? a[i + 1] : def;
}

var corpus = Arg(args, "--corpus");
var structureModels = Arg(args, "--structure-models");
var hubModels = Arg(args, "--models");
var tessFast = Arg(args, "--tessdata-fast");
var tessBest = Arg(args, "--tessdata-best");
var outPath = Arg(args, "--out");
var onlyId = Arg(args, "--only");
var maxPages = int.Parse(Arg(args, "--max-pages", "999"));

if (corpus.Length == 0 || outPath.Length == 0)
{
    Console.Error.WriteLine("usage: RowStripBench --corpus <dir> --structure-models <dir> --models <dir> --tessdata-fast <dir> --tessdata-best <dir> --out <jsonl> [--only <imageId>] [--max-pages N]");
    return 2;
}

var manifestPath = Path.Combine(corpus, "manifest.jsonl");
var entries = new List<(string id, string image)>();
foreach (var line in File.ReadLines(manifestPath))
{
    if (line.Trim().Length == 0) continue;
    using var doc = JsonDocument.Parse(line);
    var id = doc.RootElement.GetProperty("id").GetString()!;
    var img = doc.RootElement.GetProperty("image").GetString()!;
    if (onlyId.Length > 0 && id != onlyId) continue;
    entries.Add((id, img));
    if (entries.Count >= maxPages) break;
}
Console.Error.WriteLine($"pages queued: {entries.Count}");

using var analyzer = new DocumentStructureAnalyzer(structureModels);
using var tf = new TesseractOcrBackend(tessFast);
using var tb = new TesseractOcrBackend(tessBest);
var lite = new LiteOcrEngine(hubModels, threads: 2, maxSide: 768);

var jsonOpts = new JsonSerializerOptions { WriteIndented = false };
using var outw = new StreamWriter(outPath, false, System.Text.Encoding.UTF8);

// integrated verification mode: the analyzer itself performs row recognition through
// RowRecognizers — measures the production code path, not a harness-side reimplementation
var integrated = args.Contains("--integrated");
if (integrated)
{
    RowStripRecognizer Tf6 = png => {
        var r = tf.RecognizePng(png, TesseractPsm.SingleBlock);
        return new RowRecognition(r.Words.Select(w => new RowWord(w.Text, w.X, w.X + w.Width, w.Y, w.Height, w.Confidence)).ToList(), "tessfast-psm6");
    };
    RowStripRecognizer Tf7 = png => {
        var r = tf.RecognizePng(png, TesseractPsm.SingleLine);
        return new RowRecognition(r.Words.Select(w => new RowWord(w.Text, w.X, w.X + w.Width, w.Y, w.Height, w.Confidence)).ToList(), "tessfast-psm7");
    };
    RowStripRecognizer Tb6 = png => {
        var r = tb.RecognizePng(png, TesseractPsm.SingleBlock);
        return new RowRecognition(r.Words.Select(w => new RowWord(w.Text, w.X, w.X + w.Width, w.Y, w.Height, w.Confidence)).ToList(), "tessbest-psm6");
    };
    RowStripRecognizer Tb7 = png => {
        var r = tb.RecognizePng(png, TesseractPsm.SingleLine);
        return new RowRecognition(r.Words.Select(w => new RowWord(w.Text, w.X, w.X + w.Width, w.Y, w.Height, w.Confidence)).ToList(), "tessbest-psm7");
    };
    // recreate the analyzer with row recognizers — the existing one was constructed without them
    foreach (var (id2, image2) in entries)
    {
        var sw2 = System.Diagnostics.Stopwatch.StartNew();
        var imagePath2 = Path.Combine(corpus, image2);
        try
        {
            using var analyzer2 = new DocumentStructureAnalyzer(structureModels) { RowRecognizers = new RowStripRecognizer[] { Tf6, Tf7, Tb6, Tb7 } };
            var page2 = await analyzer2.AnalyzeAsync(imagePath2);
            var tables2 = page2.Blocks.Where(b => b.Type == "Table").Select(b => new
            {
                rows = b.TableRows,
                correctedRows = b.CorrectedTableRows,
                cells = (b.Cells ?? new List<Hub.Documents.Structure.TableCell>()).Select(c => new
                {
                    c.Row, c.Column, upstream = c.RawText, corrected = c.CorrectedText,
                    alt = c.AltText, altEngine = c.AltEngine, reason = c.CorrectionReason,
                    assumption = c.CorrectionIsAssumption
                }).ToList()
            }).ToList();
            var mem2 = System.Diagnostics.Process.GetCurrentProcess().PeakWorkingSet64;
            await outw.WriteLineAsync(JsonSerializer.Serialize(new { imageId = id2, elapsedMs = sw2.Elapsed.TotalMilliseconds, peakRssBytes = mem2, tables = tables2 }, jsonOpts));
            Console.Error.WriteLine($"{id2}: {sw2.Elapsed.TotalSeconds:F1}s");
        }
        catch (Exception ex2)
        {
            await outw.WriteLineAsync(JsonSerializer.Serialize(new { imageId = id2, error = ex2.GetType().Name + ": " + ex2.Message }, jsonOpts));
        }
    }
    return 0;
}


foreach (var (id, image) in entries)
{
    var sw = System.Diagnostics.Stopwatch.StartNew();
    var imagePath = Path.Combine(corpus, image);
    try
    {
        var page = await analyzer.AnalyzeAsync(imagePath);
        var tableBlock = page.Blocks.FirstOrDefault(b => b.Type == "Table" && b.Cells is { Count: > 0 });
        if (tableBlock?.Cells == null)
        {
            await outw.WriteLineAsync(JsonSerializer.Serialize(new { imageId = id, error = "no table" }, jsonOpts));
            continue;
        }
        var cells = tableBlock.Cells.Where(c => c.BoundsX.HasValue).ToList();
        if (cells.Count == 0)
        {
            await outw.WriteLineAsync(JsonSerializer.Serialize(new { imageId = id, error = "no cell bounds" }, jsonOpts));
            continue;
        }

        using var full = new Bitmap(imagePath);

        // table-wide x extent (union over all rows) — every strip shares the same x range,
        // which keeps column segmentation consistent across rows
        double tx0 = cells.Min(c => c.BoundsX!.Value);
        double tx1 = cells.Max(c => c.BoundsX!.Value + c.BoundsWidth!.Value);

        var rowNums = cells.Select(c => c.Row).Distinct().OrderBy(r => r).ToList();
        var outCells = new List<object>();

        foreach (var rowNum in rowNums)
        {
            var rowCells = cells.Where(c => c.Row == rowNum).OrderBy(c => c.Column).ToList();
            double ry0 = rowCells.Min(c => c.BoundsY!.Value);
            double ry1 = rowCells.Max(c => c.BoundsY!.Value + c.BoundsHeight!.Value);
            double rowH = ry1 - ry0;
            // vertical padding only: rows span the full table width horizontally already;
            // padding must not pull in adjacent row rules — 12% of row height, clamped
            double pad = Math.Max(3, rowH * 0.12);
            int cx = Math.Max(0, (int)Math.Floor(tx0));
            int cy = Math.Max(0, (int)Math.Floor(ry0 - pad));
            int cx1 = Math.Min(full.Width, (int)Math.Ceiling(tx1));
            int cy1 = Math.Min(full.Height, (int)Math.Ceiling(ry1 + pad));
            if (cx1 - cx < 10 || cy1 - cy < 5) continue;

            byte[] stripPng;
            using (var crop = new Bitmap(cx1 - cx, cy1 - cy))
            {
                using (var g = Graphics.FromImage(crop))
                    g.DrawImage(full, new Rectangle(0, 0, crop.Width, crop.Height), new Rectangle(cx, cy, crop.Width, crop.Height), GraphicsUnit.Pixel);
                using var ms = new MemoryStream();
                crop.Save(ms, ImageFormat.Png);
                stripPng = ms.ToArray();
            }

            // column x-ranges for this row, in strip-crop coordinates
            var cols = rowCells.Select(c => (
                col: c.Column,
                x0: c.BoundsX!.Value - cx,
                x1: c.BoundsX!.Value + c.BoundsWidth!.Value - cx)).ToList();

            // recognize the strip with all engine variants
            var variants = new Dictionary<string, List<(string text, double x0, double x1, double y, double h, double conf)>>();
            foreach (var (eng, tag) in new[] { (tf, "tf"), (tb, "tb") })
            {
                foreach (var (psm, ptag) in new[] { (TesseractPsm.SingleBlock, "6"), (TesseractPsm.SingleLine, "7") })
                {
                    try
                    {
                        var r = eng.RecognizePng(stripPng, psm);
                        variants[tag + ptag] = r.Words
                            .Where(w => w.Text.Trim().Length > 0)
                            .Select(w => (w.Text, (double)w.X, (double)(w.X + w.Width), (double)w.Y, (double)w.Height, w.Confidence))
                            .ToList();
                    }
                    catch { variants[tag + ptag] = new(); }
                }
            }
            try
            {
                using var ms2 = new MemoryStream(stripPng);
                using var bmp2 = new Bitmap(ms2);
                var lines = lite.RecognizeBitmap(bmp2, out _);
                // liteonnx lines: split words on spaces keeping approximate proportional x positions
                // is unreliable — instead treat each detected LINE as a word-sequence source using
                // its own bounds; assignment then distributes whole lines, which is the honest
                // granularity of what liteonnx det gives us on a strip
                variants["lite"] = lines
                    .Where(l => l.Text.Trim().Length > 0)
                    .Select(l => (l.Text, (double)l.X, (double)(l.X + l.Width), (double)l.Y, (double)l.Height, (double)(l.Confidence ?? 0)))
                    .ToList();
            }
            catch { variants["lite"] = new(); }

            // geometric word-to-cell segmentation: maximal x-overlap wins; a word with
            // <25% overlap anywhere is assigned by center distance (straddling ruling lines)
            string Segment(List<(string text, double x0, double x1, double y, double h, double conf)> words, int targetCol)
            {
                var assigned = new List<(double x, string text)>();
                foreach (var w in words)
                {
                    double bestOverlap = 0;
                    int bestCol = -1;
                    foreach (var c in cols)
                    {
                        double ov = Math.Min(w.x1, c.x1) - Math.Max(w.x0, c.x0);
                        if (ov > bestOverlap) { bestOverlap = ov; bestCol = c.col; }
                    }
                    if (bestCol < 0) continue;
                    double wWidth = Math.Max(1, w.x1 - w.x0);
                    if (bestOverlap / wWidth < 0.25)
                    {
                        double wc = (w.x0 + w.x1) / 2;
                        bestCol = cols.OrderBy(c => Math.Abs((c.x0 + c.x1) / 2 - wc)).First().col;
                    }
                    if (bestCol == targetCol)
                        assigned.Add((w.x0, w.text));
                }
                return string.Join(" ", assigned.OrderBy(a => a.x).Select(a => a.text));
            }

            foreach (var c in rowCells)
            {
                outCells.Add(new
                {
                    row = c.Row,
                    col = c.Column,
                    upstream = c.RawText,
                    corrected = c.CorrectedText,
                    tf6 = Segment(variants["tf6"], c.Column),
                    tf7 = Segment(variants["tf7"], c.Column),
                    tb6 = Segment(variants["tb6"], c.Column),
                    tb7 = Segment(variants["tb7"], c.Column),
                    lite = Segment(variants["lite"], c.Column)
                });
            }
        }

        await outw.WriteLineAsync(JsonSerializer.Serialize(new { imageId = id, elapsedMs = sw.Elapsed.TotalMilliseconds, cells = outCells }, jsonOpts));
        Console.Error.WriteLine($"{id}: {outCells.Count} cells, {sw.Elapsed.TotalSeconds:F1}s");
    }
    catch (Exception ex)
    {
        await outw.WriteLineAsync(JsonSerializer.Serialize(new { imageId = id, error = ex.GetType().Name + ": " + ex.Message }, jsonOpts));
    }
}
return 0;
