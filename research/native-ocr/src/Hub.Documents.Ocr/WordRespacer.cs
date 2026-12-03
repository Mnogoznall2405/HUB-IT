using System.Text;

namespace Hub.Documents.Ocr;

// Dictionary-based word resegmentation. NEVER alters characters — only inserts spaces.
// Safe for numbers/dates/amounts: digit-containing tokens are never split.
public sealed class WordRespacer
{
    private readonly Dictionary<string, double> _cost = new(StringComparer.Ordinal);
    private readonly double _unknownBase;
    private readonly double _boundaryPenalty;

    public WordRespacer(string wordlistDir, double unknownBase = 10.0, double boundaryPenalty = 1.0)
    {
        _unknownBase = unknownBase;
        _boundaryPenalty = boundaryPenalty;
        long total = 0;
        var raw = new List<(string w, long c)>();
        foreach (var file in Directory.GetFiles(wordlistDir, "*.txt"))
        {
            foreach (var line in File.ReadLines(file))
            {
                var sp = line.IndexOf(' ');
                if (sp <= 0) continue;
                var w = line[..sp].Trim().ToLowerInvariant();
                if (w.Length == 0 || !long.TryParse(line[(sp + 1)..].Trim(), out var c)) continue;
                raw.Add((w, c));
                total += c;
            }
        }
        foreach (var (w, c) in raw)
        {
            var cost = -Math.Log((double)c / total);
            // keep the best (lowest) cost across ru/en duplicates
            if (!_cost.TryGetValue(w, out var existing) || cost < existing) _cost[w] = cost;
        }
    }

    private double WordCost(string w)
    {
        if (w.Length <= 1) return _unknownBase + 4; // single chars are suspicious
        if (_cost.TryGetValue(w, out var c)) return Math.Min(c, 11.0);
        return _unknownBase + w.Length * 1.8;
    }

    // Segment a glued lowercase-or-mixed alpha token; returns index positions for spaces.
    public string RespaceToken(string token)
    {
        if (token.Length < 7) return token;
        if (token.Any(char.IsDigit)) return token; // never touch numbers/serials/dates
        if (!token.Any(ch => char.IsLetter(ch))) return token;
        var lower = token.ToLowerInvariant();
        if (_cost.ContainsKey(lower)) return token; // already a known word

        int n = lower.Length;
        if (n > 200) return token; // pathological, skip — DP is linear, 60 was too low: long glued runs are exactly what needs respacing
        var dp = new double[n + 1];
        var back = new int[n + 1];
        dp[0] = 0;
        for (int i = 1; i <= n; i++)
        {
            dp[i] = double.MaxValue;
            int maxLen = Math.Min(i, 24);
            for (int len = 1; len <= maxLen; len++)
            {
                int j = i - len;
                var piece = lower.Substring(j, len);
                double cost = dp[j] + WordCost(piece) + (j > 0 ? _boundaryPenalty : 0);
                if (cost < dp[i]) { dp[i] = cost; back[i] = j; }
            }
        }
        // compare against keeping as one unknown word
        double wholeCost = WordCost(lower);
        if (wholeCost <= dp[n] + 1.0) return token; // not enough evidence to split

        var cuts = new List<int>();
        for (int i = n; i > 0; i = back[i]) cuts.Add(i);
        cuts.Add(0);
        cuts.Reverse();
        var sb = new StringBuilder();
        for (int k = 0; k < cuts.Count - 1; k++)
        {
            if (k > 0) sb.Append(' ');
            sb.Append(token.Substring(cuts[k], cuts[k + 1] - cuts[k]));
        }
        return sb.ToString();
    }

    public bool IsKnownWord(string w) => _cost.ContainsKey(w);

