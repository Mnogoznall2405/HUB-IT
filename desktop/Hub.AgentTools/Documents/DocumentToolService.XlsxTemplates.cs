using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using ClosedXML.Excel;
using OfficeAgent.Abstractions;

namespace Hub.AgentTools.Documents;

public sealed partial class DocumentToolService
{
    private static readonly Regex XlsxPlaceholderPattern = new("\\{\\{(?<name>[A-Za-zА-Яа-яЁё0-9_.-]{1,80})\\}\\}", RegexOptions.Compiled | RegexOptions.CultureInvariant);
    private static readonly Regex XlsxA1ReferencePattern = new("(?<![A-Za-z0-9_])(?<startCol>\\$?[A-Z]{1,3})(?<startRow>\\$?[0-9]{1,7})(?::(?<endCol>\\$?[A-Z]{1,3})(?<endRow>\\$?[0-9]{1,7}))?", RegexOptions.Compiled | RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);

    private Task<TemplateInspectResult> InspectXlsxTemplateCoreAsync(LoadedDocument payload, CancellationToken cancellationToken)
    {
        using var stream = payload.OpenBytes();
        using var workbook = new XLWorkbook(stream);
        var slots = new List<object>();
        foreach (var name in workbook.DefinedNames.ValidNamedRanges().OrderBy(item => item.Name, StringComparer.Ordinal))
        {
            var cell = TryFirstCell(name);
            if (cell is not null)
            {
                slots.Add(new { Name = name.Name, Kind = "namedRange", Occurrences = 1, Bindable = true, CurrentText = cell.HasFormula ? cell.CachedValue.ToString() : cell.GetString() });
            }
        }

        var repeating = new List<object>();
        for (var sheetIndex = 0; sheetIndex < workbook.Worksheets.Count; sheetIndex++)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var sheet = workbook.Worksheets.ElementAt(sheetIndex);
            foreach (var row in sheet.RowsUsed())
            {
                cancellationToken.ThrowIfCancellationRequested();
                var fields = XlsxRepeatingFields(row);
                if (fields.Length > 1)
                {
                    repeating.Add(new { TablePath = $"sheet#{sheetIndex}/row#{row.RowNumber()}", TemplateRowIndex = row.RowNumber() - 1, Fields = fields, Confirmed = false, TableRowCount = 1 });
                }
            }
        }

