using System.Text.Json;
using Hub.Agent.Core.Inventory.Collectors;
using Xunit;

namespace Hub.Agent.Tests;

public sealed class PortableSoftwareCollectorTests : IDisposable
{
    private readonly string _root = Directory.CreateTempSubdirectory("portable-library-").FullName;
    private static readonly string Sample = Environment.ProcessPath!;

    private string CopyExe(string folder, string name)
    {
        var dir = Directory.CreateDirectory(Path.Combine(_root, folder));
        var path = Path.Combine(dir.FullName, name + ".exe");
        File.Copy(Sample, path);
        return path;
    }

    private void Package(string folder, string name, string version, bool launcher = true)
    {
        var dir = Directory.CreateDirectory(Path.Combine(_root, folder, "App", "AppInfo"));
        File.WriteAllText(Path.Combine(dir.FullName, "appinfo.ini"),
            $"[Format]\nType=PortableApps.comFormat\n[Details]\nName={name}\nPublisher=Studio\n[Version]\nDisplayVersion={version}\n[Control]\nStart=Run.exe\n");
        if (launcher) File.WriteAllText(Path.Combine(_root, folder, "Run.exe"), "fixture");
    }

    [Theory]
    [InlineData("Editor", "Editor")]
    [InlineData("Editor-999.5", "Editor")]
    [InlineData("Editor v999.5.1", "Editor")]
    [InlineData("Editor-999.5", "Editor-999.5")]
    public void FolderLauncherUsesExecutableMetadataNotDirectoryVersion(string folder, string exe)
    {
        var file = CopyExe(folder, exe);
        var expected = Assert.Single(PortableSoftwareCollector.Collect(file).Items);
        var result = PortableSoftwareCollector.Collect(_root);
        Assert.Equal(expected, Assert.Single(result.Items));
        Assert.False(result.Truncated);
        Assert.DoesNotContain(Path.GetFileName(_root), JsonSerializer.Serialize(result));
        Assert.Single(PortableSoftwareCollector.Collect($"{_root};{file}").Items);
    }

    [Fact]
    public void PackagesWinAndDistinctVersionsSurviveCaseOnlyDuplicates()
    {
        Package("One", "Editor", "1.0");
        Package("Two", "Editor", "2.0");
        Package("Other", "EDITOR", "2.0");
        CopyExe("One", "One");
        Package("Broken", "Missing", "3.0", false);
        CopyExe("Broken", "Broken");
        var result = PortableSoftwareCollector.Collect(_root);
        Assert.Equal(new[] { "1.0", "2.0" }, result.Items.Select(p => p.Version));
        Assert.All(result.Items, item => Assert.Equal("Editor", item.Name, ignoreCase: true));
    }

    [Fact]
    public void DoesNotEnumerateSubtreesOrTreatHelpersAndInvalidFilesAsApps()
    {
        CopyExe("Editor", "Helper");
        CopyExe(Path.Combine("Outer", "Nested"), "Nested");
        CopyExe("Setup", "Setup");
        CopyExe("Updater-2.0", "Updater");
        CopyExe("Other-unknown", "Other");
        var bad = Directory.CreateDirectory(Path.Combine(_root, "Broken"));
        File.WriteAllText(Path.Combine(bad.FullName, "Broken.exe"), "not PE");
        Assert.Empty(PortableSoftwareCollector.Collect(_root).Items);
    }

    [Fact]
    public void LimitsDistinctPortableVersionsAndReportsTruncation()
    {
        for (var i = 0; i < 257; i++) Package($"Folder{i}", "Editor", $"1.{i}");
        var result = PortableSoftwareCollector.Collect(_root);
        Assert.True(result.Truncated);
        Assert.Equal(256, result.Items.Select(p => p.Version).Distinct().Count());
    }

    public void Dispose() => Directory.Delete(_root, recursive: true);
}
