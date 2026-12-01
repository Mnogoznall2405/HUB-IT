using EasyImageSharp;
using EasyImageSharp.PixelFormats;
using EasyImageSharp.Processing;
using EasyOcrSharp.Models;
using EasyOcrSharp.Services;
using EasyOcrSharp.Structure;

namespace Hub.Documents.Structure;

/// <summary>
/// Hub integration of the vendored EasyOcrSharp PP-StructureV3 pipeline: layout detection,
/// SLANet table structure, reading order — with Hub post-correction (homoglyph normalization)
/// applied to cell text. Offline-only: the model cache must be pre-provisioned; runtime
/// downloads are disabled. Structure analysis is expensive (~15-20 s/page on CPU) and must
/// only run under the Structure/Accurate processing profiles, never unconditionally.
/// </summary>
public sealed class DocumentStructureAnalyzer : IDisposable
{
    private readonly EasyOcrService _service;

    public DocumentStructureAnalyzer(string modelCachePath)
    {
        if (!Directory.Exists(modelCachePath))
            throw new DirectoryNotFoundException($"structure model cache missing: {modelCachePath} — pre-provision offline");
        _service = new EasyOcrService(new EasyOcrServiceOptions
        {
            ModelCachePath = modelCachePath,
            Download = new ModelDownloadOptions { Offline = true }
        });
    }

    /// <summary>
    /// Longest-side cap in pixels applied to input before analysis. Evidence (26-page table corpus):
    /// uncapped peak 6.2 GB / cell exact 0.875; cap 2500 → 3.5 GB / 0.873; cap 1650 → 2.3 GB / 0.914
    /// (models are trained on typical scan resolutions — moderate downscale both saves memory and
    /// removes high-dpi fragmentation noise); cap 1250 loses quality (0.822). Default 1650.
    /// Output coordinates are always rescaled back to the original page pixel system.
    /// </summary>
    public int MaxAnalysisSide { get; init; } = 1650;

    /// <summary>
    /// Optional cell re-recognition engine (Hub LiteONNX, Tesseract, …) invoked per-cell through
    /// <see cref="CellRecognitionCallback"/>. Null disables cell-level re-recognition entirely.
    /// </summary>
    public Func<byte[], CellRecognitionResult>? CellRecognizer { get; init; }

    /// <summary>
    /// Adaptive trigger deciding whether a cell is re-recognized at all (mandate: never run engines
    /// on every cell unconditionally). Default triggers on error signatures: empty text with significant
    /// bounds area, residual shape-substitution characters, or mixed-script residue after correction.
    /// </summary>
    public Func<TableCell, bool> CellReRecognitionTrigger { get; init; } = DefaultTrigger;

    private static bool DefaultTrigger(TableCell cell)
    {
        var t = cell.CorrectedText;
        if (t.Length == 0)
            return true; // empty cell — possibly missed text
        // residual digit-shape glyphs or mixed-script fragments signal uncertain recognition
        foreach (var c in t)
        {
            if (c is 'т' or 'ω' or '∞' or 'б')
                return true;
        }
        return false;
    }

