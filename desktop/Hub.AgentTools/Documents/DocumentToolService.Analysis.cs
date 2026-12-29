using System.Globalization;
using System.Text.RegularExpressions;
using ClosedXML.Excel;
using DocumentFormat.OpenXml.Packaging;
using Hub.AgentTools.Workspace;
using Spreadsheet = DocumentFormat.OpenXml.Spreadsheet;

namespace Hub.AgentTools.Documents;

public sealed partial class DocumentToolService
{
    private sealed record AnalysisRow(string Source, uint Number, string[] Fields, decimal? Amount);
    private sealed record ExcludedRow(AnalysisRow Row, string Reason);
    private sealed record AnalysisColumns(string[] Headers, int Group, int Amount, int Key);

    private async Task<CreateArtifactResult> AnalyzeXlsxCoreAsync(
        string path, string outputPath, string? sheet, XlsxAnalysisInput analysis, CancellationToken token)
    {
        if (analysis.AdditionalPaths is { Count: > 4 })
            throw new DocumentToolException("Specify at most four additional workbooks.");
        ValidateGeneratedText(analysis.GroupColumn, MaxTitleCharacters, "groupColumn", false);
        if (analysis.AmountColumn is not null)
            ValidateGeneratedText(analysis.AmountColumn, MaxTitleCharacters, "amountColumn", false);
        if (analysis.DeduplicateBy is not null)
            ValidateGeneratedText(analysis.DeduplicateBy, MaxTitleCharacters, "deduplicateBy", false);
        if (sheet is not null && (string.IsNullOrWhiteSpace(sheet) || sheet.Length > MaxSheetInputLength))
            throw new DocumentToolException("Specify one common worksheet name or omit sheet.");
        var memo = outputPath?.EndsWith(".docx", StringComparison.Ordinal) == true;
        if (string.IsNullOrEmpty(outputPath) || (!memo && !outputPath.EndsWith(".xlsx", StringComparison.Ordinal)) || CreateDownloadMetadata(outputPath, 1) is null)
            throw new DocumentToolException("Use a downloadable report path such as output/summary.xlsx or output/brief.docx.");
        if (memo && analysis.Chart is not null)
            throw new DocumentToolException("Use .xlsx for charts, or omit chart for a .docx memo.");

        var paths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var budget = new TableExtractionBudget();
        var rows = new List<AnalysisRow>();
        AnalysisColumns? columns = null;
        foreach (var input in (analysis.AdditionalPaths ?? []).Prepend(path))
        {
            token.ThrowIfCancellationRequested();
            var file = _workspace.ResolveExistingFile(input, XlsxOutputExtensions);
            if (!paths.Add(file.RelativePath))
                throw new DocumentToolException("Each XLSX input path must be distinct.");
            using var payload = await LoadDocumentAsync(file.RelativePath, token);
            using var stream = payload.OpenBytes();
            try
            {
                columns = ReadAnalysisSheet(stream, file.RelativePath, sheet, analysis, columns, rows, budget, token);
            }
            catch (Exception ex) when (ex is not DocumentToolException and not WorkspaceAccessException and not OperationCanceledException)
            {
                throw new DocumentToolException("Failed to read the XLSX table for analysis.", ex);
            }
        }
        if (columns is null || rows.Count == 0)
            throw new DocumentToolException("No populated data rows to analyze.");

        var included = new List<AnalysisRow>();
        var review = new List<ExcludedRow>();
        var duplicates = 0;
        var conflicts = 0;
        var blankKeys = 0;
        if (columns.Key < 0) included.AddRange(rows);
        else
        {
            // Decide for the whole key before including any amount, including when a conflict arrives last.
            foreach (var group in rows.GroupBy(r => r.Fields[columns.Key], StringComparer.Ordinal))
            {
                var first = group.First();
                if (group.Key.Length == 0)
                {
                    blankKeys += group.Count();
                    review.AddRange(group.Select(r => new ExcludedRow(r, "Пустой ключ")));
                }
                else if (group.Any(r => !r.Fields.SequenceEqual(first.Fields, StringComparer.Ordinal)))
                {
                    conflicts++;
                    review.AddRange(group.Select(r => new ExcludedRow(r, "Конфликт")));
                }
                else
                {
                    included.Add(first);
                    duplicates += group.Count() - 1;
                    review.AddRange(group.Skip(1).Select(r => new ExcludedRow(r, "Повтор")));
                }
            }
        }

        var groups = included.GroupBy(r => r.Fields[columns.Group], StringComparer.Ordinal)
            .OrderBy(g => g.Key, StringComparer.Ordinal).ToList();
        var total = columns.Amount < 0 ? null : Statistics(included);
        var statistics = groups.Select(g => columns.Amount < 0 ? null : Statistics(g)).ToArray();
        var chart = analysis.Chart is null ? null : PrepareChart(analysis.Chart, groups, statistics, columns.Amount >= 0);
        var summary = new XlsxAnalysisSummary(paths.Count, rows.Count, included.Count, groups.Count,
            duplicates, conflicts, blankKeys, review.Count, total);
        token.ThrowIfCancellationRequested();
        var bytes = memo
            ? BuildAnalysisMemo(columns, groups, statistics, summary)
            : BuildAnalysisWorkbook(columns, included, review, groups, total, statistics, chart, token);
        var output = await _workspace.WriteNewFileAsync(outputPath, memo ? DocxOutputExtensions : XlsxOutputExtensions, bytes, token);
        var artifact = await ValidateCreatedArtifactAsync(output.RelativePath, token);
        var warnings = artifact.Warnings.ToList();
        if (review.Count > 0)
            warnings.Add(memo ? $"analysis_excluded: {review.Count} rows excluded from totals; see the memo. Request an XLSX report for individual positions." : $"analysis_excluded: {review.Count} rows excluded from totals; see 'Проверить'.");
        if (total is { BlankAmounts: > 0 })
            warnings.Add($"analysis_missing: {total.BlankAmounts} blank amounts excluded from numeric statistics, not treated as zero.");
        return artifact with { Analysis = summary, Warnings = warnings };
    }

