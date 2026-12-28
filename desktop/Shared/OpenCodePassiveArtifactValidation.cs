using System.Buffers.Binary;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Text;
using System.Text.RegularExpressions;
using System.Xml;
using MimeKit;
using UglyToad.PdfPig;
using UglyToad.PdfPig.Core;
using UglyToad.PdfPig.Tokens;

namespace Hub.Shared.DocumentValidation;

/// <summary>
/// Independent bounded passive-content checks for documents crossing from the sandboxed
/// document worker into the user's Desktop profile. Validation is intentionally more
/// conservative than Office/PDF/MIME format validity: unsupported active or embedded
/// content is not exported.
/// </summary>
internal static class OpenCodePassiveArtifactValidation
{
    private const int MaxZipEntries = 1024;
    private const int MaxCentralDirectoryBytes = 512 * 1024;
    private const long MaxExpandedOfficeBytes = 64L * 1024 * 1024;
    private const long MaxOfficePartBytes = 32L * 1024 * 1024;
    private const int MaxXmlCharacters = 20 * 1024 * 1024;
    private const int MaxMimeEntities = 128;
    private const int MaxMimeDepth = 8;
    private const long MaxDecodedMimeBytes = 32L * 1024 * 1024;
    private const int MaxTextCharacters = 8 * 1024 * 1024;
    private const int MaxPdfPages = 500;
    private const int MaxPdfIndirectObjects = 4096;

    private static readonly HashSet<string> OfficeExtensions = new(StringComparer.Ordinal)
    {
        ".docx", ".xlsx", ".pptx",
    };

    private static readonly HashSet<string> ForbiddenPdfNames = new(StringComparer.Ordinal)
    {
        "JavaScript", "JS", "OpenAction", "AA", "Launch",
        "EmbeddedFiles", "EmbeddedFile", "EF", "FileAttachment", "AF", "Collection",
        "GoToR", "GoToE", "SubmitForm", "ImportData", "RichMedia", "Sound", "Movie",
        "Rendition", "XFA", "Named", "AcroForm", "Encrypt", "A", "URI", "GoTo", "Hide",
        "ResetForm", "SetOCGState", "Trans", "GoTo3DView",
        "3D", "3DD", "3DI", "3DV", "3DA", "3DC", "Screen", "Video",
    };

    private static readonly Regex FormulaFunctionPattern = new(
        @"\b[A-Za-z_][A-Za-z0-9_.]*\s*\(",
        RegexOptions.Compiled | RegexOptions.CultureInvariant);

    private static readonly HashSet<string> SafeFormulaFunctions = new(StringComparer.Ordinal)
    {
        "ABS", "AND", "AVERAGE", "AVERAGEIF", "AVERAGEIFS", "CONCAT", "CONCATENATE", "COUNT", "COUNTA",
        "COUNTIF", "COUNTIFS", "DATE", "DAY", "EOMONTH", "IF", "IFERROR", "IFS", "INDEX", "ISBLANK",
        "LEFT", "LEN", "MATCH", "MAX", "MEDIAN", "MID", "MIN", "MONTH", "NOT", "NOW", "OR", "RIGHT", "ROUND",
        "ROUNDDOWN", "ROUNDUP", "SUBTOTAL", "SUM", "SUMIF", "SUMIFS", "TEXT", "TODAY", "VLOOKUP", "XLOOKUP",
        "XOR", "YEAR",
    };

    private static readonly HashSet<string> SafeWordFields = new(StringComparer.Ordinal)
    {
        "AUTHOR", "COMPANY", "CREATEDATE", "DATE", "NUMPAGES", "PAGE", "PAGEREF", "REF", "SAVEDATE",
        "SECTIONPAGES", "SEQ", "SUBJECT", "TIME", "TITLE", "TOC",
    };

