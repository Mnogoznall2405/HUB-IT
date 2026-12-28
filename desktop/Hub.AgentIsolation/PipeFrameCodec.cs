using System.Buffers.Binary;
using System.IO;

namespace Hub.AgentIsolation;

public enum PipeFrameType : byte
{
    Init = 0x01,
    Ready = 0x02,
    Request = 0x03,
    ResponseStart = 0x04,
    ResponseData = 0x05,
    ResponseEnd = 0x06,
    Cancel = 0x07,
    Shutdown = 0x08,
    Error = 0x09,
    EgressRequestStart = 0x0A,
    EgressRequestData = 0x0B,
    EgressRequestEnd = 0x0C,
    EgressResponseStart = 0x0D,
    EgressResponseData = 0x0E,
    EgressResponseEnd = 0x0F,
    EgressError = 0x10,
    EgressCancel = 0x11,
}

public readonly record struct PipeFrame(PipeFrameType Type, uint StreamId, ReadOnlyMemory<byte> Payload)
{
    // Host-only marker. The validated request path authorizes a larger write.
    // No new wire flag, and the inbound reader retains its original bound.
    internal bool IsPrompt { get; init; }
    internal int WriteLimit => IsPrompt && Type == PipeFrameType.Request
        ? PipeFrameCodec.MaxPromptFrameBytes : PipeFrameCodec.MaxFrameBytes;
}

/// <summary>
/// Length-prefixed binary framing for broker-to-shim anonymous pipes.
/// The length is u32le and covers type, stream id, and payload.
/// </summary>
internal static class PipeFrameCodec
{
    public const int MaxFrameBytes = 1024 * 1024;
    public const int MaxPromptFrameBytes = 3 * 1024 * 1024;
    private const int HeaderBytes = 5;

    public static async ValueTask WriteAsync(Stream stream, PipeFrame frame, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(stream);
        if (!Enum.IsDefined(frame.Type))
        {
            throw new InvalidDataException($"Unknown pipe frame type {(byte)frame.Type}.");
        }

        var frameBytes = checked(HeaderBytes + frame.Payload.Length);
        if (frameBytes > frame.WriteLimit)
        {
            throw new InvalidDataException($"Pipe frame is {frameBytes} bytes; the maximum is {frame.WriteLimit}.");
        }

        var header = new byte[9];
        BinaryPrimitives.WriteUInt32LittleEndian(header.AsSpan(0, 4), checked((uint)frameBytes));
        header[4] = (byte)frame.Type;
        BinaryPrimitives.WriteUInt32LittleEndian(header.AsSpan(5, 4), frame.StreamId);
        await stream.WriteAsync(header, cancellationToken).ConfigureAwait(false);
        await stream.WriteAsync(frame.Payload, cancellationToken).ConfigureAwait(false);
        await stream.FlushAsync(cancellationToken).ConfigureAwait(false);
    }

    public static async ValueTask<PipeFrame?> ReadAsync(Stream stream, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(stream);
        var lengthBytes = new byte[4];
        if (!await TryReadExactlyAsync(stream, lengthBytes, cancellationToken).ConfigureAwait(false))
        {
            return null;
        }

        var frameBytes = BinaryPrimitives.ReadUInt32LittleEndian(lengthBytes);
        if (frameBytes < HeaderBytes || frameBytes > MaxFrameBytes)
        {
            throw new InvalidDataException($"Invalid pipe frame length {frameBytes}.");
        }

        var headerBytes = new byte[HeaderBytes];
        await ReadExactlyAsync(stream, headerBytes, cancellationToken).ConfigureAwait(false);
        var typeValue = headerBytes[0];
        if (!Enum.IsDefined((PipeFrameType)typeValue))
        {
            throw new InvalidDataException($"Unknown pipe frame type {typeValue}.");
        }

        var streamId = BinaryPrimitives.ReadUInt32LittleEndian(headerBytes.AsSpan(1, 4));
        // The payload is allocated exact-size and read on its own rather than sliced out of a
        // whole-frame buffer: frame payloads are never pooled or reused, so a consumer may take
        // ownership of this array without copying (see PipeFramePayload.Materialize) — with a
        // header-prefixed backing array that extraction was impossible and every consumer paid
        // a full copy per chunk.
        var payload = new byte[(int)frameBytes - HeaderBytes];
        if (payload.Length > 0)
        {
            await ReadExactlyAsync(stream, payload, cancellationToken).ConfigureAwait(false);
        }

        return new PipeFrame((PipeFrameType)typeValue, streamId, payload);
    }

    private static async ValueTask<bool> TryReadExactlyAsync(Stream stream, Memory<byte> buffer, CancellationToken cancellationToken)
    {
        var offset = 0;
        while (offset < buffer.Length)
        {
            var read = await stream.ReadAsync(buffer[offset..], cancellationToken).ConfigureAwait(false);
            if (read == 0)
            {
                if (offset == 0)
                {
                    return false;
                }

                throw new EndOfStreamException("Pipe frame ended in the middle of the length prefix.");
            }

            offset += read;
        }

        return true;
    }

    private static async ValueTask ReadExactlyAsync(Stream stream, Memory<byte> buffer, CancellationToken cancellationToken)
    {
        if (!await TryReadExactlyAsync(stream, buffer, cancellationToken).ConfigureAwait(false))
        {
            throw new EndOfStreamException("Pipe frame ended before the declared length.");
        }
    }
}
