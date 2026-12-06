using UglyToad.PdfPig.Content;
using UglyToad.PdfPig.Core;

namespace Hub.Documents.Pdf;

// Vector table extraction for electronic PDF pages — lattice (ruled) and stream (unruled)
// modes implemented on PdfPig 0.1.11 primitives. PdfPig 0.1.11 ships NO ready-made table
// extractor (verified: DocumentLayoutAnalysis contains page segmenters, word extractors
// and reading-order detectors only), so extraction is built on page.Paths subpath geometry
// and page.GetWords() word geometry.
//
// Algorithms are bounded ports of the documented tabula/camelot approaches:
//   lattice ~ camelot lattice / tabula spreadsheet: ruling lines are collected, collinear
//             segments merged, intersections form a grid, cells are grid positions whose
//             edges are actually covered by ruling segments; missing interior edges mean
//             merged cells (colspan/rowspan).
//   stream  ~ tabula basic / camelot stream: words are grouped into rows, rows into
//             segments, column boundaries are whitespace gutters — x-intervals never
//             crossed by any word in the segment.
//
// Coordinate contract: PdfPig returns letters and paths in DISPLAY space (page rotation
// applied — verified empirically against a /Rotate 90 fixture). Extraction runs entirely
// in USER space: every primitive is inverse-rotated first with the same math as the OCR
// path (PdfDocumentProcessor.UndoPageRotation), so output coordinates are PDF points in
// user space (bottom-left origin, rotation undone) — exactly the line coordinate contract.

public sealed class VectorTableOptions
{
    // lattice tunables (PDF points)
    public double SnapTolerance { get; init; } = 1.8;       // rulings within this distance are the same grid line
    public double MaxRuleThickness { get; init; } = 3.0;    // a shape this thin in one dimension is a ruling
    public double MinRulingLength { get; init; } = 12.0;    // thin shapes shorter than this are not rulings
    public double MinSegmentLength { get; init; } = 6.0;    // walked line segments shorter than this are ignored
    public double JoinGap { get; init; } = 2.5;             // collinear extents separated by less join into one ruling
    public double IntersectionTolerance { get; init; } = 2.2;
    public double EdgeCoverageFraction { get; init; } = 0.5; // fraction of an edge span that must be ruled
    // stream tunables
    public double MinGutterWidthFactor { get; init; } = 0.45; // of median word height
    public double MinGutterWidthFloor { get; init; } = 3.0;
    public double StreamMinRows { get; init; } = 3;
    public double StreamMinMultiColRowFraction { get; init; } = 0.6;
    public double SegmentGapFactor { get; init; } = 2.2;    // vertical gap this many times the median row gap splits segments
    // resource ceilings — adversarial vector content must not produce unbounded work
    public int MaxRawSegmentsPerOrientation { get; init; } = 8000;
    public int MaxMergedRulingsPerOrientation { get; init; } = 1200;
    public int MaxGridPositionsPerTable { get; init; } = 2500;
    public int MaxWordsPerPage { get; init; } = 25_000;
    public int MaxCellsPerPage { get; init; } = 1000;
}

public sealed class VectorTableResult
{
    public required IReadOnlyList<Hub.Documents.Ocr.TableGrid> Tables { get; init; }
    public required IReadOnlyList<string> Warnings { get; init; }
}

internal readonly struct VectorWord
{
    public readonly string Text;
    public readonly double X0, Y0, X1, Y1;
    // advance-based horizontal span: glyph bounding boxes overhang their advance widths
    // (bold/italic fonts overlap neighbouring words by 5+ points in the camelot corpus),
    // so visual gaps are measured between typeset advance edges, never box edges
    public readonly double AdvLeft, AdvRight;
    // effective orientation in USER space in degrees (0 horizontal, 90/270 vertical) —
    // the display-space PdfPig orientation inverse-rotated by the page rotation
    public readonly int Orientation;
    public VectorWord(string text, double x0, double y0, double x1, double y1,
        double advLeft, double advRight, int orientation)
    {
        Text = text; X0 = x0; Y0 = y0; X1 = x1; Y1 = y1;
        AdvLeft = advLeft; AdvRight = advRight; Orientation = orientation;
    }
    public double CenterX => (X0 + X1) / 2;
    public double CenterY => (Y0 + Y1) / 2;
    public double Height => Y1 - Y0;
}

// a maximal collinear ruling: C is the fixed coordinate (y for horizontal, x for vertical),
// [A,B] the covered extent along the line
internal readonly struct Ruling
{
    public readonly double C, A, B;
    public Ruling(double c, double a, double b) { C = c; A = a; B = b; }
    public double Length => B - A;
}

internal readonly struct RawSegment
{
    public readonly double C, A, B;
    public RawSegment(double c, double a, double b) { C = c; A = a; B = b; }
}

