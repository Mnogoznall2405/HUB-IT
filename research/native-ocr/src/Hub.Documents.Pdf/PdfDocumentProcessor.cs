using System.Diagnostics;
using Hub.Documents.Ocr;
using PDFtoImage;
using UglyToad.PdfPig;

namespace Hub.Documents.Pdf;

// PDF page processing pipeline extracted from research bench — every design decision
// is evidence-backed in research/native-ocr/SESSION_STATE.md (temp collisions, memory,
// coordinate transforms, decision matrix thresholds).

public sealed record PdfPipelineOptions
{
    public int Dpi { get; init; } = 200;
    public int MaxPages { get; init; } = 500;          // hard cap regardless of caller
    public long MaxPdfBytes { get; init; } = 100L * 1024 * 1024;
    public double MaxRenderMegapixels { get; init; } = 100.0;
    public double MinTextValidity { get; init; } = 0.30;   // dictionary-validity floor for electronic text
    public int MinUsableChars { get; init; } = 100;
    public double ScanRegionCoverage { get; init; } = 0.25;
}

public sealed class PdfPageLine
{
    public string Text { get; set; } = "";
    public double XPdf { get; set; }   // PDF points, bottom-left origin
    public double YPdf { get; set; }
    public double WPdf { get; set; }
    public double HPdf { get; set; }
    public double XPx { get; set; }    // original image pixels (inverse-mapped)
    public double YPx { get; set; }
}

public sealed class PdfPageResult
{
    public int Page { get; set; }
    public string Method { get; set; } = "";   // text-layer | ocr | text-layer+ocr | skipped-pixel-limit
    public string Text { get; set; } = "";
    public string[] Warnings { get; set; } = [];
    public int NativeChars { get; set; }
    public double NativeValidity { get; set; }
    public double ImageCoverage { get; set; }
    public double OrientationDegrees { get; set; }
    public double SkewDegrees { get; set; }
    public double PageWidthPt { get; set; }
    public double PageHeightPt { get; set; }
    public double PageRotation { get; set; }
    public int RenderDpi { get; set; }
    public PdfPageLine[] Lines { get; set; } = [];
    public double ElapsedMs { get; set; }
    public TableGrid? Table { get; set; }
}

public sealed class PdfDocumentProcessor : IDisposable
{
    private readonly LiteOcrEngine _engine;
    private readonly PdfPipelineOptions _options;

    public PdfDocumentProcessor(LiteOcrEngine engine, PdfPipelineOptions? options = null)
    {
        _engine = engine;
        _options = options ?? new PdfPipelineOptions();
    }

    // Process a whole PDF. Pages are yielded in order; caller controls enumeration.
    // Temp render files go to a unique per-call directory, guaranteed cleanup in finally.
    // eager evaluation: lazy yield+finally would not guarantee temp cleanup under
    // partial enumeration — MaxPages is hard-capped so materialization is bounded
    public IReadOnlyList<PdfPageResult> Process(byte[] pdfBytes, CancellationToken cancellationToken = default)
    {
        if (pdfBytes.Length > _options.MaxPdfBytes)
            throw new InvalidDataException($"PDF exceeds {_options.MaxPdfBytes / 1024 / 1024} MB limit");

        var results = new List<PdfPageResult>();
        var tmpDir = Path.Combine(Path.GetTempPath(), "hubdocpdf-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tmpDir);
        try
        {
            using var doc = PdfDocument.Open(pdfBytes);
            foreach (var page in doc.GetPages().Take(_options.MaxPages))
            {
                cancellationToken.ThrowIfCancellationRequested();
                results.Add(ProcessPage(page, pdfBytes, tmpDir));
            }
        }
        finally
        {
            try { if (Directory.Exists(tmpDir)) Directory.Delete(tmpDir, recursive: true); } catch { }
        }
        return results;
    }

    private PdfPageResult ProcessPage(UglyToad.PdfPig.Content.Page page, byte[] pdfBytes, string tmpDir)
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

        double pageArea = page.Width * page.Height;
        double imgArea = 0;
        foreach (var img in page.GetImages())
        {
            try { imgArea += img.Bounds.Width * img.Bounds.Height; } catch { }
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

        if (hasUsableText && !hasScanRegions)
        {
            result.Method = "text-layer";
            result.Text = nativeText;
        }
        else
        {
            // pixel-bomb guard before render
            double scaleCheck = _options.Dpi / 72.0;
            double pxW = page.Width * scaleCheck, pxH = page.Height * scaleCheck;
            if (pxW * pxH > _options.MaxRenderMegapixels * 1_000_000 || pxW * pxH * 3 > 600_000_000)
            {
                warnings.Add($"page render skipped: {pxW:F0}x{pxH:F0}px exceeds pixel/memory limits");
                result.Method = "skipped-pixel-limit";
                result.Warnings = warnings.ToArray();
                result.ElapsedMs = sw.Elapsed.TotalMilliseconds;
                return result;
            }

            var png = Path.Combine(tmpDir, $"p{page.Number}.png");
            Conversion.SavePng(png, pdfBytes, page.Number - 1, options: new RenderOptions { Dpi = _options.Dpi });
            var ocrLines = _engine.Recognize(png, out var transform);
            try { File.Delete(png); } catch { }

            result.RenderDpi = _options.Dpi;
            result.OrientationDegrees = transform.OrientationDegrees;
            result.SkewDegrees = Math.Round(transform.SkewDegrees, 2);

            var ocrText = string.Join("\n", ocrLines.Select(l => l.Text));
            double scale = 72.0 / _options.Dpi;
            double imgH = transform.HeightPx;
            if (transform.OrientationDegrees == 90 || transform.OrientationDegrees == 270)
                imgH = transform.WidthPx;
            result.Lines = ocrLines.Take(500).Select(l =>
            {
                var (ox, oy) = transform.InverseMap(l.X, l.Y);
                return new PdfPageLine
                {
                    Text = l.Text,
                    XPdf = Math.Round(ox * scale, 2),
                    YPdf = Math.Round((imgH - oy) * scale, 2),
                    WPdf = Math.Round(l.Width * scale, 2),
                    HPdf = Math.Round(l.Height * scale, 2),
                    XPx = Math.Round(ox, 1),
                    YPx = Math.Round(oy, 1)
                };
            }).ToArray();
            result.Table = TableExtractor.ExtractTable(ocrLines);

            if (hasUsableText)
            {
                result.Method = "text-layer+ocr";
                result.Text = nativeText + "\n[ocr-scan-regions]\n" + ocrText;
                warnings.Add("page has electronic text plus scanned regions (possible scanned tables); both extracted");
            }
            else
            {
                result.Method = "ocr";
                result.Text = ocrText;
                if (nativeChars > _options.MinUsableChars && nativeValidity < _options.MinTextValidity)
                    warnings.Add($"native text layer present but low dictionary-validity {nativeValidity:F2} — damaged/incomplete layer, fell back to OCR");
            }
        }

        result.Warnings = warnings.ToArray();
        result.ElapsedMs = sw.Elapsed.TotalMilliseconds;
        return result;
    }

    public void Dispose()
    {
        // engine is owned by the caller — nothing to dispose here
    }
}