    internal static bool IsPassiveArtifact(Stream file, string extension) => extension switch
    {
        ".docx" or ".xlsx" or ".pptx" => IsPassiveOfficePackage(file, extension),
        ".pdf" => IsPassivePdf(file),
        ".eml" => IsPassiveEmail(file),
        ".txt" or ".csv" or ".tsv" => IsPassiveText(file, extension),
        _ => false,
    };

    private static bool IsPassiveOfficePackage(Stream file, string expectedExtension)
    {
        try
        {
            if (!HasBoundedCentralDirectory(file))
                return false;

            file.Position = 0;
            using var archive = new ZipArchive(file, ZipArchiveMode.Read, leaveOpen: true);
            if (archive.Entries.Count is < 3 or > MaxZipEntries)
                return false;

            var names = new HashSet<string>(StringComparer.Ordinal);
            long totalLength = 0;
            foreach (var entry in archive.Entries)
            {
                totalLength += entry.Length;
                if (entry.Length < 0 || entry.Length > MaxOfficePartBytes || totalLength > MaxExpandedOfficeBytes
                    || !names.Add(entry.FullName) || !IsValidOfficePartName(entry.FullName)
                    || IsForbiddenOfficePartName(entry.FullName)
                    || entry.CompressedLength > 1024 && entry.Length / Math.Max(1, entry.CompressedLength) > 100)
                    return false;
            }

            if (!names.Contains("[Content_Types].xml") || !names.Contains("_rels/.rels")
                || !TryReadContentTypes(archive, out var contentTypes))
                return false;

            foreach (var entry in archive.Entries)
            {
                if (!TryGetOfficeContentType(entry.FullName, contentTypes, out var contentType)
                    || IsForbiddenOfficeContentType(contentType)
                    || !ValidateOfficeBinaryOrXml(entry, contentType))
                    return false;
            }

            return expectedExtension switch
            {
                ".docx" => names.Contains("word/document.xml"),
                ".xlsx" => names.Contains("xl/workbook.xml"),
                ".pptx" => names.Contains("ppt/presentation.xml"),
                _ => false,
            };
        }
        catch (Exception exception) when (exception is InvalidDataException or IOException or XmlException or UnauthorizedAccessException)
        {
            return false;
        }
    }

    private static bool HasBoundedCentralDirectory(Stream file)
    {
        if (file.Length < 22)
            return false;

        var scanLength = (int)Math.Min(file.Length, 22 + 65535);
        var tail = new byte[scanLength];
        file.Position = file.Length - scanLength;
        file.ReadExactly(tail);
        for (var index = scanLength - 22; index >= 0; index--)
        {
            if (BinaryPrimitives.ReadUInt32LittleEndian(tail.AsSpan(index, 4)) != 0x06054b50)
                continue;

            var record = tail.AsSpan(index, 22);
            var disk = BinaryPrimitives.ReadUInt16LittleEndian(record[4..]);
            var centralDisk = BinaryPrimitives.ReadUInt16LittleEndian(record[6..]);
            var diskEntries = BinaryPrimitives.ReadUInt16LittleEndian(record[8..]);
            var entries = BinaryPrimitives.ReadUInt16LittleEndian(record[10..]);
            var centralSize = BinaryPrimitives.ReadUInt32LittleEndian(record[12..]);
            var centralOffset = BinaryPrimitives.ReadUInt32LittleEndian(record[16..]);
            var commentLength = BinaryPrimitives.ReadUInt16LittleEndian(record[20..]);
            var endOffset = file.Length - scanLength + index;
            if (disk == 0 && centralDisk == 0 && diskEntries == entries && entries is >= 3 and <= MaxZipEntries
                && centralSize <= MaxCentralDirectoryBytes
                && centralOffset < endOffset && (long)centralOffset + centralSize == endOffset
                && endOffset + 22L + commentLength == file.Length)
                return true;
        }

        return false;
    }

