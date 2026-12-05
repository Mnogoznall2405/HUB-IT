using ModelContextProtocol;

namespace Hub.AgentTools.Workspace;

public sealed class WorkspaceAccessException : McpException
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

