using System.Text.Json;
using Hub.Assistant.Preflight.Core;
using Xunit;

namespace Hub.Assistant.Preflight.Tests;

public sealed class ReportSchemaTests
{
    [Fact]
    public void SerializedReportUsesStableCamelCaseSchemaAndLowercaseStatuses()
    {
        var report = new PreflightReport
        {
            SchemaVersion = 1,
            Tool = new ToolInfo
            {
                Name = "HUBIT.Assistant.Preflight",
                Version = "test",
                Runtime = ".NET test",
                ProcessArchitecture = "X64",
            },
            StartedAtUtc = new DateTimeOffset(2026, 1, 2, 3, 4, 5, TimeSpan.Zero),
            CompletedAtUtc = new DateTimeOffset(2026, 1, 2, 3, 4, 6, TimeSpan.Zero),
            DurationMs = 1000,
            OverallStatus = CheckStatus.Warn,
            OutputDirectory = "C:\\out",
            RequestedHosts = ["example.test"],
            Checks =
            [
                new CheckResult
                {
                    Ordinal = 1,
                    Id = "example.check",
                    Name = "Example",
                    Status = CheckStatus.Warn,
                    Detail = "detail",
                    DurationMs = 12,
                    ErrorCodes = ["EXAMPLE:1"],
                    Evidence = new Dictionary<string, object?> { ["answer"] = 42 },
                },
            ],
            FollowUps =
            [
                new FollowUpGap
                {
                    Id = "follow.up",
                    Reason = "reason",
                    DesignSequence = 99,
                },
            ],
        };

        using var document = JsonDocument.Parse(PreflightReportWriter.Serialize(report));
        var root = document.RootElement;
        Assert.Equal(1, root.GetProperty("schemaVersion").GetInt32());
        Assert.False(root.TryGetProperty("SchemaVersion", out _));
        Assert.Equal("warn", root.GetProperty("overallStatus").GetString());
        var check = root.GetProperty("checks")[0];
        Assert.Equal("example.check", check.GetProperty("id").GetString());
        Assert.Equal("warn", check.GetProperty("status").GetString());
        Assert.Equal(12, check.GetProperty("durationMs").GetInt64());
        Assert.Equal("EXAMPLE:1", check.GetProperty("errorCodes")[0].GetString());
        Assert.Equal(42, check.GetProperty("evidence").GetProperty("answer").GetInt32());
        Assert.Equal("follow.up", root.GetProperty("followUps")[0].GetProperty("id").GetString());
    }

    [Fact]
    public void ExitCodeContractMapsPassAndWarnToZeroAndFailureStatesToTwo()
    {
        Assert.Equal(0, PreflightRunner.ExitCodeFor(CheckStatus.Pass));
        Assert.Equal(0, PreflightRunner.ExitCodeFor(CheckStatus.Warn));
        Assert.Equal(2, PreflightRunner.ExitCodeFor(CheckStatus.Fail));
        Assert.Equal(2, PreflightRunner.ExitCodeFor(CheckStatus.Blocked));
    }
}