    // Inverse correction for spurious space insertions inside words on stretched
    // justified text (measured: wide-aspect recognition splits "выполнены" into
    // "вы полнены", "Исполнителем" into "И сполнителем"). Merges adjacent cyrillic
    // fragments ONLY when the merged form is a known dictionary word and at least
    // one fragment is not — legitimate word pairs (both fragments known) are never
    // merged. Pure-cyrillic tokens only: digits/latin/serials are untouched.
    // Validated on 145 real pages: 63 improved / 0 regressed, +1121 merges.
    public string MergeSpuriousSplits(string text)
    {
        var parts = System.Text.RegularExpressions.Regex.Split(text, @"(\s+)");
        var sb = new StringBuilder(text.Length);
        int i = 0;
        bool IsCyr(string s) => s.Length > 0 && s.All(ch => (ch >= 'А' && ch <= 'я') || ch == 'Ё' || ch == 'ё');
        bool Known(string s) => _cost.ContainsKey(s.ToLowerInvariant());
        while (i < parts.Length)
        {
            var tok = parts[i];
            if (!IsCyr(tok))
            {
                sb.Append(tok);
                i++;
                continue;
            }
            // collect the chain of single-space-separated cyrillic fragments ahead
            var chain = new List<string> { tok };
            int j = i;
            while (j + 2 < parts.Length && parts[j + 1] == " " && IsCyr(parts[j + 2]) && chain.Count < 4)
            {
                chain.Add(parts[j + 2]);
                j += 2;
            }
            if (chain.Count == 1)
            {
                sb.Append(tok);
                i++;
                continue;
            }
            var mergedAll = string.Concat(chain);
            bool anyFragmentUnknown = chain.Any(c => !Known(c));
            if (chain.Count <= 4 && anyFragmentUnknown && Known(mergedAll))
            {
                sb.Append(mergedAll);
                i = j + 1;
                continue;
            }
            if (chain.Count >= 2)
            {
                var m2 = chain[0] + chain[1];
                if ((!Known(chain[0]) || !Known(chain[1])) && Known(m2))
                {
                    sb.Append(m2);
                    i += 3;
                    continue;
                }
            }
            sb.Append(tok);
            i++;
        }
        return sb.ToString();
    }

    // Is the uninterrupted letter-run containing position pos a known dictionary word
    // of length >= 3? backwards: run ends at pos; otherwise run starts at pos.
    private bool LetterRunIsKnownWord(string text, int pos, bool backwards)
    {
        int start = pos, end = pos;
        if (backwards)
        {
            while (start - 1 >= 0 && char.IsLetter(text[start - 1])) start--;
            end = pos;
        }
        else
        {
            while (end + 1 < text.Length && char.IsLetter(text[end + 1])) end++;
        }
        int len = end - start + 1;
        // len >= 3 required — len-2 was a measured regression on tables: unit tokens
        // (5шт etc) diverge from ground truth typography, autocorrection risk not worth it
        if (len < 3) return false;
        return _cost.ContainsKey(text.Substring(start, len).ToLowerInvariant());
    }

    // Respace a full recognized line token-wise; digits/punctuation preserved.
    // Insertion-only rules, never alter or drop characters:
    //  - letter<->digit direct transitions get a space ("Amount19272" -> "Amount 19272")
    //  - letter + sentence-punct(.!?:;) + letter gets a space after the punct
    public string RespaceLine(string text)
    {
        // pre-pass: insert spaces at safe boundaries before token-wise respacing.
        // alpha<->digit splits require the letter-run to be a known dictionary word
        // of length >= 3 — otherwise short product/model codes (CF252A) get destroyed.
        var pre = new StringBuilder(text.Length + 8);
        for (int i = 0; i < text.Length; i++)
        {
            char ch = text[i];
            pre.Append(ch);
            if (i + 1 >= text.Length) continue;
            char next = text[i + 1];
            bool alphaDigit = false;
            if (char.IsLetter(ch) && char.IsDigit(next))
                alphaDigit = LetterRunIsKnownWord(text, i, backwards: true);
            else if (char.IsDigit(ch) && char.IsLetter(next))
                alphaDigit = LetterRunIsKnownWord(text, i + 1, backwards: false);
            bool punctLetter = char.IsLetter(next) && i > 0 && char.IsLetter(text[i - 1])
                && (ch == '.' || ch == '!' || ch == '?' || ch == ':' || ch == ';');
            if (alphaDigit || punctLetter) pre.Append(' ');
        }
        var sb = new StringBuilder();
        var cur = new StringBuilder();
        void Flush()
        {
            if (cur.Length > 0) { sb.Append(RespaceToken(cur.ToString())); cur.Clear(); }
        }
        foreach (var ch in pre.ToString())
        {
            if (char.IsLetter(ch)) cur.Append(ch);
            else { Flush(); sb.Append(ch); }
        }
        Flush();
        return sb.ToString();
    }
}



