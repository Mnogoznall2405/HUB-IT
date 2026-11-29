namespace Hub.AgentIsolation;

public sealed record IsolatedProcessLaunchOptions
{
    public required string ExecutablePath { get; init; }
    public IReadOnlyList<string> Arguments { get; init; } = [];
    public string? WorkingDirectory { get; init; }
    public IReadOnlyDictionary<string, string?> EnvironmentVariables { get; init; } =
        new Dictionary<string, string?>(StringComparer.OrdinalIgnoreCase);
    public required AgentIsolationLimits Limits { get; init; }
    public AgentChildProcessPolicy ChildProcessPolicy { get; init; } = AgentChildProcessPolicy.Restricted;
}

public sealed record AgentIsolationLimits
{
    public required int ActiveProcessLimit { get; init; }
    public required long ProcessMemoryLimitBytes { get; init; }
    public required long JobMemoryLimitBytes { get; init; }
    public required TimeSpan PerProcessUserTimeLimit { get; init; }
    public required TimeSpan PerJobUserTimeLimit { get; init; }
}

public enum AgentChildProcessPolicy
{
    Restricted = 0,
    Allowed = 1,
}
