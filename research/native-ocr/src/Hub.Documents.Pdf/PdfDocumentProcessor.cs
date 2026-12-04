using System.Diagnostics;
using System.Runtime.CompilerServices;
using Hub.Documents.Ocr;
using PDFtoImage;
using UglyToad.PdfPig;

[assembly: InternalsVisibleTo("Hub.Documents.Tests")]

namespace Hub.Documents.Pdf;

// PDF page processing pipeline extracted from research bench — every design decision
// is evidence-backed in research/native-ocr/SESSION_STATE.md (temp collisions, memory,
// coordinate transforms, decision matrix thresholds).

public sealed record PdfPipelineOptions
{
    // hard ceilings — caller values can only tighten, never loosen (defect V3.0-5:
    // limits must not be bypassable through options or CLI)
    public const int HardMaxPages = 500;
    public const int HardMinDpi = 72;
    public const int HardMaxDpi = 400;
    public const long HardMaxPdfBytes = 100L * 1024 * 1024;
    public const double HardMaxRenderMegapixels = 100.0;
    public const int HardMaxLinesPerPage = 500;
    public const int HardMaxPageTextChars = 100_000;
    public const int HardMaxTableCells = 10_000;

    // explicit page selection (1-based). when set, exactly these pages are processed in
    // document order — never silently truncated; selection size is still hard-capped by
    // MaxPages. null means sequential processing up to MaxPages.
    public IReadOnlySet<int>? SelectedPages { get; init; }
    public int Dpi { get; init; } = 200;
    public int MaxPages { get; init; } = HardMaxPages;
    public long MaxPdfBytes { get; init; } = HardMaxPdfBytes;
    public double MaxRenderMegapixels { get; init; } = HardMaxRenderMegapixels;
    public double MinTextValidity { get; init; } = 0.30;   // dictionary-validity floor for electronic text
    public int MinUsableChars { get; init; } = 100;
    public double ScanRegionCoverage { get; init; } = 0.25;
    public int MaxLinesPerPage { get; init; } = HardMaxLinesPerPage;
    public int MaxPageTextChars { get; init; } = HardMaxPageTextChars;

    // clamped view used internally — hard limits cannot be bypassed
    internal PdfPipelineOptions Clamped() => new()
    {
        Dpi = Math.Clamp(Dpi, HardMinDpi, HardMaxDpi),
        MaxPages = Math.Clamp(MaxPages, 1, HardMaxPages),
        MaxPdfBytes = Math.Clamp(MaxPdfBytes, 1, HardMaxPdfBytes),
        MaxRenderMegapixels = Math.Clamp(MaxRenderMegapixels, 0.1, HardMaxRenderMegapixels),
        MinTextValidity = MinTextValidity,
        MinUsableChars = Math.Max(0, MinUsableChars),
        ScanRegionCoverage = ScanRegionCoverage,
        MaxLinesPerPage = Math.Clamp(MaxLinesPerPage, 1, HardMaxLinesPerPage),
        MaxPageTextChars = Math.Clamp(MaxPageTextChars, 100, HardMaxPageTextChars),
        SelectedPages = SelectedPages,
    };
}

// Shared pre-rasterization budget arithmetic. This is deliberately independent of a
// rendered bitmap: callers must be able to reject a pixel bomb before PDFtoImage allocates
// or decodes even one pixel.
public static class PdfRenderLimits
{
    public static bool ExceedsBudget(
        double pageWidthPt,
        double pageHeightPt,
        int dpi,
        double maxRenderMegapixels,
        out double pixelWidth,
        out double pixelHeight)
    {
        pixelWidth = 0;
        pixelHeight = 0;
        if (!double.IsFinite(pageWidthPt) || !double.IsFinite(pageHeightPt) ||
            pageWidthPt <= 0 || pageHeightPt <= 0)
            return true;
        double scale = dpi / 72.0;
        pixelWidth = pageWidthPt * scale;
        pixelHeight = pageHeightPt * scale;
        double pixels = pixelWidth * pixelHeight;
        return !double.IsFinite(pixels) ||
               pixels > maxRenderMegapixels * 1_000_000 ||
               pixels * 3 > 600_000_000;
    }
}

public sealed class PdfPageLine
{
    public string Text { get; set; } = "";       // corrected text (homoglyphs, spacing, respacing)
    public string RawText { get; set; } = "";    // raw recognizer output before post-processing
    public double? Confidence { get; set; }      // recognizer confidence when the engine exposes it
    public double XPdf { get; set; }   // PDF points, bottom-left origin, user space (page rotation undone)
    public double YPdf { get; set; }
    public double WPdf { get; set; }
    public double HPdf { get; set; }
    public double XPx { get; set; }    // original image pixels (inverse-mapped)
    public double YPx { get; set; }
}

