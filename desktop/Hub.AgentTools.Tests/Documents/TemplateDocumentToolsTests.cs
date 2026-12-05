using DocumentFormat.OpenXml;
using DocumentFormat.OpenXml.Packaging;
using DocumentFormat.OpenXml.Wordprocessing;
using Hub.AgentTools.Documents;
using Hub.AgentTools.Workspace;
using Xunit;

namespace Hub.AgentTools.Tests.Documents;

public sealed class TemplateDocumentToolsTests
{
    [Fact]
    public async Task InspectTemplate_DiscoversContentControlAndRepeatingRowCandidate()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        fixture.WriteFile("input/template.docx", CreateTemplateDocx());

        var result = await service.InspectTemplateAsync("input/template.docx");
        var json = result.Discovery.GetRawText();

        Assert.Equal("docx", result.Format);
        Assert.Contains("EmployeeName", json);
        Assert.Contains("repeatingRows", json, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task FillTemplate_ReplacesContentControlAndRepeatsSplitRunRowsWithoutChangingTemplate()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        var templateBytes = CreateTemplateDocx();
        fixture.WriteFile("input/template.docx", templateBytes);

        var result = await service.FillTemplateAsync(
            "input/template.docx",
            "output/filled.docx",
            scalarValues: [new TemplateScalarValueInput("EmployeeName", "Пётр Петров")],
            repeatingTables: [new TemplateRepeatingTableInput("table#0", 1,
            [
                new TemplateRepeatingRowInput([new TemplateScalarValueInput("Item", "Ноутбук"), new TemplateScalarValueInput("Qty", "2")]),
                new TemplateRepeatingRowInput([new TemplateScalarValueInput("Item", "Монитор"), new TemplateScalarValueInput("Qty", "3")]),
            ])]);

        Assert.True(result.Committed, result.Report.ToString());
        Assert.True(result.Artifact is not null, result.Report.ToString());
        Assert.True(result.Artifact!.Valid, string.Join(";", result.Artifact.Errors.Select(e => e.Description)));
        var text = (await service.ReadDocumentAsync("output/filled.docx")).Text;
        Assert.Contains("Пётр Петров", text);
        Assert.Contains("Ноутбук", text);
        Assert.Contains("Монитор", text);
        Assert.DoesNotContain("{{EmployeeName}}", text);
        Assert.DoesNotContain("{{Item}}", text);
        Assert.Equal(templateBytes, await File.ReadAllBytesAsync(Path.Combine(fixture.RootPath, "input", "template.docx")));
    }

    private static byte[] CreateTemplateDocx()
    {
        using var memory = new MemoryStream();
        using (var document = WordprocessingDocument.Create(memory, WordprocessingDocumentType.Document))
        {
            var main = document.AddMainDocumentPart();
            main.Document = new Document(new Body());
            var body = main.Document.Body!;
            body.Append(new SdtBlock(
                new SdtProperties(new SdtAlias { Val = "EmployeeName" }, new Tag { Val = "EmployeeName" }),
                new SdtContentBlock(new Paragraph(new Run(new Text("{{EmployeeName}}"))))));

            var table = new Table(new TableProperties(), new TableGrid(new GridColumn { Width = "3000" }, new GridColumn { Width = "1200" }));
            table.Append(new TableRow(CellText("Наименование"), CellText("Количество")));
            var templateRow = new TableRow(
                Cell(new Run(new Text("{{It")), new Run(new Text("em}}"))),
                Cell(new Run(new Text("{{Qt")), new Run(new Text("y}}"))));
            table.Append(templateRow);
            body.Append(table);
            main.Document.Save();
        }

        return memory.ToArray();

        static TableCell Cell(params Run[] runs) => new(new Paragraph(runs));
        static TableCell CellText(string text) => new(new Paragraph(new Run(new Text(text))));
    }
}