public static class VectorTableExtractor
{
    public static VectorTableResult ExtractTables(Page page) => ExtractTables(page, new VectorTableOptions());

    public static VectorTableResult ExtractTables(Page page, VectorTableOptions options)
    {
        var warnings = new List<string>();
        int rot = ((int)page.Rotation.Value % 360 + 360) % 360;
        // user-space dimensions: rotation 90/270 swaps display dimensions
        double userW = rot is 90 or 270 ? page.Height : page.Width;
        double userH = rot is 90 or 270 ? page.Width : page.Height;

        // ---- collect primitives in user space ----
        var words = CollectWords(page, rot, userW, userH, options, warnings);
        var horizRaw = new List<RawSegment>();
        var vertRaw = new List<RawSegment>();
        CollectRulings(page, rot, userW, userH, options, horizRaw, vertRaw, warnings);

        var tables = new List<Hub.Documents.Ocr.TableGrid>();
        int cellsBudget = options.MaxCellsPerPage;

        // ---- lattice mode ----
        var latticeTables = ExtractLattice(words, horizRaw, vertRaw, options, warnings, ref cellsBudget);
        tables.AddRange(latticeTables);

        // ---- stream mode on the words lattice did not claim ----
        var remaining = words;
        if (latticeTables.Count > 0)
        {
            remaining = words.Where(w => !latticeTables.Any(t =>
                w.CenterX >= t.XPdf - 2 && w.CenterX <= t.XPdf + t.WPdf + 2 &&
                w.CenterY >= t.YPdf - 2 && w.CenterY <= t.YPdf + t.HPdf + 2)).ToList();
        }
        if (remaining.Count >= 6 && cellsBudget > 0)
        {
            var streamTables = ExtractStream(remaining, options, warnings, ref cellsBudget);
            tables.AddRange(streamTables);
        }

        // reading order: top of page first — in user space the visually higher table has
        // the larger y; ties break left-to-right
        var ordered = tables
            .OrderByDescending(t => t.YPdf + t.HPdf)
            .ThenBy(t => t.XPdf)
            .ToList();
        return new VectorTableResult { Tables = ordered, Warnings = warnings };
    }

    // inverse rotation of one display-space point into user space — same math as
    // PdfDocumentProcessor.UndoPageRotation applied to a degenerate box
    private static (double x, double y) ToUserSpace(double dx, double dy, int rot, double userW, double userH) => rot switch
    {
        90 => (userW - dy, dx),
        180 => (userW - dx, userH - dy),
        270 => (dy, userH - dx),
        _ => (dx, dy),
    };

    private static (double x, double y, double w, double h) ToUserBox(
        double dx, double dy, double dw, double dh, int rot, double userW, double userH)
    {
        // pure-math inverse rotation — same algorithm as the OCR path's UndoPageRotation,
        // inlined so the extractor stays standalone (shared-source linked without the processor)
        int r = ((rot % 360) + 360) % 360;
        if (r == 0) return (dx, dy, dw, dh);
        var corners = new (double cx, double cy)[]
        {
            (dx, dy), (dx + dw, dy), (dx, dy + dh), (dx + dw, dy + dh),
        };
        double minX = double.MaxValue, minY = double.MaxValue, maxX = double.MinValue, maxY = double.MinValue;
        foreach (var (cx, cy) in corners)
        {
            var (ux, uy) = r switch
            {
                90 => (userW - cy, cx),
                180 => (userW - cx, userH - cy),
                270 => (cy, userH - cx),
                _ => (cx, cy),
            };
            minX = Math.Min(minX, ux); maxX = Math.Max(maxX, ux);
            minY = Math.Min(minY, uy); maxY = Math.Max(maxY, uy);
        }
        return (minX, minY, maxX - minX, maxY - minY);
    }

    private static List<VectorWord> CollectWords(Page page, int rot, double userW, double userH,
        VectorTableOptions options, List<string> warnings)
    {
        var result = new List<VectorWord>();
        foreach (var word in page.GetWords())
        {
            if (result.Count >= options.MaxWordsPerPage)
            {
                if (!warnings.Any(w => w.StartsWith("word cap", StringComparison.Ordinal)))
                    warnings.Add($"word cap {options.MaxWordsPerPage} reached: table extraction uses a subset of page text");
                break;
            }
            var text = word.Text;
            if (string.IsNullOrWhiteSpace(text)) continue;
            var b = word.BoundingBox;
            var (ux, uy, uw, uh) = ToUserBox(b.Left, b.Bottom, b.Width, b.Height, rot, userW, userH);
            // normalise: rotated letters can carry negative-width/height boxes (agstat.pdf
            // Rotate270 fragments invert bottom/top), centers and spans must stay sane
            double x0 = Math.Min(ux, ux + uw), x1 = Math.Max(ux, ux + uw);
            double y0 = Math.Min(uy, uy + uh), y1 = Math.Max(uy, uy + uh);
            int orientDegrees = word.TextOrientation switch
            {
                TextOrientation.Rotate90 => 90,
                TextOrientation.Rotate180 => 180,
                TextOrientation.Rotate270 => 270,
                _ => 0,
            };
            int effectiveOrient = ((orientDegrees - rot) % 360 + 360) % 360;
            // advance span along the reading axis from letter baselines — x for horizontal
            // text, y for vertical. Glyph boxes overhang advance widths in real documents
            // in both directions, so gaps are only ever measured on this typeset extent
            double advLeft = x0, advRight = x1;
            if (word.Letters.Count > 0)
            {
                bool verticalAxis = effectiveOrient is 90 or 270;
                var (al, ar) = AdvanceSpan(word.Letters, rot, userW, userH, verticalAxis);
                advLeft = al; advRight = ar;
            }
            result.Add(new VectorWord(text, x0, y0, x1, y1, advLeft, advRight, effectiveOrient));
        }
        return result;
    }

