using System.Text.Json;
using Hub.Agent.Core.Transport;

namespace Hub.Agent.Core.Spool;

// Only the previous foreground send can be observed when building a new report.
internal sealed class InventoryDelivery
{
    private long? _ack;
    private long? _failure;
    private string? _error;
    private string? _outcome;

    internal void Record(SendResult result, long now)
    {
        if (result.Success)
        {
            _outcome = result.StaleIgnored ? "stale" : "ack";
            if (!result.StaleIgnored) _ack = now;
            return;
        }
        _outcome = "failed";
        _failure = now;
        _error = result.Status switch
        {
            401 or 403 => "access",
            409 => "conflict",
            413 => "size",
            429 => "busy",
            >= 500 => "server",
            _ => result.Error switch
            {
                "INVALID_ACK" => "invalid_ack",
                "API_KEY_EMPTY" => "configuration",
                "ENQUEUE" or "QUEUE" => "queue",
                "TaskCanceledException" or "TimeoutException" => "timeout",
                _ => result.Status.HasValue ? "http" : "network",
            },
        };
    }

    internal object Snapshot(long now) => new
    {
        sampled_at = now,
        outcome = _outcome,
        last_ack_at = _ack,
        last_failure_at = _failure,
        reason = _error,
    };

    internal void Restore(string statusPath, long now)
    {
        try
        {
            var file = new FileInfo(statusPath);
            if (!file.Exists || file.Length > 32768) return;
            using var doc = JsonDocument.Parse(File.ReadAllText(statusPath));
            if (!doc.RootElement.TryGetProperty("inventory_delivery", out var data)) return;
            long? Stamp(string name) => data.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.Number
                && value.TryGetInt64(out var at) && at > 0 && at <= now ? at : null;
            var outcome = data.GetProperty("outcome").GetString();
            var reason = data.GetProperty("reason").GetString();
            var ack = Stamp("last_ack_at");
            var failure = Stamp("last_failure_at");
            if (outcome is not ("ack" or "failed" or "stale") || (outcome == "ack" && ack is null)
                || (outcome == "failed" && failure is null)) return;
            _ack = ack;
            _failure = failure;
            _outcome = outcome;
            _error = failure.HasValue && reason is ("access" or "conflict" or "size" or "busy" or "server" or "invalid_ack"
                or "configuration" or "queue" or "timeout" or "http" or "network") ? reason : null;
        }
        catch (Exception) { /* A missing or obsolete status file cannot block collection. */ }
    }
}
