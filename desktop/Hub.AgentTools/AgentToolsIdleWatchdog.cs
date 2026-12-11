namespace Hub.AgentTools;

/// <summary>
/// Polls the activity tracker and initiates process shutdown once the server has been idle
/// for the configured window. The shutdown path is deliberate: stdin/stdout close exactly as
/// they do when the parent stops the transport, so the host observes a normal disconnect.
/// Nothing here runs unless explicitly enabled through configuration — restarting the server
/// on demand requires a host runtime whose MCP resilience contract retains tools across a
/// disconnect and revives the connection when a call needs it.
/// </summary>
public sealed class AgentToolsIdleWatchdog
{
    private readonly AgentToolsActivityTracker _tracker;
    private readonly TimeSpan _window;
    private readonly TimeSpan _checkInterval;

    public AgentToolsIdleWatchdog(AgentToolsActivityTracker tracker, TimeSpan window, TimeSpan? checkInterval = null)
    {
        _tracker = tracker ?? throw new ArgumentNullException(nameof(tracker));
        if (window <= TimeSpan.Zero)
        {
            throw new ArgumentOutOfRangeException(nameof(window), "The idle window must be positive.");
        }

        _window = window;
        _checkInterval = checkInterval ?? TimeSpan.FromSeconds(15);
    }

    public async Task<bool> RunOnceAsync(Func<Task> initiateShutdown, CancellationToken cancellationToken)
    {
        await Task.Delay(_checkInterval, cancellationToken).ConfigureAwait(false);
        if (!_tracker.IsIdleFor(_window))
        {
            return false;
        }

        await initiateShutdown().ConfigureAwait(false);
        return true;
    }

    public async Task RunAsync(Func<Task> initiateShutdown, CancellationToken cancellationToken)
    {
        while (!cancellationToken.IsCancellationRequested)
        {
            try
            {
                if (await RunOnceAsync(initiateShutdown, cancellationToken).ConfigureAwait(false))
                {
                    return;
                }
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                return;
            }
        }
    }

    public static TimeSpan? ParseIdleWindowMinutes(string? value)
    {
        if (string.IsNullOrWhiteSpace(value))
        {
            return null;
        }

        // Reject non-finite and out-of-range input before touching TimeSpan: Infinity,
        // 1e309 (parses as Infinity) and huge finite values all pass double.TryParse but
        // throw or overflow in TimeSpan.FromMinutes — a malformed env var must disable the
        // watchdog, never crash the server. One week covers every operational use.
        if (!double.TryParse(value, System.Globalization.NumberStyles.Float,
                System.Globalization.CultureInfo.InvariantCulture, out var minutes)
            || !double.IsFinite(minutes)
            || minutes <= 0
            || minutes > 10080)
        {
            return null;
        }

        return TimeSpan.FromMinutes(minutes);
    }
}
