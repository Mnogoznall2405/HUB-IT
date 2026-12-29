using ClosedXML.Excel;
using OfficeAgent.Abstractions;

namespace Hub.AgentTools.Documents;

public sealed partial class DocumentToolService
{
    // Build the expected coordinates before insertion. The verifier must not
    // derive these from the writer's mutable row numbers or named ranges.
    private sealed partial class XlsxTemplateChecks
    {
        private readonly record struct Address(int Sheet, int Row, int Column);
        private readonly record struct Merge(int Sheet, int First, int Last, int Left, int Right);
        private readonly List<(Address At, XLCellValue Value)> _values = [];
        private readonly List<(Address At, int FirstRecord)> _formulas = [];
        private readonly HashSet<Merge> _merges = [];
        private readonly MissingTemplateValueBehavior _missing;

        public XlsxTemplateChecks(
            XLWorkbook book,
            IReadOnlyDictionary<string, IXLCell> named,
            IReadOnlyDictionary<string, string?> scalars,
            IReadOnlyList<(TemplateRepeatingTableInput Table, (int SheetIndex, int RowNumber) Location)> tables,
            MissingTemplateValueBehavior missing,
            CancellationToken token)
        {
            _missing = missing;
            long characters = 0;
            foreach (var sheet in book.Worksheets)
            {
                var index = sheet.Position;
                var bindings = tables.Where(t => t.Location.SheetIndex == index - 1)
                    .ToDictionary(t => t.Location.RowNumber, t => t.Table.Records);
                int Shift(int row) => row + bindings.Where(b => b.Key < row).Sum(b => Math.Max(0, b.Value.Count - 1));

                var assigned = new HashSet<(int Row, int Column)>();
                foreach (var (key, cell) in named)
                {
                    if (cell.Worksheet.Position != index)
                        continue;
                    if (scalars.TryGetValue(key, out var value) || missing == MissingTemplateValueBehavior.Empty)
                    {
                        assigned.Add((cell.Address.RowNumber, cell.Address.ColumnNumber));
                        _values.Add((new(index, Shift(cell.Address.RowNumber), cell.Address.ColumnNumber), value ?? ""));
                    }
                }

                foreach (var range in sheet.MergedRanges)
                {
                    var first = range.RangeAddress.FirstAddress.RowNumber;
                    var last = range.RangeAddress.LastAddress.RowNumber;
                    if (first != last && bindings.Any(b => b.Key >= first && b.Key <= last && b.Value.Count > 1))
                        throw new DocumentToolException("A vertical merge crosses a repeating XLSX row.");
                    int copies = first == last && bindings.TryGetValue(first, out var records) ? Math.Max(1, records.Count) : 1;
                    if (_merges.Count + copies > MaxOpenXmlElements)
                        throw new DocumentToolException("Too many merged ranges in the expanded template.");
                    var start = Shift(first);
                    var end = Shift(last);
                    for (var n = 0; n < copies; n++)
                        _merges.Add(new(index, start + n, end + n,
                            range.RangeAddress.FirstAddress.ColumnNumber, range.RangeAddress.LastAddress.ColumnNumber));
                }

                foreach (var cell in sheet.CellsUsed().Where(cell => cell.HasFormula))
                {
                    token.ThrowIfCancellationRequested();
                    var row = cell.Address.RowNumber;
                    if (!bindings.ContainsKey(row) && !assigned.Contains((row, cell.Address.ColumnNumber)))
                        _formulas.Add((new(index, Shift(row), cell.Address.ColumnNumber), 0));
                }

                foreach (var (row, entries) in bindings)
                {
                    var source = sheet.Row(row).CellsUsed().ToArray();
                    var start = Shift(row);
                    if ((long)source.Length * Math.Max(1, entries.Count) + _values.Count + _formulas.Count > MaxOpenXmlElements)
                        throw new DocumentToolException("Repeating XLSX rows exceed the workbook budget.");
                    for (var n = 0; n < Math.Max(1, entries.Count); n++)
                    {
                        token.ThrowIfCancellationRequested();
                        var fields = entries.Count == 0 ? null : entries[n].Fields.ToDictionary(f => f.Name, f => f.Value);
                        foreach (var cell in source)
                        {
                            var at = new Address(index, start + n, cell.Address.ColumnNumber);
                            if (cell.HasFormula)
                                _formulas.Add((at, start));
                            else if (cell.DataType == XLDataType.Text)
                            {
                                var text = XlsxPlaceholderPattern.Replace(cell.GetText(), match =>
                                    fields is null ? "" : fields.GetValueOrDefault(match.Groups["name"].Value,
                                        missing == MissingTemplateValueBehavior.Empty ? "" : match.Value));
                                characters += text.Length;
                                if (text.Length > 32_767 || characters > MaxOpenXmlTextCharacters)
                                    throw new DocumentToolException("Expanded XLSX text exceeds the workbook budget.");
                                _values.Add((at, text));
                            }
                            else
                                _values.Add((at, cell.Value));
                        }
                    }
                }
            }
        }