    private static bool IsValidOfficePartName(string name)
    {
        if (name.Length is 0 or > 240 || name.EndsWith('/') || name.Contains('\\') || name.Contains("//")
            || name.StartsWith('/') || name.Split('/').Any(segment => segment.Length is 0 or > 120 || segment is "." or "..")
            || name.Any(ch => ch < 0x20 || ch is ':' or '*' or '?' or '"' or '<' or '>' or '|'))
            return false;
        return name == "[Content_Types].xml" || name == "_rels/.rels" || !name.StartsWith('_');
    }

    private static bool IsForbiddenOfficePartName(string name)
    {
        var normalized = name.Replace('\\', '/');
        return normalized.EndsWith(".bin", StringComparison.OrdinalIgnoreCase)
            || normalized.EndsWith(".odttf", StringComparison.OrdinalIgnoreCase)
            || normalized.Contains("/embeddings/", StringComparison.OrdinalIgnoreCase)
            || normalized.Contains("/externalLinks/", StringComparison.OrdinalIgnoreCase)
            || normalized.Contains("/activeX/", StringComparison.OrdinalIgnoreCase)
            || normalized.Contains("/ctrlProps/", StringComparison.OrdinalIgnoreCase)
            || normalized.Contains("/webextensions/", StringComparison.OrdinalIgnoreCase)
            || normalized.Contains("vbaProject", StringComparison.OrdinalIgnoreCase)
            || normalized.Contains("printerSettings", StringComparison.OrdinalIgnoreCase)
            || normalized.Equals("xl/connections.xml", StringComparison.OrdinalIgnoreCase);
    }

    private static bool IsForbiddenOfficeContentType(string contentType) =>
        contentType.Contains("macro", StringComparison.OrdinalIgnoreCase)
        || contentType.Contains("oleObject", StringComparison.OrdinalIgnoreCase)
        || contentType.Contains("activeX", StringComparison.OrdinalIgnoreCase)
        || contentType.Contains("vba", StringComparison.OrdinalIgnoreCase)
        || contentType.Contains("embeddedPackage", StringComparison.OrdinalIgnoreCase)
        || contentType.Equals("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", StringComparison.OrdinalIgnoreCase)
        || contentType.Equals("application/vnd.openxmlformats-officedocument.wordprocessingml.document", StringComparison.OrdinalIgnoreCase)
        || contentType.Equals("application/vnd.openxmlformats-officedocument.presentationml.presentation", StringComparison.OrdinalIgnoreCase);

    private static bool TryReadContentTypes(ZipArchive archive, out Dictionary<string, string> contentTypes)
    {
        contentTypes = new Dictionary<string, string>(StringComparer.Ordinal);
        var defaults = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var entry = archive.GetEntry("[Content_Types].xml");
        if (entry is null)
            return false;

        using var stream = entry.Open();
        using var reader = CreateXmlReader(stream);
        while (reader.Read())
        {
            if (reader.NodeType != XmlNodeType.Element)
                continue;
            if (reader.LocalName == "Default")
            {
                var extension = reader.GetAttribute("Extension");
                var contentType = reader.GetAttribute("ContentType");
                if (string.IsNullOrEmpty(extension) || string.IsNullOrEmpty(contentType) || IsForbiddenOfficeContentType(contentType))
                    return false;
                defaults["." + extension] = contentType;
            }
            else if (reader.LocalName == "Override")
            {
                var partName = reader.GetAttribute("PartName");
                var contentType = reader.GetAttribute("ContentType");
                if (string.IsNullOrEmpty(partName) || !partName.StartsWith('/') || string.IsNullOrEmpty(contentType)
                    || IsForbiddenOfficeContentType(contentType))
                    return false;
                contentTypes[partName[1..]] = contentType;
            }
        }

        contentTypes[""] = string.Empty;
        foreach (var pair in defaults)
            contentTypes["default:" + pair.Key] = pair.Value;
        return true;
    }

