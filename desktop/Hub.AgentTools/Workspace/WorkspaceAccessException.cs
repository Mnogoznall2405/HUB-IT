namespace Hub.AgentTools.Workspace;

public sealed class WorkspaceAccessException : Exception
{
    public WorkspaceAccessException(string message)
        : base(message)
    {
    }

    public WorkspaceAccessException(string message, Exception innerException)
        : base(message, innerException)
    {
    }
}

