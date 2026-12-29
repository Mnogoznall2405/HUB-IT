using System.ComponentModel;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Unicode;
using ModelContextProtocol;
using ModelContextProtocol.Server;

namespace Hub.AgentTools.Documents;

[McpServerToolType]
public sealed class HubDocumentTools
{
    // OpenCode passes MCP text blocks through as text. Keep Russian codes legible
    // while preserving the SDK converters and escaping quotes, controls and HTML.
    internal static JsonSerializerOptions CreateToolJsonOptions() => new(McpJsonUtilities.DefaultOptions)
    {
        Encoder = JavaScriptEncoder.Create(UnicodeRanges.BasicLatin, UnicodeRanges.Cyrillic),
    };

    private const string ArtifactCompletionContract =
        "Successful creation returns an artifact object (nested under artifact for typed OfficeAgent responses) with valid:true, reopenedOk:true, status:\"" + CreateArtifactResult.SuccessStatus + "\" and completion:\"" + CreateArtifactResult.ReadyValidatedCompletion + "\"; creation already includes structural validation. The structure object counts what actually landed in the reopened file (paragraphs, tables, tableRows for DOCX; sheets, rows for XLSX; slides for PPTX; pages for PDF): compare it with what you batched instead of re-reading the document, and act on warnings about ignored input keys. Do not re-create the artifact, probe overwrite behavior, or call validate/read/extract/inspect tools merely to confirm success; use them only after failure or when the user explicitly requests independent verification.";

    private const string ExcelFormulaGuidance =
        """For calculations use planJson with setCell operations. Example: [{"op":"setCell","target":{"sheetId":1,"address":"B2"},"value":"3","valueKind":"Number"},{"op":"setCell","target":{"sheetId":1,"address":"C2"},"formula":"B2*2"}]. A formula is its own field, using English functions without a leading equals sign. Local arithmetic and SUM ranges can be cached. Check calculation (inside artifact for edits): calculated of total. If uncached > 0, open in Excel for the remaining formulas. No calculation field means recalculation is unconfirmed. """;

    private const string TypedPlanAntiProbeGuidance =
        "Use typed OfficeAgent planJson only when advanced formatting or template features are explicitly required and the exact typed plan schema is already known; never create scratch/probe documents to discover the schema.";

    private readonly DocumentToolService _service;

    public HubDocumentTools(DocumentToolService service)
    {
        _service = service;
    }

    [McpServerTool(Name = "read_document", ReadOnly = true, OpenWorld = false, UseStructuredContent = true), Description("Read bounded text from a staged DOCX, XLSX, PPTX (slide text in presentation order, possibly including hidden text, no speaker notes), TXT, Markdown, CSV, TSV, LOG, JSON, XML, or YAML document. For EML use read_eml. Text formats are read literally. Complete CSV/TSV may include columnCounts in column order. Use ifFirstRowIsHeader for a header, otherwise allRows. Distinct counts different non-empty strings, seenOnce excludes repeats. Use workspace-relative paths only. PDF input is limited to bounded text-layer extraction; scans report needs_ocr - use read_pages instead, it applies offline OCR.")]
    public Task<DocumentReadResult> ReadDocument(
        [Description("Workspace-relative document path, for example 'input/act.docx'.")] string path,
        [Description("Maximum characters to return, 100..100000.")] int maxChars = 20_000,
        [Description("XLSX worksheet name, case insensitive. Required for cellRange or findText in a multi-sheet book. Omit for a multi-sheet preview.")] string? sheet = null,
        [Description("PPTX only. Optional 1-based slide numbers or ranges, e.g. '1-3,7', up to 20 slides in presentation order. Omit to read the deck within limits.")] string? slides = null,
        [Description("XLSX only. A1 cell or rectangle e.g. C5001:F5010. Set sheet for multi-sheet books. Up to 5000 cells, 100 columns. Returns address, kind and stored value per nonempty cell. Formula caches can be missing or stale. Never calculate from error, excerpt or match-only records.")] string? cellRange = null,
        [Description("DOCX only. One paragraph or inclusive range e.g. 201-220, up to 200. Numbers start at 1 in body order including empty and table paragraphs.")] string? paragraphRange = null,
        [Description("Find literal text (1..200 characters, case insensitive). DOCX returns numbered paragraphs. XLSX searches stored values on one sheet, including beyond the preview. Set sheet for multi-sheet books. Optional paragraphRange or cellRange narrows the search. Up to 200 hits. Request surrounding paragraphs or cells by number or address.")] string? findText = null,
        CancellationToken cancellationToken = default)
    {
        return _service.ReadDocumentAsync(path, maxChars, cancellationToken, sheet, slides, cellRange, paragraphRange, findText);
    }