    private static bool TryGetOfficeContentType(string name, Dictionary<string, string> contentTypes, out string contentType)
    {
        if (contentTypes.TryGetValue(name, out contentType!))
            return true;
        var extension = Path.GetExtension(name);
        return contentTypes.TryGetValue("default:" + extension, out contentType!);
    }

    private static bool ValidateOfficeBinaryOrXml(ZipArchiveEntry entry, string contentType)
    {
        if (contentType.StartsWith("image/", StringComparison.OrdinalIgnoreCase))
        {
            if (contentType is not ("image/png" or "image/jpeg"))
                return false;
            using var imageStream = entry.Open();
            Span<byte> magic = stackalloc byte[8];
            var read = 0;
            while (read < magic.Length)
            {
                var chunk = imageStream.Read(magic[read..]);
                if (chunk <= 0)
                    break;
                read += chunk;
            }

            return contentType == "image/png"
                ? read >= 8 && magic[..8].SequenceEqual(new byte[] { 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a })
                : read >= 3 && magic[0] == 0xff && magic[1] == 0xd8 && magic[2] == 0xff;
        }

        var looksXml = entry.FullName.EndsWith(".xml", StringComparison.OrdinalIgnoreCase)
            || entry.FullName.EndsWith(".rels", StringComparison.OrdinalIgnoreCase)
            || contentType.EndsWith("+xml", StringComparison.OrdinalIgnoreCase)
            || contentType.StartsWith("application/vnd.openxmlformats", StringComparison.OrdinalIgnoreCase)
            || contentType is "application/xml" or "text/xml";
        if (!looksXml)
            return false;

        using var xmlStream = entry.Open();
        return ScanOfficeXmlPart(xmlStream, entry.FullName);
    }

    private static bool ScanOfficeXmlPart(Stream stream, string partName)
    {
        using var reader = CreateXmlReader(stream);
        var relationshipsPart = partName.EndsWith(".rels", StringComparison.OrdinalIgnoreCase);
        while (reader.Read())
        {
            if (reader.NodeType != XmlNodeType.Element)
                continue;

            if (relationshipsPart && reader.LocalName == "Relationship" && !IsPassiveRelationship(reader, partName))
                return false;

            if (reader.LocalName is "altChunk" or "OLEObject" or "object" or "control" or "movie" or "sound" or "extLst")
                return false;

            if (reader.LocalName == "fldSimple")
            {
                var instruction = reader.GetAttribute("instr") ?? reader.GetAttribute("instr", "http://schemas.openxmlformats.org/wordprocessingml/2006/main");
                if (!IsPassiveWordField(instruction))
                    return false;
            }
            else if (reader.LocalName == "instrText")
            {
                if (!IsPassiveWordField(reader.ReadElementContentAsString()))
                    return false;
            }
            else if (reader.LocalName is "f" or "formula" or "formula1" or "formula2" or "definedName")
            {
                if (!IsPassiveFormula(reader.ReadElementContentAsString()))
                    return false;
            }
        }

        return true;
    }

    private static XmlReader CreateXmlReader(Stream stream) => XmlReader.Create(stream, new XmlReaderSettings
    {
        DtdProcessing = DtdProcessing.Prohibit,
        MaxCharactersInDocument = MaxXmlCharacters,
        XmlResolver = null,
    });

    private static bool IsPassiveRelationship(XmlReader reader, string relationshipsPart)
    {
        var target = reader.GetAttribute("Target");
        var type = reader.GetAttribute("Type") ?? string.Empty;
        var mode = reader.GetAttribute("TargetMode");
        if (string.IsNullOrEmpty(target) || target.Contains('\\') || target.Contains('#')
            || type.Contains("oleObject", StringComparison.OrdinalIgnoreCase)
            || type.Contains("externalLink", StringComparison.OrdinalIgnoreCase)
            || type.Contains("control", StringComparison.OrdinalIgnoreCase)
            || type.Contains("vbaProject", StringComparison.OrdinalIgnoreCase)
            || type.Contains("video", StringComparison.OrdinalIgnoreCase)
            || type.Contains("audio", StringComparison.OrdinalIgnoreCase)
            || type.Contains("media", StringComparison.OrdinalIgnoreCase))
            return false;

        if (mode is not (null or "Internal"))
            return false;

        if (target.Contains(':') || target.StartsWith("//", StringComparison.Ordinal))
            return false;
        return TryResolveOfficeTarget(relationshipsPart, target, out _);
    }