    private static AnalysisColumns ReadAnalysisSheet(
        Stream stream, string path, string? sheet, XlsxAnalysisInput options, AnalysisColumns? layout,
        List<AnalysisRow> rows, TableExtractionBudget budget, CancellationToken token)
    {
        ValidateOpenXmlBudget(stream);
        using var workbook = SpreadsheetDocument.Open(stream, false, CreateOpenXmlOpenSettings());
        var part = GetWorkbookPart(workbook);
        var (name, worksheet) = SelectWorksheet(part, sheet);
        CheckCalculationRanges(worksheet.Worksheet!);
        var source = $"{path} [{name}]";
        var strings = ReadXlsxSharedStrings(part);
        var formats = part.WorkbookStylesPart?.Stylesheet?.CellFormats?.Elements<Spreadsheet.CellFormat>().ToArray() ?? [];
        var plainCustomFormats = PlainAmountFormats(part);
        var date1904 = part.Workbook?.WorkbookProperties?.Date1904?.Value == true;
        Dictionary<int, int>? mapping = null;
        uint previous = 0;
        foreach (var row in ReportRows(worksheet, strings))
        {
            token.ThrowIfCancellationRequested();
            var number = row.RowIndex?.Value ?? 0;
            if (number <= previous || number > 1_048_576)
                throw new DocumentToolException("Analysis requires explicit, ordered worksheet row numbers.");
            previous = number;
            var cells = EnumerateXlsxCells(row).Take(MaxTableColumns + 1).ToArray();
            if (cells.Length > MaxTableColumns - 3 || cells.Zip(cells.Skip(1)).Any(p => p.First.Column >= p.Second.Column))
                throw new DocumentToolException("Too many, unordered or duplicate cells in an analysis row.");
            if (cells.Any(c => c.Cell.CellReference?.Value is not { } reference || ExcelPosition(reference) != (number, c.Column)))
                throw new DocumentToolException("Inconsistent report cell address.");
            if (mapping is null)
            {
                var headers = cells.Select(c => ComparisonText(c.Cell, strings, true).Trim()).ToArray();
                var comparer = StringComparer.OrdinalIgnoreCase;
                if (headers.Any(string.IsNullOrEmpty) || headers.Distinct(comparer).Count() != headers.Length)
                    throw new DocumentToolException("Each populated header must be unique and non-empty.");
                if (layout is null)
                {
                    int Find(string field)
                    {
                        var index = Array.FindIndex(headers, h => comparer.Equals(h, field.Trim()));
                        return index >= 0 ? index : throw new DocumentToolException("Requested analysis column not found.");
                    }
                    layout = new AnalysisColumns(headers, Find(options.GroupColumn),
                        options.AmountColumn is null ? -1 : Find(options.AmountColumn),
                        options.DeduplicateBy is null ? -1 : Find(options.DeduplicateBy));
                    if (layout.Amount >= 0 && (layout.Amount == layout.Group || layout.Amount == layout.Key))
                        throw new DocumentToolException("The amount must be separate from the group and identifier.");
                }
                if (headers.Length != layout.Headers.Length || headers.Except(layout.Headers, comparer).Any())
                    throw new DocumentToolException("All source tables must have the same set of headers.");
                mapping = cells.Select((c, i) => (c.Column, Index: Array.FindIndex(layout.Headers, h => comparer.Equals(h, headers[i]))))
                    .ToDictionary(x => x.Column, x => x.Index);
                if (!budget.TryAddRow(headers.Length, headers.Sum(h => h.Length)))
                    throw new DocumentToolException("Aggregate XLSX input budget exceeded.");
                continue;
            }
            var columns = layout!;
            var fields = Enumerable.Repeat("", columns.Headers.Length).ToArray();
            decimal? amount = null;
            foreach (var (column, cell) in cells)
            {
                if (!mapping.TryGetValue(column, out var index))
                    throw new DocumentToolException($"Row {number} has data without a column header.");
                var label = index == columns.Group || index == columns.Key;
                var text = index == columns.Group && options.Chart == "line"
                    ? ReadTrendDate(cell, strings, formats, date1904)
                    : ComparisonText(cell, strings, label);
                if (index == columns.Amount)
                {
                    amount = ParseAmount(cell, text.Trim(), formats, number, plainCustomFormats);
                    text = amount?.ToString("0.00", CultureInfo.InvariantCulture) ?? "";
                }
                fields[index] = label ? text.Trim() : text;
            }
            if (!budget.TryAddRow(fields.Length, fields.Sum(f => f.Length)))
                throw new DocumentToolException("Aggregate XLSX input budget exceeded. No partial report was written.");
            rows.Add(new AnalysisRow(source, number, fields, amount));
        }
        return mapping is not null && layout is not null ? layout : throw new DocumentToolException("Missing worksheet header.");
    }

