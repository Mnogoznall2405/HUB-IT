using System.Text;
using Hub.AgentTools.Workspace;

namespace Hub.AgentTools.Documents;

public sealed partial class DocumentToolService
{
    private static readonly IReadOnlySet<string> TextOutputExtensions = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { ".txt" };
    private static readonly IReadOnlySet<string> CsvOutputExtensions = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { ".csv", ".tsv" };

    public Task<CreateArtifactResult> ConvertDocumentAsync(
        string path,
        string outputPath,
        string conversion,
        string? sheet = null,
        IReadOnlyList<int>? numericColumns = null,
        CancellationToken cancellationToken = default,
        XlsxComparisonInput? comparison = null,
        XlsxAnalysisInput? analysis = null,
        string? csvDelimiter = null,
        string? decimalSeparator = null)
    {
        var kind = conversion.Trim().ToLowerInvariant().Replace('_', '-');
        if (csvDelimiter is not null && kind != "csv-to-xlsx")
            throw new DocumentToolException("csvDelimiter is only valid with csv-to-xlsx.");
        if (decimalSeparator is not null &&
            (kind is not ("csv-to-xlsx" or "tsv-to-xlsx") || numericColumns is not { Count: > 0 } || decimalSeparator is not ("." or ",")))
            throw new DocumentToolException("decimalSeparator must be a dot or comma and requires numericColumns for CSV/TSV to XLSX conversion.");
        if (string.Equals(conversion.Trim(), "xlsx-analyze", StringComparison.OrdinalIgnoreCase))
        {
            if (analysis is null || comparison is not null || numericColumns is not null)
                throw new DocumentToolException("xlsx-analyze requires analysis and does not accept comparison or numericColumns.");
            return RunExclusiveAsync(() => AnalyzeXlsxCoreAsync(path, outputPath, sheet, analysis, cancellationToken), cancellationToken);
        }
        if (analysis is not null) throw new DocumentToolException("analysis is only valid with xlsx-analyze.");
        if (string.Equals(conversion.Trim(), "xlsx-compare", StringComparison.OrdinalIgnoreCase))
        {
            if (comparison is null || numericColumns is not null)
                throw new DocumentToolException("xlsx-compare requires comparison and does not accept numericColumns.");
            return RunExclusiveAsync(() => CompareXlsxCoreAsync(path, outputPath, sheet, comparison, cancellationToken), cancellationToken);
        }
        if (comparison is not null) throw new DocumentToolException("comparison is only valid with xlsx-compare.");
        return RunExclusiveAsync(() => ConvertDocumentCoreAsync(path, outputPath, kind, sheet, numericColumns, csvDelimiter, decimalSeparator, cancellationToken), cancellationToken);
    }

    private async Task<CreateArtifactResult> ConvertDocumentCoreAsync(
        string path,
        string outputPath,
        string kind,
        string? sheet,
        IReadOnlyList<int>? numericColumns,
        string? csvDelimiter,
        string? decimalSeparator,
        CancellationToken cancellationToken)
    {
        return kind switch
        {
            "txt-to-docx" => await ConvertTextToDocxAsync(path, outputPath, markdown: false, cancellationToken),
            "markdown-to-docx" or "md-to-docx" => await ConvertTextToDocxAsync(path, outputPath, markdown: true, cancellationToken),
            "markdown-to-pdf" or "md-to-pdf" => await ConvertMarkdownToPdfAsync(path, outputPath, cancellationToken),
            "csv-to-xlsx" => await ConvertDelimitedToXlsxAsync(path, outputPath, CsvSeparator(csvDelimiter), sheet, numericColumns, decimalSeparator ?? (csvDelimiter is null ? null : "."), cancellationToken),
            "tsv-to-xlsx" => await ConvertDelimitedToXlsxAsync(path, outputPath, '\t', sheet, numericColumns, decimalSeparator, cancellationToken),
            "xlsx-to-csv" => await ConvertXlsxToDelimitedAsync(path, outputPath, ',', sheet, cancellationToken),
            "xlsx-to-tsv" => await ConvertXlsxToDelimitedAsync(path, outputPath, '\t', sheet, cancellationToken),
            "docx-to-txt" or "pptx-to-txt" or "pdf-to-txt" => await ConvertDocumentToTextAsync(path, outputPath, kind[..^7], cancellationToken),
            "docx-to-pdf" or "pptx-to-pdf" or "xlsx-to-pdf" => await ConvertOfficeToTextFlowPdfAsync(path, outputPath, kind[..^7], cancellationToken),
            _ => throw new DocumentToolException("Unsupported conversion. Supported: txt-to-docx, markdown-to-docx, markdown-to-pdf, csv-to-xlsx, tsv-to-xlsx, xlsx-to-csv, xlsx-to-tsv, docx/pptx/pdf-to-txt, docx/pptx/xlsx-to-pdf, xlsx-compare, xlsx-analyze."),
        };
    }

