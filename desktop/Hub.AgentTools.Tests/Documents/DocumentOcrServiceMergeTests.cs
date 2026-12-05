using Hub.AgentTools.Documents;
using Xunit;

namespace Hub.AgentTools.Tests.Documents;

/// <summary>
/// Service-level proof: a scanned PDF served through read_pages merges worker OCR text into
/// DocumentPagesResult with uncertainty warnings — the full seam the LLM-facing tools consume.
/// Runs only when the real worker/model layout is provided through the environment (same
/// contract as DocumentOcrIsolatedLaunchTests); the scan fixture is copied into the workspace
/// from HUB_OCR_TEST_SCANPDF.
/// </summary>
public sealed class DocumentOcrServiceMergeTests
{
    private static DocumentOcrOptions? RealOptions()
    {
        var worker = Environment.GetEnvironmentVariable("HUB_OCR_TEST_WORKER") ?? "";
        var models = Environment.GetEnvironmentVariable("HUB_OCR_TEST_MODELS") ?? "";
        var tessdata = Environment.GetEnvironmentVariable("HUB_OCR_TEST_TESSDATA") ?? "";
        var manifest = Environment.GetEnvironmentVariable("HUB_OCR_TEST_MANIFEST") ?? "";
        if (worker.Length == 0 || models.Length == 0 || manifest.Length == 0)
            return null;
        return new DocumentOcrOptions
        {
            Enabled = true,
            WorkerPath = worker,
            ModelsDir = models,
            TessdataDir = tessdata,
            ManifestPath = manifest,
            TimeoutMs = 240_000,
        };
    }

    [Fact]
    public async Task ReadPagesMergesIsolatedOcrTextIntoResult()
    {
        var options = RealOptions();
        if (options is null) return;
        var scanPdf = Environment.GetEnvironmentVariable("HUB_OCR_TEST_SCANPDF") ?? "";
        if (scanPdf.Length == 0 || !File.Exists(scanPdf)) return;

        using var fixture = new TestWorkspace();
        fixture.WriteFile("input/scanned.pdf", await File.ReadAllBytesAsync(scanPdf));
        var service = new DocumentToolService(new global::Hub.AgentTools.Workspace.AgentWorkspace(fixture.RootPath), options);

        var result = await service.ReadPagesAsync("input/scanned.pdf", "1");

        var page = Assert.Single(result.Pages);
        Assert.True(page.Text.Trim().Length > 20, "expected merged OCR text on the scanned page");
        Assert.Contains(result.Warnings, w => w.StartsWith("ocr_applied:", StringComparison.Ordinal));
        Assert.DoesNotContain(result.Warnings, w => w.StartsWith("needs_ocr:", StringComparison.Ordinal));
    }

    [Fact]
    public async Task ReadPagesNeverLaunchesWorkerWhenFlagOff()
    {
        var scanPdf = Environment.GetEnvironmentVariable("HUB_OCR_TEST_SCANPDF") ?? "";
        if (scanPdf.Length == 0 || !File.Exists(scanPdf)) return;
        var options = RealOptions();
        if (options is null) return;

        using var fixture = new TestWorkspace();
        fixture.WriteFile("input/scanned.pdf", await File.ReadAllBytesAsync(scanPdf));
        // feature flag off — the hardened-slice behavior must be byte-identical:
        // needs_ocr warning, empty text, no process, no container
        var service = new DocumentToolService(new global::Hub.AgentTools.Workspace.AgentWorkspace(fixture.RootPath), options with { Enabled = false });

        var result = await service.ReadPagesAsync("input/scanned.pdf", "1");

        var page = Assert.Single(result.Pages);
        Assert.Equal(string.Empty, page.Text.Trim());
        Assert.Contains(result.Warnings, w => w.StartsWith("needs_ocr:", StringComparison.Ordinal));
        Assert.DoesNotContain(result.Warnings, w => w.StartsWith("ocr_applied:", StringComparison.Ordinal));
    }
}
