using System.Text;
using Hub.AgentTools.Documents;
using Xunit;

namespace Hub.AgentTools.Tests.Documents;

/// <summary>
/// Regression tests for the adversarial worker-output contract (P1 review defects).
/// These states cannot be reproduced through the real worker boundary without a hostile
/// worker build — the parser is the critical spot that must reject them, so the tests pin
/// the parser against crafted JSONL byte streams directly.
/// </summary>
public sealed class DocumentOcrParserRegressionTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "ocr-parser-tests", Guid.NewGuid().ToString("N"));

    public DocumentOcrParserRegressionTests() => Directory.CreateDirectory(_dir);

    public void Dispose()
    {
        try { Directory.Delete(_dir, recursive: true); } catch { }
    }

    private string Write(params string[] lines)
    {
        var path = Path.Combine(_dir, Guid.NewGuid().ToString("N") + ".jsonl");
        File.WriteAllText(path, string.Join("\n", lines) + "\n", new UTF8Encoding(encoderShouldEmitUTF8Identifier: false));
        return path;
    }

    private static string Page(int page, string method = "ocr", string text = "recognized text") =>
        $"{{\"page\":{page},\"method\":\"{method}\",\"partial\":false,\"text\":\"{text}\",\"warnings\":[]}}";

    [Fact]
    public async Task DuplicatedErrorPageIsRejected()
    {
        // error/empty entries count for duplicate detection — before the fix they bypassed it
        var path = Write(Page(1, "error", ""), Page(1, "error", ""));
        await Assert.ThrowsAsync<DocumentToolException>(() =>
            DocumentOcrPipeline.ParseOutputAsync(path, new[] { 1 }, CancellationToken.None));
    }

    [Fact]
    public async Task OutOfRequestErrorPageIsRejected()
    {
        var path = Write(Page(1), Page(99, "error", ""));
        await Assert.ThrowsAsync<DocumentToolException>(() =>
            DocumentOcrPipeline.ParseOutputAsync(path, new[] { 1 }, CancellationToken.None));
    }

    [Fact]
    public async Task UnknownMethodIsRejected()
    {
        var path = Write(Page(1, "turbo-ocr"));
        await Assert.ThrowsAsync<DocumentToolException>(() =>
            DocumentOcrPipeline.ParseOutputAsync(path, new[] { 1 }, CancellationToken.None));
    }

    [Fact]
    public async Task MalformedTextTypeIsRejected()
    {
        var path = Write("{\"page\":1,\"method\":\"ocr\",\"text\":12345,\"partial\":false}");
        await Assert.ThrowsAsync<DocumentToolException>(() =>
            DocumentOcrPipeline.ParseOutputAsync(path, new[] { 1 }, CancellationToken.None));
    }

    [Fact]
    public async Task ErrorAndEmptyPagesNeverCountAsSuccess()
    {
        var path = Write(Page(1, "error", ""), Page(2, "ocr", "   "), Page(3));
        var result = await DocumentOcrPipeline.ParseOutputAsync(path, new[] { 1, 2, 3 }, CancellationToken.None);
        Assert.Single(result.Pages);
        Assert.True(result.Pages.ContainsKey(3));
        Assert.True(result.WorkerReportedPartial);
    }

    [Fact]
    public async Task OversizedSingleLineIsRejectedByByteBudget()
    {
        // a single line larger than the byte budget must be rejected while streaming —
        // before the fix the whole line was allocated first
        var hugeText = new string('x', 9 * 1024 * 1024);
        var path = Write($"{{\"page\":1,\"method\":\"ocr\",\"partial\":false,\"text\":\"{hugeText}\",\"warnings\":[]}}");
        await Assert.ThrowsAsync<DocumentToolException>(() =>
            DocumentOcrPipeline.ParseOutputAsync(path, new[] { 1 }, CancellationToken.None));
    }

    [Fact]
    public async Task MultiByteUtf8LinesParseCorrectly()
    {
        var path = Write(Page(1, "ocr", "Приходная накладная № 125-ОД — проверено"));
        var result = await DocumentOcrPipeline.ParseOutputAsync(path, new[] { 1 }, CancellationToken.None);
        Assert.Single(result.Pages);
        Assert.Contains("накладная", result.Pages[1].Text);
    }

    [Fact]
    public async Task ValidPartialStatusPropagates()
    {
        var path = Write("{\"page\":1,\"method\":\"ocr\",\"partial\":true,\"text\":\"partially read\",\"warnings\":[\"low confidence\"]}");
        var result = await DocumentOcrPipeline.ParseOutputAsync(path, new[] { 1 }, CancellationToken.None);
        Assert.True(result.WorkerReportedPartial);
        Assert.True(result.Pages[1].Partial);
    }

    [Fact]
    public async Task StructureOcrBlocksParseWithCoordinatesAndRows()
    {
        var path = Write("{\"page\":1,\"method\":\"structure-ocr\",\"partial\":false,\"warnings\":[],\"blocks\":[{\"Type\":\"table\",\"Order\":1,\"X\":10.5,\"Y\":20.25,\"Width\":300,\"Height\":120,\"text\":\"corrected cell text\",\"rawText\":\"c0rrected cell text\",\"Confidence\":0.87,\"rows\":[[\"Name\",\"Qty\"],[\"Widget\",\"3\"]]}]}");
        var result = await DocumentOcrPipeline.ParseOutputAsync(path, new[] { 1 }, CancellationToken.None);
        Assert.True(result.Pages.ContainsKey(1));
        var outcome = result.Pages[1];
        Assert.Equal("structure-ocr", outcome.Method);
        Assert.NotNull(outcome.Blocks);
        var block = Assert.Single(outcome.Blocks!);
        Assert.Equal("table", block.Type);
        Assert.Equal(10.5, block.X);
        Assert.Equal(20.25, block.Y);
        Assert.Equal("corrected cell text", block.Text);
        Assert.Equal("c0rrected cell text", block.RawText);
        Assert.Equal(2, block.Rows.Count);
        Assert.Equal("Widget", block.Rows[1][0]);
    }

    [Fact]
    public async Task StructureOcrPageTextAssembledFromBlocksInReadingOrder()
    {
        var path = Write("{\"page\":1,\"method\":\"structure-ocr\",\"partial\":false,\"warnings\":[],\"blocks\":[{\"Type\":\"text\",\"Order\":2,\"X\":0,\"Y\":100,\"Width\":10,\"Height\":10,\"text\":\"second\",\"rawText\":\"second\",\"Confidence\":0.9},{\"Type\":\"text\",\"Order\":1,\"X\":0,\"Y\":0,\"Width\":10,\"Height\":10,\"text\":\"first\",\"rawText\":\"first\",\"Confidence\":0.9}]}");
        var result = await DocumentOcrPipeline.ParseOutputAsync(path, new[] { 1 }, CancellationToken.None);
        Assert.Equal("first\nsecond", result.Pages[1].Text);
    }

    [Fact]
    public async Task StructureOcrWithoutRowsIsNotMalformed()
    {
        var path = Write("{\"page\":1,\"method\":\"structure-ocr\",\"partial\":false,\"warnings\":[],\"blocks\":[{\"Type\":\"text\",\"Order\":1,\"X\":0,\"Y\":0,\"Width\":5,\"Height\":5,\"text\":\"plain\",\"rawText\":\"plain\",\"Confidence\":0.9}]}");
        var result = await DocumentOcrPipeline.ParseOutputAsync(path, new[] { 1 }, CancellationToken.None);
        Assert.Equal("plain", result.Pages[1].Text);
    }

    [Fact]
    public async Task MalformedBlockCoordinatesAreRejected()
    {
        var path = Write("{\"page\":1,\"method\":\"structure-ocr\",\"partial\":false,\"warnings\":[],\"blocks\":[{\"Type\":\"text\",\"Order\":1,\"X\":1e99,\"Y\":0,\"Width\":5,\"Height\":5,\"text\":\"bad\",\"rawText\":\"bad\",\"Confidence\":0.9}]}");
        await Assert.ThrowsAsync<DocumentToolException>(() => DocumentOcrPipeline.ParseOutputAsync(path, new[] { 1 }, CancellationToken.None));
    }


    [Fact]
    public void CorruptedTextLayerIsNotUsable()
    {
        var corrupted = new string('\uFFFD', 200);
        Assert.False(Hub.AgentTools.Documents.DocumentToolService.IsTextLayerUsable(corrupted));
    }

    [Fact]
    public void CleanElectronicTextIsUsableIncludingCyrillic()
    {
        Assert.True(Hub.AgentTools.Documents.DocumentToolService.IsTextLayerUsable("Накладная № 12345 от 12.03.2026, поставщик ООО Ромашка, сумма 15000 руб."));
    }

    [Fact]
    public void ShortTextIsNotUsableRegardlessOfQuality()
    {
        Assert.False(Hub.AgentTools.Documents.DocumentToolService.IsTextLayerUsable("hi"));
    }

    [Fact]
    public void OccasionalOddGlyphsDoNotPoisonGoodText()
    {
        var text = "Invoice number 12345 total amount 1500 rubles " + '\uFFFD' + " end of document text here";
        Assert.True(Hub.AgentTools.Documents.DocumentToolService.IsTextLayerUsable(text));
    }

}
