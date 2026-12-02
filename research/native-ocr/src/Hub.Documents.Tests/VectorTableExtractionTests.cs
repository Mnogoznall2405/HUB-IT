using Hub.Documents.Pdf;
using Xunit;

namespace Hub.Documents.Tests;

// vector table extraction for electronic pages. PdfSharpCore fixtures are hand-built:
// XGraphics uses top-left origin, so pdf user-space y = 842 - xsharpY for the default
// 595x842 page. What E2E would miss: the worker CLI requires model files for OCR paths,
// while these tests prove the no-OCR path with a null engine and inspect cell geometry
// that never surfaces in flattened text output.
public class VectorTableExtractionTests
{
    private static byte[] BuildPdf(Action<PdfSharpCore.Drawing.XGraphics, PdfSharpCore.Drawing.XFont> draw, int rotation = 0)
    {
        using var doc = new PdfSharpCore.Pdf.PdfDocument();
        var page = doc.AddPage();
        page.Size = PdfSharpCore.PageSize.A4;
        if (rotation != 0) page.Rotate = rotation;
        using var g = PdfSharpCore.Drawing.XGraphics.FromPdfPage(page);
        var font = new PdfSharpCore.Drawing.XFont("Arial", 10);
        draw(g, font);
        using var ms = new MemoryStream();
        doc.Save(ms);
        return ms.ToArray();
    }

    private static void DrawRuledGrid(PdfSharpCore.Drawing.XGraphics g,
        double x0, double y0, int cols, int rows, double colW, double rowH,
        HashSet<(int col, int row)>? skipVerticalSegments = null)
    {
        var pen = new PdfSharpCore.Drawing.XPen(PdfSharpCore.Drawing.XColors.Black, 1.0);
        double height = rows * rowH;
        // horizontal rulings span the full width
        for (int r = 0; r <= rows; r++)
            g.DrawLine(pen, x0, y0 + r * rowH, x0 + cols * colW, y0 + r * rowH);
        // vertical rulings span the full height unless a segment is deliberately missing
        for (int c = 0; c <= cols; c++)
        {
            double x = x0 + c * colW;
            if (skipVerticalSegments == null || !skipVerticalSegments.Any(s => s.col == c))
            {
                g.DrawLine(pen, x, y0, x, y0 + height);
                continue;
            }
            // draw the vertical line in per-row segments, skipping the marked rows
            for (int r = 0; r < rows; r++)
            {
                if (skipVerticalSegments.Contains((c, r)))
                    continue;
                g.DrawLine(pen, x, y0 + r * rowH, x, y0 + (r + 1) * rowH);
            }
        }
    }

    // 3x4 ruled grid at xsharp (60,100), cells 100x30, cell text drawn column-major on demand.
    // pdf user space: x 60..360, y 842-220=622 .. 842-100=742; row 0 (top) spans pdf y 712..742.
    private static byte[] RuledTablePdf(bool columnMajorDrawOrder = false, int rotation = 0,
        string[][]? cellText = null)
    {
        var text = cellText ?? new[]
        {
            new[] { "alpha", "bravo", "charlie" },
            new[] { "delta", "echo", "foxtrot" },
            new[] { "golf", "hotel", "india" },
            new[] { "juliet", "kilo", "lima" },
        };
        return BuildPdf((g, font) =>
        {
            DrawRuledGrid(g, 60, 100, 3, 4, 100, 30);
            void Cell(int r, int c) =>
                g.DrawString(text[r][c], font, PdfSharpCore.Drawing.XBrushes.Black, 60 + c * 100 + 5, 100 + r * 30 + 15);
            if (columnMajorDrawOrder)
            {
                for (int c = 0; c < 3; c++) for (int r = 0; r < 4; r++) Cell(r, c);
            }
            else
            {
                for (int r = 0; r < 4; r++) for (int c = 0; c < 3; c++) Cell(r, c);
            }
            // padding prose — pushes the page past the usable-text threshold without
            // interfering with the grid (no rulings near it, far below the table)
            g.DrawString("electronic document footer text with enough valid characters for the pipeline decision matrix threshold",
                font, PdfSharpCore.Drawing.XBrushes.Black, 60, 700);
        }, rotation);
    }

