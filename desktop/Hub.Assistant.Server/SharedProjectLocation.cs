using System.IO;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Hub.Desktop.Interop;

namespace Hub.Assistant.Server;

/// <summary>
/// Per-channel projection between the physical broker working directory and the stable
/// alias <c>C:\HUB\workspace</c>. Inbound, only the exact alias in known structured
/// location metadata is mapped back to the real leased directory; outbound, JSON and SSE
/// response streams have structured location metadata rewritten to the alias so the
/// physical server path is never disclosed to a shared client. Binary payloads and upload
/// bodies are never touched; free text is preserved except the exact bound directory
/// substring, which is masked on display.
/// </summary>
internal sealed class SharedProjectLocation
{
    internal const string WorkspaceAlias = @"C:\HUB\workspace";
    private const string WorkspaceAliasFileUri = "file:///C:/HUB/workspace/";
    private const int MaxJsonBodyBytes = 8 * 1024 * 1024;
    private const int MaxSseResidualBytes = 1024 * 1024;
    private const int MaxTrackedRequests = 64;
    private const int MaxTransformDepth = 128;
    private static readonly HashSet<string> PathKeys = new(StringComparer.Ordinal) { "canonical", "directory", "worktree", "root", "cwd", "path" };
    private static readonly HashSet<string> UriKeys = new(StringComparer.Ordinal) { "canonical", "directory", "worktree", "root", "cwd", "path", "uri" };

    private readonly Func<string?> _workingDirectory;
    private readonly Dictionary<string, PendingResponse> _tracked = new(StringComparer.Ordinal);
    private readonly HashSet<string> _swallowed = new(StringComparer.Ordinal);

    public SharedProjectLocation(Func<string?> workingDirectory)
    {
        _workingDirectory = workingDirectory;
    }

    private sealed class PendingResponse
    {
        public bool Sse;
        public bool Invalid;
        public readonly MemoryStream Buffer = new();
    }

    private sealed class ProjectionInvalidException : Exception
    {
    }

    /// <summary>
    /// Maps the exact workspace alias in known inbound location metadata back to the real
    /// leased directory. Runs after the host-action denylist and the hub-export rewrite,
    /// before dispatch. Anything that is not the exact known alias shape passes through
    /// untouched for the strict downstream policy to judge.
    /// </summary>
    internal DesktopInboundMessage Prepare(DesktopInboundMessage msg)
    {
        if (msg.Type != DesktopInboundMessageType.OpenCodeApiRequest || msg.OpenCodeApi is not { } api)
        {
            return msg;
        }

        var directory = NormalizeDirectory(_workingDirectory());
        if (directory is null)
        {
            return msg;
        }

        var path = api.Path;
        var body = api.Body;
        var changed = false;

        var queryIndex = path.IndexOf('?');
        if (queryIndex >= 0)
        {
            var escapedReal = Uri.EscapeDataString(directory);
            foreach (var keyForm in new[] { "location[directory]=", "location%5Bdirectory%5D=" })
            {
                var keyIndex = path.IndexOf(keyForm, queryIndex, StringComparison.Ordinal);
                if (keyIndex < 0)
                {
                    continue;
                }

                var valueStart = keyIndex + keyForm.Length;
                var valueEnd = path.IndexOf('&', valueStart);
                if (valueEnd < 0)
                {
                    valueEnd = path.Length;
                }

                var value = path[valueStart..valueEnd];
                string? replacement = null;
                if (value.Equals(Uri.EscapeDataString(WorkspaceAlias), StringComparison.Ordinal))
                {
                    replacement = escapedReal;
                }
                else if (value.Equals(WorkspaceAlias, StringComparison.Ordinal))
                {
                    replacement = escapedReal;
                }

                if (replacement is not null)
                {
                    path = string.Concat(path.AsSpan(0, valueStart), replacement, path.AsSpan(valueEnd));
                    changed = true;
                }

                break;
            }
        }

        if (api.Method.Equals("POST", StringComparison.OrdinalIgnoreCase) && body is { Length: > 0 })
        {
            var pathOnly = (queryIndex >= 0 ? path[..queryIndex] : path).TrimEnd('/');
            try
            {
                if (pathOnly.Equals("/api/session", StringComparison.Ordinal))
                {
                    if (JsonNode.Parse(body) is JsonObject root
                        && root["location"] is JsonObject location
                        && location["directory"] is JsonValue directoryValue
                        && directoryValue.TryGetValue<string>(out var aliasValue)
                        && aliasValue.Equals(WorkspaceAlias, StringComparison.Ordinal))
                    {
                        location["directory"] = directory;
                        body = Encoding.UTF8.GetBytes(root.ToJsonString());
                        changed = true;
                    }
                }
                else if (System.Text.RegularExpressions.Regex.IsMatch(pathOnly, @"\A/api/session/ses_[A-Za-z0-9]{26}/prompt\z"))
                {
                    var realUriPrefix = FileUriPrefix(directory);
                    if (JsonNode.Parse(body) is JsonObject root && root["files"] is JsonArray files)
                    {
                        var touched = false;
                        foreach (var entry in files)
                        {
                            if (entry is JsonObject file
                                && file["uri"] is JsonValue uriValue
                                && uriValue.TryGetValue<string>(out var uri)
                                && uri.StartsWith(WorkspaceAliasFileUri, StringComparison.OrdinalIgnoreCase))
                            {
                                file["uri"] = realUriPrefix + uri[WorkspaceAliasFileUri.Length..];
                                touched = true;
                            }
                        }

                        if (touched)
                        {
                            body = Encoding.UTF8.GetBytes(root.ToJsonString());
                            changed = true;
                        }
                    }
                }
            }
            catch (JsonException)
            {
                // Malformed bodies pass through unmodified; the strict broker policy rejects them.
            }
        }

        return changed ? msg with { OpenCodeApi = api with { Path = path, Body = body } } : msg;
    }

