using System.Text.Json;

namespace Hub.AgentIsolation;

internal readonly record struct OpenCodeDocumentAction(string MessageId, string ToolId, string Action)
{
    internal static bool IsToolId(string? id) => id is { Length: > 0 and <= 128 }
        && id.All(ch => char.IsAsciiLetterOrDigit(ch) || ch is '-' or '_' or '.' or ':');

    internal static bool TryParse(byte[]? body, out OpenCodeDocumentAction action)
    {
        action = default;
        if (body is not { Length: > 0 and <= 512 })
            return false;

        try
        {
            using var json = JsonDocument.Parse(body, new JsonDocumentOptions { MaxDepth = 2 });
            if (json.RootElement.ValueKind != JsonValueKind.Object)
                return false;

            string? messageId = null, toolId = null, verb = null;
            foreach (var field in json.RootElement.EnumerateObject())
            {
                if (field.Value.ValueKind != JsonValueKind.String)
                    return false;
                switch (field.Name)
                {
                    case "messageId" when messageId is null: messageId = field.Value.GetString(); break;
                    case "toolId" when toolId is null: toolId = field.Value.GetString(); break;
                    case "action" when verb is null: verb = field.Value.GetString(); break;
                    default: return false;
                }
            }

            if (!OpenCodeApiPolicy.IsMessageId(messageId) || !IsToolId(toolId) || verb is not ("open" or "reveal" or "save"))
                return false;
            action = new OpenCodeDocumentAction(messageId!, toolId!, verb!);
            return true;
        }
        catch (JsonException)
        {
            return false;
        }
    }
}
