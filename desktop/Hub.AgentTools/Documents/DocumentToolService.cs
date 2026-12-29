using System.Globalization;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Xml;
using ClosedXML.Excel;
using DocumentFormat.OpenXml;
using DocumentFormat.OpenXml.Packaging;
using DocumentFormat.OpenXml.Validation;
using Hub.AgentTools.Workspace;
using Hub.Shared.DocumentValidation;
using UglyToad.PdfPig;
using UglyToad.PdfPig.Core;
using UglyToad.PdfPig.Tokens;
using UglyToad.PdfPig.DocumentLayoutAnalysis.TextExtractor;
using Spreadsheet = DocumentFormat.OpenXml.Spreadsheet;
using Drawing = DocumentFormat.OpenXml.Drawing;
using Presentation = DocumentFormat.OpenXml.Presentation;
using WordprocessingTable = DocumentFormat.OpenXml.Wordprocessing.Table;
using W = DocumentFormat.OpenXml.Wordprocessing;
using WordprocessingText = DocumentFormat.OpenXml.Wordprocessing.Text;

namespace Hub.AgentTools.Documents;

public sealed partial class DocumentToolService
{
    private const int MinChars = 100;
    private const int MaxChars = 100_000;
    private const int MaxPagesPerRequest = 20;
    private const int MaxTableColumns = 100;
    private const int MaxCellCharacters = 2_000;
    private const int MaxGeneratedParagraphs = 200;
    private const int MaxGeneratedTables = 20;
    private const int MaxGeneratedRows = 5_000;
    private const int MaxGeneratedCells = 50_000;
    private const int MaxGeneratedTextCharacters = 100_000;
    private const int MaxTitleCharacters = 200;
    private const int MaxExtractionCharacters = 500_000;
    private const int MaxPdfPagesPerScan = 200;
    private const int MaxPptxSlidesPerScan = 200;
    private const int MaxPdfPageTreeDepth = 64;
    private const int MaxPdfPageTreeNodes = 2_048;
    private const int MaxPdfContentReferencesPerPage = 64;
    private const int MaxPdfContentReferencesTotal = 1_024;
    private const long MaxPdfRawContentStreamBytes = 32L * 1024 * 1024;
    private const long MaxPdfRawContentStreamBytesPerStream = 16L * 1024 * 1024;
    private const int MaxPdfContentTokensPerStream = 50_000;
    private const int MaxPdfContentTokensTotal = 150_000;
    private const int MaxExtractedTables = 100;
    private const int MaxXlsxSheets = 50;
    private const int MaxTableRowsTotal = 5_000;
    private const int MaxTableCellsTotal = 50_000;
    private const int MaxTableCharacters = 250_000;
    private const int MaxPageRangeInputLength = 200;
    private const int MaxSheetInputLength = 128;
    private const int MaxOpenXmlEntries = 2_000;
    private const long MaxOpenXmlEntryUncompressedBytes = 64L * 1024 * 1024;
    private const long MaxOpenXmlTotalUncompressedBytes = 256L * 1024 * 1024;
    private const int MaxOpenXmlElements = 250_000;
    private const int MaxOpenXmlNodes = 1_000_000;
    private const int MaxOpenXmlAttributes = 500_000;
    private const int MaxOpenXmlDepth = 64;
    private const int MaxOpenXmlTextCharacters = 20_000_000;
    private const int MaxOpenXmlTokenCharacters = 1_000_000;
    private const long MaxExportArtifactBytes = 8L * 1024 * 1024;

