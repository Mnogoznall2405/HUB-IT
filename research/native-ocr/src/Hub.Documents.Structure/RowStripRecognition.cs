// Row-level table recognition (V4.4 P1) — evidence-ranked architecture.
//
// V4.3 measurement proved isolated cell crops unreliable: SLANet CellBounds cut glyphs
// geometrically, padding pulls in ruling lines. Rows recognized whole read correctly on the
// same pixels. This module crops full-row strips from the ORIGINAL-resolution image,
// recognizes them with complementary engines through a word-coordinate contract, segments
// words into cells by x-overlap with column bounds, and selects the final text by
// type-aware consensus rules measured on the 26-page corpus (type+unanimous: +15 net cells,
// no regressions in simulation).
using System.Text;

namespace Hub.Documents.Structure;

/// <summary>One recognized word with pixel coordinates relative to the submitted strip image.</summary>
public sealed record RowWord(string Text, double X0, double X1, double Y, double Height, double Confidence);

/// <summary>Recognition output of one engine for one row strip.</summary>
public sealed record RowRecognition(IReadOnlyList<RowWord> Words, string Engine);

/// <summary>
/// Engine callback for row-strip recognition. Implementations must return words with
/// coordinates in the strip pixel space; empty word list is a valid negative result.
/// </summary>
public delegate RowRecognition RowStripRecognizer(byte[] stripPng);

internal static class RowStripRecognition
{
    // fold map for agreement detection ONLY — never emitted. Cyrillic lookalikes fold to latin
    // so that CF252A and its cyrillic-homoglyph misreadings compare equal; validity picks spelling.
    private static readonly Dictionary<char, char> FoldMap = new()
    {
        ['А'] = 'A', ['В'] = 'B', ['С'] = 'C', ['Е'] = 'E', ['К'] = 'K', ['М'] = 'M', ['Н'] = 'H', ['О'] = 'O',
        ['Р'] = 'P', ['Т'] = 'T', ['Х'] = 'X', ['а'] = 'a', ['е'] = 'e', ['о'] = 'o', ['р'] = 'p', ['с'] = 'c',
        ['х'] = 'x', ['у'] = 'y', ['м'] = 'm', ['н'] = 'h', ['в'] = 'b', ['к'] = 'k', ['т'] = 't'
    };

    public static string Fold(string s)
    {
        var sb = new StringBuilder(s.Length);
        foreach (var ch in s.Trim())
            sb.Append(FoldCore(ch));
        return string.Join(' ', sb.ToString().ToLowerInvariant().Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));
    }

    private static char FoldCore(char ch)
    {
        if (FoldMap.TryGetValue(ch, out var m)) return char.ToLowerInvariant(m);
        var upper = char.ToUpperInvariant(ch);
        if (upper != ch && FoldMap.TryGetValue(upper, out var m2)) return char.ToLowerInvariant(m2);
        return ch;
    }

    public static string NormalizeSpace(string s) =>
        string.Join(' ', (s ?? "").Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));

    /// <summary>Script consistency: alphabetic words should be single-script; mixed is an error signature.</summary>
    private static bool ScriptConsistent(string word)
    {
        int cyr = 0, lat = 0;
        foreach (var ch in word)
        {
            if ((ch >= 'а' && ch <= 'я') || (ch >= 'А' && ch <= 'Я') || ch == 'ё' || ch == 'Ё') cyr++;
            else if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')) lat++;
        }
        return !(cyr > 0 && lat > 0);
    }

    /// <summary>
    /// Principled validity score in [0,1]: penalizes ruling-line bracket artifacts (geometry noise
    /// from vertical table rules entering the strip) and mixed-script alphabetic words.
    /// </summary>
    public static double Validity(string text)
    {
        var t = NormalizeSpace(text);
        if (t.Length == 0) return 0.0;
        var score = 1.0;
        if (t.StartsWith('[') || t.EndsWith(']') || t.StartsWith('|') || t.EndsWith('|') ||
            t.Contains(" [") || t.Contains("] ") || t.Contains(" |") || t.Contains("| "))
            score -= 0.45;
        var words = t.Split(new[] { ' ', '/' }, StringSplitOptions.RemoveEmptyEntries)
            .Where(w => w.Any(char.IsLetter)).ToList();
        if (words.Count > 0)
        {
            var inconsistent = words.Count(w => !ScriptConsistent(w));
            score -= 0.35 * inconsistent / words.Count;
        }
        return score;
    }

    public static bool IsNumericish(string t)
    {
        var s = NormalizeSpace(t).Replace(" ", "");
        if (s.Length == 0 || !s.Any(char.IsDigit)) return false;
        return s.All(ch => char.IsDigit(ch) || ch == ',' || ch == '.');
    }

    /// <summary>Geometric word-to-cell assignment: maximal x-overlap wins; straddlers by center.</summary>
    public static string SegmentCell(IReadOnlyList<RowWord> words, IReadOnlyList<(int col, double x0, double x1)> cols, int targetCol)
    {
        var assigned = new List<(double x, string text)>();
        foreach (var w in words)
        {
            if (w.Text.Trim().Length == 0) continue;
            double bestOverlap = 0;
            var bestCol = -1;
            foreach (var c in cols)
            {
                var ov = Math.Min(w.X1, c.x1) - Math.Max(w.X0, c.x0);
                if (ov > bestOverlap) { bestOverlap = ov; bestCol = c.col; }
            }
            if (bestCol < 0) continue;
            var wWidth = Math.Max(1, w.X1 - w.X0);
            if (bestOverlap / wWidth < 0.25)
            {
                var wc = (w.X0 + w.X1) / 2;
                bestCol = cols.OrderBy(c => Math.Abs((c.x0 + c.x1) / 2 - wc)).First().col;
            }
            if (bestCol == targetCol)
                assigned.Add((w.X0, w.Text));
        }
        return string.Join(" ", assigned.OrderBy(a => a.x).Select(a => a.text));
    }
}
