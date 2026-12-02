using Hub.Documents.Structure;
using Xunit;

namespace Hub.Documents.Tests;

/// <summary>
/// Regression tests for V5.1 review defects: pre-decode pixel budget enforcement and the
/// in-memory byte[] analysis path. E2E would miss these because genuine oversize images cost
/// gigabytes of decode memory to trigger — the failure boundary is only cheaply reachable
/// through crafted headers.
/// </summary>
public class AnalyzerLimitsTests
{
    // regression V5.1 P0.11+P0.6: pixel budget must fire on header probe BEFORE decode,
    // through the in-memory byte[] overload used by PDF rendering. E2E would miss this
    // because a genuine oversize image costs gigabytes to produce the failure — the test
    // crafts a header-only PNG whose declared dimensions exceed the budget.
    [Fact]
    public async Task OversizeDeclaredDimensionsRejectedBeforeDecode()
    {
        // minimal valid PNG signature + IHDR with 9000x9000 (=81 MP > 40 MP budget)
        var png = CraftPngHeader(9000, 9000);
        using var analyzer = new DocumentStructureAnalyzer(GetModelCacheOrSkip());
        var ex = await Assert.ThrowsAsync<InvalidDataException>(() => analyzer.AnalyzeAsync(png));
        Assert.Contains("MP safety limit", ex.Message);
    }

    [Fact]
    public async Task CorruptBytesRejectedAsInvalidData()
    {
        using var analyzer = new DocumentStructureAnalyzer(GetModelCacheOrSkip());
        await Assert.ThrowsAsync<InvalidDataException>(() => analyzer.AnalyzeAsync(new byte[] { 1, 2, 3, 4 }));
    }

    private static byte[] CraftPngHeader(int width, int height)
    {
        // PNG signature + IHDR length/type + width/height + bitdepth/colortype — enough for
        // Image.Identify to parse dimensions without any pixel data
        var bytes = new List<byte> { 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A };
        bytes.AddRange(new byte[] { 0, 0, 0, 13 }); // IHDR length
        bytes.AddRange(new byte[] { 73, 72, 68, 82 }); // "IHDR"
        bytes.AddRange(BitConverter.GetBytes(System.Net.IPAddress.HostToNetworkOrder(width)));
        bytes.AddRange(BitConverter.GetBytes(System.Net.IPAddress.HostToNetworkOrder(height)));
        bytes.AddRange(new byte[] { 8, 2, 0, 0, 0 }); // 8-bit RGB
        bytes.AddRange(new byte[] { 0, 0, 0, 0 }); // fake CRC — identify only needs the header fields
        return bytes.ToArray();
    }

    private static string GetModelCacheOrSkip()
    {
        var path = System.IO.Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "EasyOcrSharp", "models");
        if (!System.IO.Directory.Exists(path))
            throw new SkipException("model cache not provisioned on this machine");
        return path;
    }

    private sealed class SkipException : Exception { public SkipException(string m) : base(m) { } }
}
