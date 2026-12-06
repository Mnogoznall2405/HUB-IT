using System.Text;
using System.Text.Json;

namespace Hub.AgentIsolation;

internal static class OpenCodePipeBrokerProtocol
{
    public const int ProtocolVersion = 2;

    public static byte[] SerializeInit(IReadOnlyList<string> environmentAllowlist, string? configJson = null)
    {
        using var output = new MemoryStream();
        using (var writer = new Utf8JsonWriter(output))
        {
            writer.WriteStartObject();
            writer.WriteNumber("version", ProtocolVersion);
            writer.WritePropertyName("envAllowlist");
            writer.WriteStartArray();
            foreach (var name in environmentAllowlist)
            {
                writer.WriteStringValue(name);
            }

            writer.WriteEndArray();
            if (configJson is not null)
            {
                writer.WritePropertyName("config");
                using var config = JsonDocument.Parse(configJson);
                config.RootElement.WriteTo(writer);
            }

            writer.WriteEndObject();
        }

        return output.ToArray();
    }

    public static void ValidateReady(ReadOnlyMemory<byte> payload)
    {
        if (payload.IsEmpty || payload.Length > 1024)
        {
            throw Malformed("The Ready frame payload is missing or too large.");
        }

        using var document = ParseJsonObject(payload, "Ready");
        var version = GetRequiredProperty(document.RootElement, "version", JsonValueKind.Number);
        if (!version.TryGetInt32(out var value) || value != ProtocolVersion)
        {
            throw Malformed("The Ready frame does not declare protocol v2.");
        }
    }

    public static byte[] SerializeApiRequest(OpenCodeApiRequestMetadata request)
    {
        using var output = new MemoryStream();
        using (var writer = new Utf8JsonWriter(output))
        {
            writer.WriteStartObject();
            writer.WriteString("method", request.Method);
            writer.WriteString("path", request.Path);
            writer.WritePropertyName("headers");
            writer.WriteStartObject();
            foreach (var header in request.Headers)
            {
                writer.WriteString(header.Key, header.Value);
            }

            writer.WriteEndObject();
            if (request.Body is not null)
            {
                writer.WriteBase64String("bodyBase64", request.Body);
            }

            writer.WriteEndObject();
        }

        return output.ToArray();
    }

    public static OpenCodeApiResponseMetadata ParseApiResponseStart(ReadOnlyMemory<byte> payload)
    {
        if (payload.IsEmpty)
        {
            throw Malformed("The ResponseStart payload is empty.");
        }

        using var document = ParseJsonObject(payload, "ResponseStart");
        var statusProperty = GetRequiredProperty(document.RootElement, "status", JsonValueKind.Number);
        if (!statusProperty.TryGetInt32(out var status) || status < 100 || status > 999)
        {
            throw Malformed("The ResponseStart status is outside the valid HTTP status range.");
        }

        var statusText = string.Empty;
        if (TryGetSingleProperty(document.RootElement, "statusText", out var statusTextProperty))
        {
            if (statusTextProperty.ValueKind != JsonValueKind.String || (statusTextProperty.GetString()?.Length ?? 0) > 1024)
            {
                throw Malformed("The ResponseStart statusText is invalid.");
            }

            statusText = statusTextProperty.GetString() ?? string.Empty;
        }

        var headers = Array.Empty<KeyValuePair<string, string>>().AsEnumerable();
        if (TryGetSingleProperty(document.RootElement, "headers", out var headersProperty))
        {
            headers = ParseHeaders(headersProperty, "ResponseStart");
        }

        return new OpenCodeApiResponseMetadata(status, statusText, headers.ToArray());
    }

    public static OpenCodePipeErrorInfo ParseError(ReadOnlyMemory<byte> payload)
    {
        if (payload.IsEmpty || payload.Length > 4096)
        {
            throw Malformed("The Error payload is missing or too large.");
        }

        using var document = ParseJsonObject(payload, "Error");
        var code = GetRequiredString(document.RootElement, "code", 256);
        var message = GetRequiredString(document.RootElement, "message", 2048);
        return new OpenCodePipeErrorInfo(code, message);
    }

    public static byte[] SerializeError(string code, string message)
    {
        return JsonSerializer.SerializeToUtf8Bytes(new { code, message });
    }

