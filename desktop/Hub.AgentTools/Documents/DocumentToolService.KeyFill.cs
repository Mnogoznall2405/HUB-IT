using System.Text.Json;
using ClosedXML.Excel;
using DocumentFormat.OpenXml;
using DocumentFormat.OpenXml.Packaging;
using Hub.Shared.DocumentValidation;
using S = DocumentFormat.OpenXml.Spreadsheet;
using W = DocumentFormat.OpenXml.Wordprocessing;

namespace Hub.AgentTools.Documents;

public sealed partial class DocumentToolService
{
    // One operation per plan. Lookup data is literal text, never a document plan or a formula.
    private sealed class KeyFill
    {
        private readonly Dictionary<string, string> _values = new(StringComparer.OrdinalIgnoreCase);
        private readonly HashSet<string> _keys = new(StringComparer.OrdinalIgnoreCase);
        private readonly HashSet<string> _seen = new(StringComparer.OrdinalIgnoreCase);
        private readonly Dictionary<int, (string Key, string Text)> _changes = new();
        private readonly string _key;
        private readonly string _target;
        private readonly string? _sheet;
        private readonly int _table;
        private readonly int _offset;
        private readonly int _headerRow;
        private readonly Source? _source;
        private readonly HashSet<string> _duplicates = new(StringComparer.Ordinal);
        private sealed record Source(string Path, string? Sheet, string Key, string Value, bool Numeric);
        private int _formulaKeysSkipped;
        private int _occupied;
        private int _unmatched;

        internal KeyFill(JsonElement operation, bool excel)
        {
            var fields = new HashSet<string>(StringComparer.Ordinal);
            foreach (var field in operation.EnumerateObject())
            {
                if (!fields.Add(field.Name) || (field.Name is not ("op" or "key" or "target" or "values" or "source" or "headerRow" or "offset")
                    && field.Name != (excel ? "sheet" : "table")))
                    throw new DocumentToolException("Use only op, sheet (or table), headerRow, key, target and values or source. Pass preview outside planJson.");
            }

            _key = Field(operation, "key");
            _target = Field(operation, "target");
            if (_key.Equals(_target, StringComparison.OrdinalIgnoreCase))
                throw new DocumentToolException("Key and target must be different columns.");
            if (excel)
                _sheet = Field(operation, "sheet");
            else if (!operation.TryGetProperty("table", out var table) || table.ValueKind != JsonValueKind.Number
                     || !table.TryGetInt32(out _table) || _table < 1)
                throw new DocumentToolException("Use a 1-based Word table number.");

            if (operation.TryGetProperty("offset", out var offset) && (offset.ValueKind != JsonValueKind.Number
                || !offset.TryGetInt32(out _offset) || _offset < 0))
                throw new DocumentToolException("Preview offset must be a nonnegative integer.");
            if (operation.TryGetProperty("headerRow", out var header) && (header.ValueKind != JsonValueKind.Number
                || !header.TryGetInt32(out _headerRow) || _headerRow is < 1 or > 1048576))
                throw new DocumentToolException("Use a 1-based headerRow.");
            if (operation.TryGetProperty("source", out var source))
            {
                fields.Clear();
                if (operation.TryGetProperty("values", out _) || source.ValueKind != JsonValueKind.Object
                    || source.EnumerateObject().Any(p => !fields.Add(p.Name) || p.Name is not ("path" or "sheet" or "key" or "value" or "numeric"))
                    || (source.TryGetProperty("numeric", out var numeric) && numeric.ValueKind is not (JsonValueKind.True or JsonValueKind.False)))
                    throw new DocumentToolException("Use either values or source {path,sheet?,key,value,numeric?}.");
                _source = new Source(Field(source, "path"), fields.Contains("sheet") ? Field(source, "sheet") : null,
                    Field(source, "key"), Field(source, "value"), numeric.ValueKind == JsonValueKind.True);
                if (_source.Key.Equals(_source.Value, StringComparison.OrdinalIgnoreCase))
                    throw new DocumentToolException("Specify distinct source columns.");
                _values = new(StringComparer.Ordinal);
                _keys = new(StringComparer.Ordinal);
                _seen = new(StringComparer.Ordinal);
                return;
            }
            if (!operation.TryGetProperty("values", out var map)) return;
            if (map.ValueKind != JsonValueKind.Object)
                throw new DocumentToolException("values must be an object mapping exact keys to literal strings.");
            foreach (var pair in map.EnumerateObject())
            {
                var name = pair.Name.Trim();
                var text = pair.Value.ValueKind == JsonValueKind.String ? pair.Value.GetString()?.Trim() : null;
                if (name.Length is 0 or > 200 || string.IsNullOrEmpty(text) || text.Length > 512
                    || text.Any(char.IsControl) || text.StartsWith('=') || _values.Count >= 200 || !_values.TryAdd(name, text))
                    throw new DocumentToolException("Use up to 200 unique keys and nonempty literal values (max 512 characters).");
            }
        }

