using System.Buffers;
using System.Security.Cryptography;
using System.Text.Json;

namespace Hub.Agent.Core.Inventory;

internal static class InventorySnapshotHash
{
    internal static string Compute(List<Dictionary<string, object?>> items, Func<object?, string?> format)
    {
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        var buffer = new ArrayBufferWriter<byte>();
        using var writer = new Utf8JsonWriter(buffer);
        writer.WriteStartArray();
        foreach (var item in items)
        {
            writer.WriteStartObject();
            foreach (var pair in item.OrderBy(pair => pair.Key, StringComparer.Ordinal))
                writer.WriteString(pair.Key, format(pair.Value));
            writer.WriteEndObject();
            if (writer.BytesPending >= 16 * 1024) AppendChunk();
        }
        writer.WriteEndArray();
        AppendChunk();
        return Convert.ToHexString(hash.GetHashAndReset()).ToLowerInvariant();

        void AppendChunk()
        {
            // Flush the bytes, not the JSON structure: the next row still needs its comma.
            writer.Flush();
            hash.AppendData(buffer.WrittenSpan);
            buffer.ResetWrittenCount();
        }
    }
}