public sealed class PdfPageResult
{
    public int Page { get; set; }
    public string Method { get; set; } = "";   // text-layer | ocr | scan-regions-ocr | skipped-pixel-limit | error
    public string Text { get; set; } = "";     // corrected text — primary output
    public string RawText { get; set; } = "";  // raw recognizer/native output before correction
    public string[] Warnings { get; set; } = [];
    public bool IsPartial { get; set; }        // true when content was dropped by limits or errors
    public int NativeChars { get; set; }
    public double NativeValidity { get; set; }
    public double ImageCoverage { get; set; }
    public double OrientationDegrees { get; set; }
    public double RespacerScore0 { get; set; }
    public double? GeoRatio { get; set; }
    public double? DetWr0 { get; set; }
    public double? DetWr90 { get; set; }
    public double Illum { get; set; }
    public double Noise { get; set; }
    public bool SauvolaGate { get; set; }
    public bool BinWon { get; set; }
    public string EscOutcome { get; set; } = "";
    public int BaseRects { get; set; }
    public int HiRects { get; set; }
    public double InkCov { get; set; }
    public double RespacerScoreBest { get; set; }
    public System.Collections.Generic.List<Hub.Documents.Ocr.StageTiming.Entry>? TimingEntries { get; set; }
        public bool DetectionFailed { get; set; }
        public bool DetectionEscalated { get; set; }
    public double SkewDegrees { get; set; }
    public double PageWidthPt { get; set; }
    public double PageHeightPt { get; set; }
    public double PageRotation { get; set; }
    public int RenderDpi { get; set; }
    public PdfPageLine[] Lines { get; set; } = [];
    public double ElapsedMs { get; set; }
    public TableGrid? Table { get; set; }
    // additive: every vector table detected on the electronic text layer, in reading order
    // (page top first). null when the page has no usable text layer or no tables were found.
    // Table mirrors the first entry for backward compatibility with the singular field.
    public List<TableGrid>? Tables { get; set; }
}

public sealed class PdfDocumentProcessor : IDisposable
{
    private readonly LiteOcrEngine? _engine;
    private readonly Func<LiteOcrEngine>? _engineFactory;
    private LiteOcrEngine? _lazyEngine;
    private readonly PdfPipelineOptions _options;
    private int _vectorCellsEmitted;

    public PdfDocumentProcessor(LiteOcrEngine engine, PdfPipelineOptions? options = null)
    {
        _engine = engine;
        _options = (options ?? new PdfPipelineOptions()).Clamped();
    }

    // lazy engine: models load only when the first page actually needs OCR. Pure
    // electronic-text PDFs — the common corporate case — never pay model load time
    // (~1-2 s cold start) or model RSS (~200+ MB). Ownership: factory-created engines
    // are disposed with the processor; caller-supplied engines remain caller-owned.
    public PdfDocumentProcessor(Func<LiteOcrEngine> engineFactory, PdfPipelineOptions? options = null)
    {
        _engineFactory = engineFactory;
        _options = (options ?? new PdfPipelineOptions()).Clamped();
    }

    private LiteOcrEngine GetEngine()
    {
        if (_engine != null) return _engine;
        _lazyEngine ??= _engineFactory!();
        return _lazyEngine;
    }

    // Process a whole PDF. Eager evaluation: lazy yield+finally would not guarantee temp
    // cleanup under partial enumeration — MaxPages is hard-capped so materialization is bounded.
    // Per-page errors are isolated: one bad page yields an error record, not a batch failure.
    public IReadOnlyList<PdfPageResult> Process(byte[] pdfBytes, CancellationToken cancellationToken = default)
        => ProcessStreaming(pdfBytes, cancellationToken).ToList();

    // streaming pipeline (P5): page results are produced lazily one at a time instead of
    // accumulating in a List for the document lifetime — consumers write output
    // incrementally and at most one result is alive per iteration. Semantics preserved
    // exactly: ordering, per-page error isolation, cancellation, tmpdir cleanup (the
    // try/finally runs when the enumerator completes or is disposed — foreach guarantees
    // disposal, including early break on output budget).
    public IEnumerable<PdfPageResult> ProcessStreaming(byte[] pdfBytes, CancellationToken cancellationToken = default)
        => ProcessStreaming(() => new MemoryStream(pdfBytes, writable: false), pdfBytes.Length, cancellationToken);

