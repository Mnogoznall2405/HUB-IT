namespace Hub.AgentTools;

/// <summary>
/// Process-wide activity accounting for the idle shutdown watchdog. Two signals matter:
/// inbound MCP bytes (any request or notification arriving over stdin) and in-flight tool
/// calls. A long-running tool call produces no stdin traffic while it executes, so the
/// in-flight counter is the load-bearing half; recording activity again at call exit also
/// guarantees the response window is fully inside the idle grace period.
/// </summary>
public sealed class AgentToolsActivityTracker
{
    private readonly TimeProvider _timeProvider;
    private long _lastActivityTimestamp;
    private int _inFlightCalls;

    public AgentToolsActivityTracker(TimeProvider timeProvider)
    {
        _timeProvider = timeProvider ?? throw new ArgumentNullException(nameof(timeProvider));
        _lastActivityTimestamp = timeProvider.GetTimestamp();
    }

    public int InFlightCalls => Volatile.Read(ref _inFlightCalls);

    public void RecordActivity() => Volatile.Write(ref _lastActivityTimestamp, _timeProvider.GetTimestamp());

    public void EnterCall()
    {
        Interlocked.Increment(ref _inFlightCalls);
        RecordActivity();
    }

    public void ExitCall()
    {
        RecordActivity();
        Interlocked.Decrement(ref _inFlightCalls);
    }

    public bool IsIdleFor(TimeSpan window)
    {
        if (Volatile.Read(ref _inFlightCalls) != 0)
        {
            return false;
        }

        return _timeProvider.GetElapsedTime(Volatile.Read(ref _lastActivityTimestamp)) >= window;
    }
}