    /// <summary>
    /// Projects one serialized outbound protocol message into zero or more serialized
    /// messages with structured location metadata aliased. Purely computational: never
    /// invokes callbacks, never blocks, safe to run inside the relay gate lock.
    /// </summary>
    internal IEnumerable<string> Project(string message)
    {
        var output = new List<string>(2);
        var directory = NormalizeDirectory(_workingDirectory());

        JsonObject? frame;
        try
        {
            frame = JsonNode.Parse(message) as JsonObject;
        }
        catch (JsonException)
        {
            frame = null;
        }

        if (frame is null
            || frame["type"]?.GetValue<string>() is not { } type
            || frame["requestId"]?.GetValue<string>() is not { } requestId)
        {
            output.Add(message);
            return output;
        }

        switch (type)
        {
            case "opencode.responseStart":
                ProjectResponseStart(frame, message, requestId, directory, output);
                break;
            case "opencode.responseData":
                ProjectResponseData(frame, message, requestId, output);
                break;
            case "opencode.responseEnd":
                ProjectResponseEnd(message, requestId, output);
                break;
            case "opencode.error":
                _tracked.Remove(requestId);
                _swallowed.Remove(requestId);
                output.Add(message);
                break;
            default:
                output.Add(message);
                break;
        }

        return output;
    }

    private void ProjectResponseStart(JsonObject frame, string message, string requestId, string? directory, List<string> output)
    {
        _tracked.Remove(requestId);
        if (directory is null || !TryClassify(frame, out var sse))
        {
            output.Add(message);
            return;
        }

        if (_tracked.Count >= MaxTrackedRequests)
        {
            // Capacity failure is correlated and safe; the real stream is swallowed until
            // its terminal frame so no byte of it can reach the client.
            _swallowed.Add(requestId);
            output.Add(DesktopBridgeProtocol.CreateOpenCodeErrorMessage(
                requestId, "projection-capacity", "The shared assistant response could not be projected."));
            return;
        }

        // A projected stream is re-chunked, so any upstream content-length is meaningless.
        if (frame["headers"] is JsonObject headers)
        {
            foreach (var key in headers.Select(pair => pair.Key).Where(k => k.Equals("content-length", StringComparison.OrdinalIgnoreCase)).ToArray())
            {
                headers.Remove(key);
            }
        }

        _tracked.Add(requestId, new PendingResponse { Sse = sse });
        output.Add(frame.ToJsonString());
    }

    private void ProjectResponseData(JsonObject frame, string message, string requestId, List<string> output)
    {
        if (_swallowed.Contains(requestId))
        {
            return;
        }

        if (!_tracked.TryGetValue(requestId, out var pending))
        {
            output.Add(message);
            return;
        }

        if (pending.Invalid || frame["dataBase64"]?.GetValue<string>() is not { } dataBase64)
        {
            return;
        }

        byte[] chunk;
        try
        {
            chunk = Convert.FromBase64String(dataBase64);
        }
        catch (FormatException)
        {
            chunk = [];
        }

        if (!pending.Sse)
        {
            if (pending.Buffer.Length + chunk.Length > MaxJsonBodyBytes)
            {
                Invalidate(pending, requestId, output);
                return;
            }

            pending.Buffer.Write(chunk);
            return;
        }

        if (pending.Buffer.Length + chunk.Length > MaxSseResidualBytes + DesktopBridgeProtocol.MaximumOpenCodeResponseChunkBytes)
        {
            Invalidate(pending, requestId, output);
            return;
        }

        pending.Buffer.Write(chunk);
        EmitCompleteSseLines(pending, requestId, output, flushTail: false);
        if (!pending.Invalid && pending.Buffer.Length > MaxSseResidualBytes)
        {
            Invalidate(pending, requestId, output);
        }
    }