    // file-backed core (P0): the document is consumed lazily through independent
    // seekable streams — one for the PdfPig parse lifetime, one per page raster.
    // measured on a 68MB/100-page scan document: peak 78MB vs 203MB for the
    // byte[] pattern. openPdf must return a new positioned-at-zero seekable
    // stream per invocation; the processor owns disposal of every stream it opens.
    public IEnumerable<PdfPageResult> ProcessStreaming(Func<Stream> openPdf, long pdfLength, CancellationToken cancellationToken = default)
    {
        if (pdfLength > _options.MaxPdfBytes)
            throw new InvalidDataException($"PDF exceeds {_options.MaxPdfBytes / 1024 / 1024} MB limit");

        var tmpDir = Path.Combine(Path.GetTempPath(), "hubdocpdf-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tmpDir);
        _vectorCellsEmitted = 0;
        try
        {
            using var pigStream = openPdf();
            using var doc = PdfDocument.Open(pigStream);
            IEnumerable<UglyToad.PdfPig.Content.Page> pagesToProcess;
            if (_options.SelectedPages != null)
            {
                var wanted = _options.SelectedPages;
                if (wanted.Count > _options.MaxPages)
                    throw new InvalidDataException($"page selection of {wanted.Count} pages exceeds the {_options.MaxPages} page limit");
                var available = new HashSet<int>();
                foreach (var pg in doc.GetPages())
                    available.Add(pg.Number);
                var missingPages = wanted.Where(w => !available.Contains(w)).OrderBy(w => w).ToArray();
                if (missingPages.Length > 0)
                    throw new InvalidDataException($"requested pages do not exist in the document: {string.Join(",", missingPages)}");
                pagesToProcess = doc.GetPages().Where(pg => wanted.Contains(pg.Number));
            }
            else
            {
                pagesToProcess = doc.GetPages().Take(_options.MaxPages);
            }
            foreach (var page in pagesToProcess)
            {
                cancellationToken.ThrowIfCancellationRequested();
                // yield cannot appear inside try-with-catch in C# — the isolation wrapper
                // carries the try/catch; the outer try/finally may legally yield
                yield return ProcessPageIsolated(page, openPdf, tmpDir);
            }
        }
        finally
        {
            try { if (Directory.Exists(tmpDir)) Directory.Delete(tmpDir, recursive: true); } catch { }
        }
    }

    // SKBitmap (PDFtoImage renders BGRA8888) -> GDI+ Format32bppArgb: identical byte
    // order, so rows copy verbatim. Handles stride mismatch; no per-pixel conversion.
    // direct compaction of skia BGRA pixels into a tightly-packed BGR plane —
    // byte order B,G,R per pixel, rows top-to-bottom contiguous. identical to what
    // the LockBits 24bpp conversion produced: alpha is dropped, channels keep order.
    // stride-aware: skia RowBytes may exceed width*4.
    private static byte[] ExtractBgrPixels(SkiaSharp.SKBitmap src)
    {
        var dst = new byte[src.Width * src.Height * 3];
        ExtractBgrPixelsInto(src, dst);
        return dst;
    }

    private static void ExtractBgrPixelsInto(SkiaSharp.SKBitmap src, byte[] dst)
    {
        if (src.ColorType != SkiaSharp.SKColorType.Bgra8888)
            throw new InvalidOperationException($"unexpected SKBitmap color type {src.ColorType} — the extraction path assumes BGRA8888");
        int w = src.Width, h = src.Height;
        if (dst.Length < w * h * 3)
            throw new ArgumentException("destination plane smaller than width*height*3", nameof(dst));
        IntPtr srcPtr = src.GetPixels();
        int srcStride = src.RowBytes;
        unsafe
        {
            fixed (byte* dstBase = dst)
            {
                for (int y = 0; y < h; y++)
                {
                    byte* srow = (byte*)srcPtr + y * srcStride;
                    byte* drow = dstBase + y * w * 3;
                    for (int x = 0; x < w; x++)
                    {
                        drow[x * 3] = srow[x * 4];
                        drow[x * 3 + 1] = srow[x * 4 + 1];
                        drow[x * 3 + 2] = srow[x * 4 + 2];
                    }
                }
            }
        }
    }

    static System.Drawing.Bitmap CopyToGdiBitmap(SkiaSharp.SKBitmap src)
    {
        if (src.ColorType != SkiaSharp.SKColorType.Bgra8888)
            throw new InvalidOperationException($"unexpected SKBitmap color type {src.ColorType} — the copy path assumes BGRA8888 to match Format32bppArgb byte order");
        int w = src.Width, h = src.Height;
        var dst = new System.Drawing.Bitmap(w, h, System.Drawing.Imaging.PixelFormat.Format32bppArgb);
        var rect = new System.Drawing.Rectangle(0, 0, w, h);
        var data = dst.LockBits(rect, System.Drawing.Imaging.ImageLockMode.WriteOnly, System.Drawing.Imaging.PixelFormat.Format32bppArgb);
        try
        {
            IntPtr srcPtr = src.GetPixels();
            int srcStride = src.RowBytes;
            int dstStride = data.Stride;
            int rowBytes = w * 4;
            unsafe
            {
                for (int y = 0; y < h; y++)
                {
                    Buffer.MemoryCopy((byte*)srcPtr + y * srcStride, (byte*)data.Scan0 + y * dstStride, rowBytes, rowBytes);
                }
            }
        }
        finally
        {
            dst.UnlockBits(data);
        }
        return dst;
    }

    private PdfPageResult ProcessPageIsolated(UglyToad.PdfPig.Content.Page page, Func<Stream> openPdf, string tmpDir)
    {
        try
        {
            return ProcessPage(page, openPdf, tmpDir);
        }
        catch (OperationCanceledException) { throw; }
        catch (Exception ex) when (ex is not ModelIntegrityException)
        {
            // per-page isolation: record the failure explicitly, continue with other pages.
            // integrity failures are process-security failures and propagate instead.
            // partial output is always marked — silent gaps are forbidden
            return new PdfPageResult
            {
                Page = page.Number,
                Method = "error",
                IsPartial = true,
                Warnings = new[] { $"page processing failed: {ex.GetType().Name}: {ex.Message}" },
                PageWidthPt = page.Width,
                PageHeightPt = page.Height,
                PageRotation = page.Rotation.Value,
            };
        }
    }

    private PdfPageResult ProcessPage(UglyToad.PdfPig.Content.Page page, Func<Stream> openPdf, string tmpDir)
    {
        var sw = Stopwatch.StartNew();
        var warnings = new List<string>();
        var result = new PdfPageResult
        {
            Page = page.Number,
            PageWidthPt = page.Width,
            PageHeightPt = page.Height,
            PageRotation = page.Rotation.Value
        };

        var nativeText = page.Text ?? "";
        var nativeChars = nativeText.Count(char.IsLetterOrDigit);
        result.NativeChars = nativeChars;

        // embedded image regions in PDF user space (bottom-left origin) — used both for
        // coverage estimation and for restricting OCR output to scan regions on mixed pages
        double pageArea = page.Width * page.Height;
        double imgArea = 0;
        var scanRegions = new List<(double x, double y, double w, double h)>();
        foreach (var img in page.GetImages())
        {
            try
            {
                var b = img.Bounds;
                imgArea += b.Width * b.Height;
                scanRegions.Add((b.Left, b.Bottom, b.Width, b.Height));
            }
            catch { }
        }
        double imageCoverage = pageArea > 0 ? Math.Min(1.0, imgArea / pageArea) : 0;
        result.ImageCoverage = Math.Round(imageCoverage, 3);

        // dictionary-validity of the native text layer: damaged/incomplete layers score low
        double nativeValidity = 1.0;
        if (nativeChars > 0 && LiteOcrEngine.RespacerInstance != null)
        {
            int total = 0, valid = 0;
            foreach (var tok in nativeText.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries).Take(300))
            {
                var alpha = new string(tok.Where(char.IsLetter).ToArray());
                if (alpha.Length < 4) continue;
                total++;
                if (LiteOcrEngine.RespacerInstance.IsKnownWord(alpha.ToLowerInvariant())) valid++;
            }
            nativeValidity = total == 0 ? 0.5 : (double)valid / total;
        }
        result.NativeValidity = Math.Round(nativeValidity, 3);

        bool hasUsableText = nativeChars > _options.MinUsableChars && nativeValidity >= _options.MinTextValidity;
        bool hasScanRegions = imageCoverage > _options.ScanRegionCoverage;

        // vector table extraction runs on every page with a usable electronic text layer —
        // pure text-layer pages and mixed pages alike (scan regions themselves carry no
        // vector text). It is additive metadata: extraction failure must never cost the
        // page its text, so failures degrade to a warning with no tables. Results are
        // applied in the method branches below — the OCR branch computes its own heuristic
        // grid and must not clobber the vector one.
        List<TableGrid>? vectorTables = null;
        if (hasUsableText && _vectorCellsEmitted < PdfPipelineOptions.HardMaxTableCells)
        {
            try
            {
                var extracted = VectorTableExtractor.ExtractTables(page);
                foreach (var w in extracted.Warnings) warnings.Add("vector tables: " + w);
                if (extracted.Tables.Count > 0)
                {
                    var totalCells = extracted.Tables.Sum(t => t.Cells.Count);
                    if (_vectorCellsEmitted + totalCells > PdfPipelineOptions.HardMaxTableCells)
                    {
                        warnings.Add($"document table cell limit {PdfPipelineOptions.HardMaxTableCells} reached: page tables dropped");
                        result.IsPartial = true;
                    }
                    else
                    {
                        _vectorCellsEmitted += totalCells;
                        vectorTables = extracted.Tables.ToList();
                    }
                }
            }
            catch (Exception ex)
            {
                warnings.Add($"vector table extraction failed: {ex.GetType().Name}");
            }
        }

        if (hasUsableText && !hasScanRegions)
        {
            result.Method = "text-layer";
            result.RawText = nativeText;
            result.Text = LimitText(nativeText, result, warnings);
            result.Tables = vectorTables;
            result.Table = vectorTables?.Count > 0 ? vectorTables[0] : null;
        }
        else
        {
            // pixel-bomb guard before render: dimensions x DPI decide the allocation size;
            // the renderer must never run first and be checked afterwards
            if (PdfRenderLimits.ExceedsBudget(page.Width, page.Height, _options.Dpi,
                    _options.MaxRenderMegapixels, out var pxW, out var pxH))
            {
                warnings.Add($"page render skipped: {pxW:F0}x{pxH:F0}px exceeds pixel/memory limits");
                result.Method = "skipped-pixel-limit";
                result.IsPartial = true;
                result.Warnings = warnings.ToArray();
                result.ElapsedMs = sw.Elapsed.TotalMilliseconds;
                return result;
            }

            // dynamic headroom gate (P5): the static clamp above bounds dimensions, but
            // the machine's instantaneous memory state decides whether the render chain
            // (PDFium native BGRA + GDI copy + managed BGR ~= 11 bytes/pixel peak) can be
            // afforded right now. TotalAvailableMemoryBytes is the runtime's view of
            // memory the process may still claim; the floor keeps the host responsive.
            // explicit resource-limit degradation instead of an OOM taking down the job.
            {
                double px = pxW * pxH;
                long estimatedBytes = (long)(px * 11.0) + 16L * 1024 * 1024; // chain + inference headroom
                long floorBytes = 256L * 1024 * 1024; // keep-resident floor for host stability
                long available = GC.GetGCMemoryInfo().TotalAvailableMemoryBytes;
                if (available > 0 && estimatedBytes + floorBytes > available)
                {
                    warnings.Add($"page render deferred: resource-limit (need ~{estimatedBytes / 1048576}MB, available {available / 1048576}MB)");
                    result.Method = "skipped-resource-limit";
                    result.IsPartial = true;
                    result.Warnings = warnings.ToArray();
                    result.ElapsedMs = sw.Elapsed.TotalMilliseconds;
                    return result;
                }
            }

            // in-memory rendering: no temp PNG on disk — the render is piped through a
            // MemoryStream straight into the bitmap decoder. confidential document pixels
            // never touch the filesystem; temp-dir machinery stays as a safety net only.
            // direct-bitmap rendering (P4): PDFium pixels copy straight into the GDI+
            // bitmap — no PNG encode/decode roundtrip. The PNG path spent codec CPU on
            // ~35MB of pixels per page plus two codec copies purely as a serialization
            // format between two in-memory bitmaps of identical byte order (BGRA).
            List<Hub.Documents.Ocr.OcrLineRecord> ocrLines;
            OcrPageTransform transform;
            if (Environment.GetEnvironmentVariable("HUB_OCR_DIRECTRENDER") != "0" && PdfiumDirect.IsAvailable)
            {
                // experimental direct render (P1): pdfium renders BGR straight into a
                // pinned pool plane in one document session — no SKBitmap allocation,
                // no compaction copy, no ingestion copy. Render math bit-identical to
                // the PDFtoImage chain by probe; corpus byte-identity validated before
                // any default-change consideration.
                // single native handle per document: the session opens once on first
                // page and renders all pages through the same PDFium document —
                // no per-page xref/object re-parsing (P0 reuse investigation item)
                if (_directSession == null && !_directSessionFailed)
                {
                    try { _directSession = PdfiumDirect.Session.Open(openPdf()); }
                    catch { _directSessionFailed = true; _directSession = null; }
                }
            }
            // session open failure (or direct render disabled) degrades gracefully
            // to the PDFtoImage chain — malformed/password documents keep the exact
            // pre-direct behavior; the if/else complement keeps definite assignment
            if (_directSession != null)
            {
                var rendered = _directSession.RenderPage(
                    page.Number - 1, _options.Dpi,
                    need => Hub.Documents.Ocr.LiteOcrEngine.RentInputPlane(need),
                    plane => Hub.Documents.Ocr.LiteOcrEngine.ReturnInputPlane(plane));
                ocrLines = GetEngine().RecognizePixels(rendered.Plane, rendered.Width, rendered.Height, out transform, adoptInput: true);
                // adaptive small-text re-render (P3, measured): rows shorter than ~30px median
                // are upscaled into the fixed 48px recognition input — information-limited by
                // the render. dpi300 is the measured sweet spot on small-text table scans
                // (p11 chars 651->2930 garbage->coherent; dpi400 REGRESSES via orientation-
                // evidence collapse — do not raise the target without re-validation).
                // Cost: one re-render + re-recognition, paid only on small-text pages.
                // Winner selection mirrors the escalation cascade's zero-harm comparison.
                // Kill switch: HUB_OCR_ADAPTDPI=0.
                if (_options.Dpi < 300 && Environment.GetEnvironmentVariable("HUB_OCR_ADAPTDPI") != "0")
                {
                    // trigger v2 (validated shape): output-validity, not row height.
                    // Median row height was refuted as a trigger — most normal business
                    // documents have rows in the 10-26px band and recognize fine at dpi200.
                    // The rescue-needing signature is low-validity output itself: garbage
                    // fragment tokens (single letters) score 0.0 because no token reaches
                    // the 4-letter dictionary floor. Re-render is a second opinion at
                    // higher resolution, paid only on already-failing pages.
                    // trigger v3: chars-per-line fragmentation — the failure signature that
                    // actually separates the rescue class (p11: 250 lines/651 chars = 2.6 cpl;
                    // normal pages 13+). ValidityScore is structurally blind to fragment
                    // garbage (sub-4-letter tokens never count) — validity triggers are dead
                    // for this class; row-height is refuted by normal-corpus prevalence.
                    int trigChars = ocrLines.Sum(l => (l.Text ?? string.Empty).Length);
                    double cpl = ocrLines.Count > 0 ? (double)trigChars / ocrLines.Count : 0;
                    if (ocrLines.Count >= 8 && cpl > 0 && cpl < 5)
                    {
                        int baseChars = ocrLines.Sum(l => (l.Text ?? string.Empty).Length);
                        double baseScore = baseChars * Hub.Documents.Ocr.LiteOcrEngine.LinesValidityScore(ocrLines);
                        var rendered2 = _directSession.RenderPage(
                            page.Number - 1, 300,
                            need => Hub.Documents.Ocr.LiteOcrEngine.RentInputPlane(need),
                            plane => Hub.Documents.Ocr.LiteOcrEngine.ReturnInputPlane(plane));
                        var lines2 = GetEngine().RecognizePixels(rendered2.Plane, rendered2.Width, rendered2.Height, out var transform2, adoptInput: true);
                        int hiChars = lines2.Sum(l => (l.Text ?? string.Empty).Length);
                        double hiScore = hiChars * Hub.Documents.Ocr.LiteOcrEngine.LinesValidityScore(lines2);
                        if (hiChars > baseChars * 1.5 || hiScore > baseScore * 1.05)
                        {
                            ocrLines = lines2;
                            transform = transform2;
                        }
                    }
                }
            }
            else
            {
                            using (var renderStream = openPdf())
                using (var skBitmap = Conversion.ToImage(renderStream, page.Number - 1, leaveOpen: true, options: new RenderOptions { Dpi = _options.Dpi }))
                {
                    // low-copy path (P1): pixels compact straight out of the native skia
                    // bitmap into the managed BGR plane — the GDI bitmap and its copy are
                    // eliminated from the chain entirely (measured chain simplification:
                    // one copy instead of two, no 4-channel native intermediate).
                    // adoption path (P1): the input plane is rented from the engine pool,
                    // extraction compacts into it, and ownership transfers to the engine —
                    // eliminating the ingestion BlockCopy and making the plane zero-alloc
                    // steady-state (the pool reuses it across pages).
                    var bgr = Hub.Documents.Ocr.LiteOcrEngine.RentInputPlane(skBitmap.Width * skBitmap.Height * 3);
                    try
                    {
                        ExtractBgrPixelsInto(skBitmap, bgr);
                    }
                    catch
                    {
                        Hub.Documents.Ocr.LiteOcrEngine.ReturnInputPlane(bgr);
                        throw;
                    }
                    ocrLines = GetEngine().RecognizePixels(bgr, skBitmap.Width, skBitmap.Height, out transform, adoptInput: true);
                }

            }
            result.RenderDpi = _options.Dpi;
            result.OrientationDegrees = transform.OrientationDegrees;
            result.RespacerScore0 = transform.RespacerScore0;
        result.GeoRatio = transform.GeoRatio;
        result.DetWr0 = transform.DetWr0;
        result.DetWr90 = transform.DetWr90;
        result.Illum = transform.IlluminationUnevenness;
        result.Noise = transform.NoiseRatio;
        result.SauvolaGate = transform.SauvolaGate;
        result.BinWon = transform.BinWon;
        result.EscOutcome = transform.EscalationOutcome;
        result.BaseRects = transform.BaseRectCount;
        result.HiRects = transform.EscalationRectCount;
        result.InkCov = transform.InkCoverage;
            result.RespacerScoreBest = transform.RespacerScoreBest;
            result.TimingEntries = transform.TimingEntries;
            result.SkewDegrees = Math.Round(transform.SkewDegrees, 2);
            result.DetectionFailed = transform.DetectionFailed;
            result.DetectionEscalated = transform.DetectionEscalated;

            double scale = 72.0 / _options.Dpi;
            double imgH = transform.HeightPx;
            if (transform.OrientationDegrees == 90 || transform.OrientationDegrees == 270)
                imgH = transform.WidthPx;

            // inverse-map ALL FOUR corners of each line bounding box — single-point mapping
            // silently breaks width/height under 90/270 orientation (defect V3.0-7)
            var linesDropped = 0;
            var mapped = new List<PdfPageLine>();
            foreach (var l in ocrLines)
            {
                var (x0, y0) = transform.InverseMap(l.X, l.Y);
                var (x1, y1) = transform.InverseMap(l.X + l.Width, l.Y + l.Height);
                double ox = Math.Min(x0, x1), oy = Math.Min(y0, y1);
                double ow = Math.Abs(x1 - x0), oh = Math.Abs(y1 - y0);
                if (mapped.Count >= _options.MaxLinesPerPage) { linesDropped++; continue; }
                // image-space (rendered view) PDF points; rotation to user space applied below
                double vx = ox * scale, vy = (imgH - oy - oh) * scale;
                double vw = ow * scale, vh = oh * scale;
                var (ux, uy, uw, uh) = UndoPageRotation(vx, vy, vw, vh, page);
                mapped.Add(new PdfPageLine
                {
                    Text = l.Text,
                    RawText = l.RawText,
                    Confidence = l.Confidence,
                    XPdf = Math.Round(ux, 2),
                    YPdf = Math.Round(uy, 2),
                    WPdf = Math.Round(uw, 2),
                    HPdf = Math.Round(uh, 2),
                    XPx = Math.Round(ox, 1),
                    YPx = Math.Round(oy, 1)
                });
            }
            if (linesDropped > 0)
            {
                warnings.Add($"line limit {_options.MaxLinesPerPage} reached: {linesDropped} lines dropped");
                result.IsPartial = true;
            }
            result.Lines = mapped.ToArray();
            result.Table = TableExtractor.ExtractTable(ocrLines);

            var ocrText = string.Join("\n", ocrLines.Select(l => l.Text));
            var ocrRaw = string.Join("\n", ocrLines.Select(l => l.RawText));

            if (hasUsableText)
            {
                // mixed page: OCR is restricted to scan regions — lines whose PDF-space box
                // does not overlap any embedded image region duplicate the native text layer
                // (defect V3.0-1: mixed PDFs concatenated everything, duplicating text)
                var regional = SpatialDedup.FilterLinesToRegions(result.Lines, scanRegions, out int dropped);
                if (dropped > 0)
                    warnings.Add($"mixed page: {dropped} OCR lines outside scan regions dropped as duplicates of the text layer");
                result.Lines = regional;
                var regionalText = string.Join("\n", regional.Select(l => l.Text));
                var regionalRaw = string.Join("\n", regional.Select(l => l.RawText));
                result.Method = "scan-regions-ocr";
                result.RawText = nativeText + "\n[ocr-scan-regions]\n" + regionalRaw;
                result.Text = LimitText(nativeText + "\n" + regionalText, result, warnings);
                // the OCR heuristic grid is meaningless on region-restricted OCR output, but
                // vector tables extracted from the electronic text layer remain valid —
                // they describe the electronic content, not the scan regions
                result.Tables = vectorTables;
                result.Table = vectorTables?.Count > 0 ? vectorTables[0] : null;
                warnings.Add("page has electronic text plus scanned regions; OCR restricted to scan regions");
            }
            else
            {
                result.Method = "ocr";
                result.RawText = ocrRaw;
                result.Text = LimitText(ocrText, result, warnings);
                if (nativeChars > _options.MinUsableChars && nativeValidity < _options.MinTextValidity)
                    warnings.Add($"native text layer present but low dictionary-validity {nativeValidity:F2} — damaged/incomplete layer, fell back to OCR");
            }
        }

        result.Warnings = warnings.ToArray();
        result.ElapsedMs = sw.Elapsed.TotalMilliseconds;
        return result;
    }

