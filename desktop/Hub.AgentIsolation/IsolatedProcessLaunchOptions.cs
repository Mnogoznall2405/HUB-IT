namespace Hub.AgentIsolation;

public sealed record IsolatedProcessLaunchOptions
{
    public required IsolatedRuntimeExecutable Executable { get; init; }
    public IReadOnlyList<string> Arguments { get; init; } = [];
    public string? WorkingDirectory { get; init; }
    /// <summary>
    /// Explicit host-managed persistent root outside the ephemeral AppContainer profile. When set,
    /// the working directory may be inside this root instead of the profile. This grants no access
    /// by itself: the AppContainer package SID still needs an explicit ACL grant on the content,
    /// and the OS denies everything else.
    /// </summary>
    public string? PersistentWorkspaceRoot { get; init; }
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
