using System.Globalization;
using ClosedXML.Excel;
using DocumentFormat.OpenXml.Packaging;
using Hub.AgentTools.Workspace;
using Spreadsheet = DocumentFormat.OpenXml.Spreadsheet;

namespace Hub.AgentTools.Documents;

public sealed partial class DocumentToolService
{
    private sealed record ComparisonRow(uint Number, string Value);

    private sealed class ComparisonSource(string path, string sheet)
    {
        public string Label { get; } = $"{path} [{sheet}]";
        public Dictionary<string, List<ComparisonRow>> Index { get; } = new(StringComparer.Ordinal);
        public List<ComparisonRow> Blanks { get; } = [];
    }

    private async Task<CreateArtifactResult> CompareXlsxCoreAsync(
        string path, string outputPath, string? sheet, XlsxComparisonInput comparison, CancellationToken cancellationToken)
    {
        if (comparison.AdditionalPaths is not { Count: >= 1 and <= 4 })
            throw new DocumentToolException("Specify 1..4 additional XLSX paths (2..5 workbooks total).");
        ValidateGeneratedText(comparison.KeyColumn, MaxTitleCharacters, "keyColumn", allowEmpty: false);
        if (comparison.ValueColumn is not null)
            ValidateGeneratedText(comparison.ValueColumn, MaxTitleCharacters, "valueColumn", allowEmpty: false);
        var key = comparison.KeyColumn.Trim();
        var value = comparison.ValueColumn?.Trim();
        if (string.Equals(key, value, StringComparison.OrdinalIgnoreCase))
            throw new DocumentToolException("Select different key and value columns.");
        if (sheet is not null && (string.IsNullOrWhiteSpace(sheet) || sheet.Length > MaxSheetInputLength))
            throw new DocumentToolException("Specify a non-empty worksheet name or omit sheet.");
        if (string.IsNullOrEmpty(outputPath) || !outputPath.EndsWith(".xlsx", StringComparison.Ordinal) || CreateDownloadMetadata(outputPath, 1) is null)
            throw new DocumentToolException("Use a downloadable output name, for example output/comparison.xlsx.");

        var sources = new List<ComparisonSource>();
        var paths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var budget = new TableExtractionBudget();
        var rowsRead = 0;
        foreach (var input in comparison.AdditionalPaths.Prepend(path))
        {
            cancellationToken.ThrowIfCancellationRequested();
            var file = _workspace.ResolveExistingFile(input, XlsxOutputExtensions);
            if (!paths.Add(file.RelativePath))
                throw new DocumentToolException("Each XLSX input path must be distinct.");
            using var payload = await LoadDocumentAsync(file.RelativePath, cancellationToken);
            using var stream = payload.OpenBytes();
            try
            {
                sources.Add(ReadComparisonSource(stream, file.RelativePath, sheet, key, value, budget, ref rowsRead, cancellationToken));
            }
            catch (Exception exception) when (exception is not DocumentToolException and not WorkspaceAccessException and not OperationCanceledException)
            {
                throw new DocumentToolException("Failed to read XLSX for comparison.", exception);
            }
        }

        var report = new List<IReadOnlyList<string>>();
        var headers = new List<string> { key, "Статус" };
        foreach (var source in sources)
        {
            headers.Add($"{source.Label} · строки");
            if (value is not null) headers.Add($"{source.Label} · {value}");
        }
        report.Add(headers);
        var matched = 0;
        var changed = 0;
        var missing = 0;
        var duplicates = 0;
        var blanks = 0;

        void AddRow(string id, string status, IReadOnlyList<ComparisonRow>?[] groups)
        {
            var cells = new List<string> { id, status };
            foreach (var group in groups)
            {
                cells.Add(group is null ? "" : string.Join(", ", group.Select(r => r.Number.ToString(CultureInfo.InvariantCulture))));
                // Duplicate values are not a one-to-one match. Show their row references, never a chosen value.
                if (value is not null) cells.Add(group is { Count: 1 } ? group[0].Value : "");
            }
            report.Add(cells);
        }

        foreach (var id in sources.SelectMany(s => s.Index.Keys).Distinct(StringComparer.Ordinal).Order(StringComparer.Ordinal))
        {
            cancellationToken.ThrowIfCancellationRequested();
            var groups = sources.Select(s => s.Index.GetValueOrDefault(id)).ToArray();
            var absent = groups.Any(g => g is null);
            var repeated = groups.Any(g => g is { Count: > 1 });
            if (absent) missing++;
            if (repeated) duplicates++;
            if (absent || repeated)
            {
                AddRow(id, repeated ? (absent ? "Дубликат и пропуск" : "Дубликат") : "Отсутствует", groups);
                continue;
            }
            var different = groups.Any(g => g![0].Value != groups[0]![0].Value);
            if (different) changed++;
            else matched++;
            AddRow(id, different ? "Различие" : "Совпадение", groups);
        }
        for (var i = 0; i < sources.Count; i++)
        {
            foreach (var blank in sources[i].Blanks)
            {
                var groups = new IReadOnlyList<ComparisonRow>?[sources.Count];
                groups[i] = [blank];
                AddRow("", "Пустой ключ", groups);
                blanks++;
            }
        }
        cancellationToken.ThrowIfCancellationRequested();
        var bytes = BuildComparisonWorkbook(ValidateSpreadsheetRows(report), cancellationToken);
        var output = await _workspace.WriteNewFileAsync(outputPath, XlsxOutputExtensions, bytes, cancellationToken);
        var artifact = await ValidateCreatedArtifactAsync(output.RelativePath, cancellationToken);
        return artifact with
        {
            Comparison = new XlsxComparisonSummary(sources.Count, rowsRead, report.Count - 1 - blanks,
                matched, changed, missing, duplicates, blanks)
        };
    }

