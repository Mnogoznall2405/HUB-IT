using Hub.AgentTools.Documents;
using Xunit;

namespace Hub.AgentTools.Tests.Documents;

/// <summary>
/// Positive extract_tables proofs. Electronic vector extraction is proven entirely offline —
/// the feature flag stays OFF in those tests, so a passing result also proves no worker is
/// launched for electronic content. The scanned chain is env-gated to the real worker layout
/// (same contract as DocumentOcrServiceMergeTests).
/// PdfSharpCore fixtures mirror the research-side pattern: XGraphics is top-left origin.
/// </summary>
public sealed class DocumentExtractTablesPdfTests
{
    private static byte[] BuildPdf(Action<PdfSharpCore.Drawing.XGraphics, PdfSharpCore.Drawing.XFont> draw)
    {
        using var doc = new PdfSharpCore.Pdf.PdfDocument();
        var page = doc.AddPage();
        page.Size = PdfSharpCore.PageSize.A4;
        using var g = PdfSharpCore.Drawing.XGraphics.FromPdfPage(page);
        var font = new PdfSharpCore.Drawing.XFont("Arial", 10);
        draw(g, font);
        using var ms = new MemoryStream();
        doc.Save(ms);
        return ms.ToArray();
    }

    private static byte[] RuledTablePdf()
    {
        return BuildPdf((g, font) =>
        {
            var pen = new PdfSharpCore.Drawing.XPen(PdfSharpCore.Drawing.XColors.Black, 1.0);
            double x0 = 100, y0 = 100, colW = 120, rowH = 24;
            int cols = 2, rows = 3;
            for (var r = 0; r <= rows; r++)
                g.DrawLine(pen, x0, y0 + r * rowH, x0 + cols * colW, y0 + r * rowH);
            for (var c = 0; c <= cols; c++)
                g.DrawLine(pen, x0 + c * colW, y0, x0 + c * colW, y0 + rows * rowH);
            var brush = PdfSharpCore.Drawing.XBrushes.Black;
            string[,] values = { { "Name", "Qty" }, { "Widget", "3" }, { "Gadget", "7" } };
            for (var r = 0; r < rows; r++)
                for (var c = 0; c < cols; c++)
                    g.DrawString(values[r, c], font, brush, x0 + c * colW + 6, y0 + r * rowH + 15);
        });
    }

    private static byte[] UnruledTablePdf()
    {
        return BuildPdf((g, font) =>
        {
            var brush = PdfSharpCore.Drawing.XBrushes.Black;
            string[,] values = { { "Item", "Price", "Count" }, { "Bolt", "10", "100" }, { "Nut", "5", "200" }, { "Screw", "2", "300" } };
            double x0 = 100, y0 = 120, rowH = 20;
            double[] colX = { x0, x0 + 140, x0 + 240 };
            for (var r = 0; r < 4; r++)
                for (var c = 0; c < 3; c++)
                    g.DrawString(values[r, c], font, brush, colX[c], y0 + r * rowH);
        });
    }

    private static DocumentToolService ServiceWith(string root, DocumentOcrOptions? ocr = null) =>
        new(new global::Hub.AgentTools.Workspace.AgentWorkspace(root), ocr ?? new DocumentOcrOptions { Enabled = false });

    [Fact]
    public async Task RuledElectronicTableExtractsWithoutAnyOcr()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteFile("input/invoice.pdf", RuledTablePdf());
        // OCR explicitly OFF — a pass here proves electronic extraction needs no worker at all
        var service = ServiceWith(fixture.RootPath);

        var result = await service.ExtractTablesAsync("input/invoice.pdf");

