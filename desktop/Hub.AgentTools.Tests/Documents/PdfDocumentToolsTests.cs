using System.Text;
using Hub.AgentTools.Documents;
using Hub.AgentTools.Workspace;
using Xunit;

namespace Hub.AgentTools.Tests.Documents;

public sealed class PdfDocumentToolsTests
{
    [Fact]
    public async Task CreatePdf_CyrillicTextAndTable_ProducesReadableValidatedArtifact()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);

        var result = await service.CreatePdfAsync(
            "output/report.pdf",
            "Отчёт по инвентаризации",
            ["Проверено оборудование в кабинете 204.", "Замечаний не выявлено."],
            [new DocumentTableInput([["Наименование", "Количество"], ["Ноутбук", "12"]])],
            watermarkText: "Черновик",
            addPageNumbers: true);

        Assert.True(result.Valid, string.Join(";", result.Errors.Select(e => e.Description)));
        Assert.Equal("pdf", result.Format);
        var read = await service.ReadDocumentAsync("output/report.pdf");
        Assert.Contains("Отчёт по инвентаризации", read.Text);
        Assert.Contains("Ноутбук", read.Text);
        Assert.True(File.Exists(Path.Combine(fixture.RootPath, "output", "report.pdf")));
    }

    [Fact]
    public async Task EditPdf_ExtractRotateAndPageNumbers_DoesNotOverwriteSource()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        var created = await service.CreatePdfAsync("output/source.pdf", "Исходный PDF", ["Страница для проверки"], null);
        Assert.True(created.Valid);
        fixture.WriteFile("input/source.pdf", await File.ReadAllBytesAsync(Path.Combine(fixture.RootPath, "output", "source.pdf")));
        var before = await File.ReadAllBytesAsync(Path.Combine(fixture.RootPath, "input", "source.pdf"));

        var result = await service.EditPdfAsync(
            "input/source.pdf",
            "output/edited.pdf",
            new PdfEditBatch("edit", Pages: "1", RotationDegrees: 90, AddPageNumbers: true));

        Assert.True(result.Valid, string.Join(";", result.Errors.Select(e => e.Description)));
        Assert.True(File.Exists(Path.Combine(fixture.RootPath, "output", "edited.pdf")));
        Assert.Equal(before, await File.ReadAllBytesAsync(Path.Combine(fixture.RootPath, "input", "source.pdf")));
        var read = await service.ReadDocumentAsync("output/edited.pdf");
        Assert.Contains("1 / 1", read.Text);
    }

    [Fact]
    public async Task EditPdf_Merge_CombinesTwoPassivePdfs()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        Assert.True((await service.CreatePdfAsync("output/a.pdf", "Первый", ["А"], null)).Valid);
        Assert.True((await service.CreatePdfAsync("output/b.pdf", "Второй", ["Б"], null)).Valid);
        fixture.WriteFile("input/a.pdf", await File.ReadAllBytesAsync(Path.Combine(fixture.RootPath, "output", "a.pdf")));
        fixture.WriteFile("input/b.pdf", await File.ReadAllBytesAsync(Path.Combine(fixture.RootPath, "output", "b.pdf")));

        var result = await service.EditPdfAsync(
            "input/unused.pdf",
            "output/merged.pdf",
            new PdfEditBatch("merge", InputPaths: ["input/a.pdf", "input/b.pdf"]));

        Assert.True(result.Valid, string.Join(";", result.Errors.Select(e => e.Description)));
        var read = await service.ReadDocumentAsync("output/merged.pdf");
        Assert.Equal(2, read.PagesOrSheets);
        Assert.Contains("Первый", read.Text);
        Assert.Contains("Второй", read.Text);
    }

    [Fact]
    public async Task EditPdf_RejectsPdfWithJavaScriptInsteadOfCopyingIt()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        fixture.WriteFile("input/active.pdf", CreateMinimalPdfWithJavaScript());

        var exception = await Assert.ThrowsAsync<DocumentToolException>(() => service.EditPdfAsync(
            "input/active.pdf",
            "output/copy.pdf",
            new PdfEditBatch("extract", Pages: "1")));

        Assert.Contains("active or embedded content", exception.Message, StringComparison.OrdinalIgnoreCase);
        Assert.False(File.Exists(Path.Combine(fixture.RootPath, "output", "copy.pdf")));
    }

    [Theory]
    [InlineData("/AA <<>>")]
    [InlineData("/Names << /EmbeddedFiles << /Names [] >> >>")]
    [InlineData("/AcroForm <<>>")]
    [InlineData("/XFA true")]
    [InlineData("/Collection <<>>")]
    [InlineData("/OpenAction << /S /Launch /F (calc.exe) >>")]
    public async Task ValidateArtifact_RejectsPdfActiveAndEmbeddedContentNames(string catalogExtra)
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        fixture.WriteFile("input/active.pdf", CreateMinimalPdfWithJavaScript(catalogExtra));

        var validation = await service.ValidateArtifactAsync("input/active.pdf");

        Assert.False(validation.Valid);
        Assert.NotEmpty(validation.Errors);
    }

    [Fact]
    public async Task EditPdf_MergeRejectsActiveInputInsteadOfPassingItThrough()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        Assert.True((await service.CreatePdfAsync("output/passive.pdf", "Passive", ["A"], null)).Valid);
        fixture.WriteFile("input/passive.pdf", await File.ReadAllBytesAsync(Path.Combine(fixture.RootPath, "output", "passive.pdf")));
        fixture.WriteFile("input/active.pdf", CreateMinimalPdfWithJavaScript());

        var exception = await Assert.ThrowsAsync<DocumentToolException>(() => service.EditPdfAsync(
            "input/unused.pdf",
            "output/merged.pdf",
            new PdfEditBatch("merge", InputPaths: ["input/passive.pdf", "input/active.pdf"])));

        Assert.Contains("active or embedded content", exception.Message, StringComparison.OrdinalIgnoreCase);
        Assert.False(File.Exists(Path.Combine(fixture.RootPath, "output", "merged.pdf")));
    }

    [Fact]
    public async Task ValidateArtifact_RejectsPdfWithLegacy3dContent()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        fixture.WriteFile("input/3d.pdf", CreateMinimalPdfWithJavaScript("/3D true"));

        var validation = await service.ValidateArtifactAsync("input/3d.pdf");

        Assert.False(validation.Valid);
    }

    private static byte[] CreateMinimalPdfWithJavaScript(string catalogExtra = "/OpenAction << /S /JavaScript /JS (app.alert('x')) >>")
    {
        var objects = new[]
        {
            "<< /Type /Catalog /Pages 2 0 R " + catalogExtra + " >>",
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>",
        };

        var builder = new StringBuilder("%PDF-1.4\n");
        var offsets = new List<int> { 0 };
        for (var index = 0; index < objects.Length; index++)
        {
            offsets.Add(Encoding.ASCII.GetByteCount(builder.ToString()));
            builder.Append(index + 1).Append(" 0 obj\n").Append(objects[index]).Append("\nendobj\n");
        }

        var xrefOffset = Encoding.ASCII.GetByteCount(builder.ToString());
        builder.Append("xref\n0 ").Append(objects.Length + 1).Append('\n');
        builder.Append("0000000000 65535 f \n");
        foreach (var offset in offsets.Skip(1))
        {
            builder.Append(offset.ToString("D10")).Append(" 00000 n \n");
        }

        builder.Append("trailer\n<< /Size ").Append(objects.Length + 1).Append(" /Root 1 0 R >>\nstartxref\n")
            .Append(xrefOffset).Append("\n%%EOF\n");
        return Encoding.ASCII.GetBytes(builder.ToString());
    }
}
