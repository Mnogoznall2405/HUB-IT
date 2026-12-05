using Hub.Documents.Ocr;
using Xunit;

namespace Hub.Documents.Tests;

/// <summary>
/// Regression corpus for spurious-space merging (MergeSpuriousSplits). Wide-aspect recognition
/// of stretched justified text splits words mid-letter-run ("выполнены" -> "вы полнены");
/// the merge must restore exactly those splits using dictionary evidence without ever merging
/// legitimate word pairs or touching technical identifiers. Deterministic per-token logic —
/// pure-function coverage with a fixture wordlist is the correct level (E2E depends on model
/// resolution quirks per page).
/// </summary>
public class SpuriousMergeTests : IDisposable
{
    private readonly string _dir;
    private readonly WordRespacer _respacer;

    public SpuriousMergeTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "merge-test-wl-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
        // frequency format: "<word> <count>" — mirrors production ru.txt/en.txt layout
        File.WriteAllText(Path.Combine(_dir, "ru.txt"), string.Join('\n', new[]
        {
            "выполнены 150", "исполнителем 130", "надлежащим 100", "установленный 110",
            "работы 5000", "в 2000000", "вы 1000000", "и 2900000", "качеством 300",
            "заказчик 800", "вправе 400", "договор 9000", "срок 3000", "установлен 200",
        }));
        _respacer = new WordRespacer(_dir);
    }

    public void Dispose()
    {
        try { Directory.Delete(_dir, recursive: true); } catch { /* best effort */ }
    }

    [Fact]
    public void MergesSplitWhenSecondFragmentUnknown()
    {
        // "вы" is a legitimate word but "полнены" is not — the split reading is impossible
        Assert.Equal("выполнены", _respacer.MergeSpuriousSplits("вы полнены"));
    }

    [Fact]
    public void MergesCapitalizedSentenceStart()
    {
        Assert.Equal("Исполнителем несет", _respacer.MergeSpuriousSplits("И сполнителем несет"));
    }

    [Fact]
    public void MergesTripleFragmentChain()
    {
        Assert.Equal("с надлежащим качеством", _respacer.MergeSpuriousSplits("с надле жа щим качеством"));
    }

    [Fact]
    public void NeverMergesLegitimateWordPairs()
    {
        // both fragments known words — must stay split even though a merge candidate exists nowhere
        Assert.Equal("выполнены работы", _respacer.MergeSpuriousSplits("выполнены работы"));
        Assert.Equal("заказчик вправе", _respacer.MergeSpuriousSplits("заказчик вправе"));
    }

    [Fact]
    public void NeverMergesWhenMergedFormUnknown()
    {
        Assert.Equal("срок годности", _respacer.MergeSpuriousSplits("срок годности"));
    }

    [Fact]
    public void NeverTouchesDigitsAndLatin()
    {
        // technical identifiers must be invariant — merge is cyrillic-only by construction
        Assert.Equal("SN-HB 260074 серия", _respacer.MergeSpuriousSplits("SN-HB 260074 серия"));
        Assert.Equal("CF 252 A работы", _respacer.MergeSpuriousSplits("CF 252 A работы"));
        Assert.Equal("22560,00 руб", _respacer.MergeSpuriousSplits("22560,00 руб"));
    }

    [Fact]
    public void PreservesPunctuationAndSeparators()
    {
        Assert.Equal("(выполнены), работы", _respacer.MergeSpuriousSplits("(вы полнены), работы"));
    }

    [Fact]
    public void EmptyAndTrivialInputsInvariant()
    {
        Assert.Equal("", _respacer.MergeSpuriousSplits(""));
        Assert.Equal("договор", _respacer.MergeSpuriousSplits("договор"));
    }
}
