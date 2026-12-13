using System.Globalization;
using System.Text;
using Hub.AgentTools.Workspace;
using Hub.Shared.DocumentValidation;
using PdfSharp.Drawing;
using PdfSharp.Pdf;
using PdfSharp.Fonts;
using PdfSharp.Pdf.IO;
using UglyToad.PdfPig;
using UglyToad.PdfPig.Core;
using UglyToad.PdfPig.Tokens;
using PdfSharpDocument = PdfSharp.Pdf.PdfDocument;
using PdfSharpPage = PdfSharp.Pdf.PdfPage;
using PdfSharpReader = PdfSharp.Pdf.IO.PdfReader;

namespace Hub.AgentTools.Documents;

public sealed partial class DocumentToolService
{
    private const int MaxPdfOutputPages = 200;
    private const int MaxPdfMergeInputs = 20;
    private const int MaxPdfMergePages = 500;
    private const double PdfPageMargin = 48;
    private const double PdfLineHeight = 15;
    private const double PdfTableRowHeight = 22;

    private static readonly IReadOnlySet<string> PdfOutputExtensions = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        ".pdf",
    };

    private static readonly IReadOnlySet<string> PassivePdfForbiddenNames = new HashSet<string>(StringComparer.Ordinal)
    {
        "JavaScript", "JS", "OpenAction", "AA", "Launch",
        "EmbeddedFiles", "EmbeddedFile", "EF", "FileAttachment", "AF", "Collection",
        "GoToR", "GoToE", "SubmitForm", "ImportData", "RichMedia", "Sound", "Movie",
        "Rendition", "XFA", "Named", "AcroForm", "Encrypt", "A", "URI", "GoTo", "Hide", "ResetForm", "SetOCGState", "Trans", "GoTo3DView",
        "3D", "3DD", "3DI", "3DV", "3DA", "3DC", "Screen", "Video",
    };

    public Task<CreateArtifactResult> CreatePdfAsync(
        string path,
        string title,
        IReadOnlyList<string>? paragraphs = null,
        IReadOnlyList<DocumentTableInput>? tables = null,
        string? watermarkText = null,
        bool addPageNumbers = false,
        CancellationToken cancellationToken = default)
    {
        return RunExclusiveAsync(() => CreatePdfCoreAsync(path, title, paragraphs, tables, watermarkText, addPageNumbers, cancellationToken), cancellationToken);
    }

    private async Task<CreateArtifactResult> CreatePdfCoreAsync(
        string path,
        string title,
        IReadOnlyList<string>? paragraphs,
        IReadOnlyList<DocumentTableInput>? tables,
        string? watermarkText,
        bool addPageNumbers,
        CancellationToken cancellationToken)
    {
        ValidateGeneratedText(title, MaxTitleCharacters, nameof(title), allowEmpty: false);
        var normalizedParagraphs = ValidateGeneratedParagraphs(title, paragraphs);
        var normalizedTables = ValidateGeneratedTables(tables);
        if (!string.IsNullOrWhiteSpace(watermarkText))
        {
            ValidateGeneratedText(watermarkText, 120, nameof(watermarkText), allowEmpty: false);
        }

        using var document = new PdfSharpDocument();
        document.Info.Title = title;
        document.Info.Creator = "HUB-IT Hub.AgentTools";
        document.Options.FlateEncodeMode = PdfFlateEncodeMode.BestCompression;

        var context = new PdfLayoutContext(document);
        context.EnsurePage();
        context.DrawCentered(title, 18, bold: true);
        context.MoveDown(18);

        foreach (var paragraph in normalizedParagraphs)
        {
            cancellationToken.ThrowIfCancellationRequested();
            context.DrawWrappedParagraph(paragraph);
        }

        foreach (var table in normalizedTables)
        {
            cancellationToken.ThrowIfCancellationRequested();
            context.MoveDown(8);
            context.DrawTable(table.Rows);
            context.MoveDown(8);
        }

        if (!string.IsNullOrWhiteSpace(watermarkText))
        {
            foreach (var page in document.Pages)
            {
                DrawWatermark(page, watermarkText);
            }
        }

        if (addPageNumbers)
        {
            AddPdfPageNumbers(document);
        }

        if (document.PageCount == 0 || document.PageCount > MaxPdfOutputPages)
        {
            throw new DocumentToolException($"PDF output is limited to 1..{MaxPdfOutputPages} pages.");
        }

        var bytes = SavePdf(document);
        var output = await _workspace.WriteNewFileAsync(path, PdfOutputExtensions, bytes, cancellationToken);
        return await ValidateCreatedArtifactAsync(output.RelativePath, cancellationToken);
    }

    public Task<CreateArtifactResult> EditPdfAsync(
        string path,
        string outputPath,
        PdfEditBatch edit,
        CancellationToken cancellationToken = default)
    {
        return RunExclusiveAsync(() => EditPdfCoreAsync(path, outputPath, edit, cancellationToken), cancellationToken);
    }

    private async Task<CreateArtifactResult> EditPdfCoreAsync(
        string path,
        string outputPath,
        PdfEditBatch edit,
        CancellationToken cancellationToken)
    {
        if (edit is null)
        {
            throw new DocumentToolException("edit batch is required.");
        }

        byte[] bytes = edit.Operation?.Trim().ToLowerInvariant() switch
        {
            "merge" => await MergePdfsAsync(edit, cancellationToken),
            "extract" => await SelectPdfPagesAsync(path, edit.Pages, rotationDegrees: null, watermarkText: null, addPageNumbers: false, cancellationToken),
            "rotate" => await SelectPdfPagesAsync(path, edit.Pages, edit.RotationDegrees, watermarkText: null, addPageNumbers: false, cancellationToken),
            "watermark" => await SelectPdfPagesAsync(path, edit.Pages, rotationDegrees: null, edit.WatermarkText, addPageNumbers: false, cancellationToken),
            "pagenumbers" or "page_numbers" => await SelectPdfPagesAsync(path, edit.Pages, rotationDegrees: null, watermarkText: null, addPageNumbers: true, cancellationToken),
            "edit" => await SelectPdfPagesAsync(path, edit.Pages, edit.RotationDegrees, edit.WatermarkText, edit.AddPageNumbers, cancellationToken),
            _ => throw new DocumentToolException("PDF operation must be merge, extract, rotate, watermark, pageNumbers, or edit."),
        };

        AssertPassivePdf(bytes);
        var output = await _workspace.WriteNewFileAsync(outputPath, PdfOutputExtensions, bytes, cancellationToken);
        return await ValidateCreatedArtifactAsync(output.RelativePath, cancellationToken);
    }

    private async Task<byte[]> MergePdfsAsync(PdfEditBatch edit, CancellationToken cancellationToken)
    {
        if (edit.InputPaths is null || edit.InputPaths.Count is < 2 or > MaxPdfMergeInputs)
        {
            throw new DocumentToolException($"merge requires 2..{MaxPdfMergeInputs} inputPaths.");
        }

        using var output = new PdfSharpDocument();
        var totalPages = 0;
        foreach (var inputPath in edit.InputPaths)
        {
            cancellationToken.ThrowIfCancellationRequested();
            using var input = await LoadPdfForPassiveCopyAsync(inputPath, cancellationToken);
            totalPages += input.PageCount;
            if (totalPages > MaxPdfMergePages)
            {
                throw new DocumentToolException($"Merged PDF is limited to {MaxPdfMergePages} pages.");
            }

            foreach (var page in input.Pages)
            {
                cancellationToken.ThrowIfCancellationRequested();
                output.AddPage(page);
            }
        }

        return SavePdf(output);
    }

    private async Task<byte[]> SelectPdfPagesAsync(
        string path,
        string? pages,
        int? rotationDegrees,
        string? watermarkText,
        bool addPageNumbers,
        CancellationToken cancellationToken)
    {
        if (rotationDegrees is not null && rotationDegrees.Value % 90 != 0)
        {
            throw new DocumentToolException("rotationDegrees must be a multiple of 90.");
        }

        if (!string.IsNullOrWhiteSpace(watermarkText))
        {
            ValidateGeneratedText(watermarkText, 120, nameof(watermarkText), allowEmpty: false);
        }

        using var input = await LoadPdfForPassiveCopyAsync(path, cancellationToken);
        var selected = string.IsNullOrWhiteSpace(pages)
            ? Enumerable.Range(1, input.PageCount).ToArray()
            : ParsePageRanges(pages, input.PageCount).ToArray();
        if (selected.Length is 0 or > MaxPdfOutputPages)
        {
            throw new DocumentToolException($"PDF output is limited to 1..{MaxPdfOutputPages} pages.");
        }

        using var output = new PdfSharpDocument();
        foreach (var pageNumber in selected)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var page = output.AddPage(input.Pages[pageNumber - 1]);
            if (rotationDegrees is not null)
            {
                page.Rotate = (page.Rotate + rotationDegrees.Value) % 360;
            }
        }

        if (!string.IsNullOrWhiteSpace(watermarkText))
        {
            foreach (var page in output.Pages)
            {
                DrawWatermark(page, watermarkText);
            }
        }

        if (addPageNumbers)
        {
            AddPdfPageNumbers(output);
        }

        return SavePdf(output);
    }

    private async Task<PdfSharpDocument> LoadPdfForPassiveCopyAsync(string path, CancellationToken cancellationToken)
    {
        using var payload = await LoadDocumentAsync(path, cancellationToken);
        if (!payload.Extension.Equals(".pdf", StringComparison.OrdinalIgnoreCase))
        {
            throw new DocumentToolException("Expected a PDF input document.");
        }

        // PdfSharp import-mode documents read their backing stream lazily for the document's
        // whole lifetime, so this bounded local-editing path deliberately keeps the exact
        // materialized-copy ownership it had before: one array, GC-managed with the document.
        var bytes = payload.ReadAllBytes();
        ValidateSignature(new MemoryStream(bytes, writable: false), payload.Extension);
        AssertPassivePdf(bytes);
        try
        {
            return PdfSharpReader.Open(
                new MemoryStream(bytes, writable: false),
                PdfDocumentOpenMode.Import);
        }
        catch (Exception exception) when (exception is not OperationCanceledException)
        {
            throw new DocumentToolException("PDF could not be opened for bounded local editing. Encrypted, malformed or unsupported PDF files are rejected.", exception);
        }
    }

    private static void AssertPassivePdf(byte[] bytes)
    {
        using var passiveStream = new MemoryStream(bytes, writable: false);
        if (!OpenCodePassiveArtifactValidation.IsPassiveArtifact(passiveStream, ".pdf"))
        {
            throw new DocumentToolException("PDF active or embedded content is not allowed for local editing.");
        }

        using var stream = new MemoryStream(bytes, writable: false);
        using var document = OpenPdf(stream, out _);
        if (document.IsEncrypted)
        {
            throw new DocumentToolException("Encrypted PDF files are rejected for editing.");
        }

        var seen = new HashSet<IndirectReference>();
        ScanPdfToken(document, document.Structure.Catalog.CatalogDictionary, seen, depth: 0);
        foreach (var page in document.GetPages())
        {
            ScanPdfToken(document, page.Dictionary, seen, depth: 0);
        }
    }

    private static void ScanPdfToken(UglyToad.PdfPig.PdfDocument document, IToken? token, HashSet<IndirectReference> seen, int depth)
    {
        if (token is null)
        {
            return;
        }

        if (depth > 32)
        {
            throw new DocumentToolException("PDF object graph exceeds the passive-copy depth limit.");
        }

        switch (token)
        {
            case IndirectReferenceToken reference:
                if (!seen.Add(reference.Data))
                {
                    return;
                }

                var resolved = document.Structure.GetObject(reference.Data);
                ScanPdfToken(document, resolved?.Data, seen, depth + 1);
                return;
            case NameToken name when PassivePdfForbiddenNames.Contains(name.Data):
                throw new DocumentToolException($"PDF active or embedded content '{name.Data}' is not allowed for local editing.");
            case DictionaryToken dictionary:
                foreach (var entry in dictionary.Data)
                {
                    if (PassivePdfForbiddenNames.Contains(entry.Key))
                    {
                        throw new DocumentToolException($"PDF active or embedded content '{entry.Key}' is not allowed for local editing.");
                    }

                    ScanPdfToken(document, entry.Value, seen, depth + 1);
                }

                return;
            case ArrayToken array:
                foreach (var item in array.Data)
                {
                    ScanPdfToken(document, item, seen, depth + 1);
                }

                return;
            case StreamToken streamToken:
                ScanPdfToken(document, streamToken.StreamDictionary, seen, depth + 1);
                return;
        }
    }

    private static byte[] SavePdf(PdfSharpDocument document)
    {
        using var stream = new MemoryStream();
        document.Save(stream, closeStream: false);
        return stream.ToArray();
    }

    private static void DrawWatermark(PdfSharpPage page, string text)
    {
        using var graphics = XGraphics.FromPdfPage(page, XGraphicsPdfPageOptions.Append);
        var font = CreatePdfFont(42, bold: true);
        var color = XColor.FromArgb(36, 120, 120, 120);
        var brush = new XSolidBrush(color);
        var center = new XPoint(page.Width.Point / 2, page.Height.Point / 2);
        graphics.TranslateTransform(center.X, center.Y);
        graphics.RotateTransform(-35);
        graphics.DrawString(text, font, brush, new XPoint(-page.Width.Point / 2.5, 0));
    }

    private static void AddPdfPageNumbers(PdfSharpDocument document)
    {
        var font = CreatePdfFont(9);
        for (var index = 0; index < document.PageCount; index++)
        {
            var page = document.Pages[index];
            using var graphics = XGraphics.FromPdfPage(page, XGraphicsPdfPageOptions.Append);
            var text = (index + 1).ToString(CultureInfo.InvariantCulture) + " / " + document.PageCount.ToString(CultureInfo.InvariantCulture);
            graphics.DrawString(text, font, XBrushes.Gray, new XRect(0, page.Height.Point - 28, page.Width.Point - PdfPageMargin, 14), XStringFormats.CenterRight);
        }
    }

    private static readonly object PdfFontResolverSync = new();
    private static EmbeddedUnicodeFontResolver? _pdfFontResolver;

    internal static XFont CreatePdfFont(double size, bool bold = false)
    {
        EnsurePdfFontResolver();
        var style = bold ? XFontStyleEx.Bold : XFontStyleEx.Regular;
        return new XFont("Noto Sans", size, style);
    }

    private static void EnsurePdfFontResolver()
    {
        if (_pdfFontResolver is not null)
        {
            return;
        }

        lock (PdfFontResolverSync)
        {
            if (_pdfFontResolver is not null)
            {
                return;
            }

            var resolver = new EmbeddedUnicodeFontResolver();
            GlobalFontSettings.FontResolver = resolver;
            _pdfFontResolver = resolver;
        }
    }

    private sealed class PdfLayoutContext
    {
        private readonly PdfSharpDocument _document;
        private readonly XFont _bodyFont = CreatePdfFont(11);
        private PdfSharpPage? _page;
        private double _y;

        public PdfLayoutContext(PdfSharpDocument document)
        {
            _document = document;
        }

        public void EnsurePage()
        {
            if (_page is not null)
            {
                return;
            }

            _page = _document.AddPage();
            _page.Size = PdfSharp.PageSize.A4;
            _y = PdfPageMargin;
        }

        public void MoveDown(double amount)
        {
            _y += amount;
        }

        public void DrawCentered(string text, double size, bool bold)
        {
            EnsurePage();
            using var graphics = XGraphics.FromPdfPage(_page!, XGraphicsPdfPageOptions.Append);
            var font = CreatePdfFont(size, bold);
            graphics.DrawString(text, font, XBrushes.Black, new XRect(PdfPageMargin, _y, _page!.Width.Point - PdfPageMargin * 2, size * 2), XStringFormats.TopCenter);
            _y += size * 1.7;
        }

        public void DrawWrappedParagraph(string paragraph)
        {
            if (string.IsNullOrWhiteSpace(paragraph))
            {
                MoveDown(PdfLineHeight);
                return;
            }

            foreach (var line in WrapText(paragraph, _bodyFont, ContentWidth()))
            {
                EnsureSpace(PdfLineHeight);
                using var graphics = XGraphics.FromPdfPage(_page!, XGraphicsPdfPageOptions.Append);
                graphics.DrawString(line, _bodyFont, XBrushes.Black, new XPoint(PdfPageMargin, _y));
                _y += PdfLineHeight;
            }

            _y += 5;
        }

        public void DrawTable(IReadOnlyList<IReadOnlyList<string>> rows)
        {
            if (rows.Count == 0)
            {
                return;
            }

            var columnCount = rows.Max(row => row.Count);
            if (columnCount == 0)
            {
                return;
            }

            var width = ContentWidth() / columnCount;
            foreach (var row in rows)
            {
                EnsureSpace(PdfTableRowHeight);
                using var graphics = XGraphics.FromPdfPage(_page!, XGraphicsPdfPageOptions.Append);
                for (var column = 0; column < columnCount; column++)
                {
                    var x = PdfPageMargin + column * width;
                    var rect = new XRect(x, _y, width, PdfTableRowHeight);
                    graphics.DrawRectangle(XPens.LightGray, rect);
                    var cell = column < row.Count ? row[column] : string.Empty;
                    var clipped = ClipCell(cell, width - 6);
                    graphics.DrawString(clipped, _bodyFont, XBrushes.Black, new XRect(x + 3, _y + 5, width - 6, PdfTableRowHeight - 6), XStringFormats.TopLeft);
                }

                _y += PdfTableRowHeight;
            }
        }

        private double ContentWidth() => _page!.Width.Point - PdfPageMargin * 2;

        private void EnsureSpace(double height)
        {
            EnsurePage();
            if (_y + height <= _page!.Height.Point - PdfPageMargin)
            {
                return;
            }

            _page = null;
            EnsurePage();
        }

        private IReadOnlyList<string> WrapText(string text, XFont font, double width)
        {
            var result = new List<string>();
            var line = new StringBuilder();
            foreach (var originalWord in text.Split(' ', StringSplitOptions.RemoveEmptyEntries))
            {
                var word = originalWord;
                var candidate = line.Length == 0 ? word : line + " " + word;
                if (Measure(candidate, font) <= width)
                {
                    line.Clear();
                    line.Append(candidate);
                    continue;
                }

                if (line.Length > 0)
                {
                    result.Add(line.ToString());
                    line.Clear();
                }

                while (Measure(word, font) > width && word.Length > 1)
                {
                    var take = word.Length / 2;
                    result.Add(word[..take]);
                    word = word[take..];
                }

                line.Append(word);
            }

            if (line.Length > 0)
            {
                result.Add(line.ToString());
            }

            return result;
        }

        private string ClipCell(string text, double width)
        {
            if (Measure(text, _bodyFont) <= width)
            {
                return text;
            }

            while (text.Length > 1 && Measure(text + "…", _bodyFont) > width)
            {
                text = text[..^1];
            }

            return text.Length == 0 ? string.Empty : text + "…";
        }

        private static double Measure(string text, XFont font)
        {
            using var graphics = XGraphics.CreateMeasureContext(
                new XSize(2000, 2000),
                XGraphicsUnit.Point,
                XPageDirection.Downwards,
                new PdfSharp.Events.RenderEvents());
            return graphics.MeasureString(text, font).Width;
        }
    }
}