    private async Task<CreateArtifactResult> ConvertTextToDocxAsync(string path, string outputPath, bool markdown, CancellationToken cancellationToken)
    {
        using var payload = await LoadDocumentAsync(path, cancellationToken);
        string[] expected = markdown ? [".md", ".markdown"] : [".txt"];
        if (!expected.Contains(payload.Extension, StringComparer.OrdinalIgnoreCase))
        {
            throw new DocumentToolException(markdown ? "markdown conversion expects a .md or .markdown input." : "txt-to-docx expects a .txt input.");
        }

        string text;
        bool inputTruncated;
        using (var stream = payload.OpenBytes())
        {
            (text, inputTruncated) = DecodeText(stream, MaxGeneratedTextCharacters, cancellationToken);
        }

        var parsed = markdown ? ParseMarkdown(text) : new ParsedTextDocument(TitleFromPath(outputPath), SplitParagraphs(text), []);
        var rows = parsed.Tables.Select(table => new DocumentTableInput(table)).ToArray();
        var bytes = BuildDocx(parsed.Title, parsed.Paragraphs, rows);
        var output = await _workspace.WriteNewFileAsync(outputPath, DocxOutputExtensions, bytes, cancellationToken);
        var result = await ValidateCreatedArtifactAsync(output.RelativePath, cancellationToken);
        if (inputTruncated)
        {
            result = WithAdditionalWarning(result, $"conversion_input_truncated: input text was limited to {MaxGeneratedTextCharacters} characters.");
        }

        return markdown ? WithAdditionalWarning(result, "markdown conversion is structural but limited: headings and lists are flattened to editable text, inline formatting and embedded HTML are not preserved.") : result;
    }

    private async Task<CreateArtifactResult> ConvertMarkdownToPdfAsync(string path, string outputPath, CancellationToken cancellationToken)
    {
        using var payload = await LoadDocumentAsync(path, cancellationToken);
        if (payload.Extension is not (".md" or ".markdown"))
        {
            throw new DocumentToolException("markdown-to-pdf expects a .md or .markdown input.");
        }

        string text;
        bool inputTruncated;
        using (var stream = payload.OpenBytes())
        {
            (text, inputTruncated) = DecodeText(stream, MaxGeneratedTextCharacters, cancellationToken);
        }

        var parsed = ParseMarkdown(text);
        var result = await CreatePdfCoreAsync(outputPath, parsed.Title, parsed.Paragraphs, parsed.Tables.Select(rows => new DocumentTableInput(rows)).ToArray(), watermarkText: null, addPageNumbers: true, cancellationToken);
        if (inputTruncated)
        {
            result = WithAdditionalWarning(result, $"conversion_input_truncated: input markdown was limited to {MaxGeneratedTextCharacters} characters.");
        }

        return WithAdditionalWarning(result, "markdown-to-pdf is a bounded text/table layout conversion, not a full Markdown or HTML renderer; inline formatting is flattened.");
    }

    private async Task<CreateArtifactResult> ConvertDelimitedToXlsxAsync(
        string path,
        string outputPath,
        char? separator,
        string? sheet,
        IReadOnlyList<int>? numericColumns,
        string? decimalSeparator,
        CancellationToken cancellationToken)
    {
        using var payload = await LoadDocumentAsync(path, cancellationToken);
        var expected = separator == '\t' ? ".tsv" : ".csv";
        if (!payload.Extension.Equals(expected, StringComparison.OrdinalIgnoreCase))
        {
            throw new DocumentToolException($"{expected[1..]}-to-xlsx expects a {expected} input.");
        }

        DocumentTableResult table;
        using (var stream = payload.OpenBytes())
        {
            table = ExtractDelimitedTable(stream, separator, MaxGeneratedRows, new TableExtractionBudget(), cancellationToken);
        }

        if (table.Rows.Count == 0)
        {
            throw new DocumentToolException("Delimited input contains no rows.");
        }

        var rows = ValidateSpreadsheetRows(table.Rows);
        var numbers = ValidateNumericColumns(numericColumns);
        if (decimalSeparator is not null && numbers.Count > 0)
        {
            var width = rows[0].Count;
            if (table.Truncated || numbers.Any(column => column > width) || rows.Any(row => row.Count != width))
                throw new DocumentToolException("Numeric import requires a complete rectangular table with every selected column. Check the delimiter and quote amounts containing it.");
        }

        var bytes = BuildXlsx(ValidateSheetName(string.IsNullOrWhiteSpace(sheet) ? "Sheet1" : sheet), rows, numbers, hasHeader: true, decimalSeparator);
        var output = await _workspace.WriteNewFileAsync(outputPath, XlsxOutputExtensions, bytes, cancellationToken);
        var result = await ValidateCreatedArtifactAsync(output.RelativePath, cancellationToken);
        if (table.Truncated)
        {
            result = WithAdditionalWarning(result, $"conversion_input_truncated: delimited input was limited to {MaxGeneratedRows} rows or the bounded table extraction budget.");
        }

        return numericColumns is null || numericColumns.Count == 0
            ? WithAdditionalWarning(result, "delimited values were preserved as text; pass numericColumns explicitly for strict invariant numeric conversion.")
            : result;
    }

