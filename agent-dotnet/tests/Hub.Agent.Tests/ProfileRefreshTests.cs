using Hub.Agent.Core.Diagnostics;
using Hub.Agent.Core.Inventory.Collectors;
using Hub.Agent.Core.Runtime;
using Hub.Agent.Core.Support;
using Xunit;

namespace Hub.Agent.Tests;

public sealed class ProfileRefreshTests : IDisposable
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), "hub-profile-tests", Guid.NewGuid().ToString("N"));

    [Fact]
    public async Task RunningRefreshIsSingleOwnerAndResultIsConsumedOnce()
    {
        var pending = new TaskCompletionSource<Dictionary<string, object?>>(TaskCreationOptions.RunContinuationsAsynchronously);
        var calls = 0;
        var refresh = new ProfileRefresh(_ =>
        {
            calls++;
            return pending.Task;
        });
        refresh.Start(CancellationToken.None);
        refresh.Start(CancellationToken.None);

        Assert.True(refresh.Running);
        Assert.Null(await refresh.WaitAsync(TimeSpan.Zero, CancellationToken.None));
        Assert.Equal(1, calls);

        var expected = new Dictionary<string, object?> { ["collected_at"] = 123L };
        pending.SetResult(expected);
        Assert.Same(expected, await refresh.WaitAsync(TimeSpan.FromSeconds(5), CancellationToken.None));
        Assert.False(refresh.Running);
        Assert.Null(await refresh.WaitAsync(TimeSpan.Zero, CancellationToken.None));
    }

    [Fact]
    public async Task CancellationStopsOutstandingWorker()
    {
        using var cancellation = new CancellationTokenSource();
        var refresh = new ProfileRefresh(async token =>
        {
            await Task.Delay(Timeout.InfiniteTimeSpan, token);
            return new Dictionary<string, object?>();
        });
        refresh.Start(cancellation.Token);
        var wait = refresh.WaitAsync(TimeSpan.FromMinutes(1), cancellation.Token);

        cancellation.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => wait);
        await refresh.StopAsync();
        Assert.False(refresh.Running);
    }

    [Fact]
    public async Task FailureIsConsumedOnceAndRefreshCanRetry()
    {
        var calls = 0;
        var expected = new Dictionary<string, object?> { ["collected_at"] = 42L };
        var refresh = new ProfileRefresh(_ => ++calls == 1
            ? Task.FromException<Dictionary<string, object?>>(new InvalidOperationException())
            : Task.FromResult(expected));
        refresh.Start(CancellationToken.None);

        await Assert.ThrowsAsync<InvalidOperationException>(() => refresh.WaitAsync(TimeSpan.FromSeconds(5), CancellationToken.None));
        Assert.False(refresh.Running);
        Assert.Null(await refresh.WaitAsync(TimeSpan.Zero, CancellationToken.None));
        refresh.Start(CancellationToken.None);
        Assert.Same(expected, await refresh.WaitAsync(TimeSpan.FromSeconds(5), CancellationToken.None));
        Assert.Equal(2, calls);
        Assert.False(refresh.Running);
    }

    [Fact]
    public void SharedProfileDeadlineStopsLaterSiblingWithPartialData()
    {
        var profile = CreateProfile("first");
        var clock = new ManualClock(stepMilliseconds: 200);
        var result = ProfileSizesCollector.Measure(
            new[] { profile }, Limits(profileSeconds: 1, totalSeconds: 10), 100, clock, CancellationToken.None);

        var item = Assert.Single(Assert.IsType<List<Dictionary<string, object?>>>(result["profiles"]));
        Assert.True(Assert.IsType<bool>(item["partial"]));
        Assert.Contains("timeout", Assert.IsType<List<string>>(item["partial_reasons"]));
        Assert.True(Assert.IsType<long>(item["total_size_bytes"]) > 0);
        var folders = Assert.IsType<List<Dictionary<string, object?>>>(item["top_level_folders"]);
        Assert.Equal(2, folders.Count);
        Assert.Contains(folders, folder => folder["name"] as string == "a" && (long)folder["size_bytes"]! > 0);
        Assert.Contains(folders, folder => folder["name"] as string == "b" && folder["partial"] is true);
    }

    [Fact]
    public void TotalDeadlineIsSharedAcrossProfiles()
    {
        var first = CreateProfile("first");
        var second = CreateProfile("second");
        var clock = new ManualClock();
        IEnumerable<string> Paths()
        {
            yield return first;
            clock.Advance(TimeSpan.FromMilliseconds(1500));
            yield return second;
        }

        var result = ProfileSizesCollector.Measure(Paths(), Limits(profileSeconds: 10, totalSeconds: 1), 100, clock, CancellationToken.None);

        var item = Assert.Single(Assert.IsType<List<Dictionary<string, object?>>>(result["profiles"]));
        Assert.Equal(first, item["profile_path"]);
        Assert.True(Assert.IsType<long>(item["total_size_bytes"]) > 0);
        Assert.True(Assert.IsType<bool>(result["partial"]));
        Assert.Contains("total_timeout", Assert.IsType<List<string>>(result["partial_reasons"]));
        Assert.True(Assert.IsType<long>(result["duration_ms"]) >= 1500);
    }

    [Fact]
    public void TotalDeadlineIncludesLazyProfileEnumeration()
    {
        var profile = CreateProfile("first");
        var clock = new ManualClock();
        IEnumerable<string> Paths()
        {
            clock.Advance(TimeSpan.FromMilliseconds(1500));
            yield return profile;
        }

        var result = ProfileSizesCollector.Measure(Paths(), Limits(profileSeconds: 10, totalSeconds: 1), 100, clock, CancellationToken.None);

        Assert.Empty(Assert.IsType<List<Dictionary<string, object?>>>(result["profiles"]));
        Assert.True(Assert.IsType<bool>(result["partial"]));
        Assert.Contains("total_timeout", Assert.IsType<List<string>>(result["partial_reasons"]));
        Assert.True(Assert.IsType<long>(result["duration_ms"]) >= 1500);
    }

    [Fact]
    public void MeasurePropagatesCancellationDuringTraversal()
    {
        var profile = CreateProfile("first");
        using var cancellation = new CancellationTokenSource();
        var clock = new ManualClock(onRead: count =>
        {
            if (count == 4)
            {
                cancellation.Cancel();
            }
        });

        Assert.Throws<OperationCanceledException>(() => ProfileSizesCollector.Measure(
            new[] { profile }, Limits(profileSeconds: 10, totalSeconds: 20), 100, clock, cancellation.Token));
    }

    [Fact]
    public void CacheRefreshRespectsTtlFutureTimestampAndLimits()
    {
        var paths = new AgentPaths(_root).EnsureWritable();
        using var log = AgentLog.Create(Path.Combine(_root, "test.log"), mirrorToConsole: false);
        var cached = ProfileSizesCollector.Collect(paths, log, allowScan: false, persistState: false);
        const long now = 2_000_000;
        cached["collected_at"] = now - 86_399;
        Assert.False(ProfileSizesCollector.NeedsRefresh(cached, now));

        cached["collected_at"] = now - 86_400;
        Assert.True(ProfileSizesCollector.NeedsRefresh(cached, now));
        cached["collected_at"] = now + 1;
        Assert.True(ProfileSizesCollector.NeedsRefresh(cached, now));
        cached["collected_at"] = 0L;
        Assert.True(ProfileSizesCollector.NeedsRefresh(cached, now));

        cached["collected_at"] = now;
        var limits = Assert.IsType<Dictionary<string, object?>>(cached["limits"]);
        limits["max_profiles"] = 999;
        Assert.True(ProfileSizesCollector.NeedsRefresh(cached, now));
    }

    private string CreateProfile(string name)
    {
        var profile = Path.Combine(_root, name);
        foreach (var folder in new[] { "a", "b" })
        {
            var path = Path.Combine(profile, folder);
            Directory.CreateDirectory(path);
            File.WriteAllText(Path.Combine(path, "data.txt"), folder);
        }

        return profile;
    }

    private static Dictionary<string, object?> Limits(int profileSeconds, int totalSeconds) => new()
    {
        ["profile_budget_sec"] = profileSeconds,
        ["total_budget_sec"] = totalSeconds,
        ["max_entries_per_profile"] = 100,
        ["max_profiles"] = 50,
    };

    private sealed class ManualClock(long stepMilliseconds = 0, Action<int>? onRead = null) : TimeProvider
    {
        private long _milliseconds;
        private int _reads;

        public override long TimestampFrequency => 1000;

        public override long GetTimestamp()
        {
            onRead?.Invoke(++_reads);
            var current = _milliseconds;
            _milliseconds += stepMilliseconds;
            return current;
        }

        public void Advance(TimeSpan amount) => _milliseconds += (long)amount.TotalMilliseconds;
    }

    public void Dispose()
    {
        if (Directory.Exists(_root))
        {
            Directory.Delete(_root, recursive: true);
        }
    }
}
