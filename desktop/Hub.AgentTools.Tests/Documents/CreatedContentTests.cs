using Hub.AgentTools.Documents;
using Hub.AgentTools.Workspace;
using Xunit;

namespace Hub.AgentTools.Tests.Documents;

public sealed class CreatedContentTests
{
    [Fact]
    public async Task WordRejectsMisplacedRowsBeforeWritingAndAllowsCorrectedRequest()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        const string path = "output/note.docx";
        var misplaced = System.Text.Json.JsonSerializer.Deserialize<DocumentTableInput>(
            """{"rows":[["North"]],"rows2":[["South"]]}""",
            new System.Text.Json.JsonSerializerOptions(System.Text.Json.JsonSerializerDefaults.Web))!;
        var error = await Assert.ThrowsAsync<DocumentToolException>(() =>
            service.CreateDocxAsync(path, "Report", tables: [misplaced]));
        Assert.Contains("rows", error.Message);
        Assert.DoesNotContain("South", error.Message);
        Assert.False(File.Exists(Path.Combine(fixture.RootPath, path)));
        var corrected = await service.CreateDocxAsync(path, "Report",
            tables: [new DocumentTableInput([["North"], ["South"]])]);
        Assert.True(corrected.ContentVerified);
        Assert.NotNull(corrected.Download);
    }

    [Fact]
    public async Task WordChecksTitleParagraphOrderAndEveryTableCellBeforeOfferingDownload()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        string[] paragraphs = ["Вводная\r\nстрока", "", "  Проверено\t✓  "];
        DocumentTableInput[] tables = [new([["Имя", "Код"], ["Отдел", "007"]]), new([["Всего"], ["1"]])];

        var result = await service.CreateDocxAsync("output/report.docx", "Сверка", paragraphs, tables);
        Assert.True(result.Valid, string.Join("; ", result.Errors.Select(e => e.Description)));
        Assert.True(result.ContentVerified);
        Assert.NotNull(result.Download);
        Assert.Equal(2, result.Structure?.Tables);

        var expected = new DocumentToolService.WordContent("Сверка", paragraphs, tables);
        foreach (var changed in new[]
        {
            expected with { Title = "Другой заголовок" },
            expected with { Paragraphs = paragraphs.Reverse().ToArray() },
            expected with { Tables = [new([["Имя", "Код"], ["Отдел", "секрет"]]), tables[1]] },
            expected with { Tables = [tables[0]] },
        })
        {
            AssertMismatch(await service.ValidateCreatedArtifactAsync(result.Path, default, changed));
        }
    }

    [Fact]
    public async Task ExcelChecksCellAddressesHeaderAndTypesWithoutConvertingLiteralText()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        string[][] rows =
        [
            ["Код", "2026", "Комментарий"],
            ["001", "0.0000001", "=2+2"],
            [""],
            ["'007", "-45.50", "строка\r\nтаб\t& <x>"],
            ["", "0", "дословно _x0041_"],
        ];
        var result = await service.CreateXlsxAsync("output/report.xlsx", "Сверка", rows, [2]);
        Assert.True(result.Valid, string.Join("; ", result.Errors.Select(e => e.Description)));
        Assert.True(result.ContentVerified);
        Assert.NotNull(result.Download);

        var expected = new DocumentToolService.SheetContent("Сверка", rows, new HashSet<int> { 2 }, true);
        foreach (var changed in new[]
        {
            expected with { Name = "Другой лист" },
            expected with { NumericColumns = new HashSet<int>() },
            expected with { HasHeader = false },
            expected with { Rows = [rows[0], rows[1], rows[2], ["'007", "-45.51", "строка\r\nтаб\t& <x>"], rows[4]] },
            expected with { Rows = [rows[0], rows[1], rows[2], rows[3], ["0", "", "дословно _x0041_"]] },
            expected with { Rows = [rows[0], rows[1], rows[2], rows[3]] },
        })
        {
            AssertMismatch(await service.ValidateCreatedArtifactAsync(result.Path, default, changed));
        }
    }

    [Fact]
    public async Task NumericPrecisionLossBlocksTheDownloadButAnIdentifierAsTextIsPreserved()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        string[][] rows = [["1234567890123456789"]];
        AssertMismatch(await service.CreateXlsxAsync("output/number.xlsx", "Коды", rows, [1], hasHeader: false));
        var asText = await service.CreateXlsxAsync("output/text.xlsx", "Коды", rows, hasHeader: false);
        AssertMismatch(await service.CreateXlsxAsync("output/tiny.xlsx", "Коды",
            [["0.000000000000000000000000000001"]], [1], hasHeader: false));
        var schemaOnly = await service.ValidateCreatedArtifactAsync(asText.Path, default);
        Assert.Null(schemaOnly.ContentVerified);
        Assert.True(asText.Valid);
        Assert.NotNull(asText.Download);
    }

    private static void AssertMismatch(CreateArtifactResult result)
    {
        Assert.True(result.ReopenedOk);
        Assert.False(result.Valid);
        Assert.False(result.ContentVerified);
        Assert.Null(result.Download);
        Assert.Equal(CreateArtifactResult.ValidationFailedCompletion, result.Completion);
        Assert.Contains(result.Errors, error => error.Code == "content_mismatch");
        Assert.All(result.Errors, error => Assert.DoesNotContain("секрет", error.Description));
    }
}