    private async Task<CreateArtifactResult> ConvertXlsxToDelimitedAsync(string path, string outputPath, char separator, string? sheet, CancellationToken cancellationToken)
    {
        var tables = await ExtractTablesCoreAsync(path, sheet, MaxGeneratedRows, cancellationToken);
        if (!tables.Format.Equals("xlsx", StringComparison.OrdinalIgnoreCase))
        {
            throw new DocumentToolException("xlsx delimited conversion expects an XLSX input.");
        }

        var table = tables.Tables.FirstOrDefault() ?? throw new DocumentToolException("XLSX input contains no non-empty rows.");
        var text = BuildDelimitedText(table.Rows, separator);
        var output = await _workspace.WriteNewFileAsync(outputPath, CsvOutputExtensions, StrictUtf8.GetBytes(text), cancellationToken);
        var result = await ValidateCreatedArtifactAsync(output.RelativePath, cancellationToken);
        var warnings = tables.Warnings.Concat(["xlsx conversion exports visible/cached cell values from one worksheet; formulas, styles, charts, multiple sheets and formatting are not preserved."]).ToArray();
        if (table.Truncated)
        {
            warnings = warnings.Concat([$"conversion_input_truncated: XLSX extraction was limited to {MaxGeneratedRows} rows or the bounded table extraction budget."]).ToArray();
        }

        return result with { Warnings = result.Warnings.Concat(warnings).Distinct().ToArray() };
    }

    private async Task<CreateArtifactResult> ConvertDocumentToTextAsync(string path, string outputPath, string inputKind, CancellationToken cancellationToken)
    {
        var read = await ReadDocumentCoreAsync(path, MaxChars, cancellationToken);
        if (!read.Format.Equals(inputKind, StringComparison.OrdinalIgnoreCase))
        {
            throw new DocumentToolException($"{inputKind}-to-txt expects a {inputKind} input.");
        }

        var output = await _workspace.WriteNewFileAsync(outputPath, TextOutputExtensions, StrictUtf8.GetBytes(read.Text), cancellationToken);
        var result = await ValidateCreatedArtifactAsync(output.RelativePath, cancellationToken);
        if (read.Truncated)
        {
            result = WithAdditionalWarning(result, "conversion_input_truncated: source extraction reached the bounded character or structural scan limit.");
        }

        foreach (var warning in read.Warnings)
        {
            result = WithAdditionalWarning(result, warning);
        }

        return WithAdditionalWarning(result, "text conversion preserves extracted textual content only; layout, images, styles and document structure are not represented.");
    }

    private async Task<CreateArtifactResult> ConvertOfficeToTextFlowPdfAsync(string path, string outputPath, string inputKind, CancellationToken cancellationToken)
    {
        var read = await ReadDocumentCoreAsync(path, MaxGeneratedTextCharacters, cancellationToken);
        if (!read.Format.Equals(inputKind, StringComparison.OrdinalIgnoreCase))
        {
            throw new DocumentToolException($"{inputKind}-to-pdf expects a {inputKind} input.");
        }

        var paragraphs = SplitParagraphs(read.Text);
        if (paragraphs.Count == 0)
        {
            paragraphs = [string.Empty];
        }

        var result = await CreatePdfCoreAsync(outputPath, TitleFromPath(outputPath), paragraphs, tables: null, watermarkText: null, addPageNumbers: true, cancellationToken);
        if (read.Truncated)
        {
            result = WithAdditionalWarning(result, "conversion_input_truncated: source extraction reached the bounded character or structural scan limit.");
        }

        foreach (var warning in read.Warnings)
        {
            result = WithAdditionalWarning(result, warning);
        }

        return WithAdditionalWarning(result, "office-to-pdf is an explicitly lossy text-flow conversion, not a high-fidelity Office renderer; layout, images, charts, formulas, styles and complex formatting are not preserved.");
    }