        private async Task LoadSourceAsync(DocumentToolService service, Source source, CancellationToken token)
        {
            var file = service._workspace.ResolveExistingFile(source.Path, XlsxOutputExtensions);
            using var payload = await service.LoadDocumentAsync(file.RelativePath, token);
            using var stream = payload.OpenBytes();
            var count = 0;
            var data = ReadComparisonSource(stream, file.RelativePath, source.Sheet, source.Key, source.Value,
                new TableExtractionBudget(), ref count, token, source.Numeric);
            foreach (var (key, rows) in data.Index)
            {
                if (rows.Count != 1)
                {
                    _duplicates.Add(key);
                    continue;
                }
                var text = rows[0].Value;
                if (string.IsNullOrWhiteSpace(text)) continue;
                if (text.Length > 512 || text.Any(char.IsControl) || text.TrimStart().StartsWith('='))
                    throw new DocumentToolException("Use literal single-line source values up to 512 characters.");
                _values.Add(key, text);
            }
        }

        private static string Field(JsonElement op, string field) =>
            op.TryGetProperty(field, out var value) && value.ValueKind == JsonValueKind.String
            && value.GetString()?.Trim() is { Length: > 0 and <= 200 } text
                ? text : throw new DocumentToolException($"fillByKey requires {field}.");

        private static int Column(IEnumerable<(int Index, string Name)> headers, string name)
        {
            var matches = headers.Where(h => h.Name.Trim().Equals(name, StringComparison.OrdinalIgnoreCase)).Take(2).ToList();
            if (matches.Count != 1)
                throw new DocumentToolException("The specified header row must contain each requested column exactly once.");
            return matches[0].Index;
        }

        private string? Visit(int row, string key, string current, bool verify)
        {
            if (key.Length > 200)
                throw new DocumentToolException("A lookup key exceeds 200 characters. Check the key column.");
            key = key.Trim();
            if (verify)
            {
                if (_changes.TryGetValue(row, out var expected))
                {
                    if (expected.Key != key || expected.Text != current)
                        throw new DocumentToolException("Edited row failed verification. No file was published.");
                    _changes.Remove(row);
                }
                return null;
            }
            if (key.Length == 0) return null;
            _seen.Add(key);
            if (current.Length != 0)
            {
                _occupied++;
                return null;
            }
            _keys.Add(key);
            if (!_values.TryGetValue(key, out var text))
            {
                _unmatched++;
                return null;
            }
            if (_changes.Count >= 10000 || !_changes.TryAdd(row, (key, text)))
                throw new DocumentToolException("Duplicate row or more than 10000 changes.");
            return text;
        }

