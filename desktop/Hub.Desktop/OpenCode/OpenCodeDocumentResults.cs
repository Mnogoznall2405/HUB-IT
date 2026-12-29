using System.IO;
using System.Text.Json;
using System.Text.RegularExpressions;
using Hub.AgentIsolation;

namespace Hub.Desktop.OpenCode;

internal sealed record OpenCodeDocumentResult(string MessageId, string ToolId, string Name, long Size, string Sha256)
{
    internal IReadOnlyList<string> SourcePaths { get; init; } = [];
}

internal static class OpenCodeDocumentResults
{
    internal const int MaxFileBytes = 8 * 1024 * 1024;
    // A committed Excel edit includes a change record per cell in addition to
    // the artifact. Keep this in sync with opencodeDocumentCandidates.js.
    private const int MaxExcelEditResultChars = 64 * 1024;
    private const int MaxToolResultChars = 8192;
    private const int PageSize = 16;
    private const int MaxPages = 8;
    private const int MaxResults = 16;

    internal static async Task<IReadOnlyList<OpenCodeDocumentResult>> ReadSuccessfulTurnAsync(
        OpenCodePipeBroker broker, string sessionId, string idleMessageId, CancellationToken cancellationToken)
    {
        var foundIdle = false;
        var finalAssistantSeen = false;
        var finalAssistantText = string.Empty;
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
                    return UserFacingResults(results, finalAssistantText);
                if (type != "assistant" || !OpenCodeApiPolicy.IsMessageId(id)
                    || message.TryGetProperty("error", out _)
                    || !Property(message, "content", JsonValueKind.Array, out var parts))
                    continue;
                if (!finalAssistantSeen)
                {
                    finalAssistantSeen = true;
                    finalAssistantText = string.Join('\n', parts.EnumerateArray()
                        .Where(part => Text(part, "type") == "text")
                        .Select(part => Text(part, "text"))
                        .Where(text => text is not null));
                }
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
                return foundIdle ? UserFacingResults(results, finalAssistantText) : [];
            if (!Property(page.RootElement, "cursor", JsonValueKind.Object, out var cursors)
                || Text(cursors, "next") is not { Length: > 0 and <= 1024 } next || next == cursor)
                return [];
            cursor = next;
        }