    [Fact]
    public void RuledTable_LatticeGrid_CellsTextAndCoordinates()
    {
        var pdf = RuledTablePdf();
        var processor = new PdfDocumentProcessor((Hub.Documents.Ocr.LiteOcrEngine)null!);
        var result = Assert.Single(processor.Process(pdf));

        // a usable text layer must never reach OCR — the null engine proves it
        Assert.Equal("text-layer", result.Method);
        Assert.NotNull(result.Tables);
        var lattice = Assert.Single(result.Tables!, t => t.Extraction == "vector-lattice");
        Assert.Equal("pdf-points", lattice.CoordinateSpace);
        Assert.Equal(4, lattice.Rows);
        Assert.Equal(3, lattice.Cols);
        // the singular field mirrors the first table for backward compatibility
        Assert.Same(lattice, result.Table);

        // table bounding box: pdf user space, bottom-left origin
        Assert.Equal(60, lattice.XPdf!.Value, 0);
        Assert.Equal(622, lattice.YPdf!.Value, 0);
        Assert.Equal(300, lattice.WPdf!.Value, 0);
        Assert.Equal(120, lattice.HPdf!.Value, 0);

        Assert.Equal(12, lattice.Cells.Count);
        var alpha = lattice.Cells.First(c => c.Text.Contains("alpha"));
        Assert.Equal(0, alpha.Row);
        Assert.Equal(0, alpha.Col);
        // top-left cell box in pdf points: x 60..160, y 712..742
        Assert.Equal(60, alpha.X, 0);
        Assert.True(alpha.Y > 705 && alpha.Y < 720, $"alpha.Y={alpha.Y}");
        Assert.Equal(100, alpha.Width, 0);
        Assert.Equal(30, alpha.Height, 0);
        // unmerged cells carry no span metadata
        Assert.Null(alpha.RowSpan);
        Assert.Null(alpha.ColSpan);

        var lima = lattice.Cells.First(c => c.Text.Contains("lima"));
        Assert.Equal(3, lima.Row);
        Assert.Equal(2, lima.Col);
    }

    [Fact]
    public void RuledTable_ColumnMajorContentStream_StillRowMajorOutput()
    {
        // producers often emit text column by column; reading order must come from
        // geometry, not content-stream order
        var pdf = RuledTablePdf(columnMajorDrawOrder: true);
        var processor = new PdfDocumentProcessor((Hub.Documents.Ocr.LiteOcrEngine)null!);
        var result = Assert.Single(processor.Process(pdf));
        var lattice = Assert.Single(result.Tables!, t => t.Extraction == "vector-lattice");

        for (int i = 0; i < lattice.Cells.Count; i++)
        {
            int expectedRow = i / 3, expectedCol = i % 3;
            Assert.Equal(expectedRow, lattice.Cells[i].Row);
            Assert.Equal(expectedCol, lattice.Cells[i].Col);
        }
        // row 0 reads left-to-right in reading order
        Assert.Equal("alpha", lattice.Cells[0].Text);
        Assert.Equal("bravo", lattice.Cells[1].Text);
        Assert.Equal("charlie", lattice.Cells[2].Text);
    }