        internal async Task<OfficeEditResult> ApplyAsync(DocumentToolService service, byte[] input, string extension,
            string outputPath, bool preview, CancellationToken token)
        {
            using var memory = new MemoryStream();
            if (!preview && _offset != 0)
                throw new DocumentToolException("offset is only supported when preview=true.");
            memory.Write(input);
            ValidateOpenXmlBudget(memory);
            if (!OpenCodePassiveArtifactValidation.IsPassiveArtifact(memory, extension))
                throw new DocumentToolException("This input is outside the passive Office document subset.");
            memory.Position = 0;
            if (_source is not null) await LoadSourceAsync(service, _source, token);
            Process(memory, verify: false, token);
            if (_source is null && _values.Keys.Any(key => !_seen.Contains(key)))
                throw new DocumentToolException("Unknown lookup key. Preview the actual keys before filling.");
            var filled = _changes.Count;
            if (preview)
                return new OfficeEditResult(true, false, null, JsonSerializer.SerializeToElement(new
                {
                    keys = _keys.Skip(_offset).Take(50), keyCount = _keys.Count, truncated = _keys.Count - _offset > 50,
                    nextOffset = _keys.Count - _offset > 50 ? (int?)(_offset + 50) : null,
                    formulaKeysSkipped = _formulaKeysSkipped,
                    wouldFill = filled, occupied = _occupied, unmatchedRows = _unmatched,
                }));
            if (filled == 0)
                throw new DocumentToolException("No matching empty cells. No file was written.");

            var bytes = memory.ToArray();
            List<string> warnings = [];
            XlsxCalculationSummary? calculation = null;
            if (_sheet is not null) bytes = PrepareEditedWorkbook(bytes, warnings, token, out calculation);
            EnsureOfficeOutputWithinTransferEnvelope(bytes);
            using var check = new MemoryStream(bytes, writable: false);
            ValidateOpenXmlBudget(check);
            Process(check, verify: true, token);
            if (_changes.Count != 0)
                throw new DocumentToolException("Edited rows are missing after reopening the file.");
            var report = JsonSerializer.SerializeToElement(new
            {
                filled, verified = filled, occupied = _occupied, unmatchedRows = _unmatched,
                formulaKeysSkipped = _formulaKeysSkipped,
                duplicateKeys = _keys.Where(_duplicates.Contains).Take(20),
                unmatchedKeys = _keys.Where(k => !_values.ContainsKey(k)).Take(20),
            });
            var result = await service.WriteTemplateOutputAsync(bytes, outputPath, report, token);
            return calculation is not null && result.Artifact is { Valid: true, ReopenedOk: true } artifact
                ? result with { Artifact = artifact with { Calculation = calculation, Warnings = [.. artifact.Warnings, .. warnings] } }
                : result;
        }

        private void Process(Stream stream, bool verify, CancellationToken token)
        {
            if (_sheet is null) FillWord(stream, verify, token);
            else FillExcel(stream, verify, token);
        }

