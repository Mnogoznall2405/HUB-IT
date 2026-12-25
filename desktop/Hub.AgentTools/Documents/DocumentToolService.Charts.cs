using System.Globalization;
using System.Xml.Linq;
using ClosedXML.Excel;
using DocumentFormat.OpenXml.Packaging;
using Spreadsheet = DocumentFormat.OpenXml.Spreadsheet;
using Xdr = DocumentFormat.OpenXml.Drawing.Spreadsheet;

namespace Hub.AgentTools.Documents;

public sealed partial class DocumentToolService
{
    private sealed record PlotPoint(string Label, decimal Value);
    private sealed record ReportChart(string Kind, PlotPoint[] Points, bool Money);

    private static string ReadTrendDate(Spreadsheet.Cell cell, string[] strings, Spreadsheet.CellFormat[] formats, bool date1904)
    {
        var text = ComparisonText(cell, strings, false).Trim();
        var type = cell.DataType?.Value;
        if (type is not null && type != Spreadsheet.CellValues.Number) return text;
        var style = cell.StyleIndex?.Value ?? 0;
        var format = style < formats.Length ? formats[style].NumberFormatId?.Value : null;
        if (format is not (14 or 15 or 16 or 17) ||
            !int.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out var serial) ||
            serial > (date1904 ? 2957003 : 2958465) || (!date1904 && serial is 0 or 60))
            throw new DocumentToolException("Use whole Excel dates with standard date formats or ISO date text for the trend.");
        // Excel's 1900 calendar includes a fictitious February 29 at serial 60.
        var epoch = date1904 ? new DateOnly(1904, 1, 1) : new DateOnly(1899, 12, 31);
        return epoch.AddDays(!date1904 && serial > 60 ? serial - 1 : serial).ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
    }

    private static ReportChart PrepareChart(string kind, IReadOnlyList<IGrouping<string, AnalysisRow>> groups,
        XlsxStatistics?[] statistics, bool money)
    {
        var limit = kind switch
        {
            "column" => 15,
            "pie" => 8,
            "line" => 36,
            _ => throw new DocumentToolException("chart must be column, pie or line.")
        };
        if (groups.Count == 0 || groups.Count > limit)
            throw new DocumentToolException($"This chart needs 1..{limit} groups. Omit chart for a full table without a graph.");
        var points = groups.Select((g, i) => new PlotPoint(g.Key, !money ? g.Count() :
            statistics[i]?.Sum ?? throw new DocumentToolException("A group has no numeric amounts. Fill them in or omit chart."))).ToArray();
        if (points.Any(p => p.Label.Length is 0 or > 60 || p.Label.Any(char.IsControl)))
            throw new DocumentToolException("Charts require non-empty group labels of up to 60 characters without control characters.");
        if (kind == "pie" && (points.Any(p => p.Value < 0) || points.All(p => p.Value == 0)))
            throw new DocumentToolException("Pie charts require nonnegative group totals and a positive sum. Use column instead.");
        if (kind == "line")
        {
            if (points.Length < 2)
                throw new DocumentToolException("A trend needs at least two periods.");
            var monthly = points.All(p => p.Label.Length == 7);
            string[] formats = monthly ? ["yyyy-MM"] : ["yyyy-MM-dd", "dd.MM.yyyy"];
            DateOnly Parse(string label) => DateOnly.TryParseExact(label, formats, CultureInfo.InvariantCulture,
                DateTimeStyles.None, out var date) ? date : throw new DocumentToolException("Use dates yyyy-MM-dd, dd.MM.yyyy or months yyyy-MM for a trend.");
            var dates = points.Select(p => (Date: Parse(p.Label), Point: p)).OrderBy(d => d.Date).ToArray();
            // A category axis spaces points evenly. Never close a gap or invent a zero for a missing period.
            for (var i = 1; i < dates.Length; i++)
            {
                var a = dates[i - 1].Date;
                var b = dates[i].Date;
                var distance = monthly ? (b.Year - a.Year) * 12 + b.Month - a.Month : b.DayNumber - a.DayNumber;
                if (distance != 1)
                    throw new DocumentToolException("A trend needs distinct, consecutive dates or months. Use column for irregular intervals.");
            }
            points = dates.Select(d => d.Point).ToArray();
        }
        else
        {
            points = points.OrderByDescending(p => p.Value).ThenBy(p => p.Label, StringComparer.Ordinal).ToArray();
        }
        return new ReportChart(kind, points, money);
    }

    private static void WriteDashboard(IXLWorksheet sheet, ReportChart chart, string group, string? amount,
        int included, int excluded, XlsxStatistics? total, Action<IXLWorksheet, int, object?[]> write)
    {
        var navy = XLColor.FromHtml("#143247");
        var teal = XLColor.FromHtml("#007D77");
        var pale = XLColor.FromHtml("#E6F4F1");
        var money = chart.Money;
        var trend = chart.Kind == "line";
        var metric = money ? $"Сумма: {amount}" : "Количество";
        var caption = trend ? "Динамика" : chart.Kind == "pie" ? "Распределение" : "Рейтинг";
        sheet.ShowGridLines = false;
        sheet.Columns(1, 12).Width = 11;
        sheet.Column(1).Width = 8;
        sheet.Column(2).Width = 33;
        sheet.Column(3).Width = 22;
        sheet.Column(4).Width = 3;
        sheet.Rows(1, Math.Max(22, chart.Points.Length + 5)).Height = 21;
        sheet.Row(1).Height = 34;
        sheet.Row(2).Height = 29;
        sheet.Row(3).Height = 25;
        sheet.Row(4).Height = 10;
        var top = sheet.Range("A1:L1").Merge();
        top.Style.Fill.BackgroundColor = navy;
        top.Style.Font.FontColor = XLColor.White;
        top.Style.Font.Bold = true;
        top.Style.Font.FontSize = 16;
        top.Style.Alignment.Vertical = XLAlignmentVerticalValues.Center;
        top.Style.Alignment.Indent = 1;
        write(sheet, 1, [$"{caption}   /   {group}"]);
        var band = sheet.Range("A2:L2");
        band.Style.Fill.BackgroundColor = pale;
        band.Style.Font.FontColor = navy;
        band.Style.Font.Bold = true;
        band.Style.Alignment.Vertical = XLAlignmentVerticalValues.Center;
        sheet.Range("A2:B2").Merge();
        sheet.Range("E2:L2").Merge();
        write(sheet, 2, [metric, null, money ? (object?)total!.Sum : included, null,
            $"Учтено строк: {included}     /     Групп: {chart.Points.Length}     /     Исключено: {excluded}"]);
        var note = sheet.Range("A3:L3").Merge();
        note.Style.Font.FontColor = excluded > 0 || total?.BlankAmounts > 0 ? XLColor.FromHtml("#91410A") : navy;
        note.Style.Alignment.Vertical = XLAlignmentVerticalValues.Center;
        write(sheet, 3, [string.Join("   ", new[] {
            money ? $"Без суммы: {total!.BlankAmounts}. Пустые суммы не учитываются." : "Учитываются только строки листа «Данные».",
            excluded > 0 ? "Исключения — на листе «Проверить»." : ""
        }).Trim()]);
        write(sheet, 5, [trend ? "№" : "Место", group, money ? "Сумма" : "Количество"]);
        var header = sheet.Range("A5:C5");
        header.Style.Fill.BackgroundColor = teal;
        header.Style.Font.Bold = true;
        header.Style.Font.FontColor = XLColor.White;
        header.Style.Alignment.Vertical = XLAlignmentVerticalValues.Center;
        header.Style.Alignment.Horizontal = XLAlignmentHorizontalValues.Center;
        var rank = 1;
        for (var i = 0; i < chart.Points.Length; i++)
        {
            var point = chart.Points[i];
            if (trend || i == 0 || point.Value != chart.Points[i - 1].Value) rank = i + 1;
            var row = i + 6;
            write(sheet, row, [rank, point.Label, point.Value]);
            var line = sheet.Range(row, 1, row, 3);
            line.Style.Alignment.Vertical = XLAlignmentVerticalValues.Center;
            if (i % 2 == 0) line.Style.Fill.BackgroundColor = XLColor.FromHtml("#F0F5F8");
            sheet.Cell(row, 1).Style.Alignment.Horizontal = XLAlignmentHorizontalValues.Center;
            sheet.Cell(row, 2).Style.Alignment.ShrinkToFit = true;
            if (point.Value < 0) sheet.Cell(row, 3).Style.Font.FontColor = XLColor.FromHtml("#B33126");
            else if (!trend && rank == 1) sheet.Cell(row, 3).Style.Font.FontColor = teal;
        }
        Grid(sheet.Range(5, 1, 5 + chart.Points.Length, 3));
        if (!money) sheet.Range(6, 3, 5 + chart.Points.Length, 3).Style.NumberFormat.Format = "#,##0";
        sheet.PageSetup.PageOrientation = XLPageOrientation.Landscape;
        sheet.PageSetup.FitToPages(1, 1);
    }

    private static void AttachChart(MemoryStream stream, ReportChart chart)
    {
        stream.Position = 0;
        using var document = SpreadsheetDocument.Open(stream, true, CreateOpenXmlOpenSettings());
        var workbook = GetWorkbookPart(document);
        var part = EnumerateXlsxSheets(workbook).Single(s => s.Name == "Обзор").Part;
        var drawing = part.AddNewPart<DrawingsPart>();
        var graph = drawing.AddNewPart<ChartPart>();
        var worksheet = part.Worksheet ?? throw new DocumentToolException("Missing dashboard worksheet.");
        worksheet.AddChild(new Spreadsheet.Drawing { Id = part.GetIdOfPart(drawing) });
        worksheet.Save();
        XNamespace xdr = "http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing";
        XNamespace a = "http://schemas.openxmlformats.org/drawingml/2006/main";
        XNamespace c = "http://schemas.openxmlformats.org/drawingml/2006/chart";
        XNamespace r = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
        XElement Marker(string name, int column, int row) => new(xdr + name,
            new XElement(xdr + "col", column), new XElement(xdr + "colOff", 0),
            new XElement(xdr + "row", row), new XElement(xdr + "rowOff", 0));
        var anchor = new XElement(xdr + "wsDr", new XAttribute(XNamespace.Xmlns + "xdr", xdr),
            new XAttribute(XNamespace.Xmlns + "a", a), new XAttribute(XNamespace.Xmlns + "c", c),
            new XAttribute(XNamespace.Xmlns + "r", r),
            new XElement(xdr + "twoCellAnchor", Marker("from", 4, 4), Marker("to", 12, 22),
                new XElement(xdr + "graphicFrame", new XAttribute("macro", ""),
                    new XElement(xdr + "nvGraphicFramePr",
                        new XElement(xdr + "cNvPr", new XAttribute("id", 2), new XAttribute("name", "Группы"),
                            new XAttribute("descr", "Значения групп перечислены в столбцах B и C на листе «Обзор».")),
                        new XElement(xdr + "cNvGraphicFramePr")),
                    new XElement(xdr + "xfrm",
                        new XElement(a + "off", new XAttribute("x", 0), new XAttribute("y", 0)),
                        new XElement(a + "ext", new XAttribute("cx", 0), new XAttribute("cy", 0))),
                    new XElement(a + "graphic", new XElement(a + "graphicData", new XAttribute("uri", c.NamespaceName),
                        new XElement(c + "chart", new XAttribute(r + "id", drawing.GetIdOfPart(graph)))))),
                new XElement(xdr + "clientData")));
        drawing.WorksheetDrawing = new Xdr.WorksheetDrawing(anchor.ToString(System.Xml.Linq.SaveOptions.DisableFormatting));
        drawing.WorksheetDrawing.Save();

        var pie = chart.Kind == "pie";
        var line = chart.Kind == "line";
        var points = chart.Points;
        var format = chart.Money ? "#,##0.00" : "#,##0";
        XElement Val(string tag, object value) => new(c + tag, new XAttribute("val", value));
        XElement Fill(string rgb) => new(a + "solidFill", new XElement(a + "srgbClr", new XAttribute("val", rgb)));
        // Only fixed local ranges enter chart formulas. Group names are XML text, never formula syntax.
        XElement Reference(bool numbers)
        {
            var column = numbers ? "C" : "B";
            return new XElement(c + (numbers ? "numRef" : "strRef"),
                new XElement(c + "f", $"'Обзор'!${column}$6:${column}${5 + points.Length}"),
                new XElement(c + (numbers ? "numCache" : "strCache"),
                    numbers ? new XElement(c + "formatCode", format) : null, Val("ptCount", points.Length),
                    points.Select((p, i) => new XElement(c + "pt", new XAttribute("idx", i),
                        new XElement(c + "v", numbers ? p.Value.ToString(CultureInfo.InvariantCulture) : p.Label)))));
        }
        string[] colors = ["007D77", "335C9B", "D88226", "8B5380", "70A54B", "3C9ABA", "BE5641", "747883"];
        var series = new XElement(c + "ser", Val("idx", 0), Val("order", 0),
            new XElement(c + "tx", new XElement(c + "v", chart.Money ? "Сумма" : "Количество")),
            line ? new XElement(c + "spPr", new XElement(a + "ln", new XAttribute("w", 33000), Fill(colors[0]))) : null,
            line ? new XElement(c + "marker", Val("symbol", "circle"), Val("size", 6),
                new XElement(c + "spPr", Fill(colors[0]))) : null,
            line ? null : points.Select((p, i) => new XElement(c + "dPt", Val("idx", i),
                new XElement(c + "spPr", Fill(pie ? colors[i] : p.Value < 0 ? "BE5641" : colors[0])))),
            new XElement(c + "cat", Reference(false)), new XElement(c + "val", Reference(true)),
            line ? Val("smooth", 0) : null);
        var plot = new XElement(c + (pie ? "pieChart" : line ? "lineChart" : "barChart"),
            pie || line ? null : Val("barDir", "col"),
            pie ? null : Val("grouping", line ? "standard" : "clustered"),
            Val("varyColors", pie ? 1 : 0), series,
            pie ? new XElement(c + "dLbls", Val("showLegendKey", 0), Val("showVal", 0),
                Val("showCatName", 0), Val("showSerName", 0), Val("showPercent", 1), Val("showLeaderLines", 1)) : null,
            pie ? null : Val("axId", 101), pie ? null : Val("axId", 102));
        XElement Axis(bool value) => new(c + (value ? "valAx" : "catAx"), Val("axId", value ? 102 : 101),
            new XElement(c + "scaling", Val("orientation", "minMax")), Val("delete", 0), Val("axPos", value ? "l" : "b"),
            value ? new XElement(c + "majorGridlines") : null,
            value ? new XElement(c + "numFmt", new XAttribute("formatCode", format), new XAttribute("sourceLinked", 0)) : null,
            Val("majorTickMark", "none"), Val("minorTickMark", "none"), Val("tickLblPos", "low"),
            Val("crossAx", value ? 101 : 102), Val("crosses", "autoZero"),
            value ? Val("crossBetween", line ? "midCat" : "between") : null);
        var space = new XElement(c + "chartSpace", new XAttribute(XNamespace.Xmlns + "c", c),
            new XAttribute(XNamespace.Xmlns + "a", a),
            new XElement(c + "chart", Val("autoTitleDeleted", 1),
                new XElement(c + "plotArea", new XElement(c + "layout"), plot, pie ? null : Axis(false), pie ? null : Axis(true)),
                pie ? new XElement(c + "legend", Val("legendPos", "r"), Val("overlay", 0)) : null,
                Val("plotVisOnly", 1), Val("dispBlanksAs", "gap")));
        using var output = graph.GetStream(FileMode.Create, FileAccess.Write);
        space.Save(output, System.Xml.Linq.SaveOptions.DisableFormatting);
    }
}
