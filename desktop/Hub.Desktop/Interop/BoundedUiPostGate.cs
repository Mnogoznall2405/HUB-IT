namespace Hub.Desktop.Interop;

/// <summary>
/// Bounded producer/consumer window for posts marshalled onto a UI <see cref="SynchronizationContext"/>.
/// Broker/pipe pump threads can produce chunks far faster than the UI thread drains them; without a
/// window the whole payload piles up as queued UTF-16 callbacks (measured ~21 MiB for one 8 MiB
/// response). The gate makes producers wait once too many posts are in flight — that wait IS the
/// backpressure — while the draining thread itself always bypasses the gate so it can never deadlock
/// against its own queue.
/// </summary>
public sealed class BoundedUiPostGate
{
    private readonly SynchronizationContext? _uiContext;
    private readonly int _uiThreadId;
    private readonly SemaphoreSlim _slots;
    private readonly CancellationTokenSource _disposed = new();

    public BoundedUiPostGate(SynchronizationContext? uiContext, int maxOutstandingPosts, int? uiThreadId = null)
    {
        if (maxOutstandingPosts < 1)
            throw new ArgumentOutOfRangeException(nameof(maxOutstandingPosts));
        _uiContext = uiContext;
        // Reference equality of synchronization contexts is NOT a reliable UI-thread test:
        // nothing guarantees the instance current on the UI thread is the same object the host
        // captured, and a missed bypass deadlocks the drainer against its own queue. The owning
        // host constructs the gate on the draining (UI) thread — it manipulates UI-thread-affine
        // WebView2 objects in the same constructor, so the default capture is correct there;
        // tests pass an explicit id because they construct the gate away from the drainer.
        _uiThreadId = uiThreadId ?? Environment.CurrentManagedThreadId;
        _slots = new SemaphoreSlim(maxOutstandingPosts, maxOutstandingPosts);
    }

    /// <summary>Raised to cancel every waiting producer when the owning host is torn down.</summary>
    public void Dispose() => _disposed.Cancel();

    /// <summary>
    /// Runs <paramref name="post"/> on the UI context. Producers on any other thread block once the
    /// configured number of posts is still queued or executing; the UI thread itself (or the absence
    /// of a context, e.g. in tests) executes inline because no backlog can build ahead of the only
    /// draining thread. Returns false when the host was disposed before the post could be queued.
    /// </summary>
    public bool Post(Action post)
    {
        if (_disposed.IsCancellationRequested)
        {
            return false;
        }

        if (_uiContext is null
            || Environment.CurrentManagedThreadId == _uiThreadId
            || ReferenceEquals(SynchronizationContext.Current, _uiContext))
        {
            post();
            return true;
        }

        try
        {
            _slots.Wait(_disposed.Token);
        }
        catch (OperationCanceledException)
        {
            // The host is being torn down; nothing will drain the queue any more, so dropping the
            // post is the correct shutdown semantic rather than a lost message in a live system.
            return false;
        }

        try
        {
            _uiContext.Post(_ =>
            {
                try
                {
                    post();
                }
                finally
                {
                    _slots.Release();
                }
            }, null);
        }
        catch
        {
            _slots.Release();
            throw;
        }

        return true;
    }
}
