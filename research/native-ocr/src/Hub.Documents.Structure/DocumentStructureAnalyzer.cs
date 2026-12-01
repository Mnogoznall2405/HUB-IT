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

    /// <summary>Analyzes one page image and returns the corrected structured document.</summary>
    public async Task<StructuredPage> AnalyzeAsync(string imagePath, CancellationToken cancellationToken = default)
    {
        var options = new DocumentAnalysisOptions
        {
            Languages = new List<string> { "ru", "en" },
            RecognizeFormulas = false,
            RecognizeSeals = false
        };
        var result = await _service.AnalyzeDocumentAsync(imagePath, options, cancellationToken);
        var blocks = new List<StructuredBlock>();
        foreach (var b in result.Blocks)
        {
            var block = new StructuredBlock
            {
                Type = b.Type.ToString(),
                Order = b.Order,
                X = b.Bounds.MinX,
                Y = b.Bounds.MinY,
                Width = b.Bounds.MaxX - b.Bounds.MinX,
                Height = b.Bounds.MaxY - b.Bounds.MinY,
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
            }
            block.CorrectedText = HomoglyphCorrector.NormalizeMixedScript(block.RawText);
            blocks.Add(block);
        }
        return new StructuredPage
        {
            SourceWidth = result.SourceWidth,
            SourceHeight = result.SourceHeight,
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
}
