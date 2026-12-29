namespace Hub.AgentTools.Documents;

public sealed record DocumentTableInput(IReadOnlyList<IReadOnlyList<string>> Rows)
{
    // Captures unknown keys the caller placed on a table object (for example a stray
    // "rows2" next to "rows") instead of dropping them silently at deserialization.
    // Create merges them into result warnings so the agent can see that input was ignored.
    [System.Text.Json.Serialization.JsonExtensionData]
    public System.Collections.Generic.IDictionary<string, System.Text.Json.JsonElement>? AdditionalProperties { get; init; }
}

[System.Text.Json.Serialization.JsonUnmappedMemberHandling(System.Text.Json.Serialization.JsonUnmappedMemberHandling.Disallow)]
public sealed record XlsxAnalysisInput(string GroupColumn, string? AmountColumn = null, IReadOnlyList<string>? AdditionalPaths = null, string? DeduplicateBy = null, string? Chart = null);

public sealed record XlsxStatistics(int NumericRows, int BlankAmounts, decimal? Sum, decimal? Average, decimal? Minimum, decimal? Maximum);

public sealed record XlsxAnalysisSummary(int Workbooks, int RowsRead, int IncludedRows, int Groups, int DuplicateRows, int ConflictingKeys, int BlankKeys, int ExcludedRows, XlsxStatistics? Totals);

[System.Text.Json.Serialization.JsonUnmappedMemberHandling(System.Text.Json.Serialization.JsonUnmappedMemberHandling.Disallow)]
public sealed record XlsxComparisonInput(IReadOnlyList<string> AdditionalPaths, string KeyColumn, string? ValueColumn = null);

public sealed record XlsxComparisonSummary(int Workbooks, int RowsRead, int DistinctKeys, int MatchedKeys, int ChangedKeys, int MissingKeys, int DuplicateKeys, int BlankRows);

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

// Structure counts measured on the reopened artifact during create-time validation.
// They are the machine-readable evidence that the caller's batched input actually landed
// (paragraph/table/row/sheet/slide/page counts), so a successful create can be finalized
// without any inspect/read-back verification pass. Null when the format has no such
// dimension or the artifact could not be reopened.
public sealed record ArtifactStructureEcho(
    int? Paragraphs = null,
    int? Tables = null,
    int? TableRows = null,
    int? Sheets = null,
    int? Rows = null,
    int? Slides = null,
    int? Pages = null);

public sealed record XlsxCalculationSummary(int Total, int Calculated, int Uncached);

public sealed record CreateArtifactResult(
    string Path,
    string Format,
    bool Valid,
    bool ReopenedOk,
    long SizeBytes,
    string Sha256,
    IReadOnlyList<ArtifactValidationError> Errors,
    IReadOnlyList<string> Warnings,
    CreateArtifactDownload? Download,
    ArtifactStructureEcho? Structure = null)
{
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public XlsxComparisonSummary? Comparison { get; init; }

    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public XlsxAnalysisSummary? Analysis { get; init; }

    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public XlsxCalculationSummary? Calculation { get; init; }

    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public bool? ContentVerified { get; init; }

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
