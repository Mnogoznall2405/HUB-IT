using System.Text;

namespace Hub.Documents.Structure;

/// <summary>
/// Column-aware numeric correction for table cells. Recognition of isolated digits inside
/// table cells produces visually similar glyphs instead of digits (т/ω for 3, ∞ for 8, о/O for 0).
/// In a column whose cells are predominantly numeric, such substitutions are almost certainly
/// misread digits. Evidence: 23% of residual cell errors on corpus-main-v3 after homoglyph
/// normalization (38/168), all single-shape substitutions in numeric columns.
/// Applied ONLY to cells in columns detected as numeric — never to free-text columns.
/// </summary>
public static class NumericCellCorrector
{
    private static readonly Dictionary<char, char> ShapeToDigit = new()
    {
        ['т'] = '3', ['ω'] = '3', ['w'] = '3', ['з'] = '3', ['З'] = '3',
        ['∞'] = '8', ['в'] = '8', ['В'] = '8',
        ['о'] = '0', ['О'] = '0', ['o'] = '0', ['O'] = '0',
        ['б'] = '6'
    };

    /// <summary>
    /// Returns true when the cell text is numeric content: digits plus optional separators,
    /// whitespace, sign and nothing else.
    /// </summary>
    public static bool IsNumericCell(string text)
    {
        var hasDigit = false;
        foreach (var c in text)
        {
            if (char.IsDigit(c))
            {
                hasDigit = true;
                continue;
            }
            if (c is ' ' or '.' or ',' or '-' or '+' or '(' or ')')
                continue;
            return false;
        }
        return hasDigit;
    }

    /// <summary>
    /// Corrects digit-shape substitutions in cells of numeric columns. A column counts as numeric
    /// when at least half of its non-header cells are numeric. Rows must be rectangular
    /// (ragged rows are tolerated by skipping missing cells).
    /// </summary>
    public static List<List<string>> CorrectNumericColumns(List<List<string>> rows)
    {
        if (rows.Count < 2)
            return rows;
        var width = rows.Max(r => r.Count);
        var result = rows.Select(r => r.ToList()).ToList();
        for (var col = 0; col < width; col++)
        {
            // skip the header row (index 0) when deciding — headers are text even over numeric columns
            var dataCells = new List<string>();
            for (var row = 1; row < rows.Count; row++)
            {
                if (col < rows[row].Count && rows[row][col].Length > 0)
                    dataCells.Add(rows[row][col]);
            }
            if (dataCells.Count == 0)
                continue;
            var numericCount = dataCells.Count(IsNumericCell);
            if (numericCount * 2 < dataCells.Count)
                continue;
            // numeric column: apply shape substitution to non-conforming data cells
            for (var row = 1; row < result.Count; row++)
            {
                if (col >= result[row].Count)
                    continue;
                var cell = result[row][col];
                if (cell.Length == 0 || IsNumericCell(cell))
                    continue;
                var sb = new StringBuilder(cell.Length);
                var changed = false;
                var allMapped = true;
                foreach (var c in cell)
                {
                    if (ShapeToDigit.TryGetValue(c, out var digit))
                    {
                        sb.Append(digit);
                        changed = true;
                    }
                    else if (char.IsDigit(c) || c is ' ' or '.' or ',' or '-' or '+' or '(' or ')')
                    {
                        sb.Append(c);
                    }
                    else
                    {
                        sb.Append(c);
                        allMapped = false;
                    }
                }
                // only accept the substitution when every letter in the cell mapped to a digit —
                // partial mappings are genuine text, not a misread number
                if (changed && allMapped)
                    result[row][col] = sb.ToString();
            }
        }
        return result;
    }
}
