using Xunit;
using Hub.AgentTools;

namespace Hub.AgentTools.Tests;

public sealed class AgentToolsIdleWatchdogTests
{
    private static readonly TimeSpan Window = TimeSpan.FromMinutes(10);

    [Fact]
    public void FreshTrackerIsNotIdle()
    {
        var clock = new ManualTimeProvider();
        var tracker = new AgentToolsActivityTracker(clock);

        Assert.False(tracker.IsIdleFor(Window));
    }

    [Fact]
    public void TrackerIsIdleAfterWindowWithoutActivity()
    {
        var clock = new ManualTimeProvider();
        var tracker = new AgentToolsActivityTracker(clock);

        clock.Advance(Window + TimeSpan.FromSeconds(1));

        Assert.True(tracker.IsIdleFor(Window));
    }

    [Fact]
    public void ActivityResetsTheIdleWindow()
    {
        var clock = new ManualTimeProvider();
        var tracker = new AgentToolsActivityTracker(clock);

        clock.Advance(Window - TimeSpan.FromMinutes(1));
        tracker.RecordActivity();
        clock.Advance(Window - TimeSpan.FromMinutes(1));

        Assert.False(tracker.IsIdleFor(Window));
    }

    [Fact]
    public void InFlightCallBlocksIdleEvenWhenInputIsSilent()
    {
        var clock = new ManualTimeProvider();
        var tracker = new AgentToolsActivityTracker(clock);

        tracker.EnterCall();
        clock.Advance(Window * 3);

        Assert.False(tracker.IsIdleFor(Window));
    }

    [Fact]
    public void CallExitRestartsTheIdleWindow()
    {
        var clock = new ManualTimeProvider();
        var tracker = new AgentToolsActivityTracker(clock);

        tracker.EnterCall();
        clock.Advance(Window * 2);
        tracker.ExitCall();
        clock.Advance(Window - TimeSpan.FromMinutes(1));

        Assert.False(tracker.IsIdleFor(Window));

        clock.Advance(TimeSpan.FromMinutes(2));

        Assert.True(tracker.IsIdleFor(Window));
    }

    [Fact]
    public async Task WatchdogInitiatesShutdownOnlyAfterIdleWindow()
    {
        var clock = new ManualTimeProvider();
        var tracker = new AgentToolsActivityTracker(clock);
        var watchdog = new AgentToolsIdleWatchdog(tracker, Window, TimeSpan.FromMilliseconds(1));
        var shutdowns = 0;

        var triggered = await watchdog.RunOnceAsync(() =>
        {
            shutdowns++;
            return Task.CompletedTask;
        }, CancellationToken.None);

        Assert.False(triggered);
        Assert.Equal(0, shutdowns);

        clock.Advance(Window + TimeSpan.FromSeconds(1));

        triggered = await watchdog.RunOnceAsync(() =>
        {
            shutdowns++;
            return Task.CompletedTask;
        }, CancellationToken.None);

        Assert.True(triggered);
        Assert.Equal(1, shutdowns);
    }

    [Fact]
    public async Task WatchdogKeepsPollingWhileActive()
    {
        var clock = new ManualTimeProvider();
        var tracker = new AgentToolsActivityTracker(clock);
        var watchdog = new AgentToolsIdleWatchdog(tracker, Window, TimeSpan.FromMilliseconds(1));
        var shutdowns = 0;
        using var cancellation = new CancellationTokenSource(TimeSpan.FromSeconds(10));

        clock.Advance(Window + TimeSpan.FromSeconds(1));
        tracker.RecordActivity();

        var run = watchdog.RunAsync(() =>
        {
            shutdowns++;
            return Task.CompletedTask;
        }, cancellation.Token);

        clock.Advance(Window + TimeSpan.FromSeconds(1));

        await run;

        Assert.Equal(1, shutdowns);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("0")]
    [InlineData("-5")]
    [InlineData("not-a-number")]
    public void ParseIdleWindowMinutesDisabledValues(string? value)
    {
        Assert.Null(AgentToolsIdleWatchdog.ParseIdleWindowMinutes(value));
    }

    [Theory]
    [InlineData("10", 10)]
    [InlineData("0.5", 0.5)]
    public void ParseIdleWindowMinutesEnabledValues(string value, double expectedMinutes)
    {
        Assert.Equal(TimeSpan.FromMinutes(expectedMinutes), AgentToolsIdleWatchdog.ParseIdleWindowMinutes(value));
    }

    private sealed class ManualTimeProvider : TimeProvider
    {
        private DateTimeOffset _now = new(2026, 12, 8, 12, 0, 0, TimeSpan.Zero);
        private long _timestamp;

        public override DateTimeOffset GetUtcNow() => _now;

        public override long GetTimestamp() => _timestamp;

        public override long TimestampFrequency => TimeSpan.TicksPerSecond;

        public void Advance(TimeSpan delta)
        {
            _now += delta;
            _timestamp += delta.Ticks;
        }
    }
}
