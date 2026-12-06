using TesseractOCR;
using TesseractOCR.Enums;

namespace Hub.Documents.Ocr.Tesseract;

/// <summary>Page segmentation modes relevant to the document pipeline (subset of tesseract PSM).</summary>
public enum TesseractPsm
{
    /// <summary>PSM 3 — fully automatic page segmentation, no OSD. Full pages.</summary>
    Auto = 3,
    /// <summary>PSM 4 — single column of text in variable sizes.</summary>
    SingleColumn = 4,
    /// <summary>PSM 6 — single uniform block of text. Dense table regions.</summary>
    SingleBlock = 6,
    /// <summary>PSM 7 — treat the image as a single text line. Cells and identifiers.</summary>
    SingleLine = 7,
    /// <summary>PSM 8 — treat the image as a single word.</summary>
    SingleWord = 8,
    /// <summary>PSM 11 — sparse text, no line ordering assumed.</summary>
    SparseText = 11,
    /// <summary>PSM 13 — raw line, no layout analysis. Fallback for degenerate crops.</summary>
    RawLine = 13
}

public sealed record TesseractWord(string Text, int X, int Y, int Width, int Height, double Confidence);

public sealed record TesseractRecognition(
    string Text,
    double MeanConfidence,
    IReadOnlyList<TesseractWord> Words);

/// <summary>
/// Reusable in-process Tesseract backend. Native API via the TesseractOCR wrapper — no process
/// spawn per recognition (CLI would cost 30-100 ms startup per cell). The underlying tesseract
/// engine is Apache-2.0; traineddata files are provisioned offline (tessdata_fast/tessdata_best).
/// Engine instances are NOT thread-safe — this backend serializes access per instance; create one
/// backend per worker thread when parallelism is needed.
/// </summary>
public sealed class TesseractOcrBackend : IDisposable
{
    private readonly Engine _engine;
    private readonly object _gate = new();
    private bool _disposed;

    /// <param name="tessdataDir">directory containing traineddata files (pre-provisioned offline)</param>
    /// <param name="langs">e.g. "rus+eng"</param>
    public TesseractOcrBackend(string tessdataDir, string langs = "rus+eng")
    {
        if (!Directory.Exists(tessdataDir))
            throw new DirectoryNotFoundException($"tessdata missing: {tessdataDir} — pre-provision offline");
        _engine = new Engine(tessdataDir, langs, EngineMode.Default);
    }

    /// <summary>Recognizes a PNG-encoded image with the given segmentation mode.</summary>
    public TesseractRecognition RecognizePng(byte[] png, TesseractPsm psm)
    {
        using var pix = TesseractOCR.Pix.Image.LoadFromMemory(png);
        return Recognize(pix, psm);
    }

    /// <summary>Recognizes an image file with the given segmentation mode.</summary>
    public TesseractRecognition RecognizeFile(string path, TesseractPsm psm)
    {
        using var pix = TesseractOCR.Pix.Image.LoadFromFile(path);
        return Recognize(pix, psm);
    }

    private TesseractRecognition Recognize(TesseractOCR.Pix.Image pix, TesseractPsm psm)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        lock (_gate)
        {
            using var page = _engine.Process(pix, (PageSegMode)(int)psm);
            var words = new List<TesseractWord>();
            var tsv = page.TsvText ?? "";
            foreach (var row in tsv.Split('\n'))
            {
                var cols = row.Split('\t');
                if (cols.Length == 12 && cols[0] == "5" && !string.IsNullOrWhiteSpace(cols[11]))
                {
                    words.Add(new TesseractWord(
                        cols[11].Trim(),
                        int.Parse(cols[6]),
                        int.Parse(cols[7]),
                        int.Parse(cols[8]),
                        int.Parse(cols[9]),
                        double.Parse(cols[10], System.Globalization.CultureInfo.InvariantCulture) / 100.0));
                }
            }
            return new TesseractRecognition(
                page.Text?.Trim() ?? "",
                page.MeanConfidence,
                words);
        }
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        lock (_gate)
        {
            _engine.Dispose();
        }
    }
}