    private static bool TryResolveOfficeTarget(string relationshipsPart, string target, out string resolved)
    {
        resolved = string.Empty;
        var sourceDirectory = string.Empty;
        if (!relationshipsPart.Equals("_rels/.rels", StringComparison.Ordinal))
        {
            var relsMarker = relationshipsPart.LastIndexOf("/_rels/", StringComparison.Ordinal);
            if (relsMarker < 0 || !relationshipsPart.EndsWith(".rels", StringComparison.Ordinal))
                return false;
            sourceDirectory = relationshipsPart[..relsMarker];
        }

        var combined = target.StartsWith('/')
            ? target[1..]
            : string.IsNullOrEmpty(sourceDirectory) ? target : sourceDirectory + "/" + target;
        var segments = new List<string>();
        foreach (var segment in combined.Split('/', StringSplitOptions.RemoveEmptyEntries))
        {
            if (segment == ".")
                continue;
            if (segment == "..")
            {
                if (segments.Count == 0)
                    return false;
                segments.RemoveAt(segments.Count - 1);
                continue;
            }

            if (segment.Contains(':') || segment.Contains('\\'))
                return false;
            segments.Add(segment);
        }

        if (segments.Count == 0)
            return false;
        resolved = string.Join('/', segments);
        return true;
    }

