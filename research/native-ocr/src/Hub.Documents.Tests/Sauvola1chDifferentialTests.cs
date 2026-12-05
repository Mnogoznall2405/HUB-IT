using Xunit;
using ImagePreprocessing = Hub.Documents.Ocr.ImagePreprocessing;

namespace Hub.Documents.Tests;

/// <summary>
/// Differential tests for the single-channel sauvola path (P2). Invariant: the 1ch
/// output must carry the same values as the triplicated 3ch output — triplication
/// copies zero information, so every-third-byte equality must hold exactly.
/// </summary>
public class Sauvola1chDifferentialTests
{
    private static byte[] RandomBgr(int w, int h, int seed)
    {
        var rng = new Random(seed);
        var px = new byte[w * h * 3];
        rng.NextBytes(px);
        return px;
    }

    private static byte[] PhotoLikeBgr(int w, int h, int seed)
    {
        // smooth gradients + noise — closer to scan content than uniform noise
        var rng = new Random(seed);
        var px = new byte[w * h * 3];
        for (int y = 0; y < h; y++)
        for (int x = 0; x < w; x++)
        {
            int baseV = (x * 255 / Math.Max(1, w - 1) + y * 128 / Math.Max(1, h - 1)) / 2;
            int noise = rng.Next(-30, 30);
            byte v = (byte)Math.Clamp(baseV + noise, 0, 255);
            int i = (y * w + x) * 3;
            px[i] = v; px[i + 1] = (byte)Math.Clamp(v + rng.Next(-8, 8), 0, 255); px[i + 2] = (byte)Math.Clamp(v - rng.Next(-8, 8), 0, 255);
        }
        return px;
    }

    private static void Assert1chMatches3ch(byte[] bgr, int w, int h, int win)
    {
        var triple = ImagePreprocessing.BinarizeSauvola(bgr, w, h, win);
        var single = ImagePreprocessing.BinarizeSauvola1ch(bgr, w, h, win);
        Assert.Equal(w * h, single.Length);
        Assert.Equal(w * h * 3, triple.Length);
        for (int i = 0; i < w * h; i++)
        {
            Assert.Equal(triple[i * 3], single[i]);
            Assert.Equal(triple[i * 3], triple[i * 3 + 1]);
            Assert.Equal(triple[i * 3], triple[i * 3 + 2]);
        }
    }

    [Theory]
    [InlineData(64, 48, 25, 1)]
    [InlineData(33, 17, 15, 2)]
    [InlineData(1, 1, 3, 3)]
    [InlineData(2, 2, 5, 4)]
    [InlineData(97, 3, 51, 5)]
    [InlineData(3, 97, 7, 6)]
    public void RandomImage_1chEqualsTriplicated(int w, int h, int win, int seed)
        => Assert1chMatches3ch(RandomBgr(w, h, seed), w, h, win);

    [Theory]
    [InlineData(64, 48, 25, 11)]
    [InlineData(50, 50, 9, 12)]
    public void PhotoLike_1chEqualsTriplicated(int w, int h, int win, int seed)
        => Assert1chMatches3ch(PhotoLikeBgr(w, h, seed), w, h, win);


    [Theory]
    [InlineData(64, 48, 1.5, 1)]
    [InlineData(33, 47, -2.5, 2)]
    [InlineData(50, 50, 3.0, 3)]
    public void RotateBgr_1chEqualsTriplicated3ch(int w, int h, double angle, int seed)
    {
        var rng = new Random(seed);
        var gray = new byte[w * h];
        rng.NextBytes(gray);
        var triple = new byte[w * h * 3];
        for (int i = 0; i < w * h; i++) { triple[i * 3] = gray[i]; triple[i * 3 + 1] = gray[i]; triple[i * 3 + 2] = gray[i]; }

        var rot1 = InvokeRotateBgr(gray, w, h, angle, 1);
        var rot3 = InvokeRotateBgr(triple, w, h, angle, 3);
        Assert.Equal(w * h, rot1.Length);
        Assert.Equal(w * h * 3, rot3.Length);
        for (int i = 0; i < w * h; i++)
        {
            Assert.Equal(rot3[i * 3], rot1[i]);
            Assert.Equal(rot3[i * 3], rot3[i * 3 + 1]);
            Assert.Equal(rot3[i * 3], rot3[i * 3 + 2]);
        }
    }

    private static byte[] InvokeRotateBgr(byte[] src, int w, int h, double angle, int ch)
    {
        var m = typeof(Hub.Documents.Ocr.LiteOcrEngine).GetMethod(
            "RotateBgr", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static);
        Assert.NotNull(m);
        return (byte[])m.Invoke(null, new object?[] { src, w, h, angle, null, ch })!;
    }

    [Fact]
    public void OutputIsBinary()
    {
        var single = ImagePreprocessing.BinarizeSauvola1ch(PhotoLikeBgr(40, 40, 21), 40, 40);
        foreach (var v in single)
            Assert.True(v == 0 || v == 255);
    }
}
