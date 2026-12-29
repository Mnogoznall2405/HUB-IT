using ClosedXML.Excel;
using DocumentFormat.OpenXml.Packaging;
using S = DocumentFormat.OpenXml.Spreadsheet;
using Hub.AgentTools.Documents;
using Hub.AgentTools.Workspace;
using Xunit;

namespace Hub.AgentTools.Tests.Documents;

public sealed class XlsxTemplateVerificationTests
{
    [Fact]
    public async Task RepeatedRowsKeepMergedTextAbsoluteReferencesAndTypedLiterals()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        using (var book = new XLWorkbook())
        {
            var sheet = book.AddWorksheet("Ведомость");
            sheet.Cell("A1").Value = 2;
            sheet.Range("A3:B3").Merge();
            sheet.Cell("A3").Value = "Артикул: {{Code}}";
            sheet.Cell("A3").Style.Font.Bold = true;
            sheet.Cell("C3").Value = "{{Price}}";
            sheet.Cell("D3").Value = 2.5;
            sheet.Cell("D3").Style.NumberFormat.Format = "0.00";
            sheet.Cell("E3").FormulaA1 = "C3*D3+$D$3";
            sheet.Cell("F3").Value = new DateTime(2026, 12, 31);
            sheet.Cell("G3").FormulaA1 = "C3+$H$5";
            sheet.Cell("H5").Value = 7;
            sheet.Cell("E4").FormulaA1 = "SUM(E3:E3)";
            sheet.Range("A5:D5").Merge();
            book.DefinedNames.Add("Footer", sheet.Range("A5"));
            book.AddWorksheet("Контроль").Cell("A1").Value = "001";
            book.SaveAs(fixture.WriteFile("input/form.xlsx", []));
        }

        // openpyxl puts font names before size and colour. Exercise fill_template
        // specifically, which has a different output path from edit_xlsx.
        using (var package = SpreadsheetDocument.Open(Path.Combine(fixture.RootPath, "input/form.xlsx"), true))
        {
            var styles = package.WorkbookPart!.WorkbookStylesPart!.Stylesheet!;
            var font = styles.Fonts!.Elements<S.Font>().First();
            var name = font.FontName!;
            name.Remove();
            font.PrependChild(name);
            styles.Save();
        }

        var result = await service.FillTemplateAsync("input/form.xlsx", "output/form.xlsx",
            [new("Footer", "'001")], [new("sheet#0/row#3", 2, [
                new([new("Code", "0004"), new("Price", "2.50")]),
                new([new("Code", "0005"), new("Price", "004")]),
            ])]);

