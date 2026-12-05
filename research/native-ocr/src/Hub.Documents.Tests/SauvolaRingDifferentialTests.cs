using Xunit;

namespace Hub.Documents.Tests;

/// <summary>
/// Differential tests for the ring-buffer Sauvola (P2): the production implementation
/// must be pixel-identical to a naive full-plane reference across random images, edge
/// dimensions and window sizes. Ring addressing is exactly the kind of logic where
/// off-by-one row slot reuse corrupts edge rows silently — these cases pin it down.
/// E2E cannot cover this: OCR output is robust to isolated pixel flips, so a ring bug
/// would pass every corpus test while silently shifting binarization boundaries.
/// </summary>
public class SauvolaRingDifferentialTests
{
    // naive full-plane reference: the pre-ring algorithm, copied verbatim in structure —
    // full gray plane, same accumulation order, same decision comparisons.
    private static byte[] ReferenceSauvola(byte[] bgr, int w, int h, int win, double k, double r)
    {
        int n = w * h;
        var gray = new float[n];
        for (int i = 0; i < n; i++)
        {
            int si = i * 3;
            gray[i] = (bgr[si] * 114 + bgr[si + 1] * 587 + bgr[si + 2] * 299) / 1000.0f;
        }
        int hw = win / 2;
        var colSum = new double[w];
        var colSum2 = new double[w];
        var outBuf = new byte[bgr.Length];

        void AddRow(int ry, double sign)
        {
            int rowBase = ry * w;
            for (int x = 0; x < w; x++)
            {
                double v = gray[rowBase + x];
                colSum[x] += sign * v;
                colSum2[x] += sign * v * v;
            }
        }
        for (int ry = 0; ry <= Math.Min(hw, h - 1); ry++) AddRow(ry, 1.0);
        int rowsInWindow = Math.Min(hw, h - 1) + 1;

        for (int y = 0; y < h; y++)
        {
            double winSum = 0, winSum2 = 0;
            int colsInWindow = 0;
            for (int x = 0; x <= Math.Min(hw, w - 1); x++)
            {
                winSum += colSum[x];
                winSum2 += colSum2[x];
                colsInWindow++;
            }
            for (int x = 0; x < w; x++)
            {
                double count = rowsInWindow * (double)colsInWindow;
                double mean = winSum / count;
                double variance = winSum2 / count - mean * mean;
                double std = Math.Sqrt(Math.Max(0, variance));
                double thr = mean * (1 + k * (std / r - 1));
                byte v = gray[y * w + x] > thr ? (byte)255 : (byte)0;
                int di = (y * w + x) * 3;
                outBuf[di] = v;
                outBuf[di + 1] = v;
                outBuf[di + 2] = v;
                int xOut = x - hw;
                int xIn = x + hw + 1;
                if (xIn < w)
                {
                    winSum += colSum[xIn];
                    winSum2 += colSum2[xIn];
                    if (xOut >= 0)
                    {
                        winSum -= colSum[xOut];
                        winSum2 -= colSum2[xOut];
                    }
                    else colsInWindow++;
                }
                else if (xOut >= 0)
                {
                    winSum -= colSum[xOut];
                    winSum2 -= colSum2[xOut];
                    colsInWindow--;
                }
            }
            int yOut = y - hw;
            int yIn = y + hw + 1;
            if (yIn < h)
            {
                AddRow(yIn, 1.0);
                if (yOut >= 0)
                {
                    AddRow(yOut, -1.0);
                }
                else rowsInWindow++;
            }
            else if (yOut >= 0)
            {
                AddRow(yOut, -1.0);
                rowsInWindow--;
            }
        }
        return outBuf;
    }

    private static byte[] RandomBgr(int w, int h, int seed)
    {
        var rng = new Random(seed);
        var buf = new byte[w * h * 3];
        rng.NextBytes(buf);
        return buf;
    }

    public static IEnumerable<object[]> Cases()
    {
        // random noise images: worst-case for window statistics divergence
        yield return new object[] { 37, 29, 25, 11 };
        yield return new object[] { 64, 64, 25, 22 };
        yield return new object[] { 100, 53, 25, 33 };
        // edge dimensions: image smaller than the window in one or both axes
        yield return new object[] { 5, 5, 25, 44 };
        yield return new object[] { 3, 40, 25, 55 };
        yield return new object[] { 40, 3, 25, 66 };
        yield return new object[] { 1, 1, 25, 77 };
        // small and large window sizes exercise ring slot counts
        yield return new object[] { 50, 50, 3, 88 };
        yield return new object[] { 50, 50, 5, 99 };
        yield return new object[] { 50, 50, 51, 111 };
        // window larger than the image entirely
        yield return new object[] { 10, 10, 25, 122 };
    }

    [Theory]
    [MemberData(nameof(Cases))]
    public void RingMatchesNaiveReference(int w, int h, int win, int seed)
    {
        var bgr = RandomBgr(w, h, seed);
        var expected = ReferenceSauvola(bgr, w, h, win, 0.2, 128.0);
        var actual = Hub.Documents.Ocr.ImagePreprocessing.BinarizeSauvola(bgr, w, h, win, 0.2, 128.0);
        Assert.Equal(expected.Length, actual.Length);
        // report the first divergence precisely — pixel index, row and column
        for (int i = 0; i < expected.Length; i += 3)
        {
            if (expected[i] != actual[i])
            {
                int px = i / 3;
                Assert.True(false, $"divergence at pixel {px} (x={px % w}, y={px / w}): ref {expected[i]} vs ring {actual[i]}");
            }
        }
    }

    [Fact]
    public void StructuredGradientMatchesReference()
    {
        // smooth illumination gradient with sharp dark strokes — the case sauvola exists for
        int w = 90, h = 70;
        var bgr = new byte[w * h * 3];
        for (int y = 0; y < h; y++)
        for (int x = 0; x < w; x++)
        {
            byte lum = (byte)(120 + 100 * x / w + 30 * y / h);
            if ((x / 7 + y / 5) % 3 == 0) lum = 30; // strokes
            int si = (y * w + x) * 3;
            bgr[si] = (byte)(lum * 0.9);
            bgr[si + 1] = lum;
            bgr[si + 2] = (byte)Math.Min(255, lum * 1.1);
        }
        var expected = ReferenceSauvola(bgr, w, h, 25, 0.2, 128.0);
        var actual = Hub.Documents.Ocr.ImagePreprocessing.BinarizeSauvola(bgr, w, h, 25, 0.2, 128.0);
        Assert.Equal(expected, actual);
    }

    [Fact]
    public void RepeatedCallsDoNotLeakRingState()
    {
        // pooled ring memory must never carry state between calls — back-to-back
        // invocations with different content must each match the reference exactly
        var a = RandomBgr(41, 31, 7);
        var b = RandomBgr(41, 31, 8);
        var ra = ReferenceSauvola(a, 41, 31, 25, 0.2, 128.0);
        var rb = ReferenceSauvola(b, 41, 31, 25, 0.2, 128.0);
        Assert.Equal(ra, Hub.Documents.Ocr.ImagePreprocessing.BinarizeSauvola(a, 41, 31));
        Assert.Equal(rb, Hub.Documents.Ocr.ImagePreprocessing.BinarizeSauvola(b, 41, 31));
    }
}
