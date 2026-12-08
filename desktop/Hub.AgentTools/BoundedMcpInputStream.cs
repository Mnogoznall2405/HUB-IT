namespace Hub.AgentTools;

public sealed class BoundedMcpInputStream : Stream
{
    public const int MaxFrameBytes = 1024 * 1024;
    public const long MaxSessionBytes = 64L * 1024 * 1024;
    public const int MaxFramesPerSession = 1024;

    private readonly Stream inner;
    private readonly AgentToolsActivityTracker? activity;
    private int currentFrameBytes;
    private long totalSessionBytes;
    private int totalFrames;

    public BoundedMcpInputStream(Stream inner, AgentToolsActivityTracker? activity = null)
    {
        this.inner = inner ?? throw new ArgumentNullException(nameof(inner));
        this.activity = activity;
    }

    public override bool CanRead => true;
    public override bool CanSeek => false;
    public override bool CanWrite => false;
    public override long Length => throw new NotSupportedException();

    public override long Position
    {
        get => throw new NotSupportedException();
        set => throw new NotSupportedException();
    }

    public override int Read(byte[] buffer, int offset, int count)
    {
        var read = inner.Read(buffer, offset, count);
        AccountForBytes(buffer.AsSpan(offset, read));
        return read;
    }

    public override int Read(Span<byte> buffer)
    {
        var read = inner.Read(buffer);
        AccountForBytes(buffer[..read]);
        return read;
    }

    public override async Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken)
    {
        var read = await inner.ReadAsync(buffer.AsMemory(offset, count), cancellationToken)
            .ConfigureAwait(false);
        AccountForBytes(buffer.AsSpan(offset, read));
        return read;
    }

    public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
    {
        var read = await inner.ReadAsync(buffer, cancellationToken)
            .ConfigureAwait(false);
        AccountForBytes(buffer.Span[..read]);
        return read;
    }

    private void AccountForBytes(ReadOnlySpan<byte> bytes)
    {
        if (bytes.Length > 0)
        {
            activity?.RecordActivity();
        }

        totalSessionBytes += bytes.Length;
        if (totalSessionBytes > MaxSessionBytes)
        {
            throw new IOException($"MCP input session exceeds the {MaxSessionBytes} byte limit.");
        }

        foreach (var value in bytes)
        {
            if (value == (byte)'\n')
            {
                currentFrameBytes = 0;
                totalFrames++;
                if (totalFrames > MaxFramesPerSession)
                {
                    throw new IOException($"MCP input session exceeds the {MaxFramesPerSession} frame limit.");
                }

                continue;
            }

            currentFrameBytes++;
            if (currentFrameBytes > MaxFrameBytes)
            {
                throw new IOException($"MCP input frame exceeds the {MaxFrameBytes} byte limit.");
            }
        }
    }

    public override void Flush() => throw new NotSupportedException();
    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();
    public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
}
