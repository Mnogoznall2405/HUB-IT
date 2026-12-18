using System.Text.Json;
using Hub.Agent.Core.Inventory;
using Xunit;

namespace Hub.Agent.Tests;

public sealed class SnapshotSectionsTests
{
    [Fact]
    public async Task StalledSectionDoesNotBlockReportOrOverlapWithNextSnapshot()
    {
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var runtime = new Dictionary<string, object?>();
        var first = new Dictionary<string, object?> { ["agent_runtime"] = runtime };
        var sections = new SnapshotSections(first, runtime, _ => { }, TimeSpan.FromMilliseconds(100));
        var report = Task.Run(() =>
        {
            sections.Add("security", () =>
            {
                entered.SetResult();
                release.Task.GetAwaiter().GetResult();
                return "late";
            });
            sections.Add("updates", () => "fresh", TimeSpan.FromSeconds(3));
            return JsonSerializer.SerializeToElement(first);
        });
        try
        {
            await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
            var json = await report.WaitAsync(TimeSpan.FromSeconds(5));
            Assert.False(json.TryGetProperty("security", out _));
            Assert.Equal("fresh", json.GetProperty("updates").GetString());
            Assert.Equal("timeout", json.GetProperty("agent_runtime").GetProperty("collector_skipped")
                .GetProperty("security").GetString());

            var next = new Dictionary<string, object?>();
            var nextRuntime = new Dictionary<string, object?>();
            var retry = new SnapshotSections(next, nextRuntime, _ => { }, TimeSpan.FromSeconds(3));
            var calls = 0;
            retry.Add("security", () => { Interlocked.Increment(ref calls); return "overlap"; });
            Assert.Equal(0, calls);
            Assert.DoesNotContain("security", next);
        }
        finally
        {
            release.TrySetResult();
            await report.WaitAsync(TimeSpan.FromSeconds(5));
        }
    }

    [Fact]
    public void FailedSectionIsOmittedButAValidEmptyResultIsPublishedOnRetry()
    {
        var payload = new Dictionary<string, object?>();
        var warnings = new List<string>();
        var sections = new SnapshotSections(payload, new(), warnings.Add, TimeSpan.FromSeconds(3));
        sections.Add<string[]>("monitors", () => throw new IOException("private fixture contents"));
        Assert.DoesNotContain("monitors", payload);
        Assert.DoesNotContain("private fixture contents", Assert.Single(warnings));

        var retry = new SnapshotSections(payload, new(), warnings.Add, TimeSpan.FromSeconds(3));
        retry.Add("monitors", () => Array.Empty<string>());
        Assert.Empty(Assert.IsType<string[]>(payload["monitors"]));
    }
}