    // ClosedXML can store a built-in decimal pattern under a custom ID.
    private static HashSet<uint>? PlainAmountFormats(WorkbookPart workbook) =>
        workbook.WorkbookStylesPart?.Stylesheet?.NumberingFormats?
            .Elements<Spreadsheet.NumberingFormat>().Where(f => f.NumberFormatId?.Value >= 164)
            .GroupBy(f => f.NumberFormatId!.Value)
            .Where(g => g.Count() == 1 && g.First().FormatCode?.Value is "0" or "0.00" or "#,##0" or "#,##0.00")
            .Select(g => g.Key).ToHashSet();

    private static void CheckAmountFormat(uint style, Spreadsheet.CellFormat[] formats, uint row,
        HashSet<uint>? plainCustomFormats)
    {
        var format = style < formats.Length ? formats[style].NumberFormatId?.Value ?? 0 : 0;
        if ((style != 0 && style >= formats.Length) || (format is not (<= 8 or >= 37 and <= 44) && plainCustomFormats?.Contains(format) != true))
            throw new DocumentToolException($"Use plain numbers, not dates, percentages or custom formats, for the amount in row {row}.");
    }

    private static decimal? ParseAmount(Spreadsheet.Cell cell, string text, Spreadsheet.CellFormat[] formats, uint row,
        HashSet<uint>? plainCustomFormats)
    {
        if (text.Length == 0) return null;
        var type = cell.DataType?.Value;
        if (type is null || type == Spreadsheet.CellValues.Number)
            CheckAmountFormat(cell.StyleIndex?.Value ?? 0, formats, row, plainCustomFormats);
        else if (type != Spreadsheet.CellValues.InlineString && type != Spreadsheet.CellValues.SharedString && type != Spreadsheet.CellValues.String)
            throw new DocumentToolException($"Unsupported amount type in row {row}.");
        if (!Regex.IsMatch(text, @"\A[+-]?[0-9]{1,13}([.,][0-9]{1,2})?\z", RegexOptions.CultureInvariant))
            throw new DocumentToolException($"Row {row}: use an amount with up to two decimal places and no thousands separators.");
        return decimal.Parse(text.Replace(',', '.'), NumberStyles.AllowLeadingSign | NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture);
    }

    private static XlsxStatistics Statistics(IEnumerable<AnalysisRow> rows)
    {
        var amounts = rows.Where(r => r.Amount.HasValue).Select(r => r.Amount!.Value).ToArray();
        var blanks = rows.Count() - amounts.Length;
        if (amounts.Length == 0) return new XlsxStatistics(0, blanks, null, null, null, null);
        var sum = amounts.Sum();
        if (Math.Abs(sum) >= 10_000_000_000_000m)
            throw new DocumentToolException("Amount total exceeds the safe Excel precision for cents.");
        return new XlsxStatistics(amounts.Length, blanks, sum,
            decimal.Round(sum / amounts.Length, 2, MidpointRounding.AwayFromZero), amounts.Min(), amounts.Max());
    }

