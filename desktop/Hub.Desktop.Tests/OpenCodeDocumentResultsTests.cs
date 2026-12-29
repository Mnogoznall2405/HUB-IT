using System.Text.Json;
using Hub.Desktop.OpenCode;
using Xunit;

namespace Hub.Desktop.Tests;

public sealed class OpenCodeDocumentResultsTests
{
    private const string Digest = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    [Fact]
    public void ParsesFlatArtifactResultForPdfCreate()
    {
        var output = ArtifactJson("report.pdf", "pdf", "application/pdf");
        using var json = JsonDocument.Parse(PartJson("docs_create_pdf", "path", "report.pdf", output));

        var result = OpenCodeDocumentResults.ParseCompletedTool("msg_test", json.RootElement);

        Assert.NotNull(result);
        Assert.Equal("report.pdf", result!.Name);
        Assert.Equal(123, result.Size);
        Assert.Equal(Digest.ToUpperInvariant(), result.Sha256);
    }

    [Fact]
    public void ParsesNestedCommittedOfficeArtifactUsingOutputPath()
    {
        var artifact = ArtifactJson("filled.pptx", "pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation");
        var output = "{\"valid\":true,\"committed\":true,\"artifact\":" + artifact + ",\"report\":{\"operations\":1}}";
        using var json = JsonDocument.Parse(PartJson("docs_fill_template", "outputPath", "filled.pptx", output));

        var result = OpenCodeDocumentResults.ParseCompletedTool("msg_test", json.RootElement);

        Assert.NotNull(result);
        Assert.Equal("filled.pptx", result!.Name);
    }

