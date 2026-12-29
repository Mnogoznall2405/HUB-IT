using System.Text;
using DocumentFormat.OpenXml;
using DocumentFormat.OpenXml.Packaging;
using OfficeAgent.Abstractions;
using W = DocumentFormat.OpenXml.Wordprocessing;

namespace Hub.AgentTools.Documents;

public sealed partial class DocumentToolService
{
    internal enum WordBinding { Bookmarks, Contract, Controls }

    // Derive the expected content from the untouched template, independently of
    // the writer. Compare locations and values, including the surrounding text.
    // A word or a number found elsewhere in the package proves nothing.
    internal static bool VerifyWordTemplate(
        byte[] template, byte[] output, WordBinding kind, TemplateBinding binding, CancellationToken token)
    {
        EnsureOfficeOutputWithinTransferEnvelope(output);
        using var sourceStream = new MemoryStream(template, writable: false);
        using var resultStream = new MemoryStream(output, writable: false);
        ValidateOpenXmlBudget(sourceStream);
        ValidateOpenXmlBudget(resultStream);
        using var source = WordprocessingDocument.Open(sourceStream, false, CreateOpenXmlOpenSettings());
        using var result = WordprocessingDocument.Open(resultStream, false, CreateOpenXmlOpenSettings());
        if (kind == WordBinding.Contract)
        {
            var errors = new List<ArtifactValidationError>();
            AddOpenXmlValidationErrors(result, errors, token);
            if (errors.Count != 0) throw new DocumentToolException("Contract failed Open XML validation.");
        }
        var expected = new WordTemplateReader(kind, binding, token);
        var actual = new WordTemplateReader(kind, null, token);
        using var pieces = actual.Read(result).GetEnumerator();
        var position = 0;
        foreach (var piece in expected.Read(source))
        {
            position++;
            if (!pieces.MoveNext() || piece.Kind != pieces.Current.Kind || !SameText(piece.Value, pieces.Current.Value))
                throw new DocumentToolException($"Word template content mismatch at {piece.Kind} {position}. No file was written.");
        }
        if (pieces.MoveNext())
            throw new DocumentToolException("Unexpected additional content in Word template output. No file was written.");
        return expected.Complete;
    }

    private sealed class WordTemplateReader(WordBinding kind, TemplateBinding? binding, CancellationToken token)
    {
        private readonly HashSet<string> _used = new(StringComparer.Ordinal);
        private readonly HashSet<(string Path, int Row)> _expanded = [];
        private int _table;
        private long _characters;
        public bool Complete { get; private set; } =
            binding is { RejectUnknownValues: true, MissingValueBehavior: not MissingTemplateValueBehavior.Ignore };

        // Logical boundaries matter. Run boundaries can differ when a marker
        // spans several runs or OfficeAgent rebuilds a content control.
        internal IEnumerable<(string Kind, string Value)> Read(WordprocessingDocument document)
        {
            foreach (var story in Stories(document))
            {
                yield return ("part", story.OpenXmlPart!.Uri.OriginalString);
                foreach (var piece in ReadElement(story, null)) yield return piece;
            }
            if (binding is null) yield break;
            if (_expanded.Count != binding.RepeatingTables.Count)
                throw new DocumentToolException("Word template table or row could not be verified.");
            CheckUsed(binding.Values, _used);
            if (_used.Count == 0 && _expanded.Count == 0 && binding.MissingValueBehavior != MissingTemplateValueBehavior.Empty)
                Complete = false;
        }

        private static IEnumerable<OpenXmlPartRootElement> Stories(WordprocessingDocument doc)
        {
            foreach (var part in ContractStories(doc)) yield return part;
            if (doc.MainDocumentPart!.FootnotesPart?.Footnotes is { } notes) yield return notes;
            if (doc.MainDocumentPart.EndnotesPart?.Endnotes is { } endnotes) yield return endnotes;
        }

        private sealed record Row(IReadOnlyDictionary<string, string?> Values)
        {
            public HashSet<string> Used { get; } = new(StringComparer.Ordinal);
        }

        private void CheckUsed(IReadOnlyDictionary<string, string?> map, HashSet<string> used)
        {
            if (used.Count == map.Count) return;
            if (binding!.RejectUnknownValues)
                throw new DocumentToolException("Word template includes an unmatched input field.");
            Complete = false;
        }

        private string Resolve(string name, string fallback, Row? row = null)
        {
            if (binding is null) return fallback;
            if (!(row?.Values ?? binding.Values).TryGetValue(name, out var value))
            {
                if (binding.MissingValueBehavior == MissingTemplateValueBehavior.Empty) return "";
                if (binding.MissingValueBehavior != MissingTemplateValueBehavior.Ignore)
                    throw new DocumentToolException("Missing a required Word template value.");
                Complete = false;
                return fallback;
            }
            (row?.Used ?? _used).Add(name);
            _characters += value?.Length ?? 0;
            if (_characters > MaxOpenXmlTextCharacters)
                throw new DocumentToolException("Word template text exceeds the document budget.");
            return value ?? "";
        }

