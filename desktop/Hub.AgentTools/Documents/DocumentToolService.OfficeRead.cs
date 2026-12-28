using System.Globalization;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Text.Unicode;
using ClosedXML.Excel;
using DocumentFormat.OpenXml;
using W = DocumentFormat.OpenXml.Wordprocessing;

namespace Hub.AgentTools.Documents;

public sealed partial class DocumentToolService
{
    private static readonly JsonSerializerOptions CellTextJson = new()
    {
        Encoder = JavaScriptEncoder.Create(UnicodeRanges.BasicLatin, UnicodeRanges.Cyrillic),
    };

    private static (int Row, int Column) ExcelPosition(string address)
    {
        // This runs for every explicit cell, including those outside the requested
        // window. Parse ASCII A1 in place without allocating regex groups per cell.
        var pos = address.StartsWith('$') ? 1 : 0;
        var column = 0;
        while (pos < address.Length && char.IsAsciiLetter(address[pos]) && column <= 16_384)
            column = column * 26 + char.ToUpperInvariant(address[pos++]) - 'A' + 1;
        if (pos < address.Length && address[pos] == '$') pos++;
        if (column is >= 1 and <= 16_384 && pos < address.Length && address[pos] != '0' && address.Length - pos <= 7)
        {
            var row = 0;
            while (pos < address.Length && char.IsAsciiDigit(address[pos]))
                row = row * 10 + address[pos++] - '0';
            if (pos == address.Length && row is >= 1 and <= 1_048_576)
                return (row, column);
        }

        throw new DocumentToolException("Use an Excel address between A1 and XFD1048576.");
    }

    private static (int Top, int Left, int Bottom, int Right) ExcelBounds(string range)
    {
        if (range.Length is 0 or > 25 || range.Count(c => c == ':') > 1)
            throw new DocumentToolException("cellRange must be one cell or one rectangle, e.g. B2:C10.");
        var bounds = range.Split(':');
        var (top, left) = ExcelPosition(bounds[0]);
        var (bottom, right) = ExcelPosition(bounds[^1]);
        if (bottom < top || right < left)
            throw new DocumentToolException("XLSX cell range must be ordered.");
        return (top, left, bottom, right);
    }

