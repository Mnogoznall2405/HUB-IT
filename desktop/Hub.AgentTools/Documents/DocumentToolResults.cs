namespace Hub.AgentTools.Documents;

public sealed record DocumentReadResult(
    string Path,
    string Format,
    string Text,
    int PagesOrSheets,
    int TablesCount,
    bool Truncated,
    long SizeBytes,
    string Sha256,
    IReadOnlyList<string> Warnings);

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
    bool Truncated);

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
    string Sha256);
