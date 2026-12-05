using ModelContextProtocol;

namespace Hub.AgentTools.Documents;

public sealed class DocumentToolException : McpException
{
    public DocumentToolException(string message)
        : base(message)
    {
    }

    public DocumentToolException(string message, Exception innerException)
        : base(message, innerException)
    {
    }
}
