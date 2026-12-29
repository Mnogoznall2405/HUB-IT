using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using ClosedXML.Excel;
using DocumentFormat.OpenXml.Packaging;
using Hub.Shared.DocumentValidation;
using S = DocumentFormat.OpenXml.Spreadsheet;

namespace Hub.AgentTools.Documents;

public sealed partial class DocumentToolService
{
    private static byte[] PrepareEditedWorkbook(byte[] bytes, List<string> warnings, CancellationToken token,
        out XlsxCalculationSummary? calculation)
    {
        calculation = null;
        bytes = NormalizeWorkbookFonts(bytes, token);
        using var output = new MemoryStream();
        output.Write(bytes);
        ValidateOpenXmlBudget(output);
        output.Position = 0;
        using (var document = SpreadsheetDocument.Open(output, true, CreateOpenXmlOpenSettings()))
        {
            if (!document.WorkbookPart!.WorksheetParts.Any(part => part.Worksheet!.Descendants<S.CellFormula>().Any()))
                return bytes;
            calculation = PrepareFormulaCells(document.WorkbookPart, warnings, token);
        }
        if (calculation is not null) return output.ToArray();

        // Do not load active content into ClosedXML. The ordinary output validator
        // still rejects this artifact and withholds its download.
        output.Position = 0;
        if (!OpenCodePassiveArtifactValidation.IsPassiveArtifact(output, ".xlsx")) return bytes;
        token.ThrowIfCancellationRequested();
        output.Position = 0;
        using var book = new XLWorkbook(output);
        // Keep the original package, styles and relationships. Only patch its
        // formula caches, never save a second workbook through another writer.
        var checks = new XlsxTemplateChecks(book, token);
        calculation = checks.CacheFormulas(book, output, warnings, token, reportSuccess: false);
        return output.ToArray();
    }

    private static bool IsFormulaRange(S.CellFormula formula) =>
        formula.FormulaType?.Value == S.CellFormulaValues.Array || formula.FormulaType?.Value == S.CellFormulaValues.DataTable;

    // Check the source before the editor can replace an anchor or write a
    // literal into a member which Excel will overwrite on recalculation.
    private static void CheckFormulaRangeTargets(Stream input, string planJson, CancellationToken token)
    {
        ValidateOpenXmlBudget(input);
        input.Position = 0;
        using var document = SpreadsheetDocument.Open(input, false, CreateOpenXmlOpenSettings());
        var part = document.WorkbookPart!;
        if (!part.WorksheetParts.Any(tab => tab.Worksheet!.Descendants<S.CellFormula>().Any(IsFormulaRange))) return;
        using var plan = JsonDocument.Parse(planJson);
        var targets = new HashSet<(uint, int, int)>();
        void Visit(JsonElement value)
        {
            if (value.ValueKind == JsonValueKind.Array)
                foreach (var item in value.EnumerateArray()) Visit(item);
            if (value.ValueKind != JsonValueKind.Object) return;
            if (value.TryGetProperty("op", out var op) && string.Equals(op.GetString(), "setCell", StringComparison.OrdinalIgnoreCase))
            {
                if (!value.TryGetProperty("target", out var target) || !target.TryGetProperty("sheetId", out var id)
                    || !id.TryGetUInt32(out var sheetId) || !target.TryGetProperty("address", out var address))
                    throw new DocumentToolException("Use an explicit sheet and address for workbooks containing calculation ranges.");
                var at = ExcelPosition(address.GetString() ?? "");
                targets.Add((sheetId, at.Row, at.Column));
            }
            foreach (var property in value.EnumerateObject()) Visit(property.Value);
        }
        Visit(plan.RootElement);
        var remaining = MaxOpenXmlElements;
        foreach (var sheet in part.Workbook!.Sheets!.Elements<S.Sheet>())
        {
            if (part.GetPartById(sheet.Id!.Value!) is not WorksheetPart tab) continue;
            foreach (var formula in tab.Worksheet!.Descendants<S.CellFormula>().Where(IsFormulaRange))
            foreach (var target in targets)
            {
                token.ThrowIfCancellationRequested();
                if (--remaining < 0) throw new DocumentToolException("Calculation ranges exceed the XLSX budget.");
                if (target.Item1 != sheet.SheetId!.Value) continue;
                var bounds = ExcelBounds(formula.Reference?.Value ?? "");
                if (target.Item2 >= bounds.Top && target.Item2 <= bounds.Bottom
                    && target.Item3 >= bounds.Left && target.Item3 <= bounds.Right)
                    throw new DocumentToolException("Cannot replace a cell in an Excel array or data table.");
            }
        }
    }

