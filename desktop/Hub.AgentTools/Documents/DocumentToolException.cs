namespace Hub.AgentTools.Documents;

public sealed class DocumentToolException : Exception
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
