using System.Text;

namespace Hub.AgentTools.Documents;

public sealed partial class DocumentToolService
{
    private static readonly Encoding StrictUtf8 = new UTF8Encoding(false, true);
    private static readonly Encoding StrictUtf16Le = new UnicodeEncoding(false, true, true);
    private static readonly Encoding StrictUtf16Be = new UnicodeEncoding(true, true, true);

    private static (string Text, bool Truncated) DecodeText(Stream stream, int maxChars, CancellationToken cancellationToken)
    {
        Span<byte> prefix = stackalloc byte[3];
        var bytes = stream.ReadAtLeast(prefix, prefix.Length, false);
        var encoding = StrictUtf8;
        stream.Position = 0;
        if (bytes == 3 && prefix is [0xef, 0xbb, 0xbf])
        {
            stream.Position = 3;
        }
        else if (bytes >= 2 && (prefix[..2].SequenceEqual(StrictUtf16Le.Preamble) || prefix[..2].SequenceEqual(StrictUtf16Be.Preamble)))
        {
            encoding = prefix[0] == 0xff ? StrictUtf16Le : StrictUtf16Be;
            stream.Position = 2;
        }

        using var reader = new StreamReader(stream, encoding, detectEncodingFromByteOrderMarks: false, leaveOpen: true);
        var text = new StringBuilder();
        Span<char> buffer = stackalloc char[4096];
        var truncated = false;
        try
        {
            int count;
            while ((count = reader.Read(buffer)) != 0)
            {
                cancellationToken.ThrowIfCancellationRequested();
                foreach (var c in buffer[..count])
                {
                    if (char.IsControl(c) && c is not ('\r' or '\n' or '\t'))
                    {
                        throw new DocumentToolException("Text files cannot contain binary control characters.");
                    }
                }

                var retained = Math.Min(count, maxChars - text.Length);
                text.Append(buffer[..retained]);
                truncated |= retained != count;
            }
        }
        catch (DecoderFallbackException)
        {
            throw new DocumentToolException("Text files must use UTF-8 or BOM-marked UTF-16.");
        }

        if (text.Length > 0 && char.IsHighSurrogate(text[^1]))
        {
            text.Length--;
        }

        return (text.ToString(), truncated);
    }

    // Keep the extra MCP payload bounded across all sheets in one response.
    private const int MaxCountedColumns = 16;

    private static IReadOnlyList<DocumentColumnCounts>? ReadDelimitedCounts(
        string text, string extension, CancellationToken cancellationToken)
    {
        try
        {
            // Detection already parses the whole file under the same row and size limits.
            var table = extension == ".tsv"
                ? ParseDelimitedTable(text, false, '\t', MaxTableRowsTotal, new TableExtractionBudget(), cancellationToken)
                : DetectCsvSeparator(text, false, cancellationToken).Table;
            return CountColumns(table, MaxCountedColumns, cancellationToken);
        }
        catch (DocumentToolException)
        {
            // read_document must still return literal text for malformed or ambiguous CSV.
            return null;
        }
    }

    private static IReadOnlyList<DocumentColumnCounts>? CountColumns(
        DocumentTableResult table, int remainingColumns, CancellationToken cancellationToken)
    {
        var rows = table.Rows;
        if (table.Truncated || rows.Count < 2 || remainingColumns <= 0)
            return null;
        var width = rows.Max(row => row.Count);
        if (width == 0 || width > remainingColumns)
            return null;

        var result = new DocumentColumnCounts[width];
        var counts = new Dictionary<string, int>(StringComparer.Ordinal);
        for (var column = 0; column < width; column++)
        {
            counts.Clear();
            var nonEmpty = 0;
            var seenOnce = 0;
            // Do not assume a header or normalise identifiers, whitespace or numeric text.
            // Count the suffix first and add the first row to get both views in one pass.
            var body = new ColumnValueCounts(0, 0, 0);
            for (var index = rows.Count - 1; index >= 0; index--)
            {
                if ((index & 255) == 0) cancellationToken.ThrowIfCancellationRequested();
                if (index == 0) body = new ColumnValueCounts(nonEmpty, counts.Count, seenOnce);
                var row = rows[index];
                if (column >= row.Count || row[column].Length == 0) continue;
                var text = row[column];
                counts.TryGetValue(text, out var previous);
                counts[text] = previous + 1;
                nonEmpty++;
                if (previous == 0) seenOnce++;
                if (previous == 1) seenOnce--;
            }
            result[column] = new DocumentColumnCounts(new ColumnValueCounts(nonEmpty, counts.Count, seenOnce), body);
        }
        return result;
    }

    private static char? CsvSeparator(string? csvDelimiter) => csvDelimiter switch
    {
        null or "," => ',',
        ";" => ';',
        "auto" => null,
        _ => throw new DocumentToolException("csvDelimiter must be a comma, a semicolon or auto."),
    };