    private static (string Text, int Sheets, int TablesCount, bool Truncated) ReadExcelRange(
        IEnumerable<SheetCell> source, string? range, string? findText, int maxChars, List<string> warnings, CancellationToken token)
    {
        var (top, left, bottom, right) = range is null ? (1, 1, 1_048_576, 16_384) : ExcelBounds(range);
        var width = right - left + 1;
        if (range is not null && (width > MaxTableColumns || (bottom - top + 1) * width > 5000))
            throw new DocumentToolException("cellRange must be ordered and cover at most 100 columns and 5000 cells.");

        var results = new SortedDictionary<(int Row, int Column), (string? Value, bool Calculated, bool Error)>();
        var pending = new HashSet<(int Row, int Column)>();
        var formulas = 0;
        var missing = 0;
        var errors = 0;
        var remaining = MaxOpenXmlTextCharacters;
        foreach (var cell in source)
        {
            token.ThrowIfCancellationRequested();
            // The array or data table anchor can lie outside the requested window.
            if (cell.CalculationRange is { } calculation)
            {
                var (r1, c1, r2, c2) = ExcelBounds(calculation);
                if (r1 != cell.Row || c1 != cell.Column)
                    throw new DocumentToolException("XLSX calculation range has an inconsistent anchor.");
                if (c2 < left || c1 > right) continue;
                for (int r = Math.Max(top, r1); r <= Math.Min(bottom, r2); r++)
                for (int c = Math.Max(left, c1); c <= Math.Min(right, c2); c++)
                {
                    if (pending.Count >= MaxTableCellsTotal)
                        throw new DocumentToolException("Narrow cellRange to search this large array or data table.");
                    if (!pending.Add((r, c)))
                        throw new DocumentToolException("XLSX calculation ranges overlap.");
                }
            }

            if (cell.Row < top || cell.Row > bottom || cell.Column < left || cell.Column > right)
                continue;
            var position = (cell.Row, cell.Column);
            var calculated = pending.Remove(position) || cell.Formula;
            if (calculated)
            {
                formulas++;
                if (!cell.Stored) missing++;
            }
            if (findText is not null)
            {
                // A shared string can be referenced thousands of times in a small XML file.
                remaining -= cell.Value.Length;
                if (remaining < 0)
                    throw new DocumentToolException("Narrow cellRange to search this much repeated text.");
                if (results.Count > 200 || !cell.Stored || !cell.Value.Contains(findText, StringComparison.OrdinalIgnoreCase))
                    continue;
            }
            if (cell.Error) errors++;
            results[position] = (calculated && !cell.Stored ? null : cell.Value, calculated, cell.Error);
        }

        if (range is not null && findText is null)
            foreach (var position in pending)
                results.Add(position, (null, true, false));
        AddFormulaWarning(warnings, formulas + pending.Count, missing + pending.Count);
        if (errors > 0)
            warnings.Add("cell_errors: cell_error and formula_error are Excel errors. Do not use them as values.");

        var output = new StringBuilder();
        var emitted = 0;
        foreach (var (position, result) in results)
        {
            token.ThrowIfCancellationRequested();
            var value = result.Value;
            var kind = value is null ? "formula_no_cache"
                : result.Error ? (result.Calculated ? "formula_error" : "cell_error")
                : result.Calculated ? "formula_cached" : "value";
            var label = XLHelper.GetColumnLetterFromNumber(position.Column) + position.Row.ToString(CultureInfo.InvariantCulture);
            var line = label + "\t" + kind;
            if (value is not null && value.Length <= maxChars)
                line += "\t" + JsonSerializer.Serialize(value, CellTextJson);
            if ((findText is not null && emitted >= 200) || value?.Length > maxChars ||
                output.Length + (output.Length > 0 ? 1 : 0) + line.Length > maxChars)
            {
                if (emitted == 0 && findText is not null && value is not null)
                    output.Append(ExcelMatchExcerpt(label, kind, value, findText, maxChars));
                warnings.Add(emitted > 0
                    ? $"extraction_truncated: continue at {label} with a narrower cellRange."
                    : maxChars < MaxChars
                        ? $"extraction_truncated: incomplete value at {label}. Increase maxChars for the complete cell."
                        : $"extraction_truncated: {label} exceeds the maximum response size. Do not retry the same read.");
                break;
            }

            if (emitted++ > 0)
                output.Append('\n');
            output.Append(line);
        }
        return (output.ToString(), 1, output.Length == 0 ? 0 : 1, emitted < results.Count);
    }

    private static string ExcelMatchExcerpt(string label, string kind, string value, string term, int maxChars)
    {
        var prefix = label + "\t" + kind + "_excerpt\t";
        var match = value.IndexOf(term, StringComparison.OrdinalIgnoreCase);
        var context = Math.Min(512, maxChars / 2);
        // Keep the entire match, Unicode scalar boundaries and a complete JSON string.
        while (true)
        {
            var first = Math.Max(0, match - context);
            var end = Math.Min(value.Length, match + term.Length + context);
            if (char.IsLowSurrogate(value[first])) first++;
            if (char.IsHighSurrogate(value[end - 1])) end--;
            var line = prefix + JsonSerializer.Serialize(value[first..end], CellTextJson);
            if (line.Length <= maxChars) return line;
            if (context == 0) return label + "\t" + kind + "_match_only";
            context /= 2;
        }
    }

    // A structured document tag can wrap the entire table, one row, or one cell.
    // Stop at the next structural boundary to keep nested rows out of the parent table.
    private static IEnumerable<T> WordChildren<T>(OpenXmlElement parent) where T : OpenXmlElement
    {
        foreach (var child in parent.ChildElements)
        {
            if (child is T item)
                yield return item;
            else if (child is not (W.Table or W.TableRow or W.TableCell or W.Paragraph))
                foreach (var nested in WordChildren<T>(child))
                    yield return nested;
        }
    }