        Assert.True(result.Valid, result.Report.GetRawText());
        Assert.True(result.Artifact?.ContentVerified);
        Assert.NotNull(result.Artifact?.Download);
        using var output = new XLWorkbook(Path.Combine(fixture.RootPath, "output/form.xlsx"));
        var actual = output.Worksheet(1);
        Assert.True(actual.Cell("A4").IsMerged());
        Assert.True(actual.Cell("A4").Style.Font.Bold);
        Assert.Equal("Артикул: 0005", actual.Cell("A4").GetText());
        Assert.Equal("004", actual.Cell("C4").GetText());
        Assert.Equal(2.5, actual.Cell("D4").GetDouble());
        Assert.Equal("0.00", actual.Cell("D4").Style.NumberFormat.Format);
        Assert.Equal("C4*D4+$D$3", actual.Cell("E4").FormulaA1);
        Assert.Equal(new DateTime(2026, 12, 31), actual.Cell("F4").GetDateTime());
        Assert.Equal("SUM(E3:E4)", actual.Cell("E5").FormulaA1);
        Assert.Equal("C3+$H$6", actual.Cell("G3").FormulaA1);
        Assert.Equal("C4+$H$6", actual.Cell("G4").FormulaA1);
        Assert.Equal(7, actual.Cell("H6").GetDouble());
        Assert.True(actual.Cell("A6").IsMerged());
        Assert.Equal("'001", actual.Cell("A6").GetText());
        Assert.Equal("001", output.Worksheet(2).Cell("A1").GetText());
    }

    [Theory]
    [InlineData("Ignore", true)]
    [InlineData("Fail", false)]
    public async Task PermissiveFillDoesNotClaimCompleteVerification(string behavior, bool strict)
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        using (var book = new XLWorkbook())
        {
            var sheet = book.AddWorksheet("Data");
            book.DefinedNames.Add("Customer", sheet.Range("B3"));
            if (strict)
                book.DefinedNames.Add("Signer", sheet.Range("B4"));
            book.SaveAs(fixture.WriteFile("input/form.xlsx", []));
        }
        var values = new List<TemplateScalarValueInput> { new("Customer", "001") };
        if (!strict)
            values.Add(new("Extra", "ignored"));
        var result = await new DocumentToolService(workspace).FillTemplateAsync(
            "input/form.xlsx", "output/form.xlsx", values, null, behavior, strict);
        Assert.True(result.Valid);
        Assert.NotNull(result.Artifact?.Download);
        Assert.Null(result.Artifact.ContentVerified);
    }

    [Fact]
    public async Task ConflictingNamedFieldsCannotProduceADownload()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        using (var book = new XLWorkbook())
        {
            var sheet = book.AddWorksheet("Data");
            book.DefinedNames.Add("Customer", sheet.Range("B3"));
            book.DefinedNames.Add("Signer", sheet.Range("B3"));
            book.SaveAs(fixture.WriteFile("input/form.xlsx", []));
        }

        var service = new DocumentToolService(workspace);
        var error = await Assert.ThrowsAsync<DocumentToolException>(() => service.FillTemplateAsync(
            "input/form.xlsx", "output/wrong.xlsx", [new("Customer", "Private"), new("Signer", "Other")], null));

        Assert.DoesNotContain("Private", error.Message);
        Assert.False(File.Exists(Path.Combine(fixture.RootPath, "output/wrong.xlsx")));
    }

    [Fact]
    public async Task EmptySelectionRemovesOnlyDiscoveredMarkersAndRefusesOrdinaryRows()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        using (var book = new XLWorkbook())
        {
            var sheet = book.AddWorksheet("Data");
            sheet.Cell("A2").Value = "Код: {{Code}}";
            sheet.Cell("B2").Value = "{{Qty}}";
            sheet.Cell("C2").Value = 15;
            sheet.Cell("D2").FormulaA1 = "B2*C2";
            sheet.Range("E2:F2").Merge();
            sheet.Cell("E2").Value = "Итого";
            sheet.Cell("A5").Value = "Нельзя стирать";
            sheet.Cell("D5").FormulaA1 = "SUM(D2:D4)";
            book.SaveAs(fixture.WriteFile("input/form.xlsx", []));
        }

        var service = new DocumentToolService(workspace);
        await Assert.ThrowsAsync<DocumentToolException>(() => service.FillTemplateAsync(
            "input/form.xlsx", "output/wrong.xlsx", null, [new("sheet#0/row#5", 4, [])]));
        Assert.False(File.Exists(Path.Combine(fixture.RootPath, "output/wrong.xlsx")));
        var result = await service.FillTemplateAsync(
            "input/form.xlsx", "output/empty.xlsx", null, [new("sheet#0/row#2", 1, [])]);
        Assert.True(result.Artifact?.ContentVerified);
        using var output = new XLWorkbook(Path.Combine(fixture.RootPath, "output/empty.xlsx"));
        var actual = output.Worksheet(1);
        Assert.Equal("Код: ", actual.Cell("A2").GetText());
        Assert.True(actual.Cell("B2").IsEmpty());
        Assert.Equal(15, actual.Cell("C2").GetDouble());
        Assert.Equal("B2*C2", actual.Cell("D2").FormulaA1);
        Assert.Equal("Итого", actual.Cell("E2").GetText());
        Assert.True(actual.Cell("E2").IsMerged());
        Assert.Equal("Нельзя стирать", actual.Cell("A5").GetText());
        Assert.Equal("SUM(D2:D4)", actual.Cell("D5").FormulaA1);
    }

    [Fact]
    public async Task DoNotExpandVerticallyMergedRecords()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        using (var book = new XLWorkbook())
        {
            var sheet = book.AddWorksheet("Data");
            sheet.Cell("A2").Value = "{{Code}}";
            sheet.Range("A2:A3").Merge();
            sheet.Cell("B2").Value = "{{Qty}}";
            book.SaveAs(fixture.WriteFile("input/form.xlsx", []));
        }

        var service = new DocumentToolService(workspace);
        await Assert.ThrowsAsync<DocumentToolException>(() => service.FillTemplateAsync(
            "input/form.xlsx", "output/ambiguous.xlsx", null, [new("sheet#0/row#2", 1, [
                new([new("Code", "001"), new("Qty", "2")]),
                new([new("Code", "002"), new("Qty", "3")]),
            ])]));
        Assert.False(File.Exists(Path.Combine(fixture.RootPath, "output/ambiguous.xlsx")));
    }
}
