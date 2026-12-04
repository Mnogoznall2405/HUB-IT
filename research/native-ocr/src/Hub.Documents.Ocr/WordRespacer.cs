using System.Text;

namespace Hub.Documents.Ocr;

// Dictionary-based word resegmentation. NEVER alters characters — only inserts spaces.
// Safe for numbers/dates/amounts: digit-containing tokens are never split.
//
// Two backing stores with identical semantics:
// - binary fast path (wordlist.bin, generated at kit build time, SHA256-verified through
//   the manifest like every other dictionary file): frozen open-addressed hash table,
//   zero-allocation span lookups, load = read bytes + cost fill loop. Measured legacy
//   text load: ~460ms parse inside the constructor (read 88ms + lower/alloc 187ms +
//   insert 96ms + cost-pass 92ms) plus two simultaneous full dictionaries at peak.
// - legacy text path (ru.txt/en.txt): kept as fallback when no bin is provisioned.
// The bin stores raw counts, not costs: cost = -Math.Log(count/total) is recomputed at
// load with the same runtime Math.Log — bit-exact with the legacy computation.
public sealed class WordRespacer
{
    private readonly Dictionary<string, double> _cost = new(StringComparer.Ordinal);
    private readonly double _unknownBase;
    private readonly double _boundaryPenalty;

    // binary backing store (null in legacy mode)
    private byte[]? _binData;
    private double[]? _binCosts;
    private int _binTableMask;
    private int _bucketsOff;
    private int _entriesOff;
    private int _charsOff;

    public WordRespacer(string wordlistDir, double unknownBase = 10.0, double boundaryPenalty = 1.0)
    {
        _unknownBase = unknownBase;
        _boundaryPenalty = boundaryPenalty;
        var binPath = Path.Combine(wordlistDir, "wordlist.bin");
        if (File.Exists(binPath))
        {
            // fail-closed on malformed bin: the file is integrity-verified before loading,
            // so a format error means corruption the manifest chain should have caught —
            // silently degrading to an empty/partial dictionary is worse than a loud failure
            LoadBinary(binPath);
            return;
        }
        LoadTextLegacy(wordlistDir);
    }

    private void LoadBinary(string path)
    {
        var data = File.ReadAllBytes(path);
        if (data.Length < 32 || !data.AsSpan(0, 8).SequenceEqual("HUBWLD01"u8))
            throw new InvalidDataException("wordlist.bin: bad magic or truncated header");
        uint version = BitConverter.ToUInt32(data, 8);
        if (version != 1)
            throw new InvalidDataException($"wordlist.bin: unsupported version {version}");
        int wordCount = BitConverter.ToInt32(data, 12);
        int tableSize = BitConverter.ToInt32(data, 16);
        int charsBytes = BitConverter.ToInt32(data, 20);
        long total = BitConverter.ToInt64(data, 24);
        if (tableSize <= 0 || (tableSize & (tableSize - 1)) != 0)
            throw new InvalidDataException("wordlist.bin: table size not a power of two");
        long bucketsOff = 32;
        long entriesOff = bucketsOff + (long)tableSize * 4;
        long charsOff = entriesOff + (long)wordCount * 20;
        if (charsOff + charsBytes != data.Length || wordCount <= 0 || total <= 0)
            throw new InvalidDataException("wordlist.bin: inconsistent region sizes");
        var costs = new double[wordCount];
        for (int i = 0; i < wordCount; i++)
        {
            int entryOff = (int)entriesOff + i * 20;
            long count = BitConverter.ToInt64(data, entryOff + 12);
            // defense-in-depth boundary validation (P2): the SHA256 chain verifies the
            // artifact as-built, these checks reject structurally corrupt files regardless
            // of origin — one pass at load, hot-path lookups stay unchecked.
            if (count <= 0)
                throw new InvalidDataException($"wordlist.bin: entry {i} non-positive count");
            uint charByteOffset = BitConverter.ToUInt32(data, entryOff + 4);
            uint charLen = BitConverter.ToUInt16(data, entryOff + 8);
            if ((long)charByteOffset + (long)charLen * 2 > charsBytes)
                throw new InvalidDataException($"wordlist.bin: entry {i} char range exceeds chars region");
            costs[i] = -Math.Log((double)count / total);
        }
        for (int b = 0; b < tableSize; b++)
        {
            int ei = BitConverter.ToInt32(data, (int)bucketsOff + b * 4);
            if (ei < -1 || ei >= wordCount)
                throw new InvalidDataException($"wordlist.bin: bucket {b} index out of range");
        }
        _binData = data;
        _binCosts = costs;
        _binTableMask = tableSize - 1;
        _bucketsOff = (int)bucketsOff;
        _entriesOff = (int)entriesOff;
        _charsOff = (int)charsOff;
    }

