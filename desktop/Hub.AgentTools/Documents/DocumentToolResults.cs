namespace Hub.AgentTools.Documents;

public sealed record OfficeInspectResult(
    string Path,
    string Format,
    long SizeBytes,
    string Sha256,
    System.Text.Json.JsonElement Inspection);

public sealed record OfficeEditResult(
    bool Valid,
    bool Committed,
    CreateArtifactResult? Artifact,
    System.Text.Json.JsonElement Report)
{
    // Mirror the validated artifact at the tool boundary. Previews and edits with
    // no file must never look like completed deliverables.
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public string? Completion => !Committed || Artifact is null
        ? null
        : Valid ? Artifact.Completion : CreateArtifactResult.ValidationFailedCompletion;
}

public sealed record TemplateInspectResult(
    string Path,
    string Format,
    long SizeBytes,
    string Sha256,
    System.Text.Json.JsonElement Discovery);

public sealed record EmailAttachmentInfo(
    string FileName,
    string MimeType,
    long SizeBytes);

public sealed record EmailReadResult(
    string Path,
    string Subject,
    string From,
    IReadOnlyList<string> To,
    IReadOnlyList<string> Cc,
    string? DateUtc,
    string TextBody,
    string HtmlBody,
    IReadOnlyList<EmailAttachmentInfo> Attachments,
    bool Truncated,
    long SizeBytes,
    string Sha256,
    IReadOnlyList<string> Warnings);

public sealed record DocumentReadResult(
    string Path,
    string Format,
    string Text,
    int PagesOrSheets,
    int TablesCount,
    bool Truncated,
    long SizeBytes,
    string Sha256,
    IReadOnlyList<string> Warnings)
{
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public IReadOnlyList<DocumentColumnCounts>? ColumnCounts { get; init; }
}

public sealed record ColumnValueCounts(int NonEmpty, int Distinct, int SeenOnce);

public sealed record DocumentColumnCounts(ColumnValueCounts AllRows, ColumnValueCounts IfFirstRowIsHeader);

public sealed record DocumentPageResult(
    int Number,
    string Text,
    int Chars,
    bool Truncated);

public sealed record DocumentPagesResult(
    string Path,
    string Format,
    int TotalPages,
    IReadOnlyList<DocumentPageResult> Pages,
    long SizeBytes,
    string Sha256,
    IReadOnlyList<string> Warnings);

public sealed record DocumentTableResult(
    string Source,
    IReadOnlyList<IReadOnlyList<string>> Rows,
    int RowCount,
    bool Truncated,
    // structural provenance preserved through the MCP boundary: analysis-scale bounding box
    // and reading order for OCR-structure tables, pdf-points box for vector tables
    double? X = null,
    double? Y = null,
    double? Width = null,
    double? Height = null,
    int? ReadingOrder = null,
    // coordinate-space discriminator: pdf-points for vector tables, analysis-scale pixels
    // for OCR-structure output; null for non-pdf formats. PageNumber is 1-based when known
    string? CoordinateSpace = null,
    int? PageNumber = null,
    // mean structure-block confidence for OCR tables: the consumer-visible uncertainty signal.
    // null for vector tables (electronic text is exact) and non-pdf formats
    double? Confidence = null,
    // merged-cell spans that the flat string matrix cannot express: "row,col,rowSpan,colSpan"
    // for every cell whose span exceeds 1x1. null when no merged cells exist
    IReadOnlyList<string>? MergedCells = null)
{
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public IReadOnlyList<DocumentColumnCounts>? ColumnCounts { get; init; }
}

public sealed record ExtractTablesResult(
    string Path,
    string Format,
    IReadOnlyList<DocumentTableResult> Tables,
    int TablesCount,
    long SizeBytes,
    string Sha256,
    IReadOnlyList<string> Warnings);

public sealed record ArtifactValidationError(
    string Code,
    string Path,
    string Description);

public sealed record ValidateArtifactResult(
    string Path,
    string Format,
    bool Valid,
    bool ReopenedOk,
    IReadOnlyList<ArtifactValidationError> Errors,
    IReadOnlyList<string> Warnings,
    long SizeBytes,
    string Sha256,
    ArtifactStructureEcho? Structure = null);
