namespace Hub.AgentTools.Documents;

public sealed record DocumentTableInput(IReadOnlyList<IReadOnlyList<string>> Rows);

public sealed record PdfEditBatch(
    string Operation,
    IReadOnlyList<string>? InputPaths = null,
    string? Pages = null,
    int? RotationDegrees = null,
    string? WatermarkText = null,
    bool AddPageNumbers = false);

public sealed record EmailTemplateValueInput(string Name, string Value);

public sealed record TemplateScalarValueInput(string Name, string Value);

public sealed record TemplateRepeatingRowInput(IReadOnlyList<TemplateScalarValueInput> Fields);

public sealed record TemplateRepeatingTableInput(
    string TablePath,
    int TemplateRowIndex,
    IReadOnlyList<TemplateRepeatingRowInput> Records);

public sealed record CreateArtifactDownload(
    string Type,
    string Uri,
    string Mime,
    string Name,
    long SizeBytes);

public sealed record CreateArtifactResult(
    string Path,
    string Format,
    bool Valid,
    bool ReopenedOk,
    long SizeBytes,
    string Sha256,
    IReadOnlyList<ArtifactValidationError> Errors,
    IReadOnlyList<string> Warnings,
    CreateArtifactDownload? Download);
