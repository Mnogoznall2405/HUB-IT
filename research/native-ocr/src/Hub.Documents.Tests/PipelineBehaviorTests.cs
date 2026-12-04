using Hub.Documents.Pdf;
using Xunit;

namespace Hub.Documents.Tests;

// behavioral tests for the production PDF pipeline — valid documents, real failure
// modes. What E2E would miss: these exercise library-internal geometry and limit
// clamping that cannot be observed through the worker CLI without model files.
public class PipelineBehaviorTests
{
    private static byte[] GenerateTextPdf(int pages)
    {
        using var doc = new PdfSharpCore.Pdf.PdfDocument();
        var font = new PdfSharpCore.Drawing.XFont("Arial", 11);
        for (int i = 0; i < pages; i++)
        {
            var pg = doc.AddPage();
            using var g = PdfSharpCore.Drawing.XGraphics.FromPdfPage(pg);
            g.DrawString($"Page {i + 1} electronic text layer with enough valid characters to be usable for the pipeline decision matrix.", font, PdfSharpCore.Drawing.XBrushes.Black, 60, 60);
            g.DrawString("Additional paragraph of electronic document text pushing the alphanumeric count beyond the usability threshold.", font, PdfSharpCore.Drawing.XBrushes.Black, 60, 80);
        }
        using var ms = new MemoryStream();
        doc.Save(ms);
        return ms.ToArray();
    }

    [Fact]
    public void Cancellation_DuringValidDocumentProcessing_ThrowsOperationCanceled()
    {
        // valid document, cancellation mid-flight — the previous test used garbage bytes
        // (parse failure, not cancellation) and asserted ThrowsAny (defect V3.0-6)
        var pdf = GenerateTextPdf(3000);
        var processor = new PdfDocumentProcessor((Hub.Documents.Ocr.LiteOcrEngine)null!);
        using var cts = new CancellationTokenSource();
        cts.CancelAfter(TimeSpan.FromMilliseconds(15));
        // must be exactly OperationCanceledException (or subclass), not a wrapped failure
        Assert.Throws<OperationCanceledException>(() => processor.Process(pdf, cts.Token));
    }

    [Fact]
    public void TextLayerPdf_ProcessesWithoutOcr()
    {
        var pdf = GenerateTextPdf(3);
        var processor = new PdfDocumentProcessor((Hub.Documents.Ocr.LiteOcrEngine)null!);
        // text-layer pages never touch the engine — a null engine proves the fast path
        var results = processor.Process(pdf);
        Assert.Equal(3, results.Count);
        Assert.All(results, r => Assert.Equal("text-layer", r.Method));
        Assert.Contains("electronic text layer", results[0].Text);
    }

    [Fact]
    public void HardLimits_CallerValuesAreClamped()
    {
        // insane caller values must not bypass hard ceilings (defect V3.0-5)
        var insane = new PdfPipelineOptions
        {
            MaxPages = int.MaxValue,
            Dpi = 10_000,
            MaxPdfBytes = long.MaxValue,
            MaxRenderMegapixels = 1e9,
            MaxLinesPerPage = int.MaxValue,
            MaxPageTextChars = int.MaxValue,
        }.Clamped();
        Assert.Equal(PdfPipelineOptions.HardMaxPages, insane.MaxPages);
        Assert.Equal(PdfPipelineOptions.HardMaxDpi, insane.Dpi);
        Assert.Equal(PdfPipelineOptions.HardMaxPdfBytes, insane.MaxPdfBytes);
        Assert.Equal(PdfPipelineOptions.HardMaxRenderMegapixels, insane.MaxRenderMegapixels);
        Assert.Equal(PdfPipelineOptions.HardMaxLinesPerPage, insane.MaxLinesPerPage);
        Assert.Equal(PdfPipelineOptions.HardMaxPageTextChars, insane.MaxPageTextChars);
    }

