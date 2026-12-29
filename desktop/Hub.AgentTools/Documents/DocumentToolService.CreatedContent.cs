using System.Globalization;
using System.Xml;
using DocumentFormat.OpenXml.Packaging;
using S = DocumentFormat.OpenXml.Spreadsheet;
using W = DocumentFormat.OpenXml.Wordprocessing;

namespace Hub.AgentTools.Documents;

public sealed partial class DocumentToolService
{
    internal abstract record CreatedContent;

    internal sealed record WordContent(
        string Title,
        IReadOnlyList<string> Paragraphs,
        IReadOnlyList<DocumentTableInput> Tables) : CreatedContent;

    internal sealed record SheetContent(
        string Name,
        IReadOnlyList<IReadOnlyList<string>> Rows,
        IReadOnlySet<int> NumericColumns,
        bool HasHeader) : CreatedContent;

    // Compare the already reopened package. Only the location of the first
    // difference is reported; cell values and document text stay in the file.
    private static ArtifactValidationError Mismatch(string location) =>
        new("content_mismatch", location, $"Generated content differs from the request at {location}.");

    private static bool SameText(string actual, string expected) =>
        actual == expected || (actual.Contains('\r') || expected.Contains('\r'))
        && actual.ReplaceLineEndings("\n") == expected.ReplaceLineEndings("\n");

    private static ArtifactValidationError? CheckWordContent(W.Body body, WordContent expected, CancellationToken token)
    {
        using var elements = body.ChildElements.GetEnumerator();
        if (!elements.MoveNext() || elements.Current is not W.Paragraph title || !SameText(title.InnerText, expected.Title))
            return Mismatch("title");

        for (var i = 0; i < expected.Paragraphs.Count; i++)
        {
            token.ThrowIfCancellationRequested();
            if (!elements.MoveNext() || elements.Current is not W.Paragraph p || !SameText(p.InnerText, expected.Paragraphs[i]))
                return Mismatch($"paragraph {i + 1}");
        }

        for (var i = 0; i < expected.Tables.Count; i++)
        {
            if (!elements.MoveNext() || elements.Current is not W.Table table)
                return Mismatch($"table {i + 1}");

            using var rows = table.Elements<W.TableRow>().GetEnumerator();
            var input = expected.Tables[i].Rows;
            for (var r = 0; r < input.Count; r++)
            {
                token.ThrowIfCancellationRequested();
                if (!rows.MoveNext())
                    return Mismatch($"table {i + 1} row {r + 1}");
                using var cells = rows.Current.Elements<W.TableCell>().GetEnumerator();
                for (var c = 0; c < input[r].Count; c++)
                {
                    if (!cells.MoveNext() || !SameText(cells.Current.InnerText, input[r][c]))
                        return Mismatch($"table {i + 1} R{r + 1}C{c + 1}");
                }
                if (cells.MoveNext())
                    return Mismatch($"table {i + 1} row {r + 1} width");
            }
            if (rows.MoveNext())
                return Mismatch($"table {i + 1} height");
        }

        return elements.MoveNext() ? Mismatch("document end") : null;
    }

    private static ArtifactValidationError? CheckSheetContent(
        WorkbookPart workbook, SheetContent expected, CancellationToken token)
    {
        using var sheets = EnumerateXlsxSheets(workbook).GetEnumerator();
        if (!sheets.MoveNext() || sheets.Current.Name != expected.Name)
            return Mismatch("worksheet name");
        var worksheet = sheets.Current.Part;
        if (sheets.MoveNext())
            return Mismatch("worksheet count");

        var shared = ReadXlsxSharedStrings(workbook);
        var data = worksheet.Worksheet?.GetFirstChild<S.SheetData>();
        if (data is null)
            return Mismatch("worksheet data");
        using var rows = data.Elements<S.Row>().GetEnumerator();
        for (var r = 0; r < expected.Rows.Count; r++)
        {
            token.ThrowIfCancellationRequested();
            if (!rows.MoveNext() || rows.Current.RowIndex?.Value != r + 1)
                return Mismatch($"row {r + 1}");

            // Style-only blank cells can be omitted or padded through a ragged
            // row. Compare only populated slots, at their exact addresses.
            using var cells = EnumerateXlsxCells(rows.Current).GetEnumerator();
            var input = expected.Rows[r];
            for (var c = 0; c < input.Count; c++)
            {
                if (input[c].Length == 0)
                    continue;
                var numeric = (!expected.HasHeader || r > 0) && expected.NumericColumns.Contains(c + 1);
                if (!cells.MoveNext() || cells.Current.Column != c + 1
                    || !SameCell(cells.Current.Cell, r + 1, input[c], numeric, shared))
                    return Mismatch($"R{r + 1}C{c + 1}");
            }
            if (cells.MoveNext())
                return Mismatch($"R{r + 1}C{cells.Current.Column}");
        }
        return rows.MoveNext() ? Mismatch("worksheet height") : null;
    }

    private static bool SameCell(S.Cell cell, int row, string expected, bool numeric, string[] shared)
    {
        var address = cell.CellReference?.Value;
        var digits = address.AsSpan().IndexOfAnyInRange('0', '9');
        if (cell.CellFormula is not null || digits <= 0
            || !int.TryParse(address.AsSpan(digits), NumberStyles.None,
                CultureInfo.InvariantCulture, out var actualRow) || actualRow != row)
            return false;

        var type = cell.DataType?.Value;
        if (numeric)
        {
            // Compare to the requested decimal, not to the already rounded
            // Excel double. Scientific notation in the file is legitimate.
            return (type is null || type == S.CellValues.Number)
                && decimal.TryParse(cell.CellValue?.Text, NumberStyles.Float, CultureInfo.InvariantCulture, out var number)
                && ExactDecimal(number, expected);
        }

        if (type != S.CellValues.SharedString && type != S.CellValues.InlineString && type != S.CellValues.String)
            return false;
        var formulas = 0;
        var text = GetSafeCellText(cell, shared, ref formulas);
        return SameText(text.Contains("_x", StringComparison.Ordinal) ? XmlConvert.DecodeName(text) : text, expected);
    }

    private static bool ExactDecimal(decimal actual, string expected)
    {
        if (expected.Contains('.'))
            expected = expected.TrimEnd('0').TrimEnd('.');
        if (expected == "-0")
            expected = "0";
        return actual.ToString("0.############################", CultureInfo.InvariantCulture) == expected;
    }
}
