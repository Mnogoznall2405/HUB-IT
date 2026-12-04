using System.Globalization;
using System.Text;
using System.Text.Json;

namespace Hub.AgentIsolation;

internal sealed record OpenCodeWebPermission(string SessionId, string RequestId, string Action, string Target)
{
    internal const string EgressHeader = "x-hub-web-permission";

    internal static bool IsTarget(string? action, string? target)
    {
        if (target is null || target.Length == 0 || Encoding.UTF8.GetByteCount(target) > 2048
            || target.Any(ch => char.IsControl(ch) || char.GetUnicodeCategory(ch) == UnicodeCategory.Format))
            return false;

        return action switch
        {
            "websearch" => target.Length <= 1000 && target == target.Trim(),
            "webfetch" => Uri.TryCreate(target, UriKind.Absolute, out var uri)
                && uri.Scheme == "https" && uri.Port == 443
                && uri.UserInfo.Length == 0 && uri.Fragment.Length == 0 && uri.AbsoluteUri == target,
            _ => false,
        };
    }

    internal static OpenCodeWebPermission? Read(JsonElement data)
    {
        if (data.ValueKind != JsonValueKind.Object)
            return null;

        var sessionId = Text(data, "sessionID");
        var requestId = Text(data, "id");
        var action = Text(data, "action");
        if (!OpenCodeApiPolicy.IsValidSessionId(sessionId) || !OpenCodeApiPolicy.IsPermissionRequestId(requestId)
            || !data.TryGetProperty("source", out var source) || Text(source, "type") != "tool"
            || !data.TryGetProperty("resources", out var resources)
            || resources.ValueKind != JsonValueKind.Array || resources.GetArrayLength() != 1
            || resources[0].ValueKind != JsonValueKind.String)
            return null;

        var target = resources[0].GetString();
        return IsTarget(action, target) ? new(sessionId!, requestId!, action!, target!) : null;
    }

    internal static string? Text(JsonElement element, string name) =>
        element.ValueKind == JsonValueKind.Object && element.TryGetProperty(name, out var value)
            && value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    internal static string? ReadSearchQuery(byte[]? body)
    {
        if (body is not { Length: > 0 and <= 16384 })
            return null;
        try
        {
            using var json = JsonDocument.Parse(body, new JsonDocumentOptions { MaxDepth = 5 });
            var root = json.RootElement;
            // Pin the non-query fields emitted by the stock client. Otherwise a request ID
            // could disclose arbitrary text that was not included in the approval.
            if (Text(root, "jsonrpc") != "2.0" || Text(root, "method") != "tools/call"
                || !HasKeys(root, "jsonrpc", "id", "method", "params")
                || root.GetProperty("id").ValueKind != JsonValueKind.Number
                || root.GetProperty("id").GetRawText() != "1")
                return null;

            var parameters = root.GetProperty("params");
            if (Text(parameters, "name") != "web_search_exa" || !HasKeys(parameters, "name", "arguments"))
                return null;
            var arguments = parameters.GetProperty("arguments");
            if (!HasKeys(arguments, "query", "numResults")
                || arguments.GetProperty("numResults").ValueKind != JsonValueKind.Number
                || arguments.GetProperty("numResults").GetRawText() != "8")
                return null;
            return Text(arguments, "query");
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private static bool HasKeys(JsonElement element, params string[] keys) =>
        element.ValueKind == JsonValueKind.Object && element.EnumerateObject().Count() == keys.Length
        && keys.All(key => element.TryGetProperty(key, out _));
}
