using System.Text;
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
}
