// Types mirror of the vector-table contract in research/native-ocr Hub.Documents.Ocr —
// shared shape, zero behavior. The legacy OCR heuristic grid (TableExtractor) is NOT
// mirrored: AgentTools consumes vector extraction only. Kept in the research namespace
// so the shared-source VectorTableExtractor compiles unmodified.
using System.Text.Json.Serialization;

namespace Hub.Documents.Ocr;

public sealed class TableGrid
{
    public int Rows { get; set; }
    public int Cols { get; set; }
    public List<TableCell> Cells { get; set; } = new();

    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? Extraction { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? CoordinateSpace { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public double? XPdf { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public double? YPdf { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public double? WPdf { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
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

    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public int? RowSpan { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public int? ColSpan { get; set; }
}