    private void LoadTextLegacy(string wordlistDir)
    {
        long total = 0;
        var counts = new Dictionary<string, long>(500_000, StringComparer.Ordinal);
        foreach (var file in Directory.GetFiles(wordlistDir, "*.txt"))
        {
            foreach (var line in File.ReadLines(file))
            {
                var span = line.AsSpan();
                var sp = span.IndexOf(' ');
                if (sp <= 0) continue;
                var wordSpan = span[..sp].Trim();
                if (wordSpan.IsEmpty || !long.TryParse(span[(sp + 1)..].Trim(), out var c)) continue;
                total += c;
                string w = new string(wordSpan).ToLowerInvariant();
                if (!counts.TryGetValue(w, out var existing) || c > existing) counts[w] = c;
            }
        }
        foreach (var kvp in counts)
            _cost[kvp.Key] = -Math.Log((double)kvp.Value / total);
    }

    // FNV-1a-32 over the UTF-16LE byte layout of the span — identical to the generator's
    // hash over utf-16-le encoded words. Computed directly from chars, no encoding alloc.
    private static uint Fnv1a(ReadOnlySpan<char> w)
    {
        uint h = 2166136261;
        foreach (char ch in w)
        {
            h = (h ^ (byte)ch) * 16777619;
            h = (h ^ (byte)(ch >> 8)) * 16777619;
        }
        return h;
    }

    // Lookup of an already-lowercase span. Zero-allocation on the binary backend;
    // the legacy fallback materializes the key string exactly like the pre-bin code did.
    private bool TryLookupLower(ReadOnlySpan<char> w, out double cost)
    {
        if (_binData != null)
        {
            var data = _binData;
            uint h = Fnv1a(w);
            int idx = (int)(h & (uint)_binTableMask);
            int len = w.Length;
            while (true)
            {
                int e = BitConverter.ToInt32(data, _bucketsOff + idx * 4);
                if (e < 0)
                {
                    cost = 0;
                    return false;
                }
                int eoff = _entriesOff + e * 20;
                if (BitConverter.ToUInt32(data, eoff) == h && BitConverter.ToUInt16(data, eoff + 8) == len)
                {
                    int coff = _charsOff + BitConverter.ToInt32(data, eoff + 4);
                    bool match = true;
                    for (int k = 0; k < len; k++)
                    {
                        if ((char)(data[coff + k * 2] | (data[coff + k * 2 + 1] << 8)) != w[k])
                        {
                            match = false;
                            break;
                        }
                    }
                    if (match)
                    {
                        cost = _binCosts![e];
                        return true;
                    }
                }
                idx = (idx + 1) & _binTableMask;
            }
        }
        if (_cost.TryGetValue(new string(w), out var legacy))
        {
            cost = legacy;
            return true;
        }
        cost = 0;
        return false;
    }

    private bool KnownLower(ReadOnlySpan<char> w) => TryLookupLower(w, out _);

    // Case-insensitive known-word check: lowercases into a small stack buffer (or pool
    // for pathological lengths) instead of allocating a string per probe.
    private bool KnownAnyCase(ReadOnlySpan<char> w)
    {
        if (w.Length == 0) return false;
        if (w.Length <= 64)
        {
            Span<char> buf = stackalloc char[w.Length];
            for (int i = 0; i < w.Length; i++) buf[i] = char.ToLowerInvariant(w[i]);
            return TryLookupLower(buf, out _);
        }
        return TryLookupLower(w.ToString().ToLowerInvariant().AsSpan(), out _);
    }