    private static byte[] BuildComparisonWorkbook(IReadOnlyList<IReadOnlyList<string>> rows, CancellationToken token)
    {
        using var workbook = new XLWorkbook();
        var sheet = workbook.AddWorksheet("Сверка");
        var columns = rows[0].Count;
        for (var i = 0; i < rows.Count; i++)
        {
            token.ThrowIfCancellationRequested();
            for (var j = 0; j < columns; j++)
            {
                var text = rows[i][j];
                if (text.Length == 0) continue;
                // ClosedXML consumes the first apostrophe as Excel's text prefix.
                sheet.Cell(i + 1, j + 1).Value = text.StartsWith('\'') ? "'" + text : text;
            }
            if (i == 0) continue;
            sheet.Cell(i + 1, 2).Style.Fill.BackgroundColor = XLColor.FromHtml(rows[i][1] switch
            {
                "Совпадение" => "#DCF3E9",
                "Различие" => "#FFE3CF",
                "Отсутствует" => "#FFF1C4",
                _ => "#FCE1E5",
            });
        }
        var header = sheet.Range(1, 1, 1, columns);
        header.Style.Fill.BackgroundColor = XLColor.FromHtml("#183651");
        header.Style.Font.FontColor = XLColor.White;
        header.Style.Font.Bold = true;
        header.Style.Alignment.WrapText = true;
        sheet.Row(1).Height = 46;
        sheet.Columns(1, columns).Width = 27;
        sheet.SheetView.Freeze(1, 2);
        if (rows.Count > 1) sheet.Range(1, 1, rows.Count, columns).SetAutoFilter();
        using var buffer = new MemoryStream();
        workbook.SaveAs(buffer);
        return buffer.ToArray();
    }

    private static (string Name, WorksheetPart Part) SelectReportSheet(WorkbookPart part, string? sheet)
    {
        var (name, worksheet) = SelectWorksheet(part, sheet);
        if (worksheet.Worksheet?.Elements<Spreadsheet.MergeCells>().Any(m => m.HasChildren) == true)
            throw new DocumentToolException("Merged cells are not supported in XLSX reports.");
        return (name, worksheet);
    }

    private static (string Name, WorksheetPart Part) SelectWorksheet(WorkbookPart part, string? sheet)
    {
        var matches = EnumerateXlsxSheets(part)
            .Where(s => sheet is null || string.Equals(sheet, s.Name, StringComparison.OrdinalIgnoreCase)).Take(2).ToArray();
        if (matches.Length != 1)
            throw new DocumentToolException("Select exactly one worksheet per workbook using sheet.");
        return matches[0];
    }

