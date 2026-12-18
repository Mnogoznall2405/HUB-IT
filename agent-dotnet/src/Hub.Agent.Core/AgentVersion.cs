namespace Hub.Agent.Core;

public static class AgentVersion
{
    public static string Value { get; } = typeof(AgentVersion).Assembly.GetName().Version!.ToString(3);
}
