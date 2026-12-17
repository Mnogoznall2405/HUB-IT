using System.Text;
using ClosedXML.Excel;
using Hub.AgentTools.Documents;
using Hub.AgentTools.Workspace;
using Xunit;

namespace Hub.AgentTools.Tests.Documents;

public sealed class DocumentConversionToolsTests
{
    [Fact]
    public async Task ConvertCsvToXlsx_UsesExplicitNumericColumnsAndValidatesWorkbook()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        fixture.WriteFile("input/inventory.csv", Encoding.UTF8.GetBytes("Наименование,Количество\nНоутбук,12\nМонитор,8\n"));

        var result = await service.ConvertDocumentAsync("input/inventory.csv", "output/inventory.xlsx", "csv-to-xlsx", sheet: "Инвентарь", numericColumns: [2]);

        Assert.True(result.Valid, string.Join(";", result.Errors.Select(e => e.Description)));
        Assert.Equal("xlsx", result.Format);
        var read = await service.ReadDocumentAsync("output/inventory.xlsx");
        Assert.Contains("Ноутбук", read.Text);
        Assert.Contains("12", read.Text);
    }

    [Fact]
    public async Task ConvertXlsxToCsv_ExportsCachedValuesWithExplicitWarning()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        var created = await service.CreateXlsxAsync("output/source.xlsx", "Данные", [["Наименование", "Количество"], ["Ноутбук", "12"]], numericColumns: [2]);
        Assert.True(created.Valid);
        fixture.WriteFile("input/source.xlsx", await File.ReadAllBytesAsync(Path.Combine(fixture.RootPath, "output", "source.xlsx")));

        var result = await service.ConvertDocumentAsync("input/source.xlsx", "output/source.csv", "xlsx-to-csv");

        Assert.True(result.Valid, string.Join(";", result.Errors.Select(e => e.Description)));
        Assert.Contains(result.Warnings, warning => warning.Contains("styles, charts", StringComparison.OrdinalIgnoreCase));
        var csv = await File.ReadAllTextAsync(Path.Combine(fixture.RootPath, "output", "source.csv"));
        Assert.Contains("Ноутбук,12", csv);
    }

    [Fact]
    public async Task ConvertXlsxToCsv_RejectsBomMaskedFormulaTriggerInTextCell()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        var created = await service.CreateXlsxAsync(
            "output/source.xlsx",
            "Данные",
            [["\uFEFF=WEBSERVICE(B1)", "safe"]],
            hasHeader: false);
        Assert.True(created.Valid, string.Join(";", created.Errors.Select(e => e.Description)));
        fixture.WriteFile("input/source.xlsx", await File.ReadAllBytesAsync(Path.Combine(fixture.RootPath, "output", "source.xlsx")));

        var result = await service.ConvertDocumentAsync("input/source.xlsx", "output/source.csv", "xlsx-to-csv");

        Assert.False(result.Valid);
        Assert.Contains(result.Errors, error => error.Code == "passive_content_rejected");
        var bytes = await File.ReadAllBytesAsync(Path.Combine(fixture.RootPath, "output", "source.csv"));
        Assert.True(bytes.Length > 4 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF && bytes[3] == (byte)'=');
        var validation = await service.ValidateArtifactAsync("output/source.csv");
        Assert.False(validation.Valid);
        Assert.Contains(validation.Errors, error => error.Code == "passive_content_rejected");
    }

    [Fact]
    public async Task ConvertXlsxToCsv_RejectsInvisibleFormulaTriggersAfterDelimiterAndNewline()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        var created = await service.CreateXlsxAsync(
            "output/positions.xlsx",
            "Данные",
            [
                ["safe", "\uFEFF@WEBSERVICE(B1)"],
                ["safe", "ok"],
                ["\u200B-WEBSERVICE(B1)", "x"],
            ],
            hasHeader: false);
        Assert.True(created.Valid, string.Join(";", created.Errors.Select(e => e.Description)));
        fixture.WriteFile("input/positions.xlsx", await File.ReadAllBytesAsync(Path.Combine(fixture.RootPath, "output", "positions.xlsx")));

        var result = await service.ConvertDocumentAsync("input/positions.xlsx", "output/positions.csv", "xlsx-to-csv");

        Assert.False(result.Valid);
        Assert.Contains(result.Errors, error => error.Code == "passive_content_rejected");
        var csv = await File.ReadAllTextAsync(Path.Combine(fixture.RootPath, "output", "positions.csv"));
        Assert.Contains(",\uFEFF@WEBSERVICE(B1)", csv);
        Assert.Contains("\r\n\u200B-WEBSERVICE(B1)", csv);
    }

    [Fact]
    public async Task ConvertMarkdownToPdf_CreatesReadableCyrillicPdfWithLimitWarning()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        fixture.WriteFile("input/report.md", Encoding.UTF8.GetBytes("# Отчёт\n\n- Первый пункт\n\n| Наименование | Количество |\n| --- | --- |\n| Ноутбук | 12 |\n"));

        var result = await service.ConvertDocumentAsync("input/report.md", "output/report.pdf", "markdown-to-pdf");

        Assert.True(result.Valid, string.Join(";", result.Errors.Select(e => e.Description)));
        Assert.Contains(result.Warnings, warning => warning.Contains("not a full Markdown", StringComparison.OrdinalIgnoreCase));
        var read = await service.ReadDocumentAsync("output/report.pdf");
        Assert.Contains("Отчёт", read.Text);
        Assert.Contains("Ноутбук", read.Text);
    }

    [Fact]
    public async Task ConvertPptxToText_ExtractsVisibleSlideText()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        const string plan = """[{"op":"insertSlide","slide":{"layout":"titleAndContent","title":"Квартальный отчёт","body":["Первый показатель","Второй показатель"]}}]""";
        var created = await service.CreateOfficeDocumentAsync("output/source.pptx", plan, ".pptx");
        Assert.True(created.Committed, created.Report.ToString());
        fixture.WriteFile("input/source.pptx", await File.ReadAllBytesAsync(Path.Combine(fixture.RootPath, "output", "source.pptx")));

        var result = await service.ConvertDocumentAsync("input/source.pptx", "output/source.txt", "pptx-to-txt");
        var pdf = await service.ConvertDocumentAsync("input/source.pptx", "output/source.pdf", "pptx-to-pdf");

        Assert.True(result.Valid, string.Join(";", result.Errors.Select(e => e.Description)));
        Assert.True(pdf.Valid, string.Join(";", pdf.Errors.Select(e => e.Description)));
        var text = await File.ReadAllTextAsync(Path.Combine(fixture.RootPath, "output", "source.txt"));
        Assert.Contains("Квартальный отчёт", text);
        Assert.Contains("Первый показатель", text);
        Assert.Contains("Квартальный отчёт", (await service.ReadDocumentAsync("output/source.pdf")).Text);
    }

    [Fact]
    public async Task ConvertPdfAndDocxToText_CreateTextArtifactsWithoutTouchingSources()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        Assert.True((await service.CreateDocxAsync("output/source.docx", "Письмо", ["Важный текст"], null)).Valid);
        Assert.True((await service.CreatePdfAsync("output/source.pdf", "PDF", ["Текст PDF"], null)).Valid);
        fixture.WriteFile("input/source.docx", await File.ReadAllBytesAsync(Path.Combine(fixture.RootPath, "output", "source.docx")));
        fixture.WriteFile("input/source.pdf", await File.ReadAllBytesAsync(Path.Combine(fixture.RootPath, "output", "source.pdf")));

        var docxText = await service.ConvertDocumentAsync("input/source.docx", "output/source.txt", "docx-to-txt");
        var pdfText = await service.ConvertDocumentAsync("input/source.pdf", "output/pdf.txt", "pdf-to-txt");

        Assert.True(docxText.Valid);
        Assert.True(pdfText.Valid);
        Assert.Contains("Важный текст", await File.ReadAllTextAsync(Path.Combine(fixture.RootPath, "output", "source.txt")));
        Assert.Contains("Текст PDF", await File.ReadAllTextAsync(Path.Combine(fixture.RootPath, "output", "pdf.txt")));
    }

    [Fact]
    public async Task ConvertCsvToXlsx_ReportsTruncatedInputInsteadOfSilentlyDroppingRows()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        var csv = new StringBuilder("name,value\n");
        for (var index = 0; index < 5_001; index++)
        {
            csv.Append("row").Append(index).Append(',').Append(index).Append('\n');
        }

        fixture.WriteFile("input/large.csv", Encoding.UTF8.GetBytes(csv.ToString()));

        var result = await service.ConvertDocumentAsync("input/large.csv", "output/large.xlsx", "csv-to-xlsx");

        Assert.True(result.Valid, string.Join(";", result.Errors.Select(error => error.Description)));
        Assert.Contains(result.Warnings, warning => warning.Contains("truncated", StringComparison.OrdinalIgnoreCase));
    }

    [Fact]
    public async Task ConvertTextToDocx_ReportsTruncatedInputInsteadOfSilentlyDroppingText()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        var random = new Random(42);
        var text = new string(Enumerable.Range(0, 100_001).Select(_ => (char)('а' + random.Next(32))).ToArray());
        fixture.WriteFile("input/large.txt", Encoding.UTF8.GetBytes(text));

        var result = await service.ConvertDocumentAsync("input/large.txt", "output/large.docx", "txt-to-docx");

        Assert.True(result.Valid, string.Join(";", result.Errors.Select(error => error.Description)));
        Assert.Contains(result.Warnings, warning => warning.Contains("truncated", StringComparison.OrdinalIgnoreCase));
    }

    [Fact]
    public async Task ConvertDocumentToText_ReportsTruncatedExtraction()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        fixture.WriteFile("input/source.docx", CreateLargeDocx());

        var result = await service.ConvertDocumentAsync("input/source.docx", "output/source.txt", "docx-to-txt");

        Assert.True(result.Valid, string.Join(";", result.Errors.Select(error => error.Description)));
        Assert.Contains(result.Warnings, warning => warning.Contains("truncated", StringComparison.OrdinalIgnoreCase));
    }

    private static byte[] CreateLargeDocx()
    {
        using var memory = new MemoryStream();
        using (var document = DocumentFormat.OpenXml.Packaging.WordprocessingDocument.Create(memory, DocumentFormat.OpenXml.WordprocessingDocumentType.Document))
        {
            var mainPart = document.AddMainDocumentPart();
            mainPart.Document = new DocumentFormat.OpenXml.Wordprocessing.Document(new DocumentFormat.OpenXml.Wordprocessing.Body());
            for (var index = 0; index < 101; index++)
            {
                mainPart.Document.Body!.Append(new DocumentFormat.OpenXml.Wordprocessing.Paragraph(
                    new DocumentFormat.OpenXml.Wordprocessing.Run(
                        new DocumentFormat.OpenXml.Wordprocessing.Text(new string('д', 1_000)) { Space = DocumentFormat.OpenXml.SpaceProcessingModeValues.Preserve })));
            }

            mainPart.Document.Save();
        }

        return memory.ToArray();
    }

    [Fact]
    public async Task CompareReportsAllDuplicatePositionsWithoutChoosingOneValue()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        await service.CreateXlsxAsync("output/a.xlsx", "Data", [["ID", "Owner"], ["007", "Ada"], ["007", "Bob"], ["7", "Eve"]]);
        await service.CreateXlsxAsync("output/b.xlsx", "Data", [["Owner", "ID"], ["Mia", "7"]]);

        var result = await service.ConvertDocumentAsync("output/a.xlsx", "output/report.xlsx", "xlsx-compare", comparison: new XlsxComparisonInput(["output/b.xlsx"], "ID", "Owner"));

        Assert.True(result.Valid && result.ReopenedOk);
        Assert.Equal(new XlsxComparisonSummary(2, 4, 2, 0, 1, 1, 1, 0), result.Comparison);
        var rows = Assert.Single((await service.ExtractTablesAsync(result.Path)).Tables).Rows;
        Assert.Equal<string>(new[] { "007", "Дубликат и пропуск", "2, 3" }, rows[1]);
        Assert.Equal<string>(new[] { "7", "Различие", "4", "Eve", "2", "Mia" }, rows[2]);
    }

    [Fact]
    public async Task CompareRequiresDistinctSourcesAndNeverOverwrites()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        await service.CreateXlsxAsync("output/a.xlsx", "Data", [["ID"], ["007"]]);
        await Assert.ThrowsAsync<DocumentToolException>(() => service.ConvertDocumentAsync("output/a.xlsx", "output/report.xlsx", "xlsx-compare", comparison: new XlsxComparisonInput(["output/a.xlsx"], "ID")));
        Assert.False(File.Exists(Path.Combine(fixture.RootPath, "output", "report.xlsx")));
        await service.CreateXlsxAsync("output/b.xlsx", "Data", [["ID"], ["7"]]);
        var before = await File.ReadAllBytesAsync(Path.Combine(fixture.RootPath, "output", "a.xlsx"));
        await Assert.ThrowsAsync<WorkspaceAccessException>(() => service.ConvertDocumentAsync("output/a.xlsx", "output/a.xlsx", "xlsx-compare", comparison: new XlsxComparisonInput(["output/b.xlsx"], "ID")));
        Assert.Equal(before, await File.ReadAllBytesAsync(Path.Combine(fixture.RootPath, "output", "a.xlsx")));
    }

    [Fact]
    public async Task ComparePreservesLiteralApostrophesInKeysAndValues()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        using (var source = new XLWorkbook())
        {
            var sheet = source.AddWorksheet("Data");
            sheet.Cell("A1").Value = "ID";
            sheet.Cell("B1").Value = "Value";
            sheet.Cell("A2").Value = "''A";
            sheet.Cell("B2").Value = "''text";
            using var buffer = new MemoryStream();
            source.SaveAs(buffer);
            fixture.WriteFile("input/literal.xlsx", buffer.ToArray());
        }
        await service.CreateXlsxAsync("output/plain.xlsx", "Data", [["ID", "Value"], ["A", "text"]]);
        var result = await service.ConvertDocumentAsync("input/literal.xlsx", "output/quoted.xlsx", "xlsx-compare", comparison: new XlsxComparisonInput(["output/plain.xlsx"], "ID", "Value"));
        Assert.True(result.Valid && result.ReopenedOk);
        Assert.Equal(2, result.Comparison!.DistinctKeys);
        var rows = Assert.Single((await service.ExtractTablesAsync(result.Path)).Tables).Rows;
        Assert.Equal("'A", rows[1][0]);
        Assert.Equal("'text", rows[1][3]);
    }
}
