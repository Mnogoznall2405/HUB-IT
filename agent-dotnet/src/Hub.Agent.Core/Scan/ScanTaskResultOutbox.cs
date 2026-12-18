using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Hub.Agent.Core.Diagnostics;
using Hub.Agent.Core.Support;

namespace Hub.Agent.Core.Scan;

internal sealed record ScanTaskReceipt(
    [property: JsonRequired] string TaskId,
    [property: JsonRequired] ScanRunStats? Stats,
    [property: JsonRequired] HashSet<string> Waiting,
    [property: JsonRequired] string Error = "",
    [property: JsonRequired] bool Announced = false,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] PythonScanHandoff? Handoff = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] HashSet<string>? Accepted = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] ScanResolutions? Resolutions = null);

internal sealed class ScanTaskResultOutbox
{
    private readonly string _root;
    private readonly AgentLog _log;

    public ScanTaskResultOutbox(string scanAgentRoot, AgentLog log)
    {
        _root = Path.Combine(scanAgentRoot, "outbox", "task_results");
        _log = log;
    }

    internal static string FileNameFor(string taskId)
        => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(taskId))) + ".json";

    private string PathFor(string taskId) => Path.Combine(_root, FileNameFor(taskId));

    internal void Save(ScanTaskReceipt receipt)
        => AtomicFile.WriteAllText(PathFor(receipt.TaskId), JsonSerializer.Serialize(receipt));

    internal bool Exists(string taskId) => File.Exists(PathFor(taskId));

    internal bool HasMarkers() => Directory.Exists(_root) && Directory.EnumerateFiles(_root, "*.json").Any();

    internal void Remove(string taskId)
    {
        try
        {
            File.Delete(PathFor(taskId));
        }
        catch (Exception ex)
        {
            _log.Warn($"Scan task result marker delete failed: {ex.Message}");
        }
    }

    internal Dictionary<string, ScanTaskReceipt> Load(out HashSet<string> corruptFileNames)
    {
        corruptFileNames = new HashSet<string>(StringComparer.Ordinal);
        var receipts = new Dictionary<string, ScanTaskReceipt>(StringComparer.Ordinal);
        if (!Directory.Exists(_root))
        {
            return receipts;
        }

        foreach (var path in Directory.EnumerateFiles(_root, "*.json").OrderBy(value => value, StringComparer.Ordinal))
        {
            ScanTaskReceipt? receipt = null;
            try
            {
                using var stream = File.OpenRead(path);
                var candidate = JsonSerializer.Deserialize<ScanTaskReceipt>(stream);
                if (IsValid(candidate, Path.GetFileName(path)))
                {
                    receipt = candidate;
                }
            }
            catch (Exception ex)
            {
                _log.Warn($"Scan task result marker unreadable {Path.GetFileName(path)}: {ex.GetType().Name}");
            }

            if (receipt is null)
            {
                corruptFileNames.Add(Path.GetFileName(path));
                _log.Warn($"Scan task result marker retained as corrupt: {Path.GetFileName(path)}");
                continue;
            }

            receipts[receipt.TaskId] = receipt;
        }

        return receipts;
    }

    private static bool IsValid(ScanTaskReceipt? receipt, string fileName)
    {
        if (receipt is null
            || string.IsNullOrEmpty(receipt.TaskId)
            || receipt.Error is null
            || receipt.Waiting is null
            || !string.Equals(fileName, FileNameFor(receipt.TaskId), StringComparison.Ordinal))
        {
            return false;
        }

        if (!receipt.Waiting.All(ValidName))
        {
            return false;
        }

        if (receipt.Accepted is { } accepted
            && (receipt.Handoff is not null
                || !accepted.All(ValidName)
                || receipt.Waiting.Overlaps(accepted)))
        {
            return false;
        }

        if (receipt.Resolutions is { } resolutions)
        {
            if (receipt.Handoff is not null
                || resolutions.Deleted is null
                || resolutions.Cleaned is null
                || !resolutions.Deleted.All(item => ValidResolution(item) && item.CurrentFileHash is null)
                || !resolutions.Cleaned.All(item => ValidResolution(item)
                                                    && item.SourceKind == "text"
                                                    && !string.IsNullOrWhiteSpace(item.CurrentFileHash)))
            {
                return false;
            }
        }

        if (receipt.Handoff is { } source)
        {
            return receipt.Stats is null
                   && source.Files is { Count: > 0 }
                   && source.Files.All(ValidName)
                   && receipt.Waiting.IsSubsetOf(source.Files)
                   && (source.Result is null
                       ? receipt.Error.Length != 0
                       : PythonScanOutboxIndex.IsOutboxSummary(source.Result, out var pending)
                         && pending == source.Files.Count);
        }

        if (receipt.Stats is null)
        {
            return receipt.Error.Length != 0;
        }

        var stats = receipt.Stats;
        if (string.IsNullOrEmpty(stats.Phase)
            || stats.Phase is not ("completed" or "failed")
            || stats.Scanned < 0
            || stats.Queued < 0
            || stats.Skipped < 0
            || stats.AnalysisIncomplete < 0
            || stats.Incidents < 0)
        {
            return false;
        }

        return receipt.Waiting.Count <= stats.Queued
               && (receipt.Accepted is null || receipt.Accepted.Count <= stats.Queued - receipt.Waiting.Count);
    }

    private static bool ValidResolution(ScanResolutionEvent? item)
        => item is not null
           && !string.IsNullOrWhiteSpace(item.FilePath)
           && !string.IsNullOrWhiteSpace(item.FileHash)
           && !string.IsNullOrWhiteSpace(item.EventId)
           && !string.IsNullOrWhiteSpace(item.SourceKind)
           && (item.CurrentFileHash is null || !string.IsNullOrWhiteSpace(item.CurrentFileHash));

    private static bool ValidName(string? name)
        => !string.IsNullOrEmpty(name)
           && string.Equals(name, Path.GetFileName(name), StringComparison.Ordinal)
           && name.EndsWith(".json", StringComparison.Ordinal);

    internal FileStream? TryEnter()
    {
        Directory.CreateDirectory(_root);
        try
        {
            return File.Open(Path.Combine(_root, "delivery.lock"), FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
        }
        catch (IOException ex) when ((ex.HResult & 0xffff) is 32 or 33)
        {
            return null;
        }
    }
}
