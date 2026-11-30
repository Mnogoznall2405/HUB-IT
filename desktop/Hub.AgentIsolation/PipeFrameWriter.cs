namespace Hub.AgentIsolation;

/// <summary>
/// Serializes frame writes so concurrent response streams cannot interleave bytes on one pipe.
/// The writer does not own the underlying stream.
/// </summary>
public sealed class PipeFrameWriter
{
    private readonly Stream _stream;
    private readonly SemaphoreSlim _writeLock = new(1, 1);
    private volatile bool _broken;

    public PipeFrameWriter(Stream stream)
    {
        _stream = stream ?? throw new ArgumentNullException(nameof(stream));
    }

    public bool IsBroken => _broken;

    public async ValueTask WriteAsync(PipeFrame frame, CancellationToken cancellationToken = default)
    {
        await _writeLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            if (_broken)
            {
                throw new InvalidDataException("This pipe frame writer is broken after an interrupted write; close the pipe instead of reusing it.");
            }

            try
            {
                await PipeFrameCodec.WriteAsync(_stream, frame, cancellationToken).ConfigureAwait(false);
            }
            catch (Exception exception) when (exception is IOException or OperationCanceledException)
            {
                _broken = true;
                throw;
            }
        }
        finally
        {
            _writeLock.Release();
        }
    }
}
