using System.Buffers.Binary;
using Hub.AgentIsolation;
using Xunit;

namespace Hub.Desktop.Tests;

public sealed class PipeFrameWritePumpTests
{
    [Fact]
    public async Task AcceptedFramesAreCopiedAndWrittenWithoutInterleaving()
    {
        using var stream = new MemoryStream();
        await using var pump = new PipeFrameWritePump(new PipeFrameWriter(stream), maxQueuedFrames: 8, maxQueuedBytes: 4096, maxQueuedBytesPerStream: 2048);
        var firstPayload = "first"u8.ToArray();
        var firstReceipt = await pump.EnqueueAsync(new PipeFrame(PipeFrameType.ResponseData, 1, firstPayload));
        firstPayload[0] = (byte)'X';
        var secondReceipt = await pump.EnqueueAsync(new PipeFrame(PipeFrameType.EgressResponseData, 2, "second"u8.ToArray()));

        await Task.WhenAll(firstReceipt.Completion, secondReceipt.Completion).WaitAsync(TimeSpan.FromSeconds(5));

        stream.Position = 0;
        var first = await PipeFrameCodec.ReadAsync(stream);
        var second = await PipeFrameCodec.ReadAsync(stream);
        Assert.NotNull(first);
        Assert.NotNull(second);
        Assert.Equal("first", System.Text.Encoding.UTF8.GetString(first.Value.Payload.Span));
        Assert.Equal("second", System.Text.Encoding.UTF8.GetString(second.Value.Payload.Span));
    }


    [Fact]
    public async Task CloseAdmissionRejectsStreamFramesButAllowsTerminalControlFrame()
    {
        using var stream = new MemoryStream();
        await using var pump = new PipeFrameWritePump(new PipeFrameWriter(stream), maxQueuedFrames: 8, maxQueuedBytes: 4096, maxQueuedBytesPerStream: 2048);

        pump.CloseAdmission();

        await Assert.ThrowsAsync<InvalidOperationException>(async () =>
            await pump.EnqueueAsync(new PipeFrame(PipeFrameType.ResponseData, 1, "data"u8.ToArray())));
        var shutdown = await pump.EnqueueAsync(
            new PipeFrame(PipeFrameType.Shutdown, 0, ReadOnlyMemory<byte>.Empty),
            CancellationToken.None,
            allowDuringClose: true);
        await shutdown.Completion.WaitAsync(TimeSpan.FromSeconds(2));
    }


    [Fact]
    public async Task AlreadyCancelledTokenCannotUseFastPathQuota()
    {
        using var stream = new MemoryStream();
        await using var pump = new PipeFrameWritePump(new PipeFrameWriter(stream), maxQueuedFrames: 8, maxQueuedBytes: 4096, maxQueuedBytesPerStream: 2048);
        using var cancellation = new CancellationTokenSource();
        cancellation.Cancel();

        await Assert.ThrowsAnyAsync<OperationCanceledException>(async () =>
            await pump.EnqueueAsync(new PipeFrame(PipeFrameType.ResponseData, 1, "x"u8.ToArray()), cancellation.Token));
        Assert.Equal(0, stream.Length);
    }

    [Fact]
    public async Task QuotaWaitCancellationHappensBeforeFrameAcceptance()
    {
        using var stream = new BlockingFirstWriteStream();
        await using var pump = new PipeFrameWritePump(new PipeFrameWriter(stream), maxQueuedFrames: 8, maxQueuedBytes: 20, maxQueuedBytesPerStream: 20);
        var accepted = await pump.EnqueueAsync(new PipeFrame(PipeFrameType.ResponseData, 1, new byte[11]));
        await stream.WriteStarted.Task.WaitAsync(TimeSpan.FromSeconds(2));
        using var cancellation = new CancellationTokenSource(TimeSpan.FromMilliseconds(100));

        await Assert.ThrowsAnyAsync<OperationCanceledException>(async () =>
            await pump.EnqueueAsync(new PipeFrame(PipeFrameType.ResponseData, 1, new byte[1]), cancellation.Token));

        stream.ReleaseWrite.TrySetResult();
        await accepted.Completion.WaitAsync(TimeSpan.FromSeconds(2));
    }

