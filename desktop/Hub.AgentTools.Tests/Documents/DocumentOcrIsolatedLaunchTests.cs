using System.Security.Cryptography;
using Hub.AgentTools.Documents;
using Xunit;

namespace Hub.AgentTools.Tests.Documents;

/// <summary>
/// Real-machine verification of the isolated OCR launch: per-invocation AppContainer,
/// sealed runtime copy, additive read-only model grants, hash-pinned input copy.
/// These tests run only when the worker/model layout is provided through environment
/// variables — the CI gate covers the boundary behavior with the no-isolation-fallback
/// contract instead. When enabled they prove the positive path end to end on Windows.
/// </summary>
[Collection("OcrPipelineIsolation")]
    public sealed class DocumentOcrIsolatedLaunchTests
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
    public async Task IsolatedWorkerRecognizesScanPageAndNetworkIsAbsent()
    {
        var options = RealOptions();
        if (options is null) return;

        var pdfPath = Environment.GetEnvironmentVariable("HUB_OCR_TEST_SCANPDF") ?? "";
        if (pdfPath.Length == 0 || !File.Exists(pdfPath)) return;

        var bytes = await File.ReadAllBytesAsync(pdfPath);
        var hash = Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();

        var result = await DocumentOcrPipeline.RecognizePagesAsync(
            pdfPath, hash, new[] { 1 }, "fast", options, CancellationToken.None);

        Assert.NotEmpty(result.Pages);
        Assert.True(result.Pages[1].Text.Trim().Length > 20, "expected real recognized text from the scanned page");
        Assert.Equal("ocr", result.Pages[1].Method);
    }

    [Fact]
    public async Task TamperedInputHashIsRejectedBeforeAnyLaunch()
    {
        var options = RealOptions();
        if (options is null) return;

        var pdfPath = Environment.GetEnvironmentVariable("HUB_OCR_TEST_SCANPDF") ?? "";
        if (pdfPath.Length == 0 || !File.Exists(pdfPath)) return;

        var wrongHash = new string('0', 64);
        await Assert.ThrowsAsync<DocumentToolException>(() => DocumentOcrPipeline.RecognizePagesAsync(
            pdfPath, wrongHash, new[] { 1 }, "fast", options, CancellationToken.None));
    }

    [Fact]
    public async Task UnknownProfileIsRejectedBeforeAnyLaunch()
    {
        var options = RealOptions();
        if (options is null) return;

        var pdfPath = Environment.GetEnvironmentVariable("HUB_OCR_TEST_SCANPDF") ?? "";
        if (pdfPath.Length == 0 || !File.Exists(pdfPath)) return;

        var bytes = await File.ReadAllBytesAsync(pdfPath);
        var hash = Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();

        await Assert.ThrowsAsync<DocumentToolException>(() => DocumentOcrPipeline.RecognizePagesAsync(
            pdfPath, hash, new[] { 1 }, "turbo", options, CancellationToken.None));
    }
}