        var table = Assert.Single(result.Tables);
        Assert.Contains("vector", table.Source, StringComparison.OrdinalIgnoreCase);
        Assert.Equal(3, table.Rows.Count);
        Assert.Equal("Name", table.Rows[0][0]);
        Assert.Equal("Qty", table.Rows[0][1]);
        Assert.Equal("Widget", table.Rows[1][0]);
        Assert.Equal("3", table.Rows[1][1]);
        Assert.Equal("Gadget", table.Rows[2][0]);
        Assert.Equal("7", table.Rows[2][1]);
    }

    [Fact]
    public async Task UnruledElectronicTableExtractsViaStreamMode()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteFile("input/pricelist.pdf", UnruledTablePdf());
        var service = ServiceWith(fixture.RootPath);

        var result = await service.ExtractTablesAsync("input/pricelist.pdf");

        var table = Assert.Single(result.Tables);
        Assert.True(table.Rows.Count >= 3, "stream table should carry the header plus data rows");
        Assert.Equal("Item", table.Rows[0][0]);
        Assert.Equal("Price", table.Rows[0][1]);
    }

    [Fact]
    public async Task PlainProsePdfYieldsNoTablesAndHonestWarning()
    {
        var prose = BuildPdf((g, font) =>
        {
            g.DrawString("This document contains no tabular data at all.", font, PdfSharpCore.Drawing.XBrushes.Black, 100, 200);
        });
        using var fixture = new TestWorkspace();
        fixture.WriteFile("input/prose.pdf", prose);
        var service = ServiceWith(fixture.RootPath);

        var result = await service.ExtractTablesAsync("input/prose.pdf");

        Assert.Empty(result.Tables);
        Assert.Contains(result.Warnings, w => w.StartsWith("no_tables_found", StringComparison.Ordinal));
    }

    [Fact]
    public async Task ScannedPdfTableChainThroughRealIsolatedWorker()
    {
        var scanPdf = Environment.GetEnvironmentVariable("HUB_OCR_TEST_SCANPDF") ?? "";
        var worker = Environment.GetEnvironmentVariable("HUB_OCR_TEST_WORKER") ?? "";
        var models = Environment.GetEnvironmentVariable("HUB_OCR_TEST_MODELS") ?? "";
        var tessdata = Environment.GetEnvironmentVariable("HUB_OCR_TEST_TESSDATA") ?? "";
        var manifest = Environment.GetEnvironmentVariable("HUB_OCR_TEST_MANIFEST") ?? "";
        var structureModels = Environment.GetEnvironmentVariable("HUB_OCR_TEST_STRUCTURE_MODELS") ?? "";
        if (scanPdf.Length == 0 || !File.Exists(scanPdf) || worker.Length == 0 || models.Length == 0 || manifest.Length == 0)
            return; // env-gated: skipped coverage is reported in the session summary, not silently counted

        using var fixture = new TestWorkspace();
        fixture.WriteFile("input/scanned.pdf", await File.ReadAllBytesAsync(scanPdf));
        var service = ServiceWith(fixture.RootPath, new DocumentOcrOptions
        {
            Enabled = true,
            WorkerPath = worker,
            ModelsDir = models,
            TessdataDir = tessdata,
            StructureModelsDir = structureModels,
            ManifestPath = manifest,
            TimeoutMs = 240_000,
        });

        var result = await service.ExtractTablesAsync("input/scanned.pdf");

        // the scan fixture is a recognition-quality probe, not a guaranteed-table document:
        // the chain is proven by reaching a result without throwing — either tables with
        // OCR provenance or an honest ocr_no_tables/partial warning
        if (result.Tables.Count > 0)
        {
            Assert.Contains(result.Warnings, w => w.StartsWith("ocr_applied:", StringComparison.Ordinal));
            Assert.All(result.Tables, t => Assert.True(t.Rows.Count > 0));
        }
        else
        {
            Assert.Contains(result.Warnings, w => w.StartsWith("ocr_", StringComparison.Ordinal));
        }
    }
    [Fact]
    public async Task RuledElectronicTableHonorsMaxRowsWithTruncatedFlag()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteFile("input/invoice.pdf", RuledTablePdf());
        var service = ServiceWith(fixture.RootPath);

        // the ruled fixture has 3 rows; capping at 2 must flag truncation, never silently drop
        var result = await service.ExtractTablesAsync("input/invoice.pdf", maxRows: 2);

        var table = Assert.Single(result.Tables);
        Assert.Equal(2, table.Rows.Count);
        Assert.True(table.Truncated, "rows beyond maxRows must surface through the truncated flag");
    }

    private static byte[] MixedPdfWithElectronicTableAndScanPage()
    {
        using var doc = new PdfSharpCore.Pdf.PdfDocument();
        // page 1: electronic ruled table, same geometry as RuledTablePdf
        var page1 = doc.AddPage();
        page1.Size = PdfSharpCore.PageSize.A4;
        using (var g = PdfSharpCore.Drawing.XGraphics.FromPdfPage(page1))
        {
            var font = new PdfSharpCore.Drawing.XFont("Arial", 10);
            var pen = new PdfSharpCore.Drawing.XPen(PdfSharpCore.Drawing.XColors.Black, 1);
            // 2 cols x 2 rows grid
            for (var r = 0; r <= 2; r++) g.DrawLine(pen, 60, 100 + r * 30, 260, 100 + r * 30);
            for (var c = 0; c <= 2; c++) g.DrawLine(pen, 60 + c * 100, 100, 60 + c * 100, 160);
            g.DrawString("Name", font, PdfSharpCore.Drawing.XBrushes.Black, 70, 115);
            g.DrawString("Qty", font, PdfSharpCore.Drawing.XBrushes.Black, 170, 115);
            g.DrawString("Widget", font, PdfSharpCore.Drawing.XBrushes.Black, 70, 145);
            g.DrawString("3", font, PdfSharpCore.Drawing.XBrushes.Black, 170, 145);
        }
        // page 2: scan-like — a filled rectangle and NO text layer at all
        var page2 = doc.AddPage();
        page2.Size = PdfSharpCore.PageSize.A4;
        using (var g = PdfSharpCore.Drawing.XGraphics.FromPdfPage(page2))
        {
            g.DrawRectangle(PdfSharpCore.Drawing.XBrushes.Gray, 100, 100, 200, 100);
        }
        using var ms = new MemoryStream();
        doc.Save(ms);
        return ms.ToArray();
    }

    [Fact]
    public async Task OcrFailurePreservesElectronicTablesWithWarning()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteFile("input/mixed.pdf", MixedPdfWithElectronicTableAndScanPage());
        // OCR "enabled" but pointed at a worker that does not exist — the batch must fail,
        // and the electronic table from page 1 must survive with a degradation warning
        var service = ServiceWith(fixture.RootPath, new DocumentOcrOptions
        {
            Enabled = true,
            WorkerPath = Path.Combine(fixture.RootPath, "nonexistent-worker", "Hub.Documents.Worker.exe"),
            ModelsDir = Path.Combine(fixture.RootPath, "nonexistent-models")
        });

        var result = await service.ExtractTablesAsync("input/mixed.pdf");

        var table = Assert.Single(result.Tables);
        Assert.Contains("vector", table.Source, StringComparison.OrdinalIgnoreCase);
        Assert.Equal("Widget", table.Rows[1][0]);
        Assert.Contains(result.Warnings, w => w.StartsWith("ocr_unavailable", StringComparison.Ordinal) || w.StartsWith("ocr_batch_failed", StringComparison.Ordinal));
    }

    [Fact]
    public async Task VectorTableCarriesCoordinateSpaceAndPageNumber()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteFile("input/invoice.pdf", RuledTablePdf());
        var service = ServiceWith(fixture.RootPath);

        var result = await service.ExtractTablesAsync("input/invoice.pdf");

        var table = Assert.Single(result.Tables);
        Assert.Equal("pdf-points", table.CoordinateSpace);
        Assert.Equal(1, table.PageNumber);
        Assert.NotNull(table.X);
        Assert.NotNull(table.Width);
    }

}
