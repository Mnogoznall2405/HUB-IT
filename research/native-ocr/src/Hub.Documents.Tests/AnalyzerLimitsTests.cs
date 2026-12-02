using Hub.Documents.Structure;
using Xunit;

namespace Hub.Documents.Tests;

/// <summary>
/// Regression tests for the image-input boundary: pre-decode pixel budget enforcement and
/// corrupt-input rejection. These tests target ImageInputValidator directly — no model
/// cache, no user directories, no ONNX runtime — because the boundary they verify is
/// model-independent by design, and CI must exercise it on a clean machine. E2E would miss
/// these cases because genuine oversize images cost gigabytes of decode memory to trigger;
/// the failure boundary is only cheaply reachable through crafted headers.
/// </summary>
public class AnalyzerLimitsTests
{
    [Fact]
    public void OversizeDeclaredDimensionsRejectedBeforeDecode()
    {
        // minimal valid PNG signature + IHDR with 9000x9000 (=81 MP > 40 MP budget)
        var png = CraftPngHeader(9000, 9000);
        var ex = Assert.Throws<InvalidDataException>(() => ImageInputValidator.ValidateHeader(png));
        Assert.Contains("MP safety limit", ex.Message);
    }

    [Fact]
    public void LegitimateDimensionsPassTheBudget()
    {
        // 600dpi A4 worst case: 4961x7016 = 34.8 MP — must stay below the 40 MP budget
        var png = CraftPngHeader(4961, 7016);
        var (w, h) = ImageInputValidator.ValidateHeader(png);
        Assert.Equal(4961, w);
        Assert.Equal(7016, h);
    }

    [Fact]
    public void CorruptBytesRejectedAsInvalidData()
    {
        Assert.Throws<InvalidDataException>(() => ImageInputValidator.ValidateHeader(new byte[] { 1, 2, 3, 4 }));
    }

    [Fact]
    public void EmptyInputRejectedAsInvalidData()
    {
        Assert.Throws<InvalidDataException>(() => ImageInputValidator.ValidateHeader(Array.Empty<byte>()));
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
}