    private static string BuildDelimitedText(IReadOnlyList<IReadOnlyList<string>> rows, char separator)
    {
        var builder = new StringBuilder();
        foreach (var row in rows)
        {
            for (var index = 0; index < row.Count; index++)
            {
                if (index > 0)
                {
                    builder.Append(separator);
                }

                var value = row[index];
                if (value.Contains(separator) || value.Contains('"') || value.Contains('\r') || value.Contains('\n'))
                {
                    builder.Append('"').Append(value.Replace("\"", "\"\"")).Append('"');
                }
                else
                {
                    builder.Append(value);
                }
            }

            builder.Append("\r\n");
        }

        return builder.ToString();
    }

    private static IReadOnlyList<string> SplitParagraphs(string text)
    {
        return text.Replace("\r\n", "\n").Replace('\r', '\n')
            .Split('\n', StringSplitOptions.None)
            .Select(line => line.TrimEnd())
            .Where((line, index) => line.Length > 0 || index > 0)
            .Take(MaxGeneratedParagraphs)
            .ToArray();
    }

    private static ParsedTextDocument ParseMarkdown(string markdown)
    {
        var paragraphs = new List<string>();
        var tables = new List<IReadOnlyList<IReadOnlyList<string>>>();
        string? title = null;
        var lines = markdown.Replace("\r\n", "\n").Replace('\r', '\n').Split('\n');
        for (var index = 0; index < lines.Length && paragraphs.Count < MaxGeneratedParagraphs; index++)
        {
            var line = lines[index].TrimEnd();
            if (string.IsNullOrWhiteSpace(line) || IsMarkdownTableSeparator(line))
            {
                continue;
            }

            if (line.StartsWith('#'))
            {
                var heading = line.TrimStart('#').Trim();
                if (heading.Length > 0)
                {
                    title ??= heading;
                    paragraphs.Add(heading);
                }
                continue;
            }

            if (line.StartsWith("|", StringComparison.Ordinal) && line.EndsWith('|') && line.Length > 1)
            {
                var rows = new List<IReadOnlyList<string>>();
                while (index < lines.Length && lines[index].Trim().StartsWith('|') && lines[index].TrimEnd().EndsWith('|'))
                {
                    if (!IsMarkdownTableSeparator(lines[index]))
                    {
                        rows.Add(lines[index].Trim().Trim('|').Split('|').Select(cell => cell.Trim()).ToArray());
                    }
                    index++;
                }
                index--;
                if (rows.Count > 0)
                {
                    tables.Add(rows);
                }
                continue;
            }

            if (line.StartsWith("- ") || line.StartsWith("* ") || line.StartsWith("+ "))
            {
                paragraphs.Add("• " + line[2..].Trim());
                continue;
            }

            paragraphs.Add(StripSimpleMarkdown(line.Trim()));
        }

        return new ParsedTextDocument(title ?? "Markdown document", paragraphs, tables);
    }

    private static bool IsMarkdownTableSeparator(string line)
    {
        var trimmed = line.Trim().Trim('|').Replace("-", string.Empty).Replace(":", string.Empty).Replace("|", string.Empty).Trim();
        return line.Contains('-') && trimmed.Length == 0;
    }

    private static string StripSimpleMarkdown(string value)
    {
        return value.Replace("**", string.Empty).Replace("__", string.Empty).Replace("`", string.Empty).Replace("[", string.Empty).Replace("](", " (").Replace(")", string.Empty);
    }

    private static string TitleFromPath(string path)
    {
        var stem = Path.GetFileNameWithoutExtension(path);
        return string.IsNullOrWhiteSpace(stem) ? "Converted document" : stem;
    }

    private static CreateArtifactResult WithAdditionalWarning(CreateArtifactResult result, string warning)
    {
        return result with { Warnings = result.Warnings.Concat([warning]).Distinct().ToArray() };
    }

    private sealed record ParsedTextDocument(string Title, IReadOnlyList<string> Paragraphs, IReadOnlyList<IReadOnlyList<IReadOnlyList<string>>> Tables);
}
