using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Hub.Agent.Core.Diagnostics;
using Hub.Agent.Core.Support;

namespace Hub.Agent.Core.Scan;

internal sealed record PythonScanHandoff(
    [property: JsonRequired] HashSet<string> Files,
    [property: JsonRequired] JsonObject? Result);

internal sealed class PythonScanOutboxIndex
{
    private sealed record Owner([property: JsonPropertyName("scan_task_id")] JsonElement TaskId);

    private sealed record Envelope(
        [property: JsonPropertyName("payload")] Owner? Payload,
        [property: JsonPropertyName("kind")] JsonElement Kind,
        [property: JsonPropertyName("event_id")] JsonElement EventId,
        [property: JsonPropertyName("task_result")] JsonNode? Result);

    private sealed class Group
    {
        public HashSet<string> Files { get; } = new(StringComparer.Ordinal);
        public bool Python { get; set; }
        public bool Invalid { get; set; }
        public JsonObject? Summary { get; set; }
    }

    private readonly Dictionary<string, Group> _groups = new(StringComparer.Ordinal);

    internal bool Complete { get; private set; } = true;

    internal static PythonScanOutboxIndex Read(IEnumerable<string> paths, AgentLog log, CancellationToken cancellationToken)
    {
        var index = new PythonScanOutboxIndex();
        foreach (var path in paths)
        {
            cancellationToken.ThrowIfCancellationRequested();
            try
            {
                using var stream = File.OpenRead(path);
                var envelope = JsonSerializer.Deserialize<Envelope>(stream);
                if (envelope?.Payload is null)
                {
                    index.Complete = false;
                    continue;
                }

                var taskId = envelope.Payload.TaskId.ValueKind == JsonValueKind.String
                    ? Text.Sanitize(envelope.Payload.TaskId.GetString())
                    : null;
                if (string.IsNullOrEmpty(taskId))
                {
                    continue;
                }

                if (!index._groups.TryGetValue(taskId, out var group))
                {
                    index._groups[taskId] = group = new Group();
                }

                group.Files.Add(Path.GetFileName(path));
                group.Python |= envelope.Result is not null
                                || (envelope.Kind.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined
                                    && envelope.EventId.ValueKind == JsonValueKind.String
                                    && !string.IsNullOrWhiteSpace(envelope.EventId.GetString()));
                if (envelope.Result is null)
                {
                    continue;
                }

                try
                {
                    if (envelope.Result is not JsonObject body
                        || !IsOutboxSummary(body, out _)
                        || (group.Summary is not null && !JsonNode.DeepEquals(body, group.Summary)))
                    {
                        group.Invalid = true;
                    }
                    else
                    {
                        group.Summary ??= body;
                    }
                }
                catch (ArgumentException)
                {
                    group.Invalid = true;
                    log.Warn($"Legacy scan task_result invalid {Path.GetFileName(path)}: duplicate JSON keys cannot be materialized");
                }
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException)
            {
                index.Complete = false;
                log.Warn($"Legacy scan envelope unreadable {Path.GetFileName(path)}: {ex.GetType().Name}");
            }
        }

        return index;
    }

    internal bool MatchesReceipts(IReadOnlyDictionary<string, ScanTaskReceipt> receipts, int fileCount)
        => Complete
           && _groups.Values.Sum(group => group.Files.Count) == fileCount
           && _groups.All(pair => receipts.TryGetValue(pair.Key, out var receipt)
                                  && pair.Value.Files.All(name => receipt.Waiting.Contains(name)
                                      || receipt.Handoff?.Files.Contains(name) == true
                                      || receipt.Accepted?.Contains(name) == true))
           && receipts.Values.All(receipt => receipt.Waiting.Count == 0
               || (_groups.TryGetValue(receipt.TaskId, out var group) && receipt.Waiting.IsSubsetOf(group.Files)));

    internal ScanTaskReceipt? ForTask(string taskId, bool redelivered)
    {
        if (!_groups.TryGetValue(taskId, out var group) || (!redelivered && !group.Python))
        {
            return null;
        }

        var waiting = new HashSet<string>(group.Files, StringComparer.Ordinal);
        if (!group.Python)
        {
            return new ScanTaskReceipt(taskId, null, waiting, "SCAN_INTERRUPTED");
        }

        var valid = !group.Invalid
                    && group.Summary is not null
                    && IsOutboxSummary(group.Summary, out var pending)
                    && pending == group.Files.Count;
        return new ScanTaskReceipt(
            taskId,
            null,
            waiting,
            valid ? string.Empty : "SCAN_INTERRUPTED",
            Handoff: new PythonScanHandoff(group.Files, valid ? group.Summary : null));
    }

    internal static bool IsOutboxSummary(JsonObject body, out int pending)
    {
        pending = 0;
        if (body["phase"] is not JsonValue phase
            || !phase.TryGetValue<string>(out var phaseText)
            || phaseText != "agent_outbox"
            || body["ingest_complete"] is not JsonValue ingestComplete
            || !ingestComplete.TryGetValue<bool>(out var complete)
            || complete
            || !TryInt(body, "outbox_pending", out pending)
            || pending <= 0)
        {
            return false;
        }

        foreach (var key in new[] { "scanned", "queued", "skipped", "deferred", "local_incomplete", "jobs_total" })
        {
            if (!TryInt(body, key, out var value) || value < 0)
            {
                return false;
            }
        }

        return TryInt(body, "persistence_failed", out var persistenceFailed) && persistenceFailed == 0;
    }

    private static bool TryInt(JsonObject body, string key, out int value)
    {
        value = 0;
        return body[key] is JsonValue node && node.TryGetValue(out value);
    }
}
