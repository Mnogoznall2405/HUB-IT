using System.Collections.Concurrent;

namespace Hub.Agent.Core.Inventory;

internal sealed class SnapshotSections(
    Dictionary<string, object?> payload,
    Dictionary<string, object?> runtime,
    Action<string> warn,
    TimeSpan budget)
{
    // A timed-out Windows provider can keep running. Never start a second
    // copy for the same section, or let a late result mutate a sent report.
    private static readonly ConcurrentDictionary<string, byte> Running = new();
    private readonly Dictionary<string, string> _skipped = new();

    internal T? Add<T>(string name, Func<T> collect, TimeSpan? timeout = null, Dictionary<string, object?>? target = null) where T : class
    {
        if (!Running.TryAdd(name, 0))
        {
            Skip(name, "busy");
            return null;
        }

        var task = Task.Run(() => Run(name, collect));
        if (!task.Wait(timeout ?? budget))
        {
            Skip(name, "timeout");
            return null;
        }

        var (value, error) = task.GetAwaiter().GetResult();
        if (value is null)
        {
            Skip(name, error ?? "unavailable");
            return null;
        }

        (target ?? payload)[name] = value;
        return value;
    }

    private static (T? Value, string? Error) Run<T>(string name, Func<T> collect) where T : class
    {
        try { return (collect(), null); }
        catch (Exception ex) { return (null, ex.GetType().Name); }
        finally { Running.TryRemove(name, out _); }
    }

    internal void Skip(string name, string reason)
    {
        _skipped[name] = reason;
        runtime["collector_skipped"] = _skipped;
        warn($"Inventory section skipped: {name} ({reason})");
    }
}
