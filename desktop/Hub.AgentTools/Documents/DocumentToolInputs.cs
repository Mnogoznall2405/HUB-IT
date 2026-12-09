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
    CreateArtifactDownload? Download)
{
    public const string SuccessStatus = "success";
    public const string ErrorStatus = "error";
    public const string ReadyValidatedCompletion = "artifact_ready_validated";
    public const string ValidationFailedCompletion = "artifact_validation_failed";

    // Additive machine-readable completion contract for agent loops. These computed
    // properties keep the persisted/serialized result backward compatible while making
    // the already performed create-time structural validation explicit to the model.
    public string Status => Valid && ReopenedOk ? SuccessStatus : ErrorStatus;

    public string Completion => Valid && ReopenedOk ? ReadyValidatedCompletion : ValidationFailedCompletion;
}
