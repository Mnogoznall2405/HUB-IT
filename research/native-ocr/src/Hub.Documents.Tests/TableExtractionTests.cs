using Hub.Documents.Ocr;
using Xunit;

namespace Hub.Documents.Tests;

public class TableExtractionTests
{
    private static OcrLineRecord Line(string text, float x, float y, float w = 60, float h = 20) =>
        new() { Text = text, X = x, Y = y, Width = w, Height = h };

    [Fact]
    public void PlainTextLines_YieldNoTable()
    {
        // single-column prose: one line per row, no multi-cell rows
        var lines = new List<OcrLineRecord>();
        for (int i = 0; i < 10; i++)
            lines.Add(Line($"line of prose text number {i}", 60, i * 30, 300));
        Assert.Null(TableExtractor.ExtractTable(lines));
    }

    [Fact]
    public void GridStructure_RecoversColumnsAndCells()
    {
        // invoice-like grid: row# | product | qty | price | amount — 4 rows x 5 cols
        var lines = new List<OcrLineRecord>();
        float[] colX = { 30, 100, 300, 400, 500 };
        string[][] vals =
        {
            new[] { "1", "cable-1", "2", "1286,00", "2572,00" },
            new[] { "2", "cable-2", "3", "1601,00", "4803,00" },
            new[] { "3", "cable-3", "4", "1916,00", "7664,00" },
            new[] { "4", "cable-4", "5", "2231,00", "11155,00" },
        };
        for (int r = 0; r < 4; r++)
            for (int c = 0; c < 5; c++)
                lines.Add(Line(vals[r][c], colX[c], r * 30));

        var grid = TableExtractor.ExtractTable(lines);
        Assert.NotNull(grid);
        Assert.True(grid!.Cols >= 4, $"expected >=4 cols, got {grid.Cols}");
        // amount of row 3 must land in the last column
        var amount = grid.Cells.FirstOrDefault(c => c.Text == "7664,00");
        Assert.NotNull(amount);
        Assert.Equal(grid.Cols - 1, amount!.Col);
        Assert.Equal(2, amount.Row);
        // coordinates preserved (amount column x=500 in fixture)
        Assert.Equal(500, amount.X, 0);
    }

    [Fact]
    public void FewLines_YieldNoTable()
    {
        var lines = new List<OcrLineRecord> { Line("a", 0, 0), Line("b", 100, 0) };
        Assert.Null(TableExtractor.ExtractTable(lines));
    }
}
