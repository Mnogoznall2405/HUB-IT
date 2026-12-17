using Hub.AgentTools.Documents;
using Hub.AgentTools.Workspace;
using Xunit;

namespace Hub.AgentTools.Tests.Documents;

public sealed class DocumentAnalysisTests
{
    [Fact]
    public async Task GroupsByHeaderAndQuarantinesEveryConflictingRow()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        await service.CreateXlsxAsync("output/a.xlsx", "Data", [["ID", "Team", "Cost"], ["01", "A", "12,50"], ["1", "B", "3"], ["2", "A", ""]]);
        await service.CreateXlsxAsync("output/b.xlsx", "Data", [["TEAM", "Cost", "ID"], ["A", "12.5", "01"], ["B", "5", "1"], ["B", "40", ""], ["A", "-1.01", "3"]]);
        var result = await service.ConvertDocumentAsync("output/a.xlsx", "output/groups.xlsx", "xlsx-analyze", analysis: new XlsxAnalysisInput("Team", "Cost", ["output/b.xlsx"], "ID"));
        Assert.True(result.Valid && result.ReopenedOk);
        Assert.Equal(3, result.Structure?.Sheets);
        Assert.Equal(new XlsxAnalysisSummary(2, 7, 3, 1, 1, 1, 1, 4, new XlsxStatistics(2, 1, 11.49m, 5.75m, -1.01m, 12.50m)), result.Analysis);
    }

    [Theory]
    [InlineData("1,234")]
    [InlineData("3.1e5")]
    [InlineData("12 000")]
    public async Task RejectsAmbiguousAmountWithoutWritingPartialReport(string value)
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        await service.CreateXlsxAsync("output/a.xlsx", "Data", [["Team", "Cost"], ["A", "9"], ["B", value]]);
        await Assert.ThrowsAsync<DocumentToolException>(() => service.ConvertDocumentAsync("output/a.xlsx", "output/groups.xlsx", "xlsx-analyze", analysis: new XlsxAnalysisInput("Team", "Cost")));
        Assert.False(File.Exists(Path.Combine(fixture.RootPath, "output", "groups.xlsx")));
    }

    [Fact]
    public async Task CountOnlyDoesNotInventAmountsOrDropRepeatedRecords()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        await service.CreateXlsxAsync("output/a.xlsx", "Data", [["Branch", "ID"], ["A", "001"], ["A", "001"], ["B", "002"]]);
        var result = await service.ConvertDocumentAsync("output/a.xlsx", "output/counts.xlsx", "xlsx-analyze", analysis: new XlsxAnalysisInput("Branch"));
        Assert.True(result.Valid && result.ReopenedOk);
        Assert.Equal(new XlsxAnalysisSummary(1, 3, 3, 2, 0, 0, 0, 0, null), result.Analysis);
        Assert.DoesNotContain(result.Warnings, warning => warning.Contains("analysis_missing"));
        var rows = Assert.Single((await service.ExtractTablesAsync(result.Path, "Сводка")).Tables).Rows;
        Assert.Equal<string>(new[] { "A", "2" }, rows[1]);
        Assert.Equal<string>(new[] { "B", "1" }, rows[2]);
    }

    [Theory]
    [InlineData("column")]
    [InlineData("line")]
    [InlineData("pie")]
    public async Task ChartAndSummaryIncludeTheSameRows(string chart)
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        await service.CreateXlsxAsync("output/a.xlsx", "Data", [["Month", "ID"], ["2026-02", "001"], ["2026-02", "001"], ["2026-01", "002"]]);
        var result = await service.ConvertDocumentAsync("output/a.xlsx", "output/counts.xlsx", "xlsx-analyze", analysis: new XlsxAnalysisInput("Month", DeduplicateBy: "ID", Chart: chart));
        Assert.True(result.Valid && result.ReopenedOk, string.Join("; ", result.Errors.Select(e => e.Description)));
        Assert.Equal(4, result.Structure?.Sheets);
        Assert.Equal(2, result.Analysis?.IncludedRows);
        var rows = Assert.Single((await service.ExtractTablesAsync(result.Path, "Обзор")).Tables).Rows;
        Assert.Equal<string>(new[] { "1", "2026-01", "1" }, rows[^2]);
        Assert.Equal<string>(new[] { chart == "line" ? "2" : "1", "2026-02", "1" }, rows[^1]);
    }

    [Theory]
    [InlineData("pie")]
    [InlineData("line")]
    public async Task NoMisleadingPieOrMissingPeriod(string chart)
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        await service.CreateXlsxAsync("output/a.xlsx", "Data", [["Month", "Cost"], ["2026-01", "30"], ["2026-03", "-2"]]);
        await Assert.ThrowsAsync<DocumentToolException>(() => service.ConvertDocumentAsync("output/a.xlsx", "output/invalid.xlsx", "xlsx-analyze", analysis: new XlsxAnalysisInput("Month", "Cost", Chart: chart)));
        Assert.False(File.Exists(Path.Combine(fixture.RootPath, "output", "invalid.xlsx")));
    }

    [Fact]
    public async Task MemoUsesOnlyIncludedRowsAndDoesNotClaimToHaveAReviewSheet()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        await service.CreateXlsxAsync("output/a.xlsx", "Data", [["Month", "ID", "Cost"], ["2026-02", "001", "4.25"], ["2026-02", "001", "4.25"], ["2026-01", "002", "3.50"]]);
        var options = new XlsxAnalysisInput("Month", "Cost", DeduplicateBy: "ID");
        var result = await service.ConvertDocumentAsync("output/a.xlsx", "output/brief.docx", "xlsx-analyze", analysis: options);
        Assert.True(result.Valid && result.ReopenedOk, string.Join("; ", result.Errors.Select(e => e.Description)));
        Assert.Equal(7.75m, result.Analysis?.Totals?.Sum);
        Assert.Equal(3, result.Structure?.TableRows);
        Assert.DoesNotContain(result.Warnings, w => w.Contains("Проверить"));
        Assert.Contains("7,75", (await service.ReadDocumentAsync(result.Path)).Text);
        await Assert.ThrowsAsync<DocumentToolException>(() => service.ConvertDocumentAsync("output/a.xlsx", "output/invalid.docx", "xlsx-analyze", analysis: options with { Chart = "column" }));
        Assert.False(File.Exists(Path.Combine(fixture.RootPath, "output", "invalid.docx")));
    }
}