    private static DocumentTableResult ExtractDelimitedTable(
        Stream stream, char? separator, int maxRows, TableExtractionBudget budget, CancellationToken cancellationToken,
        bool includeCounts = false, bool implicitComma = false)
    {
        var (text, inputTruncated) = DecodeText(stream, MaxExtractionCharacters, cancellationToken);
        var delimiter = separator ?? DetectCsvSeparator(text, inputTruncated, cancellationToken).Separator;
        var table = ParseDelimitedTable(text, inputTruncated, delimiter, maxRows, budget, cancellationToken);
        if (!includeCounts || table.Truncated) return table;

        // Preserve the historic comma default. A literal row from a semicolon
        // export is not a reliable unit for counting identifiers.
        if (implicitComma)
        {
            try
            {
                if (DetectCsvSeparator(text, false, cancellationToken).Separator != delimiter) return table;
            }
            catch (DocumentToolException)
            {
                return table;
            }
        }
        return table with { ColumnCounts = CountColumns(table, MaxCountedColumns, cancellationToken) };
    }

    private static (char Separator, DocumentTableResult Table) DetectCsvSeparator(
        string text, bool inputTruncated, CancellationToken cancellationToken)
    {
        const string ambiguous = "CSV delimiter is ambiguous or the input is incomplete. Set csvDelimiter explicitly to ',' or ';'.";
        if (inputTruncated) throw new DocumentToolException(ambiguous);

        // A preview of one row must choose the same dialect as a workbook export.
        // Use the strict parser and separate bounded budgets for both candidates.
        int Width(char separator, out DocumentTableResult? table)
        {
            table = null;
            try
            {
                table = ParseDelimitedTable(text, false, separator, MaxTableRowsTotal, new TableExtractionBudget(), cancellationToken);
            }
            catch (DocumentToolException)
            {
                return 0; // Quoting that is invalid for one dialect may be valid for the other.
            }

            if (table.Truncated) throw new DocumentToolException(ambiguous);
            if (table.Rows.Count == 0) return 0;
            var width = table.Rows[0].Count;
            if (width > 1 && table.Rows.Count == 1) return 0;
            if (table.Rows.All(row => row.Count == width)) return width;
            // A second multi-field header with a ragged body could be a damaged
            // export. Treating its decimal commas as delimiters would lose amounts.
            if (width > 1) throw new DocumentToolException(ambiguous);
            return 0;
        }

        return (Width(',', out var comma), Width(';', out var semicolon)) switch
        {
            (1, 1) => (',', comma!),
            (> 1, <= 1) => (',', comma!),
            (<= 1, > 1) => (';', semicolon!),
            _ => throw new DocumentToolException(ambiguous),
        };
    }

    private static DocumentTableResult ParseDelimitedTable(
        string text, bool inputTruncated, char separator, int maxRows, TableExtractionBudget budget, CancellationToken cancellationToken)
    {
        var rows = new List<IReadOnlyList<string>>();
        var row = new List<string>();
        var field = new StringBuilder();
        var quoted = false;
        var closedQuote = false;
        var truncated = false;

        void FinishField()
        {
            if (row.Count < MaxTableColumns)
            {
                if (field.Length > 0 && char.IsHighSurrogate(field[^1]))
                {
                    field.Length--;
                }
                row.Add(field.ToString());
            }
            else
            {
                truncated = true;
            }

            field.Clear();
            closedQuote = false;
        }

        bool FinishRow()
        {
            FinishField();
            if (rows.Count >= maxRows || !budget.TryAddRow(row.Count, row.Sum(value => value.Length)))
            {
                return false;
            }
            rows.Add(row.ToArray());
            row.Clear();
            return true;
        }

        for (var i = 0; i < text.Length; i++)
        {
            if (i % 4096 == 0)
            {
                cancellationToken.ThrowIfCancellationRequested();
            }
            var c = text[i];
            if (c == '"' && quoted)
            {
                if (i + 1 < text.Length && text[i + 1] == '"')
                {
                    i++;
                }
                else
                {
                    quoted = false;
                    closedQuote = true;
                    continue;
                }
            }
            else if (!quoted)
            {
                if (c == separator)
                {
                    FinishField();
                    continue;
                }
                if (c is '\r' or '\n')
                {
                    if (!FinishRow())
                    {
                        return new DocumentTableResult("rows", rows, rows.Count, true);
                    }
                    if (c == '\r' && i + 1 < text.Length && text[i + 1] == '\n')
                    {
                        i++;
                    }
                    continue;
                }
                if (c == '"' && field.Length == 0 && !closedQuote)
                {
                    quoted = true;
                    continue;
                }
                if (closedQuote || c == '"')
                {
                    throw new DocumentToolException("CSV/TSV has invalid field quoting.");
                }
            }

            if (field.Length < MaxCellCharacters)
            {
                field.Append(c);
            }
            else
            {
                truncated = true;
            }
        }

        if (!inputTruncated)
        {
            if (quoted)
            {
                throw new DocumentToolException("CSV/TSV has an unterminated quoted field.");
            }
            if (row.Count != 0 || field.Length != 0 || closedQuote)
            {
                // FinishField may mark the last field as truncated inside FinishRow.
                // Do not write an earlier value of the flag back over that result.
                if (!FinishRow())
                {
                    truncated = true;
                }
            }
        }

        return new DocumentTableResult("rows", rows, rows.Count, truncated || inputTruncated);
    }
}
