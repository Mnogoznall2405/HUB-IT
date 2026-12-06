using Hub.Documents.Ocr;
using Xunit;

namespace Hub.Documents.Tests;

/// <summary>
/// Regression corpus for technical identifier normalization. The cyrillic recognition model
/// emits U+2116 (numero sign) for the Latin N glyph inside serial-like tokens and maps Latin
/// letters to cyrillic homoglyphs; the corrector must restore identifiers without ever touching
/// legitimate numero usage or prose. Pure-function coverage is required because E2E output
/// depends on model resolution quirks per page, while the failure mode itself is deterministic
/// per-token substitution.
/// </summary>
public class TechnicalIdentifierTests
{
    // serials verified against the v5.1 corpus ground truth (21 pages, SN-HB-… family)
    public static IEnumerable<object[]> VerifiedCorpusSerials()
    {
        var serials = new[]
        {
            "SN-HB-260074/12", "SN-HB-260037/11", "SN-HB-260111/13", "SN-HB-260185/15",
            "SN-HB-260222/16", "SN-HB-260370/20", "SN-HB-260407/21", "SN-HB-260444/22",
            "SN-HB-260481/23", "SN-HB-260555/25", "SN-HB-260592/26", "SN-HB-260629/27",
            "SN-HB-260666/28", "SN-HB-260740/30", "SN-HB-260814/32", "SN-HB-260925/35",
            "SN-HB-260962/36", "SN-HB-260999/37", "SN-HB-261036/38", "SN-HB-261110/40",
            "SN-HB-261184/42",
        };
        foreach (var s in serials)
            yield return new object[] { s };
    }

    [Theory]
    [MemberData(nameof(VerifiedCorpusSerials))]
    public void NumeroSignInsideSerialRestoresToLatinN(string serial)
    {
        // corruption actually observed in accurate-profile raw output: N -> U+2116
        var corrupted = serial.Replace("SN-", "S\u2116-");
        var result = LiteOcrEngine.FixSerialHomoglyphs(corrupted);
        Assert.Equal(serial, result);
    }

    [Theory]
    [MemberData(nameof(VerifiedCorpusSerials))]
    public void CyrillicHomoglyphsInsideSerialRestoreToLatin(string serial)
    {
        // corruption pattern: cyrillic НВ for latin HB (observed raw: "S№-НВ-260074/12")
        var corrupted = serial.Replace("HB", "НВ");
        var result = LiteOcrEngine.FixSerialHomoglyphs(corrupted);
        Assert.Equal(serial, result);
    }

    [Fact]
    public void CombinedNumeroAndHomoglyphCorruptionRestoresFully()
    {
        // the exact raw line observed in the accurate profile benchmark output
        var result = LiteOcrEngine.FixSerialHomoglyphs("S\u2116-НВ-260074/12");
        Assert.Equal("SN-HB-260074/12", result);
    }

    [Fact]
    public void LegitimateNumeroUsageIsNeverTouched()
    {
        Assert.Equal("Документ \u2116 126 от 03.11.2026",
            LiteOcrEngine.FixSerialHomoglyphs("Документ \u2116 126 от 03.11.2026"));
    }

    [Fact]
    public void NumeroBeforeDigitsWithoutLetterStaysUntouched()
    {
        // "№126" glued by missing whitespace: no letters in the run, not a serial context
        Assert.Equal("\u2116126", LiteOcrEngine.FixSerialHomoglyphs("\u2116126"));
    }

    [Fact]
    public void ProseWithoutDigitsStaysUntouched()
    {
        Assert.Equal("Оплата по счёту", LiteOcrEngine.FixSerialHomoglyphs("Оплата по счёту"));
    }

    [Fact]
    public void CorrectSerialsPassThroughUnchanged()
    {
        Assert.Equal("SN-HB-260074/12", LiteOcrEngine.FixSerialHomoglyphs("SN-HB-260074/12"));
    }
}