    private string LimitText(string text, PdfPageResult result, List<string> warnings)
    {
        if (text.Length <= _options.MaxPageTextChars) return text;
        warnings.Add($"page text truncated to {_options.MaxPageTextChars} characters");
        result.IsPartial = true;
        return text[.._options.MaxPageTextChars];
    }

    // undo PDF page /Rotate: rendering shows the rotated view, PdfPig user space is
    // pre-rotation. Rotation in PDF is clockwise degrees. Input is a box in rendered-view
    // points (bottom-left origin of the rendered view); output is the box in user-space
    // points. For 90/270 the rendered view dimensions are swapped relative to CropBox.
    internal static (double x, double y, double w, double h) UndoPageRotation(
        double vx, double vy, double vw, double vh, UglyToad.PdfPig.Content.Page page)
    {
        int rot = ((int)page.Rotation.Value % 360 + 360) % 360;
        return UndoPageRotation(vx, vy, vw, vh, rot, page.CropBox.Bounds.Width, page.CropBox.Bounds.Height);
    }

    // pure-math core, unit-testable without PdfPig objects
    internal static (double x, double y, double w, double h) UndoPageRotation(
        double vx, double vy, double vw, double vh, int rotation, double userWidth, double userHeight)
    {
        int rot = ((rotation % 360) + 360) % 360;
        if (rot == 0) return (vx, vy, vw, vh);
        double uw = userWidth, uh = userHeight;
        // map all four corners through the inverse rotation, take axis-aligned bounds
        Span<(double x, double y)> corners = stackalloc (double, double)[4];
        corners[0] = (vx, vy); corners[1] = (vx + vw, vy);
        corners[2] = (vx, vy + vh); corners[3] = (vx + vw, vy + vh);
        double minX = double.MaxValue, minY = double.MaxValue, maxX = double.MinValue, maxY = double.MinValue;
        foreach (var (cx, cy) in corners)
        {
            var (ux, uy) = rot switch
            {
                // display is user rotated 90 CW: xd = uy, yd = (uw) - ux  =>  ux = uw - yd, uy = xd
                90 => (uw - cy, cx),
                // 180: xd = uw - ux, yd = uh - uy  =>  ux = uw - xd, uy = uh - yd
                180 => (uw - cx, uh - cy),
                // 270 CW: xd = (uh) - uy, yd = ux  =>  ux = yd, uy = uh - xd
                _ => (cy, uh - cx),
            };
            minX = Math.Min(minX, ux); maxX = Math.Max(maxX, ux);
            minY = Math.Min(minY, uy); maxY = Math.Max(maxY, uy);
        }
        return (minX, minY, maxX - minX, maxY - minY);
    }