        public bool Verify(XLWorkbook rendered, byte[] bytes, CancellationToken token)
        {
            using var stream = new MemoryStream(bytes, writable: false);
            ValidateOpenXmlBudget(stream);
            using var output = new XLWorkbook(stream);
            if (output.Worksheets.Count != rendered.Worksheets.Count)
                throw new DocumentToolException("XLSX template lost a worksheet.");

            var complete = true;
            foreach (var sheet in output.Worksheets)
            {
                token.ThrowIfCancellationRequested();
                if (sheet.Name != rendered.Worksheet(sheet.Position).Name)
                    throw new DocumentToolException("XLSX template worksheet order changed.");
                foreach (var range in sheet.MergedRanges.Select(range => range.RangeAddress))
                    if (!_merges.Remove(new(sheet.Position, range.FirstAddress.RowNumber, range.LastAddress.RowNumber,
                        range.FirstAddress.ColumnNumber, range.LastAddress.ColumnNumber)))
                        throw new DocumentToolException("Unexpected merge in XLSX template output.");
                foreach (var cell in sheet.CellsUsed())
                {
                    token.ThrowIfCancellationRequested();
                    if (!cell.HasFormula && cell.DataType == XLDataType.Text && XlsxPlaceholderPattern.IsMatch(cell.GetText()))
                    {
                        if (_missing == MissingTemplateValueBehavior.Fail)
                            throw new DocumentToolException("Unresolved XLSX template field. Inspect the remaining rows.");
                        complete = false;
                    }
                }
            }

            if (_merges.Count != 0)
                throw new DocumentToolException("XLSX template lost a merged range.");

            foreach (var (at, expected) in _values)
            {
                token.ThrowIfCancellationRequested();
                var cell = output.Worksheet(at.Sheet).Cell(at.Row, at.Column);
                if (cell.HasFormula || !(expected.IsText
                    ? (cell.IsEmpty() || cell.DataType == XLDataType.Text) && SameText(cell.GetString(), expected.GetText())
                    : expected.Equals(cell.Value)))
                    throw Failed(at);
            }

            foreach (var (at, firstRecord) in _formulas)
            {
                token.ThrowIfCancellationRequested();
                var sheet = output.Worksheet(at.Sheet);
                var cell = sheet.Cell(at.Row, at.Column);
                var written = rendered.Worksheet(at.Sheet).Cell(at.Row, at.Column);
                if (_results.GetValueOrDefault(at) is { } number)
                {
                    if (!cell.CachedValue.IsNumber || cell.CachedValue.GetNumber() != number)
                        throw Failed(at);
                }
                else
                {
                    if (!cell.CachedValue.IsBlank) throw Failed(at);
                    complete = false;
                }
                if (!cell.HasFormula || cell.FormulaA1 != written.FormulaA1 ||
                    (firstRecord > 0 && firstRecord != at.Row && cell.FormulaR1C1 != sheet.Cell(firstRecord, at.Column).FormulaR1C1))
                    throw Failed(at);
            }
            return complete && (_values.Count > 0 || _formulas.Any(f => f.FirstRecord > 0));
        }

        private static DocumentToolException Failed(Address at) =>
            new($"XLSX template verification failed on sheet {at.Sheet} R{at.Row}C{at.Column}. No file was published.");
    }
}
