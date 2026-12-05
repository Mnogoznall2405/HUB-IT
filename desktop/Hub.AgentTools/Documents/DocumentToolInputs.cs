namespace Hub.AgentTools.Documents;

public sealed record DocumentTableInput(IReadOnlyList<IReadOnlyList<string>> Rows);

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
