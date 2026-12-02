namespace Hub.Documents.Ocr;

// structural table recovery: row grouping + x-cluster column detection + cell assignment.
// No ML — geometry only; validated against invoice/act table structure in corpus.
public sealed class TableGrid
{
    public int Rows { get; set; }
    public int Cols { get; set; }
    public List<TableCell> Cells { get; set; } = new();

    // additive vector-extraction metadata (OUTPUT_CONTRACT §1): populated only for tables
    // extracted from the electronic text layer; absent (never null-serialized) for the OCR
    // heuristic grid, where coordinates are rendered-image pixels by the legacy contract.
    // Extraction: "vector-lattice" | "vector-stream". CoordinateSpace: "pdf-points" —
    // user space, bottom-left origin, rotation undone (same space as PdfPageLine).
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public string? Extraction { get; set; }
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public string? CoordinateSpace { get; set; }
    // table bounding box in the coordinate space named by CoordinateSpace
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public double? XPdf { get; set; }
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public double? YPdf { get; set; }
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public double? WPdf { get; set; }
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public double? HPdf { get; set; }
}

public sealed class TableCell
{
    public int Row { get; set; }
    public int Col { get; set; }
    public string Text { get; set; } = "";
    public float X { get; set; }
    public float Y { get; set; }
    public float Width { get; set; }
    public float Height { get; set; }
    // merged-cell spans (vector-lattice only); absent means 1
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public int? RowSpan { get; set; }
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public int? ColSpan { get; set; }
}

// structural table recovery: geometry-only row/column extraction (no ML)
public static class TableExtractor
{


// returns null when the page is not table-like (few multi-cell rows)
public static TableGrid? ExtractTable(List<OcrLineRecord> lines)
{
    if (lines.Count < 6) return null;
    // 1. group into visual rows (same tolerance as AssembleRows)
    var rows = new List<List<OcrLineRecord>>();
    float rowY = float.MinValue, rowH = 0;
    foreach (var l in lines)
    {
        float cy = l.Y + l.Height / 2f;
        bool sameRow = rows.Count > 0 && Math.Abs(cy - rowY) <= Math.Max(rowH, l.Height) * 0.55f;
        if (!sameRow)
        {
            rows.Add(new List<OcrLineRecord>());
            rowY = cy; rowH = l.Height;
        }
        rows[^1].Add(l);
        rowH = Math.Max(rowH, l.Height);
    }
    int multiCell = rows.Count(r => r.Count >= 2);
    if (multiCell < 3 || multiCell < rows.Count * 0.4) return null;

    // 2. column detection: cluster x-start positions across multi-cell rows.
    // tolerance scales with median line height (roughly one glyph width)
    var heights = lines.Select(l => l.Height).OrderBy(x => x).ToList();
    float medH = heights[heights.Count / 2];
    float tol = Math.Max(12f, medH * 0.9f);
    var xs = new List<float>();
    foreach (var r in rows)
        if (r.Count >= 2)
            foreach (var cell in r)
                xs.Add(cell.X);
    xs.Sort();
    var clusters = new List<(float center, int count)>();
    foreach (var x in xs)
    {
        if (clusters.Count > 0 && x - clusters[^1].center <= tol)
        {
            var c = clusters[^1];
            clusters[^1] = ((c.center * c.count + x) / (c.count + 1), c.count + 1);
        }
        else clusters.Add((x, 1));
    }
    // keep columns supported by at least 25% of multi-cell rows
    int support = Math.Max(2, (int)(multiCell * 0.25));
    var cols = clusters.Where(c => c.count >= support).Select(c => c.center).OrderBy(x => x).ToList();
    if (cols.Count < 2) return null;

    // 3. assign cells: row index + nearest column center within tolerance*2
    var grid = new TableGrid { Rows = rows.Count, Cols = cols.Count };
    for (int ri = 0; ri < rows.Count; ri++)
    {
        foreach (var cell in rows[ri])
        {
            int best = -1; float bestDist = float.MaxValue;
            for (int ci = 0; ci < cols.Count; ci++)
            {
                float d = Math.Abs(cell.X - cols[ci]);
                if (d < bestDist) { bestDist = d; best = ci; }
            }
            if (best < 0 || bestDist > tol * 2.5f) continue;
            grid.Cells.Add(new TableCell
            {
                Row = ri, Col = best, Text = cell.Text,
                X = cell.X, Y = cell.Y, Width = cell.Width, Height = cell.Height
            });
        }
    }
    return grid.Cells.Count >= 6 ? grid : null;
}
}
