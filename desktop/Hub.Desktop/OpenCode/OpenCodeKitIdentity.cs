namespace Hub.Desktop.OpenCode;

/// <summary>
/// Build-kit identity embedded into this binary. The kit build orchestrator rewrites
/// <see cref="ExpectedKitId"/> with the kit identifier of the artifact set the binary ships with,
/// before compiling production or QA builds. The empty default marks an unstamped development
/// build: development/test artifact resolution skips the comparison, while the production layout
/// refuses to initialize the Assistant from an unstamped binary.
/// </summary>
internal static class OpenCodeKitIdentity
{
    public const string ExpectedKitId = "";
}
