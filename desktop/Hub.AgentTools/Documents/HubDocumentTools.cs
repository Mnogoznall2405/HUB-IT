using System.ComponentModel;
using ModelContextProtocol.Server;

namespace Hub.AgentTools.Documents;

[McpServerToolType]
public sealed class HubDocumentTools
{
    private readonly DocumentToolService _service;

    public HubDocumentTools(DocumentToolService service)
    {
        _service = service;
    }

    [McpServerTool(Name = "read_document", ReadOnly = true, OpenWorld = false, UseStructuredContent = true), Description("Read text from a DOCX or XLSX document already staged in the broker-approved workspace. Paths are workspace-relative; absolute paths are forbidden. PDF input is disabled in this security-hardened slice.")]
    public Task<DocumentReadResult> ReadDocument(
        [Description("Workspace-relative document path, for example 'input/act.docx'.")] string path,
        [Description("Maximum characters to return, 100..100000.")] int maxChars = 20_000,
        CancellationToken cancellationToken = default)
    {
        return _service.ReadDocumentAsync(path, maxChars, cancellationToken);
    }

    [McpServerTool(Name = "read_pages", ReadOnly = true, OpenWorld = false, UseStructuredContent = true), Description("PDF page reading is disabled in this security-hardened slice; calls fail closed until a bounded PDF parser integration exists.")]
    public Task<DocumentPagesResult> ReadPages(
        [Description("Workspace-relative PDF path.")] string path,
        [Description("Comma-separated page numbers/ranges, for example '1-3,7'. Maximum 20 pages.")] string pages,
        [Description("Maximum characters per page, 100..100000.")] int maxCharsPerPage = 8_000,
        CancellationToken cancellationToken = default)
    {
        return _service.ReadPagesAsync(path, pages, maxCharsPerPage, cancellationToken);
    }

    [McpServerTool(Name = "extract_tables", ReadOnly = true, OpenWorld = false, UseStructuredContent = true), Description("Extract bounded tables from XLSX worksheets or DOCX tables in the broker-approved workspace. PDF table extraction is not part of this MVP slice.")]
    public Task<ExtractTablesResult> ExtractTables(
        [Description("Workspace-relative DOCX/XLSX path.")] string path,
        [Description("Optional XLSX worksheet name. Ignored for DOCX.")] string? sheet = null,
        [Description("Maximum rows per table, 1..5000.")] int maxRows = 500,
        CancellationToken cancellationToken = default)
    {
        return _service.ExtractTablesAsync(path, sheet, maxRows, cancellationToken);
    }

    [McpServerTool(Name = "validate_artifact", ReadOnly = true, OpenWorld = false, UseStructuredContent = true), Description("Validate that a DOCX/XLSX artifact in the broker-approved workspace can be reopened and parsed. Returns structural errors without mutating the file. PDF input is disabled in this slice.")]
    public Task<ValidateArtifactResult> ValidateArtifact(
        [Description("Workspace-relative document path.")] string path,
        [Description("When true, parse the document structure; otherwise verify only the container signature.")] bool deep = true,
        CancellationToken cancellationToken = default)
    {
        return _service.ValidateArtifactAsync(path, deep, cancellationToken);
    }

    [McpServerTool(Name = "create_docx", ReadOnly = false, Destructive = false, OpenWorld = false, UseStructuredContent = true), Description("Create a new DOCX artifact below output/ from typed paragraphs and tables. Existing files are never overwritten; all text is literal document content.")]
    public Task<CreateArtifactResult> CreateDocx(
        [Description("New workspace-relative output path below output/, for example 'output/act.docx'.")] string path,
        [Description("Document title, maximum 200 characters.")] string title,
        [Description("Optional paragraphs as literal text. Maximum 200 paragraphs and 100000 total characters.")] IReadOnlyList<string>? paragraphs = null,
        [Description("Optional tables, each containing rows of literal string cells. Maximum 20 tables, 5000 rows per table and 100 cells per row.")] IReadOnlyList<DocumentTableInput>? tables = null,
        CancellationToken cancellationToken = default)
    {
        return _service.CreateDocxAsync(path, title, paragraphs, tables, cancellationToken);
    }

    [McpServerTool(Name = "create_xlsx", ReadOnly = false, Destructive = false, OpenWorld = false, UseStructuredContent = true), Description("Create a new XLSX artifact below output/ from typed string rows. Existing files are never overwritten; values are never interpreted as formulas. Numeric columns use invariant '1234.56' format.")]
    public Task<CreateArtifactResult> CreateXlsx(
        [Description("New workspace-relative output path below output/, for example 'output/report.xlsx'.")] string path,
        [Description("Excel worksheet name, maximum 31 characters.")] string sheetName,
        [Description("Rows of literal string cells. Maximum 5000 rows, 100 cells per row and 50000 populated cells.")] IReadOnlyList<IReadOnlyList<string>> rows,
        [Description("Optional 1-based column numbers whose non-header values should be stored as numbers.")] IReadOnlyList<int>? numericColumns = null,
        [Description("Whether row 1 is a header and should be bold.")] bool hasHeader = true,
        CancellationToken cancellationToken = default)
    {
        return _service.CreateXlsxAsync(path, sheetName, rows, numericColumns, hasHeader, cancellationToken);
    }
}
