using EasyImageSharp;

namespace Hub.Documents.Structure;

/// <summary>
/// Model-independent validation of image inputs: header probing, format rejection and the
/// pre-decode pixel budget. Isolated from DocumentStructureAnalyzer deliberately — these
/// checks must be verifiable without any model cache, native runtime or user directory,
/// because they are the first line of defense against hostile oversized inputs and their
/// failure modes (garbage bytes, truncated headers, oversized dimensions) are cheaply
/// reachable only through crafted inputs in unit tests.
/// </summary>
public static class ImageInputValidator
{
    // justified limit (V5.1 P0.11): Rgb24 = 3 B/px decoded; analyzer holds original +
    // analysis-scale copy concurrently. 600dpi A4 = 34.8 MP worst legitimate case; 40 MP
    // costs ~120 MB decode and fits the accurate memory budget — beyond that is poster
    // scans (out of scope) or memory attacks
    public const long HardMaxPixels = 40_000_000;

    /// <summary>Probes the header, rejects unreadable/oversized inputs, returns dimensions.</summary>
    public static (int Width, int Height) ValidateHeader(byte[] imageBytes)
    {
        ImageInfo? info;
        try
        {
            info = Image.Identify(imageBytes);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            throw new InvalidDataException("unreadable or unsupported image format", ex);
        }
        return EnforceBudget(info);
    }

    /// <summary>Path variant — probes the header without decoding pixel data.</summary>
    public static (int Width, int Height) ValidateHeader(string imagePath)
    {
        ImageInfo? info;
        try
        {
            info = Image.Identify(imagePath);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            throw new InvalidDataException("unreadable or unsupported image format", ex);
        }
        return EnforceBudget(info);
    }

    private static (int, int) EnforceBudget(ImageInfo? info)
    {
        if (info == null)
            throw new InvalidDataException("unreadable or unsupported image format");
        if ((long)info.Width * info.Height > HardMaxPixels)
            throw new InvalidDataException($"image {info.Width}x{info.Height} exceeds the {HardMaxPixels / 1_000_000} MP safety limit");
        return (info.Width, info.Height);
    }
}