        // If the page budget is exhausted, we have not established the beginning of the turn.
        return [];
    }

    internal static async Task<OpenCodeDocumentResult?> ReadSuccessfulResultAsync(
        OpenCodePipeBroker broker, string sessionId, string messageId, string toolId, CancellationToken cancellationToken)
    {
        if (!OpenCodeApiPolicy.IsMessageId(messageId) || !OpenCodeDocumentAction.IsToolId(toolId))
            return null;

        bool? terminalSucceeded = null;
        string? cursor = null;
        for (var i = 0; i < MaxPages && broker.IsFamilySession(sessionId); i++)
        {
            var query = $"limit={PageSize}&" + (cursor is null ? "order=desc" : $"cursor={Uri.EscapeDataString(cursor)}");
            await using var stream = await broker.StartApiRequestAsync(
                new("GET", $"/api/session/{sessionId}/message?{query}", []), cancellationToken).ConfigureAwait(false);
            if ((await stream.ResponseStart.WaitAsync(cancellationToken).ConfigureAwait(false)).Status != 200)
                return null;

            using var buffer = new MemoryStream();
            await foreach (var chunk in stream.Body.ReadAllAsync(cancellationToken).ConfigureAwait(false))
            {
                if (buffer.Length + chunk.Length > 1024 * 1024)
                    return null;
                buffer.Write(chunk);
            }
            await stream.Completion.WaitAsync(cancellationToken).ConfigureAwait(false);
            using var page = JsonDocument.Parse(buffer.GetBuffer().AsMemory(0, (int)buffer.Length), new JsonDocumentOptions { MaxDepth = 64 });
            if (!Property(page.RootElement, "data", JsonValueKind.Array, out var messages)
                || messages.GetArrayLength() > PageSize)
                return null;

            foreach (var message in messages.EnumerateArray())
            {
                var type = Text(message, "type");
                var id = Text(message, "id");
                if (type == "idle")
                {
                    terminalSucceeded = Text(message, "outcome") == "succeeded";
                    continue;
                }

                if (id != messageId)
                    continue;
                if (terminalSucceeded != true || type != "assistant" || !OpenCodeApiPolicy.IsMessageId(id)
                    || message.TryGetProperty("error", out _)
                    || !Property(message, "content", JsonValueKind.Array, out var parts))
                    return null;
                foreach (var part in parts.EnumerateArray())
                {
                    if (ParseCompletedTool(id!, part) is { } result && result.ToolId == toolId)
                        return result;
                }
                return null;
            }

            if (messages.GetArrayLength() < PageSize)
                return null;
            if (!Property(page.RootElement, "cursor", JsonValueKind.Object, out var cursors)
                || Text(cursors, "next") is not { Length: > 0 and <= 1024 } next || next == cursor)
                return null;
            cursor = next;
        }

        return null;
    }

    internal static OpenCodeDocumentResult? ParseCompletedTool(string messageId, JsonElement part)
    {
        var id = Text(part, "id");
        var toolName = Text(part, "name");
        if (!IsArtifactProducingTool(toolName) || Text(part, "type") != "tool" || !OpenCodeDocumentAction.IsToolId(id)
            || !Property(part, "executed", JsonValueKind.False, out _)
            || !Property(part, "state", JsonValueKind.Object, out var state)
            || Text(state, "status") != "completed"
            || !Property(state, "input", JsonValueKind.Object, out var input)
            || !Property(state, "content", JsonValueKind.Array, out var content)
            || content.GetArrayLength() != 1 || Text(content[0], "type") != "text"
            || Text(content[0], "text") is not { Length: > 0 } output
            || output.Length > (toolName == "docs_edit_xlsx" ? MaxExcelEditResultChars : MaxToolResultChars))
            return null;

        try
        {
            var usesOutputPath = toolName is
                "docs_edit_docx" or "docs_edit_xlsx" or "docs_edit_pptx"
                or "docs_edit_pdf" or "docs_fill_template" or "docs_convert_document";
            var outputPath = Text(input, usesOutputPath ? "outputPath" : "path");
            if (!usesOutputPath && Text(input, "outputPath") is not null)
                return null;
            var result = ParseOutput(messageId, id!, outputPath, output);
            return result is null ? null : result with { SourcePaths = ConsumedSourcePaths(toolName!, input) };
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private static IReadOnlyList<string> ConsumedSourcePaths(string toolName, JsonElement input)
    {
        var paths = new List<string>();
        if ((toolName is "docs_edit_docx" or "docs_edit_xlsx" or "docs_edit_pptx" or "docs_edit_pdf"
            or "docs_fill_template" or "docs_convert_document")
            && Text(input, "path") is { Length: > 0 } path)
        {
            paths.Add(path);
        }

        if (toolName == "docs_edit_pdf"
            && Property(input, "edit", JsonValueKind.Object, out var edit)
            && Property(edit, "inputPaths", JsonValueKind.Array, out var inputPaths))
        {
            foreach (var item in inputPaths.EnumerateArray())
            {
                if (item.ValueKind == JsonValueKind.String && item.GetString() is { Length: > 0 } mergePath)
                    paths.Add(mergePath);
            }
        }

        return paths;
    }

    internal static IReadOnlyList<OpenCodeDocumentResult> UserFacingResults(
        IReadOnlyList<OpenCodeDocumentResult> results, string? finalAssistantText = null)
    {
        if (!string.IsNullOrEmpty(finalAssistantText))
        {
            // Match whole filenames like the OpenCode cards, not a suffix of final-report.docx.
            var names = Regex.Matches(finalAssistantText,
                @"(?<![\p{L}\p{N}_.-])[A-Za-z0-9][A-Za-z0-9_-]{0,94}\.[A-Za-z]{3,4}(?!\.?[\p{L}\p{N}_-])")
                .Select(match => match.Value).ToHashSet(StringComparer.OrdinalIgnoreCase);
            var mentioned = results.Where(result => names.Contains(result.Name)).ToArray();
            if (mentioned.Length != 0)
                return mentioned;
        }

        var consumed = new HashSet<string>(
            results.SelectMany(result => result.SourcePaths)
                .Where(path => path.StartsWith("output/", StringComparison.OrdinalIgnoreCase)),
            StringComparer.OrdinalIgnoreCase);
        if (consumed.Count == 0)
            return results;
        return results.Where(result => !consumed.Contains("output/" + result.Name)).ToArray();
    }

    private static bool IsArtifactProducingTool(string? name) => name is
        "docs_create_docx" or "docs_edit_docx"
        or "docs_create_xlsx" or "docs_edit_xlsx"
        or "docs_create_pptx" or "docs_edit_pptx"
        or "docs_create_pdf" or "docs_edit_pdf"
        or "docs_create_eml" or "docs_fill_template"
        or "docs_convert_document";

    private static OpenCodeDocumentResult? ParseOutput(string messageId, string id, string? inputPath, string output)
    {
        using var json = JsonDocument.Parse(output, new JsonDocumentOptions { MaxDepth = 8 });
        var root = json.RootElement;
        var value = root;
        if (Property(root, "artifact", JsonValueKind.Object, out var artifact))
        {
            if (!Property(root, "committed", JsonValueKind.True, out _))
                return null;
            value = artifact;
        }

        if (!Property(root, "valid", JsonValueKind.True, out _)
            || !Property(value, "valid", JsonValueKind.True, out _)
            || !Property(value, "reopenedOk", JsonValueKind.True, out _)
            || !Property(value, "download", JsonValueKind.Object, out var download)
            || Text(download, "name") is not { } name || !OpenCodeApiPolicy.IsDocumentDownloadName(name)
            || !TryGetMimeForDocumentName(name, out var extension, out var mime)
            || Text(value, "format") != extension[1..]
            || Text(value, "path") != "output/" + name
            || inputPath != "output/" + name
            || Text(download, "type") != "file"
            || Text(download, "mime") != mime
            || Text(download, "uri") != "https://hub-opencode.local/api/hub-documents/download?name=" + name
            || !TryReadSize(value, out var size) || !TryReadSize(download, out var downloadSize) || size != downloadSize
            || Text(value, "sha256") is not { Length: 64 } digest || !digest.All(Uri.IsHexDigit))
            return null;
        return new(messageId, id, name, size, digest.ToUpperInvariant());
    }

    internal static bool TryGetMimeForDocumentName(string name, out string extension, out string mime)
    {
        extension = Path.GetExtension(name);
        mime = extension switch
        {
            ".docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            ".xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            ".pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            ".pdf" => "application/pdf",
            ".txt" => "text/plain; charset=utf-8",
            ".csv" => "text/csv; charset=utf-8",
            ".tsv" => "text/tab-separated-values; charset=utf-8",
            ".eml" => "message/rfc822",
            _ => string.Empty,
        };
        return mime.Length != 0;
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
