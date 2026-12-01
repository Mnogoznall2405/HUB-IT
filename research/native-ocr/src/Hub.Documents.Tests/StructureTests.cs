using Hub.Documents.Structure;
using Xunit;

namespace Hub.Documents.Tests;

/// <summary>
/// Pure-function tests for the structure post-processing: homoglyph normalization and
/// SLANet HTML matrix parsing. E2E would miss these because failure modes are subtle
/// per-character substitutions inside otherwise correct output.
/// </summary>
public class StructureTests
{
    [Fact]
    public void HomoglyphMixedTokenUnifiesToLatin()
    {
        // cyrillic С/Е mixed with latin in one token -> all latin (validated python reference)
        var result = HomoglyphCorrector.NormalizeMixedScript("Картридж СЕ252A");
        Assert.Equal("Картридж CE252A", result);
    }

    [Fact]
    public void HomoglyphPureCyrillicTokenUntouched()
    {
        Assert.Equal("Наименование", HomoglyphCorrector.NormalizeMixedScript("Наименование"));
    }

    [Fact]
    public void HomoglyphPureLatinTokenUntouched()
    {
        Assert.Equal("CF251A", HomoglyphCorrector.NormalizeMixedScript("CF251A"));
    }

    [Fact]
    public void HomoglyphEmptyAndNullSafe()
    {
        Assert.Equal("", HomoglyphCorrector.NormalizeMixedScript(""));
        Assert.Null(HomoglyphCorrector.NormalizeMixedScript(null!));
    }

    [Fact]
    public void HomoglyphDigitsDoNotCountAsCyrillic()
    {
        // regression: digits must be script-neutral, not counted as cyrillic
        var result = HomoglyphCorrector.NormalizeMixedScript("СF251A");
        Assert.Equal("CF251A", result);
    }

    [Fact]
    public void MatrixParsesSimpleTable()
    {
        var html = "<table><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></table>";
        var rows = TableHtmlMatrix.Parse(html);
        Assert.Equal(2, rows.Count);
        Assert.Equal(new[] { "a", "b" }, rows[0]);
        Assert.Equal(new[] { "c", "d" }, rows[1]);
    }

    [Fact]
    public void MatrixHandlesTheadTbody()
    {
        var html = "<table><thead><tr><th>h1</th><th>h2</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>";
        var rows = TableHtmlMatrix.Parse(html);
        Assert.Equal(2, rows.Count);
        Assert.Equal(new[] { "h1", "h2" }, rows[0]);
        Assert.Equal(new[] { "1", "2" }, rows[1]);
    }

    [Fact]
    public void MatrixStripsInnerWhitespace()
    {
        var html = "<table><tr><td>  padded  </td></tr></table>";
        var rows = TableHtmlMatrix.Parse(html);
        Assert.Equal("padded", rows[0][0]);
    }

    [Fact]
    public void MatrixEmptyOnNoTable()
    {
        Assert.Empty(TableHtmlMatrix.Parse("<div>not a table</div>"));
    }

    [Fact]
    public void NumericColumnShapeSubstitutionApplied()
    {
        var rows = new List<List<string>>
        {
            new() { "N", "Price" },
            new() { "1", "100" },
            new() { "2", "200" },
            new() { "т", "300" }
        };
        var result = NumericCellCorrector.CorrectNumericColumns(rows);
        Assert.Equal("3", result[3][0]);
    }

    [Fact]
    public void TextColumnNeverTouched()
    {
        var rows = new List<List<string>>
        {
            new() { "Item", "Price" },
            new() { "текст", "100" },
            new() { "other", "200" }
        };
        var result = NumericCellCorrector.CorrectNumericColumns(rows);
        Assert.Equal("текст", result[1][0]);
    }

    [Fact]
    public void PartiallyMappableCellRejected()
    {
        var rows = new List<List<string>>
        {
            new() { "N", "Price" },
            new() { "1", "100" },
            new() { "2", "200" },
            new() { "3x", "300" }
        };
        var result = NumericCellCorrector.CorrectNumericColumns(rows);
        Assert.Equal("3x", result[3][0]);
    }

    [Fact]
    public void InfinityBecomesEight()
    {
        var rows = new List<List<string>>
        {
            new() { "N", "Qty" },
            new() { "1", "10" },
            new() { "2", "20" },
            new() { "3", "∞" }
        };
        var result = NumericCellCorrector.CorrectNumericColumns(rows);
        Assert.Equal("8", result[3][1]);
    }

    // P3 negative scenarios — genuine content must survive correction untouched