    private double WordCostSpan(ReadOnlySpan<char> w)
    {
        if (w.Length <= 1) return _unknownBase + 4; // single chars are suspicious
        if (TryLookupLower(w, out var c)) return Math.Min(c, 11.0);
        return _unknownBase + w.Length * 1.8;
    }

    // Segment a glued lowercase-or-mixed alpha token; returns index positions for spaces.
    public string RespaceToken(string token)
    {
        if (token.Length < 7) return token;
        if (token.Any(char.IsDigit)) return token; // never touch numbers/serials/dates
        if (!token.Any(ch => char.IsLetter(ch))) return token;
        var lower = token.ToLowerInvariant();
        if (KnownLower(lower.AsSpan())) return token; // already a known word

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
                // span lookup instead of lower.Substring(j, len): the DP inner loop
                // previously allocated a fresh string per candidate — for a 30-char
                // glued token that is ~700 throwaway strings per token
                double cost = dp[j] + WordCostSpan(lower.AsSpan(j, len)) + (j > 0 ? _boundaryPenalty : 0);
                if (cost < dp[i]) { dp[i] = cost; back[i] = j; }
            }
        }
        // compare against keeping as one unknown word
        double wholeCost = WordCostSpan(lower.AsSpan());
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

    public bool IsKnownWord(string w) => KnownLower(w.AsSpan());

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
        bool Known(string s) => KnownAnyCase(s.AsSpan());
        // split a token into leading punctuation, cyrillic core, trailing punctuation.
        // contract text attaches commas/parentheses to words constantly; without this
        // the merge silently skips exactly the clause-final words that matter.
        static (string lead, string core, string trail) Parse(string tok)
        {
            int a = 0, b = tok.Length;
            while (a < b && !char.IsLetter(tok[a])) a++;
            while (b > a && !char.IsLetter(tok[b - 1])) b--;
            return (tok.Substring(0, a), tok.Substring(a, b - a), tok.Substring(b));
        }
        while (i < parts.Length)
        {
            var (lead0, core0, trail0) = Parse(parts[i]);
            if (!IsCyr(core0) || trail0.Length > 0)
            {
                sb.Append(parts[i]);
                i++;
                continue;
            }
            // chain of single-space-separated fragments; continuation fragments must be
            // bare cyrillic, except the final one which may carry trailing punctuation
            // (it is re-emitted after the merged word when the merge consumes it).
            var cores = new List<string> { core0 };
            int j = i;
            string endTrail = "";
            while (j + 2 < parts.Length && parts[j + 1] == " " && cores.Count < 4)
            {
                var (leadN, coreN, trailN) = Parse(parts[j + 2]);
                if (leadN.Length > 0 || !IsCyr(coreN)) break;
                cores.Add(coreN);
                j += 2;
                if (trailN.Length > 0) { endTrail = trailN; break; }
            }
            if (cores.Count == 1)
            {
                sb.Append(parts[i]);
                i++;
                continue;
            }
            // longest-prefix merge: the chain may absorb legitimate following words, so
            // the full chain rarely merges — but a shorter prefix can. A merge fires only
            // when the merged form is a dictionary word and at least one fragment is not.
            bool merged = false;
            for (int k = Math.Min(cores.Count, 4); k >= 2 && !merged; k--)
            {
                var candidate = string.Concat(cores.Take(k));
                if (!cores.Take(k).Any(c => !Known(c)) || !Known(candidate)) continue;
                sb.Append(lead0).Append(candidate);
                if (k == cores.Count) sb.Append(endTrail);
                i += (k - 1) * 2 + 1;
                merged = true;
            }
            if (!merged)
            {
                sb.Append(parts[i]);
                i++;
            }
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
        // span extraction + stack-lowered lookup instead of Substring+ToLowerInvariant
        // string pair — this probe fires per letter<->digit boundary in dense text
        return KnownAnyCase(text.AsSpan(start, len));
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
