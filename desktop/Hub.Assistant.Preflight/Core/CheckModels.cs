namespace Hub.Assistant.Preflight.Core;

public sealed record CheckOutcome(
    CheckStatus Status,
    string Detail,
    IReadOnlyDictionary<string, object?>? Evidence = null,
    IReadOnlyList<string>? ErrorCodes = null)
{
    public static CheckOutcome Passed(string detail, IReadOnlyDictionary<string, object?>? evidence = null)
    {
        return new CheckOutcome(CheckStatus.Pass, detail, evidence);
    }

    public static CheckOutcome Warning(string detail, IReadOnlyDictionary<string, object?>? evidence = null, params string[] errorCodes)
    {
        return new CheckOutcome(CheckStatus.Warn, detail, evidence, errorCodes);
    }

    public static CheckOutcome Failed(string detail, IReadOnlyDictionary<string, object?>? evidence = null, params string[] errorCodes)
    {
        return new CheckOutcome(CheckStatus.Fail, detail, evidence, errorCodes);
    }

    public static CheckOutcome BlockedByPolicy(string detail, IReadOnlyDictionary<string, object?>? evidence = null, params string[] errorCodes)
    {
        return new CheckOutcome(CheckStatus.Blocked, detail, evidence, errorCodes);
    }

    public static CheckOutcome Skip(string detail, IReadOnlyDictionary<string, object?>? evidence = null)
    {
        return new CheckOutcome(CheckStatus.Skipped, detail, evidence);
    }
}

public sealed record CheckResult
{
    public required int Ordinal { get; init; }
    public required string Id { get; init; }
    public required string Name { get; init; }
    public required CheckStatus Status { get; init; }
    public required string Detail { get; init; }
    public required long DurationMs { get; init; }
    public IReadOnlyList<string> ErrorCodes { get; init; } = [];
    public IReadOnlyDictionary<string, object?> Evidence { get; init; } = new Dictionary<string, object?>(StringComparer.Ordinal);
}

public sealed record ToolInfo
{
    public required string Name { get; init; }
    public required string Version { get; init; }
    public required string Runtime { get; init; }
    public required string ProcessArchitecture { get; init; }
}

public sealed record FollowUpGap
{
    public required string Id { get; init; }
    public required string Reason { get; init; }
    public required int DesignSequence { get; init; }
}

public sealed record PreflightReport
{
    public required int SchemaVersion { get; init; }
    public required ToolInfo Tool { get; init; }
    public required DateTimeOffset StartedAtUtc { get; init; }
    public required DateTimeOffset CompletedAtUtc { get; init; }
    public required long DurationMs { get; init; }
    public required CheckStatus OverallStatus { get; init; }
    public required string OutputDirectory { get; init; }
    public required IReadOnlyList<string> RequestedHosts { get; init; }
    public required IReadOnlyList<CheckResult> Checks { get; init; }
    public required IReadOnlyList<FollowUpGap> FollowUps { get; init; }
}