    [Fact]
    public void RuledTable_MergedCell_ColSpanDetected()
    {
        // row 0 has no vertical ruling at x=160 — the first two positions merge into
        // one wide cell; the remaining rows are fully ruled
        var pdf = BuildPdf((g, font) =>
        {
            DrawRuledGrid(g, 60, 100, 3, 3, 100, 30,
                skipVerticalSegments: new HashSet<(int, int)> { (1, 0) });
            g.DrawString("merged header", font, PdfSharpCore.Drawing.XBrushes.Black, 65, 115);
            g.DrawString("a1", font, PdfSharpCore.Drawing.XBrushes.Black, 65, 145);
            g.DrawString("b1", font, PdfSharpCore.Drawing.XBrushes.Black, 165, 145);
            g.DrawString("c1", font, PdfSharpCore.Drawing.XBrushes.Black, 265, 145);
            g.DrawString("a2", font, PdfSharpCore.Drawing.XBrushes.Black, 65, 175);
            g.DrawString("b2", font, PdfSharpCore.Drawing.XBrushes.Black, 165, 175);
            g.DrawString("c2", font, PdfSharpCore.Drawing.XBrushes.Black, 265, 175);
            g.DrawString("electronic document footer text with enough valid characters for the pipeline decision matrix threshold",
                font, PdfSharpCore.Drawing.XBrushes.Black, 60, 700);
        });
        var processor = new PdfDocumentProcessor((Hub.Documents.Ocr.LiteOcrEngine)null!);
        var result = Assert.Single(processor.Process(pdf));
        var lattice = Assert.Single(result.Tables!, t => t.Extraction == "vector-lattice");

        var header = lattice.Cells.FirstOrDefault(c => c.Text.Contains("merged"));
        Assert.NotNull(header);
        Assert.Equal(0, header!.Row);
        Assert.Equal(0, header.Col);
        Assert.Equal(2, header.ColSpan);
        // merged width spans two elementary columns
        Assert.Equal(200, header.Width, 0);
        // grid positions still count the elementary structure
        Assert.Equal(3, lattice.Rows);
        Assert.Equal(3, lattice.Cols);
        // unmerged cells of the rows below keep their shape
        var b1 = lattice.Cells.First(c => c.Text == "b1");
        Assert.Null(b1.ColSpan);
        Assert.Equal(1, b1.Col);
    }

    [Fact]
    public void TwoTables_OnePage_BothFoundInReadingOrder()
    {
        var pdf = BuildPdf((g, font) =>
        {
            // upper table (page top in xsharp coords = larger pdf y)
            DrawRuledGrid(g, 60, 100, 2, 2, 100, 30);
            g.DrawString("upper-a", font, PdfSharpCore.Drawing.XBrushes.Black, 65, 115);
            g.DrawString("upper-b", font, PdfSharpCore.Drawing.XBrushes.Black, 165, 115);
            g.DrawString("upper-c", font, PdfSharpCore.Drawing.XBrushes.Black, 65, 145);
            g.DrawString("upper-d", font, PdfSharpCore.Drawing.XBrushes.Black, 165, 145);
            // lower table, clearly separated
            DrawRuledGrid(g, 60, 300, 2, 2, 100, 30);
            g.DrawString("lower-a", font, PdfSharpCore.Drawing.XBrushes.Black, 65, 315);
            g.DrawString("lower-b", font, PdfSharpCore.Drawing.XBrushes.Black, 165, 315);
            g.DrawString("lower-c", font, PdfSharpCore.Drawing.XBrushes.Black, 65, 345);
            g.DrawString("lower-d", font, PdfSharpCore.Drawing.XBrushes.Black, 165, 345);
            g.DrawString("electronic document footer text with enough valid characters for the pipeline decision matrix threshold",
                font, PdfSharpCore.Drawing.XBrushes.Black, 60, 700);
        });
        var processor = new PdfDocumentProcessor((Hub.Documents.Ocr.LiteOcrEngine)null!);
        var result = Assert.Single(processor.Process(pdf));

        var lattices = result.Tables!.Where(t => t.Extraction == "vector-lattice").ToList();
        Assert.Equal(2, lattices.Count);
        // reading order: the physically higher table comes first
        Assert.Contains("upper-a", lattices[0].Cells.Select(c => c.Text).Aggregate((a, b) => a + "|" + b));
        Assert.Contains("lower-a", lattices[1].Cells.Select(c => c.Text).Aggregate((a, b) => a + "|" + b));
        Assert.True(lattices[0].YPdf > lattices[1].YPdf, "first table must sit higher on the page");
    }

