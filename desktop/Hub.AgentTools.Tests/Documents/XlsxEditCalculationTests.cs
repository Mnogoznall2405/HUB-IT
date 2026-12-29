using ClosedXML.Excel;
using DocumentFormat.OpenXml.Packaging;
using Hub.AgentTools.Documents;
using Hub.AgentTools.Workspace;
using Xunit;
using S = DocumentFormat.OpenXml.Spreadsheet;

namespace Hub.AgentTools.Tests.Documents;

public sealed class XlsxEditCalculationTests
{
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task EditStoresVerifiedLineTotalsAndSumWithoutOpeningExcel(bool createFromTemplate)
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        await service.CreateXlsxAsync("output/base.xlsx", "Data", [
            ["Qty", "Price", "Total"], ["3", "100", ""], ["2", "120", ""], ["", "", ""]
        ], [1, 2], true);
        const string plan = """
            [{"op":"setCell","target":{"sheetId":1,"address":"C2"},"formula":"A2*B2"},
             {"op":"setCell","target":{"sheetId":1,"address":"C3"},"formula":"$A$3*B3"},
             {"op":"setCell","target":{"sheetId":1,"address":"C4"},"formula":"SUM(C2:C3)"}]
            """;
        const string path = "output/final.xlsx";
        var result = createFromTemplate
            ? await service.CreateOfficeDocumentAsync(path, plan, ".xlsx", "output/base.xlsx")
            : await service.EditOfficeDocumentAsync("output/base.xlsx", path, plan, ".xlsx");
        Assert.True(result.Valid && result.Committed);
        Assert.NotNull(result.Artifact?.Download);
        Assert.Equal(new XlsxCalculationSummary(3, 3, 0), result.Artifact.Calculation);
        Assert.DoesNotContain(result.Artifact.Warnings, w => w.Contains("SUM", StringComparison.Ordinal));
        using var package = SpreadsheetDocument.Open(Path.Combine(fixture.RootPath, path), false);
        var cells = package.WorkbookPart!.WorksheetParts.Single().Worksheet!.Descendants<S.Cell>()
            .Where(c => c.CellFormula is not null).ToDictionary(c => c.CellReference!.Value!);
        Assert.Equal("300", cells["C2"].CellValue?.Text);
        Assert.Equal("240", cells["C3"].CellValue?.Text);
        Assert.Equal("SUM(C2:C3)", cells["C4"].CellFormula!.Text);
        Assert.Equal("540", cells["C4"].CellValue?.Text);
    }

    [Fact]
    public async Task TypedCreateAndFillByKeyRefreshTheSameFormulaAndNeverWriteDuringPreview()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        const string typed = """
            [{"op":"setCell","target":{"sheetId":1,"address":"A1"},"value":"Item","valueKind":"String"},
             {"op":"setCell","target":{"sheetId":1,"address":"B1"},"value":"Qty","valueKind":"String"},
             {"op":"setCell","target":{"sheetId":1,"address":"A2"},"value":"Paper","valueKind":"String"},
             {"op":"setCell","target":{"sheetId":1,"address":"C2"},"formula":"B2*120"}]
            """;
        const string path = "output/order.xlsx";
        var created = await service.CreateTypedOfficeArtifactAsync(path, typed, ".xlsx");
        Assert.True(created.Valid);
        Assert.Equal(new XlsxCalculationSummary(1, 1, 0), created.Calculation);
        using var original = new XLWorkbook(Path.Combine(fixture.RootPath, path));
        var sheet = original.Worksheet(1);
        Assert.Equal(0, sheet.Cell("C2").CachedValue.GetNumber());

        var fill = $$$"""[{"op":"fillByKey","sheet":"{{{sheet.Name}}}","key":"Item","target":"Qty","values":{"Paper":"2"}}]""";
        const string output = "output/filled.xlsx";
        var preview = await service.EditOfficeDocumentAsync(path, output, fill, ".xlsx", preview: true);
        Assert.False(preview.Committed);
        Assert.False(File.Exists(Path.Combine(fixture.RootPath, output)));
        var result = await service.EditOfficeDocumentAsync(path, output, fill, ".xlsx");
        Assert.True(result.Valid);
        Assert.Equal(1, result.Report.GetProperty("verified").GetInt32());
        Assert.Equal(new XlsxCalculationSummary(1, 1, 0), result.Artifact?.Calculation);
        using var edited = new XLWorkbook(Path.Combine(fixture.RootPath, output));
        Assert.Equal(240, edited.Worksheet(1).Cell("C2").CachedValue.GetNumber());
    }

    [Theory]
    [InlineData("array")]
    [InlineData("dataTable")]
    [InlineData("implicit")]
    [InlineData("badAnchor")]
    [InlineData("overwriteMember")]
    [InlineData("overwriteAnchor")]
    public async Task RangeMembersNeverActAsLiteralInputsAndOptionalAddressesWork(string mode)
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var path = fixture.WriteFile("input/range.xlsx", []);
        using (var book = new XLWorkbook())
        {
            var sheet = book.AddWorksheet("Data");
            sheet.Cell("A2").Value = 3;
            sheet.Cell("B2").FormulaA1 = "A2*100";
            sheet.Cell("C2").Value = 999;
            sheet.Cell("D2").FormulaA1 = "C2+5";
            book.SaveAs(path);
        }
        using (var package = SpreadsheetDocument.Open(path, true))
        {
            var sheet = package.WorkbookPart!.WorksheetParts.Single().Worksheet!;
            var anchor = sheet.Descendants<S.Cell>().Single(c => c.CellReference == "B2");
            anchor.CellValue = new S.CellValue(888);
            if (mode == "implicit") anchor.CellReference = null;
            else
            {
                anchor.CellFormula!.FormulaType = mode == "dataTable" ? S.CellFormulaValues.DataTable : S.CellFormulaValues.Array;
                anchor.CellFormula.Reference = mode == "badAnchor" ? "D2:E2" : "B2:C2";
                if (mode == "dataTable") anchor.CellFormula.Text = "";
            }
        }
        var target = mode switch { "overwriteAnchor" => "B2", "overwriteMember" => "C2", _ => "A1" };
        var service = new DocumentToolService(workspace);
        var plan = $$"""[{"op":"setCell","target":{"sheetId":1,"address":"{{target}}"},"value":"Top","valueKind":"String"}]""";
        if (mode is "badAnchor" or "overwriteAnchor" or "overwriteMember")
        {
            await Assert.ThrowsAsync<DocumentToolException>(() =>
                service.EditOfficeDocumentAsync("input/range.xlsx", "output/range.xlsx", plan, ".xlsx"));
            Assert.False(File.Exists(Path.Combine(fixture.RootPath, "output/range.xlsx")));
            return;
        }
        var result = await service.EditOfficeDocumentAsync("input/range.xlsx", "output/range.xlsx", plan, ".xlsx");
        Assert.True(result.Valid, result.Report.GetRawText());
        using var output = SpreadsheetDocument.Open(Path.Combine(fixture.RootPath, "output/range.xlsx"), false);
        var cells = output.WorkbookPart!.WorksheetParts.Single().Worksheet!.Descendants<S.Cell>()
            .ToDictionary(c => c.CellReference!.Value!);
        if (mode == "implicit")
        {
            Assert.Equal("300", cells["B2"].CellValue?.Text);
            Assert.Equal("1004", cells["D2"].CellValue?.Text);
            return;
        }
        Assert.Equal(new XlsxCalculationSummary(2, 0, 2), result.Artifact?.Calculation);
        Assert.True(output.WorkbookPart.Workbook!.CalculationProperties!.FullCalculationOnLoad!.Value);
        Assert.NotNull(cells["B2"].CellFormula);
        Assert.Null(cells["B2"].CellValue);
        Assert.Null(cells["C2"].CellValue);
        Assert.Null(cells["D2"].CellValue);
        Assert.Equal("3", cells["A2"].CellValue!.Text);
    }

    [Fact]
    public async Task AnOperandChangeInvalidatesUnsafeCachesButKeepsIndependentArithmetic()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var path = fixture.WriteFile("input/stale.xlsx", []);
        using (var book = new XLWorkbook())
        {
            var sheet = book.AddWorksheet("Data");
            sheet.Cell("A1").Value = 1;
            sheet.Cell("A2").Value = "7";
            sheet.Cell("A3").Value = "9007199254740993";
            string[] formulas = ["C1", "B1", "ABS(-1)", "A1/0", "SUM(A2:A2)", "SUM(A1:A1048576)",
                                 "A3+1", "B1+1", "A1*20"];
            for (var i = 0; i < formulas.Length; i++)
                sheet.Cell(1, i + 2).FormulaA1 = formulas[i];
            book.SaveAs(path);
        }
        using (var package = SpreadsheetDocument.Open(path, true))
        {
            var sheet = package.WorkbookPart!.WorksheetParts.Single().Worksheet!;
            foreach (var cell in sheet.Descendants<S.Cell>().Where(c => c.CellFormula is not null))
                cell.CellValue = new S.CellValue(999);
            sheet.Save();
        }
        var original = File.ReadAllBytes(path);
        const string plan = """[{"op":"setCell","target":{"sheetId":1,"address":"A1"},"value":"12","valueKind":"Number"}]""";
        var result = await new DocumentToolService(workspace).EditOfficeDocumentAsync(
            "input/stale.xlsx", "output/revised.xlsx", plan, ".xlsx");
        Assert.True(result.Valid);
        Assert.Equal(original, File.ReadAllBytes(path));
        using var output = new XLWorkbook(Path.Combine(fixture.RootPath, "output/revised.xlsx"));
        var actual = output.Worksheet(1);
        for (var column = 2; column <= 9; column++)
        {
            Assert.True(actual.Cell(1, column).HasFormula);
            Assert.True(actual.Cell(1, column).CachedValue.IsBlank);
        }
        Assert.Equal(240, actual.Cell("J1").CachedValue.GetNumber());
        Assert.Equal(new XlsxCalculationSummary(9, 1, 8), result.Artifact?.Calculation);
        Assert.Contains(result.Artifact!.Warnings, warning => warning.Contains("SUM", StringComparison.Ordinal));
    }
}
