namespace Hub.Agent.Core.Runtime;

internal sealed class InventoryRefresh
{
    private string? _last;
    private long _next;
    internal string? Pending { get; private set; }

    internal bool Request(string? id, long now)
    {
        if (string.IsNullOrEmpty(id) || _last == id || Pending is not null || now < _next)
        {
            return false;
        }

        Pending = id;
        _last = id;
        _next = now + 120;
        return true;
    }

    internal void Complete() => Pending = null;
}
