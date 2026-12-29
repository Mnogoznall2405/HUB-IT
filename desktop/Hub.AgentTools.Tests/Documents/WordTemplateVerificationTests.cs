using DocumentFormat.OpenXml;
using DocumentFormat.OpenXml.Packaging;
using Hub.AgentTools.Documents;
using Hub.AgentTools.Workspace;
using OfficeAgent.Abstractions;
using Xunit;
using W = DocumentFormat.OpenXml.Wordprocessing;

namespace Hub.AgentTools.Tests.Documents;

public sealed class WordTemplateVerificationTests
{
    [Fact]
    public async Task BookmarksCheckAdjacentAndEmptyRangesInTableCells()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var original = Form(new W.Table(new W.TableProperties(), new W.TableGrid(new W.GridColumn()),
            new W.TableRow(new W.TableCell(new W.Paragraph(Text("№ "),
                new W.BookmarkStart { Name = "Code", Id = "1" },
                new W.Run(new W.RunProperties(new W.Bold()), new W.Text("...")),
                new W.BookmarkEnd { Id = "1" }, new W.BookmarkStart { Name = "City", Id = "2" },
                new W.BookmarkEnd { Id = "2" }, Text(" / склад"))))));
        fixture.WriteFile("input/order.docx", original);
        var result = await new DocumentToolService(workspace).FillTemplateAsync("input/order.docx", "output/order.docx",
            [new("Code", "0007"), new("City", " Москва")], null);
        Assert.True(result.Artifact?.ContentVerified);
        Assert.NotNull(result.Artifact!.Download);
        using var doc = WordprocessingDocument.Open(Path.Combine(fixture.RootPath, result.Artifact!.Path), false);
        var cell = doc.MainDocumentPart!.Document!.Descendants<W.TableCell>().Single();
        Assert.Equal("№ 0007 Москва / склад", cell.InnerText);
        Assert.NotNull(cell.Descendants<W.Run>().Single(r => r.InnerText == "0007").RunProperties!.Bold);
        Assert.Equal(original, File.ReadAllBytes(Path.Combine(fixture.RootPath, "input/order.docx")));
    }

    [Fact]
    public async Task ContractChecksEveryOccurrenceAcrossRunsCellsAndHeader()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        using var memory = new MemoryStream();
        using (var doc = WordprocessingDocument.Create(memory, WordprocessingDocumentType.Document))
        {
            var main = doc.AddMainDocumentPart();
            var header = main.AddNewPart<HeaderPart>();
            header.Header = new W.Header(new W.Paragraph(Text("№ {{Code}}")));
            main.Document = new W.Document(new W.Body(
                new W.Paragraph(Text("Договор № {{Co"), Text("de}} с {{Party}}")),
                new W.Table(new W.TableProperties(), new W.TableGrid(new W.GridColumn()),
                    new W.TableRow(Cell("{{Party}}"))),
                new W.SectionProperties(new W.HeaderReference { Id = main.GetIdOfPart(header), Type = W.HeaderFooterValues.Default })));
        }
        fixture.WriteFile("input/form.docx", memory.ToArray());
        var result = await new DocumentToolService(workspace).FillTemplateAsync("input/form.docx", "output/form.docx",
            [new("Code", "0007"), new("Party", "ООО «Ритм & Ко»")], null);
        Assert.True(result.Artifact?.ContentVerified);
        using var reopened = WordprocessingDocument.Open(Path.Combine(fixture.RootPath, result.Artifact!.Path), false);
        Assert.Equal("№ 0007", reopened.MainDocumentPart!.HeaderParts.Single().Header!.InnerText);
        Assert.Equal("Договор № 0007 с ООО «Ритм & Ко»ООО «Ритм & Ко»", reopened.MainDocumentPart.Document!.Body!.InnerText);
    }

    [Fact]
    public async Task TaggedValueAndRepeatedRowsAreVerifiedInPlace()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var original = RepeatingForm();
        fixture.WriteFile("input/form.docx", original);
        var result = await new DocumentToolService(workspace).FillTemplateAsync("input/form.docx", "output/filled.docx",
            [new("Party", "Север & Юг")], [Positions()]);
        Assert.True(result.Artifact?.ContentVerified);
        Assert.NotNull(result.Artifact!.Download);
        using var reopened = WordprocessingDocument.Open(Path.Combine(fixture.RootPath, result.Artifact!.Path), false);
        var body = reopened.MainDocumentPart!.Document!.Body!;
        Assert.Equal("Контрагент: Север & Юг.", body.Elements<W.Paragraph>().First().InnerText);
        Assert.Equal(new[] { "КодКоличество", "А0012", "Б0020", "А00111" },
            body.Descendants<W.TableRow>().Select(r => r.InnerText));
        Assert.Equal("Подпись", body.Elements<W.Paragraph>().Last().InnerText);
        Assert.Equal(original, File.ReadAllBytes(Path.Combine(fixture.RootPath, "input/form.docx")));
    }

    [Theory]
    [InlineData("Ignore", true, "№ 001 / {{Party}}", null)]
    [InlineData("Empty", true, "№ 001 / ", true)]
    [InlineData("Fail", false, "№ 001 / Юг", null)]
    public async Task PartialFillPreservesAnExplicitlyIgnoredFieldAndReportsOnlyCompleteWork(
        string missing, bool rejectUnknown, string expected, bool? verified)
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        fixture.WriteFile("input/form.docx", Form(new W.Paragraph(Text("№ {{Code}} / {{Party}}"))));
        var values = new List<TemplateScalarValueInput> { new("Code", "001") };
        if (!rejectUnknown)
        {
            values.Add(new("Party", "Юг"));
            values.Add(new("Extra", "лишнее"));
        }
        var result = await new DocumentToolService(workspace).FillTemplateAsync(
            "input/form.docx", "output/form.docx", values, null, missing, rejectUnknown);
        Assert.True(result.Artifact?.Valid);
        Assert.NotNull(result.Artifact!.Download);
        Assert.Equal(verified, result.Artifact.ContentVerified);
        using var doc = WordprocessingDocument.Open(Path.Combine(fixture.RootPath, result.Artifact.Path), false);
        Assert.Equal(expected, doc.MainDocumentPart!.Document!.Body!.InnerText);
    }

    [Theory]
    [InlineData("swapped")]
    [InlineData("lost")]
    [InlineData("hidden")]
    [InlineData("hidden-cell")]
    [InlineData("hidden-in-link")]
    [InlineData("surrounding")]
    public async Task RejectsDamageEvenIfAllRequestedWordsStillOccur(string damage)
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var original = RepeatingForm();
        fixture.WriteFile("input/form.docx", original);
        var result = await new DocumentToolService(workspace).FillTemplateAsync("input/form.docx", "output/filled.docx",
            [new("Party", "Север & Юг")], [Positions()]);
        using var stream = new MemoryStream();
        stream.Write(File.ReadAllBytes(Path.Combine(fixture.RootPath, result.Artifact!.Path)));
        stream.Position = 0;
        using (var doc = WordprocessingDocument.Open(stream, true))
        {
            var body = doc.MainDocumentPart!.Document!.Body!;
            var rows = body.Descendants<W.TableRow>().ToArray();
            switch (damage)
            {
                case "swapped":
                    rows[1].Descendants<W.Text>().Last().Text = "11";
                    rows[3].Descendants<W.Text>().Last().Text = "2";
                    break;
                case "lost":
                    rows[2].Remove();
                    break;
                case "hidden":
                    body.Descendants<W.SdtRun>().Single().Descendants<W.Run>().First().RunProperties =
                        new W.RunProperties(new W.Vanish());
                    break;
                case "hidden-cell":
                    rows[2].Descendants<W.Run>().Last().RunProperties = new W.RunProperties(new W.Vanish());
                    break;
                case "hidden-in-link":
                    var run = rows[1].Descendants<W.Run>().Last();
                    run.InsertAfterSelf(new W.Hyperlink(new W.Run(new W.RunProperties(new W.WebHidden()),
                        new W.Text(run.InnerText))) { Anchor = "section" });
                    run.Remove();
                    break;
                case "surrounding":
                    body.Elements<W.Paragraph>().Last().Remove();
                    break;
            }
        }
        var binding = new TemplateBinding
        {
            Values = new Dictionary<string, string?> { ["Party"] = "Север & Юг" },
            RepeatingTables = [new RepeatingTableBinding
            {
                TablePath = "table#0", TemplateRowIndex = 1,
                Records = Positions().Records.Select(record => (IReadOnlyDictionary<string, string?>)
                    record.Fields.ToDictionary(field => field.Name, field => field.Value)).ToArray(),
            }],
            MissingValueBehavior = MissingTemplateValueBehavior.Fail,
            RejectUnknownValues = true,
            Mode = ChangeMode.Direct,
        };
        var error = Assert.Throws<DocumentToolException>(() => DocumentToolService.VerifyWordTemplate(
            original, stream.ToArray(), DocumentToolService.WordBinding.Controls, binding, default));
        Assert.DoesNotContain("Север", error.Message);
    }

    [Fact]
    public async Task ARemainingMandatoryMarkerCannotProduceADownloadInAMixedForm()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var original = Form(new W.Paragraph(new W.SdtRun(new W.SdtProperties(new W.Tag { Val = "Party" }),
            new W.SdtContentRun(Text("..."))), Text(" № {{Code}}")));
        fixture.WriteFile("input/form.docx", original);
        await Assert.ThrowsAsync<DocumentToolException>(() => new DocumentToolService(workspace).FillTemplateAsync(
            "input/form.docx", "output/form.docx", [new("Party", "Север")], null));
        Assert.False(File.Exists(Path.Combine(fixture.RootPath, "output/form.docx")));
        Assert.Equal(original, File.ReadAllBytes(Path.Combine(fixture.RootPath, "input/form.docx")));
    }

    private static TemplateRepeatingTableInput Positions() => new("table#0", 1,
    [
        new([new("Item", "А001"), new("Qty", "2")]),
        new([new("Item", "Б002"), new("Qty", "0")]),
        new([new("Item", "А001"), new("Qty", "11")]),
    ]);

    private static byte[] RepeatingForm() => Form(
        new W.Paragraph(Text("Контрагент: "), new W.SdtRun(
            new W.SdtProperties(new W.Tag { Val = "Party" }),
            new W.SdtContentRun(Text("{{Party}}"))), Text(".")),
        new W.Table(new W.TableProperties(), new W.TableGrid(new W.GridColumn(), new W.GridColumn()),
            new W.TableRow(Cell("Код"), Cell("Количество")),
            new W.TableRow(new W.TableCell(new W.Paragraph(Text("{{It"), Text("em}}"))), Cell("{{Qty}}"))),
        new W.Paragraph(Text("Подпись")));

    private static W.Run Text(string value) => new(new W.Text(value) { Space = SpaceProcessingModeValues.Preserve });
    private static W.TableCell Cell(string value) => new(new W.Paragraph(Text(value)));

    private static byte[] Form(params OpenXmlElement[] content)
    {
        using var memory = new MemoryStream();
        using (var doc = WordprocessingDocument.Create(memory, WordprocessingDocumentType.Document))
            doc.AddMainDocumentPart().Document = new W.Document(new W.Body(content));
        return memory.ToArray();
    }
}
