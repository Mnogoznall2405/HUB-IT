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

    private static DocumentTableResult ExtractDelimitedTable(
        Stream stream, char separator, int maxRows, TableExtractionBudget budget, CancellationToken cancellationToken)
    {
        var (text, inputTruncated) = DecodeText(stream, MaxExtractionCharacters, cancellationToken);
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
                truncated |= !FinishRow();
            }
        }

        return new DocumentTableResult("rows", rows, rows.Count, truncated || inputTruncated);
    }
}
