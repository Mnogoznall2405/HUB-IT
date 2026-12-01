using Hub.Documents.Ocr;
using Xunit;

namespace Hub.Documents.Tests;

// inverse coordinate mapping: output space -> original image space through
// deskew rotation + orientation rotation. Pure geometry, no models needed.
public class TransformTests
{
    [Fact]
    public void NoTransform_IsIdentity()
    {
        var t = new OcrPageTransform { OrientationDegrees = 0, SkewDegrees = 0, WidthPx = 100, HeightPx = 200 };
        var (x, y) = t.InverseMap(42, 77);
        Assert.Equal(42, x, 3);
        Assert.Equal(77, y, 3);
    }

    [Fact]
    public void Rotate180_FlipsBothAxes()
    {
        var t = new OcrPageTransform { OrientationDegrees = 180, SkewDegrees = 0, WidthPx = 100, HeightPx = 200 };
        // rotated(x,y) = orig(W-1-x, H-1-y); inverse: orig.x = (W-1)-x_rot
        var (x, y) = t.InverseMap(10, 20);
        Assert.Equal(99 - 10, x, 3);
        Assert.Equal(199 - 20, y, 3);
    }

    [Fact]
    public void Rotate90_MatchesForwardRotation()
    {
        // GDI+ Rotate90FlipNone rotates 90 CW: forward mapping orig(x,y) -> rot(H-1-y, x).
        // A point at original (5, 3) in a 100x200 image (W=100,H=200 before rotation)
        // lands at rotated (200-1-3, 5) = (196, 5). Inverse must recover (5, 3).
        // After rotation the processed image is 200 wide x 100 tall.
        var t = new OcrPageTransform { OrientationDegrees = 90, SkewDegrees = 0, WidthPx = 200, HeightPx = 100 };
        var (x, y) = t.InverseMap(196, 5);
        Assert.Equal(5, x, 3);
        Assert.Equal(3, y, 3);
    }

    [Fact]
    public void Rotate270_MatchesForwardRotation()
    {
        // 270 CW forward: orig(x,y) -> rot(y, W-1-x). Original (5,3) in 100x200 ->
        // rotated (3, 100-1-5) = (3, 94). Inverse must recover (5, 3).
        var t = new OcrPageTransform { OrientationDegrees = 270, SkewDegrees = 0, WidthPx = 200, HeightPx = 100 };
        var (x, y) = t.InverseMap(3, 94);
        Assert.Equal(5, x, 3);
        Assert.Equal(3, y, 3);
    }

    [Fact]
    public void SkewOnly_IsInverseOfForwardRotation()
    {
        // forward rotation by angle a around center; inverse must map back
        var t = new OcrPageTransform { OrientationDegrees = 0, SkewDegrees = 5.0, WidthPx = 400, HeightPx = 300 };
        // rotate original point (100, 80) forward by +skew around center, then inverse-map
        double cx = 200, cy = 150;
        double rad = 5.0 * Math.PI / 180.0;
        double dx = 100 - cx, dy = 80 - cy;
        // forward image rotation by angle a: x' = cx + dx cos - dy sin; y' = cy + dx sin + dy cos
        double fx = cx + dx * Math.Cos(rad) - dy * Math.Sin(rad);
        double fy = cy + dx * Math.Sin(rad) + dy * Math.Cos(rad);
        var (x, y) = t.InverseMap(fx, fy);
        Assert.Equal(100, x, 1);
        Assert.Equal(80, y, 1);
    }
}
