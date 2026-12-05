using System.IO.Compression;
using System.Reflection;
using System.Text.Json;
using Hub.AgentTools.Documents;
using Hub.AgentTools.Workspace;
using Xunit;

namespace Hub.AgentTools.Tests.Documents;

public sealed class OfficeDocumentToolsTests
{
    [Fact]
    public async Task CreatePptx_CreatesValidatedEditableDeck()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        const string plan = """[{"op":"insertSlide","slide":{"layout":"titleAndContent","title":"Отчёт","body":["Первый пункт","Второй пункт"]}}]""";

        var result = await service.CreateOfficeDocumentAsync("output/report.pptx", plan, ".pptx");

        Assert.True(result.Committed, result.Report.ToString());
        Assert.True(result.Artifact is not null, result.Report.ToString());
        Assert.True(result.Artifact!.Valid, string.Join(";", result.Artifact.Errors.Select(e => e.Description)));
        Assert.Equal("pptx", result.Artifact.Format);
        var artifactPath = Path.Combine(fixture.RootPath, "output", "report.pptx");
        Assert.True(File.Exists(artifactPath));
        using var archive = ZipFile.OpenRead(artifactPath);
        Assert.Single(archive.Entries, entry => System.Text.RegularExpressions.Regex.IsMatch(entry.FullName, @"^ppt/slides/slide\d+\.xml$"));
    }

    [Fact]
    public async Task CreateDocx_WithTypedPlan_CreatesValidatedCorporateText()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        const string plan = """[{"op":"changeText","target":{"paraId":"auto-0000","expect":"","occurrence":0},"with":"Служебная записка","mode":"Direct"}]""";

        var result = await service.CreateTypedOfficeArtifactAsync("output/memo.docx", plan, ".docx");

        Assert.True(result.Valid, string.Join(";", result.Errors.Select(e => e.Description)));
        Assert.Equal("docx", result.Format);
        Assert.Contains("Служебная записка", (await service.ReadDocumentAsync("output/memo.docx")).Text);
    }

    [Fact]
    public async Task CreateXlsx_WithTypedPlan_WritesCellWithoutExternalFormula()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        const string plan = """[{"op":"setCell","target":{"sheetId":1,"address":"A1"},"value":"Инвентарь","valueKind":"String"}]""";

        var result = await service.CreateTypedOfficeArtifactAsync("output/typed.xlsx", plan, ".xlsx");

        Assert.True(result.Valid, string.Join(";", result.Errors.Select(e => e.Description)));
        Assert.Contains("Инвентарь", (await service.ReadDocumentAsync("output/typed.xlsx")).Text);
    }

    [Theory]
    [InlineData("WEBSERVICE(\"https://example.test\")")]
    [InlineData("RTD(\"x\",\"y\")")]
    [InlineData("[external.xlsx]Sheet1!A1")]
    public async Task CreateXlsx_RejectsDangerousTypedFormula(string formula)
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        var escapedFormula = formula.Replace("\\", "\\\\").Replace("\"", "\\\"");
        var plan = $$"""[{"op":"setCell","target":{"sheetId":1,"address":"A1"},"formula":"{{escapedFormula}}"}]""";

        var exception = await Assert.ThrowsAsync<DocumentToolException>(() => service.CreateTypedOfficeArtifactAsync("output/danger.xlsx", plan, ".xlsx"));

        Assert.Contains("Spreadsheet formulas cannot", exception.Message);
        Assert.False(File.Exists(Path.Combine(fixture.RootPath, "output", "danger.xlsx")));
    }

    [Fact]
    public async Task EditDocx_ReplacesVerifiedTextWithoutOverwritingSource()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        var created = await service.CreateDocxAsync("output/bootstrap.docx", "Письмо", ["Старый текст"], null);
        Assert.True(created.Valid); fixture.WriteFile("input/source.docx", File.ReadAllBytes(Path.Combine(fixture.RootPath, "output", "bootstrap.docx")));
        var inspection = await service.InspectDocumentAsync("input/source.docx");
        var plan = $$"""{"operations":[{"op":"changeText","target":{"paraId":"auto-0001","expect":"Старый текст"},"with":"Новый текст","mode":"Direct"}]}""";

        var result = await service.EditOfficeDocumentAsync("input/source.docx", "output/edited.docx", plan, ".docx");

        Assert.True(result.Committed, result.Report.ToString());
        Assert.True(result.Artifact is not null, result.Report.ToString());
        Assert.True(result.Artifact!.Valid, string.Join(";", result.Artifact.Errors.Select(e => e.Description)));
        var read = await service.ReadDocumentAsync("output/edited.docx");
        Assert.Contains("Новый текст", read.Text);
        Assert.Contains("Старый текст", (await service.ReadDocumentAsync("input/source.docx")).Text);
    }

    [Fact]
    public void OfficeAgentReportSanitizer_RemovesNestedBase64AndBoundsLongStrings()
    {
        var longValue = new string('x', 5000);
        using var json = JsonDocument.Parse("{\"committed\":true,\"contentBase64\":\"root\",\"nested\":[{\"contentBase64\":\"nested\",\"imageBase64\":\"image\",\"safe\":\"value\"}],\"long\":\"" + longValue + "\"}");
        var method = typeof(DocumentToolService).GetMethod("SanitizeOfficeAgentReport", BindingFlags.NonPublic | BindingFlags.Static)
            ?? throw new InvalidOperationException("Sanitizer method not found.");

        var sanitized = (JsonElement?)method.Invoke(null, [json.RootElement]) ?? throw new InvalidOperationException("Sanitizer returned null.");

        var raw = sanitized.GetRawText();
        Assert.DoesNotContain("Base64", raw, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("\"safe\":\"value\"", raw);
        Assert.DoesNotContain(longValue, raw);
        Assert.Contains("\\u2026", raw);
    }
}
