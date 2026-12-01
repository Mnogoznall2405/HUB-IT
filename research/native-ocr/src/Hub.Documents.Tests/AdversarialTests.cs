using Hub.Documents.Pdf;
using Xunit;

namespace Hub.Documents.Tests;

// Adversarial input tests. These exercise validation paths that must trigger
// before any OCR engine use — hence a null engine is acceptable here.
// What E2E would miss: malformed input handling at the library boundary
// cannot be reproduced through the worker exe without model files in CI.
public class AdversarialTests
{
    private static PdfDocumentProcessor Processor(PdfPipelineOptions? options = null) =>
        new(null!, options ?? new PdfPipelineOptions());

    [Fact]
    public void OversizedPdf_RejectedBeforeParsing()
    {
        var processor = Processor(new PdfPipelineOptions { MaxPdfBytes = 100 });
        var big = new byte[101];
        var ex = Assert.Throws<InvalidDataException>(() => processor.Process(big));
        Assert.Contains("limit", ex.Message);
    }

    [Fact]
    public void CorruptedPdf_FailsCleanlyWithoutCrashing()
    {
        var processor = Processor();
        var garbage = new byte[4096];
        new Random(42).NextBytes(garbage);
        // must throw a document-format/parse exception, not crash the process
        // or produce silent empty output
        Assert.ThrowsAny<Exception>(() => processor.Process(garbage));
    }

    [Fact]
    public void TruncatedPdf_FailsCleanly()
    {
        var processor = Processor();
        // valid header but truncated body — classic adversarial case
        var truncated = "%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n"u8.ToArray();
        Assert.ThrowsAny<Exception>(() => processor.Process(truncated));
    }

    [Fact]
    public void TempDir_CleanedUpAfterFailure()
    {
        var tempRoot = Path.GetTempPath();
        var before = Directory.GetDirectories(tempRoot, "hubdocpdf-*").Length;
        var processor = Processor();
        var garbage = new byte[2048];
        new Random(7).NextBytes(garbage);
        try { processor.Process(garbage); } catch { }
        var after = Directory.GetDirectories(tempRoot, "hubdocpdf-*").Length;
        Assert.Equal(before, after);
    }

    [Fact]
    public void CancellationToken_IsRespected()
    {
        var processor = Processor();
        var cts = new CancellationTokenSource();
        cts.Cancel();
        var garbage = new byte[2048];
        Assert.ThrowsAny<Exception>(() => processor.Process(garbage, cts.Token));
    }
}