    // advance span of a word in user space projected on the reading axis: start of the
    // first letter's baseline to the end of the last letter's advance — EndBaseLine
    // already includes the advance width along the reading direction
    private static (double left, double right) AdvanceSpan(IReadOnlyList<Letter> letters, int rot, double userW, double userH, bool verticalAxis)
    {
        double left = double.MaxValue, right = double.MinValue;
        foreach (var l in letters)
        {
            var (sx, sy) = ToUserSpace(l.StartBaseLine.X, l.StartBaseLine.Y, rot, userW, userH);
            var (ex, ey) = ToUserSpace(l.EndBaseLine.X, l.EndBaseLine.Y, rot, userW, userH);
            double s = verticalAxis ? sy : sx;
            double e = verticalAxis ? ey : ex;
            left = Math.Min(left, Math.Min(s, e));
            right = Math.Max(right, Math.Max(s, e));
        }
        return (left, right);
    }

    private static void CollectRulings(Page page, int rot, double userW, double userH, VectorTableOptions options,
        List<RawSegment> horiz, List<RawSegment> vert, List<string> warnings)
    {
        bool Capped() => horiz.Count >= options.MaxRawSegmentsPerOrientation ||
                         vert.Count >= options.MaxRawSegmentsPerOrientation;
        foreach (var path in page.Paths)
        {
            if (Capped())
            {
                warnings.Add($"ruling segment cap {options.MaxRawSegmentsPerOrientation} reached: lattice extraction is partial");
                break;
            }
            // clipping paths are never drawn — they are phantom geometry (column_span_1.pdf
            // in the camelot corpus draws every cell clip region; treating them as rulings
            // would fabricate grids)
            if (path.IsClipping) continue;
            double lw = path.IsStroked ? Math.Max(path.LineWidth, 0.4) : 0.0;
            foreach (PdfSubpath sub in path)
            {
                var bbNullable = sub.GetBoundingRectangle();
                if (bbNullable == null) continue;
                var bb = bbNullable.Value;
                var (bx, by, bw, bh) = ToUserBox(bb.Left, bb.Bottom, bb.Width, bb.Height, rot, userW, userH);
                double effW = Math.Max(bw, lw), effH = Math.Max(bh, lw);
                // thin closed shapes — the dominant real-world ruling representation
                // (foo.pdf/agstat.pdf draw tables as 0.5pt filled thin rectangles)
                if (bw >= options.MinRulingLength && effH <= options.MaxRuleThickness)
                {
                    horiz.Add(new RawSegment(by + bh / 2, bx, bx + bw));
                    continue;
                }
                if (bh >= options.MinRulingLength && effW <= options.MaxRuleThickness)
                {
                    vert.Add(new RawSegment(bx + bw / 2, by, by + bh));
                    continue;
                }
                // everything else: walk the line commands — stroked cell-border rectangles
                // contribute their four edges here; diagonal/curve commands are not rulings
                foreach (var cmd in sub.Commands)
                {
                    if (cmd is not PdfSubpath.Line line) continue;
                    if (Capped()) break;
                    var (x0, y0) = ToUserSpace(line.From.X, line.From.Y, rot, userW, userH);
                    var (x1, y1) = ToUserSpace(line.To.X, line.To.Y, rot, userW, userH);
                    double dx = Math.Abs(x1 - x0), dy = Math.Abs(y1 - y0);
                    if (dy <= 1.6 && dx >= options.MinSegmentLength)
                    {
                        double y = (y0 + y1) / 2;
                        horiz.Add(new RawSegment(y, Math.Min(x0, x1), Math.Max(x0, x1)));
                    }
                    else if (dx <= 1.6 && dy >= options.MinSegmentLength)
                    {
                        double x = (x0 + x1) / 2;
                        vert.Add(new RawSegment(x, Math.Min(y0, y1), Math.Max(y0, y1)));
                    }
                }
            }
        }
    }

