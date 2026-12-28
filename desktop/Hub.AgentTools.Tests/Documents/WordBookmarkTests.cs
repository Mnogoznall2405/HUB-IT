using DocumentFormat.OpenXml;
using DocumentFormat.OpenXml.Packaging;
using DocumentFormat.OpenXml.Wordprocessing;
using Hub.AgentTools.Documents;
using Hub.AgentTools.Workspace;
using Xunit;

namespace Hub.AgentTools.Tests.Documents;

public sealed class WordBookmarkTests
{
    [Theory]
    [InlineData("Ignore", "Старый город")]
    [InlineData("Empty", "")]
    public async Task FillTextBookmarks_HonorsMissingAndUnknownValuePolicies(string mode, string expectedCity)
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        using var buffer = new MemoryStream();
        using (var doc = WordprocessingDocument.Create(buffer, WordprocessingDocumentType.Document))
        {
            doc.AddMainDocumentPart().Document = new Document(new Body(new Paragraph(
                new BookmarkStart { Name = "Employee", Id = "1" }, new BookmarkEnd { Id = "1" },
                new BookmarkStart { Name = "City", Id = "2" }, new Run(new Text("Старый город")), new BookmarkEnd { Id = "2" })));
        }

        const string input = "input/base.docx", output = "output/filled.docx";
        fixture.WriteFile(input, buffer.ToArray());
        TemplateScalarValueInput[] values = [new("Employee", "Илья"), new("Extra", "Лишнее")];
        await Assert.ThrowsAsync<DocumentToolException>(() =>
            service.FillTemplateAsync(input, output, values, null, mode));
        Assert.False(File.Exists(Path.Combine(fixture.RootPath, output)));
        var result = await service.FillTemplateAsync(input, output, values, null, mode, rejectUnknownValues: false);
        Assert.True(result.Valid);
        Assert.NotNull(result.Artifact?.Download);
        using var actual = WordprocessingDocument.Open(Path.Combine(fixture.RootPath, output), false);
        Assert.Equal("Илья" + expectedCity, actual.MainDocumentPart!.Document!.Body!.InnerText);
    }

    [Theory]
    [InlineData("simple")]
    [InlineData("empty")]
    [InlineData("duplicate")]
    [InlineData("complex")]
    [InlineData("partial")]
    [InlineData("nested")]
    [InlineData("hidden")]
    [InlineData("webHidden")]
    [InlineData("header")]
    [InlineData("placeholder")]
    public async Task FillTextBookmarkOrFailClosed(string kind)
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        using var buffer = new MemoryStream();
        using (var doc = WordprocessingDocument.Create(buffer, WordprocessingDocumentType.Document))
        {
            var p = new Paragraph(new Run(new Text("Бланк")), new BookmarkStart { Name = "Employee", Id = "1" });
            if (kind != "empty") p.Append(new Run(new RunProperties(new Bold()), new Text("OLD")));
            if (kind == "complex") p.Append(new Hyperlink(new Run(new Text("link"))));
            p.Append(new BookmarkEnd { Id = "1" }, new Run(new Text("Конец")));
            if (kind == "duplicate") p.Append(new BookmarkStart { Name = "Employee", Id = "2" }, new BookmarkEnd { Id = "2" });
            if (kind == "partial") p.Append(new BookmarkStart { Name = "City", Id = "2" }, new BookmarkEnd { Id = "2" });
            if (kind == "nested")
            {
                p.PrependChild(new BookmarkStart { Name = "Outer", Id = "2" });
                p.Append(new BookmarkEnd { Id = "2" });
            }
            if (kind == "hidden") p.Elements<Run>().ElementAt(1).RunProperties = new RunProperties(new Vanish());
            if (kind == "webHidden") p.Elements<Run>().ElementAt(1).RunProperties = new RunProperties(new WebHidden());
            if (kind == "placeholder") p.Append(new Run(new Text("{")), new Run(new Text("{Item}}")));
            var main = doc.AddMainDocumentPart();
            main.Document = new Document(new Body(p));
            if (kind == "header")
            {
                var header = main.AddNewPart<HeaderPart>();
                header.Header = new Header(new Paragraph(new SimpleField { Instruction = "MERGEFIELD City" }));
            }
        }
        var original = buffer.ToArray();
        const string input = "input/base.docx", output = "output/filled.docx";
        fixture.WriteFile(input, original);
        var discovery = (await service.InspectTemplateAsync(input)).Discovery;
        Task<OfficeEditResult> Fill() => service.FillTemplateAsync(input, output, [new("Employee", "Соколов & Илья")], null);
        string target = Path.Combine(fixture.RootPath, output);
        if (kind is "simple" or "empty")
        {
            Assert.Contains("Employee", discovery.GetProperty("TextBookmarks").EnumerateArray().Select(x => x.GetString()));
            Assert.True((await Fill()).Committed);
            using var actual = WordprocessingDocument.Open(target, false);
            var p = actual.MainDocumentPart!.Document!.Body!.Elements<Paragraph>().Single();
            Assert.Equal("БланкСоколов & ИльяКонец", p.InnerText);
            var run = p.Elements<BookmarkStart>().Single().NextSibling<Run>()!;
            Assert.Equal("Соколов & Илья", run.InnerText);
            Assert.IsType<BookmarkEnd>(run.NextSibling());
            if (kind == "simple") Assert.NotNull(run.RunProperties?.Bold);
        }
        else
        {
            if (kind == "partial")
                Assert.Equal(2, discovery.GetProperty("TextBookmarks").GetArrayLength());
            else
                Assert.False(discovery.TryGetProperty("TextBookmarks", out _));
            await Assert.ThrowsAsync<DocumentToolException>(Fill);
            Assert.False(File.Exists(target));
        }
        Assert.Equal(original, await File.ReadAllBytesAsync(Path.Combine(fixture.RootPath, input)));
    }
}
