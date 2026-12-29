using System.Text;
using System.Text.RegularExpressions;
using DocumentFormat.OpenXml;
using DocumentFormat.OpenXml.Packaging;
using OfficeAgent.Abstractions;
using W = DocumentFormat.OpenXml.Wordprocessing;

namespace Hub.AgentTools.Documents;

public sealed partial class DocumentToolService
{
    private static readonly Regex ContractField = new(@"\{\{([\p{L}_][\p{L}\p{N}_.-]{0,119})\}\}",
        RegexOptions.CultureInvariant, TimeSpan.FromSeconds(1));

    private static IEnumerable<OpenXmlPartRootElement> ContractStories(WordprocessingDocument doc)
    {
        var main = doc.MainDocumentPart ?? throw new DocumentToolException("Missing main document.");
        yield return main.Document!;
        foreach (var part in main.HeaderParts.OrderBy(p => p.Uri.OriginalString, StringComparer.Ordinal))
            yield return part.Header!;
        foreach (var part in main.FooterParts.OrderBy(p => p.Uri.OriginalString, StringComparer.Ordinal))
            yield return part.Footer!;
    }

    // Ordinary scalar templates only. Keep tagged controls and repeating records on OfficeAgent.
    private static string[] ContractNames(WordprocessingDocument doc)
    {
        var roots = ContractStories(doc).ToList();
        if (roots.Any(root => root.Descendants<W.SdtElement>().Any())) return [];
        var names = new HashSet<string>(StringComparer.Ordinal);
        var count = 0;
        foreach (var root in roots)
        {
            foreach (var p in root.Descendants<W.Paragraph>())
            {
                var text = p.InnerText;
                if (!text.Contains("{{") && !text.Contains("}}")) continue;
                if (p.Parent is not (W.Body or W.TableCell or W.Header or W.Footer)
                    || p.ChildElements.Any(c => c is not (W.ParagraphProperties or W.Run or W.BookmarkStart or W.BookmarkEnd))
                    || p.Elements<W.Run>().Any(r => r.ChildElements.Any(c => c is not (W.RunProperties or W.Text))
                        || r.Descendants().Any(n => n is W.Vanish or W.WebHidden)))
                    throw new DocumentToolException("A contract marker must be in ordinary paragraph text.");
                if (text.Contains("{{{") || text.Contains("}}}"))
                    throw new DocumentToolException("Use double braces around contract fields.");
                var rest = ContractField.Replace(text, match =>
                {
                    names.Add(match.Groups[1].Value);
                    if (++count > 2000 || names.Count > 200)
                        throw new DocumentToolException("Too many contract fields.");
                    return "";
                });
                if (rest.Contains("{{") || rest.Contains("}}"))
                    throw new DocumentToolException("Unsupported or incomplete contract marker. Use {{FieldName}}.");
            }
        }
        if (names.Count == 0) return [];
        var main = doc.MainDocumentPart!;
        static bool HasUserBookmark(OpenXmlElement root)
        {
            var marks = root.Descendants<W.BookmarkStart>().ToList();
            return marks.Count != root.Descendants<W.BookmarkEnd>().Count()
                || marks.Any(m => m.Name?.Value != "_GoBack" || m.Id?.Value is not { } id
                    || m.NextSibling() is not W.BookmarkEnd end || end.Id?.Value != id);
        }
        if (main.DocumentSettingsPart?.Settings?.GetFirstChild<W.DocumentProtection>() is not null
            || roots.Any(root => !HasOnlyPageFields(root) || HasUserBookmark(root))
            || main.FootnotesPart?.Footnotes?.InnerText.Contains("{{") == true
            || main.EndnotesPart?.Endnotes?.InnerText.Contains("{{") == true)
            throw new DocumentToolException("Cannot fill protected or mixed Word contract fields.");
        return names.ToArray();
    }

    private static string[] ListContractFields(byte[] input)
    {
        using var stream = new MemoryStream(input, writable: false);
        ValidateOpenXmlBudget(stream);
        using var doc = WordprocessingDocument.Open(stream, false, CreateOpenXmlOpenSettings());
        // Unsupported markers must not prevent discovery of native template slots.
        try { return ContractNames(doc); }
        catch (DocumentToolException) { return []; }
    }

    // Copy unchanged spans back into their own text nodes. Insert the supplied literal
    // in the first span of each marker even when Word splits a field over several runs.
    private static int ReplaceContractText(W.Paragraph paragraph, string text, IReadOnlyDictionary<string, string> values,
        ref int characters)
    {
        var matches = ContractField.Matches(text).Cast<Match>().Where(m => values.ContainsKey(m.Groups[1].Value)).ToArray();
        if (matches.Length == 0) return 0;
        foreach (var match in matches)
            if ((characters += values[match.Groups[1].Value].Length) > 1_000_000)
                throw new DocumentToolException("Contract replacement limit exceeded.");
        var start = 0;
        var index = 0;
        foreach (var node in paragraph.Descendants<W.Text>())
        {
            var end = start + node.Text.Length;
            var cursor = start;
            var result = new StringBuilder();
            while (index < matches.Length && matches[index].Index < end)
            {
                var match = matches[index];
                if (match.Index >= start)
                {
                    result.Append(text, cursor, match.Index - cursor);
                    result.Append(values[match.Groups[1].Value]);
                }
                cursor = Math.Min(end, match.Index + match.Length);
                if (match.Index + match.Length > end) break;
                index++;
            }
            result.Append(text, cursor, end - cursor);
            if (node.Text != result.ToString())
            {
                node.Text = result.ToString();
                node.Space = SpaceProcessingModeValues.Preserve;
            }
            start = end;
        }
        return matches.Length;
    }

    private static byte[]? BindContract(byte[] input, IReadOnlyDictionary<string, string?> supplied,
        MissingTemplateValueBehavior missing, bool rejectUnknown, CancellationToken token, out int replaced)
    {
        replaced = 0;
        using var stream = new MemoryStream();
        stream.Write(input);
        ValidateOpenXmlBudget(stream);
        using (var doc = WordprocessingDocument.Open(stream, true, CreateOpenXmlOpenSettings()))
        {
            var names = ContractNames(doc);
            if (names.Length == 0) return null;
            if (rejectUnknown && supplied.Keys.Except(names, StringComparer.Ordinal).Any())
                throw new DocumentToolException("Unknown contract field.");
            var values = new Dictionary<string, string>(StringComparer.Ordinal);
            foreach (var name in names)
            {
                if (!supplied.TryGetValue(name, out var value))
                {
                    if (missing == MissingTemplateValueBehavior.Ignore) continue;
                    if (missing != MissingTemplateValueBehavior.Empty)
                        throw new DocumentToolException($"Missing contract field: {name}.");
                }
                value ??= "";
                if (value.Any(char.IsControl) || value.Contains("{{") || value.Contains("}}")
                    || (missing == MissingTemplateValueBehavior.Fail && string.IsNullOrWhiteSpace(value)))
                    throw new DocumentToolException("Provide a single literal value per contract field.");
                values.Add(name, value);
            }
            var characters = 0;
            foreach (var root in ContractStories(doc))
            {
                foreach (var p in root.Descendants<W.Paragraph>())
                {
                    token.ThrowIfCancellationRequested();
                    var text = p.InnerText;
                    if (!text.Contains("{{")) continue;
                    replaced += ReplaceContractText(p, text, values, ref characters);
                }
                root.Save();
            }
        }
        if (replaced == 0) throw new DocumentToolException("No contract fields were filled.");
        // WriteWordAsync reopens this package and validates every story before publication.
        return stream.ToArray();
    }
}
