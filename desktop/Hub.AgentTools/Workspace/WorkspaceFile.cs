namespace Hub.AgentTools.Workspace;

public sealed record WorkspaceFile(
    string RelativePath,
    string FullPath,
    string Extension,
    long LengthBytes);