    [Fact]
    public void ParsesNestedEditArtifactWhenSourcePathAndOutputPathAreBothPresent()
    {
        var artifact = ArtifactJson("edited.docx", "docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
        var output = "{\"valid\":true,\"committed\":true,\"artifact\":" + artifact + ",\"report\":{\"operations\":1}}";
        using var json = JsonDocument.Parse(PartJson("docs_edit_docx", "outputPath", "edited.docx", output, sourcePath: "input/source.docx"));

        var result = OpenCodeDocumentResults.ParseCompletedTool("msg_test", json.RootElement);

        Assert.NotNull(result);
        Assert.Equal("edited.docx", result!.Name);
    }

    [Theory]
    [InlineData(72, true, true)]
    [InlineData(72, false, false)]
    [InlineData(1000, true, false)]
    public void ExcelEditReceiptRequiresCommittedBoundedReport(int count, bool committed, bool accepted)
    {
        const string mime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
        using var artifact = JsonDocument.Parse(ArtifactJson("schedule.xlsx", "xlsx", mime));
        var output = JsonSerializer.Serialize(new
        {
            valid = true,
            committed,
            artifact = artifact.RootElement,
            report = new { changes = Enumerable.Range(1, count).Select(i => new
            {
                operation = "setCell", target = new { sheetId = 1, address = $"B{i}" },
                description = "Changed one value while preserving the original worksheet."
            }) }
        });
        using var json = JsonDocument.Parse(PartJson("docs_edit_xlsx", "outputPath", "schedule.xlsx", output, "input/source.xlsx"));
        var result = OpenCodeDocumentResults.ParseCompletedTool("msg_test", json.RootElement);
        if (!accepted)
        {
            Assert.Null(result);
            return;
        }
        Assert.NotNull(result);
        Assert.Equal("schedule.xlsx", result.Name);
        Assert.Equal(Digest.ToUpperInvariant(), result.Sha256);
        Assert.Equal("input/source.xlsx", Assert.Single(result.SourcePaths));
    }

    [Fact]
    public void RejectsNestedArtifactWhenNotCommittedOrInputPointsElsewhere()
    {
        var artifact = ArtifactJson("edited.docx", "docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
        var output = "{\"valid\":true,\"committed\":false,\"artifact\":" + artifact + ",\"report\":{}}";
        using var notCommitted = JsonDocument.Parse(PartJson("docs_edit_docx", "outputPath", "edited.docx", output));
        Assert.Null(OpenCodeDocumentResults.ParseCompletedTool("msg_test", notCommitted.RootElement));

        var committed = "{\"valid\":true,\"committed\":true,\"artifact\":" + artifact + ",\"report\":{}}";
        using var wrongInput = JsonDocument.Parse(PartJson("docs_edit_docx", "path", "edited.docx", committed));
        Assert.Null(OpenCodeDocumentResults.ParseCompletedTool("msg_test", wrongInput.RootElement));
    }

    [Fact]
    public void UserFacingResultsSuppressOnlyArtifactsConsumedBySuccessfulTransformations()
    {
        var created = ArtifactJson("draft.docx", "docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
        var edited = ArtifactJson("final.docx", "docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
        var independent = ArtifactJson("invoice.xlsx", "xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
        var nestedEdit = "{\"valid\":true,\"committed\":true,\"artifact\":" + edited + ",\"report\":{}}";
        using var createPart = JsonDocument.Parse(PartJson("docs_create_docx", "path", "draft.docx", created));
        using var editPart = JsonDocument.Parse(PartJson("docs_edit_docx", "outputPath", "final.docx", nestedEdit, sourcePath: "output/draft.docx"));
        using var independentPart = JsonDocument.Parse(PartJson("docs_create_xlsx", "path", "invoice.xlsx", independent));
        var results = new[]
        {
            OpenCodeDocumentResults.ParseCompletedTool("msg_test", createPart.RootElement)!,
            OpenCodeDocumentResults.ParseCompletedTool("msg_test", editPart.RootElement)!,
            OpenCodeDocumentResults.ParseCompletedTool("msg_test", independentPart.RootElement)!,
        };

        var visible = OpenCodeDocumentResults.UserFacingResults(results);

        Assert.Equal(["final.docx", "invoice.xlsx"], visible.Select(result => result.Name).Order().ToArray());
    }

    [Fact]
    public void UserFacingResultsPreferArtifactsNamedInFinalAssistantText()
    {
        var probe = ArtifactJson("probe.xlsx", "xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
        var final = ArtifactJson("final.docx", "docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
        using var probePart = JsonDocument.Parse(PartJson("docs_create_xlsx", "path", "probe.xlsx", probe));
        using var finalPart = JsonDocument.Parse(PartJson("docs_create_docx", "path", "final.docx", final));
        var results = new[]
        {
            OpenCodeDocumentResults.ParseCompletedTool("msg_test", probePart.RootElement)!,
            OpenCodeDocumentResults.ParseCompletedTool("msg_test", finalPart.RootElement)!,
        };

        var visible = OpenCodeDocumentResults.UserFacingResults(results, "Готово: `output/final.docx`.");

        Assert.Equal(["final.docx"], visible.Select(result => result.Name).ToArray());
    }

    [Fact]
    public void UserFacingResultsDoNotReturnADraftWhoseNameIsPartOfAnotherFilename()
    {
        OpenCodeDocumentResult[] files =
        [
            new("msg_1", "one", "report.docx", 123, Digest),
            new("msg_2", "two", "final-report.docx", 124, Digest) { SourcePaths = ["output/report.docx"] },
            new("msg_3", "three", "notes.txt", 125, Digest),
        ];
        var answer = "Файлы: [отчёт](output/FINAL-report.docx), «notes.txt». Архив report.docx.zip.";
        var visible = OpenCodeDocumentResults.UserFacingResults(files, answer);
        Assert.Equal(["final-report.docx", "notes.txt"], visible.Select(file => file.Name).ToArray());
    }

    [Fact]
    public void UserFacingResultsKeepConsumedArtifactWhenAgentReturnsItExplicitly()
    {
        var created = ArtifactJson("draft.xlsx", "xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
        var converted = ArtifactJson("roundtrip.csv", "csv", "text/csv; charset=utf-8");
        using var createPart = JsonDocument.Parse(PartJson("docs_create_xlsx", "path", "draft.xlsx", created));
        using var convertPart = JsonDocument.Parse(PartJson("docs_convert_document", "outputPath", "roundtrip.csv", converted, sourcePath: "output/draft.xlsx"));
        var results = new[]
        {
            OpenCodeDocumentResults.ParseCompletedTool("msg_test", createPart.RootElement)!,
            OpenCodeDocumentResults.ParseCompletedTool("msg_test", convertPart.RootElement)!,
        };

        var visible = OpenCodeDocumentResults.UserFacingResults(results, "Готово: output/draft.xlsx и output/roundtrip.csv");

        Assert.Equal(["draft.xlsx", "roundtrip.csv"], visible.Select(result => result.Name).Order().ToArray());
    }

    [Theory]
    [InlineData("report.exe")]
    [InlineData("Report.PDF")]
    [InlineData("report.pdf/evil")]
    public void RejectsUnsupportedOrNonCanonicalNames(string name)
    {
        var output = ArtifactJson(name, "pdf", "application/pdf");
        using var json = JsonDocument.Parse(PartJson("docs_create_pdf", "path", name, output));
        Assert.Null(OpenCodeDocumentResults.ParseCompletedTool("msg_test", json.RootElement));
    }

    private static string ArtifactJson(string name, string format, string mime) =>
        "{\"path\":" + JsonSerializer.Serialize("output/" + name)
        + ",\"format\":" + JsonSerializer.Serialize(format)
        + ",\"valid\":true,\"reopenedOk\":true,\"sizeBytes\":123,\"sha256\":" + JsonSerializer.Serialize(Digest)
        + ",\"errors\":[],\"warnings\":[],\"download\":{\"type\":\"file\",\"uri\":"
        + JsonSerializer.Serialize("https://hub-opencode.local/api/hub-documents/download?name=" + name)
        + ",\"mime\":" + JsonSerializer.Serialize(mime)
        + ",\"name\":" + JsonSerializer.Serialize(name) + ",\"sizeBytes\":123}}";

    private static string PartJson(string tool, string inputProperty, string fileName, string output, string? sourcePath = null)
    {
        var encodedOutput = JsonSerializer.Serialize(output);
        var source = sourcePath is null ? string.Empty : "\"path\":" + JsonSerializer.Serialize(sourcePath) + ",";
        return "{\"id\":\"tool_test\",\"type\":\"tool\",\"name\":" + JsonSerializer.Serialize(tool)
            + ",\"executed\":false,\"state\":{\"status\":\"completed\",\"input\":{"
            + source
            + JsonSerializer.Serialize(inputProperty) + ":" + JsonSerializer.Serialize("output/" + fileName)
            + "},\"content\":[{\"type\":\"text\",\"text\":" + encodedOutput + "}]}}";
    }
}
