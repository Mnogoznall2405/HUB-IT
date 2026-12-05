using Hub.Assistant.Preflight.Checks;
using Hub.Assistant.Preflight.Core;
using Xunit;

namespace Hub.Assistant.Preflight.Tests;

public sealed class PipelineOrderingTests
{
    [Fact]
    public void FoundationCatalogUsesDesignSequenceWithDeferredStagesOmitted()
    {
        var ids = PreflightCheckCatalog.CreateFoundationChecks().Select(check => check.Id).ToArray();

        Assert.Equal(
            [
                "environment.inventory",
                "filesystem.acl-probe",
                "appcontainer.profile-probe",
                "isolation.job-pipe-canary",
                "webview2.runtime-detection",
                "network.direct-proxy-canary",
            ],
            ids);
    }

    [Fact]
    public async Task RunnerExecutesChecksSequentiallyInCatalogOrderAndPreservesStructuredResults()
    {
        var executionOrder = new List<string>();
        var first = new RecordingCheck("test.first", executionOrder, CheckOutcome.Passed("first", new Dictionary<string, object?> { ["value"] = 1 }));
        var second = new RecordingCheck("test.second", executionOrder, CheckOutcome.Warning("second", errorCodes: "TEST:WARN"));
        var runner = new PreflightRunner([first, second]);

        var report = await runner.RunAsync(TestContext.Create(), CancellationToken.None);

        Assert.Equal(["test.first", "test.second"], executionOrder);
        Assert.Equal(["test.first", "test.second"], report.Checks.Select(check => check.Id).ToArray());
        Assert.Equal([1, 2], report.Checks.Select(check => check.Ordinal).ToArray());
        Assert.Equal(CheckStatus.Warn, report.OverallStatus);
        Assert.Equal(1, report.Checks[0].Evidence["value"]);
        Assert.Equal("TEST:WARN", Assert.Single(report.Checks[1].ErrorCodes));
        Assert.True(report.Checks.All(check => check.DurationMs >= 0));
    }

    private sealed class RecordingCheck : IPreflightCheck
    {
        private readonly List<string> _executionOrder;
        private readonly CheckOutcome _outcome;

        internal RecordingCheck(string id, List<string> executionOrder, CheckOutcome outcome)
        {
            Id = id;
            _executionOrder = executionOrder;
            _outcome = outcome;
        }

        public string Id { get; }

        public string Name => Id + " name";

        public Task<CheckOutcome> RunAsync(PreflightRunContext context, CancellationToken cancellationToken)
        {
            _executionOrder.Add(Id);
            return Task.FromResult(_outcome);
        }
    }
}