    [McpServerTool(Name = "read_pages", ReadOnly = true, OpenWorld = false, UseStructuredContent = true), Description("Read bounded pages from a PDF document. Pages without a text layer are recognized by bounded offline OCR and flagged with ocr_applied warnings as machine-recognized text; malformed or resource-intensive PDF structures fail closed. Use workspace-relative paths only.")]
    public Task<DocumentPagesResult> ReadPages(
        [Description("Workspace-relative PDF path.")] string path,
        [Description("Comma-separated page numbers/ranges, for example '1-3,7'. Maximum 20 pages.")] string pages,
        [Description("Maximum characters per page, 100..100000.")] int maxCharsPerPage = 8_000,
        CancellationToken cancellationToken = default)
    {
        return _service.ReadPagesAsync(path, pages, maxCharsPerPage, cancellationToken);
    }

    [McpServerTool(Name = "extract_tables", ReadOnly = true, OpenWorld = false, UseStructuredContent = true), Description("Extract bounded tables from staged XLSX, DOCX, CSV or tab-separated TSV documents. Complete tables may include columnCounts in returned column order for literal CSV, TSV or stored XLSX values. Use ifFirstRowIsHeader for a header, otherwise allRows. Distinct counts different non-empty strings, seenOnce excludes repeats. CSV defaults to comma. For an unknown CSV dialect request csvDelimiter='auto'. Values are literal and never evaluated.")]
    public Task<ExtractTablesResult> ExtractTables(
        [Description("Workspace-relative DOCX, XLSX, CSV, or TSV path.")] string path,
        [Description("Optional XLSX worksheet name. Ignored for other formats.")] string? sheet = null,
        [Description("Maximum rows per table, 1..5000.")] int maxRows = 500,
        CancellationToken cancellationToken = default,
        [Description("CSV only. Use 'auto' if unknown, ',' (default) or ';'. If ambiguous, inspect the source before choosing explicitly.")] string? csvDelimiter = null)
    {
        return _service.ExtractTablesAsync(path, sheet, maxRows, cancellationToken, csvDelimiter);
    }

    [McpServerTool(Name = "validate_artifact", ReadOnly = true, OpenWorld = false, UseStructuredContent = true), Description("Validate a staged document artifact against structural parsing and the bounded passive export subset. Supported final artifacts are DOCX, XLSX, PPTX, PDF, EML, TXT, CSV and TSV; other supported text files are checked as literal text without interpreting syntax. Not needed after a successful create/edit: those results already carry structural validation; use this only after a failure or when the user explicitly asks for an independent re-check.")]
    public Task<ValidateArtifactResult> ValidateArtifact(
        [Description("Workspace-relative document path.")] string path,
        [Description("When true, parse the document structure; otherwise verify only the container signature.")] bool deep = true,
        CancellationToken cancellationToken = default)
    {
        return _service.ValidateArtifactAsync(path, deep, cancellationToken);
    }

    [McpServerTool(Name = "inspect_document", ReadOnly = true, OpenWorld = false, UseStructuredContent = true), Description("Inspect the structure of a staged DOCX, XLSX, or PPTX with OfficeAgent: paragraphs, anchors, worksheet cells, slides, shapes, tables and validation-ready snapshot data. Use this before editing an existing document. Not needed to confirm a successful create/edit: those results already carry structural validation.")]
    public Task<OfficeInspectResult> InspectDocument(
        [Description("Workspace-relative DOCX, XLSX, or PPTX path.")] string path,
        [Description("Inspection fidelity: outline or content.")] string fidelity = "content",
        [Description("Maximum XLSX cells to inspect, 1..10000.")] int maximumCells = 1_000,
        CancellationToken cancellationToken = default)
    {
        return _service.InspectDocumentAsync(path, fidelity, maximumCells, cancellationToken);
    }