    [Fact]
    public void UnruledTable_StreamMode_GutterColumnsDetected()
    {
        // aligned columns without any rulings: three columns at x=60/210/360, five rows
        // with consistent 24pt pitch; a heading separated by a large vertical gap
        var pdf = BuildPdf((g, font) =>
        {
            g.DrawString("inventory report heading", font, PdfSharpCore.Drawing.XBrushes.Black, 60, 40);
            string[][] rows =
            {
                new[] { "cable", "twelve", "storage" },
                new[] { "adapter", "seven", "shelf" },
                new[] { "laptop", "three", "cabinet" },
                new[] { "monitor", "nine", "office" },
                new[] { "keyboard", "fifteen", "drawer" },
            };
            double[] colX = { 60, 210, 360 };
            for (int r = 0; r < 5; r++)
                for (int c = 0; c < 3; c++)
                    g.DrawString(rows[r][c], font, PdfSharpCore.Drawing.XBrushes.Black, colX[c], 120 + r * 24);
        });
        var processor = new PdfDocumentProcessor((Hub.Documents.Ocr.LiteOcrEngine)null!);
        var result = Assert.Single(processor.Process(pdf));
        Assert.Equal("text-layer", result.Method);

        var stream = Assert.Single(result.Tables!, t => t.Extraction == "vector-stream");
        Assert.Equal(3, stream.Cols);
        Assert.Equal(5, stream.Rows);
        var cable = stream.Cells.First(c => c.Text == "cable");
        Assert.Equal(0, cable.Row);
        Assert.Equal(0, cable.Col);
        var cabinet = stream.Cells.First(c => c.Text == "cabinet");
        Assert.Equal(2, cabinet.Row);
        Assert.Equal(2, cabinet.Col);
        // no lattice nonsense on an unruled page
        Assert.DoesNotContain(result.Tables!, t => t.Extraction == "vector-lattice");
    }

    [Fact]
    public void ProsePage_YieldsNoTables()
    {
        // plain paragraphs: continuous x-projection leaves no whitespace gutters,
        // and there are no rulings — neither mode may fire
        var pdf = BuildPdf((g, font) =>
        {
            for (int i = 0; i < 8; i++)
                g.DrawString("this is an ordinary paragraph of document prose with flowing text lines number " + i,
                    font, PdfSharpCore.Drawing.XBrushes.Black, 60, 100 + i * 24);
        });
        var processor = new PdfDocumentProcessor((Hub.Documents.Ocr.LiteOcrEngine)null!);
        var result = Assert.Single(processor.Process(pdf));
        Assert.Equal("text-layer", result.Method);
        Assert.True(result.Tables == null || result.Tables.Count == 0,
            "prose must not produce tables");
        Assert.Null(result.Table);
    }

    [Fact]
    public void RotatedPage_CoordinatesInUserSpace_TextReassembled()
    {
        // identical content with /Rotate 90: output coordinates must be in unrotated user
        // space, matching the unrotated fixture; fragmented rotated letters must reassemble
        var reference = Assert.Single(new PdfDocumentProcessor((Hub.Documents.Ocr.LiteOcrEngine)null!)
            .Process(RuledTablePdf(rotation: 0)));
        var rotated = Assert.Single(new PdfDocumentProcessor((Hub.Documents.Ocr.LiteOcrEngine)null!)
            .Process(RuledTablePdf(rotation: 90)));

        var refLattice = Assert.Single(reference.Tables!, t => t.Extraction == "vector-lattice");
        var rotLattice = Assert.Single(rotated.Tables!, t => t.Extraction == "vector-lattice");
        Assert.Equal(refLattice.Rows, rotLattice.Rows);
        Assert.Equal(refLattice.Cols, rotLattice.Cols);
        Assert.Equal(refLattice.XPdf!.Value, rotLattice.XPdf!.Value, 0);
        Assert.Equal(refLattice.YPdf!.Value, rotLattice.YPdf!.Value, 0);
        var alpha = rotLattice.Cells.FirstOrDefault(c => c.Row == 0 && c.Col == 0);
        Assert.NotNull(alpha);
        Assert.Equal("alpha", alpha!.Text);
    }

