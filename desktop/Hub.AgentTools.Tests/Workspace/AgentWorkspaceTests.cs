using Xunit;
using Hub.AgentTools.Workspace;

namespace Hub.AgentTools.Tests.Workspace;

public sealed class AgentWorkspaceTests
{
    private static readonly IReadOnlySet<string> PdfOnly = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { ".pdf" };

    [Fact]
    public void ResolveExistingFile_AllowsOrdinaryWorkspaceRelativeDocument()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteText("input/акт.pdf", "placeholder");
        var workspace = new AgentWorkspace(fixture.RootPath);

        var file = workspace.ResolveExistingFile("input/акт.pdf", PdfOnly);

        Assert.Equal("input/акт.pdf", file.RelativePath);
        Assert.True(file.LengthBytes > 0);
    }

    [Theory]
    [InlineData("../secret.pdf")]
    [InlineData("input/../../secret.pdf")]
    [InlineData("input//secret.pdf")]
    [InlineData("input/./secret.pdf")]
    [InlineData("input/name:stream.pdf")]
    [InlineData("input/*.pdf")]
    [InlineData("input/trailing./file.pdf")]
    [InlineData("input/trailing /file.pdf")]
    [InlineData("input/CON.pdf")]
    [InlineData("input/com1.pdf")]
    public void ResolveExistingFile_Rejects_unsafe_path_shapes(string relativePath)
    {
        using var fixture = new TestWorkspace();
        var workspace = new AgentWorkspace(fixture.RootPath);

        Assert.Throws<WorkspaceAccessException>(() => workspace.ResolveExistingFile(relativePath, PdfOnly));
    }

    [Fact]
    public void ResolveExistingFile_RejectsExistingFileOutsideWorkspace()
    {
        using var fixture = new TestWorkspace();
        var outside = Path.Combine(Path.GetTempPath(), "hub-agenttools-traversal", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(outside);
        var outsideFile = Path.Combine(outside, "secret.pdf");
        File.WriteAllText(outsideFile, "secret");
        var relativeOutside = Path.GetRelativePath(fixture.RootPath, outsideFile).Replace(Path.DirectorySeparatorChar, '/');
        var workspace = new AgentWorkspace(fixture.RootPath);

        try
        {
            Assert.StartsWith("..", relativeOutside, StringComparison.Ordinal);
            Assert.Throws<WorkspaceAccessException>(() => workspace.ResolveExistingFile(relativeOutside, PdfOnly));
            Assert.Throws<WorkspaceAccessException>(() => workspace.ResolveExistingFile(outsideFile, PdfOnly));
        }
        finally
        {
            Directory.Delete(outside, recursive: true);
        }
    }

    [Fact]
    public void ResolveExistingFile_Rejects_absolute_and_unc_paths()
    {
        using var fixture = new TestWorkspace();
        var workspace = new AgentWorkspace(fixture.RootPath);

        Assert.Throws<WorkspaceAccessException>(() => workspace.ResolveExistingFile(Path.GetPathRoot(fixture.RootPath) + "secret.pdf", PdfOnly));
        Assert.Throws<WorkspaceAccessException>(() => workspace.ResolveExistingFile("\\\\server\\share\\secret.pdf", PdfOnly));
    }

    [Fact]
    public void ResolveExistingFile_Rejects_disallowed_extension_and_oversize_file()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteText("input/notes.txt", "text");
        fixture.WriteText("input/large.pdf", new string('x', 32));
        var workspace = new AgentWorkspace(fixture.RootPath, maxFileBytes: 8);

        Assert.Throws<WorkspaceAccessException>(() => workspace.ResolveExistingFile("input/notes.txt", PdfOnly));
        Assert.Throws<WorkspaceAccessException>(() => workspace.ResolveExistingFile("input/large.pdf", PdfOnly));
    }

    [Fact]
    public void ResolveExistingFile_Rejects_reparse_point_when_platform_allows_creating_one()
    {
        using var fixture = new TestWorkspace();
        var outside = Path.Combine(Path.GetTempPath(), "hub-agenttools-outside", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(outside);
        var target = Path.Combine(outside, "secret.pdf");
        File.WriteAllText(target, "secret");
        var link = Path.Combine(fixture.RootPath, "linked.pdf");

        try
        {
            File.CreateSymbolicLink(link, target);
            var workspace = new AgentWorkspace(fixture.RootPath);
            Assert.Throws<WorkspaceAccessException>(() => workspace.ResolveExistingFile("linked.pdf", PdfOnly));
        }
        finally
        {
            try { Directory.Delete(outside, recursive: true); } catch (IOException) { }
        }
    }

    [Fact]
    public async Task WriteNewFileAsync_RequiresOutputDirectoryAndRejectsExistingTarget()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteText("output/existing.pdf", "already here");
        var workspace = new AgentWorkspace(fixture.RootPath);

        await Assert.ThrowsAsync<WorkspaceAccessException>(() => workspace.WriteNewFileAsync("input/new.pdf", PdfOnly, new byte[] { 1 }));
        await Assert.ThrowsAsync<WorkspaceAccessException>(() => workspace.WriteNewFileAsync("output/existing.pdf", PdfOnly, new byte[] { 1 }));
        var output = await workspace.WriteNewFileAsync("output/new.pdf", PdfOnly, new byte[] { 1 });
        Assert.Equal("output/new.pdf", output.RelativePath);
    }

    [Fact]
    public async Task WriteNewFileAsync_CreatesOnlyInsideOutputAndDoesNotOverwrite()
    {
        using var fixture = new TestWorkspace();
        var workspace = new AgentWorkspace(fixture.RootPath);

        await workspace.WriteNewFileAsync("output/reports/new.pdf", PdfOnly, new byte[] { 1, 2, 3 });

        Assert.Equal(new byte[] { 1, 2, 3 }, await File.ReadAllBytesAsync(Path.Combine(fixture.RootPath, "output", "reports", "new.pdf")));
        await Assert.ThrowsAsync<WorkspaceAccessException>(() => workspace.WriteNewFileAsync("output/reports/new.pdf", PdfOnly, new byte[] { 4 }));
    }

    [Fact]
    public async Task WriteNewFileAsync_SerializesConcurrentSamePathCreates()
    {
        using var fixture = new TestWorkspace();
        var workspace = new AgentWorkspace(fixture.RootPath);
        var tasks = Enumerable.Range(0, 4)
            .Select(_ => workspace.WriteNewFileAsync("output/same.pdf", PdfOnly, new byte[] { 1 }))
            .ToArray();

        var exceptions = new List<Exception?>();
        foreach (var task in tasks)
        {
            exceptions.Add(await Record.ExceptionAsync(() => task));
        }

        Assert.Equal(1, exceptions.Count(exception => exception is null));
        Assert.Equal(3, exceptions.Count(exception => exception is WorkspaceAccessException));
        Assert.True(File.Exists(Path.Combine(fixture.RootPath, "output", "same.pdf")));
    }

    [Fact]
    public async Task WriteNewFileAsync_EnforcesWorkspaceSizeQuota()
    {
        using var fixture = new TestWorkspace();
        var workspace = new AgentWorkspace(fixture.RootPath, maxFileBytes: 4, maxWorkspaceBytes: 5, maxFileCount: 4);
        await workspace.WriteNewFileAsync("output/first.pdf", PdfOnly, new byte[4]);

        await Assert.ThrowsAsync<WorkspaceAccessException>(() => workspace.WriteNewFileAsync("output/second.pdf", PdfOnly, new byte[2]));
    }

    [Fact]
    public void Constructor_EnforcesSingleWorkspaceOwner_and_allows_reuse_after_release()
    {
        using var fixture = new TestWorkspace();
        var first = new AgentWorkspace(fixture.RootPath);

        Assert.Throws<WorkspaceAccessException>(() => new AgentWorkspace(fixture.RootPath));
        first.Dispose();
        using var replacement = new AgentWorkspace(fixture.RootPath);
        Assert.Equal(Path.GetFullPath(fixture.RootPath).TrimEnd(Path.DirectorySeparatorChar), replacement.RootPath.TrimEnd(Path.DirectorySeparatorChar));
    }

    [Fact]
    public void Constructor_Rejects_reparse_point_workspace_root_when_platform_allows_creating_one()
    {
        using var fixture = new TestWorkspace();
        var target = Path.Combine(fixture.RootPath, "target");
        Directory.CreateDirectory(target);
        var linkRoot = Path.Combine(Path.GetTempPath(), "hub-agenttools-rootlink", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(Path.GetDirectoryName(linkRoot)!);

        try
        {
            Directory.CreateSymbolicLink(linkRoot, target);
            Assert.Throws<WorkspaceAccessException>(() => new AgentWorkspace(linkRoot));
        }
        finally
        {
            if (Directory.Exists(linkRoot))
            {
                Directory.Delete(linkRoot);
            }
        }
    }
}

