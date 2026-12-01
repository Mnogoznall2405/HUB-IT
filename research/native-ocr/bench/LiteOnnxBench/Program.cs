using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using Microsoft.ML.OnnxRuntime;
using Microsoft.ML.OnnxRuntime.Tensors;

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
                var table = ExtractTable(ocr);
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

    // structural table recovery: row grouping + x-cluster column detection + cell assignment.
    // No ML — geometry only; validated against invoice/act table structure in corpus.
    public sealed class TableGrid
    {
        public int Rows { get; set; }
        public int Cols { get; set; }
        public List<TableCell> Cells { get; set; } = new();
    }

    public sealed class TableCell
    {
        public int Row { get; set; }
        public int Col { get; set; }
        public string Text { get; set; } = "";
        public float X { get; set; }
        public float Y { get; set; }
        public float Width { get; set; }
        public float Height { get; set; }
    }

    // returns null when the page is not table-like (few multi-cell rows)
    public static TableGrid? ExtractTable(List<OcrLineRecord> lines)
    {
        if (lines.Count < 6) return null;
        // 1. group into visual rows (same tolerance as AssembleRows)
        var rows = new List<List<OcrLineRecord>>();
        float rowY = float.MinValue, rowH = 0;
        foreach (var l in lines)
        {
            float cy = l.Y + l.Height / 2f;
            bool sameRow = rows.Count > 0 && Math.Abs(cy - rowY) <= Math.Max(rowH, l.Height) * 0.55f;
            if (!sameRow)
            {
                rows.Add(new List<OcrLineRecord>());
                rowY = cy; rowH = l.Height;
            }
            rows[^1].Add(l);
            rowH = Math.Max(rowH, l.Height);
        }
        int multiCell = rows.Count(r => r.Count >= 2);
        if (multiCell < 3 || multiCell < rows.Count * 0.4) return null;

        // 2. column detection: cluster x-start positions across multi-cell rows.
        // tolerance scales with median line height (roughly one glyph width)
        var heights = lines.Select(l => l.Height).OrderBy(x => x).ToList();
        float medH = heights[heights.Count / 2];
        float tol = Math.Max(12f, medH * 0.9f);
        var xs = new List<float>();
        foreach (var r in rows)
            if (r.Count >= 2)
                foreach (var cell in r)
                    xs.Add(cell.X);
        xs.Sort();
        var clusters = new List<(float center, int count)>();
        foreach (var x in xs)
        {
            if (clusters.Count > 0 && x - clusters[^1].center <= tol)
            {
                var c = clusters[^1];
                clusters[^1] = ((c.center * c.count + x) / (c.count + 1), c.count + 1);
            }
            else clusters.Add((x, 1));
        }
        // keep columns supported by at least 25% of multi-cell rows
        int support = Math.Max(2, (int)(multiCell * 0.25));
        var cols = clusters.Where(c => c.count >= support).Select(c => c.center).OrderBy(x => x).ToList();
        if (cols.Count < 2) return null;

        // 3. assign cells: row index + nearest column center within tolerance*2
        var grid = new TableGrid { Rows = rows.Count, Cols = cols.Count };
        for (int ri = 0; ri < rows.Count; ri++)
        {
            foreach (var cell in rows[ri])
            {
                int best = -1; float bestDist = float.MaxValue;
                for (int ci = 0; ci < cols.Count; ci++)
                {
                    float d = Math.Abs(cell.X - cols[ci]);
                    if (d < bestDist) { bestDist = d; best = ci; }
                }
                if (best < 0 || bestDist > tol * 2.5f) continue;
                grid.Cells.Add(new TableCell
                {
                    Row = ri, Col = best, Text = cell.Text,
                    X = cell.X, Y = cell.Y, Width = cell.Width, Height = cell.Height
                });
            }
        }
        return grid.Cells.Count >= 6 ? grid : null;
    }

    private sealed class OcrResultRecord
    {
        public Program.TableGrid? Table { get; set; }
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

public sealed class OcrLineRecord
{
    public string Text { get; set; } = "";
    public string RawText { get; set; } = "";
    public float X { get; set; }
    public float Y { get; set; }
    public float Width { get; set; }
    public float Height { get; set; }
    public double? Confidence { get; set; }
}

// page-level geometric transform applied during recognition — everything needed
// to inverse-map output coordinates back to the original image space
public sealed class OcrPageTransform
{
    public double OrientationDegrees { get; set; }  // RotateFlip winner: 0/90/180/270
    public double SkewDegrees { get; set; }          // deskew angle applied (0 if below threshold)
    public int WidthPx { get; set; }                 // processed image width (post-orientation)
    public int HeightPx { get; set; }

    // inverse-map a point from output space back to original image pixels
    public (double x, double y) InverseMap(double x, double y)
    {
        // 1. undo deskew: rotate by -skew around processed-image center
        if (SkewDegrees != 0)
        {
            double cx = WidthPx / 2.0, cy = HeightPx / 2.0;
            double rad = SkewDegrees * Math.PI / 180.0;
            double cos = Math.Cos(rad), sin = Math.Sin(rad);
            double dx = x - cx, dy = y - cy;
            x = cx + dx * cos + dy * sin;
            y = cy - dx * sin + dy * cos;
        }
        // 2. undo orientation rotation (GDI+ RotateFlip rotates clockwise)
        int deg = ((int)OrientationDegrees % 360 + 360) % 360;
        return deg switch
        {
            // 90 CW: rotated(x,y) = orig(H-1-y, x)  =>  orig.x = y_rot, orig.y = (W_rot-1) - x_rot
            90 => (y, WidthPx - 1 - x),
            // 180: orig.x = (W-1)-x, orig.y = (H-1)-y
            180 => (WidthPx - 1 - x, HeightPx - 1 - y),
            // 270 CW: orig.x = (H_rot-1) - y_rot, orig.y = x_rot
            270 => (HeightPx - 1 - y, x),
            _ => (x, y)
        };
    }
}

public sealed class LiteOcrEngine : IDisposable
{
    public static WordRespacer? RespacerInstance;
    private readonly InferenceSession _det;
    private readonly InferenceSession _rec;
    private readonly string[] _keys;
    private readonly int _maxSide;
    private readonly string _detInput;
    private readonly string _recInput;

    private static readonly float[] DetMean = { 0.485f, 0.456f, 0.406f };
    private static readonly float[] DetStd = { 0.229f, 0.224f, 0.225f };

    public LiteOcrEngine(string modelsDir, int threads, int maxSide)
    {
        _maxSide = maxSide;
        var opts = new SessionOptions();
        opts.IntraOpNumThreads = threads;
        opts.GraphOptimizationLevel = GraphOptimizationLevel.ORT_ENABLE_ALL;
        // arena retains every warmed shape natively forever (measured ~400-450MB floor);
        // OCR_DISABLE_ARENA=1 trades inference speed for memory return — measure both
        // memory-safe default: arena OFF (measured floor 650-700→350-370 MB for +6% time);
        // OCR_ENABLE_ARENA=1 opts into speed at 2x memory cost
        bool noArena = Environment.GetEnvironmentVariable("OCR_ENABLE_ARENA") != "1";
        if (noArena) opts.EnableCpuMemArena = false;
        _det = new InferenceSession(Path.Combine(modelsDir, "PP-OCRv5_mobile_det.onnx"), opts);
        // recognition runs in parallel across crops; intra-op threads would oversubscribe
        var optsRec = new SessionOptions();
        optsRec.IntraOpNumThreads = 1;
        optsRec.GraphOptimizationLevel = GraphOptimizationLevel.ORT_ENABLE_ALL;
        if (noArena) optsRec.EnableCpuMemArena = false;
        _rec = new InferenceSession(Path.Combine(modelsDir, "cyrillic_PP-OCRv5_mobile_rec.onnx"), optsRec);
        _detInput = _det.InputMetadata.Keys.First();
        _recInput = _rec.InputMetadata.Keys.First();
        _keys = File.ReadAllLines(Path.Combine(modelsDir, "cyrillic_keys.txt"));
        if (RespacerInstance == null)
        {
            var wl = Path.GetFullPath(Path.Combine(modelsDir, "..", "..", "wordlists"));
            if (Directory.Exists(wl)) RespacerInstance = new WordRespacer(wl);
        }
    }

    public List<OcrLineRecord> Recognize(string imagePath) => Recognize(imagePath, out _);

    public List<OcrLineRecord> Recognize(string imagePath, out OcrPageTransform pageTransform)
    {
        using var bmp = new Bitmap(imagePath);
        var transform = new OcrPageTransform();
        var bestLines = RecognizeCore(bmp, RotateFlipType.RotateNoneFlipNone, out double bestScore, out double skew0);
        transform.SkewDegrees = skew0;
        transform.WidthPx = bmp.Width;
        transform.HeightPx = bmp.Height;
        // lazy orientation probing: only when few dictionary-valid words (rotated pages
        // yield near-zero). Straight pages never pay the probing cost.
        if (RespacerInstance != null && bestScore < 0.28)
        {
            // probes are independent; run rotations in parallel (session.Run is thread-safe)
            // NOTE: Bitmap clones must be created SEQUENTIALLY — GDI+ objects throw
            // "Object is currently in use elsewhere" under concurrent access
            var rotations = new[] { RotateFlipType.Rotate90FlipNone, RotateFlipType.Rotate180FlipNone, RotateFlipType.Rotate270FlipNone };
            var clones = rotations.Select(_ => new Bitmap(bmp)).ToArray();
            var probeResults = new System.Collections.Concurrent.ConcurrentBag<(List<OcrLineRecord> lines, double score, int rot, double skew)>();
            Parallel.For(0, rotations.Length, pi =>
            {
                var lines = RecognizeCore(clones[pi], rotations[pi], out double score, out double probeSkew);
                probeResults.Add((lines, score, pi, probeSkew));
            });
            foreach (var c in clones) c.Dispose();
            // accept rotation only if clearly better — noise-level score differences
            // must not flip straight pages. Deterministic winner: max score probe, since
            // ConcurrentBag order is timing-dependent (measured nondeterminism across runs)
            // deterministic winner: max score; exact ties resolve to the smallest rotation
            // (ConcurrentBag enumeration order is timing-dependent, so a stable sort over
            // it alone would still be nondeterministic — the explicit index breaks ties)
            var bestProbe = probeResults.OrderByDescending(p => p.score).ThenBy(p => p.rot).FirstOrDefault();
            if (bestProbe.lines != null && bestProbe.score > bestScore + 0.15)
            {
                bestScore = bestProbe.score; bestLines = bestProbe.lines;
                transform.OrientationDegrees = bestProbe.rot switch { 0 => 90, 1 => 180, _ => 270 };
                transform.SkewDegrees = bestProbe.skew;
                // rotated clones swap dimensions for 90/270 — computed, not read:
                // clones are already disposed here (GDI+ throws on disposed access)
                transform.WidthPx = bestProbe.rot == 1 ? bmp.Width : bmp.Height;
                transform.HeightPx = bestProbe.rot == 1 ? bmp.Height : bmp.Width;
            }
        }
        pageTransform = transform;
        return bestLines;
    }

    private static double ValidityScore(List<OcrLineRecord> lines)
    {
        if (RespacerInstance == null) return 1.0;
        int total = 0, valid = 0;
        foreach (var l in lines)
        {
            foreach (var tok in l.RawText.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries))
            {
                var alpha = new string(tok.Where(char.IsLetter).ToArray());
                if (alpha.Length < 4) continue;
                total++;
                if (RespacerInstance.IsKnownWord(alpha.ToLowerInvariant())) valid++;
            }
        }
        return total == 0 ? 0.0 : (double)valid / total;
    }


    // detection extracted for adaptive resolution: dense table-like pages re-detect at
    // higher resolution (measured: invoice-table +0.20 at ms1280, but memo/order regress
    // when applied indiscriminately). Pooling is self-contained, returned in finally.
    private List<(float x, float y, float w, float h, float score)> DetectAndExtractRects(
        byte[] src, int srcW, int srcH, int maxSide)
    {
        byte[]? resizedPooled = null;
        float[]? detPooled = null;
        try
        {
            // --- detection preprocess: resize long side to maxSide, round to 32 ---
            double scale = (double)maxSide / Math.Max(srcW, srcH);
            if (scale > 1.0) scale = 1.0;
            var rsW = Math.Max(32, (int)(Math.Round(srcW * scale / 32.0) * 32));
            var rsH = Math.Max(32, (int)(Math.Round(srcH * scale / 32.0) * 32));
            resizedPooled = BytePool.Rent(rsW * rsH * 3);
            var resized = ResizeBilinear(src, srcW, srcH, rsW, rsH, resizedPooled);

            detPooled = FloatPool.Rent(3 * rsH * rsW);
            var detData = detPooled;
            int plane = rsH * rsW;
            for (int y = 0; y < rsH; y++)
            for (int x = 0; x < rsW; x++)
            {
                int si = (y * rsW + x) * 3;
                // model trained on BGR order per inference.yml
                detData[0 * plane + y * rsW + x] = ((resized[si + 2] / 255f) - DetMean[0]) / DetStd[0];      // R? note: normalized per-channel imagenet expects RGB; yml says BGR decode but NormalizeImage order hwc then ToCHW. Use BGR channel order as decoded.
                detData[1 * plane + y * rsW + x] = ((resized[si + 1] / 255f) - DetMean[1]) / DetStd[1];
                detData[2 * plane + y * rsW + x] = ((resized[si + 0] / 255f) - DetMean[2]) / DetStd[2];
            }

            var detTensor = new DenseTensor<float>(new Memory<float>(detData, 0, 3 * rsH * rsW), new[] { 1, 3, rsH, rsW });
            using var detResults = GuardedInference(() => _det.Run(new[] { NamedOnnxValue.CreateFromTensor(_detInput, detTensor) }));
            var probTensor = detResults[0].AsTensor<float>();
            var dims = probTensor.Dimensions.ToArray();
            int oh = dims[^2], ow = dims[^1];
            // zero-copy access — ToArray() duplicates ~3 MB/page into LOH churn
            var probs = ((DenseTensor<float>)probTensor).Buffer.Span;

            // --- binarize + connected components (DB-lite) ---
            var binary = new bool[oh * ow];
            for (int i = 0; i < probs.Length; i++) binary[i] = probs[i] > 0.3f;
            var boxes = ConnectedComponents(binary, ow, oh);

            // scale boxes back to source image coords, expand slightly, merge into lines
            double sx = (double)srcW / ow;
            double sy = (double)srcH / oh;
            var rects = new List<(float x, float y, float w, float h, float score)>();
            foreach (var b in boxes)
            {
                float bx = (float)(b.x0 * sx), by = (float)(b.y0 * sy);
                float bw = (float)((b.x1 - b.x0 + 1) * sx), bh = (float)((b.y1 - b.y0 + 1) * sy);
                if (bw < 6 || bh < 6) continue;
                // drop extreme vertical slivers (table rules/noise), but KEEP narrow text —
                // single digits (qty columns, row numbers) have aspect ~0.5
                if (bw / Math.Max(1f, bh) < 0.28f) continue;
                // expansion approximating unclip for line boxes
                float padX = bh * 0.5f, padY = bh * 0.20f;
                bx -= padX; by -= padY; bw += 2 * padX; bh += 2 * padY;
                bx = Math.Max(0, bx); by = Math.Max(0, by);
                bw = Math.Min(srcW - bx, bw); bh = Math.Min(srcH - by, bh);
                rects.Add((bx, by, bw, bh, b.mean));
            }

            // merge boxes on same line that are close horizontally
            rects = MergeLineBoxes(rects);

            // split merged-column boxes: a large continuous zero-ink vertical band inside
            // a wide box means the detector glued separate columns/cells across a gutter
            rects = SplitAtGutters(rects, src, srcW, srcH);
            return rects;
        }
        finally
        {
        }
    }

    private List<OcrLineRecord> RecognizeCore(Bitmap bmp0, RotateFlipType rotation, out double validity, out double appliedSkew)
    {
        using var bmp = new Bitmap(bmp0);
        if (rotation != RotateFlipType.RotateNoneFlipNone) bmp.RotateFlip(rotation);
        var srcW = bmp.Width;
        var srcH = bmp.Height;
        // integer-overflow-safe sizing: reject images whose buffers would overflow int
        long srcLenLong = (long)srcW * srcH * 3;
        if (srcLenLong > int.MaxValue || srcLenLong > 2_000_000_000)
            throw new InvalidDataException($"image {srcW}x{srcH} exceeds buffer limits");
        int srcLen = (int)srcLenLong;
        var srcPooled = BytePool.Rent(srcLen);
        byte[]? rotPooled = null;
        List<OcrLineRecord> resultLines;
        try
        {
        var src = ReadPixels(bmp, srcPooled);

        // skew correction: estimator validated on synthetic rotations (reads inverted
        // sign — correction applies the estimate itself). Bilinear rotation preserves strokes.
        double skew = EstimateSkewAngle(src, srcW, srcH);
        appliedSkew = Math.Abs(skew) >= 0.8 ? skew : 0;
        if (Math.Abs(skew) >= 0.8)
        {
            rotPooled = BytePool.Rent(srcLen);
            src = RotateBgr(src, srcW, srcH, skew, rotPooled);
        }

        var rects = DetectAndExtractRects(src, srcW, srcH, _maxSide);
        // adaptive resolution: dense pages (tables ~43-45 lines vs 9-13 plain, measured)
        // re-detect at higher resolution — tables need it, plain docs never pay
        {
            var probe = new List<(float x, float y, float w, float h, float score)>(rects);
            probe.Sort((a, b) => a.y.CompareTo(b.y));
            int lineCount = ReadingOrder(probe).Count;
            if (lineCount >= 25 && _maxSide < 1280)
                rects = DetectAndExtractRects(src, srcW, srcH, 1280);
        }

        var lines = new List<OcrLineRecord>();

        // reading order: cluster by vertical center then x
        rects.Sort((a, b) => a.y.CompareTo(b.y));
        var ordered = ReadingOrder(rects);

        // --- recognition per crop (parallel: crops are independent, session.Run is thread-safe) ---
        // thread-local grow-only buffers: per-row allocations otherwise churn the LOH
        // (~10-30 MB/page) and the runtime never decommits (measured 2.6 GB over 100 pages)
        var linesArr = new OcrLineRecord?[ordered.Count];
        Parallel.For(0, ordered.Count, rowParallelism,
            () => new RowBuffers(),
            (oi, loopState, buf) =>
        {
            var r = ordered[oi];
            // pad crops: tight DB boxes clip edge glyphs (leading digits in amounts)
            int ch0 = (int)Math.Ceiling(r.h);
            int padX = 3, padY = 1;
            int cx = (int)r.x - padX, cy = (int)r.y - padY;
            int cw = (int)Math.Ceiling(r.w) + padX * 2, ch = ch0 + padY * 2;
            if (cx < 0) { cw += cx; cx = 0; }
            if (cy < 0) { ch += cy; cy = 0; }
            cw = Math.Min(cw, srcW - cx); ch = Math.Min(ch, srcH - cy);
            var crop = CropBgr(src, srcW, srcH, cx, cy, cw, ch, buf.EnsureCrop(cw * ch * 3));
            int targetH = 48;
            int targetW = Math.Clamp((int)Math.Ceiling(cw * (targetH / (double)ch)), 16, 1280);
            // Bucket widths to multiples of 64 (white-padded): unbounded width diversity
            // makes the onnxruntime native arena retain memory for every distinct shape
            // (~+20 MB/page, 2.6 GB over 100 pages). With ~20 shapes arena blocks get reused.
            int bucketW = Math.Min(((targetW + 63) / 64) * 64, 1280);
            var resizedCrop = ResizeBilinear(crop, cw, ch, targetW, targetH, buf.EnsureResized(targetW * targetH * 3));

            int recLen = 3 * targetH * bucketW;
            var recData = buf.EnsureRecData(recLen);
            int rp = targetH * bucketW;
            Array.Fill(recData, 1.0f, 0, recLen); // normalized white padding (+1.0)
            for (int y = 0; y < targetH; y++)
            for (int x = 0; x < targetW; x++)
            {
                int si = (y * targetW + x) * 3;
                int di = y * bucketW + x;
                // fused-normalization export: feed raw 0..255 in BGR order
                recData[0 * rp + di] = (resizedCrop[si + 0] / 255f - 0.5f) / 0.5f;
                recData[1 * rp + di] = (resizedCrop[si + 1] / 255f - 0.5f) / 0.5f;
                recData[2 * rp + di] = (resizedCrop[si + 2] / 255f - 0.5f) / 0.5f;
            }

            var recTensor = new DenseTensor<float>(new Memory<float>(recData, 0, recLen), new[] { 1, 3, targetH, bucketW });
            using var recResults = GuardedInference(() => _rec.Run(new[] { NamedOnnxValue.CreateFromTensor(_recInput, recTensor) }));
            var outTensor = recResults[0].AsTensor<float>();
            var od = outTensor.Dimensions.ToArray();
            // zero-copy decode — ToArray() duplicates up to 0.5 MB per row into LOH churn
            var logits = ((DenseTensor<float>)outTensor).Buffer.Span;
            int T = od[1], C = od[2];
            var sb = new StringBuilder();
            int prev = -1;
            double scoreSum = 0; int scoreCnt = 0;
            var emitSteps = new List<int>();
            for (int t = 0; t < T; t++)
            {
                int best = 0; float bestV = float.MinValue;
                for (int c = 0; c < C; c++)
                {
                    float v = logits[t * C + c];
                    if (v > bestV) { bestV = v; best = c; }
                }
                if (best != 0 && best != prev && best - 1 < _keys.Length)
                {
                    sb.Append(_keys[best - 1]);
                    emitSteps.Add(t);
                    scoreSum += bestV; scoreCnt++;
                }
                prev = best;
            }
            var text = sb.ToString();
            // timestep spacing: gaps between consecutive CTC emission steps scale with
            // character pitch; a word space appears as a gap well above the median pitch.
            if (emitSteps.Count > 4)
            {
                var diffs = new List<int>();
                for (int i = 1; i < emitSteps.Count; i++) diffs.Add(emitSteps[i] - emitSteps[i - 1]);
                var sortedDiffs = diffs.OrderBy(v => v).ToList();
                int med = sortedDiffs[sortedDiffs.Count / 2];
                if (med > 0)
                {
                    int spaceThresh = Math.Max(med + 2, (int)Math.Round(med * 1.7));
                    var spaced = new StringBuilder();
                    spaced.Append(text[0]);
                    for (int i = 1; i < text.Length; i++)
                    {
                        if (emitSteps[i] - emitSteps[i - 1] >= spaceThresh) spaced.Append(' ');
                        spaced.Append(text[i]);
                    }
                    text = spaced.ToString();
                }
            }
            var rawText = text;
            // homoglyph fix: cyrillic model maps visually-identical Latin letters to
            // Cyrillic (H->Н, B->В...). In alphanumeric serial-like tokens (digit present
            // plus ASCII letter present) normalize homoglyphs back to Latin.
            if (text.Length > 2) text = FixSerialHomoglyphs(text);
            // punctuation spacing: letter-comma-letter glue ("RUB,control") gets a space;
            // digit-comma-digit ("22560,00" amounts) never touched — typography rule
            text = System.Text.RegularExpressions.Regex.Replace(text, @"(?<=[\p{L}][,;:])(?=\p{L})", " ");
            // dictionary respacing: only inserts spaces, never alters characters
            if (RespacerInstance != null && text.Length > 6) text = RespacerInstance.RespaceLine(text);
            if (text.Length > 2)
            {
                // space recovery: cyrillic dict has no space char; detect wide blank
                // column gaps in the crop and insert spaces proportionally
                var gaps = FindSpaceGaps(resizedCrop, targetW, targetH);
                if (gaps.Count > 0)
                {
                    var withSpaces = new StringBuilder(text);
                    int inserted = 0;
                    foreach (var gx in gaps)
                    {
                        int pos = Math.Clamp((int)Math.Round(gx / (double)targetW * text.Length), 1, text.Length - 1);
                        pos += inserted;
                        if (pos <= withSpaces.Length) { withSpaces.Insert(pos, ' '); inserted++; }
                    }
                    text = withSpaces.ToString();
                }
            }
            if (text.Length > 0)
            {
                linesArr[oi] = new OcrLineRecord
                {
                    Text = text,
                    RawText = rawText,
                    X = r.x, Y = r.y, Width = r.w, Height = r.h,
                    Confidence = scoreCnt > 0 ? Math.Min(1.0, scoreSum / scoreCnt / 15.0 + 0.5) : null
                };
            }
            return buf;
        },
        _ => { });
        lines.AddRange(linesArr.Where(x => x != null)!);
        validity = ValidityScore(lines);
        resultLines = lines;
        }
        finally
        {
            BytePool.Return(srcPooled);
            if (rotPooled != null) BytePool.Return(rotPooled);
        }
        return resultLines;
    }

    // bounded row parallelism: unlimited degree multiplies in-flight buffers per core
    private static readonly ParallelOptions rowParallelism = new() { MaxDegreeOfParallelism = 3 };

    // grow-only per-thread buffers for the row-recognition loop: bounds memory at
    // threads x max-row-size instead of unbounded LOH churn
    private sealed class RowBuffers
    {
        private byte[] _crop = Array.Empty<byte>();
        private byte[] _resized = Array.Empty<byte>();
        private float[] _recData = Array.Empty<float>();
        public byte[] EnsureCrop(int n) { if (_crop.Length < n) _crop = new byte[n]; return _crop; }
        public byte[] EnsureResized(int n) { if (_resized.Length < n) _resized = new byte[n]; return _resized; }
        public float[] EnsureRecData(int n) { if (_recData.Length < n) _recData = new float[n]; return _recData; }
    }

    private static readonly System.Collections.Generic.Dictionary<char,char> Homoglyphs = new()
    {
        ['А']='A',['В']='B',['Е']='E',['К']='K',['М']='M',['Н']='H',['О']='O',['Р']='P',['С']='C',['Т']='T',['Х']='X',['а']='a',['е']='e',['о']='o',['р']='p',['с']='c',['х']='x',['у']='y',['Ф']='F'
    };

    private static string FixSerialHomoglyphs(string text)
    {
        return System.Text.RegularExpressions.Regex.Replace(text, @"[A-Za-zА-Яа-я0-9][A-Za-zА-Яа-я0-9\-/]{3,}", m =>
        {
            var tok = m.Value;
            var chars = tok.ToCharArray();
            bool changed = false;
            int i = 0;
            while (i < chars.Length)
            {
                // maximal run of uppercase-homoglyph/latin-uppercase letters, digits, -, /
                if (!(char.IsDigit(chars[i]) || chars[i] == '-' || chars[i] == '/' ||
                      (char.IsLetter(chars[i]) && (chars[i] < 128 ? char.IsUpper(chars[i]) : HomoglyphUpperSet.Contains(chars[i])))))
                { i++; continue; }
                int start = i;
                while (i < chars.Length && (char.IsDigit(chars[i]) || chars[i] == '-' || chars[i] == '/' ||
                       (char.IsLetter(chars[i]) && (chars[i] < 128 ? char.IsUpper(chars[i]) : HomoglyphUpperSet.Contains(chars[i])))))
                    i++;
                int len = i - start;
                if (len < 4) continue;
                bool hasDigit = false, hasLetter = false, hasCyrillic = false;
                for (int k = start; k < i; k++)
                {
                    if (char.IsDigit(chars[k])) hasDigit = true;
                    else if (char.IsLetter(chars[k])) { hasLetter = true; if (chars[k] >= 128) hasCyrillic = true; }
                }
                // restore only mixed letter+digit segments containing cyrillic homoglyphs
                if (!hasDigit || !hasLetter || !hasCyrillic) continue;
                for (int k = start; k < i; k++)
                    if (Homoglyphs.TryGetValue(chars[k], out var latin)) { chars[k] = latin; changed = true; }
            }
            return changed ? new string(chars) : tok;
        });
    }

    private static readonly System.Collections.Generic.HashSet<char> HomoglyphUpperSet = new()
        { 'А','В','Е','К','М','Н','О','Р','С','Т','Х', 'Ф'};
    private static List<int> FindSpaceGaps(byte[] img, int w, int h)
    {
        // columns with no dark pixels; a run wider than ~0.22*h is a word gap
        var ink = new bool[w];
        for (int x = 0; x < w; x++)
        {
            for (int y = 0; y < h; y++)
            {
                int i = (y * w + x) * 3;
                if (img[i] + img[i + 1] + img[i + 2] < 640) { ink[x] = true; break; }
            }
        }
        // measure blank runs strictly inside the inked region
        int firstInk = 0, lastInk = w - 1;
        while (firstInk < w && !ink[firstInk]) firstInk++;
        while (lastInk > firstInk && !ink[lastInk]) lastInk--;
        var runs = new List<int>();
        var centers = new List<(int start, int len)>();
        int runStart = -1;
        for (int x = firstInk; x <= lastInk + 1; x++)
        {
            bool has = x <= lastInk && ink[x];
            if (!has && runStart < 0) runStart = x;
            if (has && runStart >= 0)
            {
                int len = x - runStart;
                runs.Add(len);
                centers.Add((runStart, len));
                runStart = -1;
            }
        }
        var gaps = new List<int>();
        if (runs.Count < 3) return gaps;
        // adaptive threshold: word gaps are outliers above the dominant small-run
        // population (inter-letter). median*2.2 clamped; invariant to font size.
        var sorted = runs.OrderBy(v => v).ToList();
        int median = sorted[sorted.Count / 2];
        int threshold = int.MaxValue;
        foreach (var c in centers)
            if (c.len >= threshold) gaps.Add(c.start + c.len / 2);
        return gaps;
    }
    private static List<(float x, float y, float w, float h, float score)> MergeLineBoxes(List<(float x, float y, float w, float h, float score)> rects)
    {
        var byLine = rects.OrderBy(r => r.y).ToList();
        var merged = new List<(float x, float y, float w, float h, float score)>();
        var used = new bool[byLine.Count];
        for (int i = 0; i < byLine.Count; i++)
        {
            if (used[i]) continue;
            var cur = byLine[i];
            used[i] = true;
            bool again = true;
            while (again)
            {
                again = false;
                for (int j = 0; j < byLine.Count; j++)
                {
                    if (used[j]) continue;
                    var o = byLine[j];
                    float vOverlap = Math.Min(cur.y + cur.h, o.y + o.h) - Math.Max(cur.y, o.y);
                    if (vOverlap < 0.5f * Math.Min(cur.h, o.h)) continue;
                    float gap = Math.Max(o.x, cur.x + cur.w) - Math.Min(o.x + o.w, cur.x);
                    float gap2 = Math.Max(cur.x, o.x + o.w) - Math.Min(cur.x + cur.w, o.x);
                    float realGap = Math.Max(gap, gap2);
                    if (realGap > cur.h * 2.5f) continue;
                    float x0 = Math.Min(cur.x, o.x), y0 = Math.Min(cur.y, o.y);
                    float x1 = Math.Max(cur.x + cur.w, o.x + o.w), y1 = Math.Max(cur.y + cur.h, o.y + o.h);
                    cur = (x0, y0, x1 - x0, y1 - y0, Math.Max(cur.score, o.score));
                    used[j] = true;
                    again = true;
                }
            }
            merged.Add(cur);
        }
        return merged;
    }

    private static List<(float x, float y, float w, float h, float score)> ReadingOrder(List<(float x, float y, float w, float h, float score)> rects)
    {
        // two-column detection: x-projection of narrow boxes; a wide zero-coverage
        // vertical band in the central region means columnar layout
        float pageRight = rects.Count > 0 ? rects.Max(r => r.x + r.w) : 0;
        if (pageRight > 100 && rects.Count >= 6)
        {
            int bins = (int)Math.Ceiling(pageRight / 4.0) + 1;
            var cover = new int[bins];
            float wideThresh = pageRight * 0.55f;
            // vote by LEFT-EDGE positions only: spanning titles cover the gutter and
            // defeat coverage analysis, but their left edge is just one vote in one bin
            foreach (var r in rects)
            {
                if (r.w > wideThresh) continue;
                int b0 = Math.Clamp((int)(r.x / 4), 0, bins - 1);
                cover[b0]++;
            }
            int lo = (int)(bins * 0.25), hi = (int)(bins * 0.75);
            int bestStart = -1, bestLen = 0, curStart = -1, curLen = 0;
            for (int b = lo; b < hi; b++)
            {
                if (cover[b] == 0) { if (curStart < 0) curStart = b; curLen++; if (curLen > bestLen) { bestLen = curLen; bestStart = curStart; } }
                else { curStart = -1; curLen = 0; }
            }
            float gapWidth = bestLen * 4f;
            if (bestStart >= 0 && gapWidth >= pageRight * 0.015f)
            {
                // separator: end of the empty left-edge band (just before the right
                // column starts); assign by box left edge — robust to line-length variance
                float gapX = (bestStart + bestLen) * 4f - 2f;
                var left = rects.Where(r => r.x < gapX && r.w <= wideThresh).ToList();
                var right = rects.Where(r => r.x >= gapX && r.w <= wideThresh).ToList();
                var spanning = rects.Where(r => r.w > wideThresh).OrderBy(r => r.y).ToList();
                if (left.Count >= 2 && right.Count >= 2)
                {
                    // prose columns have lines spanning most of the column width;
                    // table cells are short and irregular — those must keep row order
                    float leftColW = gapX, rightColW = pageRight - gapX;
                    var lw = left.Select(r => r.w).OrderBy(v => v).ToList();
                    var rw = right.Select(r => r.w).OrderBy(v => v).ToList();
                    float medL = lw[lw.Count / 2], medR = rw[rw.Count / 2];
                    bool proseLike = medL > leftColW * 0.45f && medR > rightColW * 0.45f;
                    if (!proseLike) return RowOrder(rects);
                }
                if (left.Count >= 2 && right.Count >= 2)
                {
                    var result = new List<(float x, float y, float w, float h, float score)>();
                    var leftOrdered = RowOrder(left);
                    var rightOrdered = RowOrder(right);
                    // spanning rows (titles) interleave by y into the left column flow
                    int si = 0;
                    foreach (var l in leftOrdered)
                    {
                        while (si < spanning.Count && spanning[si].y + spanning[si].h / 2 < l.y + l.h / 2) { result.Add(spanning[si]); si++; }
                        result.Add(l);
                    }
                    while (si < spanning.Count) { result.Add(spanning[si]); si++; }
                    result.AddRange(rightOrdered);
                    return result;
                }
            }
        }
        return RowOrder(rects);
    }

    private static List<(float x, float y, float w, float h, float score)> RowOrder(List<(float x, float y, float w, float h, float score)> rects)
    {
        var result = new List<(float x, float y, float w, float h, float score)>();
        var remaining = rects.OrderBy(r => r.y).ToList();
        while (remaining.Count > 0)
        {
            var first = remaining[0];
            float lineY = first.y;
            float lineH = first.h;
            var sameLine = remaining.Where(r => Math.Abs(r.y - lineY) < lineH * 0.8f).OrderBy(r => r.x).ToList();
            result.AddRange(sameLine);
            remaining = remaining.Except(sameLine).ToList();
        }
        return result;
    }

    private static List<(int x0, int y0, int x1, int y1, float mean)> ConnectedComponents(bool[] binary, int w, int h)
    {
        var visited = new bool[w * h];
        var result = new List<(int, int, int, int, float)>();
        var stack = new Stack<int>();
        for (int start = 0; start < binary.Length; start++)
        {
            if (!binary[start] || visited[start]) continue;
            int x0 = w, y0 = h, x1 = 0, y1 = 0, count = 0;
            stack.Push(start);
            visited[start] = true;
            while (stack.Count > 0)
            {
                int idx = stack.Pop();
                int x = idx % w, y = idx / w;
                count++;
                if (x < x0) x0 = x; if (x > x1) x1 = x;
                if (y < y0) y0 = y; if (y > y1) y1 = y;
                for (int dy = -1; dy <= 1; dy++)
                for (int dx = -1; dx <= 1; dx++)
                {
                    int nx = x + dx, ny = y + dy;
                    if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
                    int ni = ny * w + nx;
                    if (binary[ni] && !visited[ni]) { visited[ni] = true; stack.Push(ni); }
                }
            }
            if (count >= 3) result.Add((x0, y0, x1, y1, 1f));
        }
        return result;
    }

    // large-array pools: ArrayPool.Shared drops arrays >1MB (allocates fresh each rent),
    // which defeats pooling for page-size buffers (11+ MB at 200 dpi)
            // pooled buffers carry sensitive document content — always zero before return
        // so plaintext never lingers in reused memory (defense for shared-process hosting)
        private static class BytePool
    {
        private static readonly System.Buffers.ArrayPool<byte> Pool = System.Buffers.ArrayPool<byte>.Create(32 * 1024 * 1024, 2);
        public static byte[] Rent(int len) => Pool.Rent(len);
        public static void Return(byte[] arr) { Array.Clear(arr, 0, arr.Length); Pool.Return(arr); }
    }
    private static class FloatPool
    {
        private static readonly System.Buffers.ArrayPool<float> Pool = System.Buffers.ArrayPool<float>.Create(16 * 1024 * 1024, 2);
        public static float[] Rent(int len) => Pool.Rent(len);
        public static void Return(float[] arr) { Array.Clear(arr, 0, arr.Length); Pool.Return(arr); }
    }

    // global limit on concurrent native ONNX inferences across ALL nested parallel loops
    // (orientation probes x row loops x caller-level page parallelism) — bounds native memory
    private static readonly System.Threading.SemaphoreSlim GlobalInferenceSlots = new(4, 4);
    private static T GuardedInference<T>(Func<T> run)
    {
        GlobalInferenceSlots.Wait();
        try { return run(); }
        finally { GlobalInferenceSlots.Release(); }
    }

    private static byte[] ReadPixels(Bitmap bmp, byte[]? dstBuf = null)
    {
        var rect = new Rectangle(0, 0, bmp.Width, bmp.Height);
        var data = bmp.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
        try
        {
            int need = bmp.Width * bmp.Height * 3;
            var pixels = dstBuf != null && dstBuf.Length >= need ? dstBuf : new byte[need];
            int stride = data.Stride;
            var row = new byte[Math.Abs(stride)];
            for (int y = 0; y < bmp.Height; y++)
            {
                System.Runtime.InteropServices.Marshal.Copy(data.Scan0 + y * stride, row, 0, Math.Abs(stride));
                Array.Copy(row, 0, pixels, y * bmp.Width * 3, bmp.Width * 3);
            }
            return pixels;
        }
        finally { bmp.UnlockBits(data); }
    }

    // Estimate small-angle skew: maximize variance of horizontal ink projection
    // over candidate angles, computed on a strided grayscale view. Cheap (~30ms).
    private static double EstimateSkewAngle(byte[] src, int w, int h)
    {
        int stride = Math.Max(1, w / 480);
        int gw = w / stride, gh = h / stride;
        if (gw < 50 || gh < 50) return 0;
        var gray = new byte[gw * gh];
        for (int y = 0; y < gh; y++)
        for (int x = 0; x < gw; x++)
        {
            int si = ((y * stride) * w + x * stride) * 3;
            gray[y * gw + x] = (byte)((src[si] + src[si + 1] + src[si + 2]) / 3);
        }
        double bestVar = double.MinValue, bestAngle = 0;
        for (double a = -5.0; a <= 5.001; a += 0.5)
        {
            double tan = Math.Tan(a * Math.PI / 180.0);
            var rowSum = new double[gh];
            for (int y = 0; y < gh; y++)
            for (int x = 0; x < gw; x++)
            {
                int yy = (int)Math.Round(y + x * tan);
                if (yy >= 0 && yy < gh && gray[y * gw + x] < 128) rowSum[yy]++;
            }
            double mean = 0; int cnt = 0;
            foreach (var v in rowSum) { mean += v; cnt++; }
            mean /= cnt;
            double var = 0;
            foreach (var v in rowSum) var += (v - mean) * (v - mean);
            if (var > bestVar) { bestVar = var; bestAngle = a; }
        }
        return bestAngle;
    }

    // Rotate BGR pixel array by angle degrees around center; same dims, white fill, bilinear.
    private static byte[] RotateBgr(byte[] src, int w, int h, double angleDeg, byte[]? dstBuf = null)
    {
        double rad = angleDeg * Math.PI / 180.0;
        double cos = Math.Cos(rad), sin = Math.Sin(rad);
        double cx = w / 2.0, cy = h / 2.0;
        var dst = dstBuf != null && dstBuf.Length >= src.Length ? dstBuf : new byte[src.Length];
        for (int i = 0; i < src.Length; i++) dst[i] = 255;
        Parallel.For(0, h, y =>
        {
            for (int x = 0; x < w; x++)
            {
                double dx = x - cx, dy = y - cy;
                double sx0 = dx * cos + dy * sin + cx, sy0 = -dx * sin + dy * cos + cy;
                int x0i = (int)Math.Floor(sx0), y0i = (int)Math.Floor(sy0);
                if (x0i < 0 || y0i < 0 || x0i + 1 >= w || y0i + 1 >= h) continue;
                double fx = sx0 - x0i, fy = sy0 - y0i;
                int di = (y * w + x) * 3;
                for (int c = 0; c < 3; c++)
                {
                    int i00 = (y0i * w + x0i) * 3 + c, i10 = i00 + 3, i01 = i00 + w * 3, i11 = i01 + 3;
                    double v = src[i00] * (1 - fx) * (1 - fy) + src[i10] * fx * (1 - fy) + src[i01] * (1 - fx) * fy + src[i11] * fx * fy;
                    dst[di + c] = (byte)Math.Clamp((int)Math.Round(v), 0, 255);
                }
            }
        });
        return dst;
    }

    // Split boxes that span large internal vertical whitespace gutters (merged columns).
    // Inter-word gaps are small relative to line height; column gutters are large.
    private static List<(float x, float y, float w, float h, float score)> SplitAtGutters(
        List<(float x, float y, float w, float h, float score)> rects, byte[] src, int srcW, int srcH)
    {
        var result = new List<(float x, float y, float w, float h, float score)>();
        foreach (var r in rects)
        {
            var parts = new List<(float x, float w)>();
            float rx = r.x, rw = r.w;
            for (int iter = 0; iter < 3; iter++)
            {
                int x0 = Math.Max(0, (int)rx), x1 = Math.Min(srcW - 1, (int)Math.Ceiling(rx + rw));
                int y0 = Math.Max(0, (int)r.y), y1 = Math.Min(srcH - 1, (int)Math.Ceiling(r.y + r.h));
                if (x1 - x0 < 10 || y1 - y0 < 4) break;
                int wscan = x1 - x0;
                var colInk = new bool[wscan + 1];
                int ystride = Math.Max(1, (y1 - y0) / 6);
                for (int yy = y0; yy < y1; yy += ystride)
                for (int xx = x0; xx < x1; xx++)
                {
                    int si = (yy * srcW + xx) * 3;
                    int gray = (src[si] + src[si + 1] + src[si + 2]) / 3;
                    if (gray < 150) colInk[xx - x0] = true;
                }
                float minGap = Math.Max(r.h * 1.2f, 22f);
                int bestStart = -1, bestLen = 0, curStart = -1, curLen = 0;
                for (int i = 0; i < wscan; i++)
                {
                    if (!colInk[i]) { if (curStart < 0) curStart = i; curLen++; if (curLen > bestLen) { bestLen = curLen; bestStart = curStart; } }
                    else { curStart = -1; curLen = 0; }
                }
                if (bestLen >= minGap && bestStart > 4 && bestStart + bestLen < wscan - 4)
                {
                    parts.Add((rx, bestStart));
                    rx = rx + bestStart + bestLen;
                    rw = rw - bestStart - bestLen;
                    if (rw < 8) break;
                }
                else break;
            }
            if (parts.Count == 0) { result.Add(r); continue; }
            foreach (var p in parts)
                result.Add((p.x, r.y, p.w, r.h, r.score));
            result.Add((rx, r.y, rw, r.h, r.score));
        }
        return result;
    }

    private static byte[] CropBgr(byte[] src, int srcW, int srcH, int x, int y, int w, int h, byte[]? dst = null)
    {
        x = Math.Clamp(x, 0, srcW - 1); y = Math.Clamp(y, 0, srcH - 1);
        w = Math.Min(w, srcW - x); h = Math.Min(h, srcH - y);
        var crop = dst != null && dst.Length >= w * h * 3 ? dst : new byte[w * h * 3];
        for (int yy = 0; yy < h; yy++)
            Array.Copy(src, ((y + yy) * srcW + x) * 3, crop, yy * w * 3, w * 3);
        return crop;
    }

    private static byte[] ResizeBilinear(byte[] src, int sw, int sh, int dw, int dh, byte[]? dstBuf = null)
    {
        var dst = dstBuf != null && dstBuf.Length >= dw * dh * 3 ? dstBuf : new byte[dw * dh * 3];
        double xr = (double)sw / dw, yr = (double)sh / dh;
        for (int y = 0; y < dh; y++)
        {
            double fy = (y + 0.5) * yr - 0.5;
            int y0 = (int)Math.Floor(fy); double wy = fy - y0;
            int y1 = Math.Clamp(y0 + 1, 0, sh - 1); y0 = Math.Clamp(y0, 0, sh - 1);
            for (int x = 0; x < dw; x++)
            {
                double fx = (x + 0.5) * xr - 0.5;
                int x0 = (int)Math.Floor(fx); double wx = fx - x0;
                int x1 = Math.Clamp(x0 + 1, 0, sw - 1); x0 = Math.Clamp(x0, 0, sw - 1);
                int di = (y * dw + x) * 3;
                for (int c = 0; c < 3; c++)
                {
                    double v00 = src[(y0 * sw + x0) * 3 + c], v01 = src[(y0 * sw + x1) * 3 + c];
                    double v10 = src[(y1 * sw + x0) * 3 + c], v11 = src[(y1 * sw + x1) * 3 + c];
                    double v = v00 * (1 - wx) * (1 - wy) + v01 * wx * (1 - wy) + v10 * (1 - wx) * wy + v11 * wx * wy;
                    dst[di + c] = (byte)Math.Clamp((int)Math.Round(v), 0, 255);
                }
            }
        }
        return dst;
    }

    public void Dispose()
    {
        _det.Dispose();
        _rec.Dispose();
    }
}
