    [McpServerTool(Name = "edit_docx", ReadOnly = false, Destructive = false, OpenWorld = false, UseStructuredContent = true), Description("Apply a typed OfficeAgent document-plan JSON batch to an existing DOCX and write a new artifact below output/. The source file is never overwritten. First inspect the document and target exact anchors; plans are data operations, not code.")]
    public Task<OfficeEditResult> EditDocx(
        [Description("Workspace-relative source DOCX path.")] string path,
        [Description("New workspace-relative output path below output/.")] string outputPath,
        [Description("""Bulk empty table cells by exact header names, optional headerRow and table 1-based: [{"op":"fillByKey","table":1,"key":"Unit","target":"Head","values":{"Sales":"Lee"}}]. Pass preview=true outside planJson without values for distinct keys. Continue with offset=nextOffset inside the operation if truncated. Vertical key merges supported. Instead of values use source={path,key,value,sheet?} for an XLSX lookup. Other edits: JSON array, max 256000 characters. Use paraId from inspect_document. For ordinary edits set mode to Direct. Use tracked edits when requested and preserve existing revisions. To replace exact text use [{"op":"changeText","target":{"paraId":"ID","expect":"old"},"with":"new","mode":"Direct"}]. To append after the last body paragraph use [{"op":"insertParagraphs","target":{"paraId":"ID"},"position":"After","paragraphs":[{"text":"new paragraph"}],"mode":"Direct"}]. Use the actual ID and text.""")] string planJson,
        [Description("Validate only; do not write an output artifact.")] bool preview = false,
        CancellationToken cancellationToken = default)
    {
        return _service.EditOfficeDocumentAsync(path, outputPath, planJson, ".docx", preview, cancellationToken);
    }

    [McpServerTool(Name = "edit_xlsx", ReadOnly = false, Destructive = false, OpenWorld = false, UseStructuredContent = true), Description("Apply a typed OfficeAgent document-plan JSON batch to an existing XLSX and write a new artifact below output/. The source file is never overwritten. External references, DDE/RTD, network functions and workbook-location probes are rejected; formulas are preserved. " + ExcelFormulaGuidance + "Use the inspected sheetId. A committed edit with completion=artifact_ready_validated has already been reopened and checked. Do not recreate, convert or recheck it unless separately requested.")]
    public Task<OfficeEditResult> EditXlsx(
        [Description("Workspace-relative source XLSX path.")] string path,
        [Description("New workspace-relative output path below output/.")] string outputPath,
        [Description("""Bulk empty cells by exact headers, optional headerRow (1-based), vertical key merges allowed: [{"op":"fillByKey","sheet":"Plan","key":"Unit","target":"Head","values":{"Sales":"Lee"}}]. Pass preview=true outside planJson without values for distinct keys. Continue with offset=nextOffset inside the operation if truncated. Instead of values, join from an XLSX using "source":{"path":"input/prices.xlsx","key":"SKU","value":"Cost","numeric":true} (sheet optional, numeric only for prices). Skips duplicate source keys. Otherwise typed OfficeAgent plan JSON array or object. Max 256000 characters.""")] string planJson,
        [Description("Validate only; do not write an output artifact.")] bool preview = false,
        CancellationToken cancellationToken = default)
    {
        return _service.EditOfficeDocumentAsync(path, outputPath, planJson, ".xlsx", preview, cancellationToken);
    }

    [McpServerTool(Name = "edit_pptx", ReadOnly = false, Destructive = false, OpenWorld = false, UseStructuredContent = true), Description("Apply a typed OfficeAgent document-plan JSON batch to an existing PPTX and write a new artifact below output/. The source file is never overwritten. PowerPoint edits remain editable shapes, tables, text, slides, charts and images where the plan supports them.")]
    public Task<OfficeEditResult> EditPptx(
        [Description("Workspace-relative source PPTX path.")] string path,
        [Description("New workspace-relative output path below output/.")] string outputPath,
        [Description("Typed OfficeAgent document-plan JSON operations array or object. Maximum 256000 characters.")] string planJson,
        [Description("Validate only; do not write an output artifact.")] bool preview = false,
        CancellationToken cancellationToken = default)
    {
        return _service.EditOfficeDocumentAsync(path, outputPath, planJson, ".pptx", preview, cancellationToken);
    }