    private static string WordParagraphText(W.Paragraph paragraph, bool includeEmbedded = false)
    {
        var text = new StringBuilder();
        foreach (var node in paragraph.Descendants())
        {
            if (!includeEmbedded && node.Ancestors<W.Paragraph>().FirstOrDefault() != paragraph)
                continue;
            switch (node)
            {
                case W.Text literal: text.Append(literal.Text); break;
                case W.TabChar: text.Append('\t'); break;
                case W.Break or W.CarriageReturn: text.Append('\n'); break;
            }
        }
        return text.ToString();
    }

    private static string[] ReadWordCells(W.TableCell[] cells, ref bool truncated)
    {
        var values = new string[Math.Min(cells.Length, MaxTableColumns)];
        for (var i = 0; i < values.Length; i++)
        {
            var text = string.Join('\n', cells[i].Descendants<W.Paragraph>().Select(p => WordParagraphText(p))).Trim();
            values[i] = LimitCellText(text, ref truncated);
        }
        return values;
    }

    private static (string Text, int Sections, int TablesCount, bool Truncated) ReadWordParagraphs(
        IEnumerable<BodyParagraph> paragraphs, string? range, string? findText, int maxChars, CancellationToken token)
    {
        var first = 1;
        var last = int.MaxValue;
        if (range is not null)
        {
            if (range.Length > 13 || !Regex.IsMatch(range, @"\A[1-9][0-9]{0,5}(-[1-9][0-9]{0,5})?\z"))
                throw new DocumentToolException("paragraphRange must be a paragraph number or range such as 21-30.");
            var bounds = range.Split('-');
            first = int.Parse(bounds[0], CultureInfo.InvariantCulture);
            last = int.Parse(bounds[^1], CultureInfo.InvariantCulture);
            if (last < first || last - first >= 200)
                throw new DocumentToolException("paragraphRange must be ordered and cover up to 200 paragraphs.");
        }

        var tables = new HashSet<int>();
        var output = new StringBuilder();
        var number = 0;
        var matches = 0;
        var truncated = false;
        foreach (var paragraph in paragraphs)
        {
            token.ThrowIfCancellationRequested();
            if (++number > last)
                break;
            if (number < first)
                continue;
            var text = paragraph.Text;
            var match = findText is null ? 0 : text.IndexOf(findText, StringComparison.OrdinalIgnoreCase);
            if (match < 0)
                continue;
            if (++matches > 200 || output.Length >= maxChars)
            {
                truncated = true;
                break;
            }

            var label = number.ToString(CultureInfo.InvariantCulture) + "\t";
            var room = maxChars - output.Length - label.Length - (output.Length == 0 ? 0 : 1);
            if (room < 0 || (findText is not null && text.Length > room && room < findText.Length + 2))
            {
                if (output.Length == 0)
                    throw new DocumentToolException("Increase maxChars to include the complete search term.");
                truncated = true;
                break;
            }

            if (paragraph.Table != 0)
                tables.Add(paragraph.Table);
            if (output.Length > 0)
                output.Append('\n');
            output.Append(label);
            if (text.Length <= room)
            {
                output.Append(text);
                continue;
            }

            truncated = true;
            if (findText is null)
                output.Append(SafePrefix(text, room));
            else
            {
                // Keep the actual match even if it is at the end of a long paragraph.
                var length = room - 2;
                var start = Math.Clamp(match - (length - findText.Length) / 2, 0, text.Length - length);
                var end = start + length;
                if (char.IsLowSurrogate(text[start])) start++;
                if (char.IsHighSurrogate(text[end - 1])) end--;
                if (start > 0) output.Append('…');
                output.Append(text, start, end - start);
                if (end < text.Length) output.Append('…');
            }
            break;
        }

        if (range is not null && number < last && !truncated)
            throw new DocumentToolException($"paragraphRange exceeds the document's {number} body paragraphs.");
        return (output.ToString(), 1, tables.Count, truncated);
    }
}
