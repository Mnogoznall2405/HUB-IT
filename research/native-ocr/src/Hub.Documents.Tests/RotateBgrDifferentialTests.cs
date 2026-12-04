using System.Drawing;
using System.Drawing.Imaging;
using Xunit;

namespace Hub.Documents.Tests;

/// <summary>
/// Differential tests for the byte[] quarter-turn rotations (P1 low-copy): the memory
/// permutations must reproduce GDI RotateFlip pixel-for-pixel, otherwise orientation
/// probing in the byte[] pipeline silently diverges from the validated bitmap path.
/// E2E cannot catch this reliably: rotation defects only show on the rare pages that
/// trigger probing, and a partially-correct permutation still yields plausible text.
/// </summary>
public class RotateBgrDifferentialTests
{
    private static byte[] Extract24bpp(Bitmap bmp)
    {
        var rect = new Rectangle(0, 0, bmp.Width, bmp.Height);
        var data = bmp.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
        try
        {
            var pixels = new byte[bmp.Width * bmp.Height * 3];
            int stride = data.Stride;
            int rowBytes = bmp.Width * 3;
            for (int y = 0; y < bmp.Height; y++)
                System.Runtime.InteropServices.Marshal.Copy(data.Scan0 + y * stride, pixels, y * rowBytes, rowBytes);
            return pixels;
        }
        finally { bmp.UnlockBits(data); }
    }

    private static (Bitmap bmp, byte[] bgr) RandomBitmap(int w, int h, int seed)
    {
        var rng = new Random(seed);
        var bmp = new Bitmap(w, h, PixelFormat.Format24bppRgb);
        var rect = new Rectangle(0, 0, w, h);
        var data = bmp.LockBits(rect, ImageLockMode.WriteOnly, PixelFormat.Format24bppRgb);
        try
        {
            var noise = new byte[w * h * 3];
            rng.NextBytes(noise);
            int stride = data.Stride;
            for (int y = 0; y < h; y++)
                System.Runtime.InteropServices.Marshal.Copy(noise, y * w * 3, data.Scan0 + y * stride, w * 3);
        }
        finally { bmp.UnlockBits(data); }
        return (bmp, Extract24bpp(bmp));
    }

    private static byte[] RotateManaged(byte[] src, int w, int h, RotateFlipType rotation)
    {
        int outW = rotation == RotateFlipType.Rotate180FlipNone ? w : h;
        int outH = rotation == RotateFlipType.Rotate180FlipNone ? h : w;
        var dst = new byte[outW * outH * 3];
        if (rotation == RotateFlipType.Rotate90FlipNone)
            Hub.Documents.Ocr.ImagePreprocessing.RotateBgr90(src, w, h, dst);
        else if (rotation == RotateFlipType.Rotate180FlipNone)
            Hub.Documents.Ocr.ImagePreprocessing.RotateBgr180(src, w, h, dst);
        else
            Hub.Documents.Ocr.ImagePreprocessing.RotateBgr270(src, w, h, dst);
        return dst;
    }

    [Theory]
    [InlineData(RotateFlipType.Rotate90FlipNone)]
    [InlineData(RotateFlipType.Rotate180FlipNone)]
    [InlineData(RotateFlipType.Rotate270FlipNone)]
    public void ByteRotationMatchesGdiRotateFlip(RotateFlipType rotation)
    {
        foreach (var (w, h) in new[] { (7, 5), (16, 16), (31, 17) })
        {
            var (bmp, srcBgr) = RandomBitmap(w, h, 42 + w + h);
            using (bmp)
            {
                using var rotated = (Bitmap)bmp.Clone();
                rotated.RotateFlip(rotation);
                var expected = Extract24bpp(rotated);
                var actual = RotateManaged(srcBgr, w, h, rotation);
                Assert.Equal(expected.Length, actual.Length);
                Assert.Equal(expected, actual);
            }
        }
    }
}
