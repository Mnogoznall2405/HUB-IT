using ClosedXML.Excel;
using DocumentFormat.OpenXml.Packaging;
using Hub.AgentTools.Documents;
using Hub.AgentTools.Workspace;
using S = DocumentFormat.OpenXml.Spreadsheet;
using W = DocumentFormat.OpenXml.Wordprocessing;
using Xunit;

namespace Hub.AgentTools.Tests.Documents;

public sealed class OfficeComplexTests
{
    private const string Plan = """
        [{"op":"fillByKey","sheet":"Order","headerRow":2,"key":"Code","target":"Cost",
          "source":{"path":"input/prices.xlsx","key":"SKU","value":"Price","numeric":true}}]
        """;

    [Fact]
    public async Task JoinPreservesMergedKeysAndOnlyTransfersUniquePrices()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        using (var order = new XLWorkbook())
        {
            var s = order.AddWorksheet("Order");
            s.Range("A1:C1").Merge().FirstCell().Value = "Orders";
            s.Cell("A2").Value = "Code";
            s.Cell("B2").Value = "Cost";
            s.Range("A3:A5").Merge().FirstCell().Value = "0001";
            s.Cell("B4").Value = 15;
            s.Cell("B5").Style.NumberFormat.Format = "0.00";
            s.Cell("A6").Value = "0002";
            s.Cell("A7").Value = "0003";
            s.Cell("C5").FormulaA1 = "B5*2";
            order.SaveAs(fixture.WriteFile("input/order.xlsx", []));
        }
        using (var prices = new XLWorkbook())
        {
            var s = prices.AddWorksheet("Price list");
            s.Range("A1:B1").Merge().FirstCell().Value = "Prices";
            s.Cell("A2").Value = "SKU";
            s.Cell("B2").Value = "Price";
            s.Cell("A3").Value = "0001";
            s.Cell("B3").Value = 12.25;
            s.Cell("B3").Style.NumberFormat.Format = "0.00";
            s.Cell("A4").Value = "0002";
            s.Cell("B4").Value = 20;
            s.Cell("A5").Value = "0002";
            s.Cell("B5").Value = 30;
            s.Cell("A6").Value = "3";
            s.Cell("B6").Value = 40;
            prices.SaveAs(fixture.WriteFile("input/prices.xlsx", []));
        }
        var result = await service.EditOfficeDocumentAsync("input/order.xlsx", "output/filled.xlsx", Plan, ".xlsx");
        Assert.True(result.Valid && result.Committed);
        Assert.Equal(2, result.Report.GetProperty("verified").GetInt32());
        Assert.Equal(2, result.Report.GetProperty("unmatchedRows").GetInt32());
        Assert.Equal("0002", result.Report.GetProperty("duplicateKeys")[0].GetString());
        using var output = new XLWorkbook(Path.Combine(fixture.RootPath, "output/filled.xlsx"));
        var actual = output.Worksheet(1);
        Assert.Equal(12.25, actual.Cell("B3").GetDouble());
        Assert.Equal(15, actual.Cell("B4").GetDouble());
        Assert.Equal(12.25, actual.Cell("B5").GetDouble());
        Assert.Equal("0.00", actual.Cell("B5").Style.NumberFormat.Format);
        Assert.Equal("B5*2", actual.Cell("C5").FormulaA1);
        Assert.True(actual.Cell("A5").IsMerged());
        Assert.True(actual.Cell("B6").IsEmpty() && actual.Cell("B7").IsEmpty());
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task WordMergeCarriesTheKeyButNeverSharesTheDestination(bool unsafeTarget)
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        static W.TableCell Cell(string value, W.VerticalMerge? merge = null) =>
            new(new W.TableCellProperties(merge is null ? [] : new DocumentFormat.OpenXml.OpenXmlElement[] { merge }),
                new W.Paragraph(new W.Run(new W.RunProperties(new W.Bold()), new W.Text(value))));
        using (var doc = WordprocessingDocument.Create(fixture.WriteFile("input/a.docx", []),
            DocumentFormat.OpenXml.WordprocessingDocumentType.Document))
        {
            var title = Cell("Teams");
            title.TableCellProperties!.AppendChild(new W.GridSpan { Val = 3 });
            doc.AddMainDocumentPart().Document = new W.Document(new W.Body(new W.Table(
                new W.TableProperties(), new W.TableGrid(new W.GridColumn(), new W.GridColumn(), new W.GridColumn()),
                new W.TableRow(title), new W.TableRow(Cell("Region"), Cell("Unit"), Cell("Head")),
                new W.TableRow(Cell("East", new W.VerticalMerge { Val = W.MergedCellValues.Restart }),
                    Cell("A", new W.VerticalMerge { Val = W.MergedCellValues.Restart }),
                    Cell("", unsafeTarget ? new W.VerticalMerge { Val = W.MergedCellValues.Restart } : null)),
                new W.TableRow(Cell("", new W.VerticalMerge()), Cell("", new W.VerticalMerge()),
                    Cell("", unsafeTarget ? new W.VerticalMerge() : null)))));
        }
        Task<OfficeEditResult> Fill() => service.EditOfficeDocumentAsync("input/a.docx", "output/b.docx",
            """[{"op":"fillByKey","table":1,"headerRow":2,"key":"Unit","target":"Head","values":{"A":"Lee"}}]""", ".docx");
        if (unsafeTarget)
        {
            await Assert.ThrowsAsync<DocumentToolException>(Fill);
            Assert.False(File.Exists(Path.Combine(fixture.RootPath, "output/b.docx")));
            return;
        }
        var result = await Fill();
        Assert.True(result.Valid);
        using var output = WordprocessingDocument.Open(Path.Combine(fixture.RootPath, "output/b.docx"), false);
        var body = output.MainDocumentPart!.Document!.Body!;
        Assert.Equal(4, body.Descendants<W.VerticalMerge>().Count());
        Assert.Equal("East", body.Descendants<W.TableRow>().ElementAt(2).Elements<W.TableCell>().First().InnerText);
        Assert.All(body.Descendants<W.TableRow>().Skip(2), row =>
        {
            var cell = row.Elements<W.TableCell>().Last();
            Assert.Equal("Lee", cell.InnerText);
            Assert.Single(cell.Descendants<W.Bold>());
        });
    }

    [Fact]
    public async Task ContractReplacesSplitAndRepeatedFieldsIncludingHeadersWithoutFlatteningRuns()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        using (var doc = WordprocessingDocument.Create(fixture.WriteFile("input/form.docx", []),
            DocumentFormat.OpenXml.WordprocessingDocumentType.Document))
        {
            var main = doc.AddMainDocumentPart();
            var header = main.AddNewPart<HeaderPart>();
            header.Header = new W.Header(new W.Paragraph(new W.Run(new W.Text("№ {{Number}}"))));
            main.Document = new W.Document(new W.Body(new W.Paragraph(
                new W.Run(new W.Text("№ ")), new W.Run(new W.RunProperties(new W.Bold()), new W.Text("{{Num")),
                new W.Run(new W.Text("ber}} / {{Party}} / {{Party}}")),
                new W.BookmarkStart { Name = "_GoBack", Id = "1" }, new W.BookmarkEnd { Id = "1" }),
                new W.SectionProperties(new W.HeaderReference { Id = main.GetIdOfPart(header), Type = W.HeaderFooterValues.Default })));
        }
        var discovery = await service.InspectTemplateAsync("input/form.docx");
        Assert.Contains("Number", discovery.Discovery.ToString());
        await Assert.ThrowsAsync<DocumentToolException>(() => service.FillTemplateAsync("input/form.docx",
            "output/missing.docx", [new("Number","0001")], null));
        Assert.False(File.Exists(Path.Combine(fixture.RootPath, "output/missing.docx")));
        var result = await service.FillTemplateAsync("input/form.docx", "output/ready.docx",
            [new("Number","0001"), new("Party","А & Б")], null);
        Assert.True(result.Valid && result.Committed);
        using var output = WordprocessingDocument.Open(Path.Combine(fixture.RootPath, "output/ready.docx"), false);
        var body = output.MainDocumentPart!.Document!.Body!;
        Assert.Equal("№ 0001 / А & Б / А & Б", body.InnerText);
        Assert.Equal("0001", body.Descendants<W.Run>().Single(r => r.RunProperties?.Bold != null).InnerText);
        Assert.Equal("№ 0001", output.MainDocumentPart.HeaderParts.Single().Header!.InnerText);
    }

    [Theory]
    [InlineData("gap")]
    [InlineData("tail")]
    [InlineData("percent")]
    [InlineData("source percent")]
    [InlineData("array")]
    [InlineData("merged source")]
    public async Task RefuseAmbiguousPricesBeforePublishing(string problem)
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        string order = fixture.WriteFile("input/order.xlsx", []);
        using (var book = new XLWorkbook())
        {
            var s = book.AddWorksheet("Order");
            s.Cell("A2").Value = "Code";
            s.Cell("B2").Value = "Cost";
            s.Cell("A3").Value = "001";
            if (problem is "gap" or "tail")
            {
                s.Range("A3:A5").Merge();
                if (problem == "gap") s.Cell("C5").Value = "end";
            }
            if (problem == "percent") s.Cell("B3").Style.NumberFormat.NumberFormatId = 10;
            book.SaveAs(order);
        }
        var prices = fixture.WriteFile("input/prices.xlsx", []);
        using (var book = new XLWorkbook())
        {
            var s = book.AddWorksheet("Prices");
            s.Cell("A1").Value = "SKU";
            s.Cell("B1").Value = "Units";
            s.Cell("C1").Value = "Price";
            s.Cell("A2").Value = "001";
            s.Cell("B2").Value = 1;
            s.Cell("C2").Value = 12.25;
            if (problem == "source percent") s.Cell("C2").Style.NumberFormat.Format = "0.00%";
            if (problem == "merged source") s.Range("C2:C3").Merge();
            book.SaveAs(prices);
        }
        if (problem == "array")
        {
            using var book = SpreadsheetDocument.Open(prices, true);
            var anchor = book.WorkbookPart!.WorksheetParts.Single().Worksheet!
                .Descendants<S.Cell>().Single(c => c.CellReference?.Value == "B2");
            anchor.CellFormula = new S.CellFormula("A2*2") { FormulaType = S.CellFormulaValues.Array, Reference = "B2:C2" };
        }
        await Assert.ThrowsAsync<DocumentToolException>(() =>
            service.EditOfficeDocumentAsync("input/order.xlsx", "output/filled.xlsx", Plan, ".xlsx"));
        Assert.False(File.Exists(Path.Combine(fixture.RootPath, "output/filled.xlsx")));
    }

    [Theory]
    [InlineData("{{{Number}}}")]
    [InlineData("{{Number}} {{Bad Field}}")]
    [InlineData("{{Number}} {{Missing")]
    public async Task NeverPublishPartiallyRecognizedContracts(string text)
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        using (var doc = WordprocessingDocument.Create(fixture.WriteFile("input/a.docx", []),
            DocumentFormat.OpenXml.WordprocessingDocumentType.Document))
            doc.AddMainDocumentPart().Document = new W.Document(new W.Body(new W.Paragraph(new W.Run(new W.Text(text)))));
        await Assert.ThrowsAsync<DocumentToolException>(() =>
            service.FillTemplateAsync("input/a.docx", "output/b.docx", [new("Number","0001")], null));
        Assert.False(File.Exists(Path.Combine(fixture.RootPath, "output/b.docx")));
    }

    [Fact]
    public async Task LeadingTitlesKeepOriginalRowsInReconciliationAndMemoTotals()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        foreach (var name in new[] { "East", "West" })
        {
            using var book = new XLWorkbook();
            var s = book.AddWorksheet(name);
            s.Range("A1:C1").Merge().FirstCell().Value = name;
            s.Cell("A2").Value = "ID";
            s.Cell("B2").Value = "Team";
            s.Cell("C2").Value = "Cost";
            s.Cell("A3").Value = "0001";
            s.Cell("B3").Value = "A";
            s.Cell("C3").Value = name == "East" ? 11 : 22;
            s.Cell("A4").Value = "0002";
            s.Cell("B4").Value = "B";
            s.Cell("C4").Value = 5;
            book.SaveAs(fixture.WriteFile($"input/{name}.xlsx", []));
        }
        var result = await service.ConvertDocumentAsync("input/East.xlsx", "output/check.xlsx", "xlsx-compare",
            comparison: new XlsxComparisonInput(["input/West.xlsx"], "ID", "Cost"));
        var rows = Assert.Single((await service.ExtractTablesAsync(result.Path)).Tables).Rows;
        Assert.Equal<string>(new[] { "0001", "Различие", "3", "11", "3", "22" }, rows[1]);
        var memo = await service.ConvertDocumentAsync("input/East.xlsx", "output/memo.docx", "xlsx-analyze",
            analysis: new XlsxAnalysisInput("Team", "Cost", ["input/West.xlsx"], "ID"));
        Assert.True(memo.Valid && memo.ReopenedOk);
        Assert.Equal(new XlsxAnalysisSummary(2, 4, 1, 1, 1, 1, 0, 3, new XlsxStatistics(1, 0, 5, 5, 5, 5)), memo.Analysis);
    }
}
