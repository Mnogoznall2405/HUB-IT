using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Hub.Desktop.OpenCode;
using Xunit;

namespace Hub.Desktop.Tests;

public sealed class OpenCodeRuntimeArtifactValidatorTests
{
    // The production validator switches to parallel hashing at eight or more files; every case here
    // uses twelve so the parallel phase is the one under test, not the sequential fallback.
    private const int FileCount = 12;

    [Fact]
    public void ParallelValidationAcceptsAnExactTree()
    {
        using var fixture = new RuntimeTreeFixture();
        fixture.WriteExactTree();

        var set = OpenCodeRuntimeArtifactValidator.Validate(fixture.Root, fixture.ManifestPath);

        Assert.Equal(Path.GetFullPath(fixture.Root).TrimEnd(Path.DirectorySeparatorChar), set.RuntimeRoot);
    }

    [Fact]
    public void ParallelValidationRejectsAHashMismatch()
    {
        using var fixture = new RuntimeTreeFixture();
        fixture.WriteExactTree();
        var target = Path.Combine(fixture.Root, "bin", "file7.dat");
        var original = File.ReadAllBytes(target);
        var tampered = original.ToArray();
        tampered[0] ^= 0xFF;
        File.WriteAllBytes(target, tampered);

        var exception = Assert.Throws<InvalidOperationException>(() => OpenCodeRuntimeArtifactValidator.Validate(fixture.Root, fixture.ManifestPath));
        Assert.Contains("SHA256 mismatch", exception.Message, StringComparison.Ordinal);
    }

    [Fact]
    public void ParallelValidationRejectsASizeMismatch()
    {
        using var fixture = new RuntimeTreeFixture();
        fixture.WriteExactTree();
        File.WriteAllText(Path.Combine(fixture.Root, "bin", "file5.dat"), "replaced with different length");

        var exception = Assert.Throws<InvalidOperationException>(() => OpenCodeRuntimeArtifactValidator.Validate(fixture.Root, fixture.ManifestPath));
        Assert.Contains("size mismatch", exception.Message, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public void ParallelValidationRejectsAMissingFile()
    {
        using var fixture = new RuntimeTreeFixture();
        fixture.WriteExactTree();
        File.Delete(Path.Combine(fixture.Root, "bin", "file9.dat"));

        var exception = Assert.Throws<InvalidOperationException>(() => OpenCodeRuntimeArtifactValidator.Validate(fixture.Root, fixture.ManifestPath));
        Assert.Contains("missing or incomplete", exception.Message, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public void ParallelValidationRejectsAnUnlistedFile()
    {
        using var fixture = new RuntimeTreeFixture();
        fixture.WriteExactTree();
        File.WriteAllText(Path.Combine(fixture.Root, "bin", "unexpected.dat"), "unexpected");

        var exception = Assert.Throws<InvalidOperationException>(() => OpenCodeRuntimeArtifactValidator.Validate(fixture.Root, fixture.ManifestPath));
        Assert.Contains("not listed in the manifest", exception.Message, StringComparison.Ordinal);
    }

    private sealed class RuntimeTreeFixture : IDisposable
    {
        public RuntimeTreeFixture()
        {
            var outer = Path.Combine(Path.GetTempPath(), "opencode-runtime-validator-" + Guid.NewGuid().ToString("N"));
            Root = Path.Combine(outer, "runtime");
            Directory.CreateDirectory(Root);
            ManifestPath = Path.Combine(outer, "artifact-manifest.json");
            OuterRoot = outer;
        }

        public string OuterRoot { get; }

        public string Root { get; }

        public string ManifestPath { get; }

        public void WriteExactTree()
        {
            var bin = Path.Combine(Root, "bin");
            Directory.CreateDirectory(bin);
            var entries = new List<object>();
            void Write(string relative, byte[] bytes)
            {
                var full = Path.Combine(Root, relative.Replace('/', Path.DirectorySeparatorChar));
                File.WriteAllBytes(full, bytes);
                entries.Add(new
                {
                    path = relative,
                    sizeBytes = (long)bytes.Length,
                    sha256 = Convert.ToHexString(SHA256.HashData(bytes)),
                });
            }

            Write("bun.exe", Encoding.UTF8.GetBytes("bun-binary"));
            Write("pipe-shim.js", Encoding.UTF8.GetBytes("shim-source"));
            for (var index = 0; index < FileCount - 2; index++)
            {
                Write($"bin/file{index}.dat", Encoding.UTF8.GetBytes($"content-{index}"));
            }

            File.WriteAllText(ManifestPath, JsonSerializer.Serialize(new { runtimeFiles = entries }));
        }

        public void Dispose()
        {
            try
            {
                Directory.Delete(OuterRoot, recursive: true);
            }
            catch
            {
            }
        }
    }
}
