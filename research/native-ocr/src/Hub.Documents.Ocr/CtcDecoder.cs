using System.Text;

namespace Hub.Documents.Ocr;

/// <summary>
/// Pure CTC greedy decoder for the cyrillic PP-OCRv5/v6 recognition exports.
/// Extracted from the recognition loop so every contract detail is deterministically testable:
/// - blank is class 0; repeated classes collapse (emit only on class change);
/// - character classes map at index best-1 into keys;
/// - the space class sits at keys.Length+1 in these exports (empirically validated on both
///   model families — before this was understood, the decoder silently dropped it and the
///   pipeline compensated with timestep/geometry heuristics);
/// - any other out-of-range class is dropped without emitting;
/// - space emissions are recorded in emitSteps (the timestep-spacing heuristic needs them)
///   but do not count toward the mean character score.
/// </summary>
public static class CtcDecoder
{
    public readonly struct Result
    {
        public required string Text { get; init; }
        public required IReadOnlyList<int> EmitSteps { get; init; }
        public required double MeanCharScore { get; init; }
        public required int CharCount { get; init; }
    }

    /// <param name="logits">row-major [T, C] class scores (argmax decoding, no softmax needed)</param>
    /// <param name="T">number of timesteps — must satisfy logits.Length >= T*C</param>
    /// <param name="C">number of classes per timestep</param>
    /// <param name="keys">charset without blank; keys.Length+1 is the space class</param>
    public static Result Decode(ReadOnlySpan<float> logits, int T, int C, IReadOnlyList<string> keys, float spaceBias = 0f)
    {
        if (keys.Count == 0) throw new ArgumentException("charset must not be empty", nameof(keys));
        if (C < keys.Count + 2) throw new ArgumentException(
            $"class count {C} smaller than charset+blank+space ({keys.Count + 2}) — charset/model mismatch", nameof(keys));
        if (T < 0 || C <= 0 || logits.Length < (long)T * C)
            throw new ArgumentException($"logits length {logits.Length} inconsistent with T={T}, C={C}");

        var sb = new StringBuilder(T);
        var emitSteps = new List<int>(Math.Min(T, 256));
        int prev = -1;
        double scoreSum = 0; int scoreCnt = 0;
        int spaceClass = keys.Count + 1;
        for (int t = 0; t < T; t++)
        {
            int best = 0; float bestV = float.MinValue;
            int row = t * C;
            for (int c = 0; c < C; c++)
            {
                float v = logits[row + c];
                if (c == spaceClass) v += spaceBias;
                if (v > bestV) { bestV = v; best = c; }
            }
            if (best != 0 && best != prev)
            {
                if (best == keys.Count + 1)
                {
                    sb.Append(' ');
                    emitSteps.Add(t);
                }
                else if (best - 1 < keys.Count)
                {
                    sb.Append(keys[best - 1]);
                    emitSteps.Add(t);
                    scoreSum += bestV; scoreCnt++;
                }
                // out-of-range non-space classes are dropped silently: several export
                // variants carry trailing unused classes beyond the charset
            }
            prev = best;
        }
        return new Result
        {
            Text = sb.ToString(),
            EmitSteps = emitSteps,
            MeanCharScore = scoreCnt > 0 ? scoreSum / scoreCnt : 0.0,
            CharCount = scoreCnt,
        };
    }
}