    /// <summary>Analyzes one page image and returns the corrected structured document.</summary>
    public async Task<StructuredPage> AnalyzeAsync(string imagePath, CancellationToken cancellationToken = default)
    {
        var options = new DocumentAnalysisOptions
        {
            Languages = new List<string> { "ru", "en" },
            RecognizeFormulas = false,
            RecognizeSeals = false
        };

        using var image = Image.Load<Rgb24>(imagePath);
        var originalWidth = image.Width;
        var originalHeight = image.Height;
        var longest = Math.Max(image.Width, image.Height);
        var scale = longest > MaxAnalysisSide ? (double)MaxAnalysisSide / longest : 1.0;

        // the analysis-scale bitmap is kept alive through cell processing: CellBounds are expressed
        // in its pixel space, so cell crops are taken from it directly
        using var analysisBitmap = scale < 1.0
            ? image.Clone(ctx => ctx.Resize(new ResizeOptions
            {
                Size = new Size((int)Math.Round(image.Width * scale), (int)Math.Round(image.Height * scale)),
                Mode = ResizeMode.Stretch,
                Sampler = KnownResamplers.Bicubic
            }))
            : image.Clone(ctx => ctx.Resize(new ResizeOptions
            {
                Size = new Size(image.Width, image.Height),
                Mode = ResizeMode.Stretch,
                Sampler = KnownResamplers.Bicubic
            }));

        StructureResult result;
        using (var ms = new MemoryStream())
        {
            analysisBitmap.SaveAsPng(ms);
            ms.Position = 0;
            result = await _service.AnalyzeDocumentAsync(ms, options, cancellationToken);
        }

        var invScale = 1.0 / scale;
        var blocks = new List<StructuredBlock>();
        foreach (var b in result.Blocks)
        {
            var block = new StructuredBlock
            {
                Type = b.Type.ToString(),
                Order = b.Order,
                X = b.Bounds.MinX * invScale,
                Y = b.Bounds.MinY * invScale,
                Width = (b.Bounds.MaxX - b.Bounds.MinX) * invScale,
                Height = (b.Bounds.MaxY - b.Bounds.MinY) * invScale,
                RawText = b.Text ?? "",
                Confidence = b.Score
            };
            if (b.Type == StructureBlockType.Table && !string.IsNullOrEmpty(b.TableHtml))
            {
                block.TableHtml = b.TableHtml;
                var rows = TableHtmlMatrix.Parse(b.TableHtml);
                block.TableRows = rows;
                var homoglyphCorrected = rows.Select(r => r.Select(HomoglyphCorrector.NormalizeMixedScript).ToList()).ToList();
                block.CorrectedTableRows = NumericCellCorrector.CorrectNumericColumns(homoglyphCorrected);
                block.Cells = CellProvenance.Build(rows, homoglyphCorrected, block.CorrectedTableRows);

                if (CellRecognizer != null && b.CellBounds is { Count: > 0 } cellBounds && rows.Count > 0)
                {
                    ProcessCellRecognition(analysisBitmap, cellBounds, rows, block.Cells!, block.CorrectedTableRows);
                }
            }
            block.CorrectedText = HomoglyphCorrector.NormalizeMixedScript(block.RawText);
            blocks.Add(block);
        }
        return new StructuredPage
        {
            SourceWidth = originalWidth,
            SourceHeight = originalHeight,
            AnalysisScale = scale,
            Blocks = blocks,
            Engine = "easyocrsharp-ppstructurev3-slanetplus-net8"
        };
    }

    /// <summary>
    /// Cell-level re-recognition pass. CellBounds are in analysis-bitmap pixel space and row-major
    /// ordered (verified empirically: count equals rows×cols, y-non-decreasing runs per row).
    /// Only cells passing the adaptive trigger are re-recognized; candidates are applied by
    /// selection rules and always recorded as alternatives with engine provenance.
    /// </summary>
    private void ProcessCellRecognition(
        Image<Rgb24> analysisBitmap,
        IReadOnlyList<OcrBoundingBox> cellBounds,
        List<List<string>> rows,
        List<TableCell> cells,
        List<List<string>> correctedRows)
    {
        var expected = rows.Sum(r => r.Count);
        if (cellBounds.Count != expected)
            return; // colspan/rowspan or irregular structure — row-major mapping unsafe, skip

        var width = analysisBitmap.Width;
        var height = analysisBitmap.Height;
        var idx = 0;
        foreach (var cell in cells)
        {
            var bounds = cellBounds[idx++];
            if (!CellReRecognitionTrigger(cell))
                continue;

            var x = Math.Max(0, (int)bounds.MinX - 2);
            var y = Math.Max(0, (int)bounds.MinY - 2);
            var x2 = Math.Min(width, (int)Math.Ceiling(bounds.MaxX) + 2);
            var y2 = Math.Min(height, (int)Math.Ceiling(bounds.MaxY) + 2);
            if (x2 - x < 4 || y2 - y < 4)
                continue;

            byte[] png;
            using (var crop = analysisBitmap.Clone(ctx => ctx.Crop(new Rectangle(x, y, x2 - x, y2 - y))))
            using (var ms = new MemoryStream())
            {
                crop.SaveAsPng(ms);
                png = ms.ToArray();
            }

            CellRecognitionResult alt;
            try
            {
                alt = CellRecognizer!(png);
            }
            catch
            {
                continue; // engine failure on one cell must never fail the page
            }

            cell.AltText = alt.Text;
            cell.AltEngine = alt.Engine;
            cell.AltConfidence = alt.Confidence;
            cell.Alternatives = alt.Text.Length > 0 && alt.Text != cell.CorrectedText
                ? new[] { alt.Text }
                : Array.Empty<string>();

            if (alt.Text.Length == 0)
                continue;

            // selection rules (conservative, evidence-oriented):
            // 1. empty upstream cell + nonempty candidate -> fill the gap
            // 2. numeric-context column: candidate wins when it parses fully numeric and upstream does not
            // otherwise upstream text stays and the candidate is recorded only as an alternative
            var upstreamEmpty = cell.CorrectedText.Length == 0;
            var altNumeric = NumericCellCorrector.IsNumericCell(alt.Text);
            var upstreamNumeric = NumericCellCorrector.IsNumericCell(cell.CorrectedText);
            var isNumericColumn = cell.CorrectionReason?.Contains("numeric") == true || (upstreamNumeric && altNumeric);

            var apply = upstreamEmpty || (isNumericColumn && altNumeric && !upstreamNumeric);
            if (apply)
            {
                correctedRows[cell.Row][cell.Column] = alt.Text;
                cell.CorrectedText = alt.Text;
                cell.CorrectionReason = (cell.CorrectionReason != null ? cell.CorrectionReason + "+" : "") + "cell-rerecognition-" + alt.Engine;
                cell.CorrectionIsAssumption = false; // re-recognition is evidence, not inference
            }
        }
    }

