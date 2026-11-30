namespace Hub.AgentIsolation;

public sealed record IsolatedProcessLaunchOptions
{
    public required IsolatedRuntimeExecutable Executable { get; init; }
    public IReadOnlyList<string> Arguments { get; init; } = [];
    public string? WorkingDirectory { get; init; }
    public IReadOnlyDictionary<string, string?> EnvironmentVariables { get; init; } =
        new Dictionary<string, string?>(StringComparer.OrdinalIgnoreCase);
    public required AgentIsolationLimits Limits { get; init; }
    public required AppContainerSession AppContainer { get; init; }
    public IsolatedProcessPipeSet? StandardPipes { get; init; }
    public AppContainerIsolationMode AppContainerMode { get; init; } = AppContainerIsolationMode.LessPrivilege;
}

public enum AppContainerIsolationMode
{
    LessPrivilege,
    Standard,
}

public sealed record AgentIsolationLimits
{
    public required int ActiveProcessLimit { get; init; }
    public required long ProcessMemoryLimitBytes { get; init; }
    public required long JobMemoryLimitBytes { get; init; }
    public required TimeSpan PerProcessUserTimeLimit { get; init; }
    public required TimeSpan PerJobUserTimeLimit { get; init; }
}