    [Fact]
    public async Task WriterFailureFaultsReceiptsPumpAndFutureEnqueues()
    {
        using var stream = new FailingWriteStream();
        var pump = new PipeFrameWritePump(new PipeFrameWriter(stream), maxQueuedFrames: 8, maxQueuedBytes: 1024, maxQueuedBytesPerStream: 1024);
        try
        {
            var receipt = await pump.EnqueueAsync(new PipeFrame(PipeFrameType.ResponseData, 1, "x"u8.ToArray()));

            await Assert.ThrowsAsync<IOException>(async () => await receipt.Completion.WaitAsync(TimeSpan.FromSeconds(2)));
            await Assert.ThrowsAsync<IOException>(async () => await pump.Completion.WaitAsync(TimeSpan.FromSeconds(2)));
            await Assert.ThrowsAsync<InvalidOperationException>(async () =>
                await pump.EnqueueAsync(new PipeFrame(PipeFrameType.ResponseData, 1, "x"u8.ToArray())));
        }
        finally
        {
            await Assert.ThrowsAsync<IOException>(async () => await pump.DisposeAsync());
        }
    }

    [Fact]
    public async Task PhysicalWriteTimeoutFaultsThePumpAndLateWriteCompletionDoesNotHangDisposal()
    {
        using var stream = new BlockingThenFailingWriteStream();
        var stalls = 0;
        var pump = new PipeFrameWritePump(
            new PipeFrameWriter(stream),
            maxQueuedFrames: 8,
            maxQueuedBytes: 1024,
            maxQueuedBytesPerStream: 1024,
            writeTimeout: TimeSpan.FromMilliseconds(30),
            writeStalled: () => stalls++);
        try
        {
            var receipt = await pump.EnqueueAsync(new PipeFrame(PipeFrameType.ResponseData, 1, "x"u8.ToArray()));
            await stream.WriteStarted.Task.WaitAsync(TimeSpan.FromSeconds(2));

            await Assert.ThrowsAsync<TimeoutException>(async () => await receipt.Completion.WaitAsync(TimeSpan.FromSeconds(2)));
            await Assert.ThrowsAsync<TimeoutException>(async () => await pump.Completion.WaitAsync(TimeSpan.FromSeconds(2)));
            Assert.Equal(1, stalls);

            stream.ReleaseWrite.TrySetResult();
            await stream.WriteFinished.Task.WaitAsync(TimeSpan.FromSeconds(2));
        }
        finally
        {
            await Assert.ThrowsAsync<TimeoutException>(async () => await pump.DisposeAsync());
        }
    }

    private sealed class BlockingThenFailingWriteStream : Stream
    {
        public TaskCompletionSource WriteStarted { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource ReleaseWrite { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource WriteFinished { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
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

        public override async ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default)
        {
            try
            {
                WriteStarted.TrySetResult();
                await ReleaseWrite.Task.WaitAsync(cancellationToken);
                throw new IOException("late write failure");
            }
            finally
            {
                WriteFinished.TrySetResult();
            }
        }
    }

    private sealed class BlockingFirstWriteStream : Stream
    {
        private int _writes;
        public TaskCompletionSource WriteStarted { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource ReleaseWrite { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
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

        public override async ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default)
        {
            if (Interlocked.Increment(ref _writes) == 1)
            {
                WriteStarted.TrySetResult();
                await ReleaseWrite.Task.WaitAsync(cancellationToken);
            }
        }
    }

    private sealed class FailingWriteStream : Stream
    {
        public override bool CanRead => false;
        public override bool CanSeek => false;
        public override bool CanWrite => true;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new IOException("write failed");
        public override ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default) => throw new IOException("write failed");
    }
}