        private void FillExcel(Stream stream, bool verify, CancellationToken token)
        {
            using var book = SpreadsheetDocument.Open(stream, !verify, CreateOpenXmlOpenSettings());
            var workbook = book.WorkbookPart ?? throw new DocumentToolException("Missing workbook.");
            var root = workbook.Workbook ?? throw new DocumentToolException("Missing workbook root.");
            var sheets = root.Sheets?.Elements<S.Sheet>().Where(s => s.Name?.Value == _sheet).ToList();
            if (sheets?.Count != 1 || sheets[0].Id?.Value is not { } id
                || workbook.GetPartById(id) is not WorksheetPart part)
                throw new DocumentToolException("Specify the exact worksheet name.");
            var sheet = part.Worksheet ?? throw new DocumentToolException("Missing worksheet.");
            if (sheet.GetFirstChild<S.SheetProtection>() is not null || root.WorkbookProtection?.HasAttributes == true)
                throw new DocumentToolException("Protected workbooks are not supported for bulk filling.");
            var strings = ReadXlsxSharedStrings(workbook);
            string Text(S.Cell? cell)
            {
                if (cell is null) return "";
                var formulas = 0;
                return cell.CellFormula is null ? GetSafeCellText(cell, strings, ref formulas) : "=";
            }
            var rows = sheet.GetFirstChild<S.SheetData>()?.Elements<S.Row>().ToList();
            if (rows is not { Count: > 0 }) throw new DocumentToolException("Worksheet has no rows.");
            var start = _headerRow == 0 ? 0 : rows.FindIndex(r => r.RowIndex?.Value == _headerRow);
            if (start < 0 || rows.Take(start).Any(r => r.RowIndex?.Value is null or 0 || r.RowIndex.Value >= _headerRow))
                throw new DocumentToolException("Invalid headerRow.");
            var headerIndex = rows[start].RowIndex?.Value ?? 0;
            if (headerIndex is 0 or > 1048576) throw new DocumentToolException("Missing header row number.");
            var headers = new List<(int Index, string Name)>();
            foreach (var cell in rows[start].Elements<S.Cell>())
            {
                var address = ExcelPosition(cell.CellReference?.Value ?? "");
                if (address.Row != headerIndex || (headers.Count > 0 && address.Column <= headers[^1].Index))
                    throw new DocumentToolException("Ambiguous header cell address.");
                headers.Add((address.Column, Text(cell)));
            }
            var key = Column(headers, _key);
            var target = Column(headers, _target);
            var groups = new Queue<(int Top, int Left, int Bottom, int Right)>(
                sheet.Descendants<S.MergeCell>().Select(m => ExcelBounds(m.Reference?.Value ?? ""))
                    .Where(b => b.Bottom >= headerIndex && ((key >= b.Left && key <= b.Right)
                        || (target >= b.Left && target <= b.Right))).OrderBy(b => b.Top));
            var end = (int)headerIndex;
            foreach (var b in groups)
            {
                if (b.Left != key || b.Right != key || b.Top <= end || b.Bottom <= b.Top)
                    throw new DocumentToolException("Only separate vertical key groups may be merged below titles.");
                end = b.Bottom;
            }
            string? inherited = null;
            CheckCalculationRanges(sheet, key, target);
            var formats = workbook.WorkbookStylesPart?.Stylesheet?.CellFormats?.Elements<S.CellFormat>().ToArray() ?? [];
            var plainCustomFormats = PlainAmountFormats(workbook);
            var columnStyles = sheet.Elements<S.Columns>().SelectMany(c => c.Elements<S.Column>())
                .Where(c => c.Min?.Value <= target && c.Max?.Value >= target && c.Style?.Value > 0)
                .Select(c => c.Style!.Value).Distinct().ToArray();
            var letter = XLHelper.GetColumnLetterFromNumber(target);
            var previousRow = (int)headerIndex;
            foreach (var row in rows.Skip(start + 1))
            {
                token.ThrowIfCancellationRequested();
                if (row.RowIndex?.Value is not (>= 1 and <= 1048576))
                    throw new DocumentToolException("Invalid worksheet row number.");
                var index = (int)row.RowIndex.Value;
                if (index <= previousRow) throw new DocumentToolException("Ambiguous row order.");
                if (groups.Count > 0 && groups.Peek().Top < index && groups.Peek().Bottom > previousRow
                    && index != previousRow + 1)
                    throw new DocumentToolException("A merged key spans missing worksheet rows.");
                previousRow = index;
                S.Cell? source = null, dest = null, next = null;
                var previous = 0;
                foreach (var cell in row.Elements<S.Cell>())
                {
                    var position = ExcelPosition(cell.CellReference?.Value ?? "");
                    if (position.Row != index || position.Column <= previous)
                        throw new DocumentToolException("Ambiguous cell order.");
                    previous = position.Column;
                    if (previous == key) source = cell;
                    if (previous == target) dest = cell;
                    if (previous > target) next ??= cell;
                }
                var inGroup = groups.Count > 0 && groups.Peek().Top <= index;
                if (inGroup && source?.CellFormula is not null)
                    throw new DocumentToolException("Cannot propagate a formula key.");
                if (source?.CellFormula is not null)
                {
                    if (!verify) _formulaKeysSkipped++;
                    continue;
                }
                var lookup = _source is not null && source is not null ? ComparisonText(source, strings, true) : Text(source);
                if (inGroup)
                {
                    if (index == groups.Peek().Top) inherited = lookup;
                    else if (lookup.Length > 0 || inherited is null)
                        throw new DocumentToolException("Missing or ambiguous merged key.");
                    else lookup = inherited;
                }
                if (inGroup && index == groups.Peek().Bottom)
                {
                    groups.Dequeue();
                    inherited = null;
                }
                var text = Visit(index, lookup, Text(dest), verify);
                if (text is null) continue;
                if (dest is null)
                {
                    dest = new S.Cell { CellReference = letter + index };
                    if (next is not null) row.InsertBefore(dest, next);
                    else row.InsertBefore(dest, row.GetFirstChild<S.ExtensionList>());
                }
                if (_source?.Numeric == true)
                {
                    if (dest.StyleIndex?.Value is { } style) CheckAmountFormat(style, formats, (uint)index, plainCustomFormats);
                    else
                    {
                        CheckAmountFormat(row.StyleIndex?.Value ?? 0, formats, (uint)index, plainCustomFormats);
                        foreach (var columnStyle in columnStyles) CheckAmountFormat(columnStyle, formats, (uint)index, plainCustomFormats);
                    }
                    dest.InlineString = null;
                    dest.DataType = S.CellValues.Number;
                    dest.CellValue = new S.CellValue(text);
                    continue;
                }
                dest.CellValue = null;
                dest.DataType = S.CellValues.InlineString;
                dest.InlineString = new S.InlineString(new S.Text(text) { Space = SpaceProcessingModeValues.Preserve });
            }
            if (groups.Count > 0)
                throw new DocumentToolException("A merged key extends beyond the available worksheet rows.");
            if (verify)
            {
                CheckStructure(book, token);
                return;
            }
            if (_changes.Count == 0) return;
            sheet.Save();
            root.CalculationProperties ??= new S.CalculationProperties();
            root.CalculationProperties.FullCalculationOnLoad = true;
            root.Save();
        }