    private static readonly IReadOnlySet<string> SupportedExtensions = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        ".docx", ".xlsx", ".pptx", ".pdf", ".eml", ".txt", ".md", ".markdown", ".csv", ".tsv", ".log", ".json", ".xml", ".yaml", ".yml",
    };

    // pdf admission is scoped to the entry points backed by the bounded pipeline (PdfPig
    // extraction with resource/content-stream validation plus the optional offline OCR
    // fallback). read_document keeps the hardened document types only.
    private static readonly IReadOnlySet<string> PdfSupportedExtensions = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        ".pdf",
    };

    private static readonly IReadOnlySet<string> DocxOutputExtensions = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        ".docx",
    };

    private static readonly IReadOnlySet<string> XlsxOutputExtensions = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        ".xlsx",
    };

    private static readonly Regex InvariantNumericPattern = new(
        "^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$",
        RegexOptions.Compiled | RegexOptions.CultureInvariant);

    private readonly AgentWorkspace _workspace;
    private readonly DocumentOcrOptions _ocrOptions;
    private readonly SemaphoreSlim _operationLock = new(1, 1);

    public DocumentToolService(AgentWorkspace workspace)
        : this(workspace, new DocumentOcrOptions())
    {
    }

    public DocumentToolService(AgentWorkspace workspace, DocumentOcrOptions ocrOptions)
    {
        _workspace = workspace;
        _ocrOptions = ocrOptions;
    }

    public Task<DocumentReadResult> ReadDocumentAsync(
        string path, int maxChars = 20_000, CancellationToken cancellationToken = default,
        string? sheet = null, string? slides = null,
        string? cellRange = null, string? paragraphRange = null, string? findText = null)
    {
        return RunExclusiveAsync(() => ReadDocumentCoreAsync(
            path, maxChars, cancellationToken, sheet, slides, cellRange, paragraphRange, findText), cancellationToken);
    }

    private async Task<DocumentReadResult> ReadDocumentCoreAsync(
        string path, int maxChars, CancellationToken cancellationToken, string? sheet = null, string? slides = null,
        string? cellRange = null, string? paragraphRange = null, string? findText = null)
    {
        maxChars = ValidateCharLimit(maxChars);
        using var payload = await LoadDocumentAsync(path, cancellationToken);
        if (sheet is not null && (payload.Extension != ".xlsx" || string.IsNullOrWhiteSpace(sheet)))
            throw new DocumentToolException("sheet requires an XLSX document and a worksheet name.");
        if (cellRange is not null && payload.Extension != ".xlsx")
            throw new DocumentToolException("cellRange requires an XLSX document.");
        if (paragraphRange is not null && payload.Extension != ".docx")
            throw new DocumentToolException("paragraphRange requires a DOCX document.");
        if (findText is not null && (payload.Extension is not (".docx" or ".xlsx")
            || string.IsNullOrWhiteSpace(findText) || findText.Length > 200))
            throw new DocumentToolException("findText requires an XLSX or DOCX document and 1..200 characters.");
        if (slides is not null && (payload.Extension != ".pptx" || slides.Length > 256))
            throw new DocumentToolException("slides requires a PPTX document and a bounded range such as '1-3,7'.");
        // Resolve, freeze and hash on every call, even if the same path was just read.
        var reusable = payload.Extension is ".docx" or ".xlsx" && sheet is null && cellRange is null
            && paragraphRange is null && findText is null && slides is null;
        if (reusable && ReuseOfficeRead(payload, maxChars) is { } previous)
            return previous;
        var warnings = new List<string>();

        string text;
        var pagesOrSheets = 0;
        var tablesCount = 0;
        var extractionTruncated = false;
        try
        {
            using var stream = payload.OpenBytes();
            switch (payload.Extension)
            {
                case ".pdf":
                    (text, pagesOrSheets, extractionTruncated) = ExtractPdfText(stream, warnings, cancellationToken);
                    break;
                case ".docx":
                    (text, pagesOrSheets, tablesCount, extractionTruncated) =
                        paragraphRange is null && findText is null
                            ? ExtractDocxText(stream, warnings, cancellationToken)
                            : ReadWordParagraphs(WordParagraphs(payload, stream, cancellationToken),
                                paragraphRange, findText, maxChars, cancellationToken);
                    break;
                case ".xlsx":
                    (text, pagesOrSheets, tablesCount, extractionTruncated) =
                        cellRange is null && findText is null
                            ? ExtractXlsxText(stream, warnings, cancellationToken, sheet)
                            : ReadExcelRange(SheetCells(payload, stream, sheet, cancellationToken),
                                cellRange, findText, maxChars, warnings, cancellationToken);
                    break;
                case ".pptx":
                    (text, pagesOrSheets, tablesCount, extractionTruncated) = ExtractPptxText(stream, warnings, cancellationToken, slides);
                    break;
                default:
                    (text, extractionTruncated) = DecodeText(stream, maxChars, cancellationToken);
                    break;
            }
        }
        catch (Exception exception) when (exception is not DocumentToolException and not WorkspaceAccessException and not OperationCanceledException)
        {
            throw new DocumentToolException($"Failed to read {payload.Extension} document.", exception);
        }

        var truncated = extractionTruncated || text.Length > maxChars;
        if (text.Length > maxChars)
        {
            text = SafePrefix(text, maxChars);
        }

        var result = new DocumentReadResult(
            payload.RelativePath,
            FormatName(payload.Extension),
            text,
            pagesOrSheets,
            tablesCount,
            truncated,
            payload.SizeBytes,
            payload.Sha256,
            warnings)
        {
            ColumnCounts = !truncated && payload.Extension is ".csv" or ".tsv"
                ? ReadDelimitedCounts(text, payload.Extension, cancellationToken)
                : null,
        };
        if (reusable)
            RememberOfficeRead(result);
        return result;
    }

    public Task<DocumentPagesResult> ReadPagesAsync(
        string path,
        string pages,
        int maxCharsPerPage = 8_000,
        CancellationToken cancellationToken = default)
    {
        return RunExclusiveAsync(() => ReadPagesCoreAsync(path, pages, maxCharsPerPage, cancellationToken), cancellationToken);
    }

    private async Task<DocumentPagesResult> ReadPagesCoreAsync(
        string path,
        string pages,
        int maxCharsPerPage,
        CancellationToken cancellationToken)
    {
        maxCharsPerPage = ValidateCharLimit(maxCharsPerPage);
        if (pages.Length > MaxPageRangeInputLength)
        {
            throw new DocumentToolException($"pages range is limited to {MaxPageRangeInputLength} characters.");
        }

        using var payload = await LoadDocumentAsync(path, cancellationToken, pdfScope: true);
        if (!payload.Extension.Equals(".pdf", StringComparison.OrdinalIgnoreCase))
        {
            throw new DocumentToolException("read_pages currently supports PDF documents only.");
        }

        var warnings = new List<string>();
        try
        {
            using var stream = payload.OpenBytes();
            using var document = OpenPdf(stream, out _);
            var pageNumbers = ParsePageRanges(pages, document.NumberOfPages);
            var results = new List<DocumentPageResult>(pageNumbers.Count);
            var totalTextChars = 0;
            var returnedTextChars = 0;
            var aggregateTruncated = false;

            foreach (var pageNumber in pageNumbers)
            {
                cancellationToken.ThrowIfCancellationRequested();
                var page = document.GetPage(pageNumber);
                var text = ContentOrderTextExtractor.GetText(page) ?? string.Empty;
                totalTextChars += text.Length;
                var remaining = Math.Max(0, MaxExtractionCharacters - returnedTextChars);
                var pageLimit = Math.Min(maxCharsPerPage, remaining);
                var truncated = text.Length > pageLimit;
                if (truncated)
                {
                    text = text[..pageLimit];
                }

                returnedTextChars += text.Length;
                aggregateTruncated |= truncated;
                results.Add(new DocumentPageResult(pageNumber, text, text.Length, truncated));
            }

            // OCR fallback (feature-flagged, off by default): pages whose text layer is empty
            // or unusable are re-read by the offline native worker in one batched subprocess.
            // worker output is untrusted data — it passes through the same character budgets
            // as the electronic path, and every OCR-sourced page is marked for uncertainty.
            var ocrNeeded = results
                .Where(r => !IsTextLayerUsable(r.Text))
                .Select(r => r.Number)
                .ToArray();
            if (ocrNeeded.Length > 0 && _ocrOptions.Enabled)
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (!_ocrOptions.IsLaunchable(out var notLaunchable))
                {
                    warnings.Add($"ocr_unavailable: native OCR is enabled but not launchable ({notLaunchable}); scanned pages returned without text.");
                }
                else
                {
                    try
                    {
                        var fullPath = _workspace.ResolveExistingFile(path, new HashSet<string>(StringComparer.OrdinalIgnoreCase) { ".pdf" }).FullPath;
                        var invocation = await DocumentOcrPipeline.RecognizePagesAsync(fullPath, payload.Sha256, ocrNeeded, "fast", _ocrOptions, cancellationToken);
                        var ocrOutcomes = invocation.Pages;
                        var ocrApplied = 0;
                        for (var i = 0; i < results.Count; i++)
                        {
                            var pageResult = results[i];
                            if (!ocrOutcomes.TryGetValue(pageResult.Number, out var outcome) || outcome.Text.Trim().Length == 0)
                                continue;
                            var remaining = Math.Max(0, MaxExtractionCharacters - returnedTextChars);
                            var pageLimit = Math.Min(maxCharsPerPage, remaining);
                            var ocrText = outcome.Text;
                            var truncated = ocrText.Length > pageLimit;
                            if (truncated)
                                ocrText = ocrText[..pageLimit];
                            returnedTextChars += ocrText.Length - pageResult.Text.Length;
                            aggregateTruncated |= truncated;
                            results[i] = pageResult with { Text = ocrText, Chars = ocrText.Length, Truncated = pageResult.Truncated || truncated };
                            ocrApplied++;
                            foreach (var workerWarning in outcome.Warnings.Take(4))
                                warnings.Add($"ocr_page_{outcome.Page}: {workerWarning}");
                            if (outcome.Partial)
                                warnings.Add($"ocr_page_{outcome.Page}_partial: recognition incomplete; treat values as uncertain. The ocr_page_{outcome.Page} warning above states the exact loss (line budget, text budget or recognition budget).");
                        }
                        if (ocrApplied > 0)
                            warnings.Add($"ocr_applied: {ocrApplied} page(s) recognized by offline OCR; text is machine-recognized, verify critical values against the document.");
                        var ocrMissing = ocrNeeded.Count(n => !ocrOutcomes.ContainsKey(n));
                        if (invocation.WorkerReportedPartial)
                            warnings.Add("ocr_partial: the worker reported incomplete recognition; absent pages were not recognized.");
                        foreach (var aggregateWarning in invocation.Warnings.Take(2))
                            warnings.Add(aggregateWarning);
                        if (ocrMissing > 0)
                            warnings.Add($"ocr_incomplete: {ocrMissing} page(s) could not be recognized; partial result returned.");
                    }
                    catch (OperationCanceledException) { throw; }
                    catch (DocumentToolException ocrException)
                    {
                        warnings.Add($"ocr_failed: {ocrException.Message}");
                    }
                    catch (Exception ocrException)
                    {
                        warnings.Add($"ocr_failed: {ocrException.GetType().Name}");
                    }
                }
            }

            if (aggregateTruncated)
            {
                warnings.Add($"extraction_truncated: read_pages output limited to {maxCharsPerPage} characters per page and {MaxExtractionCharacters} characters in total; to continue, re-request the truncated pages as a smaller page range so the per-page and total budgets stretch further.");
            }

            if (totalTextChars == 0 && !warnings.Any(w => w.StartsWith("ocr_applied", StringComparison.Ordinal)))
            {
                warnings.Add("needs_ocr: no extractable text layer found in the requested pages.");
            }

            return new DocumentPagesResult(
                payload.RelativePath,
                FormatName(payload.Extension),
                document.NumberOfPages,
                results,
                payload.SizeBytes,
                payload.Sha256,
                warnings);
        }
        catch (Exception exception) when (exception is not DocumentToolException and not WorkspaceAccessException and not OperationCanceledException)
        {
            throw new DocumentToolException("Failed to read PDF pages.", exception);
        }
    }

    public Task<ExtractTablesResult> ExtractTablesAsync(
        string path,
        string? sheet = null,
        int maxRows = 500,
        CancellationToken cancellationToken = default,
        string? csvDelimiter = null)
    {
        return RunExclusiveAsync(() => ExtractTablesCoreAsync(path, sheet, maxRows, cancellationToken, csvDelimiter), cancellationToken);
    }

    private async Task<ExtractTablesResult> ExtractTablesCoreAsync(
        string path,
        string? sheet,
        int maxRows,
        CancellationToken cancellationToken,
        string? csvDelimiter = null)
    {
        if (maxRows < 1 || maxRows > 5_000)
        {
            throw new DocumentToolException("maxRows must be between 1 and 5000.");
        }

        if ((sheet?.Length ?? 0) > MaxSheetInputLength)
        {
            throw new DocumentToolException($"sheet is limited to {MaxSheetInputLength} characters.");
        }

        var csvSeparator = CsvSeparator(csvDelimiter);

        using var payload = await LoadDocumentAsync(path, cancellationToken);
        if (csvDelimiter is not null && payload.Extension != ".csv")
        {
            throw new DocumentToolException("csvDelimiter is only supported for CSV input.");
        }

        var warnings = new List<string>();
        var tables = new List<DocumentTableResult>();
        var budget = new TableExtractionBudget();

        try
        {
            using var stream = payload.OpenBytes();
            switch (payload.Extension)
            {
                case ".xlsx":
                    ExtractXlsxTables(stream, sheet, maxRows, tables, warnings, budget, cancellationToken);
                    break;
                case ".docx":
                    ExtractDocxTables(stream, maxRows, tables, warnings, budget, cancellationToken);
                    break;
                case ".csv":
                case ".tsv":
                    var separator = payload.Extension == ".tsv" ? '\t' : csvSeparator;
                    tables.Add(ExtractDelimitedTable(stream, separator, maxRows, budget, cancellationToken,
                        includeCounts: true, implicitComma: payload.Extension == ".csv" && csvDelimiter is null));
                    AddTableBudgetWarning(warnings, budget);
                    break;
                case ".pdf":
                    await ExtractPdfTablesAsync(path, payload, maxRows, tables, warnings, budget, cancellationToken);
                    break;
                default:
                    throw new DocumentToolException("Unsupported document type.");
            }
        }
        catch (Exception exception) when (exception is not DocumentToolException and not WorkspaceAccessException and not OperationCanceledException)
        {
            throw new DocumentToolException($"Failed to extract tables from {payload.Extension} document.", exception);
        }

        return new ExtractTablesResult(
            payload.RelativePath,
            FormatName(payload.Extension),
            tables,
            tables.Count,
            payload.SizeBytes,
            payload.Sha256,
            warnings);
    }

    // text-layer usability is more than length: corrupted encodings produce long strings of
    // replacement glyphs and CID junk that pass a character count while carrying no information.
    // a layer is usable when it clears the length floor AND most of its non-whitespace content
    // is letters/digits/punctuation rather than replacement or control characters.
    internal static bool IsTextLayerUsable(string text)
    {
        var trimmed = text.Trim();
        if (trimmed.Length < DocumentOcrOptions.MinUsefulTextChars)
            return false;
        var inspected = 0;
        var bad = 0;
        var limit = Math.Min(trimmed.Length, 4096);
        for (var i = 0; i < limit; i++)
        {
            var c = trimmed[i];
            if (char.IsWhiteSpace(c)) continue;
            inspected++;
            if (c == '\uFFFD' || (char.IsControl(c) && c != '\n' && c != '\r' && c != '\t'))
                bad++;
        }
        if (inspected == 0)
            return false;
        // tolerance: real documents carry occasional odd glyphs; systematic corruption does not
        return bad * 20 <= inspected;
    }

    // scan-only PDF table extraction through the isolated structure-OCR pipeline. Electronic vector
    // table extraction (PdfPig) is delivered on the research-integration track; this path never
    // re-OCRs pages whose text layer is already good — only pages below the useful-text threshold
    // go through the worker, and only table blocks become tables here.
    private async Task ExtractPdfTablesAsync(
        string path,
        LoadedDocument payload,
        int maxRows,
        List<DocumentTableResult> tables,
        List<string> warnings,
        TableExtractionBudget budget,
        CancellationToken cancellationToken)
    {
        // decide which pages need OCR: extract text layer first, only OCR pages below threshold —
        // a well-formed electronic PDF must never be re-recognized
        var scanPages = new List<int>();
        int pageCount;
        using (var stream = payload.OpenBytes())
        {
            using var document = OpenPdf(stream, out _);
            pageCount = document.NumberOfPages;
            for (var n = 1; n <= pageCount; n++)
            {
                cancellationToken.ThrowIfCancellationRequested();
                var page = document.GetPage(n);
                var text = ContentOrderTextExtractor.GetText(page) ?? string.Empty;
                if (!IsTextLayerUsable(text))
                {
                    scanPages.Add(n);
                    continue;
                }

                // electronic page: vector table extraction in-process — no OCR, no worker.
                // failure of the extractor must never cost the document its tables silently:
                // it degrades to a warning, exactly as in the research worker contract
                if (tables.Count >= 32 || budget.Truncated)
                    continue;
                try
                {
                    var vector = global::Hub.Documents.Pdf.VectorTableExtractor.ExtractTables(page);
                    foreach (var w in vector.Warnings)
                        warnings.Add("vector_extraction: " + w);
                    foreach (var grid in vector.Tables)
                    {
                        if (!budget.TryAddTable(tables.Count)) break;
                        var gridRows = new List<IReadOnlyList<string>>();
                        var budgetCut = false;
                        for (var r = 0; r < grid.Rows && gridRows.Count < maxRows; r++)
                        {
                            var rowCells = new string[grid.Cols];
                            for (var c = 0; c < grid.Cols; c++) rowCells[c] = "";
                            foreach (var cell in grid.Cells.Where(cell => cell.Row == r))
                            {
                                if (cell.Col >= 0 && cell.Col < grid.Cols)
                                    rowCells[cell.Col] = cell.Text;
                            }
                            var rowChars = 0;
                            for (var c = 0; c < grid.Cols; c++) rowChars += rowCells[c].Length;
                            if (!budget.TryAddRow(grid.Cols, rowChars))
                            {
                                budgetCut = true;
                                break;
                            }
                            gridRows.Add(rowCells);
                        }
                        if (gridRows.Count == 0) continue;
                        var truncatedGrid = grid.Rows > maxRows || budgetCut;
                        var mergedSpans = grid.Cells
                            .Where(cell => (cell.RowSpan ?? 1) > 1 || (cell.ColSpan ?? 1) > 1)
                            .Select(cell => $"{cell.Row},{cell.Col},{cell.RowSpan ?? 1},{cell.ColSpan ?? 1}")
                            .ToList();
                        IReadOnlyList<string>? mergedSpansOrNull = mergedSpans.Count > 0 ? mergedSpans : null;
                        tables.Add(new DocumentTableResult(
                            $"page {n} {grid.Extraction ?? "vector"}",
                            gridRows,
                            gridRows.Count,
                            truncatedGrid,
                            grid.XPdf, grid.YPdf, grid.WPdf, grid.HPdf,
                            null, "pdf-points", n, null, mergedSpansOrNull));
                    }
                }
                catch (Exception ex) when (ex is not OperationCanceledException)
                {
                    warnings.Add($"vector_extraction_failed page {n}: {ex.GetType().Name}");
                }
            }
        }

        if (scanPages.Count == 0)
        {
            if (tables.Count == 0)
                warnings.Add("no_tables_found: every page has a usable text layer but no table structures were detected.");
            AddTableBudgetWarning(warnings, budget);
            return;
        }

        if (!_ocrOptions.Enabled)
        {
            if (tables.Count > 0)
            {
                warnings.Add($"ocr_disabled: {scanPages.Count} scanned page(s) could not be table-recognized because native OCR is disabled; electronic tables returned partially.");
                AddTableBudgetWarning(warnings, budget);
                return;
            }
            throw new DocumentToolException("PDF table extraction requires native OCR for scanned content, and OCR is disabled.");
        }

        if (!_ocrOptions.IsLaunchable(out var notLaunchable))
        {
            if (tables.Count > 0)
            {
                warnings.Add($"ocr_unavailable: scanned pages could not be recognized ({notLaunchable}); electronic tables returned partially.");
                AddTableBudgetWarning(warnings, budget);
                return;
            }
            throw new DocumentToolException($"PDF table extraction requires native OCR, which is not launchable ({notLaunchable}).");
        }

        var fullPath = _workspace.ResolveExistingFile(path, new HashSet<string>(StringComparer.OrdinalIgnoreCase) { ".pdf" }).FullPath;

        // scanned pages are processed in bounded batches: a large document must never become
        // a single monolithic invocation whose total failure destroys the whole result.
        // batch failure degrades to a warning — already extracted electronic tables and the
        // results of successful batches are preserved, never discarded
        const int ScanBatchSize = 20;
        var scanFailedPages = 0;
        var scanSucceededPages = 0;
        var workerReportedPartial = false;
        for (var batchStart = 0; batchStart < scanPages.Count; batchStart += ScanBatchSize)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (budget.Truncated)
            {
                scanFailedPages += scanPages.Count - batchStart;
                warnings.Add($"ocr_budget_exhausted: remaining {scanPages.Count - batchStart} scanned page(s) were not OCR-processed because the shared table budget is exhausted.");
                break;
            }
            var batch = scanPages.Skip(batchStart).Take(ScanBatchSize).ToList();
            OcrInvocationResult invocation;
            try
            {
                invocation = await DocumentOcrPipeline.RecognizePagesAsync(fullPath, payload.Sha256, batch, "structure", _ocrOptions, cancellationToken);
            }
            catch (OperationCanceledException)
            {
                throw;
            }
            catch (Exception ex) when (ex is not WorkspaceAccessException)
            {
                // OCR failure must never cost the caller the electronic tables already extracted.
                // remaining pages are not retried: a hard batch failure is almost always systemic
                scanFailedPages += batch.Count + (scanPages.Count - batchStart - batch.Count);
                warnings.Add($"ocr_batch_failed: {scanFailedPages} scanned page(s) could not be recognized ({ex.GetType().Name}); results for other pages are preserved.");
                break;
            }

            workerReportedPartial |= invocation.WorkerReportedPartial;
            foreach (var (pageNumber, outcome) in invocation.Pages.OrderBy(kv => kv.Key))
            {
                scanSucceededPages++;
                if (outcome.Blocks is null) continue;
                foreach (var block in outcome.Blocks)
                {
                    if (block.Rows.Count == 0) continue;
                    if (!budget.TryAddTable(tables.Count)) break;
                    var rows = new List<IReadOnlyList<string>>();
                    var budgetCut = false;
                    foreach (var sourceRow in block.Rows.Take(maxRows))
                    {
                        var rowChars = sourceRow.Sum(cell => cell?.Length ?? 0);
                        if (!budget.TryAddRow(sourceRow.Count, rowChars))
                        {
                            budgetCut = true;
                            break;
                        }
                        rows.Add((IReadOnlyList<string>)sourceRow);
                    }
                    if (rows.Count == 0) continue;
                    tables.Add(new DocumentTableResult(
                        $"page {pageNumber} ocr-structure",
                        rows,
                        rows.Count,
                        block.Rows.Count > maxRows || budgetCut,
                        block.X, block.Y, block.Width, block.Height, block.Order,
                        "analysis-pixels", pageNumber, block.Confidence));
                }
            }
        }

        if (tables.Count == 0 && scanFailedPages == 0)
            warnings.Add("ocr_no_tables: structure OCR ran on scanned pages but recognized no table structures.");
        if (workerReportedPartial)
            warnings.Add("ocr_partial: some scanned pages could not be fully recognized; table coverage may be incomplete.");
        if (scanSucceededPages > 0)
            warnings.Add("ocr_applied: tables on scanned pages come from offline OCR with structure recognition; verify critical values against the source document.");
        if (tables.Count == 0 && scanFailedPages > 0)
            throw new DocumentToolException($"PDF table extraction failed: OCR could not recognize any of the {scanFailedPages} scanned page(s), and no electronic tables exist.");
        AddTableBudgetWarning(warnings, budget);
        _ = pageCount;
    }

    public Task<CreateArtifactResult> CreateDocxAsync(
        string path,
        string title,
        IReadOnlyList<string>? paragraphs = null,
        IReadOnlyList<DocumentTableInput>? tables = null,
        CancellationToken cancellationToken = default)
    {
        return RunExclusiveAsync(() => CreateDocxCoreAsync(path, title, paragraphs, tables, cancellationToken), cancellationToken);
    }

    private async Task<CreateArtifactResult> CreateDocxCoreAsync(
        string path,
        string title,
        IReadOnlyList<string>? paragraphs,
        IReadOnlyList<DocumentTableInput>? tables,
        CancellationToken cancellationToken)
    {
        var normalizedParagraphs = ValidateGeneratedParagraphs(title, paragraphs);
        var normalizedTables = ValidateGeneratedTables(tables);
        if (normalizedParagraphs.Count == 0 && normalizedTables.Count == 0)
        {
            throw new DocumentToolException("create_docx requires at least one paragraph or table.");
        }

        var ignoredKeyWarnings = CollectIgnoredTableKeyWarnings(tables);
        var bytes = BuildDocx(title, normalizedParagraphs, normalizedTables);
        var output = await _workspace.WriteNewFileAsync(path, DocxOutputExtensions, bytes, cancellationToken);
        var result = await ValidateCreatedArtifactAsync(output.RelativePath, cancellationToken,
            new WordContent(title, normalizedParagraphs, normalizedTables));
        return ignoredKeyWarnings.Count == 0
            ? result
            : result with { Warnings = result.Warnings.Concat(ignoredKeyWarnings).ToArray() };
    }

    private static List<string> CollectIgnoredTableKeyWarnings(IReadOnlyList<DocumentTableInput>? tables)
    {
        var warnings = new List<string>();
        if (tables is null)
        {
            return warnings;
        }

        for (var index = 0; index < tables.Count; index++)
        {
            var extra = tables[index].AdditionalProperties;
            if (extra is { Count: > 0 })
            {
                // Empty extensions retain the legacy warning. Never silently lose
                // populated rows (for example rows2) in an otherwise valid document.
                if (extra.Values.Any(value => value.ValueKind switch
                {
                    System.Text.Json.JsonValueKind.Null => false,
                    System.Text.Json.JsonValueKind.Array => value.GetArrayLength() > 0,
                    System.Text.Json.JsonValueKind.Object => value.EnumerateObject().Any(),
                    System.Text.Json.JsonValueKind.String => !string.IsNullOrEmpty(value.GetString()),
                    _ => true,
                }))
                    throw new DocumentToolException($"Table {index + 1} has data outside rows. Put all rows in the rows array or use separate tables. No file was written.");

                var keys = string.Join(", ", extra.Keys.OrderBy(key => key, StringComparer.Ordinal));
                warnings.Add($"create_docx table {index + 1} carried unknown keys that were ignored: {keys}. Only 'rows' is read; if content is missing, reissue the create call once with the corrected tables array.");
            }
        }

        return warnings;
    }

    public Task<CreateArtifactResult> CreateXlsxAsync(
        string path,
        string sheetName,
        IReadOnlyList<IReadOnlyList<string>> rows,
        IReadOnlyList<int>? numericColumns = null,
        bool hasHeader = true,
        CancellationToken cancellationToken = default)
    {
        return RunExclusiveAsync(() => CreateXlsxCoreAsync(path, sheetName, rows, numericColumns, hasHeader, cancellationToken), cancellationToken);
    }

    private async Task<CreateArtifactResult> CreateXlsxCoreAsync(
        string path,
        string sheetName,
        IReadOnlyList<IReadOnlyList<string>> rows,
        IReadOnlyList<int>? numericColumns,
        bool hasHeader,
        CancellationToken cancellationToken)
    {
        var normalizedRows = ValidateSpreadsheetRows(rows);
        var normalizedSheetName = ValidateSheetName(sheetName);
        var numericColumnSet = ValidateNumericColumns(numericColumns);
        var bytes = BuildXlsx(normalizedSheetName, normalizedRows, numericColumnSet, hasHeader);
        var output = await _workspace.WriteNewFileAsync(path, XlsxOutputExtensions, bytes, cancellationToken);
        return await ValidateCreatedArtifactAsync(output.RelativePath, cancellationToken,
            new SheetContent(normalizedSheetName, normalizedRows, numericColumnSet, hasHeader));
    }

    public Task<ValidateArtifactResult> ValidateArtifactAsync(
        string path,
        bool deep = true,
        CancellationToken cancellationToken = default)
    {
        return RunExclusiveAsync(() => ValidateArtifactCoreAsync(path, deep, cancellationToken), cancellationToken);
    }

    private async Task<ValidateArtifactResult> ValidateArtifactCoreAsync(
        string path,
        bool deep,
        CancellationToken cancellationToken,
        CreatedContent? expected = null)
    {
        using var payload = await LoadDocumentAsync(path, cancellationToken);
        var errors = new List<ArtifactValidationError>();
        var warnings = new List<string>();
        var reopenedOk = false;
        ArtifactStructureEcho? structure = null;

        try
        {
            using var stream = payload.OpenBytes();
            if (payload.Extension is not (".docx" or ".xlsx" or ".pptx" or ".pdf" or ".eml"))
            {
                _ = DecodeText(stream, MaxExtractionCharacters, cancellationToken);
                reopenedOk = deep;
            }
            else if (!deep)
            {
                if (payload.Extension == ".eml")
                {
                    ValidateEmail(stream, cancellationToken);
                }
                else
                {
                    ValidateSignature(stream, payload.Extension);
                }
                reopenedOk = false;
            }
            else
            {
                switch (payload.Extension)
                {
                    case ".pdf":
                        structure = ValidatePdf(stream, warnings, cancellationToken);
                        reopenedOk = true;
                        break;
                    case ".docx":
                        structure = ValidateWordprocessing(stream, errors, cancellationToken, expected as WordContent);
                        reopenedOk = true;
                        break;
                    case ".xlsx":
                        structure = ValidateSpreadsheet(stream, errors, cancellationToken, expected as SheetContent);
                        reopenedOk = true;
                        break;
                    case ".pptx":
                        structure = ValidatePresentation(stream, errors, cancellationToken);
                        reopenedOk = true;
                        break;
                    case ".eml":
                        ValidateEmail(stream, cancellationToken);
                        reopenedOk = true;
                        break;
                }
            }

            if (deep && payload.Extension is ".docx" or ".xlsx" or ".pptx" or ".pdf" or ".eml" or ".txt" or ".csv" or ".tsv")
            {
                using var passiveStream = payload.OpenBytes();
                if (!OpenCodePassiveArtifactValidation.IsPassiveArtifact(passiveStream, payload.Extension))
                {
                    errors.Add(new ArtifactValidationError(
                        "passive_content_rejected",
                        payload.RelativePath,
                        "Document contains active, embedded, external or otherwise non-passive content outside the exportable safe subset."));
                }
            }
        }
        catch (DocumentToolException exception)
        {
            errors.Add(new ArtifactValidationError(
                "document_rejected",
                payload.RelativePath,
                LimitValidationText(exception.Message, 1024)));
        }
        catch (Exception exception) when (exception is not OperationCanceledException)
        {
            var diagnostic = string.Equals(Environment.GetEnvironmentVariable("HUB_AGENTTOOLS_DEBUG_PARSE_ERRORS"), "1", StringComparison.Ordinal)
                ? exception.ToString()
                : exception.GetType().Name + ": document could not be parsed.";
            errors.Add(new ArtifactValidationError(
                "parse_failed",
                payload.RelativePath,
                LimitValidationText(diagnostic, 1024)));
        }

        return new ValidateArtifactResult(
            payload.RelativePath,
            FormatName(payload.Extension),
            errors.Count == 0,
            reopenedOk,
            errors,
            warnings,
            payload.SizeBytes,
            payload.Sha256,
            structure);
    }

    internal async Task<CreateArtifactResult> ValidateCreatedArtifactAsync(
        string path, CancellationToken cancellationToken, CreatedContent? expected = null)
    {
        var validation = await ValidateArtifactCoreAsync(path, deep: true, cancellationToken, expected);
        var errors = validation.Errors.ToList();
        if (expected is WordContent && validation.Format != "docx" || expected is SheetContent && validation.Format != "xlsx")
            errors.Add(Mismatch("document format"));
        if (validation.SizeBytes > MaxExportArtifactBytes)
        {
            errors.Add(new ArtifactValidationError(
                "artifact_too_large",
                validation.Path,
                $"Generated artifacts are limited to {MaxExportArtifactBytes} bytes because the brokered Desktop transfer is bounded to 8 MiB."));
        }

        var valid = validation.Valid && errors.Count == 0;
        return new CreateArtifactResult(
            validation.Path,
            validation.Format,
            valid,
            validation.ReopenedOk,
            validation.SizeBytes,
            validation.Sha256,
            errors,
            validation.Warnings,
            valid ? CreateDownloadMetadata(validation.Path, validation.SizeBytes) : null,
            validation.Structure)
        {
            ContentVerified = expected is null ? null : valid && validation.ReopenedOk,
        };
    }

    private static CreateArtifactDownload? CreateDownloadMetadata(string path, long sizeBytes)
    {
        const string prefix = "output/";
        if (!path.StartsWith(prefix, StringComparison.Ordinal))
        {
            return null;
        }

        var name = path[prefix.Length..];
        if (name.Length is <= 4 or > 100 || !char.IsAsciiLetterOrDigit(name[0]))
        {
            return null;
        }

        var extension = Path.GetExtension(name);
        var mime = extension switch
        {
            ".docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            ".xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            ".pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            ".pdf" => "application/pdf",
            ".txt" => "text/plain; charset=utf-8",
            ".csv" => "text/csv; charset=utf-8",
            ".tsv" => "text/tab-separated-values; charset=utf-8",
            ".eml" => "message/rfc822",
            _ => null,
        };
        if (mime is null)
        {
            return null;
        }

        var stem = name[..^extension.Length];
        if (stem.Length == 0 || stem.Any(ch => !char.IsAsciiLetterOrDigit(ch) && ch is not ('-' or '_')))
        {
            return null;
        }

        return new CreateArtifactDownload(
            "file",
            $"https://hub-opencode.local/api/hub-documents/download?name={name}",
            mime,
            name,
            sizeBytes);
    }

    private static IReadOnlyList<string> ValidateGeneratedParagraphs(string title, IReadOnlyList<string>? paragraphs)
    {
        ValidateGeneratedText(title, MaxTitleCharacters, nameof(title), allowEmpty: false);
        if (paragraphs is null)
        {
            return Array.Empty<string>();
        }

        if (paragraphs.Count > MaxGeneratedParagraphs)
        {
            throw new DocumentToolException($"create_docx is limited to {MaxGeneratedParagraphs} paragraphs.");
        }

        var normalized = new string[paragraphs.Count];
        var totalChars = title.Length;
        for (var index = 0; index < paragraphs.Count; index++)
        {
            var paragraph = paragraphs[index];
            ValidateGeneratedText(paragraph, 10_000, nameof(paragraphs), allowEmpty: true);
            totalChars += paragraph.Length;
            if (totalChars > MaxGeneratedTextCharacters)
            {
                throw new DocumentToolException($"Generated document text is limited to {MaxGeneratedTextCharacters} characters.");
            }

            normalized[index] = paragraph;
        }

        return normalized;
    }

    private static IReadOnlyList<DocumentTableInput> ValidateGeneratedTables(IReadOnlyList<DocumentTableInput>? tables)
    {
        if (tables is null)
        {
            return Array.Empty<DocumentTableInput>();
        }

        if (tables.Count > MaxGeneratedTables)
        {
            throw new DocumentToolException($"create_docx is limited to {MaxGeneratedTables} tables.");
        }

        var totalCells = 0;
        var totalChars = 0;
        foreach (var table in tables)
        {
            if (table.Rows is null || table.Rows.Count == 0)
            {
                throw new DocumentToolException("Generated tables must contain at least one row.");
            }

            if (table.Rows.Count > MaxGeneratedRows)
            {
                throw new DocumentToolException($"Generated tables are limited to {MaxGeneratedRows} rows.");
            }

            foreach (var row in table.Rows)
            {
                if (row is null || row.Count == 0 || row.Count > MaxTableColumns)
                {
                    throw new DocumentToolException($"Generated table rows must contain 1..{MaxTableColumns} cells.");
                }

                totalCells += row.Count;
                if (totalCells > MaxGeneratedCells)
                {
                    throw new DocumentToolException($"Generated documents are limited to {MaxGeneratedCells} table cells.");
                }

                foreach (var cell in row)
                {
                    ValidateGeneratedText(cell, MaxCellCharacters, "table cell", allowEmpty: true);
                    totalChars += cell.Length;
                    if (totalChars > MaxGeneratedTextCharacters)
                    {
                        throw new DocumentToolException($"Generated table text is limited to {MaxGeneratedTextCharacters} characters.");
                    }
                }
            }
        }

        return tables;
    }

    private static IReadOnlyList<IReadOnlyList<string>> ValidateSpreadsheetRows(IReadOnlyList<IReadOnlyList<string>> rows)
    {
        if (rows is null || rows.Count == 0)
        {
            throw new DocumentToolException("create_xlsx requires at least one row.");
        }

        if (rows.Count > MaxGeneratedRows)
        {
            throw new DocumentToolException($"create_xlsx is limited to {MaxGeneratedRows} rows.");
        }

        var totalCells = 0;
        var totalChars = 0;
        foreach (var row in rows)
        {
            if (row is null || row.Count == 0 || row.Count > MaxTableColumns)
            {
                throw new DocumentToolException($"Spreadsheet rows must contain 1..{MaxTableColumns} cells.");
            }

            totalCells += row.Count;
            if (totalCells > MaxGeneratedCells)
            {
                throw new DocumentToolException($"create_xlsx is limited to {MaxGeneratedCells} populated cells.");
            }

            foreach (var cell in row)
            {
                ValidateGeneratedText(cell, MaxCellCharacters, "spreadsheet cell", allowEmpty: true);
                totalChars += cell.Length;
                if (totalChars > MaxGeneratedTextCharacters)
                {
                    throw new DocumentToolException($"Spreadsheet text is limited to {MaxGeneratedTextCharacters} characters.");
                }
            }
        }

        return rows;
    }

    private static void ValidateGeneratedText(string? value, int maxChars, string fieldName, bool allowEmpty)
    {
        if (value is null || !allowEmpty && string.IsNullOrWhiteSpace(value))
        {
            throw new DocumentToolException($"{fieldName} is required.");
        }

        if ((value?.Length ?? 0) > maxChars)
        {
            throw new DocumentToolException($"{fieldName} is limited to {maxChars} characters.");
        }

        if (value is not null && value.Any(character => char.IsControl(character) && character is not '\t' and not '\r' and not '\n'))
        {
            throw new DocumentToolException($"{fieldName} contains unsupported control characters.");
        }
    }

    private static string ValidateSheetName(string sheetName)
    {
        ValidateGeneratedText(sheetName, 31, nameof(sheetName), allowEmpty: false);
        if (sheetName.IndexOfAny(['[', ']', ':', '*', '?', '/', '\\']) >= 0 ||
            sheetName.StartsWith('\'') ||
            sheetName.EndsWith('\''))
        {
            throw new DocumentToolException("sheetName is not a valid Excel worksheet name.");
        }

        return sheetName;
    }

    private static HashSet<int> ValidateNumericColumns(IReadOnlyList<int>? numericColumns)
    {
        var result = new HashSet<int>();
        if (numericColumns is null)
        {
            return result;
        }

        foreach (var column in numericColumns)
        {
            if (column < 1 || column > MaxTableColumns)
            {
                throw new DocumentToolException($"numericColumns entries must be 1-based column numbers in the range 1..{MaxTableColumns}.");
            }

            result.Add(column);
        }

        return result;
    }

    private static void Grid(IXLRange range)
    {
        var border = range.Style.Border;
        border.InsideBorder = XLBorderStyleValues.Thin;
        border.OutsideBorder = XLBorderStyleValues.Thin;
        border.InsideBorderColor = XLColor.FromHtml("#899FB5");
        border.OutsideBorderColor = XLColor.FromHtml("#899FB5");
    }

    private static W.TableProperties CreateBorderedTableProperties()
    {
        return new W.TableProperties(
            new W.TableWidth { Width = "5000", Type = W.TableWidthUnitValues.Pct },
            new W.TableBorders(
                new W.TopBorder { Val = W.BorderValues.Single, Size = 6U, Color = "899FB5" },
                new W.LeftBorder { Val = W.BorderValues.Single, Size = 6U, Color = "899FB5" },
                new W.BottomBorder { Val = W.BorderValues.Single, Size = 6U, Color = "899FB5" },
                new W.RightBorder { Val = W.BorderValues.Single, Size = 6U, Color = "899FB5" },
                new W.InsideHorizontalBorder { Val = W.BorderValues.Single, Size = 6U, Color = "899FB5" },
                new W.InsideVerticalBorder { Val = W.BorderValues.Single, Size = 6U, Color = "899FB5" }));
    }

    private static byte[] BuildDocx(string title, IReadOnlyList<string> paragraphs, IReadOnlyList<DocumentTableInput> tables)
    {
        using var memory = new MemoryStream();
        using (var document = WordprocessingDocument.Create(memory, WordprocessingDocumentType.Document))
        {
            var mainPart = document.AddMainDocumentPart();
            mainPart.Document = new DocumentFormat.OpenXml.Wordprocessing.Document(new DocumentFormat.OpenXml.Wordprocessing.Body());
            var body = mainPart.Document.Body!;
            body.Append(CreateWordParagraph(title, bold: true));
            foreach (var paragraph in paragraphs)
            {
                body.Append(CreateWordParagraph(paragraph, bold: false));
            }

            foreach (var tableInput in tables)
            {
                var table = new WordprocessingTable();
                table.Append(CreateBorderedTableProperties());
                var grid = new DocumentFormat.OpenXml.Wordprocessing.TableGrid();
                var maximumColumns = tableInput.Rows.Max(row => row.Count);
                var columnWidth = Math.Max(1200, 9000 / Math.Max(1, maximumColumns)).ToString(CultureInfo.InvariantCulture);
                for (var column = 0; column < maximumColumns; column++)
                {
                    grid.Append(new DocumentFormat.OpenXml.Wordprocessing.GridColumn { Width = columnWidth });
                }

                table.Append(grid);
                for (var rowIndex = 0; rowIndex < tableInput.Rows.Count; rowIndex++)
                {
                    var headerRow = rowIndex == 0;
                    var row = new DocumentFormat.OpenXml.Wordprocessing.TableRow();
                    if (headerRow)
                    {
                        // Row properties must precede every cell: the row is still empty here.
                        row.Append(new DocumentFormat.OpenXml.Wordprocessing.TableRowProperties(
                            new DocumentFormat.OpenXml.Wordprocessing.TableHeader()));
                    }

                    foreach (var cellInput in tableInput.Rows[rowIndex])
                    {
                        var cell = new DocumentFormat.OpenXml.Wordprocessing.TableCell(CreateWordParagraph(cellInput, bold: headerRow));
                        if (headerRow)
                        {
                            // Cell properties belong before the paragraph the cell was created with.
                            cell.PrependChild(new DocumentFormat.OpenXml.Wordprocessing.TableCellProperties(
                                new DocumentFormat.OpenXml.Wordprocessing.Shading
                                {
                                    Val = DocumentFormat.OpenXml.Wordprocessing.ShadingPatternValues.Clear,
                                    Fill = "DCE6F1",
                                }));
                        }

                        row.Append(cell);
                    }

                    table.Append(row);
                }

                body.Append(table);
            }

            mainPart.Document.Save();
        }

        return memory.ToArray();
    }

    private static DocumentFormat.OpenXml.Wordprocessing.Paragraph CreateWordParagraph(string value, bool bold)
    {
        var run = new DocumentFormat.OpenXml.Wordprocessing.Run();
        if (bold)
        {
            run.RunProperties = new DocumentFormat.OpenXml.Wordprocessing.RunProperties(new DocumentFormat.OpenXml.Wordprocessing.Bold());
        }

        run.Append(new WordprocessingText(value) { Space = SpaceProcessingModeValues.Preserve });
        return new DocumentFormat.OpenXml.Wordprocessing.Paragraph(run);
    }

    private static byte[] BuildXlsx(string sheetName, IReadOnlyList<IReadOnlyList<string>> rows, HashSet<int> numericColumns, bool hasHeader, string? decimalSeparator = null)
    {
        using var memory = new MemoryStream();
        using (var workbook = new XLWorkbook())
        {
            var worksheet = workbook.AddWorksheet(sheetName);
            var maximumColumn = rows.Max(row => row.Count);
            for (var rowIndex = 0; rowIndex < rows.Count; rowIndex++)
            {
                var row = rows[rowIndex];
                for (var columnIndex = 0; columnIndex < row.Count; columnIndex++)
                {
                    var text = row[columnIndex];
                    if (string.IsNullOrEmpty(text))
                    {
                        continue;
                    }

                    var cell = worksheet.Cell(rowIndex + 1, columnIndex + 1);
                    var isHeaderRow = hasHeader && rowIndex == 0;
                    if (!isHeaderRow && numericColumns.Contains(columnIndex + 1))
                    {
                        var comma = decimalSeparator == ",";
                        var numeric = comma ? text.Replace(',', '.') : text;
                        if ((comma && text.Contains('.')) || !InvariantNumericPattern.IsMatch(numeric) ||
                            !decimal.TryParse(numeric, NumberStyles.AllowLeadingSign | NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture, out var number))
                        {
                            if (comma)
                                throw new DocumentToolException($"Cell R{rowIndex + 1}C{columnIndex + 1} must use a decimal comma without grouping.");
                            throw new DocumentToolException($"Cell R{rowIndex + 1}C{columnIndex + 1} must use strict invariant numeric format such as '1234.56' when its column is marked numeric.");
                        }

                        if (decimalSeparator is not null)
                        {
                            // Do not turn a long identifier into a rounded Excel value, or a very small amount into zero.
                            var point = numeric.IndexOf('.');
                            if ((point >= 0 && numeric.Length - point - 1 > 28) || numeric.Replace(".", "").TrimStart('-', '0').Length > 15)
                                throw new DocumentToolException($"Cell R{rowIndex + 1}C{columnIndex + 1} exceeds numeric import precision. Preserve this column as text.");
                        }
                        cell.Value = number;
                    }
                    else
                    {
                        // ClosedXML consumes the first apostrophe as Excel's text prefix.
                        cell.Value = text.StartsWith('\'') ? "'" + text : text;
                    }
                }
            }

            if (rows.Count > 0)
            {
                // Borders belong to the exact populated rectangle of the table —
                // never to whole columns or an unbounded sparse region. When the
                // full rectangle would exceed the generated-cell budget the rows
                // are ragged: border each row's own populated span instead.
                if ((long)rows.Count * maximumColumn <= MaxGeneratedCells)
                {
                    Grid(worksheet.Range(1, 1, rows.Count, maximumColumn));
                }
                else
                {
                    for (var rowIndex = 0; rowIndex < rows.Count; rowIndex++)
                    {
                        if (rows[rowIndex].Count > 0)
                        {
                            Grid(worksheet.Range(rowIndex + 1, 1, rowIndex + 1, rows[rowIndex].Count));
                        }
                    }
                }
            }

            if (hasHeader)
            {
                // The header styling stops at the table's last column: a whole-row
                // style would repaint the rest of the sheet and override cells.
                var header = worksheet.Range(1, 1, 1, maximumColumn);
                header.Style.Font.Bold = true;
                header.Style.Font.FontColor = XLColor.White;
                header.Style.Fill.BackgroundColor = XLColor.FromHtml("#1F3864");
                header.Style.Alignment.WrapText = true;
                worksheet.SheetView.Freeze(1, 0);
            }

            for (var column = 1; column <= maximumColumn; column++)
            {
                worksheet.Column(column).AdjustToContents(12d, 50d);
            }
            workbook.SaveAs(memory);
        }

        return memory.ToArray();
    }

    private async Task<T> RunExclusiveAsync<T>(Func<Task<T>> operation, CancellationToken cancellationToken)
    {
        await _operationLock.WaitAsync(cancellationToken);
        try
        {
            return await operation();
        }
        finally
        {
            _operationLock.Release();
        }
    }

    private WorkspaceFile ResolveDocument(string path)
    {
        return _workspace.ResolveExistingFile(path, SupportedExtensions);
    }

    private static int ValidateCharLimit(int value)
    {
        if (value < MinChars || value > MaxChars)
        {
            throw new DocumentToolException($"Character limit must be between {MinChars} and {MaxChars}.");
        }

        return value;
    }

    private async Task<LoadedDocument> LoadDocumentAsync(string path, CancellationToken cancellationToken, bool pdfScope = false)
    {
        var file = pdfScope
            ? _workspace.ResolveExistingFile(path, PdfSupportedExtensions)
            : ResolveDocument(path);

        // The freeze-hold stream is opened with FileShare.Read, which denies write access to any
        // other opener for as long as the handle lives, and workspace writes are write-once
        // (CreateNew temp file + move without overwrite). While the hold is open the staged bytes
        // are therefore frozen at the OS level, so the hash computed here, every parse pass and
        // the independent OCR hash re-verify all observe exactly the same content without ever
        // materializing a full in-memory copy of the document.
        var hold = _workspace.OpenRead(file);
        try
        {
            using var sha = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            var buffer = new byte[81920];
            long total = 0;
            int read;
            while ((read = await hold.ReadAsync(buffer.AsMemory(0, buffer.Length), cancellationToken)) > 0)
            {
                sha.AppendData(buffer, 0, read);
                total += read;
            }

            if (total != file.LengthBytes)
            {
                throw new WorkspaceAccessException("Document size changed while reading the staged file.");
            }

            return new LoadedDocument(
                file.RelativePath,
                file.Extension,
                total,
                Convert.ToHexString(sha.GetHashAndReset()).ToLowerInvariant(),
                hold,
                () => _workspace.OpenRead(file));
        }
        catch
        {
            hold.Dispose();
            throw;
        }
    }

    private sealed class LoadedDocument : IDisposable
    {
        private readonly FileStream _freezeHold;
        private readonly Func<Stream> _openStream;

        public LoadedDocument(
            string relativePath,
            string extension,
            long sizeBytes,
            string sha256,
            FileStream freezeHold,
            Func<Stream> openStream)
        {
            RelativePath = relativePath;
            Extension = extension;
            SizeBytes = sizeBytes;
            Sha256 = sha256;
            _freezeHold = freezeHold;
            _openStream = openStream;
        }

        public string RelativePath { get; }

        public string Extension { get; }

        public long SizeBytes { get; }

        public string Sha256 { get; }

        public Stream OpenBytes() => _openStream();

        public byte[] ReadAllBytes()
        {
            using var stream = _openStream();
            var bytes = new byte[checked((int)SizeBytes)];
            stream.ReadExactly(bytes, 0, bytes.Length);
            if (stream.ReadByte() != -1)
            {
                throw new WorkspaceAccessException("Document size changed while reading the staged file.");
            }

            return bytes;
        }

        public void Dispose() => _freezeHold.Dispose();
    }

    private static PdfDocument OpenPdf(Stream stream, out BoundedPdfFilterProvider filterProvider)
    {
        filterProvider = new BoundedPdfFilterProvider();
        var document = PdfDocument.Open(stream, new ParsingOptions
        {
            FilterProvider = filterProvider,
        });
        try
        {
            ValidatePdfResourceBoundaries(document, filterProvider);
            return document;
        }
        catch
        {
            document.Dispose();
            throw;
        }
    }

    private static void ValidatePdfResourceBoundaries(PdfDocument document, BoundedPdfFilterProvider filterProvider)
    {
        if (!document.Structure.Catalog.CatalogDictionary.TryGet(NameToken.Pages, out var pagesToken))
        {
            throw new DocumentToolException("PDF document has no page tree root.");
        }

        var tokenCache = new Dictionary<IndirectReference, IToken>();
        var root = ResolvePdfToken(document, pagesToken, tokenCache);
        if (root.Token is not DictionaryToken rootDictionary)
        {
            throw new DocumentToolException("PDF document has invalid page tree root metadata.");
        }

        var visitedNodes = new HashSet<IndirectReference>();
        if (root.Reference.HasValue)
        {
            visitedNodes.Add(root.Reference.Value);
        }

        var pending = new Queue<(DictionaryToken Dictionary, int Depth)>();
        pending.Enqueue((rootDictionary, 0));
        var inspectedNodes = 0;
        var totalContentReferences = 0;
        long totalRawContentStreamBytes = 0;
        var totalContentTokens = 0;
        while (pending.Count > 0)
        {
            var (nodeDictionary, depth) = pending.Dequeue();
            inspectedNodes++;
            if (depth > MaxPdfPageTreeDepth || inspectedNodes > MaxPdfPageTreeNodes)
            {
                throw new DocumentToolException("PDF page tree exceeds the structural complexity limit.");
            }

            var isPage = false;
            if (nodeDictionary.TryGet(NameToken.Type, out var typeToken))
            {
                var resolvedType = ResolvePdfToken(document, typeToken, tokenCache).Token;
                isPage = resolvedType is NameToken name && name == NameToken.Page;
            }

            if (!isPage && nodeDictionary.TryGet(NameToken.Kids, out var kidsToken))
            {
                if (ResolvePdfToken(document, kidsToken, tokenCache).Token is not ArrayToken kids)
                {
                    throw new DocumentToolException("PDF page tree has invalid kids metadata.");
                }

                if (kids.Length > MaxPdfPageTreeNodes - inspectedNodes)
                {
                    throw new DocumentToolException("PDF page tree exceeds the structural complexity limit.");
                }

                foreach (var kidToken in kids.Data)
                {
                    var kid = ResolvePdfToken(document, kidToken, tokenCache);
                    if (kid.Token is not DictionaryToken kidDictionary)
                    {
                        throw new DocumentToolException("PDF page tree contains an invalid child node.");
                    }

                    if (kid.Reference.HasValue && !visitedNodes.Add(kid.Reference.Value))
                    {
                        throw new DocumentToolException("PDF page tree contains a repeated or cyclic node reference.");
                    }

                    pending.Enqueue((kidDictionary, depth + 1));
                }

                continue;
            }

            ValidatePdfPageContents(
                document,
                nodeDictionary,
                tokenCache,
                filterProvider,
                ref totalContentReferences,
                ref totalRawContentStreamBytes,
                ref totalContentTokens);
        }
    }

    private static void ValidatePdfPageContents(
        PdfDocument document,
        DictionaryToken pageDictionary,
        Dictionary<IndirectReference, IToken> tokenCache,
        BoundedPdfFilterProvider filterProvider,
        ref int totalContentReferences,
        ref long totalRawContentStreamBytes,
        ref int totalContentTokens)
    {
        if (!pageDictionary.TryGet(NameToken.Contents, out var contentsToken))
        {
            return;
        }

        var contents = ResolvePdfToken(document, contentsToken, tokenCache).Token;
        if (contents is ArrayToken contentArray)
        {
            if (contentArray.Length > MaxPdfContentReferencesPerPage)
            {
                throw new DocumentToolException("PDF page content exceeds the stream-count limit.");
            }

            foreach (var item in contentArray.Data)
            {
                AccountPdfContentStream(document, item, tokenCache, filterProvider, ref totalContentReferences, ref totalRawContentStreamBytes, ref totalContentTokens);
            }

            return;
        }

        AccountPdfContentStream(document, contentsToken, tokenCache, filterProvider, ref totalContentReferences, ref totalRawContentStreamBytes, ref totalContentTokens);
    }

    private static void AccountPdfContentStream(
        PdfDocument document,
        IToken contentToken,
        Dictionary<IndirectReference, IToken> tokenCache,
        BoundedPdfFilterProvider filterProvider,
        ref int totalContentReferences,
        ref long totalRawContentStreamBytes,
        ref int totalContentTokens)
    {
        var resolved = ResolvePdfToken(document, contentToken, tokenCache);
        if (resolved.Token is not StreamToken stream)
        {
            throw new DocumentToolException("PDF page content does not resolve to a stream.");
        }

        totalContentReferences++;
        if (totalContentReferences > MaxPdfContentReferencesTotal)
        {
            throw new DocumentToolException("PDF page content exceeds the total stream-count limit.");
        }

        var rawBytes = (long)stream.Data.Length;
        if (rawBytes > MaxPdfRawContentStreamBytesPerStream)
        {
            throw new DocumentToolException("PDF page content stream exceeds the raw stream-size limit.");
        }

        if (rawBytes > MaxPdfRawContentStreamBytes - totalRawContentStreamBytes)
        {
            throw new DocumentToolException("PDF page content exceeds the total raw stream-size limit.");
        }

        totalRawContentStreamBytes += rawBytes;
        ValidatePdfContentStream(stream, filterProvider, ref totalContentTokens);
    }

    private static void ValidatePdfContentStream(StreamToken stream, BoundedPdfFilterProvider filterProvider, ref int totalContentTokens)
    {
        Memory<byte> decoded;
        try
        {
            decoded = stream.Decode(filterProvider);
        }
        catch (Exception exception) when (exception is not DocumentToolException and not OperationCanceledException)
        {
            throw new DocumentToolException("PDF content stream cannot be decoded within the bounded filters.", exception);
        }

        var span = decoded.Span;
        var index = 0;
        var streamTokens = 0;
        static bool IsWhiteSpace(byte value) => value is 0 or 9 or 10 or 12 or 13 or 32;
        static bool IsDelimiter(byte value) => value is (byte)'(' or (byte)')' or (byte)'<' or (byte)'>' or (byte)'[' or (byte)']' or (byte)'{' or (byte)'}' or (byte)'/' or (byte)'%';

        static void CountToken(ref int streamTokens, ref int totalContentTokens)
        {
            streamTokens++;
            totalContentTokens++;
            if (streamTokens > MaxPdfContentTokensPerStream || totalContentTokens > MaxPdfContentTokensTotal)
            {
                throw new DocumentToolException("PDF page content exceeds the operator-token budget.");
            }
        }

        while (index < span.Length)
        {
            var current = span[index];
            if (IsWhiteSpace(current))
            {
                index++;
                continue;
            }

            if (current == (byte)'%')
            {
                while (index < span.Length && span[index] is not ((byte)'\r') && span[index] is not ((byte)'\n')) index++;
                continue;
            }

            if (current == (byte)'(')
            {
                index++;
                var depth = 1;
                while (index < span.Length && depth != 0)
                {
                    var value = span[index++];
                    if (value == (byte)'\\' && index < span.Length)
                    {
                        index++;
                        continue;
                    }
                    if (value == (byte)'(') depth++;
                    if (value == (byte)')') depth--;
                    if (depth > 64) throw new DocumentToolException("PDF content contains an excessively nested string.");
                }
                if (depth != 0) throw new DocumentToolException("PDF content contains an unterminated string.");
                CountToken(ref streamTokens, ref totalContentTokens);
                continue;
            }

            if (current == (byte)'<')
            {
                if (index + 1 < span.Length && span[index + 1] == (byte)'<')
                {
                    index += 2;
                    CountToken(ref streamTokens, ref totalContentTokens);
                    continue;
                }
                index++;
                while (index < span.Length && span[index] != (byte)'>') index++;
                if (index == span.Length) throw new DocumentToolException("PDF content contains an unterminated hexadecimal string.");
                index++;
                CountToken(ref streamTokens, ref totalContentTokens);
                continue;
            }

            var start = index;
            if (current == (byte)'/')
            {
                index++;
                while (index < span.Length && !IsWhiteSpace(span[index]) && !IsDelimiter(span[index])) index++;
            }
            else
            {
                while (index < span.Length && !IsWhiteSpace(span[index]) && !IsDelimiter(span[index])) index++;
                if (index == start) index++;
            }

            if (index - start == 2 && span[start] == (byte)'B' && span[start + 1] == (byte)'I')
            {
                throw new DocumentToolException("PDF inline images are not supported by the bounded text extractor.");
            }
            CountToken(ref streamTokens, ref totalContentTokens);
        }
    }

    private static (IToken Token, IndirectReference? Reference) ResolvePdfToken(
        PdfDocument document,
        IToken token,
        Dictionary<IndirectReference, IToken> tokenCache)
    {
        IndirectReference? firstReference = null;
        var chain = new HashSet<IndirectReference>();
        for (var depth = 0; depth < 32; depth++)
        {
            if (token is not IndirectReferenceToken referenceToken)
            {
                return (token, firstReference);
            }

            var reference = referenceToken.Data;
            firstReference ??= reference;
            if (!chain.Add(reference))
            {
                throw new DocumentToolException("PDF object metadata contains a cyclic indirect reference.");
            }

            if (!tokenCache.TryGetValue(reference, out var cachedToken))
            {
                var objectToken = document.Structure.TokenScanner.Get(reference);
                if (objectToken is null)
                {
                    throw new DocumentToolException("PDF object metadata references a missing object.");
                }

                cachedToken = objectToken.Data;
                tokenCache[reference] = cachedToken;
            }

            token = cachedToken;
        }

        throw new DocumentToolException("PDF object metadata exceeds the indirect-reference depth limit.");
    }
    private static (string Text, int Pages, bool Truncated) ExtractPdfText(Stream stream, List<string> warnings, CancellationToken cancellationToken)
    {
        using var document = OpenPdf(stream, out _);
        var builder = new BoundedTextBuilder();
        var totalPages = document.NumberOfPages;
        var pagesToScan = Math.Min(totalPages, MaxPdfPagesPerScan);
        var extractedChars = 0;

        for (var pageNumber = 1; pageNumber <= pagesToScan; pageNumber++)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (builder.Truncated)
            {
                break;
            }

            var page = document.GetPage(pageNumber);
            var text = ContentOrderTextExtractor.GetText(page) ?? string.Empty;
            extractedChars += text.Length;
            builder.AppendLine(text);
        }

        var truncated = totalPages > pagesToScan || builder.Truncated;
        if (totalPages > pagesToScan)
        {
            warnings.Add($"extraction_truncated: PDF scan limited to the first {MaxPdfPagesPerScan} of {totalPages} pages.");
        }

        if (builder.Truncated)
        {
            warnings.Add($"extraction_truncated: text output limited to {MaxExtractionCharacters} characters.");
        }

        if (extractedChars == 0)
        {
            warnings.Add("needs_ocr: PDF has no extractable text layer.");
        }

        return (builder.ToString(), pagesToScan, truncated);
    }

    private static (string Text, int Sections, int TablesCount, bool Truncated) ExtractDocxText(
        Stream stream, List<string> warnings, CancellationToken cancellationToken)
    {
        ValidateOpenXmlBudget(stream);
        using var document = WordprocessingDocument.Open(stream, isEditable: false, openSettings: CreateOpenXmlOpenSettings());
        var body = document.MainDocumentPart?.Document?.Body ?? throw new DocumentToolException("DOCX document has no body.");
        var builder = new BoundedTextBuilder();
        var tablesCount = 0;
        var rowsTotal = 0;
        var truncated = false;

        var clippedCells = false;
        void AppendBlock(DocumentFormat.OpenXml.OpenXmlElement block)
        {
            if (block is DocumentFormat.OpenXml.Wordprocessing.Paragraph paragraph)
            {
                var text = WordParagraphText(paragraph, includeEmbedded: true);
                if (!string.IsNullOrWhiteSpace(text))
                {
                    builder.AppendLine(text.TrimEnd());
                }

                return;
            }

            if (block is WordprocessingTable table)
            {
                if (tablesCount >= MaxExtractedTables)
                {
                    truncated = true;
                    warnings.Add($"extraction_truncated: DOCX table scan limited to {MaxExtractedTables} tables.");
                    return;
                }

                tablesCount++;
                foreach (var row in WordChildren<W.TableRow>(table))
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    if (rowsTotal >= MaxTableRowsTotal || builder.Truncated)
                    {
                        truncated = true;
                        break;
                    }

                    var tableCells = WordChildren<W.TableCell>(row).ToArray();
                    if (tableCells.Length > MaxTableColumns)
                    {
                        truncated = true;
                    }

                    var cells = ReadWordCells(tableCells, ref clippedCells);
                    rowsTotal++;
                    builder.AppendLine(string.Join('\t', cells));
                }

                return;
            }

            foreach (var child in block.ChildElements)
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (builder.Truncated || truncated)
                {
                    break;
                }

                AppendBlock(child);
            }
        }

        foreach (var block in body.ChildElements)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (builder.Truncated || truncated)
            {
                break;
            }

            AppendBlock(block);
        }

        if (rowsTotal >= MaxTableRowsTotal)
        {
            warnings.Add($"extraction_truncated: DOCX table scan limited to {MaxTableRowsTotal} rows.");
        }

        if (builder.Truncated)
        {
            warnings.Add($"extraction_truncated: text output limited to {MaxExtractionCharacters} characters.");
        }

        if (clippedCells)
            warnings.Add($"cell_text_truncated: DOCX table cells limited to {MaxCellCharacters} characters. Use findText or paragraphRange.");
        return (builder.ToString(), 1, tablesCount, truncated || clippedCells || builder.Truncated);
    }

    private static (string Text, int Sheets, int TablesCount, bool Truncated) ExtractXlsxText(
        Stream stream, List<string> warnings, CancellationToken cancellationToken, string? selection)
    {
        ValidateOpenXmlBudget(stream);
        using var workbook = SpreadsheetDocument.Open(stream, isEditable: false, openSettings: CreateOpenXmlOpenSettings());
        var workbookPart = GetWorkbookPart(workbook);
        var sharedStrings = ReadXlsxSharedStrings(workbookPart);
        var builder = new BoundedTextBuilder();
        var sheets = 0;
        var tablesCount = 0;
        var rowsTotal = 0;
        var formulaCells = 0;
        var missingCaches = 0;
        var truncated = false;
        var worksheets = selection is null
            ? EnumerateXlsxSheets(workbookPart)
            : [SelectWorksheet(workbookPart, selection)];

        foreach (var (name, worksheet) in worksheets)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (sheets >= MaxXlsxSheets || rowsTotal >= MaxTableRowsTotal || builder.Truncated)
            {
                truncated = true;
                break;
            }

            sheets++;
            var wroteHeader = false;
            var rows = GetXlsxRows(worksheet);
            var firstUsedColumn = GetFirstXlsxColumn(rows, cancellationToken);
            foreach (var row in rows)
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (!wroteHeader)
                {
                    tablesCount++;
                    builder.AppendLine("# " + name);
                    wroteHeader = true;
                }

                if (rowsTotal >= MaxTableRowsTotal || builder.Truncated)
                {
                    truncated = true;
                    break;
                }

                var values = ReadBoundedXlsxRowValues(row, sharedStrings, ref formulaCells, ref missingCaches, out var columnsTruncated, firstUsedColumn);
                truncated |= columnsTruncated;
                rowsTotal++;
                builder.AppendLine(string.Join('\t', values).TrimEnd());
            }
        }

        if (sheets >= MaxXlsxSheets)
        {
            warnings.Add($"extraction_truncated: XLSX scan limited to {MaxXlsxSheets} sheets.");
        }

        if (rowsTotal >= MaxTableRowsTotal)
        {
            warnings.Add($"extraction_truncated: XLSX scan limited to {MaxTableRowsTotal} rows.");
        }

        if (builder.Truncated)
        {
            warnings.Add($"extraction_truncated: text output limited to {MaxExtractionCharacters} characters.");
        }

        AddFormulaWarning(warnings, formulaCells, missingCaches);
        return (builder.ToString(), sheets, tablesCount, truncated || builder.Truncated);
    }

    private static (string Text, int Slides, int TablesCount, bool Truncated) ExtractPptxText(
        Stream stream, List<string> warnings, CancellationToken cancellationToken, string? selection)
    {
        ValidateOpenXmlBudget(stream);
        using var document = PresentationDocument.Open(stream, isEditable: false, openSettings: CreateOpenXmlOpenSettings());
        var presentationPart = document.PresentationPart ?? throw new DocumentToolException("PPTX presentation has no presentation part.");
        var slideIds = presentationPart.Presentation?.SlideIdList?.Elements<Presentation.SlideId>().ToArray() ?? [];
        var builder = new BoundedTextBuilder();
        var slides = 0;
        var tablesCount = 0;
        var truncated = false;
        var notesOmitted = false;

        var numbers = selection is null
            ? Enumerable.Range(1, slideIds.Length)
            : ParsePageRanges(selection, slideIds.Length, slides: true).Distinct().Order();
        foreach (var number in numbers)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var slideId = slideIds[number - 1];
            if (slides >= MaxPptxSlidesPerScan || builder.Truncated)
            {
                truncated = true;
                break;
            }

            var relationshipId = slideId.RelationshipId?.Value;
            if (string.IsNullOrEmpty(relationshipId) || presentationPart.GetPartById(relationshipId) is not SlidePart slidePart)
            {
                truncated = true;
                warnings.Add("extraction_truncated: a PPTX slide relationship could not be resolved.");
                continue;
            }

            slides++;
            builder.AppendLine("# Slide " + number);
            var slide = slidePart.Slide ?? throw new DocumentToolException("PPTX slide part has no slide XML.");
            foreach (var paragraph in slide.Descendants<Drawing.Paragraph>())
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (builder.Truncated)
                {
                    truncated = true;
                    break;
                }

                var text = string.Concat(paragraph.Descendants<Drawing.Text>().Select(node => node.Text));
                if (!string.IsNullOrWhiteSpace(text))
                {
                    builder.AppendLine(text.TrimEnd());
                }
            }

            tablesCount += slide.Descendants<Drawing.Table>().Count();
            notesOmitted |= slidePart.NotesSlidePart?.NotesSlide?.Descendants<Drawing.Text>().Any(node => !string.IsNullOrWhiteSpace(node.Text)) == true;
        }

        if (selection is null && slideIds.Length > MaxPptxSlidesPerScan)
        {
            warnings.Add($"extraction_truncated: PPTX scan limited to {MaxPptxSlidesPerScan} slides.");
        }

        if (tablesCount > MaxExtractedTables)
        {
            warnings.Add($"extraction_truncated: PPTX table count exceeds {MaxExtractedTables}; visible table text is still extracted in slide order.");
            truncated = true;
        }

        if (notesOmitted)
        {
            warnings.Add("pptx_notes_omitted: speaker notes are not included in PPTX text extraction.");
        }

        if (builder.Truncated)
        {
            warnings.Add($"extraction_truncated: text output limited to {MaxExtractionCharacters} characters.");
        }

        return (builder.ToString(), slides, Math.Min(tablesCount, MaxExtractedTables), truncated || builder.Truncated);
    }

    private static void ExtractXlsxTables(
        Stream stream,
        string? sheet,
        int maxRows,
        List<DocumentTableResult> tables,
        List<string> warnings,
        TableExtractionBudget budget,
        CancellationToken cancellationToken)
    {
        ValidateOpenXmlBudget(stream);
        using var workbook = SpreadsheetDocument.Open(stream, isEditable: false, openSettings: CreateOpenXmlOpenSettings());
        var workbookPart = GetWorkbookPart(workbook);
        var sharedStrings = ReadXlsxSharedStrings(workbookPart);

        var matched = false;
        var sheetsProcessed = 0;
        var formulaCells = 0;
        var missingCaches = 0;
        var remainingColumns = MaxCountedColumns;
        foreach (var (name, worksheet) in EnumerateXlsxSheets(workbookPart))
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (!string.IsNullOrWhiteSpace(sheet) && !string.Equals(name, sheet, StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }

            matched = true;
            sheetsProcessed++;
            if (sheetsProcessed > MaxXlsxSheets)
            {
                warnings.Add($"table_output_truncated: XLSX scan limited to {MaxXlsxSheets} sheets.");
                break;
            }

            if (!budget.TryAddTable(tables.Count))
            {
                break;
            }

            var missingBefore = missingCaches;
            var rows = new List<IReadOnlyList<string>>();
            var truncated = false;
            var sourceRows = GetXlsxRows(worksheet);
            var firstUsedColumn = GetFirstXlsxColumn(sourceRows, cancellationToken);
            foreach (var row in sourceRows)
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (rows.Count >= maxRows)
                {
                    truncated = true;
                    break;
                }

                var values = ReadBoundedXlsxRowValues(row, sharedStrings, ref formulaCells, ref missingCaches, out var columnsTruncated, firstUsedColumn);
                truncated |= columnsTruncated;
                if (!budget.TryAddRow(values.Length, values.Sum(value => value.Length)))
                {
                    truncated = true;
                    break;
                }

                rows.Add(values);
            }

            var table = new DocumentTableResult(name, rows, rows.Count, truncated);
            if (missingCaches == missingBefore && CountColumns(table, remainingColumns, cancellationToken) is { } counts)
            {
                table = table with { ColumnCounts = counts };
                remainingColumns -= counts.Count;
            }
            tables.Add(table);
            if (budget.Truncated)
            {
                break;
            }
        }

        AddTableBudgetWarning(warnings, budget);
        AddFormulaWarning(warnings, formulaCells, missingCaches);
        if (!string.IsNullOrWhiteSpace(sheet) && !matched)
        {
            warnings.Add($"sheet_not_found: '{sheet}'");
        }
    }

    private static void ExtractDocxTables(
        Stream stream,
        int maxRows,
        List<DocumentTableResult> tables,
        List<string> warnings,
        TableExtractionBudget budget,
        CancellationToken cancellationToken)
    {
        ValidateOpenXmlBudget(stream);
        using var document = WordprocessingDocument.Open(stream, isEditable: false, openSettings: CreateOpenXmlOpenSettings());
        var body = document.MainDocumentPart?.Document?.Body ?? throw new DocumentToolException("DOCX document has no body.");
        var tableIndex = 0;

        foreach (var table in WordChildren<WordprocessingTable>(body))
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (!budget.TryAddTable(tables.Count))
            {
                break;
            }

            tableIndex++;
            var rows = new List<IReadOnlyList<string>>();
            var truncated = false;
            foreach (var row in WordChildren<W.TableRow>(table))
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (rows.Count >= maxRows)
                {
                    truncated = true;
                    break;
                }

                var tableCells = WordChildren<W.TableCell>(row).ToArray();
                var values = ReadWordCells(tableCells, ref truncated);
                if (!budget.TryAddRow(values.Length, values.Sum(value => value.Length)))
                {
                    truncated = true;
                    break;
                }

                rows.Add(values);
                if (tableCells.Length > MaxTableColumns)
                {
                    truncated = true;
                }
            }

            tables.Add(new DocumentTableResult($"table_{tableIndex}", rows, rows.Count, truncated));
            if (budget.Truncated)
            {
                break;
            }
        }

        AddTableBudgetWarning(warnings, budget);
    }

    private static OpenSettings CreateOpenXmlOpenSettings()
    {
        return new OpenSettings
        {
            AutoSave = false,
            MaxCharactersInPart = MaxOpenXmlTextCharacters,
            // OpenXML 3.x otherwise enables its URI-handling writeable-stream feature even for
            // read-only streams, which requires Path.GetTempFileName(). Standard AppContainer path
            // redirection makes that host-shaped temp path invalid. The 2.20 compatibility behavior
            // is sufficient for bounded read-only parsing and avoids any temp-file dependency.
            CompatibilityLevel = CompatibilityLevel.Version_2_20,
        };
    }

    private static void ValidateOpenXmlBudget(Stream stream)
    {
        if (!stream.CanSeek)
        {
            throw new DocumentToolException("Open XML validation requires a seekable document stream.");
        }

        stream.Position = 0;
        ValidateZipCentralDirectoryBudget(stream);
        try
        {
            using var archive = new ZipArchive(stream, ZipArchiveMode.Read, leaveOpen: true);
            if (archive.Entries.Count > MaxOpenXmlEntries)
            {
                throw new DocumentToolException($"Open XML package exceeds the {MaxOpenXmlEntries} entry limit.");
            }

            long totalUncompressedBytes = 0;
            long totalElements = 0;
            long totalNodes = 0;
            long totalAttributes = 0;
            long totalTextCharacters = 0;
            foreach (var entry in archive.Entries)
            {
                if (entry.Length < 0 || entry.CompressedLength < 0)
                {
                    throw new DocumentToolException($"Open XML entry '{entry.FullName}' has invalid negative ZIP metadata.");
                }

                if (entry.Length > MaxOpenXmlEntryUncompressedBytes)
                {
                    throw new DocumentToolException($"Open XML entry '{entry.FullName}' exceeds the uncompressed entry limit.");
                }

                if (entry.Length > MaxOpenXmlTotalUncompressedBytes - totalUncompressedBytes)
                {
                    throw new DocumentToolException("Open XML package exceeds the total uncompressed size limit.");
                }

                var remainingTotalBytes = MaxOpenXmlTotalUncompressedBytes - totalUncompressedBytes;
                if (remainingTotalBytes <= 0)
                {
                    throw new DocumentToolException("Open XML package exceeds the total uncompressed size limit.");
                }

                var entryLimit = Math.Min(MaxOpenXmlEntryUncompressedBytes, remainingTotalBytes);
                // OPC part names are controlled by relationships/content types rather than filename
                // suffixes. Conservatively preflight every entry so XML cannot bypass the budget as `.bin`.
                var actualUncompressedBytes = ScanOpenXmlEntryComplexity(
                    entry,
                    entryLimit,
                    ref totalElements,
                    ref totalNodes,
                    ref totalAttributes,
                    ref totalTextCharacters);
                totalUncompressedBytes += actualUncompressedBytes;
            }
        }
        finally
        {
            stream.Position = 0;
        }
    }

    private static void ValidateZipCentralDirectoryBudget(Stream stream)
    {
        // ZipArchive eagerly materializes every central-directory record before callers can inspect
        // Entries.Count. Scan the already bounded input bytes first so a small archive cannot amplify
        // into millions of managed entry objects. Multi-disk and Zip64 packages are unnecessary for
        // the 64 MiB workspace input limit and are rejected conservatively.
        var length = stream.Length;
        const int maxCommentBytes = 65_535;
        const int eocdFixedBytes = 22;
        if (length < eocdFixedBytes)
        {
            throw new DocumentToolException("Open XML package has no ZIP end-of-central-directory record.");
        }

        var searchBytes = (int)Math.Min(length, eocdFixedBytes + maxCommentBytes);
        var tail = new byte[searchBytes];
        stream.Position = length - searchBytes;
        ReadExact(stream, tail, 0, tail.Length);
        var eocdTailOffset = -1;
        for (var index = tail.Length - eocdFixedBytes; index >= 0; index--)
        {
            if (tail[index] == 0x50 && tail[index + 1] == 0x4b && tail[index + 2] == 0x05 && tail[index + 3] == 0x06)
            {
                eocdTailOffset = index;
                break;
            }
        }

        if (eocdTailOffset < 0)
        {
            throw new DocumentToolException("Open XML package has no ZIP end-of-central-directory record.");
        }

        static ushort ReadUInt16(byte[] bytes, int offset) => (ushort)(bytes[offset] | (bytes[offset + 1] << 8));
        static uint ReadUInt32(byte[] bytes, int offset) =>
            (uint)(bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24));

        var diskNumber = ReadUInt16(tail, eocdTailOffset + 4);
        var centralDisk = ReadUInt16(tail, eocdTailOffset + 6);
        var entriesOnDisk = ReadUInt16(tail, eocdTailOffset + 8);
        var entriesTotal = ReadUInt16(tail, eocdTailOffset + 10);
        var centralBytes32 = ReadUInt32(tail, eocdTailOffset + 12);
        var centralOffset32 = ReadUInt32(tail, eocdTailOffset + 16);
        var commentLength = ReadUInt16(tail, eocdTailOffset + 20);
        var eocdOffset = length - searchBytes + eocdTailOffset;
        if (eocdOffset + eocdFixedBytes + commentLength != length)
        {
            throw new DocumentToolException("Open XML package has unsupported trailing ZIP data.");
        }

        if (diskNumber != 0 || centralDisk != 0 || entriesOnDisk != entriesTotal)
        {
            throw new DocumentToolException("Open XML package uses an unsupported multi-disk ZIP structure.");
        }

        if (entriesTotal == 0xffff || centralBytes32 == 0xffffffff || centralOffset32 == 0xffffffff)
        {
            throw new DocumentToolException("Open XML package uses unsupported ZIP64 metadata for this size-constrained worker.");
        }

        if (entriesTotal > MaxOpenXmlEntries)
        {
            throw new DocumentToolException($"Open XML package exceeds the {MaxOpenXmlEntries} entry limit.");
        }

        if ((long)centralOffset32 + centralBytes32 != eocdOffset)
        {
            throw new DocumentToolException("Open XML package has invalid ZIP central directory bounds.");
        }

        var central = new byte[centralBytes32];
        stream.Position = centralOffset32;
        ReadExact(stream, central, 0, central.Length);
        var position = 0;
        var physicalEntries = 0;
        while (position < central.Length)
        {
            if (central.Length - position < 46 ||
                central[position] != 0x50 || central[position + 1] != 0x4b || central[position + 2] != 0x01 || central[position + 3] != 0x02)
            {
                throw new DocumentToolException("Open XML package has malformed ZIP central directory metadata.");
            }

            physicalEntries++;
            if (physicalEntries > MaxOpenXmlEntries)
            {
                throw new DocumentToolException($"Open XML package exceeds the {MaxOpenXmlEntries} entry limit.");
            }

            var nameBytes = ReadUInt16(central, position + 28);
            var extraBytes = ReadUInt16(central, position + 30);
            var commentBytes = ReadUInt16(central, position + 32);
            var recordBytes = 46L + nameBytes + extraBytes + commentBytes;
            if (recordBytes > central.Length - position)
            {
                throw new DocumentToolException("Open XML package has truncated ZIP central directory metadata.");
            }

            position += (int)recordBytes;
        }

        if (physicalEntries != entriesTotal)
        {
            throw new DocumentToolException("Open XML package has inconsistent ZIP entry-count metadata.");
        }
    }

    private static void ReadExact(Stream stream, byte[] buffer, int offset, int count)
    {
        while (count > 0)
        {
            var read = stream.Read(buffer, offset, count);
            if (read <= 0)
            {
                throw new DocumentToolException("Open XML package has truncated ZIP metadata.");
            }

            offset += read;
            count -= read;
        }
    }

    private static long ScanOpenXmlEntryComplexity(
        ZipArchiveEntry entry,
        long maxUncompressedBytes,
        ref long totalElements,
        ref long totalNodes,
        ref long totalAttributes,
        ref long totalTextCharacters)
    {
        var settings = new XmlReaderSettings
        {
            DtdProcessing = DtdProcessing.Prohibit,
            XmlResolver = null,
            IgnoreComments = false,
            IgnoreProcessingInstructions = false,
        };

        using var entryStream = new BoundedDecompressedStream(entry.Open(), maxUncompressedBytes, entry.FullName);
        try
        {
            using var reader = XmlReader.Create(entryStream, settings);
            while (reader.Read())
            {
                totalNodes++;
                long tokenCharacters = 0;
                if (reader.NodeType == XmlNodeType.Element)
                {
                    totalElements++;
                    totalAttributes += reader.AttributeCount;
                    tokenCharacters += reader.Name.Length + reader.NamespaceURI.Length;
                    for (var attributeIndex = 0; attributeIndex < reader.AttributeCount; attributeIndex++)
                    {
                        reader.MoveToAttribute(attributeIndex);
                        tokenCharacters += reader.Name.Length + reader.NamespaceURI.Length + reader.Value.Length;
                        if (tokenCharacters > MaxOpenXmlTokenCharacters)
                        {
                            throw new DocumentToolException("Open XML package exceeds the XML complexity limit.");
                        }
                    }

                    reader.MoveToElement();
                    if (reader.Depth > MaxOpenXmlDepth)
                    {
                        throw new DocumentToolException($"Open XML entry '{entry.FullName}' exceeds the XML depth limit.");
                    }
                }
                else if (reader.NodeType is XmlNodeType.Text or XmlNodeType.CDATA or XmlNodeType.Whitespace or XmlNodeType.SignificantWhitespace or XmlNodeType.Comment)
                {
                    tokenCharacters += reader.Value.Length;
                }
                else if (reader.NodeType == XmlNodeType.ProcessingInstruction)
                {
                    tokenCharacters += reader.Name.Length + reader.Value.Length;
                }

                totalTextCharacters += tokenCharacters;
                if (tokenCharacters > MaxOpenXmlTokenCharacters ||
                    totalElements > MaxOpenXmlElements ||
                    totalNodes > MaxOpenXmlNodes ||
                    totalAttributes > MaxOpenXmlAttributes ||
                    totalTextCharacters > MaxOpenXmlTextCharacters)
                {
                    throw new DocumentToolException("Open XML package exceeds the XML complexity limit.");
                }
            }
        }
        catch (XmlException)
        {
            // Malformed XML is rejected by the document parser or validator. This preflight still
            // drains the bounded stream below so compressed expansion cannot hide behind malformed XML.
        }

        DrainStream(entryStream);
        return entryStream.BytesRead;
    }

    private static void DrainStream(Stream stream)
    {
        var buffer = new byte[81_920];
        while (stream.Read(buffer, 0, buffer.Length) > 0)
        {
        }
    }

    private static WorkbookPart GetWorkbookPart(SpreadsheetDocument document) =>
        document.WorkbookPart ?? throw new DocumentToolException("XLSX workbook has no workbook part.");

    private static IEnumerable<(string Name, WorksheetPart Part)> EnumerateXlsxSheets(WorkbookPart workbook)
    {
        foreach (var sheet in workbook.Workbook?.Sheets?.Elements<Spreadsheet.Sheet>() ?? [])
        {
            if (sheet.Id?.Value is { } id && workbook.TryGetPartById(id, out var part) && part is WorksheetPart worksheet)
            {
                yield return (sheet.Name?.Value ?? string.Empty, worksheet);
            }
        }
    }

    private static string[] ReadXlsxSharedStrings(WorkbookPart workbook) =>
        workbook.SharedStringTablePart?.SharedStringTable?.Elements<Spreadsheet.SharedStringItem>()
            .Select(ReadXlsxString).ToArray() ?? [];

    private static string ReadXlsxString(Spreadsheet.RstType value) =>
        value.Text?.Text ?? string.Concat(value.Elements<Spreadsheet.Run>().Select(run => run.Text?.Text));

    private static IEnumerable<Spreadsheet.Row> GetXlsxRows(WorksheetPart worksheet) =>
        worksheet.Worksheet?.GetFirstChild<Spreadsheet.SheetData>()?.Elements<Spreadsheet.Row>()
            .Where(row => row.Elements<Spreadsheet.Cell>().Any(HasXlsxValue)) ?? [];

    private static bool HasXlsxValue(Spreadsheet.Cell cell) =>
        cell.CellValue is not null || cell.InlineString is not null || cell.CellFormula is not null;

    private static int GetFirstXlsxColumn(IEnumerable<Spreadsheet.Row> rows, CancellationToken cancellationToken)
    {
        const int lastColumn = 16_384;
        var firstColumn = lastColumn;
        foreach (var row in rows)
        {
            cancellationToken.ThrowIfCancellationRequested();
            foreach (var (column, _) in EnumerateXlsxCells(row))
            {
                firstColumn = Math.Min(firstColumn, column);
                if (firstColumn == 1)
                {
                    return firstColumn;
                }
            }
        }

        return firstColumn;
    }

    private static IEnumerable<(int Column, Spreadsheet.Cell Cell)> EnumerateXlsxCells(Spreadsheet.Row row)
    {
        var column = 0;
        foreach (var cell in row.Elements<Spreadsheet.Cell>())
        {
            var reference = cell.CellReference?.Value;
            column = string.IsNullOrEmpty(reference) ? column + 1 : ParseXlsxColumn(reference);
            if (column is < 1 or > 16_384)
            {
                throw new DocumentToolException("XLSX cell column is outside the worksheet bounds.");
            }

            if (HasXlsxValue(cell))
            {
                yield return (column, cell);
            }
        }
    }

    private static int ParseXlsxColumn(string reference)
    {
        var column = 0;
        for (var i = 0; i < reference.Length && reference[i] is >= 'A' and <= 'Z'; i++)
        {
            if (i >= 3)
            {
                throw new DocumentToolException("XLSX cell column is outside the worksheet bounds.");
            }

            column = (26 * column) + reference[i] - 'A' + 1;
        }

        return column;
    }

    private static string[] ReadBoundedXlsxRowValues(
        Spreadsheet.Row row,
        string[] sharedStrings,
        ref int formulaCells,
        ref int missingCaches,
        out bool columnsTruncated,
        int firstColumn)
    {
        var values = new List<string>();
        columnsTruncated = false;
        foreach (var (column, cell) in EnumerateXlsxCells(row))
        {
            var offset = column - firstColumn;
            if (offset >= MaxTableColumns)
            {
                columnsTruncated = true;
                continue;
            }

            while (values.Count < offset)
            {
                values.Add(string.Empty);
            }

            if (cell.CellFormula is not null && !HasStoredValue(cell))
                missingCaches++;
            var text = LimitCellText(GetSafeCellText(cell, sharedStrings, ref formulaCells), ref columnsTruncated);
            if (values.Count == offset)
            {
                values.Add(text);
            }
            else
            {
                values[offset] = text;
            }
        }

        return values.ToArray();
    }

    private static string GetSafeCellText(Spreadsheet.Cell cell, string[] sharedStrings, ref int formulaCells)
    {
        if (cell.CellFormula is not null)
        {
            formulaCells++;
        }

        if (cell.InlineString is { } inline)
        {
            return ReadXlsxString(inline);
        }

        var cached = cell.CellValue?.Text ?? string.Empty;
        if (cell.DataType?.Value == Spreadsheet.CellValues.SharedString)
        {
            if (!int.TryParse(cached, NumberStyles.None, CultureInfo.InvariantCulture, out var index)
                || index >= sharedStrings.Length)
            {
                throw new DocumentToolException("XLSX cell references an invalid shared string.");
            }

            return sharedStrings[index];
        }

        return cell.DataType?.Value == Spreadsheet.CellValues.Boolean
            ? cached switch { "1" => "TRUE", "0" => "FALSE", _ => cached }
            : cached;
    }

    private static bool HasStoredValue(Spreadsheet.Cell cell) =>
        cell.InlineString is not null || (cell.CellValue is { } value &&
            (value.Text.Length != 0 || cell.DataType?.Value == Spreadsheet.CellValues.String));

    private static void AddFormulaWarning(List<string> warnings, int formulaCells, int missingCaches)
    {
        if (formulaCells > missingCaches)
            warnings.Add($"formula_cached_values: {formulaCells - missingCaches} stored results may be stale. Formulas were not evaluated.");
        if (missingCaches > 0)
            warnings.Add($"formula_missing_cache: {missingCaches} formulas have no stored result. Do not treat them as blank or zero.");
    }

    private static void AddTableBudgetWarning(List<string> warnings, TableExtractionBudget budget)
    {
        if (budget.Truncated)
        {
            warnings.Add($"table_output_truncated: global table output limited to {MaxExtractedTables} tables, {MaxTableRowsTotal} rows, {MaxTableCellsTotal} cells or {MaxTableCharacters} characters.");
        }
    }

    private sealed class BoundedDecompressedStream : Stream
    {
        private readonly Stream _inner;
        private readonly long _maxBytes;
        private readonly string _entryName;

        public BoundedDecompressedStream(Stream inner, long maxBytes, string entryName)
        {
            _inner = inner;
            _maxBytes = maxBytes;
            _entryName = entryName;
        }

        public long BytesRead { get; private set; }

        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();

        public override long Position
        {
            get => BytesRead;
            set => throw new NotSupportedException();
        }

        public override int Read(byte[] buffer, int offset, int count)
        {
            return CountBytesRead(_inner.Read(buffer, offset, count));
        }

        public override int Read(Span<byte> buffer)
        {
            return CountBytesRead(_inner.Read(buffer));
        }

        public override async Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken)
        {
            return CountBytesRead(await _inner.ReadAsync(buffer, offset, count, cancellationToken).ConfigureAwait(false));
        }

        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            return CountBytesRead(await _inner.ReadAsync(buffer, cancellationToken).ConfigureAwait(false));
        }

        public override void Flush()
        {
        }

        public override long Seek(long offset, SeekOrigin origin)
        {
            throw new NotSupportedException();
        }

        public override void SetLength(long value)
        {
            throw new NotSupportedException();
        }

        public override void Write(byte[] buffer, int offset, int count)
        {
            throw new NotSupportedException();
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                _inner.Dispose();
            }

            base.Dispose(disposing);
        }

        private int CountBytesRead(int bytesRead)
        {
            if (bytesRead > 0)
            {
                if (bytesRead > _maxBytes - BytesRead)
                {
                    throw new DocumentToolException($"Open XML entry '{_entryName}' exceeds the uncompressed size limit.");
                }

                BytesRead += bytesRead;
            }

            return bytesRead;
        }
    }

    private sealed class BoundedTextBuilder
    {
        private readonly StringBuilder _builder = new();

        public bool Truncated { get; private set; }

        public void AppendLine(string? text)
        {
            if (string.IsNullOrEmpty(text))
            {
                return;
            }

            if (_builder.Length >= MaxExtractionCharacters)
            {
                Truncated = true;
                return;
            }

            var remaining = MaxExtractionCharacters - _builder.Length;
            if (text.Length > remaining)
            {
                _builder.Append(text[..remaining]);
                Truncated = true;
                return;
            }

            _builder.AppendLine(text);
        }

        public override string ToString()
        {
            return _builder.ToString().TrimEnd();
        }
    }

    private sealed class TableExtractionBudget
    {
        public int Rows { get; private set; }
        public int Cells { get; private set; }
        public int Characters { get; private set; }
        public bool Truncated { get; private set; }

        public bool TryAddTable(int currentTableCount)
        {
            if (currentTableCount >= MaxExtractedTables)
            {
                Truncated = true;
                return false;
            }

            return true;
        }

        public bool TryAddRow(int cellCount, int characterCount)
        {
            if (Rows >= MaxTableRowsTotal ||
                Cells + cellCount > MaxTableCellsTotal ||
                Characters + characterCount > MaxTableCharacters)
            {
                Truncated = true;
                return false;
            }

            Rows++;
            Cells += cellCount;
            Characters += characterCount;
            return true;
        }
    }

    private static IReadOnlyList<int> ParsePageRanges(string pages, int totalPages, bool slides = false)
    {
        var unit = slides ? "slides" : "pages";
        if (string.IsNullOrWhiteSpace(pages))
        {
            throw new DocumentToolException($"{unit} range is required, for example '1-3,7'.");
        }

        var result = new List<int>();
        foreach (var rawPart in pages.Split(',', StringSplitOptions.TrimEntries))
        {
            var bounds = rawPart.Split('-', StringSplitOptions.TrimEntries);
            if (bounds.Length is < 1 or > 2 || !int.TryParse(bounds[0], out var first))
            {
                throw new DocumentToolException($"Invalid {unit} range. Use numbers and ranges such as '1-3,7'.");
            }

            var last = first;
            if (bounds.Length == 2)
            {
                if (!int.TryParse(bounds[1], out var parsedLast))
                {
                    throw new DocumentToolException($"Invalid {unit} range. Use numbers and ranges such as '1-3,7'.");
                }

                last = parsedLast;
            }
            if (first < 1 || last < first || last > totalPages)
            {
                throw new DocumentToolException($"Requested {unit} must stay within 1..{totalPages}.");
            }

            for (var page = first; page <= last; page++)
            {
                result.Add(page);
                if (result.Count > MaxPagesPerRequest)
                {
                    throw new DocumentToolException($"A single request is limited to {MaxPagesPerRequest} {unit}.");
                }
            }
        }

        return result.ToArray();
    }

    private static void ValidateSignature(Stream stream, string extension)
    {
        Span<byte> prefix = stackalloc byte[4];
        var read = stream.Read(prefix);
        var valid = extension.Equals(".pdf", StringComparison.OrdinalIgnoreCase)
            ? read == 4 && prefix.SequenceEqual("%PDF"u8)
            : read >= 2 && prefix[0] == 'P' && prefix[1] == 'K';

        if (!valid)
        {
            throw new DocumentToolException("File signature does not match its extension.");
        }
    }

    private static ArtifactStructureEcho ValidatePdf(Stream stream, List<string> warnings, CancellationToken cancellationToken)
    {
        using var copy = new MemoryStream();
        stream.CopyTo(copy);
        var bytes = copy.ToArray();
        AssertPassivePdf(bytes);
        using var textStream = new MemoryStream(bytes, writable: false);
        _ = ExtractPdfText(textStream, warnings, cancellationToken);
        using var pdf = PdfDocument.Open(bytes);
        return new ArtifactStructureEcho(Pages: pdf.NumberOfPages);
    }

    private static ArtifactStructureEcho ValidateWordprocessing(
        Stream stream, List<ArtifactValidationError> errors, CancellationToken cancellationToken, WordContent? expected = null)
    {
        ValidateOpenXmlBudget(stream);
        using var document = WordprocessingDocument.Open(stream, isEditable: false, openSettings: CreateOpenXmlOpenSettings());
        var body = document.MainDocumentPart?.Document?.Body ?? throw new DocumentToolException("DOCX document has no body.");
        AddOpenXmlValidationErrors(document, errors, cancellationToken);
        if (expected is not null && errors.Count == 0 && CheckWordContent(body, expected, cancellationToken) is { } mismatch)
            errors.Add(mismatch);
        // Measured on the reopened artifact: this is the evidence that the caller's batched
        // paragraphs/tables actually landed, making post-create inspect/read-back unnecessary.
        var paragraphs = body.Descendants<DocumentFormat.OpenXml.Wordprocessing.Paragraph>().Count();
        var tables = body.Descendants<DocumentFormat.OpenXml.Wordprocessing.Table>().Count();
        var tableRows = body.Descendants<DocumentFormat.OpenXml.Wordprocessing.TableRow>().Count();
        return new ArtifactStructureEcho(Paragraphs: paragraphs, Tables: tables, TableRows: tableRows);
    }

    private static ArtifactStructureEcho ValidateSpreadsheet(
        Stream stream, List<ArtifactValidationError> errors, CancellationToken cancellationToken, SheetContent? expected = null)
    {
        ValidateOpenXmlBudget(stream);
        using var document = SpreadsheetDocument.Open(stream, isEditable: false, openSettings: CreateOpenXmlOpenSettings());
        var workbookPart = document.WorkbookPart ?? throw new DocumentToolException("XLSX workbook has no workbook part.");
        var worksheetParts = workbookPart.WorksheetParts.ToArray();
        if (!worksheetParts.Any())
        {
            throw new DocumentToolException("XLSX workbook has no worksheets.");
        }

        AddOpenXmlValidationErrors(document, errors, cancellationToken);
        if (expected is not null && errors.Count == 0 && CheckSheetContent(workbookPart, expected, cancellationToken) is { } mismatch)
            errors.Add(mismatch);
        var rows = 0;
        foreach (var worksheetPart in worksheetParts)
        {
            rows += worksheetPart.Worksheet?.Descendants<DocumentFormat.OpenXml.Spreadsheet.Row>().Count() ?? 0;
        }

        return new ArtifactStructureEcho(Sheets: worksheetParts.Length, Rows: rows);
    }

    private static ArtifactStructureEcho ValidatePresentation(Stream stream, List<ArtifactValidationError> errors, CancellationToken cancellationToken)
    {
        ValidateOpenXmlBudget(stream);
        using var document = PresentationDocument.Open(stream, isEditable: false, openSettings: CreateOpenXmlOpenSettings());
        var presentationPart = document.PresentationPart ?? throw new DocumentToolException("PPTX presentation has no presentation part.");
        var slideCount = presentationPart.SlideParts.Count();
        if (slideCount == 0)
        {
            throw new DocumentToolException("PPTX presentation has no slides.");
        }

        AddOpenXmlValidationErrors(document, errors, cancellationToken);
        return new ArtifactStructureEcho(Slides: slideCount);
    }

    private static void AddOpenXmlValidationErrors(OpenXmlPackage package, List<ArtifactValidationError> errors, CancellationToken cancellationToken)
    {
        var validator = new OpenXmlValidator(FileFormatVersions.Office2019) { MaxNumberOfErrors = 20 };
        foreach (var error in validator.Validate(package, cancellationToken).Take(20))
        {
            errors.Add(new ArtifactValidationError(
                "openxml_validation",
                LimitValidationText(error.Path?.XPath, 512),
                LimitValidationText(error.Description, 1024)));
        }
    }

    private static string LimitValidationText(string? value, int maxChars)
    {
        if (string.IsNullOrEmpty(value) || value.Length <= maxChars)
        {
            return value ?? "Open XML validation error.";
        }

        return value[..maxChars] + "…";
    }

    private static string LimitCellText(string value, ref bool truncated)
    {
        if (value.Length <= MaxCellCharacters) return value;
        truncated = true;
        return SafePrefix(value, MaxCellCharacters);
    }

    private static string SafePrefix(string text, int length) =>
        text[..(length > 0 && char.IsHighSurrogate(text[length - 1]) ? length - 1 : length)];

    private static string FormatName(string extension)
    {
        return extension.TrimStart('.').ToLowerInvariant();
    }
}
