namespace Hub.AgentIsolation;

/// <summary>
/// Serializes frame writes so concurrent response streams cannot interleave bytes on one pipe.
/// The writer does not own the underlying stream.
/// </summary>
public sealed class PipeFrameWriter
{
    private readonly Stream _stream;
    private readonly SemaphoreSlim _writeLock = new(1, 1);

    public PipeFrameWriter(Stream stream)
    {
        _stream = stream ?? throw new ArgumentNullException(nameof(stream));
    }

    public async ValueTask WriteAsync(PipeFrame frame, CancellationToken cancellationToken = default)
    {
        await _writeLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            await PipeFrameCodec.WriteAsync(_stream, frame, cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            _writeLock.Release();
        }
    }
}
