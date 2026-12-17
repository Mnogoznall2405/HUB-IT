using System.Globalization;
using DocumentFormat.OpenXml;
using DocumentFormat.OpenXml.Packaging;
using W = DocumentFormat.OpenXml.Wordprocessing;

namespace Hub.AgentTools.Documents;

public sealed partial class DocumentToolService
{
    private static byte[] BuildAnalysisMemo(AnalysisColumns columns, List<IGrouping<string, AnalysisRow>> groups,
        XlsxStatistics?[] statistics, XlsxAnalysisSummary summary)
    {
        const string ink = "143247";
        const string teal = "007D77";
        const string warning = "99431A";
        const int top = 10;
        var format = new NumberFormatInfo { NumberGroupSeparator = "\u00a0", NumberDecimalSeparator = "," };
        string Amount(decimal? value) => value?.ToString("N2", format) ?? "нет данных";
        static W.Paragraph Text(string text, string size = "22", string color = ink, bool bold = false, bool right = false)
        {
            ValidateGeneratedText(text, MaxCellCharacters, "memo text", false);
            var properties = new W.RunProperties(new W.RunFonts { Ascii = "Calibri", HighAnsi = "Calibri" });
            if (bold) properties.Append(new W.Bold());
            properties.Append(new W.Color { Val = color }, new W.FontSize { Val = size });
            return new W.Paragraph(new W.ParagraphProperties(
                    new W.SpacingBetweenLines { Before = "80", After = "80" },
                    new W.Justification { Val = right ? W.JustificationValues.Right : W.JustificationValues.Left }),
                new W.Run(properties, new W.Text(text) { Space = SpaceProcessingModeValues.Preserve }));
        }

        using var buffer = new MemoryStream();
        using (var doc = WordprocessingDocument.Create(buffer, WordprocessingDocumentType.Document))
        {
            var main = doc.AddMainDocumentPart();
            var body = new W.Body();
            main.Document = new W.Document(body);
            var total = summary.Totals;
            var field = columns.Headers[columns.Group];
            body.Append(Text("HUB   /   АНАЛИТИЧЕСКАЯ ЗАПИСКА", "19", teal, true));
            body.Append(Text($"Итоги по группам: {field}", "36", ink, true));
            body.Append(Text($"Файлов: {summary.Workbooks}. Из {summary.RowsRead} строк учтено {summary.IncludedRows}. " +
                $"Групп: {summary.Groups}."));
            if (total is not null)
            {
                body.Append(Text($"{columns.Headers[columns.Amount]} · сумма: {Amount(total.Sum)}", "28", teal, true));
                if (total.NumericRows > 0)
                    body.Append(Text($"Среднее по {total.NumericRows} числовым значениям: {Amount(total.Average)}. " +
                        $"Минимум: {Amount(total.Minimum)}. Максимум: {Amount(total.Maximum)}."));
                if (total.BlankAmounts > 0)
                    body.Append(Text($"Строк без суммы: {total.BlankAmounts}. Пустые значения не заменены нулями.", "21", warning));
            }
            if (summary.ExcludedRows > 0)
            {
                body.Append(Text("Требуют проверки", "24", warning, true));
                var conflictRows = summary.ExcludedRows - summary.DuplicateRows - summary.BlankKeys;
                body.Append(Text($"Исключено строк: {summary.ExcludedRows}. Повторов: {summary.DuplicateRows}; " +
                    $"без ключа: {summary.BlankKeys}; с расхождениями: {conflictRows} (ключей: {summary.ConflictingKeys})."));
            }
            if (groups.Count > 0)
            {
                var order = groups.Select((g, i) => new
                {
                    g.Key,
                    Count = g.Count(),
                    Metric = total is null ? g.Count() : statistics[i]!.Sum
                }).OrderByDescending(item => item.Metric).ThenBy(item => item.Key, StringComparer.Ordinal).Take(top);
                var label = total is null ? "По количеству строк" : "По сумме";
                body.Append(Text(groups.Count > top ? $"{label} · первые {top} из {groups.Count} групп" : label, "24", teal, true));
                var table = new W.Table(new W.TableProperties(new W.TableWidth { Width = "5000", Type = W.TableWidthUnitValues.Pct }));
                var grid = new W.TableGrid();
                int[] widths = total is null ? [6500, 2600] : [4350, 1650, 3100];
                foreach (var width in widths) grid.Append(new W.GridColumn { Width = width.ToString(CultureInfo.InvariantCulture) });
                table.Append(grid);
                void Row(int index, string key, string count, decimal? metric)
                {
                    var row = new W.TableRow();
                    var header = index == 0;
                    var fill = header ? ink : index % 2 == 1 ? "E6F4F1" : "F0F5F8";
                    string[] values = total is null ? [key, count] : [key, count, header ? "Сумма" : Amount(metric)];
                    for (var col = 0; col < values.Length; col++)
                    {
                        var color = header ? "FFFFFF" : col == 2 && metric < 0 ? warning : ink;
                        row.Append(new W.TableCell(new W.TableCellProperties(
                            new W.TableCellWidth { Width = widths[col].ToString(CultureInfo.InvariantCulture), Type = W.TableWidthUnitValues.Dxa },
                            new W.Shading { Val = W.ShadingPatternValues.Clear, Fill = fill }),
                            Text(values[col], "21", color, header, col != 0)));
                    }
                    table.Append(row);
                }
                Row(0, field, "Строк", null);
                var index = 0;
                foreach (var item in order)
                    Row(++index, item.Key.Length == 0 ? "(без группы)" : item.Key, item.Count.ToString(CultureInfo.InvariantCulture), item.Metric);
                body.Append(table);
            }
            body.Append(Text("Расчёт выполнен по переданным таблицам. Включены скрытые строки.", "18", "536B7A"));
            main.Document.Save();
        }
        return buffer.ToArray();
    }
}
