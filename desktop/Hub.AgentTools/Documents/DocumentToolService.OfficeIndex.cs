using DocumentFormat.OpenXml.Packaging;
using Spreadsheet = DocumentFormat.OpenXml.Spreadsheet;
using W = DocumentFormat.OpenXml.Wordprocessing;

namespace Hub.AgentTools.Documents;

public sealed partial class DocumentToolService
{
    // One workspace per service, serialized by RunExclusiveAsync. Keep plain values
    // only, never a package, stream, file handle, request, or Open XML node.
    private const int MaxIndexCharacters = 1_000_000;
    private const int MaxIndexedParagraphs = 10_000;
    private const int MaxIndexedCells = 100_000;
    private readonly record struct BodyParagraph(string Text, int Table);
    private readonly record struct SheetCell(
        int Row, int Column, string Value, bool Formula, bool Stored, bool Error, string? CalculationRange);

    private sealed record OfficeIndex<T>(string Path, string Hash, string? Sheet, List<T> Values)
    {
        public bool Matches(LoadedDocument input, string? sheet) =>
            Path == input.RelativePath && Hash == input.Sha256 &&
            string.Equals(Sheet, sheet, StringComparison.OrdinalIgnoreCase);
    }

    private OfficeIndex<BodyParagraph>? _lastWord;
    private OfficeIndex<SheetCell>? _lastSheet;

    // Always resolve, lock and hash the current file first. The iterator publishes
    // an index only after a complete traversal. Early exits and errors cannot
    // create a partially searchable document. Oversize documents keep streaming.
    private IEnumerable<BodyParagraph> WordParagraphs(LoadedDocument input, Stream stream, CancellationToken token)
    {
        if (_lastWord is { } existing && existing.Matches(input, null))
        {
            foreach (var item in existing.Values) yield return item;
            yield break;
        }

        _lastWord = null;
        ValidateOpenXmlBudget(stream);
        using var document = WordprocessingDocument.Open(stream, false, CreateOpenXmlOpenSettings());
        var body = document.MainDocumentPart?.Document?.Body ?? throw new DocumentToolException("DOCX document has no body.");
        var tables = new Dictionary<W.Table, int>();
        var remaining = MaxIndexCharacters;
        List<BodyParagraph>? entries = [];
        foreach (var paragraph in body.Descendants<W.Paragraph>())
        {
            token.ThrowIfCancellationRequested();
            var id = 0;
            if (paragraph.Ancestors<W.Table>().FirstOrDefault() is { } table && !tables.TryGetValue(table, out id))
                tables.Add(table, id = tables.Count + 1);
            var item = new BodyParagraph(WordParagraphText(paragraph), id);
            if (entries is not null)
            {
                remaining -= item.Text.Length;
                if (remaining >= 0 && entries.Count < MaxIndexedParagraphs)
                {
                    entries.Add(item);
                    continue;
                }

                // Preserve the prefix for this request, but never publish a partial index.
                foreach (var buffered in entries) yield return buffered;
                entries = null;
            }
            yield return item;
        }

        if (entries is null) yield break;
        _lastWord = new OfficeIndex<BodyParagraph>(input.RelativePath, input.Sha256, null, entries);
        foreach (var item in entries) yield return item;
    }

    // Load only one row at a time; the package and XML complexity checks still run first.
    private static IEnumerable<Spreadsheet.Row> ReadSheetRows(WorksheetPart part, CancellationToken token)
    {
        using var reader = DocumentFormat.OpenXml.OpenXmlReader.Create(part);
        var found = false;
        while (reader.Read())
        {
            token.ThrowIfCancellationRequested();
            if (!reader.IsStartElement) continue;
            if (reader.Depth == 1 && reader.ElementType == typeof(Spreadsheet.SheetData))
            {
                if (found) throw new DocumentToolException("XLSX sheet has duplicate cell data.");
                found = true;
                if (!reader.ReadFirstChild()) continue;
                do
                {
                    token.ThrowIfCancellationRequested();
                    if (reader.ElementType == typeof(Spreadsheet.Row) &&
                        reader.LoadCurrentElement() is Spreadsheet.Row row)
                        yield return row;
                } while (reader.ReadNextSibling());
            }
        }
        if (!found) throw new DocumentToolException("XLSX sheet has no cell data.");
    }

    private IEnumerable<SheetCell> SheetCells(LoadedDocument input, Stream stream, string? sheet, CancellationToken token)
    {
        if (_lastSheet is { } existing && existing.Matches(input, sheet))
        {
            foreach (var item in existing.Values) yield return item;
            yield break;
        }

        _lastSheet = null;
        ValidateOpenXmlBudget(stream);
        using var workbook = SpreadsheetDocument.Open(stream, false, CreateOpenXmlOpenSettings());
        var part = GetWorkbookPart(workbook);
        var (_, worksheet) = SelectWorksheet(part, sheet);
        var shared = ReadXlsxSharedStrings(part);
        List<SheetCell>? entries = [];
        var remaining = MaxIndexCharacters;
        var rowIndex = 0;
        var formulas = 0;
        // Include empty rows/cells in implicit coordinates. Never shift across sparse entries.
        foreach (var row in ReadSheetRows(worksheet, token))
        {
            token.ThrowIfCancellationRequested();
            var nextRow = row.RowIndex is { } index ? checked((int)index.Value)
                : row.GetFirstChild<Spreadsheet.Cell>()?.CellReference?.Value is { } first
                    ? ExcelPosition(first).Row : rowIndex + 1;
            if (nextRow <= rowIndex || nextRow > 1_048_576)
                throw new DocumentToolException("XLSX rows must have ordered, unambiguous addresses.");
            rowIndex = nextRow;
            var column = 0;
            foreach (var cell in row.Elements<Spreadsheet.Cell>())
            {
                token.ThrowIfCancellationRequested();
                var (cellRow, cellColumn) = cell.CellReference?.Value is { } address
                    ? ExcelPosition(address) : (rowIndex, column + 1);
                if (cellRow != rowIndex || cellColumn <= column || cellColumn > 16_384)
                    throw new DocumentToolException("XLSX cell references must match their row and column order.");
                column = cellColumn;
                if (!HasXlsxValue(cell)) continue;
                var formula = cell.CellFormula;
                var type = formula?.FormulaType?.Value;
                var range = type == Spreadsheet.CellFormulaValues.Array || type == Spreadsheet.CellFormulaValues.DataTable
                    ? formula!.Reference?.Value ?? "" : null;
                var item = new SheetCell(rowIndex, column, GetSafeCellText(cell, shared, ref formulas),
                    formula is not null, HasStoredValue(cell), cell.DataType?.Value == Spreadsheet.CellValues.Error, range);
                if (entries is not null)
                {
                    remaining -= item.Value.Length + (range?.Length ?? 0);
                    if (remaining < 0 || entries.Count == MaxIndexedCells) entries = null;
                    else entries.Add(item);
                }
                yield return item;
            }
        }

        if (entries is not null)
            _lastSheet = new OfficeIndex<SheetCell>(input.RelativePath, input.Sha256, sheet, entries);
    }
}