        private void FillWord(Stream stream, bool verify, CancellationToken token)
        {
            using var doc = WordprocessingDocument.Open(stream, !verify, CreateOpenXmlOpenSettings());
            var main = doc.MainDocumentPart ?? throw new DocumentToolException("Missing Word document.");
            if (main.DocumentSettingsPart?.Settings?.GetFirstChild<W.DocumentProtection>() is not null)
                throw new DocumentToolException("Cannot bulk edit a protected document.");
            var body = main.Document?.Body ?? throw new DocumentToolException("Missing Word body.");
            var table = WordChildren<W.Table>(body).ElementAtOrDefault(_table - 1)
                ?? throw new DocumentToolException("Word table not found.");
            if (table.Parent != body || table.Descendants<W.SdtElement>().Any())
                throw new DocumentToolException("Cannot fill a table in or containing a content control.");
            var rows = WordChildren<W.TableRow>(table).ToList();
            if (rows.Any(r => r.Parent != table || WordChildren<W.TableCell>(r).Any(c => c.Parent != r)))
                throw new DocumentToolException("Cannot safely identify wrapped rows or cells.");
            if (rows.Count == 0) throw new DocumentToolException("Empty table.");
            if (rows.Any(r => r.TableRowProperties?.ChildElements.Any(p => p is W.GridBefore or W.GridAfter) == true))
                throw new DocumentToolException("Cannot fill Word rows with a shifted column grid.");
            var start = Math.Max(0, _headerRow - 1);
            if (start >= rows.Count) throw new DocumentToolException("Invalid Word headerRow.");
            var headers = rows[start].Elements<W.TableCell>().Select((c, i) => (i, PlainParagraph(c).InnerText)).ToList();
            var key = Column(headers, _key);
            var target = Column(headers, _target);
            string? inherited = null;
            for (var index = start; index < rows.Count; index++)
            {
                token.ThrowIfCancellationRequested();
                var cells = rows[index].Elements<W.TableCell>().ToList();
                if (cells.Count != headers.Count || cells.Any(c => c.TableCellProperties?.ChildElements
                    .Any(p => p is W.GridSpan or W.HorizontalMerge || (p is W.VerticalMerge && (c == cells[target] || index == start))) == true))
                    throw new DocumentToolException("Use a rectangular grid with an unmerged header and destination column.");
                if (index == start) continue;
                var cell = cells[target];
                var lookup = PlainParagraph(cells[key]).InnerText;
                var merge = cells[key].TableCellProperties?.GetFirstChild<W.VerticalMerge>();
                if (merge is null) inherited = null;
                else if (merge.Val?.Value == W.MergedCellValues.Restart) inherited = lookup;
                else if (inherited is null || lookup.Length != 0)
                    throw new DocumentToolException("Missing or ambiguous Word group key.");
                else lookup = inherited;
                var text = Visit(index, lookup, cell.InnerText, verify);
                if (text is null) continue;
                var paragraph = PlainParagraph(cell);
                var run = paragraph.Elements<W.Run>().FirstOrDefault() ?? paragraph.AppendChild(new W.Run())!;
                run.AppendChild(new W.Text(text) { Space = SpaceProcessingModeValues.Preserve });
            }
            if (verify) CheckStructure(doc, token);
            else if (_changes.Count > 0) main.Document!.Save();
        }

        private static W.Paragraph PlainParagraph(W.TableCell cell)
        {
            var paragraphs = cell.Elements<W.Paragraph>().ToList();
            if (paragraphs.Count != 1 || cell.ChildElements.Any(c => c is not (W.TableCellProperties or W.Paragraph))
                || paragraphs[0].ChildElements.Any(c => c is not (W.ParagraphProperties or W.Run))
                || paragraphs[0].Elements<W.Run>().Any(r => r.ChildElements.Any(c => c is not (W.RunProperties or W.Text))))
                throw new DocumentToolException("Cannot safely fill a complex Word cell.");
            return paragraphs[0];
        }

        private static void CheckStructure(OpenXmlPackage document, CancellationToken token)
        {
            var errors = new List<ArtifactValidationError>();
            AddOpenXmlValidationErrors(document, errors, token);
            if (errors.Count != 0)
                throw new DocumentToolException("The edited document failed Open XML validation. No file was written.");
        }
    }
}
