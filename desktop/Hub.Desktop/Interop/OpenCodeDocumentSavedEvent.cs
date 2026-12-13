using System.ComponentModel;
using System.IO;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.RegularExpressions;
using Hub.Desktop.OpenCode;
using Microsoft.Web.WebView2.Core;

namespace Hub.Desktop.Interop;

/// <summary>
/// Trusted metadata validation for the host-emitted <c>opencode.documentSaved</c> portal event.
/// Pure helper: the broker boundary cannot be driven end-to-end in tests, so every malformed
/// shape is rejected here before anything reaches the WebView host. The event intentionally
/// carries only the receipt-verified metadata (never the raw path, never document bytes).
/// </summary>
internal static class OpenCodeDocumentSavedEvent
{
    internal const int MaxBodyBytes = 4096;
    internal const long MaxDocumentBytes = 8L * 1024 * 1024;

    private static readonly Regex ReceiptFileName = new(
        @"\A[A-Za-z0-9][A-Za-z0-9_-]{0,94}(?: \([1-9][0-9]?\))?\.(?:docx|xlsx|pptx|pdf|txt|csv|tsv|eml)\z",
        RegexOptions.Compiled | RegexOptions.CultureInvariant);

    internal static bool TryCreate(
        byte[] body,
        string instanceId,
        string sessionId,
        string messageId,
        string toolId,
        out string? json,
        Action<OpenCodeSavedCopy>? register = null)
    {
        json = null;
        if (body is not { Length: > 0 and <= MaxBodyBytes })
            return false;
        if (string.IsNullOrEmpty(instanceId) || string.IsNullOrEmpty(sessionId)
            || string.IsNullOrEmpty(messageId) || string.IsNullOrEmpty(toolId))
            return false;

        try
        {
            using var document = JsonDocument.Parse(body, new JsonDocumentOptions { MaxDepth = 2 });
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
                return false;

            string? path = null;
            long size = 0;
            string? sha256 = null;
            var fields = 0;
            foreach (var field in root.EnumerateObject())
            {
                fields++;
                switch (field.Name)
                {
                    case "path" when path is null && field.Value.ValueKind == JsonValueKind.String:
                        path = field.Value.GetString();
                        break;
                    case "size" when size == 0 && field.Value.ValueKind == JsonValueKind.Number && field.Value.TryGetInt64(out var parsed):
                        size = parsed;
                        break;
                    case "sha256" when sha256 is null && field.Value.ValueKind == JsonValueKind.String:
                        sha256 = field.Value.GetString();
                        break;
                    default:
                        return false;
                }
            }

            // Exactly the trusted broker shape: no extra fields are ever mirrored into the event.
            if (fields != 3 || path is not { Length: > 0 } || sha256 is null)
                return false;
            if (!Path.IsPathFullyQualified(path) || path.IndexOfAny(Path.GetInvalidPathChars()) >= 0)
                return false;
            var fileName = Path.GetFileName(path);
            if (fileName is not { Length: > 0 } || fileName == path || !ReceiptFileName.IsMatch(fileName))
                return false;
            if (size is <= 0 or > MaxDocumentBytes)
                return false;
            if (sha256.Length != 64 || !sha256.All(Uri.IsHexDigit))
                return false;

            var payload = new Dictionary<string, object>
            {
                ["version"] = 1,
                ["type"] = "opencode.documentSaved",
                ["instanceId"] = instanceId,
                ["sessionId"] = sessionId,
                ["messageId"] = messageId,
                ["toolId"] = toolId,
                ["fileName"] = fileName,
                ["size"] = size,
                ["sha256"] = sha256,
            };
            if (register is not null)
            {
                var id = Guid.NewGuid().ToString("N");
                register(new OpenCodeSavedCopy(id, path, checked((int)size), sha256));
                payload["receiptId"] = id;
            }
            json = JsonSerializer.Serialize(payload);
            return true;
        }
        catch (JsonException)
        {
            return false;
        }
    }
}

internal sealed record OpenCodeSavedCopy(string Id, string FullPath, int Size, string Sha256)
{
    internal byte[]? ReadVerified()
    {
        try
        {
            using var directory = new OpenCodeExportDirectory(Path.GetDirectoryName(FullPath)!);
            using var file = directory.OpenRead(Path.GetFileName(FullPath));
            if (file.Length != Size || Size <= 0 || Size > OpenCodeDocumentSavedEvent.MaxDocumentBytes)
                return null;
            var bytes = new byte[Size];
            file.ReadExactly(bytes);
            return string.Equals(Convert.ToHexString(SHA256.HashData(bytes)), Sha256, StringComparison.OrdinalIgnoreCase)
                ? bytes : null;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or Win32Exception or ArgumentException)
        {
            return null;
        }
    }

    internal static void PostResult(CoreWebView2 core, OpenCodeReadSavedCommand command, byte[]? bytes)
    {
        var metadata = JsonSerializer.Serialize(new
        {
            version = 1, type = "opencode.savedCopy", instanceId = command.InstanceId,
            requestId = command.RequestId, receiptId = command.ReceiptId,
        });
        if (bytes is not null)
        {
            using var buffer = core.Environment.CreateSharedBuffer((ulong)bytes.Length);
            using (var stream = buffer.OpenStream()) stream.Write(bytes);
            core.PostSharedBufferToScript(buffer, CoreWebView2SharedBufferAccess.ReadOnly, metadata);
            return;
        }
        core.PostWebMessageAsJson(metadata);
    }
}