    private static byte[] BuildAnalysisWorkbook(AnalysisColumns columns, List<AnalysisRow> included,
        List<ExcludedRow> review, List<IGrouping<string, AnalysisRow>> groups, XlsxStatistics? total, XlsxStatistics?[] statistics, ReportChart? chart, CancellationToken token)
    {
        using var workbook = new XLWorkbook();
        var cellCount = 0;
        var charCount = 0;
        var rowCount = 0;
        void Write(IXLWorksheet sheet, int row, params object?[] cells)
        {
            token.ThrowIfCancellationRequested();
            cellCount += cells.Length;
            if (++rowCount > MaxGeneratedRows || cellCount > MaxGeneratedCells)
                throw new DocumentToolException("Combined report exceeds the XLSX output budget.");
            for (var i = 0; i < cells.Length; i++)
            {
                var target = sheet.Cell(row, i + 1);
                switch (cells[i])
                {
                    case string text when text.Length > 0:
                        ValidateGeneratedText(text, MaxCellCharacters, "report cell", true);
                        charCount += text.Length;
                        if (charCount > MaxGeneratedTextCharacters)
                            throw new DocumentToolException("Combined report exceeds the XLSX text budget.");
                        target.Value = text.StartsWith('\'') ? "'" + text : text;
                        break;
                    case decimal amount:
                        target.Value = amount;
                        target.Style.NumberFormat.Format = "#,##0.00";
                        break;
                    case int count: target.Value = count; break;
                    case uint number: target.Value = number; break;
                }
            }
        }
        static void Style(IXLWorksheet sheet, int count, int width, bool review = false)
        {
            var header = sheet.Range(1, 1, 1, width);
            header.Style.Fill.BackgroundColor = XLColor.FromHtml(review ? "#95451C" : "#163C50");
            header.Style.Font.FontColor = XLColor.White;
            header.Style.Font.Bold = true;
            header.Style.Alignment.WrapText = true;
            sheet.Row(1).Height = 36;
            sheet.Columns(1, width).Width = 22;
            sheet.Column(1).Width = 30;
            sheet.SheetView.Freeze(1, 1);
            if (count > 1) sheet.Range(1, 1, count, width).SetAutoFilter();
            Grid(sheet.Range(1, 1, Math.Max(count, 1), width));
        }

        if (chart is not null)
            WriteDashboard(workbook.AddWorksheet("Обзор"), chart, columns.Headers[columns.Group],
                columns.Amount < 0 ? null : columns.Headers[columns.Amount], included.Count, review.Count, total, Write);
        var summary = workbook.AddWorksheet("Сводка");
        var last = groups.Count + 2;
        var width = total is null ? 2 : 8;
        if (total is null)
        {
            Write(summary, 1, columns.Headers[columns.Group], "Количество");
            for (var i = 0; i < groups.Count; i++) Write(summary, i + 2, groups[i].Key, groups[i].Count());
            Write(summary, last, "Итого по учтённым", included.Count);
        }
        else
        {
            Write(summary, 1, columns.Headers[columns.Group], "Строк", "С числом", "Без суммы",
                $"Сумма: {columns.Headers[columns.Amount]}", "Среднее", "Минимум", "Максимум");
            void WriteGroup(int row, string label, XlsxStatistics stats) =>
                Write(summary, row, label, stats.NumericRows + stats.BlankAmounts, stats.NumericRows,
                    stats.BlankAmounts, stats.Sum, stats.Average, stats.Minimum, stats.Maximum);
            for (var i = 0; i < groups.Count; i++) WriteGroup(i + 2, groups[i].Key, statistics[i]!);
            WriteGroup(last, "Итого по учтённым", total);
        }
        Style(summary, groups.Count + 1, width);
        var footer = summary.Range(last, 1, last, width);
        footer.Style.Fill.BackgroundColor = XLColor.FromHtml("#D5F0E6");
        footer.Style.Font.Bold = true;
        if (review.Count > 0)
            Write(summary, last + 1, "Исключено: см. «Проверить»", review.Count);

        object?[] Details(AnalysisRow row)
        {
            var fields = row.Fields.Cast<object?>().ToArray();
            if (columns.Amount >= 0) fields[columns.Amount] = row.Amount;
            return [row.Source, row.Number, .. fields];
        }
        var data = workbook.AddWorksheet("Данные");
        Write(data, 1, ["Источник", "Строка", .. columns.Headers]);
        for (var i = 0; i < included.Count; i++) Write(data, i + 2, Details(included[i]));
        Style(data, included.Count + 1, columns.Headers.Length + 2);
        if (review.Count > 0)
        {
            var excluded = workbook.AddWorksheet("Проверить");
            Write(excluded, 1, ["Причина", "Источник", "Строка", .. columns.Headers]);
            for (var i = 0; i < review.Count; i++) Write(excluded, i + 2, [review[i].Reason, .. Details(review[i].Row)]);
            Style(excluded, review.Count + 1, columns.Headers.Length + 3, true);
        }
        using var buffer = new MemoryStream();
        workbook.SaveAs(buffer);
        if (chart is not null) AttachChart(buffer, chart);
        return buffer.ToArray();
    }
}
