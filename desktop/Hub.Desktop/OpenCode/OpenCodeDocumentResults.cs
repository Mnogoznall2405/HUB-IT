using System.IO;
using System.Text.Json;
using Hub.AgentIsolation;

namespace Hub.Desktop.OpenCode;

internal sealed record OpenCodeDocumentResult(string MessageId, string ToolId, string Name, long Size, string Sha256);

internal static class OpenCodeDocumentResults
{
    internal const int MaxFileBytes = 8 * 1024 * 1024;
    private const int PageSize = 16;
    private const int MaxPages = 8;
    private const int MaxResults = 16;

    internal static async Task<IReadOnlyList<OpenCodeDocumentResult>> ReadSuccessfulTurnAsync(
        OpenCodePipeBroker broker, string sessionId, string idleMessageId, CancellationToken cancellationToken)
    {
        var foundIdle = false;
        var results = new List<OpenCodeDocumentResult>();
        var keys = new HashSet<(string, string)>();
        string? cursor = null;
        // The stock idle message is durable and delimits the whole turn, including tool calls
        // from earlier steps and steered prompts. Never infer success from the last tool alone.
        for (var i = 0; i < MaxPages && broker.IsFamilySession(sessionId); i++)
        {
            var query = $"limit={PageSize}&" + (cursor is null ? "order=desc" : $"cursor={Uri.EscapeDataString(cursor)}");
            await using var stream = await broker.StartApiRequestAsync(
                new("GET", $"/api/session/{sessionId}/message?{query}", []), cancellationToken).ConfigureAwait(false);
            if ((await stream.ResponseStart.WaitAsync(cancellationToken).ConfigureAwait(false)).Status != 200)
                return [];

            using var buffer = new MemoryStream();
            await foreach (var chunk in stream.Body.ReadAllAsync(cancellationToken).ConfigureAwait(false))
            {
                if (buffer.Length + chunk.Length > 1024 * 1024)
                    return [];
                buffer.Write(chunk);
            }
            await stream.Completion.WaitAsync(cancellationToken).ConfigureAwait(false);
            using var page = JsonDocument.Parse(buffer.GetBuffer().AsMemory(0, (int)buffer.Length), new JsonDocumentOptions { MaxDepth = 64 });
            if (!Property(page.RootElement, "data", JsonValueKind.Array, out var messages)
                || messages.GetArrayLength() > PageSize)
                return [];

            foreach (var message in messages.EnumerateArray())
            {
                var type = Text(message, "type");
                var id = Text(message, "id");
                if (!foundIdle)
                {
                    if (id == idleMessageId)
                    {
                        if (type != "idle" || Text(message, "outcome") != "succeeded")
                            return [];
                        foundIdle = true;
                    }
                    continue;
                }

                if (type == "idle")
                    return results;
                if (type != "assistant" || !OpenCodeApiPolicy.IsMessageId(id)
                    || message.TryGetProperty("error", out _)
                    || !Property(message, "content", JsonValueKind.Array, out var parts))
                    continue;
                foreach (var part in parts.EnumerateArray())
                {
                    if (ParseCompletedTool(id!, part) is not { } result)
                        continue;
                    if (results.Count == MaxResults || !keys.Add((result.MessageId, result.ToolId)))
                        return [];
                    results.Add(result);
                }
            }

            if (messages.GetArrayLength() < PageSize)
                return foundIdle ? results : [];
            if (!Property(page.RootElement, "cursor", JsonValueKind.Object, out var cursors)
                || Text(cursors, "next") is not { Length: > 0 and <= 1024 } next || next == cursor)
                return [];
            cursor = next;
        }

        // If the page budget is exhausted, we have not established the beginning of the turn.
        return [];
    }

    internal static OpenCodeDocumentResult? ParseCompletedTool(string messageId, JsonElement part)
    {
        var id = Text(part, "id");
        var extension = Text(part, "name") switch
        {
            "docs_create_docx" => ".docx",
            "docs_create_xlsx" => ".xlsx",
            _ => null,
        };
        if (extension is null || Text(part, "type") != "tool" || !OpenCodeDocumentAction.IsToolId(id)
            || !Property(part, "executed", JsonValueKind.False, out _)
            || !Property(part, "state", JsonValueKind.Object, out var state)
            || Text(state, "status") != "completed"
            || !Property(state, "input", JsonValueKind.Object, out var input)
            || !Property(state, "content", JsonValueKind.Array, out var content)
            || content.GetArrayLength() != 1 || Text(content[0], "type") != "text"
            || Text(content[0], "text") is not { Length: > 0 and <= 8192 } output)
            return null;

        try
        {
            return ParseOutput(messageId, id!, extension, Text(input, "path"), output);
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private static OpenCodeDocumentResult? ParseOutput(string messageId, string id, string extension, string? inputPath, string output)
    {
        using var json = JsonDocument.Parse(output, new JsonDocumentOptions { MaxDepth = 8 });
        var value = json.RootElement;
        if (!Property(value, "valid", JsonValueKind.True, out _)
            || !Property(value, "reopenedOk", JsonValueKind.True, out _)
            || !Property(value, "download", JsonValueKind.Object, out var download)
            || Text(download, "name") is not { } name || !OpenCodeApiPolicy.IsDocumentDownloadName(name)
            || !name.EndsWith(extension, StringComparison.Ordinal)
            || Text(value, "format") != extension[1..]
            || Text(value, "path") != "output/" + name
            || inputPath != "output/" + name
            || Text(download, "type") != "file"
            || Text(download, "mime") != (extension == ".docx"
                ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
            || Text(download, "uri") != "https://hub-opencode.local/api/hub-documents/download?name=" + name
            || !TryReadSize(value, out var size) || !TryReadSize(download, out var downloadSize) || size != downloadSize
            || Text(value, "sha256") is not { Length: 64 } digest || !digest.All(Uri.IsHexDigit))
            return null;
        return new(messageId, id, name, size, digest.ToUpperInvariant());
    }

    private static bool TryReadSize(JsonElement value, out long size)
    {
        size = 0;
        return Property(value, "sizeBytes", JsonValueKind.Number, out var field)
            && field.TryGetInt64(out size) && size is > 0 and <= MaxFileBytes;
    }

    private static string? Text(JsonElement value, string name) =>
        Property(value, name, JsonValueKind.String, out var text) ? text.GetString() : null;

    private static bool Property(JsonElement value, string name, JsonValueKind kind, out JsonElement field)
    {
        field = default;
        return value.ValueKind == JsonValueKind.Object && value.TryGetProperty(name, out field) && field.ValueKind == kind;
    }
}