    private void ProjectResponseEnd(string message, string requestId, List<string> output)
    {
        if (_swallowed.Remove(requestId))
        {
            // The request was already terminated on the client by the correlated error.
            return;
        }

        if (!_tracked.Remove(requestId, out var pending))
        {
            output.Add(message);
            return;
        }

        if (pending.Invalid)
        {
            return;
        }

        if (pending.Sse)
        {
            EmitCompleteSseLines(pending, requestId, output, flushTail: true);
            output.Add(message);
            return;
        }

        byte[] transformed;
        try
        {
            transformed = TransformJsonDocument(pending.Buffer.ToArray());
        }
        catch (ProjectionInvalidException)
        {
            output.Add(DesktopBridgeProtocol.CreateOpenCodeErrorMessage(
                requestId, "projection-invalid", "The shared assistant response could not be projected."));
            return;
        }

        EmitChunked(requestId, transformed, output);
        output.Add(message);
    }

    private void Invalidate(PendingResponse pending, string requestId, List<string> output)
    {
        pending.Invalid = true;
        pending.Buffer.SetLength(0);
        output.Add(DesktopBridgeProtocol.CreateOpenCodeErrorMessage(
            requestId, "projection-invalid", "The shared assistant response could not be projected."));
    }

    private void EmitCompleteSseLines(PendingResponse pending, string requestId, List<string> output, bool flushTail)
    {
        var bytes = pending.Buffer.GetBuffer();
        var length = (int)pending.Buffer.Length;
        var lineStart = 0;
        var emitted = new MemoryStream();
        var consumed = 0;
        for (var i = 0; i < length; i++)
        {
            if (bytes[i] != (byte)'\n')
            {
                continue;
            }

            var lineBytes = new byte[i - lineStart + 1];
            Array.Copy(bytes, lineStart, lineBytes, 0, lineBytes.Length);
            foreach (var projected in ProjectSseLine(lineBytes))
            {
                emitted.Write(projected);
            }

            lineStart = i + 1;
            consumed = lineStart;
        }

        if (flushTail && lineStart < length)
        {
            var tailBytes = new byte[length - lineStart];
            Array.Copy(bytes, lineStart, tailBytes, 0, tailBytes.Length);
            foreach (var projected in ProjectSseLine(tailBytes))
            {
                emitted.Write(projected);
            }

            consumed = length;
        }

        if (consumed > 0)
        {
            var residual = length - consumed;
            var remaining = new byte[residual];
            if (residual > 0)
            {
                Array.Copy(bytes, consumed, remaining, 0, residual);
            }

            pending.Buffer.SetLength(0);
            pending.Buffer.Write(remaining);
        }

        if (emitted.Length > 0)
        {
            EmitChunked(requestId, emitted.ToArray(), output);
        }
    }

    private IEnumerable<byte[]> ProjectSseLine(byte[] lineBytes)
    {
        // Only complete data lines carrying a JSON payload are transformed; keepalives,
        // comments, event lines and non-JSON payloads pass byte-for-byte.
        var passthrough = new List<byte[]> { lineBytes };
        var line = Encoding.UTF8.GetString(lineBytes);
        var newline = line.EndsWith('\n') ? "\n" : string.Empty;
        var content = newline.Length > 0 ? line[..^1] : line;
        if (!content.StartsWith("data:", StringComparison.Ordinal))
        {
            return passthrough;
        }

        var payload = content[5..];
        if (payload.StartsWith(' '))
        {
            payload = payload[1..];
        }

        JsonNode? parsed;
        try
        {
            parsed = JsonNode.Parse(payload);
        }
        catch (JsonException)
        {
            // Non-JSON payloads (terminal markers etc.) carry no structured metadata.
            return passthrough;
        }

        var directory = parsed is null ? null : NormalizeDirectory(_workingDirectory());
        if (parsed is null || directory is null)
        {
            return passthrough;
        }

        byte[] transformed;
        try
        {
            TransformNode(parsed, directory, 0);
            transformed = Encoding.UTF8.GetBytes(parsed.ToJsonString());
        }
        catch (ProjectionInvalidException)
        {
            // A structured payload that cannot be projected is dropped outright;
            // forwarding it raw would disclose the physical path.
            return new List<byte[]>();
        }

        return new List<byte[]> { Encoding.UTF8.GetBytes("data: " + Encoding.UTF8.GetString(transformed) + newline) };
    }