    [Fact]
    public void DenseVectorNoise_DoesNotHangOrCrash()
    {
        // adversarial vector content: hundreds of short random-ish strokes that never form
        // a coherent grid — extraction must complete without runaway cost
        var pdf = BuildPdf((g, font) =>
        {
            var pen = new PdfSharpCore.Drawing.XPen(PdfSharpCore.Drawing.XColors.Black, 0.5);
            var rng = new Random(42);
            for (int i = 0; i < 400; i++)
            {
                double x = 40 + rng.NextDouble() * 500;
                double y = 80 + rng.NextDouble() * 600;
                g.DrawLine(pen, x, y, x + rng.NextDouble() * 8, y + rng.NextDouble() * 3);
            }
            g.DrawString("electronic document text with enough valid characters for the pipeline decision matrix usability threshold",
                font, PdfSharpCore.Drawing.XBrushes.Black, 60, 700);
            g.DrawString("additional paragraph of electronic document text pushing the alphanumeric count well beyond the usability floor",
                font, PdfSharpCore.Drawing.XBrushes.Black, 60, 720);
        });
        var processor = new PdfDocumentProcessor((Hub.Documents.Ocr.LiteOcrEngine)null!);
        var result = Assert.Single(processor.Process(pdf));
        Assert.Equal("text-layer", result.Method);
        // whatever the noise produces, the page itself must survive with its text intact
        Assert.Contains("electronic document text", result.Text);
    }

    [Fact]
    public void WorkerCli_TextLayerPdf_EmitsVectorTablesInJsonl()
    {
        // end-to-end contract proof through the real worker process: the serialized page
        // carries the additive tables array with extraction discriminator and pdf-points
        // coordinates — the shape consumers will parse
        var dir = Path.Combine(Path.GetTempPath(), "vectab-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var models = Path.Combine(dir, "models");
            Directory.CreateDirectory(models);
            var input = Path.Combine(dir, "ruled.pdf");
            var output = Path.Combine(dir, "out.jsonl");
            File.WriteAllBytes(input, RuledTablePdf());

            var worker = Path.Combine(AppContext.BaseDirectory, "Hub.Documents.Worker.exe");
            Assert.True(File.Exists(worker), "worker executable not copied to test output");
            var psi = new System.Diagnostics.ProcessStartInfo
            {
                FileName = worker,
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true,
            };
            psi.ArgumentList.Add("--pdf"); psi.ArgumentList.Add(input);
            psi.ArgumentList.Add("--models"); psi.ArgumentList.Add(models);
            psi.ArgumentList.Add("--out"); psi.ArgumentList.Add(output);
            using var process = System.Diagnostics.Process.Start(psi)!;
            var stdout = process.StandardOutput.ReadToEndAsync();
            var stderr = process.StandardError.ReadToEndAsync();
            Assert.True(process.WaitForExit(20_000), "worker did not finish within 20s");
            Assert.True(process.ExitCode == 0, $"exit={process.ExitCode} stderr={stderr.GetAwaiter().GetResult()}");

            var line = File.ReadLines(output).Single();
            using var json = System.Text.Json.JsonDocument.Parse(line);
            var page = json.RootElement;
            Assert.Equal("text-layer", page.GetProperty("method").GetString());
            // additive key present and populated
            var tables = page.GetProperty("tables");
            Assert.Equal(System.Text.Json.JsonValueKind.Array, tables.ValueKind);
            var first = tables[0];
            Assert.Equal("vector-lattice", first.GetProperty("extraction").GetString());
            Assert.Equal("pdf-points", first.GetProperty("coordinateSpace").GetString());
            Assert.Equal(4, first.GetProperty("rows").GetInt32());
            Assert.Equal(3, first.GetProperty("cols").GetInt32());
            Assert.Equal(60, first.GetProperty("xPdf").GetDouble(), 0);
            Assert.Equal(622, first.GetProperty("yPdf").GetDouble(), 0);
            var cells = first.GetProperty("cells");
            Assert.Equal(12, cells.GetArrayLength());
            var alpha = cells.EnumerateArray().First(c => c.GetProperty("text").GetString() == "alpha");
            Assert.Equal(0, alpha.GetProperty("row").GetInt32());
            Assert.Equal(0, alpha.GetProperty("col").GetInt32());
            Assert.Equal(60, alpha.GetProperty("x").GetDouble(), 0);
            // unmerged cells must not carry span keys
            Assert.False(alpha.TryGetProperty("rowSpan", out _));
            // the singular mirror field stays consistent
            Assert.Equal("vector-lattice", page.GetProperty("table").GetProperty("extraction").GetString());
        }
        finally
        {
            try { Directory.Delete(dir, true); } catch { }
        }
    }
}