    [McpServerTool(Name = "create_pptx", ReadOnly = false, Destructive = false, OpenWorld = false, UseStructuredContent = true), Description("Create a new PPTX artifact below output/ from a typed OfficeAgent document-plan JSON batch, optionally using a staged PPTX as a template. Existing files are never overwritten; slides remain editable PowerPoint elements. " + ArtifactCompletionContract)]
    public Task<OfficeEditResult> CreatePptx(
        [Description("New workspace-relative output path below output/, for example 'output/report.pptx'.")] string path,
        [Description("Typed OfficeAgent document-plan JSON operations array or object. Use insertSlide/title/body operations rather than free-form code.")] string planJson,
        [Description("Optional workspace-relative PPTX template path. The template is only read.")] string? templatePath = null,
        CancellationToken cancellationToken = default)
    {
        return _service.CreateOfficeDocumentAsync(path, planJson, ".pptx", templatePath, cancellationToken);
    }

    [McpServerTool(Name = "create_docx", ReadOnly = false, Destructive = false, OpenWorld = false, UseStructuredContent = true), Description("Create the requested DOCX below output/ exactly once. For an ordinary memo or report based on supplied facts, create it directly using paragraphs or tables. A draft can mark missing details inline. Respect requested verification, required fields and templates. The simple path lays out content in a fixed order — the title, then all paragraphs in array order, then all tables in array order; paragraphs and tables cannot be interleaved, so design the content for that layout or use planJson when interleaving is required. " + TypedPlanAntiProbeGuidance + " Existing files are never overwritten. " + ArtifactCompletionContract)]
    public Task<CreateArtifactResult> CreateDocx(
        [Description("New workspace-relative output path below output/, for example 'output/act.docx'.")] string path,
        [Description("Document title for the simple literal path, maximum 200 characters.")] string title = "Document",
        [Description("Literal paragraphs in order. For an unknown optional detail, mark it as pending in the user’s language. Never guess a value. Maximum 200 paragraphs and 100000 total characters.")] IReadOnlyList<string>? paragraphs = null,
        [Description("Optional tables for the simple path, each containing rows of literal string cells. Maximum 20 tables, 5000 rows per table and 100 cells per row.")] IReadOnlyList<DocumentTableInput>? tables = null,
        [Description("Optional typed OfficeAgent document-plan JSON operations array or object. When supplied, paragraphs/tables must be omitted.")] string? planJson = null,
        [Description("Optional read-only DOCX template path. Requires planJson. For form fields use inspect_template and fill_template instead.")] string? templatePath = null,
        CancellationToken cancellationToken = default)
    {
        if (!string.IsNullOrWhiteSpace(planJson))
        {
            if (paragraphs is not null || tables is not null)
            {
                throw new DocumentToolException("create_docx accepts either planJson or simple paragraphs/tables, not both.");
            }

            return _service.CreateTypedOfficeArtifactAsync(path, planJson, ".docx", templatePath, cancellationToken);
        }

        if (!string.IsNullOrWhiteSpace(templatePath))
        {
            throw new DocumentToolException("templatePath requires planJson. Use inspect_template and fill_template for form fields. No file was written.");
        }

        return _service.CreateDocxAsync(path, title, paragraphs, tables, cancellationToken);
    }

