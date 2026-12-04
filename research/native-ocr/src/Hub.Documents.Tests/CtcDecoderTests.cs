using Hub.Documents.Ocr;
using Xunit;

namespace Hub.Documents.Tests;

/// <summary>
/// Deterministic contract tests for the extracted CTC greedy decoder. The decoder is the
/// single most correctness-critical pure component in the pipeline: its silent space-drop
/// was the dominant word-gluing defect on real documents for months. Every rule — blank
/// collapse, space class position, repeat suppression, out-of-range dropping, buffer
/// bounds — is locked here against regression. Pure-function coverage is the correct level:
/// model logits are deterministic per input tensor, and these tests construct exact
/// timestep sequences that no fixed image corpus can guarantee.
/// </summary>
public class CtcDecoderTests
{
    // minimal cyrillic-like charset: blank(0) + keys[0..2] + space at keys.Count+1 = 4
    private static readonly string[] Keys = { "а", "б", "в" };
    private const int SpaceClass = 4; // keys.Count + 1
    private const int C = 6;          // one trailing unused class beyond space

    private static float[] Logits(params int[] classPerTimestep)
    {
        var x = new float[classPerTimestep.Length * C];
        for (int t = 0; t < classPerTimestep.Length; t++)
            x[t * C + classPerTimestep[t]] = 10f;
        return x;
    }

    [Fact]
    public void BlankTokenEmitsNothing()
    {
        var r = CtcDecoder.Decode(Logits(0, 0, 1, 0, 0), 5, C, Keys);
        Assert.Equal("а", r.Text);
        Assert.Equal(1, r.CharCount);
    }

    [Fact]
    public void SpaceTokenEmitsSpaceAndIsRecordedInEmitSteps()
    {
        // а blank space blank б -> "а б"
        var r = CtcDecoder.Decode(Logits(1, 0, SpaceClass, 0, 2), 5, C, Keys);
        Assert.Equal("а б", r.Text);
        Assert.Equal(3, r.EmitSteps.Count); // space IS in emit steps (timestep heuristic needs it)
        Assert.Equal(2, r.CharCount);       // but NOT in the character score count
    }

    [Fact]
    public void RepeatedCharactersCollapseOnlyWhenAdjacent()
    {
        // а а а -> "а" (CTC collapse); а blank а -> "аа" (blank separates repetitions)
        var rep = CtcDecoder.Decode(Logits(1, 1, 1), 3, C, Keys);
        Assert.Equal("а", rep.Text);
        var sep = CtcDecoder.Decode(Logits(1, 0, 1), 3, C, Keys);
        Assert.Equal("аа", sep.Text);
    }

    [Fact]
    public void RepeatedSpaceCollapses()
    {
        var r = CtcDecoder.Decode(Logits(1, SpaceClass, SpaceClass, 2), 4, C, Keys);
        Assert.Equal("а б", r.Text);
    }

    [Fact]
    public void HandlesVariousTensorSizes()
    {
        // T=1 minimal — class 3 maps to keys[2] = "в"
        var one = CtcDecoder.Decode(Logits(3), 1, C, Keys);
        Assert.Equal("в", one.Text);
        // odd timestep counts, trailing blanks
        var odd = CtcDecoder.Decode(Logits(1, 0, 2, 0, 0, 0, 1), 7, C, Keys);
        Assert.Equal("аба", odd.Text);
    }

    [Fact]
    public void LongLineDecodesCorrectly()
    {
        // 300-timestep line with interleaved blanks — the long-line defect class
        var seq = new int[300];
        for (int t = 0; t < 300; t++) seq[t] = t % 7 == 0 ? 0 : (t % 3) + 1;
        var r = CtcDecoder.Decode(Logits(seq), 300, C, Keys);
        Assert.True(r.Text.Length > 100);
        Assert.True(r.CharCount > 100);
        Assert.Equal(r.Text.Length, r.EmitSteps.Count);
    }

    [Fact]
    public void OutOfRangeTrailingClassesAreDropped()
    {
        // class 5 is beyond charset+space in this fixture — must emit nothing
        var r = CtcDecoder.Decode(Logits(1, 5, 2), 3, C, Keys);
        Assert.Equal("аб", r.Text);
    }

    [Fact]
    public void CharsetMismatchThrows()
    {
        // keys pretend 10 chars but C only allows 6 — decoder must refuse, not misdecode
        var bigKeys = Enumerable.Range(0, 10).Select(i => "x" + i).ToArray();
        Assert.Throws<ArgumentException>(() => CtcDecoder.Decode(Logits(1), 1, C, bigKeys));
    }

    [Fact]
    public void BufferUnderrunThrows()
    {
        // logits shorter than T*C — indexing would silently read garbage without the guard
        var shortBuf = new float[2 * C];
        Assert.Throws<ArgumentException>(() => CtcDecoder.Decode(shortBuf, 5, C, Keys));
    }

    [Fact]
    public void EmptyCharsetThrows()
    {
        Assert.Throws<ArgumentException>(() => CtcDecoder.Decode(Logits(1), 1, C, Array.Empty<string>()));
    }

    [Fact]
    public void MeanCharScoreReflectsLogitMagnitude()
    {
        var logits = Logits(1, 0, 2);
        logits[0 * C + 1] = 12f; // а at score 12
        logits[2 * C + 2] = 18f; // б at score 18
        var r = CtcDecoder.Decode(logits, 3, C, Keys);
        Assert.Equal(15.0, r.MeanCharScore, 3);
    }

    [Fact]
    public void CyrillicTechnicalNotationPassesThroughUnaltered()
    {
        // decoder is character-agnostic: keys may carry numero signs, subscript-like digits
        // or latin homoglyphs — it must emit exactly what the model says, normalization
        // is a downstream layer's job (TechnicalIdentifierCorrector)
        var techKeys = new[] { "№", "N", "0", "1", "-" };
        int c = techKeys.Length + 2;
        var logits = new float[5 * c];
        int[] seq = { 1, 2, 3, 4, 5 }; // № N 0 1 -  (class = keyIndex+1)
        for (int t = 0; t < 5; t++) logits[t * c + seq[t]] = 10f;
        var r = CtcDecoder.Decode(logits, 5, c, techKeys);
        Assert.Equal("№N01-", r.Text);
    }

    [Fact]
    public void EmitStepsAreParallelToText()
    {
        // the timestep-spacing heuristic indexes emitSteps[i] against text[i] —
        // parallel length is a hard contract
        var r = CtcDecoder.Decode(Logits(1, SpaceClass, 2, 0, 1), 5, C, Keys);
        Assert.Equal(r.Text.Length, r.EmitSteps.Count);
        Assert.Equal(0, r.EmitSteps[0]); // first emission at timestep 0
    }
}
