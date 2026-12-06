using Hub.AgentTools.Documents;
using Hub.AgentTools.Workspace;
using UglyToad.PdfPig.Writer;
using Xunit;

namespace Hub.AgentTools.Tests.Documents;

/// <summary>
/// Boundary tests for the OCR fallback integration in read_pages. These tests verify the
/// integration contract — feature-flag gating, launchability failure visibility, process
/// failure surfacing — at the real service boundary with real process launches where the
/// launch itself is under test. What they deliberately do not cover: the OCR quality of the
/// native worker (verified in the worker's own suite in research/native-ocr) and the positive
/// OCR merge path, which requires model payloads too large for CI — that path is verified
/// end-to-end in the integration evidence of the dependent PR.
/// </summary>
public class DocumentOcrFallbackTests
{
    [Fact]
    public async Task ReadPages_OcrDisabledByDefault_KeepsNeedsOcrWarningAndLaunchesNothing()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteFile("input/scan.pdf", CreateBlankPagePdf());
        // default options: disabled — this is the secure default the mandate requires
        var service = new DocumentToolService(new global::Hub.AgentTools.Workspace.AgentWorkspace(fixture.RootPath), new DocumentOcrOptions());

        var result = await service.ReadPagesAsync("input/scan.pdf", "1");

        Assert.Contains(result.Warnings, w => w.StartsWith("needs_ocr", StringComparison.Ordinal));
        Assert.DoesNotContain(result.Warnings, w => w.StartsWith("ocr_applied", StringComparison.Ordinal));
    }

    [Fact]
    public async Task ReadPages_OcrEnabledButWorkerMissing_SurfacesUnavailableWithoutFailing()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteFile("input/scan.pdf", CreateBlankPagePdf());
        var options = new DocumentOcrOptions
        {
            Enabled = true,
            WorkerPath = Path.Combine(fixture.RootPath, "no-such-worker.exe"),
            ModelsDir = fixture.RootPath,
        };
        var service = new DocumentToolService(new global::Hub.AgentTools.Workspace.AgentWorkspace(fixture.RootPath), options);

        var result = await service.ReadPagesAsync("input/scan.pdf", "1");

        // the electronic path must survive: failure of the optional OCR subsystem is a warning,
        // never a lost document
        Assert.Contains(result.Warnings, w => w.StartsWith("ocr_unavailable", StringComparison.Ordinal));
        Assert.Single(result.Pages);
    }

    [Fact]
    public async Task ReadPages_OcrWorkerFailsImmediately_SurfacesFailureAsWarning()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteFile("input/scan.pdf", CreateBlankPagePdf());
        // real process launch against an executable that exits without producing the result
        // file — the test host itself is guaranteed present and exits fast on unknown args
        var testHost = Environment.ProcessPath;
        Assert.False(string.IsNullOrEmpty(testHost));
        var options = new DocumentOcrOptions
        {
            Enabled = true,
            WorkerPath = testHost!,
            ModelsDir = fixture.RootPath,
            TimeoutMs = 20_000,
        };
        var service = new DocumentToolService(new global::Hub.AgentTools.Workspace.AgentWorkspace(fixture.RootPath), options);

        var result = await service.ReadPagesAsync("input/scan.pdf", "1");

        Assert.Contains(result.Warnings, w => w.StartsWith("ocr_failed", StringComparison.Ordinal)
            || w.StartsWith("ocr_unavailable", StringComparison.Ordinal)
            || w.StartsWith("ocr_incomplete", StringComparison.Ordinal));
        Assert.Single(result.Pages);
    }

    [Fact]
    public async Task ReadPages_ElectronicPdf_NeverTriggersOcr()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteFile("input/text.pdf", CreateTextPagePdf("Invoice number 4521 total 1000.00"));
        var options = new DocumentOcrOptions
        {
            Enabled = true,
            WorkerPath = Path.Combine(fixture.RootPath, "no-such-worker.exe"),
            ModelsDir = fixture.RootPath,
        };
        var service = new DocumentToolService(new global::Hub.AgentTools.Workspace.AgentWorkspace(fixture.RootPath), options);

        var result = await service.ReadPagesAsync("input/text.pdf", "1");

        // usable text layer present: OCR must not even be attempted — no worker error warnings
        Assert.DoesNotContain(result.Warnings, w => w.StartsWith("ocr_", StringComparison.Ordinal));
        Assert.Contains("4521", result.Pages[0].Text);
    }

    private static byte[] CreateBlankPagePdf()
    {
        // a page with no content stream text — what a pure scan looks like to the text extractor
        var builder = new PdfDocumentBuilder();
        builder.AddPage(UglyToad.PdfPig.Content.PageSize.A4);
        return builder.Build();
    }

    private static byte[] CreateTextPagePdf(string text)
    {
        // minimal hand-built PDF with correct xref offsets — the alpha writer font API is
        // unstable across PdfPig versions and must not be a test dependency. object layout:
        // 1 catalog, 2 pages, 3 page, 4 content stream, 5 font
        var safeText = text.Replace("\\", "\\\\").Replace("(", "\\(").Replace(")", "\\)");
        var stream = $"BT /F1 12 Tf 50 700 Td ({safeText}) Tj ET";
        var objects = new[]
        {
            "<< /Type /Catalog /Pages 2 0 R >>",
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
            $"<< /Length {stream.Length} >>\nstream\n{stream}\nendstream",
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        };
        using var output = new MemoryStream();
        void Write(string s) { var b = System.Text.Encoding.ASCII.GetBytes(s); output.Write(b, 0, b.Length); }
        Write("%PDF-1.4\n");
        var offsets = new long[objects.Length];
        for (var i = 0; i < objects.Length; i++)
        {
            offsets[i] = output.Position;
            Write($"{i + 1} 0 obj\n{objects[i]}\nendobj\n");
        }
        var xrefStart = output.Position;
        Write($"xref\n0 {objects.Length + 1}\n");
        Write("0000000000 65535 f \n");
        foreach (var offset in offsets)
            Write($"{offset:D10} 00000 n \n");
        Write($"trailer\n<< /Size {objects.Length + 1} /Root 1 0 R >>\nstartxref\n{xrefStart}\n%%EOF");
        return output.ToArray();
    }
}
