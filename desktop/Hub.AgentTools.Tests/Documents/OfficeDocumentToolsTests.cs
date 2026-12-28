using System.IO.Compression;
using System.Reflection;
using System.Text.Json;
using ClosedXML.Excel;
using DocumentFormat.OpenXml.Packaging;
using S = DocumentFormat.OpenXml.Spreadsheet;
using Hub.AgentTools.Documents;
using Hub.AgentTools.Workspace;
using Xunit;

namespace Hub.AgentTools.Tests.Documents;

public sealed class OfficeDocumentToolsTests
{
    [Theory]
    [InlineData(false, false)]
    [InlineData(true, false)]
    [InlineData(false, true)]
    public async Task XlsxEdit_PreservesFontAndFormulaWithoutRelaxingExportChecks(bool useTemplate, bool externalLink)
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        const string input = "input/source.xlsx";
        const string output = "output/edited.xlsx";
        var path = fixture.WriteFile(input, []);
        using (var workbook = new XLWorkbook())
        {
            var sheet = workbook.AddWorksheet("Data");
            sheet.Cell("A1").Value = 37;
            sheet.Cell("A1").Style.Font.Bold = true;
            sheet.Cell("A1").Style.Font.FontColor = XLColor.Red;
            sheet.Cell("A3").Value = "Body";
            if (externalLink) sheet.Cell("A2").SetHyperlink(new XLHyperlink("https://example.test/"));
            workbook.SaveAs(path);
        }

        // Some writers (including openpyxl) emit the font name before the size and color.
        using (var package = SpreadsheetDocument.Open(path, true))
        {
            var styles = package.WorkbookPart!.WorkbookStylesPart!.Stylesheet!;
            var font = styles.Fonts!.Elements<S.Font>().First();
            font.RemoveAllChildren();
            font.Append(new S.FontName { Val = "Calibri" }, new S.FontFamilyNumbering { Val = 2 },
                new S.Color { Theme = 1U }, new S.FontSize { Val = 11D },
                new S.FontScheme { Val = S.FontSchemeValues.Minor });
            styles.Save();
        }
        var original = await File.ReadAllBytesAsync(path);
        using var source = SpreadsheetDocument.Open(path, false);
        var sourceCells = source.WorkbookPart!.WorksheetParts.Single().Worksheet!.Descendants<S.Cell>();
        var styleIndex = sourceCells.Single(c => c.CellReference == "A1").StyleIndex!.Value;
        Assert.NotEqual(0U, styleIndex);
        const string plan = """[{"op":"setCell","target":{"sheetId":1,"address":"B1"},"formula":"A1*2"}]""";
        var result = useTemplate
            ? await service.CreateOfficeDocumentAsync(output, plan, ".xlsx", input)
            : await service.EditOfficeDocumentAsync(input, output, plan, ".xlsx");

        Assert.Equal(original, await File.ReadAllBytesAsync(path));
        Assert.NotNull(result.Artifact);
        if (externalLink)
        {
            Assert.False(result.Valid);
            Assert.Null(result.Artifact.Download);
            Assert.Contains(result.Artifact.Errors, e => e.Code == "passive_content_rejected");
            return;
        }

        Assert.True(result.Valid, string.Join(", ", result.Artifact.Errors.Select(e => e.Description)));
        Assert.NotNull(result.Artifact.Download);
        using var copy = SpreadsheetDocument.Open(Path.Combine(fixture.RootPath, output), false);
        var outputFont = copy.WorkbookPart!.WorkbookStylesPart!.Stylesheet!.Fonts!.Elements<S.Font>().First();
        Assert.Equal("Calibri", outputFont.FontName!.Val!.Value);
        Assert.Equal(11D, outputFont.FontSize!.Val!.Value);
        Assert.Equal(1U, outputFont.Color!.Theme!.Value);
        Assert.Equal(2, outputFont.FontFamilyNumbering!.Val!.Value);
        Assert.Equal(S.FontSchemeValues.Minor, outputFont.FontScheme!.Val!.Value);
        var cells = copy.WorkbookPart!.WorksheetParts.Single().Worksheet!.Descendants<S.Cell>();
        var styled = cells.Single(c => c.CellReference == "A1");
        Assert.Equal("37", styled.CellValue!.Text);
        Assert.Equal(styleIndex, styled.StyleIndex!.Value);
        using var workbookCopy = new XLWorkbook(Path.Combine(fixture.RootPath, output));
        var label = workbookCopy.Worksheet("Data").Cell("A1");
        Assert.True(label.Style.Font.Bold);
        Assert.Equal(XLColor.Red, label.Style.Font.FontColor);
        Assert.Equal("Body", workbookCopy.Worksheet("Data").Cell("A3").GetString());
        Assert.Equal("A1*2", cells.Single(c => c.CellReference == "B1").CellFormula!.Text);
    }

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