        var discovery = JsonSerializer.SerializeToElement(new
        {
            Slots = slots,
            RepeatingRows = repeating,
            Diagnostics = Array.Empty<object>(),
            MediaSlots = Array.Empty<object>(),
            payload.Sha256,
        });
        return Task.FromResult(new TemplateInspectResult(payload.RelativePath, payload.Extension.TrimStart('.'), payload.SizeBytes, payload.Sha256, discovery));
    }

    private async Task<OfficeEditResult> FillXlsxTemplateCoreAsync(
        LoadedDocument payload,
        string outputPath,
        IReadOnlyDictionary<string, string?> scalarMap,
        IReadOnlyList<TemplateRepeatingTableInput> repeating,
        MissingTemplateValueBehavior missingBehavior,
        bool rejectUnknownValues,
        CancellationToken cancellationToken)
    {
        using var input = payload.OpenBytes();
        using var workbook = new XLWorkbook(input);
        var namedCells = new Dictionary<string, IXLCell>(StringComparer.Ordinal);
        foreach (var name in workbook.DefinedNames.ValidNamedRanges())
        {
            var cell = TryFirstCell(name);
            if (cell is not null)
            {
                namedCells[name.Name] = cell;
            }
        }

        var unknown = scalarMap.Keys.Where(name => !namedCells.ContainsKey(name)).ToArray();
        if (unknown.Length > 0 && rejectUnknownValues)
        {
            throw new DocumentToolException("Unknown XLSX template value: " + string.Join(", ", unknown));
        }

        var missing = namedCells.Keys.Where(name => !scalarMap.ContainsKey(name)).ToArray();
        if (missing.Length > 0 && missingBehavior == MissingTemplateValueBehavior.Fail)
        {
            throw new DocumentToolException("Missing XLSX template value: " + string.Join(", ", missing));
        }

        var diagnostics = new List<string>();
        var orderedTables = repeating
            .Select(table => (Table: table, Location: ParseXlsxRepeatingTableLocation(workbook, table)))
            .OrderBy(item => item.Location.SheetIndex)
            .ThenBy(item => item.Location.RowNumber)
            .ToArray();
        if (orderedTables.Select(item => item.Location).Distinct().Count() != orderedTables.Length)
        {
            throw new DocumentToolException("XLSX repeating table paths must be unique.");
        }

        var checks = new XlsxTemplateChecks(workbook, namedCells, scalarMap, orderedTables, missingBehavior, cancellationToken);
        foreach (var (name, cell) in namedCells)
        {
            if (scalarMap.TryGetValue(name, out var value))
            {
                SetCellValue(cell, value ?? string.Empty);
            }
            else if (missingBehavior == MissingTemplateValueBehavior.Empty)
            {
                cell.Clear(XLClearOptions.Contents);
            }
        }

        var insertedRowsBySheet = new Dictionary<int, int>();
        foreach (var (table, location) in orderedTables)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var effectiveRowNumber = location.RowNumber + insertedRowsBySheet.GetValueOrDefault(location.SheetIndex);
            ApplyXlsxRepeatingRows(workbook, table, location.SheetIndex, effectiveRowNumber, missingBehavior, rejectUnknownValues, diagnostics, cancellationToken);
            insertedRowsBySheet[location.SheetIndex] = effectiveRowNumber - location.RowNumber + Math.Max(0, table.Records.Count - 1);
        }

        if (repeating.SelectMany(table => table.Records).SelectMany(record => record.Fields).Any(field => XlsxPlaceholderPattern.IsMatch(field.Value)))
        {
            throw new DocumentToolException("XLSX template values must not contain unresolved placeholder syntax.");
        }

        using var output = new MemoryStream();
        workbook.SaveAs(output);
        var calculation = checks.CacheFormulas(workbook, output, diagnostics, cancellationToken);
        var bytes = NormalizeWorkbookFonts(output.ToArray(), cancellationToken);
        EnsureOfficeOutputWithinTransferEnvelope(bytes);
        var verified = checks.Verify(workbook, bytes, cancellationToken);
        var allowed = OfficeOutputExtensionsFor(outputPath);
        var written = await _workspace.WriteNewFileAsync(outputPath, allowed, bytes, cancellationToken);
        var validation = await ValidateCreatedArtifactAsync(written.RelativePath, cancellationToken);
        if (!string.Equals(validation.Sha256, Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(bytes)), StringComparison.OrdinalIgnoreCase))
            throw new DocumentToolException("XLSX template changed during validation. No download is available.");
        validation = validation with
        {
            Calculation = validation.Valid && validation.ReopenedOk ? calculation : null,
            ContentVerified = !validation.Valid || !validation.ReopenedOk ? false
                : verified && rejectUnknownValues && missingBehavior != MissingTemplateValueBehavior.Ignore ? true : null,
        };
        var report = JsonSerializer.SerializeToElement(new
        {
            Items = new[] { new { OutputName = Path.GetFileName(outputPath), Committed = validation.Valid, Diagnostics = diagnostics } },
            Committed = validation.Valid,
        });
        return new OfficeEditResult(validation.Valid, validation.Valid, validation, report);
    }

    private static string[] XlsxRepeatingFields(IXLRow row) =>
        row.CellsUsed().Where(cell => !cell.HasFormula && cell.DataType == XLDataType.Text)
            .SelectMany(cell => XlsxPlaceholderPattern.Matches(cell.GetString()).Select(match => match.Groups["name"].Value))
            .Distinct(StringComparer.Ordinal)
            .OrderBy(value => value, StringComparer.Ordinal)
            .ToArray();

    private static (int SheetIndex, int RowNumber) ParseXlsxRepeatingTableLocation(XLWorkbook workbook, TemplateRepeatingTableInput table)
    {
        var parts = table.TablePath.Split('/');
        if (parts.Length != 2 || !parts[0].StartsWith("sheet#", StringComparison.Ordinal) ||
            !parts[1].StartsWith("row#", StringComparison.Ordinal) ||
            !int.TryParse(parts[0]["sheet#".Length..], NumberStyles.None, CultureInfo.InvariantCulture, out var sheetIndex) ||
            !int.TryParse(parts[1]["row#".Length..], NumberStyles.None, CultureInfo.InvariantCulture, out var rowNumber) ||
            sheetIndex < 0 || sheetIndex >= workbook.Worksheets.Count || rowNumber < 1 || rowNumber - 1 != table.TemplateRowIndex)
        {
            throw new DocumentToolException("XLSX repeating table path does not match the inspected template location.");
        }

        var row = workbook.Worksheets.ElementAt(sheetIndex).Row(rowNumber);
        if (XlsxRepeatingFields(row).Length < 2)
            throw new DocumentToolException("XLSX repeating table must match a row discovered by inspect_template.");
        return (sheetIndex, rowNumber);
    }

    private static void ApplyXlsxRepeatingRows(
        XLWorkbook workbook,
        TemplateRepeatingTableInput table,
        int sheetIndex,
        int rowNumber,
        MissingTemplateValueBehavior missingBehavior,
        bool rejectUnknownValues,
        List<string> diagnostics,
        CancellationToken cancellationToken)
    {
        var sheet = workbook.Worksheets.ElementAt(sheetIndex);
        var templateRow = sheet.Row(rowNumber);
        var records = table.Records;
        if (records.Count == 0)
        {
            // An empty selection removes markers only. Preserve literal labels,
            // numeric defaults, formulas and the row's layout.
            records = [new TemplateRepeatingRowInput([])];
            missingBehavior = MissingTemplateValueBehavior.Empty;
        }

        if (records.Count > 1)
        {
            var merges = sheet.MergedRanges.Select(range => range.RangeAddress)
                .Where(range => range.FirstAddress.RowNumber == rowNumber && range.LastAddress.RowNumber == rowNumber)
                .Select(range => (Start: range.FirstAddress.ColumnNumber, End: range.LastAddress.ColumnNumber))
                .ToArray();
            templateRow.InsertRowsBelow(records.Count - 1);
            for (var offset = 1; offset < records.Count; offset++)
            {
                cancellationToken.ThrowIfCancellationRequested();
                foreach (var (start, end) in merges)
                    sheet.Range(rowNumber + offset, start, rowNumber + offset, end).Merge();
            }
        }

        // Inserting rows shifts references to cells below the template, including
        // absolute references. Capture the source formula only after this shift.
        var templateCells = sheet.Row(rowNumber).CellsUsed()
            .Select(cell => (
                ColumnNumber: cell.Address.ColumnNumber,
                Style: cell.Style,
                Text: cell.HasFormula ? string.Empty : cell.GetString(),
                Value: cell.HasFormula ? default : cell.Value,
                Formula: cell.HasFormula ? cell.FormulaR1C1 : null))
            .ToArray();
        var placeholderNames = templateCells
            .SelectMany(cell => XlsxPlaceholderPattern.Matches(cell.Text).Select(match => match.Groups["name"].Value))
            .Distinct(StringComparer.Ordinal)
            .ToArray();
        foreach (var record in records)
        {
            var unknownFields = record.Fields.Select(field => field.Name).Where(name => !placeholderNames.Contains(name, StringComparer.Ordinal)).ToArray();
            if (unknownFields.Length > 0 && rejectUnknownValues)
            {
                throw new DocumentToolException("Unknown XLSX repeating-row value: " + string.Join(", ", unknownFields));
            }

            var missingFields = placeholderNames.Where(name => record.Fields.All(field => field.Name != name)).ToArray();
            if (missingFields.Length > 0 && missingBehavior == MissingTemplateValueBehavior.Fail)
            {
                throw new DocumentToolException("Missing XLSX repeating-row value: " + string.Join(", ", missingFields));
            }
        }

        for (var recordIndex = 0; recordIndex < records.Count; recordIndex++)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var row = sheet.Row(rowNumber + recordIndex);
            if (recordIndex > 0)
            {
                foreach (var templateCell in templateCells)
                {
                    var target = row.Cell(templateCell.ColumnNumber);
                    target.Style = templateCell.Style;
                    if (templateCell.Formula is not null)
                    {
                        // Excel adjusts relative references on copy and keeps absolute references fixed.
                        target.FormulaR1C1 = templateCell.Formula;
                    }
                    else if (templateCell.Value.IsText)
                    {
                        SetCellValue(target, templateCell.Text);
                    }
                    else
                    {
                        target.Value = templateCell.Value;
                    }
                }
            }

            var values = records[recordIndex].Fields.ToDictionary(field => field.Name, field => field.Value, StringComparer.Ordinal);
            foreach (var cell in row.CellsUsed())
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (cell.HasFormula || cell.DataType != XLDataType.Text)
                    continue;
                var text = cell.GetString();
                var replaced = XlsxPlaceholderPattern.Replace(text, match =>
                {
                    if (values.TryGetValue(match.Groups["name"].Value, out var value))
                    {
                        return value;
                    }

                    return missingBehavior == MissingTemplateValueBehavior.Empty ? string.Empty : match.Value;
                });
                if (!string.Equals(replaced, text, StringComparison.Ordinal))
                {
                    SetCellValue(cell, replaced);
                }
            }

            if (missingBehavior != MissingTemplateValueBehavior.Ignore && row.CellsUsed().Any(cell => !cell.HasFormula && XlsxPlaceholderPattern.IsMatch(cell.GetString())))
            {
                throw new DocumentToolException("XLSX template output still contains unresolved {{placeholder}} fields.");
            }
        }

        ExpandTemplateRowRanges(sheet, rowNumber, records.Count - 1);
    }

    private static void ExpandTemplateRowRanges(IXLWorksheet sheet, int templateRowNumber, int insertedRowCount)
    {
        if (insertedRowCount <= 0)
        {
            return;
        }

        var firstSummaryRowNumber = templateRowNumber + insertedRowCount + 1;
        foreach (var cell in sheet.CellsUsed().Where(cell => cell.HasFormula && cell.Address.RowNumber >= firstSummaryRowNumber))
        {
            cell.FormulaA1 = RewriteOutsideFormulaLiterals(cell.FormulaA1, segment => ExpandTemplateRowReferences(segment, templateRowNumber, insertedRowCount));
        }
    }

    private static string ExpandTemplateRowReferences(string formulaSegment, int templateRowNumber, int insertedRowCount)
    {
        return XlsxA1ReferencePattern.Replace(formulaSegment, match =>
        {
            if (!match.Groups["endRow"].Success || (match.Index > 0 && formulaSegment[match.Index - 1] == '!'))
            {
                return match.Value;
            }

            var endRowText = match.Groups["endRow"].Value;
            if (!int.TryParse(endRowText.TrimStart('$'), NumberStyles.None, CultureInfo.InvariantCulture, out var endRowNumber) || endRowNumber != templateRowNumber)
            {
                return match.Value;
            }

            var endRowPrefix = endRowText.StartsWith('$') ? "$" : string.Empty;
            return match.Groups["startCol"].Value
                + match.Groups["startRow"].Value
                + ":"
                + match.Groups["endCol"].Value
                + endRowPrefix
                + (templateRowNumber + insertedRowCount).ToString(CultureInfo.InvariantCulture);
        });
    }

    private static string RewriteOutsideFormulaLiterals(string formula, Func<string, string> rewrite)
    {
        var result = new StringBuilder(formula.Length);
        var outsideLiteral = new StringBuilder();
        var inLiteral = false;

        void FlushOutsideLiteral()
        {
            if (outsideLiteral.Length > 0)
            {
                result.Append(rewrite(outsideLiteral.ToString()));
                outsideLiteral.Clear();
            }
        }

        for (var index = 0; index < formula.Length; index++)
        {
            var character = formula[index];
            if (character == '"')
            {
                if (inLiteral && index + 1 < formula.Length && formula[index + 1] == '"')
                {
                    result.Append("\"\"");
                    index++;
                    continue;
                }

                if (!inLiteral)
                {
                    FlushOutsideLiteral();
                    inLiteral = true;
                }
                else
                {
                    inLiteral = false;
                }

                result.Append(character);
                continue;
            }

            if (inLiteral)
            {
                result.Append(character);
            }
            else
            {
                outsideLiteral.Append(character);
            }
        }

        FlushOutsideLiteral();
        return result.ToString();
    }

    private static void SetCellValue(IXLCell cell, string value)
    {
        cell.Value = value.StartsWith('\'') ? "'" + value : value;
    }

    private static IXLCell? TryFirstCell(IXLDefinedName name)
    {
        try
        {
            return name.Ranges.FirstOrDefault()?.FirstCell();
        }
        catch
        {
            return null;
        }
    }
}
