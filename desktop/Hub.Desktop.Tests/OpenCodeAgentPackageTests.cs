using System.Buffers.Binary;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text.Json;
using Hub.Desktop.OpenCode;
using Xunit;

namespace Hub.Desktop.Tests;

public sealed class OpenCodeAgentPackageTests : IDisposable
{
    private const string Model = "ocr/models/model.onnx";
    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("hub-agent-package-");
    private readonly Dictionary<string, byte[]> _files = new()
    {
        ["bun.exe"] = "bun"u8.ToArray(),
        ["pipe-shim.js"] = "shim"u8.ToArray(),
        [Model] = new byte[128 * 1024 + 17],
    };

    private string Manifest => Path.Combine(_root.FullName, "artifact-manifest.json");
    private string Staging => Path.Combine(_root.FullName, "runtime");
    private IEnumerable<string> AgentFiles => _files.Keys.Where(path => path != Model);

    public OpenCodeAgentPackageTests()
    {
        _files[Model][^1] = 42;
        var runtimeFiles = _files.Select(pair => new
        {
            path = pair.Key,
            sizeBytes = pair.Value.Length,
            sha256 = Convert.ToHexString(SHA256.HashData(pair.Value)).ToLowerInvariant(),
        });
        File.WriteAllText(Manifest, JsonSerializer.Serialize(new { runtimeFiles }));
    }

    [Fact]
    public async Task ExtractsExactRuntimeAndLeavesTheVerifiedStreamOpen()
    {
        using var zip = Package(AgentFiles.Reverse());
        zip.Position = zip.Length;

        await Extract(zip);

        Assert.True(zip.CanRead);
        OpenCodeRuntimeArtifactValidator.Validate(Staging, Manifest, separateOcr: true);
        Assert.False(Directory.Exists(Path.Combine(Staging, "ocr")));
        using var ocr = Package([Model]);
        var ocrStage = Path.Combine(_root.FullName, "ocr-package");
        await OpenCodeAgentPackage.ExtractAsync(ocr, Manifest, ocrStage, default, ocrOnly: true);
        Assert.Equal(_files[Model], File.ReadAllBytes(Path.Combine(ocrStage, Model)));
        Assert.False(File.Exists(Path.Combine(ocrStage, "bun.exe")));
    }

    [Theory]
    [InlineData("bun.exe")]
    [InlineData(Model)]
    public async Task RejectsSameLengthTamperingIncludingLastOcrBlock(string path)
    {
        _files[path][^1] ^= 1;
        using var zip = Package(path == Model ? [Model] : AgentFiles);

        var error = await Assert.ThrowsAsync<InvalidDataException>(() => Extract(zip, path == Model));

        Assert.Contains("SHA256", error.Message);
    }

    [Fact]
    public async Task RejectsWrongOcrSizeBeforeCreatingStaging()
    {
        _files[Model] = [0];
        using var zip = Package([Model]);

        await Assert.ThrowsAsync<InvalidDataException>(() => Extract(zip, true));

        Assert.False(Directory.Exists(Staging));
    }

    [Theory]
    [InlineData("bu")]
    [InlineData("bun-extra")]
    public async Task ChecksActualByteCountEvenWhenZipDeclaresThePinnedSize(string content)
    {
        _files["bun.exe"] = System.Text.Encoding.UTF8.GetBytes(content);
        using var zip = Package(AgentFiles, compression: CompressionLevel.NoCompression);
        // The first stored entry claims the expected uncompressed size in the central directory.
        var header = zip.GetBuffer().AsSpan(0, (int)zip.Length).IndexOf("PK\x01\x02"u8);
        BinaryPrimitives.WriteUInt32LittleEndian(zip.GetBuffer().AsSpan(header + 24), 3);

        var error = await Assert.ThrowsAsync<InvalidDataException>(() => Extract(zip));

        Assert.Contains("size", error.Message, StringComparison.OrdinalIgnoreCase);
        Assert.True(new FileInfo(Path.Combine(Staging, "bun.exe")).Length <= 3);
    }

    [Theory]
    [InlineData("bun.exe")] // duplicate in place of the model, count still matches
    [InlineData("OCR/models/model.onnx")]
    [InlineData(@"ocr\models\model.onnx")]
    [InlineData("ocr/./models/model.onnx")]
    [InlineData("runtime/ocr/models/model.onnx")]
    [InlineData("ocr/")]
    [InlineData("../escaped")]
    [InlineData("bun.exe:stream")]
    public async Task RejectsNonExactEntrySetsBeforeWriting(string replacement)
    {
        _files.TryAdd(replacement, _files[Model]);
        using var zip = Package(["bun.exe", replacement]);

        await Assert.ThrowsAsync<InvalidDataException>(() => Extract(zip));

        Assert.False(Directory.Exists(Staging));
        Assert.False(File.Exists(Path.Combine(_root.FullName, "escaped")));
    }

    [Fact]
    public async Task RejectsMissingAndExtraEntries()
    {
        using var missing = Package(["bun.exe"]);
        _files.Add("artifact-manifest.json", File.ReadAllBytes(Manifest));
        using var extra = Package(_files.Keys);

        await Assert.ThrowsAsync<InvalidDataException>(() => Extract(missing));
        await Assert.ThrowsAsync<InvalidDataException>(() => Extract(extra));
        Assert.False(Directory.Exists(Staging));
    }

    [Theory]
    [InlineData(0xA1FF << 16)] // Unix symbolic link
    [InlineData(0x41ED << 16)] // Unix directory
    [InlineData((int)FileAttributes.ReparsePoint)]
    [InlineData((int)FileAttributes.Directory)]
    public async Task RejectsLinksAndDirectoriesEvenWithMatchingContent(int attributes)
    {
        using var zip = Package([Model], attributes);

        await Assert.ThrowsAsync<InvalidDataException>(() => Extract(zip, true));
        Assert.False(Directory.Exists(Staging));
    }

    [Fact]
    public async Task DoesNotReuseAnExistingStagingDirectory()
    {
        Directory.CreateDirectory(Staging);
        var existing = Path.Combine(Staging, "pipe-shim.js");
        File.WriteAllText(existing, "keep");
        using var zip = Package(AgentFiles);

        await Assert.ThrowsAsync<IOException>(() => Extract(zip));

        Assert.Equal("keep", File.ReadAllText(existing));
        Assert.Single(Directory.EnumerateFileSystemEntries(Staging));
    }

    [Fact]
    public async Task CancellationBeforeExtractionDoesNotCreateStaging()
    {
        using var zip = Package(_files.Keys);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            OpenCodeAgentPackage.ExtractAsync(zip, Manifest, Staging, new CancellationToken(true)));
        Assert.False(Directory.Exists(Staging));
    }

    private Task Extract(Stream stream, bool ocr = false) =>
        OpenCodeAgentPackage.ExtractAsync(stream, Manifest, Staging, default, ocr);

    private MemoryStream Package(IEnumerable<string> paths, int attributes = 0,
        CompressionLevel compression = CompressionLevel.Fastest)
    {
        var stream = new MemoryStream();
        using var archive = new ZipArchive(stream, ZipArchiveMode.Create, leaveOpen: true);
        foreach (var path in paths)
        {
            var entry = archive.CreateEntry(path, compression);
            if (path == Model)
                entry.ExternalAttributes = attributes;
            using var output = entry.Open();
            output.Write(_files[path]);
        }
        return stream;
    }

    public void Dispose() => _root.Delete(recursive: true);
}