    [McpServerTool(Name = "create_xlsx", ReadOnly = false, Destructive = false, OpenWorld = false, UseStructuredContent = true), Description("Create the requested final XLSX artifact below output/ exactly once. Use the simple literal rows path by default for ordinary tabular reports and pass the complete rows array in that single create call; do not chunk rows or create successive versions. Each row must contain 1..100 cells; use a single empty string cell for a blank separator row. " + ExcelFormulaGuidance + "For a new workbook use sheetId 1 and supply path and planJson only. Never create scratch/probe documents. The simple path never interprets values as formulas; typed plans reject external references, DDE/RTD and network functions. Existing files are never overwritten. " + ArtifactCompletionContract)]
    public Task<CreateArtifactResult> CreateXlsx(
        [Description("New workspace-relative output path below output/, for example 'output/report.xlsx'.")] string path,
        [Description("Excel worksheet name for the simple literal path, maximum 31 characters.")] string sheetName = "Sheet1",
        [Description("Complete rows array of literal string cells for the simple path, batched in this one call. Every row must contain 1..100 cells; use a single empty string cell for a blank separator row. Maximum 5000 rows and 50000 populated cells. Omit when planJson is supplied.")] IReadOnlyList<IReadOnlyList<string>>? rows = null,
        [Description("Optional 1-based column numbers whose non-header values should be stored as numbers in the simple path.")] IReadOnlyList<int>? numericColumns = null,
        [Description("Whether row 1 is a header and should be bold in the simple path.")] bool hasHeader = true,
        [Description("Optional typed OfficeAgent document-plan JSON operations array or object. When supplied, rows must be omitted.")] string? planJson = null,
        [Description("Optional read-only XLSX template path. Requires planJson. For form fields use inspect_template and fill_template instead.")] string? templatePath = null,
        CancellationToken cancellationToken = default)
    {
        if (!string.IsNullOrWhiteSpace(planJson))
        {
            if (rows is not null)
            {
                throw new DocumentToolException("create_xlsx accepts either planJson or simple rows, not both.");
            }

            return _service.CreateTypedOfficeArtifactAsync(path, planJson, ".xlsx", templatePath, cancellationToken);
        }

        if (!string.IsNullOrWhiteSpace(templatePath))
        {
            throw new DocumentToolException("templatePath requires planJson. Use inspect_template and fill_template for form fields. No file was written.");
        }

        return _service.CreateXlsxAsync(path, sheetName, rows ?? throw new DocumentToolException("create_xlsx requires rows unless planJson is supplied."), numericColumns, hasHeader, cancellationToken);
    }

    [McpServerTool(Name = "create_pdf", ReadOnly = false, Destructive = false, OpenWorld = false, UseStructuredContent = true), Description("Create a new bounded local PDF artifact below output/ with Unicode text, simple tables, optional watermark and page numbers. This is document generation, not a high-fidelity renderer for DOCX/XLSX/PPTX conversion. Existing files are never overwritten. " + ArtifactCompletionContract)]
    public Task<CreateArtifactResult> CreatePdf(
        [Description("New workspace-relative output path below output/, for example 'output/report.pdf'.")] string path,
        [Description("PDF title, maximum 200 characters.")] string title,
        [Description("Optional paragraphs as literal Unicode text. Maximum 200 paragraphs and 100000 total characters.")] IReadOnlyList<string>? paragraphs = null,
        [Description("Optional simple tables, each containing rows of literal string cells. Maximum 20 tables, 5000 rows per table and 100 cells per row.")] IReadOnlyList<DocumentTableInput>? tables = null,
        [Description("Optional short watermark text.")] string? watermarkText = null,
        [Description("Whether to append page numbers.")] bool addPageNumbers = false,
        CancellationToken cancellationToken = default)
    {
        return _service.CreatePdfAsync(path, title, paragraphs, tables, watermarkText, addPageNumbers, cancellationToken);
    }

    [McpServerTool(Name = "edit_pdf", ReadOnly = false, Destructive = false, OpenWorld = false, UseStructuredContent = true), Description("Perform bounded passive PDF operations and write a new artifact below output/: merge, extract pages, rotate, watermark, add page numbers, or a simple combined edit. Sources are never overwritten. Encrypted PDFs and files with JavaScript, actions, forms, embedded files or rich media are rejected rather than copied.")]
    public Task<CreateArtifactResult> EditPdf(
        [Description("Workspace-relative source PDF path. Ignored for merge; use inputPaths instead.")] string path,
        [Description("New workspace-relative output path below output/, for example 'output/edited.pdf'.")] string outputPath,
        [Description("Typed PDF edit batch: operation, optional inputPaths/pages/rotationDegrees/watermarkText/addPageNumbers.")] PdfEditBatch edit,
        CancellationToken cancellationToken = default)
    {
        return _service.EditPdfAsync(path, outputPath, edit, cancellationToken);
    }