    public static OpenCodeEgressRequestStartWire ParseEgressRequestStart(ReadOnlyMemory<byte> payload)
    {
        using var document = ParseJsonObject(payload, "EgressRequestStart");
        var method = GetRequiredString(document.RootElement, "method", 64);
        var url = GetRequiredString(document.RootElement, "url", 16 * 1024);
        var redirect = GetRequiredString(document.RootElement, "redirect", 32);
        var timeoutProperty = GetRequiredProperty(document.RootElement, "timeout", JsonValueKind.Number);
        if (!timeoutProperty.TryGetDouble(out var timeoutMilliseconds) || !double.IsFinite(timeoutMilliseconds))
        {
            throw Malformed("The EgressRequestStart timeout is not a finite number.");
        }

        var bodyMode = GetRequiredString(document.RootElement, "bodyMode", 32);
        var headersProperty = GetRequiredProperty(document.RootElement, "headers", JsonValueKind.Array);
        var headers = ParseHeaderArray(headersProperty, "EgressRequestStart").ToArray();
        return new OpenCodeEgressRequestStartWire(method, url, redirect, timeoutMilliseconds, headers, bodyMode);
    }

    private static JsonDocument ParseJsonObject(ReadOnlyMemory<byte> payload, string frameName)
    {
        JsonDocument document;
        try
        {
            document = JsonDocument.Parse(payload, new JsonDocumentOptions { MaxDepth = 16 });
        }
        catch (JsonException exception)
        {
            throw new OpenCodePipeBrokerException("malformed-input", $"The {frameName} frame contains malformed JSON.", exception);
        }

        if (document.RootElement.ValueKind != JsonValueKind.Object)
        {
            document.Dispose();
            throw Malformed($"The {frameName} frame payload is not a JSON object.");
        }

        return document;
    }

    private static string GetRequiredString(JsonElement root, string name, int maxLength)
    {
        var property = GetRequiredProperty(root, name, JsonValueKind.String);
        var value = property.GetString();
        if (value is null || value.Length == 0 || value.Length > maxLength || Encoding.UTF8.GetByteCount(value) > maxLength)
        {
            throw Malformed($"The {name} property is missing, empty, or too large.");
        }

        return value;
    }

    private static JsonElement GetRequiredProperty(JsonElement root, string name, JsonValueKind kind)
    {
        if (!TryGetSingleProperty(root, name, out var property) || property.ValueKind != kind)
        {
            throw Malformed($"The required {name} property is missing or has the wrong JSON type.");
        }

        return property;
    }

    private static bool TryGetSingleProperty(JsonElement root, string name, out JsonElement property)
    {
        var found = false;
        property = default;
        foreach (var candidate in root.EnumerateObject())
        {
            if (!string.Equals(candidate.Name, name, StringComparison.Ordinal))
            {
                continue;
            }

            if (found)
            {
                throw Malformed($"The {name} property is duplicated.");
            }

            found = true;
            property = candidate.Value;
        }

        return found;
    }

    private static IEnumerable<KeyValuePair<string, string>> ParseHeaders(JsonElement headers, string frameName)
    {
        if (headers.ValueKind == JsonValueKind.Object)
        {
            foreach (var property in headers.EnumerateObject())
            {
                if (property.Value.ValueKind != JsonValueKind.String)
                {
                    throw Malformed($"A {frameName} header value is not a string.");
                }

                yield return new KeyValuePair<string, string>(property.Name, property.Value.GetString() ?? string.Empty);
            }

            yield break;
        }

        if (headers.ValueKind == JsonValueKind.Array)
        {
            foreach (var header in ParseHeaderArray(headers, frameName))
            {
                yield return header;
            }

            yield break;
        }

        throw Malformed($"The {frameName} headers property is neither an object nor an array of pairs.");
    }

    private static IEnumerable<KeyValuePair<string, string>> ParseHeaderArray(JsonElement headers, string frameName)
    {
        foreach (var header in headers.EnumerateArray())
        {
            if (header.ValueKind != JsonValueKind.Array || header.GetArrayLength() != 2)
            {
                throw Malformed($"A {frameName} header entry is not a two-element array.");
            }

            using var enumerator = header.EnumerateArray();
            if (!enumerator.MoveNext() || enumerator.Current.ValueKind != JsonValueKind.String)
            {
                throw Malformed($"A {frameName} header name is not a string.");
            }

            var name = enumerator.Current.GetString() ?? string.Empty;
            if (!enumerator.MoveNext() || enumerator.Current.ValueKind != JsonValueKind.String)
            {
                throw Malformed($"A {frameName} header value is not a string.");
            }

            yield return new KeyValuePair<string, string>(name, enumerator.Current.GetString() ?? string.Empty);
        }
    }

    private static OpenCodePipeBrokerException Malformed(string message)
    {
        return new OpenCodePipeBrokerException("malformed-input", message);
    }
}

internal sealed record OpenCodeEgressRequestStartWire(
    string Method,
    string Url,
    string Redirect,
    double TimeoutMilliseconds,
    IReadOnlyList<KeyValuePair<string, string>> Headers,
    string BodyMode);
