using System.Text;

namespace Hub.Documents.Structure;

/// <summary>
/// Parses SLANet table HTML into a row x column cell matrix. Handles thead/tbody uniformly,
/// decodes HTML entities, expands colspan/rowspan into a rectangular grid (span origin keeps
/// the content, covered positions are empty — span metadata available via <see cref="ParseDetailed"/>).
/// </summary>
public static class TableHtmlMatrix
{
    public sealed record Cell(string Text, int RowSpan, int ColSpan, bool IsCovered);

    private sealed class RawCell
    {
        public string Text = "";
        public int RowSpan = 1;
        public int ColSpan = 1;
    }

    public static List<List<string>> Parse(string html)
    {
        return ParseDetailed(html).Select(row => row.Select(c => c.IsCovered ? "" : c.Text).ToList()).ToList();
    }

    /// <summary> Parses with span metadata: every grid position is present; covered positions carry
    /// IsCovered=true and empty text. Multi-line cell content is joined with a single space.</summary>
    public static List<List<Cell>> ParseDetailed(string html)
    {
        var rawRows = Tokenize(html);
        return ExpandGrid(rawRows);
    }

    private static List<List<RawCell>> Tokenize(string html)
    {
        var rows = new List<List<RawCell>>();
        var currentRow = new List<RawCell>();
        var cellText = new StringBuilder();
        RawCell? currentCell = null;
        var inRow = false;
        var inCell = false;

        var i = 0;
        while (i < html.Length)
        {
            if (html[i] == '<')
            {
                var end = html.IndexOf('>', i);
                if (end < 0) break;
                var tagContent = html.Substring(i + 1, end - i - 1).Trim().TrimEnd('/');
                var closing = tagContent.StartsWith('/');
                var parts = closing ? tagContent.Substring(1) : tagContent;
                var name = parts.Split(' ')[0].ToLowerInvariant();

                if (name == "tr")
                {
                    if (closing)
                    {
                        rows.Add(currentRow);
                        currentRow = new List<RawCell>();
                        inRow = false;
                    }
                    else
                    {
                        inRow = true;
                    }
                }
                else if (name is "td" or "th")
                {
                    if (closing)
                    {
                        if (inRow && currentCell != null)
                        {
                            currentCell.Text = DecodeEntities(cellText.ToString());
                            currentRow.Add(currentCell);
                        }
                        cellText.Clear();
                        currentCell = null;
                        inCell = false;
                    }
                    else
                    {
                        currentCell = new RawCell
                        {
                            RowSpan = ParseSpan(tagContent, "rowspan"),
                            ColSpan = ParseSpan(tagContent, "colspan")
                        };
                        inCell = true;
                    }
                }
                i = end + 1;
            }
            else
            {
                if (inCell)
                {
                    var end = html.IndexOf('<', i);
                    if (end < 0) end = html.Length;
                    cellText.Append(html, i, end - i);
                    i = end;
                }
                else
                {
                    i++;
                }
            }
        }
        return rows;
    }

    private static int ParseSpan(string tagContent, string attr)
    {
        var idx = tagContent.IndexOf(attr, StringComparison.OrdinalIgnoreCase);
        if (idx < 0) return 1;
        var eq = tagContent.IndexOf('=', idx);
        if (eq < 0) return 1;
        var p = eq + 1;
        while (p < tagContent.Length && tagContent[p] == ' ') p++;
        if (p < tagContent.Length && (tagContent[p] == '"' || tagContent[p] == '\''))
        {
            var quote = tagContent[p++];
            var end = tagContent.IndexOf(quote, p);
            if (end > p && int.TryParse(tagContent.Substring(p, end - p), out var v))
                return Math.Max(1, Math.Min(v, 100));
            return 1;
        }
        var start = p;
        while (p < tagContent.Length && char.IsDigit(tagContent[p])) p++;
        if (p > start && int.TryParse(tagContent.Substring(start, p - start), out var v2))
            return Math.Max(1, Math.Min(v2, 100));
        return 1;
    }

    private static List<List<Cell>> ExpandGrid(List<List<RawCell>> rawRows)
    {
        // occupancy-driven placement: each cell goes to the first free column of its row;
        // spans reserve covered positions across subsequent rows
        var grid = new List<List<Cell?>>();
        for (var r = 0; r < rawRows.Count; r++)
        {
            while (grid.Count <= r)
                grid.Add(new List<Cell?>());
            var gridRow = grid[r];
            var col = 0;
            foreach (var raw in rawRows[r])
            {
                while (col < gridRow.Count && gridRow[col] != null)
                    col++;
                for (var dr = 0; dr < raw.RowSpan; dr++)
                {
                    while (grid.Count <= r + dr)
                        grid.Add(new List<Cell?>());
                    var target = grid[r + dr];
                    for (var dc = 0; dc < raw.ColSpan; dc++)
                    {
                        while (target.Count <= col + dc)
                            target.Add(null);
                        var covered = dr != 0 || dc != 0;
                        target[col + dc] = new Cell(covered ? "" : raw.Text.Trim(), raw.RowSpan, raw.ColSpan, covered);
                    }
                }
                col += raw.ColSpan;
            }
        }

        var maxCols = grid.Count == 0 ? 0 : grid.Max(g => g.Count);
        var result = new List<List<Cell>>();
        foreach (var row in grid)
        {
            var outRow = new List<Cell>();
            for (var c = 0; c < maxCols; c++)
                outRow.Add(c < row.Count && row[c] != null ? row[c]! : new Cell("", 1, 1, false));
            result.Add(outRow);
        }
        return result;
    }

    internal static string DecodeEntities(string text)
    {
        if (!text.Contains('&'))
            return NormalizeWhitespace(text);
        var sb = new StringBuilder(text.Length);
        for (var i = 0; i < text.Length; i++)
        {
            if (text[i] == '&')
            {
                var semi = text.IndexOf(';', i, Math.Min(12, text.Length - i));
                if (semi > i)
                {
                    var entity = text.Substring(i + 1, semi - i - 1);
                    var decoded = entity switch
                    {
                        "amp" => "&",
                        "lt" => "<",
                        "gt" => ">",
                        "quot" => "\"",
                        "apos" => "'",
                        "nbsp" => " ",
                        _ when entity.StartsWith("#x", StringComparison.OrdinalIgnoreCase) &&
                               int.TryParse(entity.Substring(2), System.Globalization.NumberStyles.HexNumber, null, out var hex) =>
                            ((char)hex).ToString(),
                        _ when entity.StartsWith('#') && int.TryParse(entity.Substring(1), out var dec) =>
                            ((char)dec).ToString(),
                        _ => null
                    };
                    if (decoded != null)
                    {
                        sb.Append(decoded);
                        i = semi;
                        continue;
                    }
                }
            }
            sb.Append(text[i]);
        }
        return NormalizeWhitespace(sb.ToString());
    }

    private static string NormalizeWhitespace(string text)
    {
        // multi-line cell content collapses to single spaces; line structure inside a cell
        // is layout, not content
        var sb = new StringBuilder(text.Length);
        var pendingSpace = false;
        foreach (var c in text)
        {
            if (char.IsWhiteSpace(c))
            {
                pendingSpace = sb.Length > 0;
            }
            else
            {
                if (pendingSpace)
                {
                    sb.Append(' ');
                    pendingSpace = false;
                }
                sb.Append(c);
            }
        }
        return sb.ToString();
    }
}