    [McpServerTool(Name = "convert_document", ReadOnly = false, Destructive = false, OpenWorld = false, UseStructuredContent = true), Description("For grouped XLSX totals and merged data, use conversion='xlsx-analyze' and analysis={groupColumn:'Branch',amountColumn:'Cost',additionalPaths:['input/b.xlsx']}. Compare or convert staged documents. For CSV to Excel with an unknown delimiter use csvDelimiter='auto'. For XLSX reconciliation set conversion='xlsx-compare', path=first workbook, outputPath='output/comparison.xlsx', comparison={additionalPaths:['input/b.xlsx'],keyColumn:'Serial',valueColumn:'Owner'}. Convert a staged document locally into a new artifact below output/. Supported bounded conversions: txt-to-docx, markdown-to-docx, markdown-to-pdf, csv-to-xlsx, tsv-to-xlsx, xlsx-to-csv, xlsx-to-tsv, docx/pptx/pdf-to-txt, and explicitly lossy text-flow docx/pptx/xlsx-to-pdf. This is not a high-fidelity Office renderer and never overwrites the source.")]
    public Task<CreateArtifactResult> ConvertDocument(
        [Description("Workspace-relative source document path.")] string path,
        [Description("New workspace-relative output path below output/.")] string outputPath,
        [Description("Conversion kind, for example csv-to-xlsx or markdown-to-pdf.")] string conversion,
        [Description("Optional XLSX sheet name for xlsx export or generated workbook sheet name, or the common worksheet selected for comparison.")] string? sheet = null,
        [Description("CSV/TSV to XLSX only. 1-based numeric columns below the header. Leave identifiers and other text columns out.")] IReadOnlyList<int>? numericColumns = null,
        [Description("For xlsx-compare only: 1..4 additional distinct paths, keyColumn header and optional valueColumn header. Skips leading merged captions. Keys trimmed, case-sensitive, leading zeros preserved for text. Use text for formatted identifiers. Selected fields must be literal, values use raw stored text. Omit sheet only if each has one worksheet. Report shows source row numbers; missing and duplicate key counts may overlap. No recalculation.")] XlsxComparisonInput? comparison = null,
        [Description("Only xlsx-analyze: 1..5 workbooks with same headers; one named sheet or single sheet each. Omit amountColumn to count rows by group. With amountColumn also sum, mean, min, max; plain amounts with up to two decimals. Optional chart: column (ranked, up to 15 groups), pie (up to 8 nonnegative groups with positive total), line (2..36 consecutive dates yyyy-MM-dd or dd.MM.yyyy, standard Excel dates or months yyyy-MM). Chart uses sums with amountColumn or counts without. Omit for tables alone. For an analytical Word memo instead set outputPath='output/brief.docx' and omit chart. The memo shows totals, exclusions and up to ten top groups. Optional deduplicateBy header ONLY on request: keep first identical row, exclude all conflicting or blank keys into a review sheet. Always disclose exclusions and missing amounts. Only leading horizontal titles may be merged. Use literal data.")] XlsxAnalysisInput? analysis = null,
        CancellationToken cancellationToken = default,
        [Description("csv-to-xlsx only. Use 'auto' if unknown, ',' (default) or ';'. For ambiguous input inspect it before choosing explicitly.")] string? csvDelimiter = null,
        [Description("Only with numericColumns for CSV/TSV to XLSX. Use '.' (default) or ',' for decimals. No grouping or currency.")] string? decimalSeparator = null)
    {
        return _service.ConvertDocumentAsync(path, outputPath, conversion, sheet, numericColumns, cancellationToken, comparison, analysis, csvDelimiter, decimalSeparator);
    }

    [McpServerTool(Name = "inspect_template", ReadOnly = true, OpenWorld = false, UseStructuredContent = true), Description("Discover bindable slots in a staged DOCX/XLSX/PPTX template using OfficeAgent: confirmed content controls, plain Word TextBookmarks, {{Name}} ContractFields (including headers/footers), PowerPoint shape names, media slots and unconfirmed repeating-table candidates. Use this before fill_template; do not treat inferred rows or model guesses as confirmed.")]
    public Task<TemplateInspectResult> InspectTemplate(
        [Description("Workspace-relative DOCX, XLSX, or PPTX template path.")] string path,
        CancellationToken cancellationToken = default)
    {
        return _service.InspectTemplateAsync(path, cancellationToken);
    }

