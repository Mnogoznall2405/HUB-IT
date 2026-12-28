using ClosedXML.Excel;
using DocumentFormat.OpenXml;
using DocumentFormat.OpenXml.Packaging;
using ModelContextProtocol.Protocol;
using Xunit;
using W = DocumentFormat.OpenXml.Wordprocessing;

namespace Hub.AgentTools.Tests.Mcp;

public sealed partial class HubDocumentToolsMcpTests
{
    [Theory]
    [InlineData(null)]
    [InlineData("  ")]
    public async Task CreateDocx_WithTemplateCannotSilentlyReplaceItWithPlainParagraphs(string? plan)
    {
        using var fixture = new TestWorkspace();
        var input = fixture.WriteFile("input/form.docx", []);
        using (var doc = WordprocessingDocument.Create(input, WordprocessingDocumentType.Document))
        {
            var part = doc.AddMainDocumentPart();
            part.Document = new W.Document(new W.Body(new W.Paragraph(
                new W.Run(new W.Text("Склад ")), new W.BookmarkStart { Name = "Place", Id = "1" },
                new W.Run(new W.RunProperties(new W.Bold()), new W.Text("...")), new W.BookmarkEnd { Id = "1" })));
        }
        var original = File.ReadAllBytes(input);
        await WithClientAsync(fixture, async (client, token) =>
        {
            const string path = "output/form.docx";
            var output = Path.Combine(fixture.RootPath, path);
            var attempt = await client.CallToolAsync("create_docx", new Dictionary<string, object?>
            {
                ["path"] = path, ["templatePath"] = "input/form.docx", ["planJson"] = plan,
                ["paragraphs"] = new[] { "Север" },
            }, cancellationToken: token);
            Assert.False(File.Exists(output));
            Assert.True(attempt.IsError);
            Assert.Contains(attempt.Content.OfType<TextContentBlock>(), c => c.Text.Contains("templatePath") && c.Text.Contains("planJson"));

            var fields = await client.CallToolAsync("inspect_template",
                new Dictionary<string, object?> { ["path"] = "input/form.docx" }, cancellationToken: token);
            var names = fields.StructuredContent!.Value.GetProperty("discovery").GetProperty("TextBookmarks");
            var name = Assert.Single(names.EnumerateArray()).GetString();
            Assert.Equal("Place", name);
            var filled = await client.CallToolAsync("fill_template", new Dictionary<string, object?>
            {
                ["path"] = "input/form.docx", ["outputPath"] = path,
                ["scalarValues"] = new[] { new { name, value = "Север" } },
            }, cancellationToken: token);
            Assert.True(filled.StructuredContent!.Value.GetProperty("valid").GetBoolean());
            using var doc = WordprocessingDocument.Open(output, false);
            var body = doc.MainDocumentPart!.Document!.Body!;
            Assert.Equal("Склад Север", body.InnerText);
            Assert.NotNull(body.Descendants<W.Run>().Single(r => r.InnerText == "Север").RunProperties!.Bold);
            Assert.Equal(original, File.ReadAllBytes(input));
        });
    }

    [Theory]
    [InlineData(null)]
    [InlineData("  ")]
    public async Task CreateXlsx_WithTemplateCannotSilentlyReplaceItWithLiteralRows(string? plan)
    {
        using var fixture = new TestWorkspace();
        var input = fixture.WriteFile("input/form.xlsx", []);
        CreateXlsx(input);
        var original = File.ReadAllBytes(input);
        await WithClientAsync(fixture, async (client, token) =>
        {
            const string path = "output/form.xlsx";
            var output = Path.Combine(fixture.RootPath, path);
            var args = new Dictionary<string, object?>
            {
                ["path"] = path, ["templatePath"] = "input/form.xlsx", ["planJson"] = plan,
                ["rows"] = new[] { new[] { "Beta", "73" } },
            };
            var attempt = await client.CallToolAsync("create_xlsx", args, cancellationToken: token);
            Assert.False(File.Exists(output));
            Assert.True(attempt.IsError);
            Assert.Contains(attempt.Content.OfType<TextContentBlock>(), c => c.Text.Contains("templatePath") && c.Text.Contains("planJson"));

            args.Remove("rows");
            args["planJson"] = """[{"op":"setCell","target":{"sheetId":1,"address":"B2"},"value":"73","valueKind":"Number"}]""";
            var filled = await client.CallToolAsync("create_xlsx", args, cancellationToken: token);
            Assert.True(filled.StructuredContent!.Value.GetProperty("reopenedOk").GetBoolean());
            using var book = new XLWorkbook(output);
            Assert.Equal("Alpha", book.Worksheet("Data").Cell("A2").GetString());
            Assert.Equal(73, book.Worksheet("Data").Cell("B2").GetDouble());
            Assert.Equal("Beta", book.Worksheet("Итоги").Cell("A1").GetString());
            Assert.Equal(original, File.ReadAllBytes(input));
        });
    }

    [Fact]
    public async Task CreateDocx_WithTemplateAndPlanAppliesOnlyRequestedChange()
    {
        using var fixture = new TestWorkspace();
        var input = fixture.WriteFile("input/notice.docx", []);
        using (var doc = WordprocessingDocument.Create(input, WordprocessingDocumentType.Document))
        {
            var part = doc.AddMainDocumentPart();
            part.Document = new W.Document(new W.Body(
                new W.Paragraph(new W.Run(new W.RunProperties(new W.Bold()), new W.Text("Срок поставки"))),
                new W.Paragraph(new W.Run(new W.Text("Уточняется")))));
        }
        var original = File.ReadAllBytes(input);
        await WithClientAsync(fixture, async (client, token) =>
        {
            var result = await client.CallToolAsync("create_docx", new Dictionary<string, object?>
            {
                ["path"] = "output/notice.docx",
                ["templatePath"] = "input/notice.docx",
                ["planJson"] = """[{"op":"changeText","target":{"paraId":"auto-0001","expect":"Уточняется"},"with":"15 апреля","mode":"Direct"}]""",
            }, cancellationToken: token);
            Assert.False(result.IsError == true);
            Assert.True(result.StructuredContent!.Value.GetProperty("reopenedOk").GetBoolean());
            using var doc = WordprocessingDocument.Open(Path.Combine(fixture.RootPath, "output/notice.docx"), false);
            var paragraphs = doc.MainDocumentPart!.Document!.Body!.Elements<W.Paragraph>().ToList();
            Assert.Equal(new[] { "Срок поставки", "15 апреля" }, paragraphs.Select(p => p.InnerText));
            Assert.NotNull(paragraphs[0].Descendants<W.Bold>().SingleOrDefault());
            Assert.Equal(original, File.ReadAllBytes(input));
        });
    }
}
