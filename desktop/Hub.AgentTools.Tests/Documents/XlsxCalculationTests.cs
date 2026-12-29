using ClosedXML.Excel;
using DocumentFormat.OpenXml.Packaging;
using Hub.AgentTools.Documents;
using Hub.AgentTools.Workspace;
using Xunit;
using S = DocumentFormat.OpenXml.Spreadsheet;

namespace Hub.AgentTools.Tests.Documents;

public sealed class XlsxCalculationTests
{
    [Fact]
    public async Task CachedTotalsAreAvailableWithoutAnExcelEngineAndKeepCodesAsText()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        using (var book = new XLWorkbook())
        {
            var sheet = book.AddWorksheet("Data");
            sheet.Cell("A3").Value = "{{Code}}";
            sheet.Cell("B3").Value = "{{Qty}}";
            sheet.Cell("C3").Value = "{{Cost}}";
            sheet.Cell("D3").FormulaA1 = "B3*C3+$G$3";
            sheet.Cell("G3").Value = 5;
            sheet.Cell("D4").FormulaA1 = "SUM(D3:D3)";
            sheet.Cell("E1").FormulaA1 = "(D4-10)/2";
            book.SaveAs(fixture.WriteFile("input/form.xlsx", []));
        }
        var result = await new DocumentToolService(workspace).FillTemplateAsync(
            "input/form.xlsx", "output/form.xlsx", null, [new("sheet#0/row#3", 2, [
                new([new("Code", "0001"), new("Qty", "2"), new("Cost", "40.50")]),
                new([new("Code", "0002"), new("Qty", "3"), new("Cost", "80")]),
            ])]);
        Assert.True(result.Artifact?.ContentVerified);
        using var output = new XLWorkbook(Path.Combine(fixture.RootPath, "output/form.xlsx"));
        var actual = output.Worksheet(1);
        Assert.Equal("0002", actual.Cell("A4").GetText());
        Assert.Equal("40.50", actual.Cell("C3").GetText());
        Assert.Equal(86, actual.Cell("D3").CachedValue.GetNumber());
        Assert.Equal(245, actual.Cell("D4").CachedValue.GetNumber());
        Assert.Equal(331, actual.Cell("D5").CachedValue.GetNumber());
        Assert.Equal(160.5, actual.Cell("E1").CachedValue.GetNumber());
    }

    [Fact]
    public async Task LongIdentifiersAndConstantsStayUncachedWithoutPenalizingLeadingZeroes()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        using (var book = new XLWorkbook())
        {
            var sheet = book.AddWorksheet("Data");
            book.DefinedNames.Add("LeftCode", sheet.Range("A1"));
            book.DefinedNames.Add("RightCode", sheet.Range("B1"));
            sheet.Cell("C1").FormulaA1 = "A1-B1";
            sheet.Cell("D1").FormulaA1 = "9007199254740993-9007199254740992";
            sheet.Cell("E1").FormulaA1 = "C1+2";
            sheet.Cell("F1").Value = "000000000000000007";
            sheet.Cell("G1").FormulaA1 = "F1+000000000000000008";
            sheet.Cell("H1").FormulaA1 = "0.1234567890123456+1";
            book.SaveAs(fixture.WriteFile("input/form.xlsx", []));
        }
        var result = await new DocumentToolService(workspace).FillTemplateAsync(
            "input/form.xlsx", "output/form.xlsx",
            [new("LeftCode", "9007199254740993"), new("RightCode", "9007199254740992")], null);
        Assert.True(result.Valid);
        Assert.Null(result.Artifact?.ContentVerified);
        using var output = new XLWorkbook(Path.Combine(fixture.RootPath, "output/form.xlsx"));
        var actual = output.Worksheet(1);
        Assert.Equal("9007199254740993", actual.Cell("A1").GetText());
        Assert.Equal("9007199254740992", actual.Cell("B1").GetText());
        foreach (var address in new[] { "C1", "D1", "E1", "H1" })
            Assert.True(actual.Cell(address).CachedValue.IsBlank);
        Assert.Equal(15, actual.Cell("G1").CachedValue.GetNumber());
    }

    [Fact]
    public async Task CyclesUnsupportedReferencesAndTextSumsDoNotKeepStaleNumericValues()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var path = fixture.WriteFile("input/form.xlsx", []);
        using (var book = new XLWorkbook())
        {
            var sheet = book.AddWorksheet("Data");
            book.DefinedNames.Add("Code", sheet.Range("A1"));
            string[] formulas = ["SUM(A1:A1)", "D1+1", "C1-1", "1/0", "ABS(-1)", "F1*10",
                "SUM(A2:A1048576)", "A1", "XFE1", "A1048577", "2+3"];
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
        var result = await new DocumentToolService(workspace).FillTemplateAsync(
            "input/form.xlsx", "output/form.xlsx", [new("Code", "0008")], null);
        Assert.True(result.Valid);
        Assert.Null(result.Artifact?.ContentVerified);
        Assert.Contains("SUM", result.Report.GetProperty("Items")[0].GetProperty("Diagnostics")[0].GetString());
        using var output = new XLWorkbook(Path.Combine(fixture.RootPath, "output/form.xlsx"));
        var actual = output.Worksheet(1);
        Assert.Equal("0008", actual.Cell("A1").GetText());
        for (var col = 2; col <= 11; col++)
        {
            Assert.True(actual.Cell(1, col).HasFormula);
            Assert.True(actual.Cell(1, col).CachedValue.IsBlank);
        }
        Assert.Equal(5, actual.Cell("L1").CachedValue.GetNumber());
    }
}
