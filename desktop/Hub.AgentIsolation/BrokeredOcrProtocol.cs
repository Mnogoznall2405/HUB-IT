using System.Buffers.Binary;
using System.Text;
using System.Text.Json;

namespace Hub.AgentIsolation;

/// <summary>
/// Fixed-shape OCR invocation request crossing from the pinned document-MCP host to the trusted
/// broker. It deliberately contains no executable, model, working-directory, environment, or
/// argument-vector fields: the broker alone owns every path and the worker command line.
/// </summary>
public sealed record BrokeredOcrRequest(
    string ExpectedSha256,
    string Profile,
    IReadOnlyList<int> Pages,
    long InputLength,
    int TimeoutMs);

public sealed record BrokeredOcrResponseMetadata(int WorkerExitCode, long OutputLength);

public sealed class BrokeredOcrException : InvalidOperationException
{
    public BrokeredOcrException(string code, string message)
        : base(message)
    {
        Code = code;
    }

    public string Code { get; }
}

public static class BrokeredOcrWire
{
    public const int Version = 1;
    public const int MaxHeaderBytes = 16 * 1024;
    public const long MaxInputBytes = 64L * 1024 * 1024;
    public const long MaxOutputBytes = 8L * 1024 * 1024;
    public const int MaxPages = 20;
    public const int MinTimeoutMs = 5_000;
    // The existing document-OCR workload contract is up to 20 scanned pages at roughly
    // 20-30 seconds per page, so ten minutes remains the realistic hard ceiling.
    public const int MaxTimeoutMs = 600_000;

    internal static byte[] SerializeRequest(BrokeredOcrRequest request)
    {
        ValidateRequest(request);
        using var output = new MemoryStream();
        using (var writer = new Utf8JsonWriter(output))
        {
            writer.WriteStartObject();
            writer.WriteNumber("version", Version);
            writer.WriteString("expectedSha256", request.ExpectedSha256);
            writer.WriteString("profile", request.Profile);
            writer.WritePropertyName("pages");
            writer.WriteStartArray();
            foreach (var page in request.Pages) writer.WriteNumberValue(page);
            writer.WriteEndArray();
            writer.WriteNumber("inputLength", request.InputLength);
            writer.WriteNumber("timeoutMs", request.TimeoutMs);
            writer.WriteEndObject();
        }

        return output.ToArray();
    }

    internal static BrokeredOcrRequest ParseRequest(ReadOnlyMemory<byte> payload)
    {
        using var document = ParseObject(payload, "OCR request");
        var root = document.RootElement;
        RejectUnknownProperties(root, "version", "expectedSha256", "profile", "pages", "inputLength", "timeoutMs");
        if (GetInt(root, "version") != Version) throw Invalid("OCR request version is unsupported.");
        var hash = GetString(root, "expectedSha256", 64);
        var profile = GetString(root, "profile", 32);
        var pagesProperty = GetProperty(root, "pages", JsonValueKind.Array);
        var pages = new List<int>();
        foreach (var item in pagesProperty.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Number || !item.TryGetInt32(out var page)) throw Invalid("OCR request pages are malformed.");
            pages.Add(page);
        }