    private byte[] TransformJsonDocument(byte[] utf8)
    {
        JsonNode? node;
        try
        {
            node = JsonNode.Parse(utf8);
        }
        catch (JsonException)
        {
            throw new ProjectionInvalidException();
        }

        if (node is null)
        {
            throw new ProjectionInvalidException();
        }

        var directory = NormalizeDirectory(_workingDirectory());
        if (directory is null)
        {
            return utf8;
        }

        try
        {
            TransformNode(node, directory, 0);
        }
        catch (ProjectionInvalidException)
        {
            throw;
        }

        return Encoding.UTF8.GetBytes(node.ToJsonString());
    }

    private static void TransformNode(JsonNode node, string directory, int depth)
    {
        if (depth > MaxTransformDepth)
        {
            throw new ProjectionInvalidException();
        }

        switch (node)
        {
            case JsonObject obj:
                foreach (var pair in obj.ToArray())
                {
                    if (pair.Value is JsonValue value && value.TryGetValue<string>(out var text))
                    {
                        var projected = ProjectStringValue(pair.Key, text, directory);
                        if (!ReferenceEquals(projected, text) && projected != text)
                        {
                            obj[pair.Key] = projected;
                        }
                    }
                    else if (pair.Value is JsonObject or JsonArray)
                    {
                        TransformNode(pair.Value, directory, depth + 1);
                    }
                }

                break;
            case JsonArray array:
                for (var i = 0; i < array.Count; i++)
                {
                    if (array[i] is JsonObject or JsonArray)
                    {
                        TransformNode(array[i]!, directory, depth + 1);
                    }
                }

                break;
        }
    }

    private static string ProjectStringValue(string key, string value, string directory)
    {
        if (key == "text")
        {
            return value.Replace(directory, WorkspaceAlias, StringComparison.OrdinalIgnoreCase)
                .Replace(directory.Replace('\\', '/'), WorkspaceAlias.Replace('\\', '/'), StringComparison.OrdinalIgnoreCase);
        }

        if (PathKeys.Contains(key) && TryMatchUnderDirectory(value, directory, out var suffix))
        {
            return suffix.Length == 0 ? WorkspaceAlias : WorkspaceAlias + NormalizeJunction(suffix);
        }

        if (UriKeys.Contains(key))
        {
            var prefix = FileUriPrefix(directory);
            if (value.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            {
                return WorkspaceAliasFileUri + value[prefix.Length..];
            }
        }

        return value;
    }

    private static string NormalizeJunction(string suffix)
    {
        // Join the backslash alias cleanly when the original used forward separators.
        return suffix.Length > 0 && suffix[0] == '/' ? '\\' + suffix[1..] : suffix;
    }

    private static bool TryMatchUnderDirectory(string value, string directory, out string suffix)
    {
        suffix = string.Empty;
        if (value.Length < directory.Length)
        {
            return false;
        }

        var normalizedValue = value.Replace('/', '\\');
        var normalizedDirectory = directory.Replace('/', '\\');
        if (!normalizedValue.StartsWith(normalizedDirectory, StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        if (normalizedValue.Length == normalizedDirectory.Length)
        {
            suffix = string.Empty;
            return true;
        }

        var next = normalizedValue[normalizedDirectory.Length];
        if (next != '\\')
        {
            return false;
        }

        // Normalization is character-for-character, so indices align with the original.
        suffix = value[directory.Length..];
        return true;
    }

    private static string FileUriPrefix(string directory) =>
        "file:///" + directory.Replace('\\', '/') + "/";

    private static string? NormalizeDirectory(string? directory)
    {
        if (string.IsNullOrWhiteSpace(directory))
        {
            return null;
        }

        return directory.TrimEnd('\\', '/');
    }

    private static bool TryClassify(JsonObject frame, out bool sse)
    {
        sse = false;
        if (frame["headers"] is not JsonObject headers)
        {
            return false;
        }

        foreach (var pair in headers)
        {
            if (!pair.Key.Equals("content-type", StringComparison.OrdinalIgnoreCase)
                || pair.Value is not JsonValue value
                || !value.TryGetValue<string>(out var contentType))
            {
                continue;
            }

            if (contentType.StartsWith("application/json", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }

            if (contentType.StartsWith("text/event-stream", StringComparison.OrdinalIgnoreCase))
            {
                sse = true;
                return true;
            }

            return false;
        }

        return false;
    }

    private static void EmitChunked(string requestId, byte[] bytes, List<string> output)
    {
        var maximum = DesktopBridgeProtocol.MaximumOpenCodeResponseChunkBytes;
        for (var offset = 0; offset < bytes.Length; offset += maximum)
        {
            var length = Math.Min(maximum, bytes.Length - offset);
            output.Add(DesktopBridgeProtocol.CreateOpenCodeResponseDataMessage(requestId, bytes.AsSpan(offset, length)));
        }
    }
}