    private static ComparisonSource ReadComparisonSource(
        Stream stream, string path, string? sheet, string key, string? value,
        TableExtractionBudget budget, ref int rowsRead, CancellationToken cancellationToken)
    {
        ValidateOpenXmlBudget(stream);
        using var workbook = SpreadsheetDocument.Open(stream, false, CreateOpenXmlOpenSettings());
        var part = GetWorkbookPart(workbook);
        var (name, worksheet) = SelectReportSheet(part, sheet);
        var strings = ReadXlsxSharedStrings(part);
        var result = new ComparisonSource(path, name);
        var keyIndex = 0;
        var valueIndex = 0;
        uint lastRow = 0;
        foreach (var row in GetXlsxRows(worksheet))
        {
            cancellationToken.ThrowIfCancellationRequested();
            var number = row.RowIndex?.Value ?? 0;
            if (number <= lastRow || number > 1_048_576)
                throw new DocumentToolException("XLSX comparison needs ordered, explicit worksheet row numbers.");
            lastRow = number;
            var header = keyIndex == 0;
            var keyText = "";
            var valueText = "";
            var count = 0;
            var previous = 0;
            var characters = 0;
            foreach (var (column, cell) in EnumerateXlsxCells(row))
            {
                if (++count > MaxTableColumns || column <= previous)
                    throw new DocumentToolException("Too many, unordered or duplicate XLSX cells in a comparison row.");
                previous = column;
                if (!header && column != keyIndex && column != valueIndex) continue;
                var text = ComparisonText(cell, strings, header || column == keyIndex);
                characters += text.Length;
                if (header)
                {
                    if (string.Equals(text.Trim(), key, StringComparison.OrdinalIgnoreCase))
                    {
                        if (keyIndex != 0) throw new DocumentToolException("Ambiguous key column.");
                        keyIndex = column;
                    }
                    if (value is not null && string.Equals(text.Trim(), value, StringComparison.OrdinalIgnoreCase))
                    {
                        if (valueIndex != 0) throw new DocumentToolException("Ambiguous value column.");
                        valueIndex = column;
                    }
                }
                else if (column == keyIndex) keyText = text.Trim();
                else valueText = text;
            }
            if (!budget.TryAddRow(count, characters))
                throw new DocumentToolException("XLSX comparison input limit exceeded. No partial report was written.");
            if (header)
            {
                if (keyIndex == 0 || (value is not null && valueIndex == 0))
                    throw new DocumentToolException("The first populated row must contain the requested column headers.");
                continue;
            }
            rowsRead++;
            var item = new ComparisonRow(number, valueText);
            if (keyText.Length == 0) result.Blanks.Add(item);
            else
            {
                if (!result.Index.TryGetValue(keyText, out var group)) result.Index.Add(keyText, group = []);
                group.Add(item);
            }
        }
        if (keyIndex == 0) throw new DocumentToolException("The selected worksheet has no header.");
        return result;
    }

    private static string ComparisonText(Spreadsheet.Cell cell, string[] strings, bool isKey)
    {
        var type = cell.DataType?.Value;
        if (cell.CellFormula is not null || type == Spreadsheet.CellValues.Error)
            throw new DocumentToolException("Use literal headers, keys and values, not formulas or cell errors.");
        var formulas = 0;
        var text = GetSafeCellText(cell, strings, ref formulas);
        if (text.Length > MaxCellCharacters)
            throw new DocumentToolException("Comparison cell is too long. Truncated values cannot be compared.");
        if (isKey && text.Length != 0 && type != Spreadsheet.CellValues.InlineString &&
            type != Spreadsheet.CellValues.SharedString && type != Spreadsheet.CellValues.String)
        {
            // A formatted numeric 7 might display as 0007. Never guess how an identifier should be rendered.
            if ((type is not null && type != Spreadsheet.CellValues.Number) || cell.StyleIndex?.Value > 0 ||
                text.Length > 15 || !text.All(char.IsAsciiDigit))
                throw new DocumentToolException("Use text for formatted, non-integer or long identifiers.");
        }
        return text;
    }
}