    // Array/data-table members can hold stale results without an <f> of their
    // own. Defer the whole dependency graph to Excel rather than treating those
    // values as trusted inputs. Do not expand an unbounded rectangle.
    private static XlsxCalculationSummary? PrepareFormulaCells(WorkbookPart part, List<string> warnings, CancellationToken token)
    {
        var defer = part.WorksheetParts.Any(tab => tab.Worksheet!.Descendants<S.CellFormula>().Any(IsFormulaRange));
        var remaining = MaxOpenXmlElements;
        var total = 0;
        foreach (var tab in part.WorksheetParts)
        {
            var sheet = tab.Worksheet!;
            var members = new HashSet<(int, int)>();
            foreach (var formula in sheet.Descendants<S.CellFormula>().Where(IsFormulaRange))
            {
                token.ThrowIfCancellationRequested();
                var bounds = ExcelBounds(formula.Reference?.Value ?? "");
                var area = (long)(bounds.Bottom - bounds.Top + 1) * (bounds.Right - bounds.Left + 1);
                if (area > remaining) throw new DocumentToolException("Calculation ranges exceed the XLSX budget.");
                remaining -= (int)area;
                for (var r = bounds.Top; r <= bounds.Bottom; r++)
                for (var c = bounds.Left; c <= bounds.Right; c++)
                    if (!members.Add((r, c)))
                        throw new DocumentToolException("Overlapping calculation ranges in XLSX.");
            }
            var changed = false;
            var rowIndex = 0;
            foreach (var row in sheet.GetFirstChild<S.SheetData>()!.Elements<S.Row>())
            {
                token.ThrowIfCancellationRequested();
                var next = row.RowIndex is { } index ? checked((int)index.Value)
                    : row.GetFirstChild<S.Cell>()?.CellReference?.Value is { } first ? ExcelPosition(first).Row : rowIndex + 1;
                if (next <= rowIndex || next > 1_048_576)
                    throw new DocumentToolException("Ambiguous XLSX row coordinates.");
                rowIndex = next;
                var column = 0;
                foreach (var cell in row.Elements<S.Cell>())
                {
                    var (r, c) = cell.CellReference?.Value is { } address ? ExcelPosition(address) : (rowIndex, column + 1);
                    if (r != next || c <= column || c > 16_384)
                        throw new DocumentToolException("Ambiguous XLSX cell coordinates.");
                    column = c;
                    if (cell.CellReference is null)
                    {
                        cell.CellReference = XLHelper.GetColumnLetterFromNumber(c) + r.ToString(CultureInfo.InvariantCulture);
                        changed = true;
                    }
                    if (!defer || cell.CellFormula is null && !members.Contains((r, c))) continue;
                    if (cell.CellFormula is { } formula)
                    {
                        if (IsFormulaRange(formula))
                        {
                            var bounds = ExcelBounds(formula.Reference?.Value ?? "");
                            if (bounds.Top != r || bounds.Left != c)
                                throw new DocumentToolException("Invalid calculation range anchor in XLSX.");
                        }
                        else if (members.Contains((r, c)))
                            throw new DocumentToolException("Another formula overlaps an XLSX calculation range.");
                        total++;
                    }
                    cell.CellValue = null;
                    cell.InlineString = null;
                    cell.DataType = null;
                    changed = true;
                }
            }
            if (changed) sheet.Save();
        }
        if (!defer) return null;
        part.Workbook!.CalculationProperties ??= new S.CalculationProperties();
        part.Workbook.CalculationProperties.FullCalculationOnLoad = true;
        part.Workbook.Save();
        warnings.Add("В книге есть формулы массива или таблицы данных. Кэш очищен, пересчитайте книгу в Excel.");
        return new(total, 0, total);
    }

    private sealed partial class XlsxTemplateChecks
    {
        public XlsxTemplateChecks(XLWorkbook book, CancellationToken token)
        {
            foreach (var sheet in book.Worksheets)
            foreach (var cell in sheet.CellsUsed(XLCellsUsedOptions.Contents))
            {
                token.ThrowIfCancellationRequested();
                if (cell.HasFormula)
                    _formulas.Add((new(sheet.Position, cell.Address.RowNumber, cell.Address.ColumnNumber), 0));
            }
        }