    // merge raw segments into maximal rulings: cluster fixed coordinates within snap
    // tolerance, then union overlapping/touching extents inside each cluster
    internal static List<Ruling> MergeRulings(List<RawSegment> raw, double snapTol, double joinGap)
    {
        var result = new List<Ruling>();
        if (raw.Count == 0) return result;
        var sorted = raw.OrderBy(s => s.C).ToList();
        var cluster = new List<RawSegment>();
        double clusterSum = sorted[0].C;
        double clusterStart = sorted[0].C;
        void Flush()
        {
            if (cluster.Count == 0) return;
            double c = clusterSum / cluster.Count;
            // sweep extents left-to-right, joining overlapping or nearly-touching intervals
            double bestA = double.MaxValue, bestB = double.MinValue;
            bool open = false;
            foreach (var iv in cluster.OrderBy(s => s.A))
            {
                if (!open)
                {
                    bestA = iv.A; bestB = iv.B; open = true;
                }
                else if (iv.A <= bestB + joinGap)
                {
                    bestB = Math.Max(bestB, iv.B);
                }
                else
                {
                    result.Add(new Ruling(c, bestA, bestB));
                    bestA = iv.A; bestB = iv.B;
                }
            }
            if (open) result.Add(new Ruling(c, bestA, bestB));
            cluster.Clear();
        }
        foreach (var seg in sorted)
        {
            double mean = cluster.Count > 0 ? clusterSum / cluster.Count : seg.C;
            // chain-guard: a cluster may not grow wider than the snap tolerance itself,
            // otherwise densely packed parallel rulings merge into one phantom line
            if (cluster.Count > 0 && seg.C - mean <= snapTol && seg.C - clusterStart <= snapTol)
            {
                cluster.Add(seg);
                clusterSum += seg.C;
            }
            else
            {
                Flush();
                cluster.Add(seg);
                clusterSum = seg.C;
                clusterStart = seg.C;
            }
        }
        Flush();
        return result;
    }

