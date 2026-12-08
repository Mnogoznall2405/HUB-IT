using System.Runtime.InteropServices;

namespace Hub.AgentIsolation;

/// <summary>
/// Ownership transfer for pipe frame payloads. Frames are allocated fresh per read and never
/// pooled or reused, so when the payload memory covers its entire backing array the array can
/// be adopted zero-copy; anything else (caller-owned memory, slices) falls back to one copy.
/// </summary>
internal static class PipeFramePayload
{
    public static byte[] Materialize(ReadOnlyMemory<byte> payload)
    {
        if (MemoryMarshal.TryGetArray(payload, out var segment)
            && segment.Offset == 0
            && segment.Array is { } array
            && segment.Count == array.Length)
        {
            return array;
        }

        return payload.ToArray();
    }
}
