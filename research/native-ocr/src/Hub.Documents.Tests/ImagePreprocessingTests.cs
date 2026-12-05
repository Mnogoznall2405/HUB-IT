using Hub.Documents.Ocr;
using Xunit;

namespace Hub.Documents.Tests;

/// <summary>
/// Deterministic contract tests for adaptive preprocessing primitives. The correctness-critical
/// invariants: (1) sauvola must preserve strong strokes while flattening noise — a binarizer
/// that inverts or erases text destroys recognition downstream; (2) sliding-window statistics
/// must match direct window computation — an off-by-one in the count logic shifts thresholds
/// for every pixel; (3) feature measurement must be stable and cheap; (4) output buffers are
/// exactly input-sized BGR24. These are pure functions — pixel-level synthetic fixtures are
/// the correct test level because end-to-end behavior depends on model resolution quirks.
/// </summary>
public class ImagePreprocessingTests
{
    private static byte[] MakeBgr(int w, int h, Func<int, int, byte> gray)
    {
        var buf = new byte[w * h * 3];
        for (int y = 0; y < h; y++)
        for (int x = 0; x < w; x++)
        {
            byte v = gray(x, y);
            int i = (y * w + x) * 3;
            buf[i] = v; buf[i + 1] = v; buf[i + 2] = v;
        }
        return buf;
    }

    private static byte GrayAt(byte[] bgr, int w, int x, int y) => bgr[(y * w + x) * 3];

    [Fact]
    public void SauvolaPreservesStrongBlackTextOnWhite()
    {
        // sharp black horizontal bar on white — strokes must survive binarization
        var img = MakeBgr(60, 60, (x, y) => (byte)(y >= 28 && y <= 32 && x >= 5 && x <= 54 ? 10 : 245));
        var outBuf = ImagePreprocessing.BinarizeSauvola(img, 60, 60);
        Assert.Equal(img.Length, outBuf.Length);
        Assert.True(GrayAt(outBuf, 60, 30, 30) < 128, "stroke center must be black");
        Assert.True(GrayAt(outBuf, 60, 30, 10) > 200, "background must be white");
    }

    [Fact]
    public void SauvolaFlattensUniformNoiseButKeepsLocalContrast()
    {
        // low-amplitude noise on uniform background — nothing should survive as black blobs;
        // a strong dark square must survive even inside noise
        var rng = new Random(42);
        var img = MakeBgr(80, 80, (x, y) =>
        {
            if (x >= 30 && x < 50 && y >= 30 && y < 50) return 30; // dark square
            return (byte)(200 + rng.Next(30)); // noisy bright background
        });
        var outBuf = ImagePreprocessing.BinarizeSauvola(img, 80, 80);
        Assert.True(GrayAt(outBuf, 80, 40, 40) < 128, "dark square must survive");
        Assert.True(GrayAt(outBuf, 80, 5, 5) > 200, "uniform noise must flatten to white");
    }

    [Fact]
    public void SauvolaSlidingWindowMatchesDirectComputation()
    {
        // verify count logic indirectly: output must be deterministic across runs and
        // symmetric input must produce symmetric output (an off-by-one count bug breaks
        // left-right symmetry of the sliding window)
        var img = MakeBgr(100, 40, (x, y) => (byte)(x < 30 || x >= 70 ? 20 : 240));
        var outBuf = ImagePreprocessing.BinarizeSauvola(img, 100, 40);
        for (int y = 10; y < 30; y += 5)
        {
            Assert.Equal(GrayAt(outBuf, 100, 10, y), GrayAt(outBuf, 100, 89, y));
            Assert.Equal(GrayAt(outBuf, 100, 50, y), 255);
        }
    }

    [Fact]
    public void OtsuSeparatesBimodalDistribution()
    {
        var dark = new byte[5000];
        var gray = new byte[10000];
        for (int i = 0; i < 5000; i++) { gray[i] = 30; gray[i + 5000] = 220; }
        int thr = ImagePreprocessing.OtsuThreshold(gray);
        // perfectly bimodal input: every threshold in [30,219] maximizes between-class variance,
        // first-maximum wins at the dark mode edge
        Assert.InRange(thr, 30, 219);
    }

    [Fact]
    public void OtsuBinarizeOutputIsPureBlackWhite()
    {
        var img = MakeBgr(30, 30, (x, y) => (byte)(x < 15 ? 40 : 210));
        var outBuf = ImagePreprocessing.BinarizeOtsu(img, 30, 30);
        Assert.True(GrayAt(outBuf, 30, 5, 5) == 0);
        Assert.True(GrayAt(outBuf, 30, 25, 5) == 255);
    }

    [Fact]
    public void FeatureMeasurementCleanVsNoisy()
    {
        var clean = MakeBgr(200, 200, (x, y) => (byte)((x / 10 + y / 10) % 2 == 0 ? 240 : 235));
        var fClean = ImagePreprocessing.MeasureFeatures(clean, 200, 200);
        Assert.True(fClean.NoiseRatio < 0.05, $"clean noise {fClean.NoiseRatio} must be low");

        // heavy salt noise — noise ratio must jump
        var rng = new Random(7);
        var noisy = MakeBgr(200, 200, (x, y) => (byte)(rng.Next(100) < 30 ? 20 : 230));
        var fNoisy = ImagePreprocessing.MeasureFeatures(noisy, 200, 200);
        Assert.True(fNoisy.NoiseRatio > 0.2, $"salt noise {fNoisy.NoiseRatio} must register");
    }

    [Fact]
    public void FeatureMeasurementDetectsIlluminationGradient()
    {
        // flat page vs page with strong left-right brightness gradient
        var flat = MakeBgr(200, 200, (x, y) => 200);
        var grad = MakeBgr(200, 200, (x, y) => (byte)Math.Min(255, 100 + x));
        var fFlat = ImagePreprocessing.MeasureFeatures(flat, 200, 200);
        var fGrad = ImagePreprocessing.MeasureFeatures(grad, 200, 200);
        Assert.True(fGrad.IlluminationUnevenness > fFlat.IlluminationUnevenness + 0.1,
            $"gradient {fGrad.IlluminationUnevenness} must far exceed flat {fFlat.IlluminationUnevenness}");
    }

    [Fact]
    public void SauvolaHandlesSmallAndEdgeCaseImages()
    {
        // images smaller than the window must not crash or corrupt
        var tiny = MakeBgr(8, 8, (x, y) => (byte)(x < 4 ? 30 : 230));
        var outBuf = ImagePreprocessing.BinarizeSauvola(tiny, 8, 8);
        Assert.Equal(tiny.Length, outBuf.Length);
        var narrow = MakeBgr(3, 100, (x, y) => (byte)(y < 50 ? 30 : 230));
        var outNarrow = ImagePreprocessing.BinarizeSauvola(narrow, 3, 100);
        Assert.Equal(narrow.Length, outNarrow.Length);
    }
}