    [Fact]
    public void ScanRegionDedup_DropsLinesOutsideRegions()
    {
        var regions = new List<(double x, double y, double w, double h)> { (60, 420, 475, 400) };
        var lines = new[]
        {
            new PdfPageLine { Text = "inside scan", XPdf = 100, YPdf = 500, WPdf = 80, HPdf = 12 },
            new PdfPageLine { Text = "native duplicate", XPdf = 100, YPdf = 100, WPdf = 80, HPdf = 12 },
        };
        var kept = SpatialDedup.FilterLinesToRegions(lines, regions, out int dropped);
        Assert.Single(kept);
        Assert.Equal("inside scan", kept[0].Text);
        Assert.Equal(1, dropped);
    }

    [Fact]
    public void ScanRegionDedup_MarginCatchesEdgeLines()
    {
        // line slightly outside the strict region but within the expansion margin is kept —
        // OCR boxes are approximate and rarely align exactly with image bounds
        var regions = new List<(double x, double y, double w, double h)> { (100, 100, 200, 100) };
        var lines = new[]
        {
            new PdfPageLine { Text = "edge", XPdf = 97, YPdf = 103, WPdf = 10, HPdf = 8 },  // starts 3pt before region
        };
        var kept = SpatialDedup.FilterLinesToRegions(lines, regions, out int dropped, marginPt: 6);
        Assert.Single(kept);
        Assert.Equal(0, dropped);
    }

    [Fact]
    public void PageRotation90_CoordinatesMapToUserSpace()
    {
        // user space 595x842 (A4 portrait), page rotated 90 CW for display.
        // forward mapping derived in PdfDocumentProcessor: xd = uy, yd = uw - ux.
        // a box at user (60,700,100,20) displays at x=700, y=595-60-100=435 (w/h swap in view)
        // inverse must recover the user box
        var (x, y, w, h) = PdfDocumentProcessor.UndoPageRotation(700, 435, 20, 100, 90, 595, 842);
        Assert.Equal(60, x, 1);
        Assert.Equal(700, y, 1);
        Assert.Equal(100, w, 1);
        Assert.Equal(20, h, 1);
    }

    [Fact]
    public void PageRotation180_CoordinatesMapToUserSpace()
    {
        // forward 180: xd = uw - ux, yd = uh - uy. box user(60,700,100,20) displays at
        // xd = 595-60-100 = 435, yd = 842-700-20 = 122, same w/h
        var (x, y, w, h) = PdfDocumentProcessor.UndoPageRotation(435, 122, 100, 20, 180, 595, 842);
        Assert.Equal(60, x, 1);
        Assert.Equal(700, y, 1);
        Assert.Equal(100, w, 1);
        Assert.Equal(20, h, 1);
    }

    [Fact]
    public void PageRotation270_CoordinatesMapToUserSpace()
    {
        // forward 270 CW: xd = uh - uy - vh?, derive: xd = uh - uy (box top), yd = ux.
        // box user(60,700,100,20): display x = 842-700-20 = 122, y = 60, dims swapped
        var (x, y, w, h) = PdfDocumentProcessor.UndoPageRotation(122, 60, 20, 100, 270, 595, 842);
        Assert.Equal(60, x, 1);
        Assert.Equal(700, y, 1);
        Assert.Equal(100, w, 1);
        Assert.Equal(20, h, 1);
    }

    [Fact]
    public void HugeMediaBox_RejectedBeforeRasterization()
    {
        // 20_000 x 20_000 pt at 200 dpi would allocate billions of pixels. The blank page
        // has no usable text layer, so any missing pre-render guard reaches rasterization;
        // a null engine additionally proves OCR never starts.
        using var doc = new PdfSharpCore.Pdf.PdfDocument();
        var page = doc.AddPage();
        page.Size = PdfSharpCore.PageSize.A4;
        page.MediaBox = new PdfSharpCore.Pdf.PdfRectangle(
            new PdfSharpCore.Drawing.XPoint(0, 0),
            new PdfSharpCore.Drawing.XPoint(20_000, 20_000));
        using var ms = new MemoryStream();
        doc.Save(ms);

        var processor = new PdfDocumentProcessor((Hub.Documents.Ocr.LiteOcrEngine)null!,
            new PdfPipelineOptions { Dpi = 200 });
        var result = Assert.Single(processor.Process(ms.ToArray()));
        Assert.Equal("skipped-pixel-limit", result.Method);
        Assert.True(result.IsPartial);
        Assert.Contains("exceeds pixel/memory limits", Assert.Single(result.Warnings));
    }
}
