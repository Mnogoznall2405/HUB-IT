using System.Text.RegularExpressions;
using DocumentFormat.OpenXml;
using DocumentFormat.OpenXml.Packaging;
using OfficeAgent.Abstractions;
using W = DocumentFormat.OpenXml.Wordprocessing;

namespace Hub.AgentTools.Documents;

public sealed partial class DocumentToolService
{
    // Word normally adds PAGE/NUMPAGES in the footer. Only accept self-contained
    // page fields in these untouched parts. A merge field must still block binding.
    private static bool HasOnlyPageFields(OpenXmlElement? root)
    {
        if (root is null) return true;
        static bool PageCode(string? code) => code is { Length: <= 128 } &&
            Regex.IsMatch(code, @"\A\s*(?:PAGE|NUMPAGES)(?:\s+\\\*\s+MERGEFORMAT)?\s*\z",
                RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

        var inField = false;
        var hasCode = false;
        var separated = false;
        foreach (var node in root.Descendants())
        {
            if (node is W.SimpleField simple && (inField || !PageCode(simple.Instruction?.Value)))
                return false;
            if (node is W.FieldCode code)
            {
                if (!inField || hasCode || !PageCode(code.Text)) return false;
                hasCode = true;
            }
            if (node is not W.FieldChar marker) continue;
            var kind = marker.FieldCharType?.Value;
            if (kind == W.FieldCharValues.Begin && !inField)
            {
                inField = true;
                hasCode = separated = false;
            }
            else if (kind == W.FieldCharValues.Separate && inField && hasCode && !separated)
                separated = true;
            else if (kind == W.FieldCharValues.End && inField && hasCode)
                inField = false;
            else return false;
        }
        return !inField;
    }

    // A separate, conservative path for plain text bookmarks. Never flatten fields,
    // nested ranges, content controls, images, hyperlinks or revision markup.
    private static Dictionary<string, W.BookmarkStart> TextBookmarks(WordprocessingDocument doc)
    {
        var found = new Dictionary<string, W.BookmarkStart>(StringComparer.Ordinal);
        var main = doc.MainDocumentPart;
        if (main?.Document?.Body is not { } body) return found;
        var starts = body.Descendants<W.BookmarkStart>().Take(201).ToList();
        if (starts.Count is 0 or > 200 || body.Descendants<W.BookmarkEnd>().Count() != starts.Count)
            return found;
        static bool OtherFields(OpenXmlElement? root, bool allowPageFields = false) => root is not null &&
            (root.Descendants<W.SdtElement>().Any() || root.InnerText.Contains("{{", StringComparison.Ordinal)
             || (allowPageFields ? !HasOnlyPageFields(root) : root.Descendants().Any(n => n is W.FieldChar or W.FieldCode or W.SimpleField)));
        static bool OtherStory(OpenXmlElement? root, bool allowPageFields = false) => OtherFields(root, allowPageFields)
            || root?.Descendants<W.BookmarkStart>().Any() == true;
        if (OtherFields(body) || main.HeaderParts.Any(p => OtherStory(p.Header, allowPageFields: true))
            || main.FooterParts.Any(p => OtherStory(p.Footer, allowPageFields: true))
            || OtherStory(main.FootnotesPart?.Footnotes) || OtherStory(main.EndnotesPart?.Endnotes)
            || main.DocumentSettingsPart?.Settings?.Elements<W.DocumentProtection>().Any() == true)
            return found;

        var names = starts.ToLookup(x => x.Name?.Value, StringComparer.OrdinalIgnoreCase);
        var ids = starts.ToLookup(x => x.Id?.Value);
        var ends = body.Descendants<W.BookmarkEnd>().ToLookup(x => x.Id?.Value);
        foreach (var start in starts)
        {
            var name = start.Name?.Value;
            var id = start.Id?.Value;
            if (string.IsNullOrWhiteSpace(name) || name.Length > 120 || string.IsNullOrEmpty(id)
                || names[name].Count() != 1 || ids[id].Count() != 1 || ends[id].Count() != 1
                || start.Parent is not W.Paragraph p || p.Parent is not (W.Body or W.TableCell)
                || start.ColumnFirst is not null || start.ColumnLast is not null) return [];
            var next = start.NextSibling();
            // The empty cursor bookmark is maintained by Word and is never writable.
            if (name == "_GoBack" && next == ends[id].First()) continue;
            if (name.StartsWith('_')) return [];
            if (next is W.Run run && run.ChildElements.All(x => x is W.Text or W.RunProperties))
            {
                if (run.Descendants<W.Vanish>().Any() || run.Descendants<W.WebHidden>().Any()) return [];
                next = run.NextSibling();
            }
            if (next != ends[id].First()) return [];
            found.Add(name, start);
        }
        return found;
    }

    private static string[] ListTextBookmarks(byte[] input)
    {
        using var stream = new MemoryStream(input, writable: false);
        ValidateOpenXmlBudget(stream);
        using var doc = WordprocessingDocument.Open(stream, false, CreateOpenXmlOpenSettings());
        return TextBookmarks(doc).Keys.ToArray();
    }

    private static byte[]? BindTextBookmarks(byte[] input, IReadOnlyDictionary<string, string?> values,
        MissingTemplateValueBehavior missing, bool rejectUnknown, out List<string> filled)
    {
        filled = [];
        using var stream = new MemoryStream();
        stream.Write(input);
        stream.Position = 0;
        ValidateOpenXmlBudget(stream);
        using (var doc = WordprocessingDocument.Open(stream, true, CreateOpenXmlOpenSettings()))
        {
            var fields = TextBookmarks(doc);
            if (fields.Count == 0)
            {
                // Leave native OfficeAgent forms alone, but never claim to have filled an
                // unsupported (e.g. nested, protected, hidden or mixed) bookmark.
                if (doc.MainDocumentPart?.Document?.Body?.Descendants<W.BookmarkStart>()
                    .Any(b => b.Name?.Value is { } name && values.ContainsKey(name)) == true)
                    throw new DocumentToolException("Cannot fill a complex or mixed Word bookmark.");
                return null;
            }
            if (rejectUnknown && values.Keys.Any(name => !fields.ContainsKey(name)))
                throw new DocumentToolException("Unknown text bookmark.");
            foreach (var (name, start) in fields)
            {
                if (!values.TryGetValue(name, out var value))
                {
                    if (missing == MissingTemplateValueBehavior.Ignore) continue;
                    if (missing != MissingTemplateValueBehavior.Empty)
                        throw new DocumentToolException("Missing text bookmark value.");
                }
                value ??= string.Empty;
                if (value.IndexOfAny(['\r', '\n', '\t']) >= 0)
                    throw new DocumentToolException("A text bookmark requires one line of text.");
                filled.Add(name);
                var run = start.NextSibling() as W.Run ?? start.InsertAfterSelf(new W.Run());
                run.RemoveAllChildren<W.Text>();
                run.Append(new W.Text(value) { Space = SpaceProcessingModeValues.Preserve });
            }
            doc.MainDocumentPart!.Document!.Save();
        }
        return stream.ToArray();
    }
}