    [Fact]
    public void UnitsSuffixPreservedInNumericColumn()
    {
        // "3шт" has a non-mappable cyrillic ш — all-or-nothing rule must reject substitution
        var rows = new List<List<string>>
        {
            new() { "N", "Qty" },
            new() { "1", "10" },
            new() { "2", "20" },
            new() { "3", "3шт" }
        };
        var result = NumericCellCorrector.CorrectNumericColumns(rows);
        Assert.Equal("3шт", result[3][1]);
    }

    [Fact]
    public void ArticleCodeNeverNumericCorrected()
    {
        // letter article codes in a text column: no numeric detection, no touching
        var rows = new List<List<string>>
        {
            new() { "Article", "Qty" },
            new() { "CF251A", "1" },
            new() { "CE252A", "2" }
        };
        var result = NumericCellCorrector.CorrectNumericColumns(rows);
        Assert.Equal("CF251A", result[1][0]);
        Assert.Equal("CE252A", result[2][0]);
    }

    [Fact]
    public void HomoglyphDoesNotTouchRealLatinArticle()
    {
        Assert.Equal("CF251A", HomoglyphCorrector.NormalizeMixedScript("CF251A"));
    }

    [Fact]
    public void HomoglyphDoesNotInventMixedTokens()
    {
        // pure cyrillic word with letters that look latin — no latin present, untouched
        Assert.Equal("Сумма", HomoglyphCorrector.NormalizeMixedScript("Сумма"));
    }

    [Fact]
    public void MostlyTextColumnNotNumericEvenWithDigits()
    {
        // column with mostly non-numeric content is not a numeric column
        var rows = new List<List<string>>
        {
            new() { "Desc", "Qty" },
            new() { "item one", "1" },
            new() { "item two", "2" },
            new() { "item 3", "3" }
        };
        var result = NumericCellCorrector.CorrectNumericColumns(rows);
        Assert.Equal("item 3", result[3][0]);
    }

    [Fact]
    public void MatrixDecodesHtmlEntities()
    {
        var html = "<table><tr><td>A&amp;B &lt;C&gt; &#8470;</td><td>x&nbsp;y</td></tr></table>";
        var rows = TableHtmlMatrix.Parse(html);
        Assert.Equal("A&B <C> \u2116", rows[0][0]);
        Assert.Equal("x y", rows[0][1]);
    }

    [Fact]
    public void MatrixExpandsColspan()
    {
        var html = "<table><tr><td colspan=\"2\">wide</td><td>c</td></tr><tr><td>a</td><td>b</td><td>c2</td></tr></table>";
        var rows = TableHtmlMatrix.Parse(html);
        Assert.Equal(3, rows[0].Count);
        Assert.Equal("wide", rows[0][0]);
        Assert.Equal("", rows[0][1]);
        Assert.Equal("c", rows[0][2]);
        Assert.Equal("a", rows[1][0]);
    }

    [Fact]
    public void MatrixExpandsRowspan()
    {
        var html = "<table><tr><td rowspan=\"2\">tall</td><td>a</td></tr><tr><td>b</td></tr></table>";
        var rows = TableHtmlMatrix.Parse(html);
        Assert.Equal(2, rows.Count);
        Assert.Equal(2, rows[1].Count);
        Assert.Equal("tall", rows[0][0]);
        Assert.Equal("", rows[1][0]);
        Assert.Equal("b", rows[1][1]);
    }

    [Fact]
    public void MatrixCollapsesMultilineCellWhitespace()
    {
        var html = "<table><tr><td>line one\n  line two</td></tr></table>";
        var rows = TableHtmlMatrix.Parse(html);
        Assert.Equal("line one line two", rows[0][0]);
    }

    [Fact]
    public void MatrixDetailedCarriesSpanMetadata()
    {
        var html = "<table><tr><td colspan=\"2\" rowspan=\"2\">big</td><td>x</td></tr><tr><td>y</td></tr></table>";
        var detailed = TableHtmlMatrix.ParseDetailed(html);
        Assert.Equal(2, detailed[0][0].RowSpan);
        Assert.Equal(2, detailed[0][0].ColSpan);
        Assert.False(detailed[0][0].IsCovered);
        Assert.True(detailed[0][1].IsCovered);
        Assert.True(detailed[1][0].IsCovered);
        Assert.True(detailed[1][1].IsCovered);
        Assert.Equal("x", detailed[0][2].Text);
        Assert.Equal("y", detailed[1][2].Text);
    }


}