    private static bool IsPassiveWordField(string? instruction)
    {
        if (string.IsNullOrWhiteSpace(instruction) || instruction.Length > 512)
            return false;
        var first = instruction.Trim().Split(new[] { ' ', '\t', '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries).FirstOrDefault();
        return first is not null && SafeWordFields.Contains(first.TrimStart('\\').ToUpperInvariant());
    }

    private static bool IsPassiveFormula(string? formula)
    {
        if (string.IsNullOrWhiteSpace(formula))
            return true;
        if (formula.Length > 4096)
            return false;
        var upper = formula.ToUpperInvariant();
        if (upper.Contains('[') || upper.Contains(']') || upper.Contains("\\\\") || upper.Contains("HTTP")
            || upper.Contains("FILE:") || upper.Contains("WEBSERVICE") || upper.Contains("HYPERLINK")
            || upper.Contains("INDIRECT") || upper.Contains("RTD") || upper.Contains("DDE")
            || upper.Contains("CALL") || upper.Contains("EXEC") || upper.Contains("REGISTER.ID")
            || upper.Contains("INFO(") || upper.Contains("CELL("))
            return false;

        foreach (Match match in FormulaFunctionPattern.Matches(upper))
        {
            var name = match.Value.TrimEnd(' ', '\t', '(');
            if (!SafeFormulaFunctions.Contains(name))
                return false;
        }

        return true;
    }

    private static bool IsPassivePdf(Stream file)
    {
        try
        {
            var filterProvider = new BoundedPdfFilterProvider();
            using var document = PdfDocument.Open(file, new ParsingOptions
            {
                UseLenientParsing = false,
                FilterProvider = filterProvider,
            });
            if (document.IsEncrypted)
                return false;

            var seen = new HashSet<IndirectReference>();
            if (!ScanPdfToken(document, document.Structure.Catalog.CatalogDictionary, seen, 0))
                return false;
            var pages = 0;
            foreach (var page in document.GetPages())
            {
                if (++pages > MaxPdfPages || !ScanPdfToken(document, page.Dictionary, seen, 0))
                    return false;
            }
            return true;
        }
        catch (Exception exception) when (exception is IOException or InvalidDataException or InvalidOperationException or ArgumentException or IndexOutOfRangeException or NotSupportedException)
        {
            return false;
        }
    }

    private static bool ScanPdfToken(PdfDocument document, IToken? token, HashSet<IndirectReference> seen, int depth)
    {
        if (token is null)
            return true;
        if (depth > 32)
            return false;

        switch (token)
        {
            case IndirectReferenceToken reference:
                if (!seen.Add(reference.Data))
                    return true;
                if (seen.Count > MaxPdfIndirectObjects)
                    return false;
                var resolved = document.Structure.GetObject(reference.Data);
                return ScanPdfToken(document, resolved?.Data, seen, depth + 1);
            case NameToken name when ForbiddenPdfNames.Contains(name.Data):
                return false;
            case DictionaryToken dictionary:
                foreach (var entry in dictionary.Data)
                {
                    if (ForbiddenPdfNames.Contains(entry.Key) || !ScanPdfToken(document, entry.Value, seen, depth + 1))
                        return false;
                }
                return true;
            case ArrayToken array:
                foreach (var item in array.Data)
                {
                    if (!ScanPdfToken(document, item, seen, depth + 1))
                        return false;
                }
                return true;
            case StreamToken streamToken:
                return ScanPdfToken(document, streamToken.StreamDictionary, seen, depth + 1);
            default:
                return true;
        }
    }

    private static bool IsPassiveEmail(Stream file)
    {
        try
        {
            var message = MimeMessage.Load(file);
            if (message.Headers.Count > 200)
                return false;

            if (message.Body is null)
                return false;
            var state = new MimeScanState();
            return ScanMimeEntity(message.Body, state, 0)
                && state.Entities is > 0 and <= MaxMimeEntities
                && state.DecodedBytes <= MaxDecodedMimeBytes;
        }
        catch (Exception exception) when (exception is IOException or FormatException or InvalidOperationException or ArgumentException)
        {
            return false;
        }
    }

    private sealed class MimeScanState
    {
        internal int Entities;
        internal long DecodedBytes;
    }

    private static bool ScanMimeEntity(MimeEntity entity, MimeScanState state, int depth)
    {
        if (++state.Entities > MaxMimeEntities || depth > MaxMimeDepth)
            return false;

        switch (entity)
        {
            case Multipart multipart:
                foreach (var child in multipart)
                {
                    if (!ScanMimeEntity(child, state, depth + 1))
                        return false;
                }
                return true;
            case MessagePart:
                return false;
            case TextPart textPart when !IsAttachment(textPart):
                if (textPart.ContentType.MimeType is not ("text/plain" or "text/html"))
                    return false;
                var text = textPart.Text ?? string.Empty;
                state.DecodedBytes += Encoding.UTF8.GetByteCount(text);
                return state.DecodedBytes <= MaxDecodedMimeBytes
                    && text.Length <= MaxTextCharacters
                    && (textPart.ContentType.MimeType != "text/html" || IsPassiveEmailHtml(text));
            case MimePart part when IsAttachment(part):
                return ValidateMimeAttachment(part, state);
            default:
                return false;
        }
    }

    private static bool IsAttachment(MimePart part) =>
        part.IsAttachment || string.Equals(part.ContentDisposition?.Disposition, ContentDisposition.Attachment, StringComparison.OrdinalIgnoreCase);

    private static bool ValidateMimeAttachment(MimePart part, MimeScanState state)
    {
        var extension = Path.GetExtension(part.FileName ?? string.Empty).ToLowerInvariant();
        if (extension is not (".docx" or ".xlsx" or ".pptx" or ".pdf" or ".txt" or ".csv" or ".tsv"))
            return false;

        if (part.Content is null)
            return false;
        using var memory = new MemoryStream();
        part.Content.DecodeTo(memory);
        state.DecodedBytes += memory.Length;
        if (memory.Length is 0 or > 8 * 1024 * 1024 || state.DecodedBytes > MaxDecodedMimeBytes)
            return false;
        memory.Position = 0;
        return IsPassiveArtifact(memory, extension);
    }

    internal static bool IsPassiveEmailHtml(string html)
    {
        var compact = Regex.Replace(html, @"[\u0000-\u0020]+", string.Empty, RegexOptions.CultureInvariant);
        return !(Regex.IsMatch(html, @"</?\s*(script|iframe|object|embed|form|meta|link|base|svg|img|image|imagedata|style|video|audio)\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)
            || Regex.IsMatch(html, @"[\s/""']on[a-z0-9_-]+\s*=", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)
            || Regex.IsMatch(html, @"[\s/""'](?:src|srcset|background|poster|formaction|style)\s*=", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)
            || Regex.IsMatch(compact, @"(?:javascript|vbscript|data)\s*:", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)
            || Regex.IsMatch(html, @"url\s*\(|expression\s*\(|&#|&[A-Za-z][A-Za-z0-9]+;", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant));
    }

    private static bool IsPassiveText(Stream file, string extension)
    {
        try
        {
            if (file.Length is 0 or > 8 * 1024 * 1024)
                return false;
            using var memory = new MemoryStream();
            file.CopyTo(memory);
            var bytes = memory.ToArray();
            var text = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true).GetString(bytes);
            if (text.Length > MaxTextCharacters || text.Any(ch => char.IsControl(ch) && ch is not ('\r' or '\n' or '\t')))
                return false;
            return extension == ".txt" || !HasCsvFormulaInjection(text, extension == ".csv" ? ',' : '\t');
        }
        catch (Exception exception) when (exception is IOException or DecoderFallbackException or ArgumentException)
        {
            return false;
        }
    }

    internal static bool HasCsvFormulaInjection(string text, char delimiter)
    {
        var atCellStart = true;
        var inQuotes = false;
        var firstContent = '\0';
        for (var index = 0; index < text.Length; index++)
        {
            var ch = text[index];
            if (ch == '\r' || ch == '\n')
            {
                atCellStart = true;
                inQuotes = false;
                firstContent = '\0';
                continue;
            }

            if (ch == delimiter && !inQuotes)
            {
                atCellStart = true;
                firstContent = '\0';
                continue;
            }

            if (ch == '"')
            {
                if (inQuotes && index + 1 < text.Length && text[index + 1] == '"')
                {
                    index++;
                    continue;
                }
                inQuotes = !inQuotes;
                continue;
            }

            if (!atCellStart || firstContent != '\0')
                continue;
            if (IsTransparentCsvCellPrefix(text, index, out var prefixLength))
            {
                index += prefixLength - 1;
                continue;
            }
            firstContent = ch;
            if (IsSpreadsheetFormulaTrigger(firstContent))
                return true;
            atCellStart = false;
        }

        return false;
    }

    private static bool IsTransparentCsvCellPrefix(string text, int index, out int prefixLength)
    {
        prefixLength = 1;
        var character = text[index];
        if (char.IsWhiteSpace(character))
            return true;

        if (char.IsHighSurrogate(character) && index + 1 < text.Length && char.IsLowSurrogate(text[index + 1]))
        {
            prefixLength = 2;
            return char.GetUnicodeCategory(text, index) == UnicodeCategory.Format;
        }

        // UTF-8 BOM is decoded as U+FEFF and is consumed as encoding metadata by
        // spreadsheet clients at file start. Other Unicode format characters are
        // zero-width or bidi/invisible marks; none of them may make a following
        // formula trigger look like benign cell content to this scanner.
        return char.GetUnicodeCategory(character) == UnicodeCategory.Format;
    }

    private static bool IsSpreadsheetFormulaTrigger(char character) =>
        character is '=' or '+' or '-' or '@'
            // Full-width variants are locale/application dependent, but are treated
            // conservatively as triggers at this security boundary.
            or '\uFF1D' or '\uFF0B' or '\uFF0D' or '\uFF20';
}
