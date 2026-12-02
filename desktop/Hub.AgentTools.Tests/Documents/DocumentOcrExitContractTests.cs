using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Hub.AgentTools.Documents;
using Xunit;
using Xunit.Abstractions;

namespace Hub.AgentTools.Tests.Documents;

/// <summary>
/// Production-path proof of the strict worker exit-code contract: every test drives
/// DocumentOcrPipeline.RecognizePagesAsync — the real isolated launch, sealing, ACL grants,
/// lifecycle timeout and parser — with a fixture worker that emits controlled output and
/// controlled exit codes. Nothing here tests a helper method in isolation.
///
/// Requires HUB_OCR_PROBE_DIR with the self-contained probe build (fixture worker mode).
/// NOT-RUN is written explicitly when prerequisites are absent.
/// </summary>
[Collection("OcrPipelineIsolation")]
    public sealed class DocumentOcrExitContractTests
{
    private readonly ITestOutputHelper _output;

    public DocumentOcrExitContractTests(ITestOutputHelper output) => _output = output;

    private string? ProbeDir()
    {
        var dir = Environment.GetEnvironmentVariable("HUB_OCR_PROBE_DIR") ?? "";
        if (dir.Length == 0 || !File.Exists(Path.Combine(dir, "OcrIsolationProbe.exe")))
        {
            _output.WriteLine("NOT-RUN: HUB_OCR_PROBE_DIR missing — skipped coverage, not executed proof");
            return null;
        }
        return dir;
    }

    private sealed class OptionsFactory
    {
        public required DocumentOcrOptions Options;
        public required string ScenarioPath;
        public required string PdfPath;
        public required string Hash;
        public required string Sandbox;
    }

    private OptionsFactory CreateFixture(string probeDir)
    {
        var sandbox = Path.Combine(Path.GetTempPath(), "ocr-fixture-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(sandbox);
        var models = Path.Combine(sandbox, "models");
        Directory.CreateDirectory(models);
        var manifest = Path.Combine(sandbox, "manifest.json");
        File.WriteAllText(manifest, "{}");
        // a minimal but real PDF — content is irrelevant, the fixture worker never parses it
        var pdfPath = Path.Combine(sandbox, "input.pdf");
        var pdfBytes = "%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n"u8.ToArray();
        File.WriteAllBytes(pdfPath, pdfBytes);
        var hash = Convert.ToHexString(SHA256.HashData(pdfBytes)).ToLowerInvariant();
        return new OptionsFactory
        {
            Options = new DocumentOcrOptions
            {
                Enabled = true,
                WorkerPath = Path.Combine(probeDir, "OcrIsolationProbe.exe"),
                ModelsDir = models,
                ManifestPath = manifest,
                TimeoutMs = 60_000,
            },
            ScenarioPath = Path.Combine(probeDir, "fixture-scenario.json"),
            PdfPath = pdfPath,
            Hash = hash,
            Sandbox = sandbox,
        };
    }

    private void WriteScenario(string path, int exitCode, IEnumerable<string> lines, int repeat = 1)
    {
        var json = JsonSerializer.Serialize(new { exitCode, lines = lines.ToArray(), repeat });
        File.WriteAllText(path, json, new UTF8Encoding(false));
    }

    private void Cleanup(OptionsFactory f)
    {
        try { File.Delete(f.ScenarioPath); } catch { }
        try { Directory.Delete(f.Sandbox, recursive: true); } catch { }
    }

    private static string PageLine(int page, string method = "ocr", string text = "recognized text") =>
        "{\"page\":" + page + ",\"method\":\"" + method + "\",\"partial\":false,\"text\":\"" + text + "\",\"warnings\":[]}";

    [Fact]
    public async Task Exit2IsRejectedThroughProductionPath()
    {
        var probeDir = ProbeDir();
        if (probeDir is null) return;
        var f = CreateFixture(probeDir);
        try
        {
            WriteScenario(f.ScenarioPath, 2, new[] { PageLine(1) });
            var ex = await Assert.ThrowsAsync<DocumentToolException>(() =>
                DocumentOcrPipeline.RecognizePagesAsync(f.PdfPath, f.Hash, new[] { 1 }, "fast", f.Options, CancellationToken.None));
            Assert.Contains("invocation failed", ex.Message);
        }
        finally { Cleanup(f); }
    }

    [Fact]
    public async Task Exit3IsRejectedThroughProductionPath()
    {
        var probeDir = ProbeDir();
        if (probeDir is null) return;
        var f = CreateFixture(probeDir);
        try
        {
            WriteScenario(f.ScenarioPath, 3, new[] { PageLine(1) });
            await Assert.ThrowsAsync<DocumentToolException>(() =>
                DocumentOcrPipeline.RecognizePagesAsync(f.PdfPath, f.Hash, new[] { 1 }, "fast", f.Options, CancellationToken.None));
        }
        finally { Cleanup(f); }
    }

    [Fact]
    public async Task CleanExitWithMissingPagesIsContractViolation()
    {
        var probeDir = ProbeDir();
        if (probeDir is null) return;
        var f = CreateFixture(probeDir);
        try
        {
            // exit 0 but page 2 never emitted — silent omission on clean exit must fail hard
            WriteScenario(f.ScenarioPath, 0, new[] { PageLine(1) });
            var ex = await Assert.ThrowsAsync<DocumentToolException>(() =>
                DocumentOcrPipeline.RecognizePagesAsync(f.PdfPath, f.Hash, new[] { 1, 2 }, "fast", f.Options, CancellationToken.None));
            Assert.Contains("contract", ex.Message);
        }
        finally { Cleanup(f); }
    }

    [Fact]
    public async Task Exit5ForcesPartialEvenWhenParsingLooksComplete()
    {
        var probeDir = ProbeDir();
        if (probeDir is null) return;
        var f = CreateFixture(probeDir);
        try
        {
            WriteScenario(f.ScenarioPath, 5, new[] { PageLine(1), PageLine(2) });
            var result = await DocumentOcrPipeline.RecognizePagesAsync(f.PdfPath, f.Hash, new[] { 1, 2 }, "fast", f.Options, CancellationToken.None);
            Assert.True(result.WorkerReportedPartial);
            Assert.Equal(2, result.Pages.Count);
        }
        finally { Cleanup(f); }
    }

    [Fact]
    public async Task Exit0CompleteOutputSucceedsThroughFullPipeline()
    {
        var probeDir = ProbeDir();
        if (probeDir is null) return;
        var f = CreateFixture(probeDir);
        try
        {
            WriteScenario(f.ScenarioPath, 0, new[] { PageLine(1), PageLine(2, text: "second page text") });
            var result = await DocumentOcrPipeline.RecognizePagesAsync(f.PdfPath, f.Hash, new[] { 1, 2 }, "fast", f.Options, CancellationToken.None);
            Assert.False(result.WorkerReportedPartial);
            Assert.Equal("second page text", result.Pages[2].Text);
        }
        finally { Cleanup(f); }
    }

    [Fact]
    public async Task UnknownExitCodeIsRejected()
    {
        var probeDir = ProbeDir();
        if (probeDir is null) return;
        var f = CreateFixture(probeDir);
        try
        {
            WriteScenario(f.ScenarioPath, 17, new[] { PageLine(1) });
            await Assert.ThrowsAsync<DocumentToolException>(() =>
                DocumentOcrPipeline.RecognizePagesAsync(f.PdfPath, f.Hash, new[] { 1 }, "fast", f.Options, CancellationToken.None));
        }
        finally { Cleanup(f); }
    }
}
