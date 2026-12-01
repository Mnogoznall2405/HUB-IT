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

        StructureResult result;
        if (scale < 1.0)
        {
            using var resized = image.Clone(ctx => ctx.Resize(new ResizeOptions
            {
                Size = new Size((int)Math.Round(image.Width * scale), (int)Math.Round(image.Height * scale)),
                Mode = ResizeMode.Stretch,
                Sampler = KnownResamplers.Bicubic
            }));
            using var ms = new MemoryStream();
            resized.SaveAsPng(ms);
            ms.Position = 0;
            result = await _service.AnalyzeDocumentAsync(ms, options, cancellationToken);
        }
        else
        {
            result = await _service.AnalyzeDocumentAsync(imagePath, options, cancellationToken);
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

    public void Dispose() => _service.Dispose();
}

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
    public required string CorrectedText { get; init; }
    /// <summary>null when the cell is untouched; otherwise the machine-readable reason key.</summary>
    public string? CorrectionReason { get; init; }
    /// <summary>true when the correction is inferred from context (column type) rather than
    /// confirmed by re-recognition or unambiguous script rules.</summary>
    public bool CorrectionIsAssumption { get; init; }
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
