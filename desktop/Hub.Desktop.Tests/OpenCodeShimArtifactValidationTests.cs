using System.Security.Cryptography;
using System.Text;
using Hub.Desktop.OpenCode;
using Xunit;

namespace Hub.Desktop.Tests;

public sealed class OpenCodeShimArtifactValidationTests
{
    [Fact]
    public void ValidationAcceptsAnExactManifestTree()
    {
        using var fixture = new RuntimeFixture();
        var expected = fixture.WriteValidRuntime();

        OpenCodeShimTestArtifacts.ValidateRuntimeTree(fixture.Root, expected);
    }

    [Fact]
    public void ValidationRejectsAnUnlistedRuntimeFile()
    {
        using var fixture = new RuntimeFixture();
        var expected = fixture.WriteValidRuntime();
        File.WriteAllText(Path.Combine(fixture.Root, "bin", "extra.dll"), "unexpected");

        var exception = Assert.Throws<InvalidOperationException>(() => OpenCodeShimTestArtifacts.ValidateRuntimeTree(fixture.Root, expected));
        Assert.Contains("not listed in the manifest", exception.Message, StringComparison.Ordinal);
    }

    [Fact]
    public void ValidationRejectsAnUnlistedRuntimeDirectory()
    {
        using var fixture = new RuntimeFixture();
        var expected = fixture.WriteValidRuntime();
        Directory.CreateDirectory(Path.Combine(fixture.Root, "unexpected"));

        var exception = Assert.Throws<InvalidOperationException>(() => OpenCodeShimTestArtifacts.ValidateRuntimeTree(fixture.Root, expected));
        Assert.Contains("unlisted directory", exception.Message, StringComparison.Ordinal);
    }

    [Fact]
    public void ValidationRejectsAHashMismatch()
    {
        using var fixture = new RuntimeFixture();
        var expected = fixture.WriteValidRuntime();
        File.WriteAllText(Path.Combine(fixture.Root, "bin", "tool.txt"), "tampered");

        var exception = Assert.Throws<InvalidOperationException>(() => OpenCodeShimTestArtifacts.ValidateRuntimeTree(fixture.Root, expected));
        Assert.Contains("SHA256 mismatch", exception.Message, StringComparison.Ordinal);
    }

    [Fact]
    public void ValidationRejectsAReparsePointInARequiredPathComponent()
    {
        if (!OperatingSystem.IsWindows())
        {
            return;
        }

        using var fixture = new RuntimeFixture();
        var expected = fixture.WriteValidRuntime();
        var realBin = Path.Combine(fixture.Root, "bin-real");
        Directory.Move(Path.Combine(fixture.Root, "bin"), realBin);
        var junction = Path.Combine(fixture.Root, "bin");
        var startInfo = new System.Diagnostics.ProcessStartInfo("cmd.exe", "/c mklink /J \"" + junction + "\" \"" + realBin + "\"")
        {
            CreateNoWindow = true,
            UseShellExecute = false,
        };
        using var process = System.Diagnostics.Process.Start(startInfo)!;
        process.WaitForExit();
        Assert.Equal(0, process.ExitCode);

        var exception = Assert.Throws<InvalidOperationException>(() => OpenCodeShimTestArtifacts.ValidateRuntimeTree(fixture.Root, expected));
        Assert.Contains("reparse", exception.Message, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public void KitCompatibilityAcceptsMatchingKits()
    {
        OpenCodeKitCompatibility.AssertCompatible("kit-a", "kit-a", productionLayout: true);
        OpenCodeKitCompatibility.AssertCompatible("kit-a", "kit-a", productionLayout: false);
    }

    [Fact]
    public void KitCompatibilityRejectsMismatchedAndUnstampedArtifacts()
    {
        var mismatch = Assert.Throws<OpenCodeKitCompatibilityException>(() => OpenCodeKitCompatibility.AssertCompatible("kit-a", "kit-b", productionLayout: false));
        Assert.Contains("mismatch", mismatch.Message, StringComparison.OrdinalIgnoreCase);
        var unstampedArtifact = Assert.Throws<OpenCodeKitCompatibilityException>(() => OpenCodeKitCompatibility.AssertCompatible("kit-a", null, productionLayout: false));
        Assert.Contains("predates", unstampedArtifact.Message, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public void KitCompatibilityRejectsUnstampedBinaryInProductionLayoutOnly()
    {
        OpenCodeKitCompatibility.AssertCompatible("", "kit-a", productionLayout: false);
        var exception = Assert.Throws<OpenCodeKitCompatibilityException>(() => OpenCodeKitCompatibility.AssertCompatible("", "kit-a", productionLayout: true));
        Assert.Contains("no build-kit stamp", exception.Message, StringComparison.OrdinalIgnoreCase);
    }

    private sealed class RuntimeFixture : IDisposable
    {
        public RuntimeFixture()
        {
            Root = Path.Combine(Path.GetTempPath(), "opencode-artifact-validation-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(Root);
        }

        public string Root { get; }

        public Dictionary<string, OpenCodeShimTestArtifacts.ManifestRuntimeFile> WriteValidRuntime()
        {
            var bytes = Encoding.UTF8.GetBytes("expected");
            var bin = Path.Combine(Root, "bin");
            Directory.CreateDirectory(bin);
            File.WriteAllBytes(Path.Combine(bin, "tool.txt"), bytes);
            var manifestPath = Path.Combine(Root, "manifest.json");
            var hash = Convert.ToHexString(SHA256.HashData(bytes));
            File.WriteAllText(manifestPath, "{\"runtimeFiles\":[{\"path\":\"bin/tool.txt\",\"sha256\":\"" + hash + "\",\"sizeBytes\":" + bytes.Length + "}]}");
            var result = OpenCodeShimTestArtifacts.ReadManifest(manifestPath);
            File.Delete(manifestPath);
            return result;
        }

        public void Dispose()
        {
            try
            {
                Directory.Delete(Root, recursive: true);
            }
            catch
            {
            }
        }
    }
}
