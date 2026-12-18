using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Hub.Agent.Core.Diagnostics;
using Hub.Agent.Core.Support;

namespace Hub.Agent.Core.Scan;

internal sealed record ScanResolutionEvent(
    [property: JsonPropertyName("file_path")] string FilePath,
    [property: JsonPropertyName("file_hash")] string FileHash,
    [property: JsonPropertyName("event_id")] string EventId,
    [property: JsonPropertyName("source_kind")] string SourceKind,
    [property: JsonPropertyName("current_file_hash"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? CurrentFileHash = null);

internal sealed record ScanResolutions(List<ScanResolutionEvent> Deleted, List<ScanResolutionEvent> Cleaned);

internal sealed class ScanFileHistory
{
    private const int MaxEntriesPerCollection = 120_000;

    private readonly string _path;
    private readonly AgentLog _log;
    private readonly JsonObject _root;
    private readonly JsonObject _files;
    private readonly JsonObject _hashes;
    private readonly bool _readOnly;
    private bool _dirty;
    private Dictionary<string, string?>? _legacyKeysByLowerPath;

    private ScanFileHistory(string path, AgentLog log, JsonObject root, JsonObject files, JsonObject hashes, bool readOnly)
    {
        _path = path;
        _log = log;
        _root = root;
        _files = files;
        _hashes = hashes;
        _readOnly = readOnly;
    }

    internal static ScanFileHistory Open(string path, AgentLog log)
    {
        try
        {
            string text;
            try
            {
                text = File.ReadAllText(path);
            }
            catch (Exception ex) when (ex is FileNotFoundException or DirectoryNotFoundException)
            {
                return Empty(path, log);
            }

            if (JsonNode.Parse(text) is not JsonObject root)
            {
                return Unusable(path, log, "root is not an object");
            }

            ValidateTree(root);
            if (!root.ContainsKey("files") || root["files"] is not JsonObject files)
            {
                return Unusable(path, log, "files is missing or not an object");
            }

            JsonObject hashes;
            if (!root.ContainsKey("hashes"))
            {
                hashes = new JsonObject();
                root["hashes"] = hashes;
            }
            else if (root["hashes"] is JsonObject existingHashes)
            {
                hashes = existingHashes;
            }
            else
            {
                return Unusable(path, log, "hashes is present but not an object");
            }

            return new ScanFileHistory(path, log, root, files, hashes, readOnly: false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            log.Warn($"Scan file history unusable ({ex.GetType().Name}); preserving existing file");
            return Empty(path, log, readOnly: true);
        }
    }

    internal bool IsCurrent(string path, long size, long mtime, string version, string scope)
    {
        try
        {
            var key = path.ToLowerInvariant();
            if (_files[key] is not JsonObject row
                || !TryInt64(row["size"], out var storedSize)
                || !TryInt64(row["mtime"], out var storedMtime)
                || storedSize != size
                || storedMtime != mtime)
            {
                return false;
            }

            if (!TryString(row["hash"], out var hash) || hash.Length == 0 || !_hashes.ContainsKey(hash))
            {
                return false;
            }

            if (!TryString(row["analysis_version"], out var storedVersion)
                || string.IsNullOrWhiteSpace(storedVersion)
                || storedVersion != version)
            {
                return false;
            }

            var storedScopeNode = row["analysis_scope"];
            string storedScope;
            if (storedScopeNode is null)
            {
                storedScope = "all";
            }
            else if (TryString(storedScopeNode, out var parsedScope))
            {
                if (parsedScope.Length != 0 && string.IsNullOrWhiteSpace(parsedScope))
                {
                    return false;
                }

                storedScope = string.IsNullOrEmpty(parsedScope) ? "all" : parsedScope;
            }
            else
            {
                return false;
            }

            return string.Equals(storedScope, scope, StringComparison.Ordinal);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _log.Warn($"Scan file history row unusable ({ex.GetType().Name})");
            return false;
        }
    }

    internal bool TryGetPreviousTextEvent(string path, out ScanResolutionEvent? previous)
    {
        previous = null;
        try
        {
            if (_files[path.ToLowerInvariant()] is not JsonObject row)
            {
                return false;
            }

            var hash = StrictString(row["hash"]);
            var eventId = StrictString(row["event_id"]);
            var sourceKind = StrictString(row["source_kind"]);
            if (hash.Length == 0 || eventId.Length == 0 || sourceKind != "text")
            {
                return false;
            }

            previous = new ScanResolutionEvent(path, hash, eventId, sourceKind);
            return true;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _log.Warn($"Scan file history previous row unusable ({ex.GetType().Name})");
            return false;
        }
    }

    internal void CollectDeleted(IEnumerable<string> roots, HashSet<string>? scanExtensions, List<ScanResolutionEvent> output)
    {
        foreach (var pair in _files)
        {
            try
            {
                var path = pair.Key;
                var extension = Path.GetExtension(path);
                if (scanExtensions is not null && !scanExtensions.Contains(extension))
                {
                    continue;
                }

                if (pair.Value is not JsonObject row)
                {
                    continue;
                }

                var hash = StrictString(row["hash"]);
                var eventId = StrictString(row["event_id"]);
                var sourceKind = StrictString(row["source_kind"]);
                if (hash.Length == 0 || eventId.Length == 0 || sourceKind.Length == 0)
                {
                    continue;
                }

                if (TryGetScopedMissingPath(path, roots, out var fullPath))
                {
                    output.Add(new ScanResolutionEvent(fullPath, hash, eventId, sourceKind));
                }
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                _log.Warn($"Scan file history deletion check skipped ({ex.GetType().Name})");
            }
        }
    }

    internal void RemoveConfirmedDeleted(IEnumerable<ScanResolutionEvent> events)
    {
        if (_readOnly)
        {
            return;
        }

        foreach (var item in events)
        {
            try
            {
                var key = item.FilePath.ToLowerInvariant();
                if (_files[key] is not JsonObject row
                    || StrictString(row["hash"]) != item.FileHash
                    || StrictString(row["event_id"]) != item.EventId
                    || !IsDefinitelyMissing(item.FilePath))
                {
                    continue;
                }

                _files.Remove(key);
                _dirty = true;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                _log.Warn($"Scan file history confirmed deletion skipped ({ex.GetType().Name})");
            }
        }
    }

    internal void RecordAccepted(JsonObject payload)
    {
        if (_readOnly)
        {
            return;
        }

        try
        {
            var filePath = StrictString(payload["file_path"]);
            var hash = StrictString(payload["file_hash"]);
            var eventId = StrictString(payload["event_id"]);
            var sourceKind = StrictString(payload["source_kind"]);
            if (filePath.Length == 0 || hash.Length == 0 || eventId.Length == 0 || sourceKind.Length == 0
                || !TryInt64(payload["file_size"], out var size)
                || size < 0
                || payload["metadata"] is not JsonObject metadata)
            {
                return;
            }

            var analysisVersion = StrictString(metadata["analysis_version"]);
            var analysisScope = StrictString(metadata["analysis_scope"]);
            if (analysisVersion.Length == 0 || analysisScope.Length == 0
                || !TryInt64(metadata["mtime"], out var mtime))
            {
                return;
            }

            var key = filePath.ToLowerInvariant();
            JsonObject row;
            string? legacyKey = null;
            var attachNewRow = false;
            var migrateLegacyRow = false;
            if (_files.ContainsKey(key))
            {
                if (_files[key] is not JsonObject existing)
                {
                    return;
                }

                row = existing;
            }
            else if (TryFindLegacyKey(key, out legacyKey))
            {
                if (legacyKey is null || _files[legacyKey] is not JsonObject legacyRow)
                {
                    return;
                }

                row = legacyRow;
                migrateLegacyRow = true;
            }
            else
            {
                row = new JsonObject();
                attachNewRow = true;
            }

            if (TryInt64(row["mtime"], out var existingMtime) && existingMtime > mtime)
            {
                return;
            }

            var needsFileSlot = attachNewRow;
            var needsHashSlot = !_hashes.ContainsKey(hash);
            if ((needsFileSlot && _files.Count >= MaxEntriesPerCollection)
                || (needsHashSlot && _hashes.Count >= MaxEntriesPerCollection))
            {
                return;
            }

            if (migrateLegacyRow)
            {
                _files.Remove(legacyKey!);
                _files[key] = row;
            }
            else if (attachNewRow)
            {
                _files[key] = row;
            }

            var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
            row["size"] = size;
            row["mtime"] = mtime;
            row["hash"] = hash;
            row["ts"] = now;
            row["analysis_version"] = analysisVersion;
            row["analysis_scope"] = analysisScope;
            row["event_id"] = eventId;
            row["source_kind"] = sourceKind;
            _hashes[hash] = now;
            _dirty = true;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _log.Warn($"Scan file history update skipped ({ex.GetType().Name})");
        }
    }

    internal void SaveIfChanged()
    {
        if (_readOnly || !_dirty)
        {
            return;
        }

        try
        {
            AtomicFile.WriteAllText(_path, _root.ToJsonString());
            _dirty = false;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _log.Warn($"Scan file history write failed ({ex.GetType().Name})");
        }
    }

    internal static string Scope(HashSet<string>? patternIds, HashSet<string>? extensions)
    {
        if (patternIds is null && extensions is null)
        {
            return "all";
        }

        static string ArrayOrNull(HashSet<string>? values)
        {
            if (values is null)
            {
                return "null";
            }

            var ordered = values.OrderBy(
                value => Convert.ToHexString(Encoding.UTF8.GetBytes(value)),
                StringComparer.Ordinal);
            return "[" + string.Join(",", ordered.Select(CanonicalString)) + "]";
        }

        var json = "{\"extensions\":" + ArrayOrNull(extensions) + ",\"patterns\":" + ArrayOrNull(patternIds) + "}";
        return "selection:" + Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(json))).ToLowerInvariant()[..16];
    }

    private static ScanFileHistory Empty(string path, AgentLog log, bool readOnly = false)
    {
        var files = new JsonObject();
        var hashes = new JsonObject();
        var root = new JsonObject
        {
            ["files"] = files,
            ["hashes"] = hashes,
        };
        return new ScanFileHistory(path, log, root, files, hashes, readOnly);
    }

    private static ScanFileHistory Unusable(string path, AgentLog log, string reason)
    {
        log.Warn($"Scan file history unusable ({reason}); preserving existing file");
        return Empty(path, log, readOnly: true);
    }

    private static bool TryGetScopedMissingPath(string path, IEnumerable<string> roots, out string fullPath)
    {
        fullPath = string.Empty;
        if (!TryNormalizeLocalPath(path, out var candidate))
        {
            return false;
        }

        foreach (var root in roots)
        {
            if (!TryNormalizeLocalPath(root, out var fullRoot) || !IsWithinRoot(candidate, fullRoot))
            {
                continue;
            }

            if (IsDefinitelyMissing(fullRoot, candidate))
            {
                fullPath = candidate;
                return true;
            }
        }

        return false;
    }

    private static bool TryNormalizeLocalPath(string path, out string fullPath)
    {
        fullPath = string.Empty;
        try
        {
            if (string.IsNullOrWhiteSpace(path) || path.Any(char.IsControl) || path.StartsWith(@"\\", StringComparison.Ordinal))
            {
                return false;
            }

            if (!Path.IsPathFullyQualified(path) || path.Split('\\', '/').Any(part => part == "." || part == ".."))
            {
                return false;
            }

            var full = Path.GetFullPath(path);
            var root = Path.GetPathRoot(full) ?? string.Empty;
            if (!Path.IsPathFullyQualified(full) || root.Length < 2 || root[1] != ':' || full.StartsWith(@"\\", StringComparison.Ordinal))
            {
                return false;
            }

            fullPath = full;
            return true;
        }
        catch (Exception)
        {
            return false;
        }
    }

    private static bool IsWithinRoot(string path, string root)
    {
        try
        {
            var relative = Path.GetRelativePath(root, path);
            return relative != "."
                   && relative != ".."
                   && !relative.StartsWith(".." + Path.DirectorySeparatorChar, StringComparison.Ordinal)
                   && !Path.IsPathRooted(relative);
        }
        catch (Exception)
        {
            return false;
        }
    }

    private static bool IsDefinitelyMissing(string path)
    {
        if (!TryNormalizeLocalPath(path, out var fullPath))
        {
            return false;
        }

        var current = Path.GetDirectoryName(fullPath);
        while (!string.IsNullOrEmpty(current))
        {
            try
            {
                var attributes = File.GetAttributes(current);
                if ((attributes & FileAttributes.ReparsePoint) != 0 || (attributes & FileAttributes.Directory) == 0)
                {
                    return false;
                }

                return IsDefinitelyMissing(current, fullPath);
            }
            catch (Exception ex) when (ex is FileNotFoundException or DirectoryNotFoundException)
            {
                var parent = Path.GetDirectoryName(current);
                if (string.IsNullOrEmpty(parent) || string.Equals(parent, current, StringComparison.OrdinalIgnoreCase))
                {
                    return false;
                }

                current = parent;
            }
            catch (Exception)
            {
                return false;
            }
        }

        return false;
    }

    private static bool IsDefinitelyMissing(string accessibleRoot, string path)
    {
        try
        {
            var rootAttributes = File.GetAttributes(accessibleRoot);
            if ((rootAttributes & FileAttributes.Directory) == 0 || (rootAttributes & FileAttributes.ReparsePoint) != 0)
            {
                return false;
            }

            var relative = Path.GetRelativePath(accessibleRoot, path);
            if (relative == "." || relative == ".." || relative.StartsWith(".." + Path.DirectorySeparatorChar, StringComparison.Ordinal)
                || Path.IsPathRooted(relative))
            {
                return false;
            }

            var current = accessibleRoot;
            var parts = relative.Split(Path.DirectorySeparatorChar, StringSplitOptions.RemoveEmptyEntries);
            for (var index = 0; index < parts.Length; index++)
            {
                current = Path.Combine(current, parts[index]);
                FileAttributes attributes;
                try
                {
                    attributes = File.GetAttributes(current);
                }
                catch (Exception ex) when (ex is FileNotFoundException or DirectoryNotFoundException)
                {
                    return true;
                }
                catch (Exception)
                {
                    return false;
                }

                if ((attributes & FileAttributes.ReparsePoint) != 0)
                {
                    return false;
                }

                if (index < parts.Length - 1 && (attributes & FileAttributes.Directory) == 0)
                {
                    return false;
                }
            }

            return false;
        }
        catch (Exception)
        {
            return false;
        }
    }

    private bool TryFindLegacyKey(string lowerKey, out string? legacyKey)
    {
        _legacyKeysByLowerPath ??= BuildLegacyKeyIndex();
        return _legacyKeysByLowerPath.TryGetValue(lowerKey, out legacyKey);
    }

    private Dictionary<string, string?> BuildLegacyKeyIndex()
    {
        var index = new Dictionary<string, string?>(StringComparer.Ordinal);
        foreach (var pair in _files)
        {
            var lowerKey = pair.Key.ToLowerInvariant();
            if (string.Equals(pair.Key, lowerKey, StringComparison.Ordinal))
            {
                continue;
            }

            if (index.ContainsKey(lowerKey))
            {
                index[lowerKey] = null;
            }
            else
            {
                index[lowerKey] = pair.Key;
            }
        }

        return index;
    }

    private static bool TryString(JsonNode? node, out string value)
    {
        value = string.Empty;
        if (node is JsonValue jsonValue && jsonValue.TryGetValue<string>(out var text))
        {
            value = text;
            return true;
        }

        return false;
    }

    private static string StrictString(JsonNode? node)
    {
        if (node is JsonValue value && value.TryGetValue<string>(out var text))
        {
            return text.Trim();
        }

        return string.Empty;
    }

    private static bool TryInt64(JsonNode? node, out long value)
    {
        value = 0;
        return node is JsonValue jsonValue && jsonValue.TryGetValue(out value);
    }

    private static void ValidateTree(JsonNode root)
    {
        var pending = new Stack<JsonNode>();
        pending.Push(root);
        while (pending.Count > 0)
        {
            var node = pending.Pop();
            if (node is JsonObject obj)
            {
                foreach (var pair in obj)
                {
                    if (pair.Value is not null)
                    {
                        pending.Push(pair.Value);
                    }
                }
            }
            else if (node is JsonArray array)
            {
                foreach (var item in array)
                {
                    if (item is not null)
                    {
                        pending.Push(item);
                    }
                }
            }
        }
    }

    private static string CanonicalString(string value)
    {
        var output = new StringBuilder(value.Length + 2);
        output.Append('"');
        foreach (var unit in value)
        {
            switch (unit)
            {
                case '"':
                    output.Append("\\\"");
                    break;
                case '\\':
                    output.Append("\\\\");
                    break;
                case '\b':
                    output.Append("\\b");
                    break;
                case '\f':
                    output.Append("\\f");
                    break;
                case '\n':
                    output.Append("\\n");
                    break;
                case '\r':
                    output.Append("\\r");
                    break;
                case '\t':
                    output.Append("\\t");
                    break;
                default:
                    if (unit < 0x20 || unit >= 0x7f)
                    {
                        output.Append("\\u");
                        output.Append(((int)unit).ToString("x4"));
                    }
                    else
                    {
                        output.Append(unit);
                    }

                    break;
            }
        }

        output.Append('"');
        return output.ToString();
    }
}
