using ClosedXML.Excel;
using DocumentFormat.OpenXml.Packaging;
using Hub.AgentTools.Documents;
using Hub.AgentTools.Workspace;
using W = DocumentFormat.OpenXml.Wordprocessing;
using Xunit;

namespace Hub.AgentTools.Tests.Documents;

public sealed class OfficeFillByKeyTests
{
    private const string ExcelPlan = """
        [{"op":"fillByKey","sheet":"Plan","key":"Unit","target":"Head","values":{"Sales":"001","Research":"Smith"}}]
        """;

    [Fact]
    public async Task Excel_RepeatedKeysSkipOccupiedCellsAndPreserveLayout()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        var file = fixture.WriteFile("input/a.xlsx", []);
        using (var book = new XLWorkbook())
        {
            var sheet = book.AddWorksheet("Plan");
            sheet.Cell("B1").Value = "Unit";
            sheet.Cell("D1").Value = "Head";
            for (var i = 2; i <= 105; i++)
                sheet.Cell(i, 2).Value = i < 102 ? "Sales" : "Research";
            sheet.Cell("D2").Style.Font.Bold = true;
            sheet.Cell("D3").Value = "Manual";
            sheet.Cell("D4").FormulaA1 = "1+2";
            sheet.Cell("B105").Value = "Unknown";
            sheet.Cell("F10").Value = "End";
            sheet.Cell("B106").FormulaA1 = "B2";
            book.AddWorksheet("Other").Cell("B2").Value = "Sales";
            book.SaveAs(file);
        }
        var original = File.ReadAllBytes(file);
        var preview = await service.EditOfficeDocumentAsync("input/a.xlsx", "output/b.xlsx",
            """[{"op":"fillByKey","sheet":"Plan","key":"Unit","target":"Head"}]""", ".xlsx", preview: true);
        Assert.False(preview.Committed);
        Assert.Equal(3, preview.Report.GetProperty("keys").GetArrayLength());
        var result = await service.EditOfficeDocumentAsync("input/a.xlsx", "output/b.xlsx", ExcelPlan, ".xlsx");
        Assert.True(result.Valid && result.Committed);
        Assert.Equal(101, result.Report.GetProperty("verified").GetInt32());
        Assert.Equal(1, result.Report.GetProperty("unmatchedRows").GetInt32());
        Assert.Equal(2, result.Report.GetProperty("occupied").GetInt32());
        Assert.Equal(1, result.Report.GetProperty("formulaKeysSkipped").GetInt32());
        Assert.Equal(original, File.ReadAllBytes(file));
        using var actual = new XLWorkbook(Path.Combine(fixture.RootPath, "output/b.xlsx"));
        var plan = actual.Worksheet("Plan");
        Assert.True(plan.Cell("D2").Style.Font.Bold);
        Assert.Equal("001", plan.Cell("D2").GetString());
        Assert.Equal("Manual", plan.Cell("D3").GetString());
        Assert.Equal("1+2", plan.Cell("D4").FormulaA1);
        Assert.Equal("Smith", plan.Cell("D104").GetString());
        Assert.True(plan.Cell("D105").IsEmpty());
        Assert.Equal("End", plan.Cell("F10").GetString());
        Assert.True(actual.Worksheet("Other").Cell("D2").IsEmpty());
    }

    [Theory]
    [InlineData("duplicate")]
    [InlineData("merged")]
    [InlineData("unknown")]
    [InlineData("overlap")]
    public async Task Excel_UnsafeMappingLeavesNoCopy(string kind)
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        var file = fixture.WriteFile("input/a.xlsx", []);
        using (var book = new XLWorkbook())
        {
            var sheet = book.AddWorksheet("Plan");
            sheet.Cell("A1").Value = "Unit";
            sheet.Cell("B1").Value = "Head";
            sheet.Cell("A2").Value = "Sales";
            sheet.Cell("A3").Value = "Research";
            if (kind == "merged") sheet.Range("B2:B3").Merge();
            if (kind == "overlap") sheet.Cell("C1").Value = "Head";
            book.SaveAs(file);
        }
        var plan = kind switch
        {
            "duplicate" => ExcelPlan.Replace("Research", "sales"),
            "unknown" => ExcelPlan.Replace("Research", "Other"),
            _ => ExcelPlan,
        };
        await Assert.ThrowsAsync<DocumentToolException>(() =>
            service.EditOfficeDocumentAsync("input/a.xlsx", "output/b.xlsx", plan, ".xlsx"));
        Assert.False(File.Exists(Path.Combine(fixture.RootPath, "output/b.xlsx")));
    }

    [Fact]
    public async Task Excel_PreviewContinuesWithDistinctKeysWithoutWriting()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        var file = fixture.WriteFile("input/a.xlsx", []);
        using (var book = new XLWorkbook())
        {
            var sheet = book.AddWorksheet("Plan");
            sheet.Cell("A1").Value = "Unit";
            sheet.Cell("B1").Value = "Head";
            for (var i = 1; i <= 53; i++)
                sheet.Cell(i + 1, 1).Value = $"Unit {i}";
            sheet.Cell("A55").Value = "Unit 1";
            book.SaveAs(file);
        }
        var preview = await service.EditOfficeDocumentAsync("input/a.xlsx", "output/b.xlsx",
            """[{"op":"fillByKey","sheet":"Plan","key":"Unit","target":"Head","offset":50}]""", ".xlsx", preview: true);
        Assert.Equal(53, preview.Report.GetProperty("keyCount").GetInt32());
        Assert.Equal(3, preview.Report.GetProperty("keys").GetArrayLength());
        Assert.Equal("Unit 51", preview.Report.GetProperty("keys")[0].GetString());
        Assert.False(preview.Report.GetProperty("truncated").GetBoolean());
        Assert.False(File.Exists(Path.Combine(fixture.RootPath, "output/b.xlsx")));
    }

    [Fact]
    public async Task Excel_ArrayStartingOutsideTargetIsNotOverwritten()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        var file = fixture.WriteFile("input/a.xlsx", []);
        using (var book = new XLWorkbook())
        {
            var sheet = book.AddWorksheet("Plan");
            sheet.Cell("A1").Value = "Unit";
            sheet.Cell("C1").Value = "Head";
            sheet.Cell("A2").Value = "Sales";
            sheet.Cell("A3").Value = "Research";
            sheet.Range("B2:C3").FormulaArrayA1 = "A2:A3";
            book.SaveAs(file);
        }
        await Assert.ThrowsAsync<DocumentToolException>(() =>
            service.EditOfficeDocumentAsync("input/a.xlsx", "output/b.xlsx", ExcelPlan, ".xlsx"));
        Assert.False(File.Exists(Path.Combine(fixture.RootPath, "output/b.xlsx")));
    }

    [Theory]
    [InlineData("wrapped")]
    [InlineData("shifted")]
    [InlineData("split")]
    public async Task Word_ComplexLayoutNeverWritesAnotherRow(string kind)
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        var file = fixture.WriteFile("input/a.docx", []);
        static W.TableCell Cell(string value) => new(new W.Paragraph(new W.Run(new W.Text(value))));
        static W.Table Table(W.TableCell key) => new(new W.TableProperties(),
            new W.TableGrid(new W.GridColumn(), new W.GridColumn()),
            new W.TableRow(Cell("Unit"), Cell("Head")), new W.TableRow(key, Cell("")));
        using (var doc = WordprocessingDocument.Create(file, DocumentFormat.OpenXml.WordprocessingDocumentType.Document))
        {
            var body = new W.Body();
            if (kind == "shifted")
            {
                var table = Table(Cell("Sales"));
                table.GetFirstChild<W.TableGrid>()!.AppendChild(new W.GridColumn());
                table.Elements<W.TableRow>().First().PrependChild(new W.TableRowProperties(new W.GridAfter { Val = 1 }));
                table.Elements<W.TableRow>().Last().PrependChild(new W.TableRowProperties(new W.GridBefore { Val = 1 }));
                body.AppendChild(table);
            }
            else if (kind == "wrapped")
                body.AppendChild(new W.SdtBlock(new W.SdtContentBlock(Table(Cell("Sales")))));
            else
                body.AppendChild(Table(new W.TableCell(new W.Paragraph(new W.Run(new W.Text("Sa"))),
                    new W.Paragraph(new W.Run(new W.Text("les"))))));
            body.AppendChild(Table(Cell("Sales")));
            doc.AddMainDocumentPart().Document = new W.Document(body);
        }
        await Assert.ThrowsAsync<DocumentToolException>(() => service.EditOfficeDocumentAsync("input/a.docx", "output/b.docx",
            """[{"op":"fillByKey","table":1,"key":"Unit","target":"Head","values":{"Sales":"Lee"}}]""", ".docx"));
        Assert.False(File.Exists(Path.Combine(fixture.RootPath, "output/b.docx")));
    }

    [Fact]
    public async Task Word_PreservesRunFormattingAndSkipsExistingValues()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        var file = fixture.WriteFile("input/a.docx", []);
        static W.TableRow Row(string key, string value) => new(
            new W.TableCell(new W.Paragraph(new W.Run(new W.Text(key)))),
            new W.TableCell(new W.Paragraph(new W.Run(new W.RunProperties(new W.Bold()), new W.Text(value)))));
        using (var doc = WordprocessingDocument.Create(file, DocumentFormat.OpenXml.WordprocessingDocumentType.Document))
        {
            doc.AddMainDocumentPart().Document = new W.Document(new W.Body(
                new W.Paragraph(new W.Run(new W.Text("Title"))),
                new W.Table(new W.TableProperties(), new W.TableGrid(new W.GridColumn(), new W.GridColumn()),
                    Row("Unit", "Head"), Row("Sales", ""), Row("Sales", "Manual"), Row("Sales", ""))));
        }
        var original = File.ReadAllBytes(file);
        var result = await service.EditOfficeDocumentAsync("input/a.docx", "output/b.docx",
            """[{"op":"fillByKey","table":1,"key":"Unit","target":"Head","values":{"Sales":"Кузнецова"}}]""", ".docx");
        Assert.True(result.Valid && result.Committed);
        Assert.Equal(2, result.Report.GetProperty("verified").GetInt32());
        Assert.Equal(original, File.ReadAllBytes(file));
        using var output = WordprocessingDocument.Open(Path.Combine(fixture.RootPath, "output/b.docx"), false);
        var body = output.MainDocumentPart!.Document!.Body!;
        Assert.Equal("Title", body.Elements<W.Paragraph>().Single().InnerText);
        var targets = body.Descendants<W.TableRow>().Select(r => r.Elements<W.TableCell>().Last()).ToList();
        Assert.Equal(new[] { "Head", "Кузнецова", "Manual", "Кузнецова" }, targets.Select(c => c.InnerText));
        Assert.All(targets, c => Assert.Single(c.Descendants<W.Bold>()));
    }
}
