namespace Hub.Agent.Core.Runtime;

internal sealed class ProfileRefresh(Func<CancellationToken, Task<Dictionary<string, object?>>> collect)
{
    private Task<Dictionary<string, object?>>? _worker;

    internal bool Running => _worker is not null;

    internal void Start(CancellationToken token) => _worker ??= collect(token);

    internal async Task<Dictionary<string, object?>?> WaitAsync(TimeSpan delay, CancellationToken token, InventoryWake? wake = null)
    {
        token.ThrowIfCancellationRequested();
        Task Wait(CancellationToken cancellation) => wake?.DelayAsync(delay, cancellation) ?? Task.Delay(delay, cancellation);
        var worker = _worker;
        if (worker is null)
        {
            await Wait(token).ConfigureAwait(false);
            return null;
        }

        using var delayCancellation = CancellationTokenSource.CreateLinkedTokenSource(token);
        var wait = Wait(delayCancellation.Token);
        if (await Task.WhenAny(worker, wait).ConfigureAwait(false) != worker)
        {
            await wait.ConfigureAwait(false);
            return null;
        }

        delayCancellation.Cancel();
        try
        {
            return await worker.ConfigureAwait(false);
        }
        finally
        {
            _worker = null;
        }
    }

    internal async Task StopAsync()
    {
        var worker = _worker;
        _worker = null;
        if (worker is null)
        {
            return;
        }

        try
        {
            await worker.ConfigureAwait(false);
        }
        catch (Exception)
        {
        }
    }
}