    private PdfiumDirect.Session? _directSession;
    private bool _directSessionFailed;

    public void Dispose()
    {
        _directSession?.Dispose();
        // caller-supplied engines are caller-owned; factory-created engines are ours
        _lazyEngine?.Dispose();
    }
}

// spatial restriction of OCR output to scan regions — pure geometry, unit-testable
public static class SpatialDedup
{
    // keep only lines whose center or majority overlap at least one scan region.
    // regions are expanded by a small margin: OCR boxes are approximate and scan
    // edges rarely align exactly with image bounds.
    public static PdfPageLine[] FilterLinesToRegions(
        PdfPageLine[] lines,
        List<(double x, double y, double w, double h)> regions,
        out int dropped,
        double marginPt = 6.0)
    {
        var kept = new List<PdfPageLine>(lines.Length);
        int drop = 0;
        foreach (var l in lines)
        {
            bool overlaps = false;
            foreach (var (rx, ry, rw, rh) in regions)
            {
                double ex = rx - marginPt, ey = ry - marginPt, ew = rw + 2 * marginPt, eh = rh + 2 * marginPt;
                // intersection test between line box and expanded region
                bool hit = l.XPdf < ex + ew && l.XPdf + l.WPdf > ex &&
                           l.YPdf < ey + eh && l.YPdf + l.HPdf > ey;
                if (hit) { overlaps = true; break; }
            }
            if (overlaps) kept.Add(l); else drop++;
        }
        dropped = drop;
        return kept.ToArray();
    }
}