    [McpServerTool(Name = "fill_template", ReadOnly = false, Destructive = false, OpenWorld = false, UseStructuredContent = true), Description("Populate a staged DOCX/XLSX/PPTX template through OfficeAgent's native template workflow and write one new artifact below output/. Supports Word {{Name}} ContractFields via scalarValues, scalar content-control/PowerPoint-shape values and Word repeating-table records. Plain Word TextBookmarks require a separate form without mixed fields and single-line values. The template is never modified; formatting and unbound parts are preserved by the typed engine. Inspect the template first.")]
    public Task<OfficeEditResult> FillTemplate(
        [Description("Workspace-relative template path.")] string path,
        [Description("New workspace-relative output path below output/ with the same OOXML extension.")] string outputPath,
        [Description("Scalar values keyed by content-control tag, bookmark tag, or unique PowerPoint shape name.")] IReadOnlyList<TemplateScalarValueInput>? scalarValues = null,
        [Description("Optional Word repeating-table bindings with inspected table paths, zero-based template row indexes and records.")] IReadOnlyList<TemplateRepeatingTableInput>? repeatingTables = null,
        [Description("Missing values behavior: Fail, Ignore, or Empty.")] string missingValueBehavior = "Fail",
        [Description("Reject supplied scalar/row fields absent from the template.")] bool rejectUnknownValues = true,
        CancellationToken cancellationToken = default)
    {
        return _service.FillTemplateAsync(path, outputPath, scalarValues, repeatingTables, missingValueBehavior, rejectUnknownValues, cancellationToken);
    }

    [McpServerTool(Name = "read_eml", ReadOnly = true, OpenWorld = false, UseStructuredContent = true), Description("Read a staged EML file as a bounded MIME message: subject, sender, recipients, date, text/html bodies and attachment metadata. Attachments are never extracted or executed by this tool.")]
    public Task<EmailReadResult> ReadEmail(
        [Description("Workspace-relative EML path.")] string path,
        CancellationToken cancellationToken = default)
    {
        return _service.ReadEmailAsync(path, cancellationToken);
    }

    [McpServerTool(Name = "create_eml", ReadOnly = false, Destructive = false, OpenWorld = false, UseStructuredContent = true), Description("Only for a requested local MIME .eml file below output/, not for sending mail or preparing a HUB draft. Prefer textBody alone. Supports Unicode, validated document attachments and {{placeholder}} replacement in a passive EML template. " + ArtifactCompletionContract)]
    public Task<CreateArtifactResult> CreateEmail(
        [Description("New workspace-relative output path below output/, for example 'output/letter.eml'.")] string path,
        [Description("Email subject. When using a template, pass the final subject or repeat the template subject.")] string subject,
        [Description("Sender email address or display-name address.")] string from,
        [Description("Recipient email addresses.")] IReadOnlyList<string> to,
        [Description("Optional plain-text body. If omitted with templatePath, the template text body is used.")] string? textBody = null,
        [Description("Omit by default. Only passive HTML fragments such as <p> or <table> without attributes, CSS, entities, images or links. Use literal Unicode. If omitted with templatePath, the template HTML body is used.")] string? htmlBody = null,
        [Description("Optional CC recipient email addresses.")] IReadOnlyList<string>? cc = null,
        [Description("Optional workspace-relative validated attachments: DOCX/XLSX/PPTX/PDF/TXT/CSV/TSV only, maximum 10 files and 16 MiB total.")] IReadOnlyList<string>? attachmentPaths = null,
        [Description("Optional workspace-relative EML template/sample path. It is only read.")] string? templatePath = null,
        [Description("Optional typed placeholder values used to replace {{name}} in subject and bodies.")] IReadOnlyList<EmailTemplateValueInput>? placeholders = null,
        CancellationToken cancellationToken = default)
    {
        return _service.CreateEmailAsync(path, subject, from, to, textBody, htmlBody, cc, attachmentPaths, templatePath, placeholders, cancellationToken);
    }
}
