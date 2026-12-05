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

/// <summary>
/// Launch inside the AppContainer that the current process already runs in. This is not a
/// general-purpose process launcher: the caller must execute inside the intended container,
/// the executable must already be trusted by the host layout, and WritableRoot is the only
/// tree in which the working directory is accepted. The child token is verified to carry the
/// same package SID before its primary thread is resumed.
/// </summary>
public sealed record SameAppContainerProcessLaunchOptions
{
    public required string ExecutablePath { get; init; }
    public IReadOnlyList<string> Arguments { get; init; } = [];
    public required string WorkingDirectory { get; init; }
    public required string WritableRoot { get; init; }
    public IReadOnlyDictionary<string, string?> EnvironmentVariables { get; init; } =
        new Dictionary<string, string?>(StringComparer.OrdinalIgnoreCase);
    public required AgentIsolationLimits Limits { get; init; }
    public IsolatedProcessPipeSet? StandardPipes { get; init; }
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

    // when set, every process in the job runs at below-normal scheduling priority: batch
    // compute (the OCR worker is the motivating case) yields to any foreground interactive
    // work instead of competing with it. measured on the research bench: foreground thread
    // scheduling stalls collapse from p99/max 34.5ms (normal priority) to the 0.5ms timer
    // floor while OCR wall-time throughput is unchanged on an otherwise idle machine.

    public bool BelowNormalPriority { get; init; }
}