        private static bool HiddenOrTracked(OpenXmlElement element) =>
            element is W.Vanish or W.WebHidden or W.DeletedText or W.InsertedRun or W.DeletedRun;

        private static string FieldText(OpenXmlElement field)
        {
            if (field.Descendants().Any(n => HiddenOrTracked(n) || n is W.FieldCode or W.FieldChar or W.SimpleField))
                throw new DocumentToolException("Cannot verify a hidden, dynamic or tracked Word value.");
            return field.InnerText;
        }

        private string ExpectedText(string literal, Row? row)
        {
            if (binding is null || kind == WordBinding.Bookmarks || !literal.Contains("{{")) return literal;
            return ContractField.Replace(literal, match => Resolve(match.Groups[1].Value, match.Value, row));
        }

        private IEnumerable<(string Kind, string Value)> ReadElement(OpenXmlElement element, Row? row)
        {
            token.ThrowIfCancellationRequested();
            if (element is W.SdtElement control)
            {
                if (control.Descendants<W.SdtElement>().Any() || control.Descendants<W.Table>().Any() ||
                    control.Descendants<W.DataBinding>().Any())
                    throw new DocumentToolException("Nested or data-bound Word fields cannot be verified.");
                var properties = control.GetFirstChild<W.SdtProperties>();
                var tag = properties?.GetFirstChild<W.Tag>()?.Val?.Value ?? properties?.GetFirstChild<W.SdtAlias>()?.Val?.Value;
                yield return ("control", tag ?? "");
                yield return ("value", string.IsNullOrEmpty(tag) ? control.InnerText : Resolve(tag, FieldText(control), row));
                yield break;
            }

            if (element is W.Paragraph paragraph)
            {
                yield return ("paragraph", "");
                var text = new StringBuilder();
                var skipBookmarkRun = false;
                foreach (var child in paragraph.ChildElements)
                {
                    if (skipBookmarkRun)
                    {
                        skipBookmarkRun = false;
                        continue;
                    }
                    if (child is W.SdtElement)
                    {
                        yield return ("text", ExpectedText(text.ToString(), row));
                        text.Clear();
                        foreach (var piece in ReadElement(child, row)) yield return piece;
                    }
                    else if (kind == WordBinding.Bookmarks && child is W.BookmarkStart mark &&
                             mark.Name?.Value is { } name && name != "_GoBack")
                    {
                        yield return ("text", text.ToString());
                        text.Clear();
                        var run = mark.NextSibling() as W.Run;
                        if ((run?.NextSibling() ?? mark.NextSibling()) is not W.BookmarkEnd end || end.Id?.Value != mark.Id?.Value)
                            throw new DocumentToolException("Word bookmark boundaries changed.");
                        yield return ("bookmark", name);
                        skipBookmarkRun = run is not null;
                        yield return ("value", Resolve(name, run is null ? "" : FieldText(run)));
                    }
                    else if (HiddenOrTracked(child) || child.Descendants().Any(HiddenOrTracked))
                    {
                        // An existing hidden span must stay in the same position. It
                        // cannot stand in for visible text or a filled table cell.
                        yield return ("text", ExpectedText(text.ToString(), row));
                        text.Clear();
                        if (binding is not null && ContractField.IsMatch(child.InnerText))
                            throw new DocumentToolException("Cannot fill a hidden or tracked Word marker.");
                        yield return ("hidden-or-tracked", child.InnerText);
                    }
                    else text.Append(child.InnerText);
                }
                yield return ("text", ExpectedText(text.ToString(), row));
                yield break;
            }

            var table = element is W.Table ? $"table#{_table++}" : null;
            var index = 0;
            var structural = element is W.Table or W.TableRow or W.TableCell;
            if (structural) yield return (element.LocalName, "");
            foreach (var child in element.ChildElements)
            {
                if (table is not null && child is W.TableRow && binding is not null)
                {
                    var current = index++;
                    var repeat = binding.RepeatingTables.FirstOrDefault(b => b.TablePath == table && b.TemplateRowIndex == current);
                    if (repeat is not null)
                    {
                        if (row is not null || child.Descendants<W.Table>().Any())
                            throw new DocumentToolException("Nested repeating Word tables cannot be verified.");
                        _expanded.Add((table, current));
                        foreach (var record in repeat.Records)
                        {
                            var fields = new Row(record);
                            foreach (var piece in ReadElement(child, fields)) yield return piece;
                            CheckUsed(record, fields.Used);
                        }
                        continue;
                    }
                }
                foreach (var piece in ReadElement(child, row)) yield return piece;
            }
            if (structural) yield return ("/" + element.LocalName, "");
        }
    }
}
