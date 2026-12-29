using Hub.AgentTools.Documents;
using Hub.AgentTools.Workspace;
using Xunit;

namespace Hub.AgentTools.Tests.Documents;

public sealed class RepeatedDocumentReadTests
{
    [Fact]
    public async Task RepeatedReadHonorsNewContentAndCharacterLimits()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        await service.CreateDocxAsync("output/a.docx", "Report", [new string('x', 240), "First"]);
        await service.CreateDocxAsync("output/b.docx", "Report", [new string('x', 240), "Other"]);
        const string input = "input/report.docx";
        byte[] Bytes(string name) => File.ReadAllBytes(Path.Combine(fixture.RootPath, "output", name));
        fixture.WriteFile(input, Bytes("a.docx"));
        var shortRead = await service.ReadDocumentAsync(input, 100);
        Assert.True(shortRead.Truncated);
        var full = await service.ReadDocumentAsync(input);
        Assert.Contains("First", full.Text);
        Assert.Equal(full.Text, (await service.ReadDocumentAsync(input, 1000)).Text);
        Assert.Equal(shortRead.Text, (await service.ReadDocumentAsync(input, 100)).Text);

        fixture.WriteFile(input, Bytes("b.docx"));
        var changed = await service.ReadDocumentAsync(input);
        Assert.NotEqual(full.Sha256, changed.Sha256);
        Assert.Contains("Other", changed.Text);
        Assert.DoesNotContain("First", changed.Text);
    }

    [Fact]
    public async Task ConcurrentFullAndRangeRequestsRemainDistinct()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        const string path = "output/data.xlsx";
        await service.CreateXlsxAsync(path, "Data", [["Left", "Right"], ["North", "South"]]);
        var first = await service.ReadDocumentAsync(path);
        Assert.Contains("South", first.Text);
        var results = await Task.WhenAll(service.ReadDocumentAsync(path, sheet: "Data", cellRange: "A1:A2"),
            service.ReadDocumentAsync(path), service.ReadDocumentAsync(path, sheet: "Data", cellRange: "B1:B2"));
        Assert.Contains("North", results[0].Text);
        Assert.DoesNotContain("South", results[0].Text);
        Assert.Equal(first.Text, results[1].Text);
        Assert.Contains("South", results[2].Text);
        Assert.DoesNotContain("North", results[2].Text);
    }
}
