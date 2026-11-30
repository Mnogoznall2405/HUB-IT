using System.Buffers.Binary;
using Hub.AgentIsolation;
using Xunit;

namespace Hub.Desktop.Tests;

public sealed class PipeFrameCodecTests
{
    [Fact]
    public async Task ReadRejectsOversizedDeclaredFrameBeforeAllocatingIt()
    {
        using var stream = new MemoryStream();
        var length = new byte[4];
        BinaryPrimitives.WriteUInt32LittleEndian(length, PipeFrameCodec.MaxFrameBytes + 1u);
        stream.Write(length, 0, length.Length);
        stream.Position = 0;

        var exception = await Assert.ThrowsAsync<InvalidDataException>(async () => await PipeFrameCodec.ReadAsync(stream));

        Assert.Contains("frame length", exception.Message, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task ReadRejectsTruncatedFrame()
    {
        using var stream = new MemoryStream();
        var bytes = new byte[7];
        BinaryPrimitives.WriteUInt32LittleEndian(bytes.AsSpan(0, 4), 10);
        bytes[4] = (byte)PipeFrameType.ResponseData;
        stream.Write(bytes, 0, bytes.Length);
        stream.Position = 0;

        await Assert.ThrowsAsync<EndOfStreamException>(async () => await PipeFrameCodec.ReadAsync(stream));
    }

    [Fact]
    public async Task ReadRejectsUnknownFrameType()
    {
        using var stream = new MemoryStream();
        var bytes = new byte[9];
        BinaryPrimitives.WriteUInt32LittleEndian(bytes.AsSpan(0, 4), 5);
        bytes[4] = 0xfe;
        stream.Write(bytes, 0, bytes.Length);
        stream.Position = 0;

        var exception = await Assert.ThrowsAsync<InvalidDataException>(async () => await PipeFrameCodec.ReadAsync(stream));

        Assert.Contains("Unknown", exception.Message, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task WriteRejectsOversizedPayload()
    {
        using var stream = new MemoryStream();
        var payload = new byte[PipeFrameCodec.MaxFrameBytes];

        await Assert.ThrowsAsync<InvalidDataException>(async () =>
            await PipeFrameCodec.WriteAsync(stream, new PipeFrame(PipeFrameType.ResponseData, 1, payload)));
    }


    [Fact]
    public async Task SerializedWriterKeepsConcurrentFramesParseable()
    {
        using var stream = new MemoryStream();
        var writer = new PipeFrameWriter(stream);
        var first = new PipeFrame(PipeFrameType.ResponseData, 1, "first"u8.ToArray());
        var second = new PipeFrame(PipeFrameType.ResponseData, 2, "second"u8.ToArray());

        await Task.WhenAll(writer.WriteAsync(first).AsTask(), writer.WriteAsync(second).AsTask());

        stream.Position = 0;
        var frames = new Dictionary<uint, string>();
        for (var index = 0; index < 2; index++)
        {
            var frame = await PipeFrameCodec.ReadAsync(stream);
            Assert.NotNull(frame);
            frames[frame.Value.StreamId] = System.Text.Encoding.UTF8.GetString(frame.Value.Payload.Span);
        }

        Assert.Equal("first", frames[1]);
        Assert.Equal("second", frames[2]);
        Assert.Null(await PipeFrameCodec.ReadAsync(stream));
    }

    [Fact]
    public async Task ReadReturnsNullOnlyAtCleanFrameBoundaryEnd()
    {
        using var stream = new MemoryStream();

        Assert.Null(await PipeFrameCodec.ReadAsync(stream));
    }
}