        var inputLength = GetLong(root, "inputLength");
        var timeout = GetInt(root, "timeoutMs");
        var request = new BrokeredOcrRequest(hash, profile, pages, inputLength, timeout);
        ValidateRequest(request);
        return request;
    }

    public static void ValidateRequest(BrokeredOcrRequest request)
    {
        if (!IsHex64(request.ExpectedSha256)) throw Invalid("OCR request input hash is not a SHA256 hex digest.");
        if (request.Profile is not ("fast" or "structure" or "accurate")) throw Invalid("OCR request profile is not recognized.");
        if (request.Pages.Count == 0 || request.Pages.Count > MaxPages) throw Invalid("OCR request page count is outside the fixed budget.");
        if (request.Pages.Any(page => page <= 0) || request.Pages.Distinct().Count() != request.Pages.Count) throw Invalid("OCR request pages are malformed.");
        if (request.InputLength <= 0 || request.InputLength > MaxInputBytes) throw Invalid("OCR request input length is outside the fixed budget.");
        if (request.TimeoutMs < MinTimeoutMs || request.TimeoutMs > MaxTimeoutMs) throw Invalid("OCR request timeout is outside the fixed budget.");
    }

    internal static byte[] SerializeResponse(int workerExitCode, long outputLength)
    {
        if (outputLength < 0 || outputLength > MaxOutputBytes) throw Invalid("OCR response output length is outside the fixed budget.");
        return JsonSerializer.SerializeToUtf8Bytes(new
        {
            version = Version,
            status = "ok",
            workerExitCode,
            outputLength,
        });
    }

    internal static byte[] SerializeError(string code, string message)
    {
        return JsonSerializer.SerializeToUtf8Bytes(new
        {
            version = Version,
            status = "error",
            code = BoundedText(code, 96, "ocr-failed"),
            message = BoundedText(message, 512, "The brokered OCR invocation failed."),
        });
    }

    internal static BrokeredOcrResponseMetadata ParseResponse(ReadOnlyMemory<byte> payload, out long outputLength)
    {
        using var document = ParseObject(payload, "OCR response");
        var root = document.RootElement;
        RejectUnknownProperties(root, "version", "status", "workerExitCode", "outputLength", "code", "message");
        if (GetInt(root, "version") != Version) throw Invalid("OCR response version is unsupported.");
        var status = GetString(root, "status", 16);
        if (status == "error")
        {
            var code = GetString(root, "code", 96);
            var message = GetString(root, "message", 512);
            throw new BrokeredOcrException(code, message);
        }

        if (status != "ok") throw Invalid("OCR response status is malformed.");
        var exitCode = GetInt(root, "workerExitCode");
        outputLength = GetLong(root, "outputLength");
        if (outputLength <= 0 || outputLength > MaxOutputBytes) throw Invalid("OCR response output length is outside the fixed budget.");
        return new BrokeredOcrResponseMetadata(exitCode, outputLength);
    }

    internal static byte[] LengthPrefix(int length)
    {
        var bytes = new byte[4];
        BinaryPrimitives.WriteInt32LittleEndian(bytes, length);
        return bytes;
    }

    internal static async Task<int> ReadLengthAsync(Stream stream, CancellationToken cancellationToken)
    {
        var bytes = new byte[4];
        await ReadExactAsync(stream, bytes, cancellationToken).ConfigureAwait(false);
        var length = BinaryPrimitives.ReadInt32LittleEndian(bytes);
        if (length <= 0 || length > MaxHeaderBytes) throw Invalid("A length-prefixed OCR control header is outside the fixed budget.");
        return length;
    }

    internal static async Task<byte[]> ReadExactAsync(Stream stream, int length, CancellationToken cancellationToken)
    {
        var bytes = new byte[length];
        await ReadExactAsync(stream, bytes, cancellationToken).ConfigureAwait(false);
        return bytes;
    }

    internal static async Task ReadExactAsync(Stream stream, Memory<byte> destination, CancellationToken cancellationToken)
    {
        var offset = 0;
        while (offset < destination.Length)
        {
            var read = await stream.ReadAsync(destination[offset..], cancellationToken).ConfigureAwait(false);
            if (read == 0) throw new EndOfStreamException("The brokered OCR pipe ended before a bounded message completed.");
            offset += read;
        }
    }

    private static bool IsHex64(string value) =>
        value.Length == 64 && value.All(Uri.IsHexDigit);

    private static string BoundedText(string value, int maxChars, string fallback)
    {
        var cleaned = new string(value.Select(ch => char.IsControl(ch) ? ' ' : ch).ToArray()).Trim();
        if (cleaned.Length == 0) cleaned = fallback;
        return cleaned.Length <= maxChars ? cleaned : cleaned[..maxChars];
    }

    private static JsonDocument ParseObject(ReadOnlyMemory<byte> payload, string name)
    {
        JsonDocument document;
        try
        {
            document = JsonDocument.Parse(payload, new JsonDocumentOptions { MaxDepth = 8 });
        }
        catch (JsonException)
        {
            throw new BrokeredOcrException("malformed-input", $"The {name} contains malformed JSON.");
        }

        if (document.RootElement.ValueKind != JsonValueKind.Object)
        {
            document.Dispose();
            throw Invalid($"The {name} is not a JSON object.");
        }

        return document;
    }

    private static void RejectUnknownProperties(JsonElement root, params string[] allowed)
    {
        var names = allowed.ToHashSet(StringComparer.Ordinal);
        if (root.EnumerateObject().Any(property => !names.Contains(property.Name)))
            throw Invalid("The fixed OCR wire shape contains an unexpected property.");
    }

    private static JsonElement GetProperty(JsonElement root, string name, JsonValueKind kind)
    {
        if (!root.TryGetProperty(name, out var property) || property.ValueKind != kind) throw Invalid($"The required {name} property is missing or malformed.");
        return property;
    }

    private static string GetString(JsonElement root, string name, int maxLength)
    {
        var value = GetProperty(root, name, JsonValueKind.String).GetString();
        if (string.IsNullOrEmpty(value) || value.Length > maxLength) throw Invalid($"The required {name} property is missing or too large.");
        return value;
    }

    private static int GetInt(JsonElement root, string name)
    {
        var property = GetProperty(root, name, JsonValueKind.Number);
        if (!property.TryGetInt32(out var value)) throw Invalid($"The required {name} property is not an integer.");
        return value;
    }

    private static long GetLong(JsonElement root, string name)
    {
        var property = GetProperty(root, name, JsonValueKind.Number);
        if (!property.TryGetInt64(out var value)) throw Invalid($"The required {name} property is not an integer.");
        return value;
    }

    private static BrokeredOcrException Invalid(string message) => new("malformed-input", message);
}