    public void Dispose() => _service.Dispose();
}

/// <summary>Result of a single-cell re-recognition by an external engine.</summary>
public sealed record CellRecognitionResult(string Text, double Confidence, string Engine);

public sealed class StructuredPage
{
    public int SourceWidth { get; init; }
    public int SourceHeight { get; init; }
    /// <summary>Scale factor applied before analysis (1 = none). All output coordinates are already
    /// rescaled back to the original page pixel system; this is recorded for auditability.</summary>
    public double AnalysisScale { get; init; } = 1.0;
    public required IReadOnlyList<StructuredBlock> Blocks { get; init; }
    public required string Engine { get; init; }
}

public sealed class StructuredBlock
{
    public required string Type { get; init; }
    public int Order { get; init; }
    public double X { get; init; }
    public double Y { get; init; }
    public double Width { get; init; }
    public double Height { get; init; }
    public string RawText { get; set; } = "";
    public string CorrectedText { get; set; } = "";
    public double Confidence { get; init; }
    public string? TableHtml { get; set; }
    public List<List<string>>? TableRows { get; set; }
    public List<List<string>>? CorrectedTableRows { get; set; }
    public List<TableCell>? Cells { get; set; }
}

/// <summary>
/// One table cell with full correction provenance (mandate P3 — no silent edits of requisites):
/// raw and corrected text, why the correction happened, and whether it is a context-based
/// assumption rather than confirmed recognition. Numeric shape substitution inferred from
/// column context is always marked as an assumption; it must never be presented as fact.
/// </summary>
public sealed class TableCell
{
    public int Row { get; init; }
    public int Column { get; init; }
    public required string RawText { get; init; }
    public required string CorrectedText { get; set; }
    /// <summary>null when the cell is untouched; otherwise the machine-readable reason key.</summary>
    public string? CorrectionReason { get; set; }
    /// <summary>true when the correction is inferred from context (column type) rather than
    /// confirmed by re-recognition or unambiguous script rules.</summary>
    public bool CorrectionIsAssumption { get; set; }
    /// <summary>Text produced by the cell re-recognition engine, when invoked; null otherwise.</summary>
    public string? AltText { get; set; }
    /// <summary>Engine that produced <see cref="AltText"/> (e.g. liteonnx-hub, tesseract-fast).</summary>
    public string? AltEngine { get; set; }
    /// <summary>Confidence reported by the re-recognition engine, when available.</summary>
    public double? AltConfidence { get; set; }
    /// <summary>Alternative readings considered but not selected, for audit.</summary>
    public IReadOnlyList<string> Alternatives { get; set; } = Array.Empty<string>();
}

internal static class CellProvenance
{
    public static List<TableCell> Build(
        List<List<string>> raw,
        List<List<string>> homoglyphCorrected,
        List<List<string>> fullyCorrected)
    {
        var cells = new List<TableCell>();
        for (var r = 0; r < raw.Count; r++)
        {
            for (var c = 0; c < raw[r].Count; c++)
            {
                var rawText = raw[r][c];
                var final = r < fullyCorrected.Count && c < fullyCorrected[r].Count ? fullyCorrected[r][c] : rawText;
                var homoglyph = r < homoglyphCorrected.Count && c < homoglyphCorrected[r].Count ? homoglyphCorrected[r][c] : rawText;
                string? reason = null;
                var assumption = false;
                if (final != rawText)
                {
                    if (homoglyph != rawText && final == homoglyph)
                    {
                        reason = "homoglyph-mixedscript";
                    }
                    else if (homoglyph != rawText)
                    {
                        reason = "homoglyph-mixedscript+numeric-shape-column-context";
                        assumption = true;
                    }
                    else
                    {
                        reason = "numeric-shape-column-context";
                        assumption = true;
                    }
                }
                cells.Add(new TableCell
                {
                    Row = r,
                    Column = c,
                    RawText = rawText,
                    CorrectedText = final,
                    CorrectionReason = reason,
                    CorrectionIsAssumption = assumption
                });
            }
        }
        return cells;
    }
}
