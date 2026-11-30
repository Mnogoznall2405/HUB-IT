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
    public async Task SerializedWriterBecomesUnusableAfterInterruptedPartialWrite()
    {
        using var stream = new BlockingPayloadWriteStream();
        var writer = new PipeFrameWriter(stream);
        using var cancellation = new CancellationTokenSource();
        var writeTask = writer.WriteAsync(
            new PipeFrame(PipeFrameType.ResponseData, 1, "payload"u8.ToArray()),
            cancellation.Token).AsTask();

        await stream.PayloadWriteStarted.Task.WaitAsync(TimeSpan.FromSeconds(2));
        cancellation.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(async () => await writeTask);
        Assert.True(writer.IsBroken);

        var exception = await Assert.ThrowsAsync<InvalidDataException>(async () =>
            await writer.WriteAsync(new PipeFrame(PipeFrameType.ResponseData, 1, "next"u8.ToArray())));
        Assert.Contains("close the pipe", exception.Message, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task ReaderBecomesUnusableAfterInterruptedPartialRead()
    {
        using var stream = new BlockingLengthReadStream();
        var reader = new PipeFrameReader(stream);
        using var cancellation = new CancellationTokenSource();
        var readTask = reader.ReadAsync(cancellation.Token).AsTask();

        await stream.FirstReadCompleted.Task.WaitAsync(TimeSpan.FromSeconds(2));
        cancellation.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(async () => await readTask);
        Assert.True(reader.IsBroken);

        var exception = await Assert.ThrowsAsync<InvalidDataException>(async () => await reader.ReadAsync());
        Assert.Contains("close the pipe", exception.Message, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task ReaderRejectsConcurrentReadsBeforeTheyCanInterleaveFrames()
    {
        using var stream = new BlockingLengthReadStream();
        var reader = new PipeFrameReader(stream);
        using var cancellation = new CancellationTokenSource();
        var readTask = reader.ReadAsync(cancellation.Token).AsTask();

        await stream.FirstReadCompleted.Task.WaitAsync(TimeSpan.FromSeconds(2));
        var exception = await Assert.ThrowsAsync<InvalidOperationException>(async () => await reader.ReadAsync());
        Assert.Contains("exactly one outstanding read", exception.Message, StringComparison.Ordinal);

        cancellation.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(async () => await readTask);
    }

    [Fact]
    public async Task ReaderBecomesUnusableAfterMalformedFrame()
    {
        using var stream = new MemoryStream();
        var bytes = new byte[9];
        BinaryPrimitives.WriteUInt32LittleEndian(bytes.AsSpan(0, 4), 5);
        bytes[4] = 0xfe;
        stream.Write(bytes, 0, bytes.Length);
        stream.Position = 0;
        var reader = new PipeFrameReader(stream);

        await Assert.ThrowsAsync<InvalidDataException>(async () => await reader.ReadAsync());
        Assert.True(reader.IsBroken);
        await Assert.ThrowsAsync<InvalidDataException>(async () => await reader.ReadAsync());
    }

    [Fact]
    public async Task ConnectionClosesBothStreamsAfterBrokenRead()
    {
        var bytes = new byte[9];
        BinaryPrimitives.WriteUInt32LittleEndian(bytes.AsSpan(0, 4), 5);
        bytes[4] = 0xfe;
        using var readStream = new TrackingMemoryStream(bytes);
        using var writeStream = new TrackingMemoryStream();
        using (var connection = new PipeFrameConnection(readStream, writeStream))
        {
            await Assert.ThrowsAsync<InvalidDataException>(async () => await connection.ReadAsync());
        }

        Assert.True(readStream.DisposeCount > 0);
        Assert.True(writeStream.DisposeCount > 0);
    }

    [Fact]
    public async Task ReadReturnsNullOnlyAtCleanFrameBoundaryEnd()
    {
        using var stream = new MemoryStream();

        Assert.Null(await PipeFrameCodec.ReadAsync(stream));
    }

    private sealed class BlockingLengthReadStream : Stream
    {
        private int _reads;

        public TaskCompletionSource FirstReadCompleted { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            if (Interlocked.Increment(ref _reads) == 1)
            {
                buffer.Span[0] = 10;
                FirstReadCompleted.TrySetResult();
                return new ValueTask<int>(1);
            }

            return new ValueTask<int>(WaitForCancellation(cancellationToken));
        }
    }

        private static async Task<int> WaitForCancellation(CancellationToken cancellationToken)
        {
            await Task.Delay(Timeout.InfiniteTimeSpan, cancellationToken);
            return 0;
        }

    private sealed class TrackingMemoryStream : MemoryStream
    {
        public TrackingMemoryStream()
        {
        }

        public TrackingMemoryStream(byte[] buffer)
            : base(buffer)
        {
        }

        public int DisposeCount { get; private set; }

        protected override void Dispose(bool disposing)
        {
            DisposeCount++;
            base.Dispose(disposing);
        }
    }

    private sealed class BlockingPayloadWriteStream : Stream
    {
        private int _writes;

        public TaskCompletionSource PayloadWriteStarted { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public override bool CanRead => false;
        public override bool CanSeek => false;
        public override bool CanWrite => true;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) { }

        public override ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default)
        {
            if (Interlocked.Increment(ref _writes) == 1)
            {
                return ValueTask.CompletedTask;
            }

            PayloadWriteStarted.TrySetResult();
            return new ValueTask(Task.Delay(Timeout.InfiniteTimeSpan, cancellationToken));
        }
    }

}

