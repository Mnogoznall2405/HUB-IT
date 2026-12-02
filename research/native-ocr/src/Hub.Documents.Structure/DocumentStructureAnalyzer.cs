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

    /// <summary>
    /// Row-strip recognition engines (V4.4 P1). When non-empty, each table row is cropped as a
    /// full-width strip from the original-resolution image and recognized by every engine;
    /// words are segmented into cells geometrically and merged by measured consensus rules.
    /// Engines are complementary evidence, not interchangeable by confidence.
    /// </summary>
    public IReadOnlyList<RowStripRecognizer>? RowRecognizers { get; init; }

    private static bool DefaultTrigger(TableCell cell)
    {
        var t = cell.CorrectedText;
        if (t.Length == 0)
            return true; // empty cell — possibly missed text
        // evidence (V4.3 celleng experiment, 592+ cells): re-recognition value concentrates in
        // SHORT cells — upstream errors there are recoverable («№»/«N», «6»/«9», «7»/«L») and
        // crop degradation is minimal; long text cells degrade systematically in crops and
        // re-recognition only adds noise (oracle 30/57 but regression risk 240/535 if applied naively)
        if (t.Length <= 4)
            return true;
        // residual digit-shape glyphs or mixed-script fragments signal uncertain recognition
        foreach (var c in t)
        {
            if (c is 'т' or 'ω' or '∞' or 'б')
                return true;
        }
        // corrections inferred from column context deserve confirmation when affordable
        return cell.CorrectionIsAssumption;
    }

    /// <summary>Analyzes one page image and returns the corrected structured document.</summary>
    public Task<StructuredPage> AnalyzeAsync(string imagePath, CancellationToken cancellationToken = default)
    {
        // pre-decode size enforcement (V5 P0): probe headers before allocating pixel memory —
        // a hostile or corrupt image must not force a multi-GB decode before limits apply
        var info = Image.Identify(imagePath);
        if (info == null)
            throw new InvalidDataException("unreadable or unsupported image format");
        EnforcePixelBudget(info.Width, info.Height);
        var image = Image.Load<Rgb24>(imagePath);
        return AnalyzeCoreAsync(image, cancellationToken); // core owns disposal — wrapper must not dispose before task completion
    }

    /// <summary>In-memory variant for rendered PDF pages — no temp files, no disk residue.</summary>
    public Task<StructuredPage> AnalyzeAsync(byte[] pngBytes, CancellationToken cancellationToken = default)
    {
        ImageInfo? info;
        try
        {
            info = Image.Identify(pngBytes);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            throw new InvalidDataException("unreadable or unsupported image format", ex);
        }
        if (info == null)
            throw new InvalidDataException("unreadable or unsupported image format");
        EnforcePixelBudget(info.Width, info.Height);
        var image = Image.Load<Rgb24>(pngBytes);
        return AnalyzeCoreAsync(image, cancellationToken); // core owns disposal
    }

    private static void EnforcePixelBudget(int width, int height)
    {
        // justified limit (V5.1 P0.11): Rgb24 = 3 B/px decoded; analyzer holds original +
        // analysis-scale copy + strip crops concurrently. 600dpi A4 = 34.8 MP worst legitimate
        // case; 40 MP costs ~120 MB decode and fits the accurate memory budget — beyond that
        // is poster scans (out of scope) or memory attacks
        const long HardMaxPixels = 40_000_000;
        if ((long)width * height > HardMaxPixels)
            throw new InvalidDataException($"image {width}x{height} exceeds the {HardMaxPixels / 1_000_000} MP safety limit");
    }

    private async Task<StructuredPage> AnalyzeCoreAsync(Image<Rgb24> image, CancellationToken cancellationToken)
    {
        using var ownedImage = image; // ownership contract: the caller never disposes
        var options = new DocumentAnalysisOptions
        {
            Languages = new List<string> { "ru", "en" },
            RecognizeFormulas = false,
            RecognizeSeals = false
        };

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

                // mandate P5: cell coordinates are always populated when upstream provides them,
                // regardless of whether re-recognition is enabled; a count/structure mismatch
                // produces an explicit warning rather than silent omission
                if (b.CellBounds is { Count: > 0 } cellBounds && rows.Count > 0)
                {
                    var reliable = MapCellBounds(cellBounds, rows, block.Cells!, invScale);
                    if (!reliable)
                        block.Warnings.Add("cellbounds-matrix-mismatch");
                    if (CellRecognizer != null && reliable)
                    {
                        // crop cells from the ORIGINAL-resolution image, not the analysis-scale bitmap:
                        // evidence — re-recognizing the same already-downscaled pixels cannot beat the
                        // upstream pass; original-resolution crops carry detail the analysis never saw.
                        ProcessCellRecognition(image, block.Cells!, block.CorrectedTableRows);
                    }
                    if (RowRecognizers is { Count: > 0 } && block.Cells != null)
                    {
                        ProcessRowRecognition(image, block.Cells!, block.CorrectedTableRows);
                    }
                }
                else if (rows.Count > 0)
                {
                    block.Warnings.Add("cellbounds-missing");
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
    /// Maps upstream CellBounds (analysis-bitmap pixel space, row-major ordered — verified
    /// empirically: count equals rows×cols, y-non-decreasing runs per row) onto matrix cells in
    /// original page coordinates. Returns false when the count does not match the matrix —
    /// colspan/rowspan or irregular structure makes row-major mapping unreliable.
    /// </summary>
    private static bool MapCellBounds(
        IReadOnlyList<OcrBoundingBox> cellBounds,
        List<List<string>> rows,
        List<TableCell> cells,
        double invScale)
    {
        var expected = rows.Sum(r => r.Count);
        if (cellBounds.Count != expected)
            return false;
        var idx = 0;
        foreach (var cell in cells)
        {
            var cb = cellBounds[idx++];
            cell.BoundsX = cb.MinX * invScale;
            cell.BoundsY = cb.MinY * invScale;
            cell.BoundsWidth = (cb.MaxX - cb.MinX) * invScale;
            cell.BoundsHeight = (cb.MaxY - cb.MinY) * invScale;
        }
        return true;
    }

    /// <summary>
    /// Cell-level re-recognition pass consuming already-mapped original-resolution cell bounds.
    /// Only cells passing the adaptive trigger are re-recognized; candidates are applied by
    /// selection rules and always recorded as alternatives with engine provenance.
    /// </summary>
    /// <summary>
    /// Row-level recognition pass (V4.4 P1): full-width row strips recognized whole — the
    /// evidence-ranked replacement for unreliable isolated cell crops. Words are segmented
    /// into cells by x-overlap and merged with upstream text by the measured type-aware +
    /// unanimity consensus rules. Overrides are always recorded with provenance; agreements
    /// upgrade corrections from assumption to confirmed.
    /// </summary>
    private void ProcessRowRecognition(
        Image<Rgb24> originalImage,
        List<TableCell> cells,
        List<List<string>> correctedRows)
    {
        var width = originalImage.Width;
        var height = originalImage.Height;
        var bounded = cells.Where(c => c.BoundsX.HasValue).ToList();
        if (bounded.Count == 0) return;

        // column-type inference over upstream corrected values — majority-numeric columns
        // carry a type prior used in candidate selection (principled, not instance-fitted)
        var colStats = new Dictionary<int, (int total, int numeric)>();
        foreach (var c in cells)
        {
            var v = RowStripRecognition.NormalizeSpace(c.CorrectedText);
            if (v.Length == 0) continue;
            var st = colStats.GetValueOrDefault(c.Column);
            st.total++;
            if (RowStripRecognition.IsNumericish(v)) st.numeric++;
            colStats[c.Column] = st;
        }
        var colTypes = colStats.ToDictionary(
            kv => kv.Key,
            kv => kv.Value.total >= 4 && (double)kv.Value.numeric / kv.Value.total >= 0.6 ? "numeric" : "other");

        double tx0 = bounded.Min(c => c.BoundsX!.Value);
        double tx1 = bounded.Max(c => c.BoundsX!.Value + c.BoundsWidth!.Value);

        foreach (var rowNum in bounded.Select(c => c.Row).Distinct().OrderBy(r => r))
        {
            var rowCells = bounded.Where(c => c.Row == rowNum).OrderBy(c => c.Column).ToList();
            double ry0 = rowCells.Min(c => c.BoundsY!.Value);
            double ry1 = rowCells.Max(c => c.BoundsY!.Value + c.BoundsHeight!.Value);
            var rowH = ry1 - ry0;
            var pad = Math.Max(3, rowH * 0.12);
            var cx = Math.Max(0, (int)Math.Floor(tx0));
            var cy = Math.Max(0, (int)Math.Floor(ry0 - pad));
            var cx2 = Math.Min(width, (int)Math.Ceiling(tx1));
            var cy2 = Math.Min(height, (int)Math.Ceiling(ry1 + pad));
            if (cx2 - cx < 10 || cy2 - cy < 5) continue;

            byte[] stripPng;
            using (var crop = originalImage.Clone(ctx => ctx.Crop(new Rectangle(cx, cy, cx2 - cx, cy2 - cy))))
            using (var ms = new MemoryStream())
            {
                crop.SaveAsPng(ms);
                stripPng = ms.ToArray();
            }

            var cols = rowCells.Select(c => (
                col: c.Column,
                x0: c.BoundsX!.Value - cx,
                x1: c.BoundsX!.Value + c.BoundsWidth!.Value - cx)).ToList();

            // recognize the strip with every engine; engine failure yields an empty vote, never aborts
            var variantTexts = new Dictionary<int, List<(string text, string engine)>>();
            foreach (var recognizer in RowRecognizers!)
            {
                RowRecognition rec;
                try
                {
                    rec = recognizer(stripPng);
                }
                catch (Exception ex)
                {
                    // review defect: never swallow — surface the failure in cell provenance so
                    // diagnostics can distinguish "engine agreed on empty" from "engine failed"
                    foreach (var c in rowCells)
                        c.Alternatives = c.Alternatives.Concat(new[] { $"[rowrec-error: {ex.GetType().Name}]" }).Take(6).ToList();
                    continue;
                }
                foreach (var c in rowCells)
                {
                    var seg = RowStripRecognition.SegmentCell(rec.Words, cols, c.Column);
                    if (seg.Length > 0)
                    {
                        if (!variantTexts.TryGetValue(c.Column, out var list))
                            variantTexts[c.Column] = list = new List<(string, string)>();
                        list.Add((RowStripRecognition.NormalizeSpace(seg), rec.Engine));
                    }
                }
            }

            foreach (var c in rowCells)
            {
                var variants = variantTexts.GetValueOrDefault(c.Column) ?? new List<(string text, string engine)>();
                if (variants.Count == 0) continue;
                var corr = RowStripRecognition.NormalizeSpace(c.CorrectedText);
                var ct = colTypes.GetValueOrDefault(c.Column, "other");
                var foldCorr = RowStripRecognition.Fold(corr);
                var folds = variants.Select(v => RowStripRecognition.Fold(v.text)).ToList();

                string? pick = null;
                string? reason = null;
                string? pickEngine = null;

                if (folds.Contains(foldCorr) && foldCorr.Length > 0)
                {
                    // fold-agreement confirms identity; emit the max-validity spelling among agreeing forms
                    var agreeing = new List<(string text, string engine)> { (corr, "upstream") };
                    agreeing.AddRange(variants.Where(v => RowStripRecognition.Fold(v.text) == foldCorr));
                    var best = agreeing.OrderByDescending(a => RowStripRecognition.Validity(a.text)).First();
                    if (RowStripRecognition.Validity(corr) >= RowStripRecognition.Validity(best.text) - 0.01)
                    {
                        if (c.CorrectionIsAssumption)
                        {
                            c.CorrectionIsAssumption = false;
                            c.CorrectionReason = (c.CorrectionReason ?? "correction") + "+rowstrip-confirmed";
                        }
                        continue; // upstream stands, possibly upgraded — no override needed
                    }
                    pick = best.text;
                    pickEngine = best.engine;
                    reason = "rowstrip-spelling";
                }
                else
                {
                    // consensus detection over non-empty variants
                    var groups = variants.GroupBy(v => RowStripRecognition.Fold(v.text))
                        .Select(g => (fold: g.Key, items: g.ToList()))
                        .OrderByDescending(g => g.items.Count)
                        .ToList();
                    var top = groups.First();
                    var allSame = groups.Count == 1;
                    if ((allSame && variants.Count >= 3) || top.items.Count >= 3)
                    {
                        var consensus = top.items.OrderByDescending(i => RowStripRecognition.Validity(i.text)).First();
                        var fitC = TypeFit(consensus.text, ct);
                        var fitU = TypeFit(corr, ct);
                        var valC = RowStripRecognition.Validity(consensus.text);
                        var valU = RowStripRecognition.Validity(corr);
                        var unanimous = allSame && variants.Count >= 3 && valC >= valU - 0.01;
                        var typed = top.items.Count >= 3 && fitC >= fitU && fitC > 0 && valC >= valU - 0.01;
                        if (unanimous || typed)
                        {
                            pick = consensus.text;
                            pickEngine = consensus.engine;
                            reason = unanimous ? "rowstrip-unanimous" : "rowstrip-consensus";
                        }
                    }
                }

                // provenance: record compact alternatives always, override conservatively
                var distinct = variants.Select(v => v.text).Distinct().Where(v => v != corr).Take(4).ToList();
                if (distinct.Count > 0)
                    c.Alternatives = c.Alternatives.Concat(distinct).Distinct().Take(6).ToList();
                if (pick != null && pick != corr)
                {
                    c.AltText = pick;
                    c.AltEngine = pickEngine;
                    c.AltConfidence = null; // cross-engine confidence is not comparable — provenance only
                    c.CorrectedText = pick;
                    if (c.Row < correctedRows.Count && c.Column < correctedRows[c.Row].Count)
                        correctedRows[c.Row][c.Column] = pick;
                    c.CorrectionReason = reason;
                    // unanimity is independent-engine agreement — strong evidence but still not
                    // ground truth; consensus overrides remain marked as assumptions per mandate
                    c.CorrectionIsAssumption = true;
                }
            }
        }
    }

    private static double TypeFit(string text, string colType)
    {
        var t = RowStripRecognition.NormalizeSpace(text);
        if (t.Length == 0) return 0.5;
        if (colType == "numeric") return RowStripRecognition.IsNumericish(t) ? 1.0 : 0.0;
        return 0.5;
    }

    private void ProcessCellRecognition(
        Image<Rgb24> originalImage,
        List<TableCell> cells,
        List<List<string>> correctedRows)
    {
        var width = originalImage.Width;
        var height = originalImage.Height;
        foreach (var cell in cells)
        {
            if (!CellReRecognitionTrigger(cell))
                continue;
            if (cell.BoundsWidth is not { } bw || cell.BoundsHeight is not { } bh)
                continue;

            var x = Math.Max(0, (int)cell.BoundsX.Value - 6);
            var y = Math.Max(0, (int)cell.BoundsY.Value - 3);
            var x2 = Math.Min(width, (int)Math.Ceiling(cell.BoundsX.Value + bw) + 6);
            var y2 = Math.Min(height, (int)Math.Ceiling(cell.BoundsY.Value + bh) + 3);
            if (x2 - x < 4 || y2 - y < 4)
                continue;

            byte[] png;
            using (var crop = originalImage.Clone(ctx => ctx.Crop(new Rectangle(x, y, x2 - x, y2 - y))))
            {
                // evidence: det-in-crop fails because at analysis scale a cell is 30-80 px tall and
                // text becomes sub-resolution for the detection model; upscale tight crops so the
                // height is at least ~96px (measured: alt never fixed a wrong cell without this)
                var upscale = Math.Min(4.0, Math.Max(1.0, 96.0 / crop.Height));
                using (var ms = new MemoryStream())
                {
                    if (upscale > 1.05)
                    {
                        using var up = crop.Clone(ctx => ctx.Resize(new ResizeOptions
                        {
                            Size = new Size((int)Math.Round(crop.Width * upscale), (int)Math.Round(crop.Height * upscale)),
                            Mode = ResizeMode.Stretch,
                            Sampler = KnownResamplers.Bicubic
                        }));
                        up.SaveAsPng(ms);
                    }
                    else
                    {
                        crop.SaveAsPng(ms);
                    }
                    png = ms.ToArray();
                }
            }

            CellRecognitionResult alt;
            try
            {
                alt = CellRecognizer!(png);
            }
            catch (OperationCanceledException) { throw; } // cancellation is never an engine failure
            catch
            {
                continue; // engine failure on one cell must never fail the page
            }

            var altNormalized = HomoglyphCorrector.NormalizeMixedScript(alt.Text);
            cell.AltText = altNormalized;
            cell.AltEngine = alt.Engine;
            cell.AltConfidence = alt.Confidence;
            cell.Alternatives = altNormalized.Length > 0 && altNormalized != cell.CorrectedText
                ? new[] { altNormalized }
                : Array.Empty<string>();

            if (altNormalized.Length == 0)
                continue;

            // selection rules (conservative, evidence-oriented):
            // 1. empty upstream cell + nonempty candidate -> fill the gap
            // 2. numeric-context column: candidate wins when it parses fully numeric and upstream does not
            // otherwise upstream text stays and the candidate is recorded only as an alternative
            var upstreamEmpty = cell.CorrectedText.Length == 0;
            var altNumeric = NumericCellCorrector.IsNumericCell(altNormalized);
            var upstreamNumeric = NumericCellCorrector.IsNumericCell(cell.CorrectedText);
            var isNumericColumn = cell.CorrectionReason?.Contains("numeric") == true || (upstreamNumeric && altNumeric);

                        // measured on the full corpus (V5.1 P1): the numeric-override arm of crop-based
            // re-recognition produced 0 correct and 34 destroyed cells — isolated crops lose
            // the row context the type-aware rowstrip consensus relies on, exactly as the V4
            // crop experiments predicted. only gap-filling empty upstream cells is kept;
            // content disputes belong to the row-level recognizer.
            var apply = upstreamEmpty;
            if (apply)
            {
                correctedRows[cell.Row][cell.Column] = altNormalized;
                cell.CorrectedText = altNormalized;
                cell.CorrectionReason = (cell.CorrectionReason != null ? cell.CorrectionReason + "+" : "") + "cell-rerecognition-" + alt.Engine;
                cell.CorrectionIsAssumption = false; // re-recognition is evidence, not inference
            }
            else if (cell.CorrectionIsAssumption && cell.CorrectionReason != null)
            {
                // confirmation path (mandate: corrections must be confirmed by re-OCR or marked as
                // assumptions): when the independent re-recognition agrees with the corrected value,
                // the correction is confirmed evidence rather than column-context inference.
                // Agreement is judged on normalized forms — the same correction layer both paths use.
                if (NormalizedEquals(altNormalized, cell.CorrectedText))
                {
                    cell.CorrectionIsAssumption = false;
                    cell.CorrectionReason += "+confirmed-" + alt.Engine;
                }
            }
        }
    }

    private static bool NormalizedEquals(string a, string b)
    {
        return string.Equals(NormalizeWs(a), NormalizeWs(b), StringComparison.Ordinal);
    }

    private static string NormalizeWs(string s)
    {
        return string.Join(' ', s.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));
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
    /// <summary>Machine-readable structural warnings (e.g. cellbounds-matrix-mismatch).</summary>
    public List<string> Warnings { get; } = new();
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
    /// <summary>Cell bounds in original page pixel coordinates; null when upstream did not
    /// provide reliable bounds (colspan/rowspan or count mismatch).</summary>
    public double? BoundsX { get; set; }
    public double? BoundsY { get; set; }
    public double? BoundsWidth { get; set; }
    public double? BoundsHeight { get; set; }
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