        private const string LocalCell = @"\$?[A-Za-z]{1,3}\$?[1-9][0-9]{0,6}";
        private static readonly Regex Token = new(
            $@"\G *(?:SUM\( *(?<first>{LocalCell}) *: *(?<last>{LocalCell}) *\)|(?<cell>{LocalCell})|(?<number>[0-9]+(?:\.[0-9]+)?)|(?<op>[()+*/-]))",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
        private readonly Dictionary<Address, double?> _results = [];
        private int _remaining = MaxOpenXmlElements;
        private int _textSums;

        public XlsxCalculationSummary? CacheFormulas(XLWorkbook book, MemoryStream stream, List<string> diagnostics, CancellationToken token,
            bool reportSuccess = true)
        {
            if (reportSuccess)
            {
                if (_formulas.Count == 0) return null;
                ValidateOpenXmlBudget(stream);
                stream.Position = 0;
                using var document = SpreadsheetDocument.Open(stream, true, CreateOpenXmlOpenSettings());
                var deferred = PrepareFormulaCells(document.WorkbookPart!, diagnostics, token);
                if (deferred is not null) return deferred;
            }
            foreach (var (at, _) in _formulas)
            {
                token.ThrowIfCancellationRequested();
                Compute(book.Worksheet(at.Sheet).Cell(at.Row, at.Column), 0, token);
            }

            stream.Position = 0;
            using var package = SpreadsheetDocument.Open(stream, true, CreateOpenXmlOpenSettings());
            var part = package.WorkbookPart!;
            var total = 0;
            var count = 0;
            foreach (var sheet in part.Workbook!.Sheets!.Elements<S.Sheet>())
            {
                if (part.GetPartById(sheet.Id!.Value!) is not WorksheetPart tab) continue;
                var source = book.Worksheet(sheet.Name!.Value!);
                var changed = false;
                foreach (var cell in tab.Worksheet!.Descendants<S.Cell>().Where(c => c.CellFormula is not null))
                {
                    token.ThrowIfCancellationRequested();
                    var pos = ExcelPosition(cell.CellReference?.Value ?? "");
                    var value = _results.GetValueOrDefault(new(source.Position, pos.Row, pos.Column));
                    // Never retain an old template cache when recalculation is incomplete.
                    cell.CellValue = value.HasValue ? new S.CellValue(value.Value) : null;
                    cell.DataType = null;
                    total++;
                    if (value.HasValue) count++;
                    changed = true;
                }
                if (changed) tab.Worksheet!.Save();
            }
            if (count < total)
            {
                part.Workbook.CalculationProperties ??= new S.CalculationProperties();
                part.Workbook.CalculationProperties.FullCalculationOnLoad = true;
                part.Workbook.Save();
            }
            if (count < total || reportSuccess)
                diagnostics.Add($"Формулы Excel: пересчитано {count} из {total}." +
                    (count == total ? "" : $" Без кэша {total - count}, в том числе SUM по тексту {_textSums}. Проверьте непересчитанные формулы в Excel."));
            return total > 0 ? new(total, count, total - count) : null;
        }

        private double? Compute(IXLCell cell, int depth, CancellationToken token)
        {
            var at = new Address(cell.Worksheet.Position, cell.Address.RowNumber, cell.Address.ColumnNumber);
            if (_results.TryGetValue(at, out var cached)) return cached;
            if (depth >= 32 || --_remaining < 0 || !cell.HasFormula || cell.HasArrayFormula) return null;
            _results[at] = null; // Reject circular references, including cycles through SUM.
            return _results[at] = Evaluate(cell.Worksheet, cell.FormulaA1.Trim(), depth, token);
        }

        private static IXLCell? Local(IXLWorksheet sheet, string reference)
        {
            var address = reference.Replace("$", "").ToUpperInvariant();
            // Strings such as XFE1 may be workbook names, not cell references.
            // Never let an out-of-grid address fall through to name resolution.
            var column = 0;
            var index = 0;
            while (index < address.Length && char.IsAsciiLetterUpper(address[index]))
                column = column * 26 + address[index++] - 'A' + 1;
            return column is >= 1 and <= 16_384 &&
                int.TryParse(address.AsSpan(index), NumberStyles.None, CultureInfo.InvariantCulture, out var row) &&
                row is >= 1 and <= 1_048_576 ? sheet.Cell(row, column) : null;
        }

        // Excel retains at most 15 significant decimal digits. Do not silently
        // collapse two distinct identifiers to the same floating-point operand.
        private static bool TryOperand(string text, out double value)
        {
            value = 0;
            var digits = 0;
            foreach (var ch in text)
            {
                if (!char.IsAsciiDigit(ch) || ch == '0' && digits == 0) continue;
                if (++digits > 15) return false;
            }
            return double.TryParse(text, NumberStyles.AllowDecimalPoint | NumberStyles.AllowLeadingSign,
                CultureInfo.InvariantCulture, out value) && double.IsFinite(value) && (digits == 0 || double.IsNormal(value));
        }

        // Only numeric literals and operators reach ClosedXML's standalone evaluator.
        // Never evaluate the input workbook or use a cached formula as an operand.
        private double? Evaluate(IXLWorksheet sheet, string formula, int depth, CancellationToken token)
        {
            if (formula.Length is 0 or > 256) return null;
            var expression = new StringBuilder();
            var needsValue = true;
            var parentheses = 0;
            var hasText = false;
            var arithmetic = false;
            for (var index = 0; index < formula.Length;)
            {
                if (--_remaining < 0) return null;
                var match = Token.Match(formula, index);
                if (!match.Success) return null;
                index += match.Length;
                if (match.Groups["op"].Success)
                {
                    var op = match.Groups["op"].Value[0];
                    if (op == '(')
                    {
                        if (!needsValue || ++parentheses > 24) return null;
                    }
                    else if (op == ')')
                    {
                        if (needsValue || --parentheses < 0) return null;
                    }
                    else
                    {
                        if (needsValue && op is not ('+' or '-')) return null;
                        arithmetic = needsValue = true;
                    }
                    expression.Append(op);
                    continue;
                }
                if (!needsValue) return null;
                needsValue = false;
                double? value;
                if (match.Groups["number"].Success)
                {
                    if (!TryOperand(match.Groups["number"].Value, out var number))
                        return null;
                    value = number;
                }
                else if (match.Groups["cell"].Success)
                {
                    var source = Local(sheet, match.Groups["cell"].Value);
                    if (source is null) return null;
                    var literal = source.CachedValue;
                    if (source.HasFormula) value = Compute(source, depth + 1, token);
                    else if (literal.IsNumber) value = literal.GetNumber();
                    else if (literal.IsBlank || literal.IsText && literal.GetText() == "") value = 0;
                    else if (literal.IsText && TryOperand(literal.GetText(), out var input))
                    {
                        value = input;
                        hasText = true;
                    }
                    else return null;
                }
                else
                {
                    var first = Local(sheet, match.Groups["first"].Value)?.Address;
                    var last = Local(sheet, match.Groups["last"].Value)?.Address;
                    if (first is null || last is null || first.RowNumber > last.RowNumber || first.ColumnNumber > last.ColumnNumber ||
                        (long)(last.RowNumber - first.RowNumber + 1) * (last.ColumnNumber - first.ColumnNumber + 1) > Math.Min(_remaining, 10000))
                        return null;
                    value = 0;
                    for (var r = first.RowNumber; r <= last.RowNumber; r++)
                    for (var c = first.ColumnNumber; c <= last.ColumnNumber; c++)
                    {
                        token.ThrowIfCancellationRequested();
                        if (--_remaining < 0) return null;
                        var source = sheet.Cell(r, c);
                        if (source.HasFormula) value += Compute(source, depth + 1, token);
                        else if (source.CachedValue.IsNumber) value += source.CachedValue.GetNumber();
                        else if (!source.CachedValue.IsBlank)
                        {
                            if (source.CachedValue.IsText) _textSums++;
                            return null;
                        }
                        if (!value.HasValue) return null;
                    }
                }
                if (!value.HasValue || !double.IsFinite(value.Value)) return null;
                expression.Append('(').Append(value.Value.ToString("R", CultureInfo.InvariantCulture)).Append(')');
            }
            if (needsValue || parentheses != 0 || hasText && !arithmetic) return null;
            var result = XLWorkbook.EvaluateExpr(expression.ToString());
            return result.IsNumber && double.IsFinite(result.GetNumber()) ? result.GetNumber() : null;
        }
    }
}