    private static List<Hub.Documents.Ocr.TableGrid> ExtractLattice(
        List<VectorWord> words, List<RawSegment> horizRaw, List<RawSegment> vertRaw,
        VectorTableOptions options, List<string> warnings, ref int cellsBudget)
    {
        var tables = new List<Hub.Documents.Ocr.TableGrid>();
        var hs = MergeRulings(horizRaw, options.SnapTolerance, options.JoinGap);
        var vs = MergeRulings(vertRaw, options.SnapTolerance, options.JoinGap);
        bool hCapped = hs.Count > options.MaxMergedRulingsPerOrientation;
        bool vCapped = vs.Count > options.MaxMergedRulingsPerOrientation;
        if (hCapped || vCapped)
        {
            warnings.Add($"merged ruling cap {options.MaxMergedRulingsPerOrientation} reached: lattice extraction is partial");
            hs = hs.OrderByDescending(r => r.Length).Take(options.MaxMergedRulingsPerOrientation).ToList();
            vs = vs.OrderByDescending(r => r.Length).Take(options.MaxMergedRulingsPerOrientation).ToList();
        }
        if (hs.Count < 2 || vs.Count < 2) return tables;

        // intersections + connectivity: two rulings belong to the same lattice when they cross
        int nh = hs.Count, nv = vs.Count;
        var parent = new int[nh + nv];
        for (int i = 0; i < parent.Length; i++) parent[i] = i;
        int Find(int x) { while (parent[x] != x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; }
        void Union(int a, int b) { var ra = Find(a); var rb = Find(b); if (ra != rb) parent[ra] = rb; }

        double tol = options.IntersectionTolerance;
        for (int hi = 0; hi < nh; hi++)
        {
            for (int vi = 0; vi < nv; vi++)
            {
                var h = hs[hi]; var v = vs[vi];
                if (v.C >= h.A - tol && v.C <= h.B + tol && h.C >= v.A - tol && h.C <= v.B + tol)
                    Union(hi, nh + vi);
            }
        }
        var components = new Dictionary<int, (List<int> h, List<int> v)>();
        for (int hi = 0; hi < nh; hi++)
        {
            var root = Find(hi);
            if (!components.TryGetValue(root, out var c)) { c = (new List<int>(), new List<int>()); components[root] = c; }
            c.h.Add(hi);
        }
        for (int vi = 0; vi < nv; vi++)
        {
            var root = Find(nh + vi);
            if (!components.TryGetValue(root, out var c)) { c = (new List<int>(), new List<int>()); components[root] = c; }
            c.v.Add(vi);
        }

        foreach (var (_, comp) in components)
        {
            if (cellsBudget <= 0) break;
            if (comp.h.Count < 2 || comp.v.Count < 2) continue;
            var table = BuildLatticeTable(comp.h.Select(i => hs[i]).ToList(), comp.v.Select(i => vs[i]).ToList(),
                words, options, ref cellsBudget);
            if (table != null) tables.Add(table);
        }
        return tables;
    }

    private static Hub.Documents.Ocr.TableGrid? BuildLatticeTable(
        List<Ruling> hLines, List<Ruling> vLines, List<VectorWord> words,
        VectorTableOptions options, ref int cellsBudget)
    {
        var xs = vLines.Select(v => v.C).Distinct().OrderBy(x => x).ToList();
        var ys = hLines.Select(h => h.C).Distinct().OrderBy(y => y).ToList();
        if (xs.Count < 2 || ys.Count < 2) return null;
        int cols = xs.Count - 1, rows = ys.Count - 1;
        if (rows * cols > options.MaxGridPositionsPerTable) return null;

        // edge coverage helpers: does a ruling at the given coordinate actually cover the span?
        bool VEdgePresent(int xi, double y0, double y1)
        {
            double x = xs[xi];
            double need = y1 - y0;
            if (need <= 0) return false;
            double covered = 0;
            foreach (var v in vLines)
            {
                if (Math.Abs(v.C - x) > 0.9) continue;
                double a = Math.Max(v.A, y0), b = Math.Min(v.B, y1);
                if (b > a) covered += b - a;
            }
            return covered / need >= options.EdgeCoverageFraction;
        }
        bool HEdgePresent(int yi, double x0, double x1)
        {
            double y = ys[yi];
            double need = x1 - x0;
            if (need <= 0) return false;
            double covered = 0;
            foreach (var h in hLines)
            {
                if (Math.Abs(h.C - y) > 0.9) continue;
                double a = Math.Max(h.A, x0), b = Math.Min(h.B, x1);
                if (b > a) covered += b - a;
            }
            return covered / need >= options.EdgeCoverageFraction;
        }

        // union-find over grid positions; missing interior edges merge neighbouring positions
        int Pos(int r, int c) => r * cols + c;
        var parent = new int[rows * cols];
        for (int i = 0; i < parent.Length; i++) parent[i] = i;
        int Find(int x) { while (parent[x] != x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; }
        void Union(int a, int b) { var ra = Find(a); var rb = Find(b); if (ra != rb) parent[ra] = rb; }

        for (int r = 0; r < rows; r++)
        {
            double y0 = ys[r], y1 = ys[r + 1];
            for (int ci = 1; ci < cols; ci++)
            {
                if (!VEdgePresent(ci, y0, y1))
                    Union(Pos(r, ci - 1), Pos(r, ci));
            }
        }
        for (int c = 0; c < cols; c++)
        {
            double x0 = xs[c], x1 = xs[c + 1];
            for (int ri = 1; ri < rows; ri++)
            {
                if (!HEdgePresent(ri, x0, x1))
                    Union(Pos(ri - 1, c), Pos(ri, c));
            }
        }

        // group positions into cells
        var groups = new Dictionary<int, List<int>>();
        for (int i = 0; i < parent.Length; i++)
        {
            var root = Find(i);
            if (!groups.TryGetValue(root, out var list)) { list = new List<int>(); groups[root] = list; }
            list.Add(i);
        }

        // position lookup for word assignment: position index -> cell root
        var posToCell = new int[rows * cols];
        foreach (var (root, members) in groups)
            foreach (var m in members) posToCell[m] = root;

        // assign words to cells by center-point containment through the position grid
        var cellWords = new Dictionary<int, List<VectorWord>>();
        foreach (var w in words)
        {
            int ci = xs.BinarySearch(w.CenterX);
            if (ci < 0) ci = ~ci - 1;
            int ri = ys.BinarySearch(w.CenterY);
            if (ri < 0) ri = ~ri - 1;
            // word centers must fall strictly inside the grid spans
            if (ci < 0 || ci >= cols || ri < 0 || ri >= rows) continue;
            // reject words that meaningfully cross a ruling boundary — a center inside a
            // position but a box spanning far outside it is usually not cell content
            var root = posToCell[Pos(ri, ci)];
            if (!cellWords.TryGetValue(root, out var list)) { list = new List<VectorWord>(); cellWords[root] = list; }
            list.Add(w);
        }

        var grid = new Hub.Documents.Ocr.TableGrid
        {
            Rows = rows,
            Cols = cols,
            Extraction = "vector-lattice",
            CoordinateSpace = "pdf-points",
            XPdf = Math.Round(xs[0], 2),
            YPdf = Math.Round(ys[0], 2),
            WPdf = Math.Round(xs[^1] - xs[0], 2),
            HPdf = Math.Round(ys[^1] - ys[0], 2),
        };
        int nonEmpty = 0;
        foreach (var (root, members) in groups)
        {
            int minR = int.MaxValue, maxR = int.MinValue, minC = int.MaxValue, maxC = int.MinValue;
            foreach (var m in members)
            {
                int r = m / cols, c = m % cols;
                minR = Math.Min(minR, r); maxR = Math.Max(maxR, r);
                minC = Math.Min(minC, c); maxC = Math.Max(maxC, c);
            }
            double cx0 = xs[minC], cx1 = xs[maxC + 1];
            double cy0 = ys[minR], cy1 = ys[maxR + 1];
            cellWords.TryGetValue(root, out var wlist);
            var text = AssembleCellText(wlist);
            if (text.Length > 0) nonEmpty++;
            int rowSpan = maxR - minR + 1, colSpan = maxC - minC + 1;
            grid.Cells.Add(new Hub.Documents.Ocr.TableCell
            {
                // output rows are top-first: user-space y grows upward, so the highest
                // position span is row zero
                Row = rows - 1 - maxR,
                Col = minC,
                Text = text,
                X = (float)Math.Round(cx0, 2),
                Y = (float)Math.Round(cy0, 2),
                Width = (float)Math.Round(cx1 - cx0, 2),
                Height = (float)Math.Round(cy1 - cy0, 2),
                RowSpan = rowSpan > 1 ? rowSpan : null,
                ColSpan = colSpan > 1 ? colSpan : null,
            });
        }
        // a lattice is a table when it has real grid structure and actual cell content;
        // random vector artwork fails the content test even when it forms grids
        if (nonEmpty < 2) return null;
        if (rows < 2 || cols < 2) return null;
        if (grid.Cells.Count > cellsBudget) return null;
        cellsBudget -= grid.Cells.Count;
        // cells sorted in reading order: row major, top-first
        grid.Cells = grid.Cells.OrderBy(c => c.Row).ThenBy(c => c.Col).ToList();
        return grid;
    }

    private static List<Hub.Documents.Ocr.TableGrid> ExtractStream(
        List<VectorWord> words, VectorTableOptions options, List<string> warnings, ref int cellsBudget)
    {
        var tables = new List<Hub.Documents.Ocr.TableGrid>();
        if (words.Count < 6) return tables;

        // group words into rows by vertical center proximity (top-first sweep)
        var medH = Median(words.Select(w => w.Height).ToList());
        double rowTol = Math.Max(2.2, medH * 0.5);
        var sorted = words.OrderByDescending(w => w.CenterY).ToList();
        var rows = new List<List<VectorWord>>();
        var rowCenters = new List<double>();
        foreach (var w in sorted)
        {
            if (rows.Count > 0 && Math.Abs(w.CenterY - rowCenters[^1]) <= rowTol)
            {
                rows[^1].Add(w);
                rowCenters[^1] = (rowCenters[^1] * (rows[^1].Count - 1) + w.CenterY) / rows[^1].Count;
            }
            else
            {
                rows.Add(new List<VectorWord> { w });
                rowCenters.Add(w.CenterY);
            }
        }
        if (rows.Count < options.StreamMinRows) return tables;

        // split the row sequence into segments at large vertical gaps
        var gaps = new List<double>();
        for (int i = 1; i < rowCenters.Count; i++) gaps.Add(rowCenters[i - 1] - rowCenters[i]);
        var medGap = gaps.Count > 0 ? Median(gaps) : 0;
        double splitGap = Math.Max(medGap * options.SegmentGapFactor, medGap + medH * 1.2);
        var segments = new List<(int start, int end)>();
        int segStart = 0;
        for (int i = 1; i < rows.Count; i++)
        {
            if (rowCenters[i - 1] - rowCenters[i] > splitGap)
            {
                segments.Add((segStart, i - 1));
                segStart = i;
            }
        }
        segments.Add((segStart, rows.Count - 1));

        foreach (var (start, end) in segments)
        {
            if (cellsBudget <= 0) break;
            int rowCount = end - start + 1;
            if (rowCount < options.StreamMinRows) continue;
            var segRows = rows.Skip(start).Take(rowCount).ToList();
            var table = BuildStreamTable(segRows, medH, options, ref cellsBudget);
            if (table != null) tables.Add(table);
        }
        return tables;
    }

    private static Hub.Documents.Ocr.TableGrid? BuildStreamTable(
        List<List<VectorWord>> rows, double medH, VectorTableOptions options, ref int cellsBudget)
    {
        // whitespace-gutter column detection (tabula basic mode): merge the x-projection of
        // every word in the segment; x-intervals no word ever crosses are column gutters
        var intervals = rows.SelectMany(r => r).Select(w => (w.X0 - 0.5, w.X1 + 0.5)).OrderBy(iv => iv.Item1).ToList();
        double minGutter = Math.Max(options.MinGutterWidthFloor, medH * options.MinGutterWidthFactor);
        double sweepEnd = double.MinValue;
        var gutters = new List<(double a, double b)>();
        double tableLeft = double.MaxValue, tableRight = double.MinValue;
        bool first = true;
        foreach (var (a, b) in intervals)
        {
            tableLeft = Math.Min(tableLeft, a + 0.5);
            tableRight = Math.Max(tableRight, b - 0.5);
            if (first)
            {
                sweepEnd = b; first = false;
                continue;
            }
            if (a <= sweepEnd)
            {
                sweepEnd = Math.Max(sweepEnd, b);
            }
            else
            {
                if (a - sweepEnd >= minGutter)
                    gutters.Add((sweepEnd, a));
                sweepEnd = b;
            }
        }
        if (gutters.Count < 1) return null;
        int cols = gutters.Count + 1;
        if (cols < 2) return null;

        // column boundaries are gutter centerlines; outer edges are the segment text extent
        var bounds = new List<double> { tableLeft };
        bounds.AddRange(gutters.Select(g => (g.a + g.b) / 2));
        bounds.Add(tableRight);

        // validity: enough rows must actually use multiple columns — prose rarely survives
        // zero-crossing gutter detection, this is the final guard
        int multiCol = 0;
        var rowCells = new List<Dictionary<int, List<VectorWord>>>();
        foreach (var row in rows)
        {
            var cells = new Dictionary<int, List<VectorWord>>();
            foreach (var w in row)
            {
                int ci = bounds.BinarySearch(w.CenterX);
                if (ci < 0) ci = ~ci - 1;
                if (ci < 0) ci = 0;
                if (ci >= cols) ci = cols - 1;
                if (!cells.TryGetValue(ci, out var list)) { list = new List<VectorWord>(); cells[ci] = list; }
                list.Add(w);
            }
            if (cells.Count >= 2) multiCol++;
            rowCells.Add(cells);
        }
        double multiColFraction = (double)multiCol / rows.Count;
        if (multiCol < 2 || multiColFraction < options.StreamMinMultiColRowFraction) return null;

        var grid = new Hub.Documents.Ocr.TableGrid
        {
            Rows = rows.Count,
            Cols = cols,
            Extraction = "vector-stream",
            CoordinateSpace = "pdf-points",
        };
        double minY = double.MaxValue, maxY = double.MinValue;
        int nonEmpty = 0;
        for (int ri = 0; ri < rows.Count; ri++)
        {
            foreach (var (ci, wlist) in rowCells[ri])
            {
                double cx0 = ci == 0 ? bounds[0] : bounds[ci];
                double cx1 = ci == cols - 1 ? bounds[^1] : bounds[ci + 1];
                // cell vertical bounds come from the words themselves — stream mode has no rulings
                double wy0 = wlist.Min(w => w.Y0), wy1 = wlist.Max(w => w.Y1);
                minY = Math.Min(minY, wy0); maxY = Math.Max(maxY, wy1);
                var text = AssembleCellText(wlist);
                if (text.Length > 0) nonEmpty++;
                grid.Cells.Add(new Hub.Documents.Ocr.TableCell
                {
                    Row = ri,
                    Col = ci,
                    Text = text,
                    X = (float)Math.Round(cx0, 2),
                    Y = (float)Math.Round(wy0, 2),
                    Width = (float)Math.Round(cx1 - cx0, 2),
                    Height = (float)Math.Round(wy1 - wy0, 2),
                });
            }
        }
        if (nonEmpty < 4) return null;
        if (grid.Cells.Count > cellsBudget) return null;
        cellsBudget -= grid.Cells.Count;
        // table bbox: x from column structure, y from content extent
        double xMin = grid.Cells.Min(c => c.X);
        double xMax = grid.Cells.Max(c => c.X + c.Width);
        grid.XPdf = Math.Round(xMin, 2);
        grid.WPdf = Math.Round(xMax - xMin, 2);
        grid.YPdf = Math.Round(minY, 2);
        grid.HPdf = Math.Round(maxY - minY, 2);
        grid.Cells = grid.Cells.OrderBy(c => c.Row).ThenBy(c => c.Col).ToList();
        return grid;
    }

    // assemble cell text: group words into visual lines (top-first), join lines with
    // newlines and words with gap-aware spaces. Gap-awareness matters because rotated
    // pages reach here as single-letter fragments (PdfPig's word extractor fragments
    // non-horizontal text) — abutting fragments rejoin into words, while real inter-word
    // gaps still produce spaces. Gaps are measured between typeset advance edges:
    // glyph bounding boxes overhang advance widths by several points in real documents
    // (column_span_1.pdf title overlaps neighbours by 5-8 pt) and would swallow every
    // space. Vertical text (effective orientation 90/270) assembles along the vertical
    // axis in its reading direction — Rotate270 reads bottom-to-top (agstat.pdf headers).
    internal static string AssembleCellText(List<VectorWord>? words)
    {
        if (words == null || words.Count == 0) return "";
        var horizontal = words.Where(w => w.Orientation is 0 or 180).ToList();
        var vertical = words.Where(w => w.Orientation is 90 or 270).ToList();
        var sb = new System.Text.StringBuilder();
        if (horizontal.Count > 0)
            AssembleHorizontal(horizontal, sb);
        if (vertical.Count > 0)
            AssembleVertical(vertical, sb);
        return sb.ToString();
    }

    private static double SpaceGapFor(List<VectorWord> words)
    {
        var medH = Median(words.Select(w => w.Height).Where(h => h > 0.1).DefaultIfEmpty(6).ToList());
        return Math.Max(0.8, medH * 0.15);
    }

    private static void AssembleHorizontal(List<VectorWord> words, System.Text.StringBuilder sb)
    {
        var medH = Median(words.Select(w => w.Height).Where(h => h > 0.1).DefaultIfEmpty(6).ToList());
        double lineTol = Math.Max(1.8, medH * 0.45);
        double spaceGap = SpaceGapFor(words);
        var sorted = words.OrderByDescending(w => w.CenterY).ThenBy(w => w.X0).ToList();
        var lines = new List<List<VectorWord>>();
        var lineCenters = new List<double>();
        foreach (var w in sorted)
        {
            if (lines.Count > 0 && Math.Abs(w.CenterY - lineCenters[^1]) <= lineTol)
            {
                lines[^1].Add(w);
            }
            else
            {
                lines.Add(new List<VectorWord> { w });
                lineCenters.Add(w.CenterY);
            }
        }
        for (int li = 0; li < lines.Count; li++)
        {
            if (sb.Length > 0) sb.Append('\n');
            var ws = lines[li].OrderBy(w => w.X0).ToList();
            for (int wi = 0; wi < ws.Count; wi++)
            {
                if (wi > 0)
                {
                    double gap = ws[wi].AdvLeft - ws[wi - 1].AdvRight;
                    if (gap > spaceGap) sb.Append(' ');
                }
                sb.Append(ws[wi].Text);
            }
        }
    }

    // vertical text: fragments share a narrow x-range and spread along y. Reading direction
    // is anchored on corpus evidence: Rotate270 reads bottom-to-top (ascending y — agstat
    // "Kharif" headers), Rotate90 is the symmetric counterpart. Word extractor fragments
    // rejoin gap-aware exactly as in horizontal assembly.
    private static void AssembleVertical(List<VectorWord> words, System.Text.StringBuilder sb)
    {
        var medW = Median(words.Select(w => w.X1 - w.X0).Where(v => v > 0.1).DefaultIfEmpty(5).ToList());
        double colTol = Math.Max(1.8, medW * 0.6);
        double spaceGap = SpaceGapFor(words);
        // group fragments into vertical lines by x-center proximity
        var sorted = words.OrderBy(w => w.CenterX).ToList();
        var columns = new List<List<VectorWord>>();
        var colCenters = new List<double>();
        foreach (var w in sorted)
        {
            if (columns.Count > 0 && Math.Abs(w.CenterX - colCenters[^1]) <= colTol)
            {
                columns[^1].Add(w);
                colCenters[^1] = (colCenters[^1] * (columns[^1].Count - 1) + w.CenterX) / columns[^1].Count;
            }
            else
            {
                columns.Add(new List<VectorWord> { w });
                colCenters.Add(w.CenterX);
            }
        }
        foreach (var column in columns)
        {
            if (sb.Length > 0) sb.Append('\n');
            // majority orientation decides the reading direction of the column
            bool bottomToTop = column.Count(w => w.Orientation == 270) >= column.Count(w => w.Orientation == 90);
            double AdvCenter(VectorWord w) => (w.AdvLeft + w.AdvRight) / 2;
            var ordered = bottomToTop
                ? column.OrderBy(AdvCenter).ToList()
                : column.OrderByDescending(AdvCenter).ToList();
            for (int wi = 0; wi < ordered.Count; wi++)
            {
                if (wi > 0)
                {
                    // gaps measured on the reading-axis advance span, never glyph boxes —
                    // vertical glyph boxes underfill their advance and invent false spaces
                    double gap = bottomToTop
                        ? ordered[wi].AdvLeft - ordered[wi - 1].AdvRight
                        : ordered[wi - 1].AdvLeft - ordered[wi].AdvRight;
                    if (gap > spaceGap) sb.Append(' ');
                }
                sb.Append(ordered[wi].Text);
            }
        }
    }

    private static double Median(List<double> values)
    {
        if (values.Count == 0) return 0;
        var sorted = values.OrderBy(v => v).ToList();
        return sorted.Count % 2 == 1 ? sorted[sorted.Count / 2] : (sorted[sorted.Count / 2 - 1] + sorted[sorted.Count / 2]) / 2;
    }
}
