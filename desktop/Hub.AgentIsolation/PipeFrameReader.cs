namespace Hub.AgentIsolation;

/// <summary>
/// Stateful frame reader that fails closed after cancellation, truncation, malformed input, or I/O failure.
/// The reader does not own the underlying stream.
/// </summary>
public sealed class PipeFrameReader
{
    private readonly Stream _stream;
    private volatile bool _broken;

    public PipeFrameReader(Stream stream)
    {
        _stream = stream ?? throw new ArgumentNullException(nameof(stream));
    }

    public bool IsBroken => _broken;

    public async ValueTask<PipeFrame?> ReadAsync(CancellationToken cancellationToken = default)
    {
        if (_broken)
        {
            throw new InvalidDataException("This pipe frame reader is broken; close the pipe instead of attempting to resynchronize it.");
        }

        try
        {
            return await PipeFrameCodec.ReadAsync(_stream, cancellationToken).ConfigureAwait(false);
        }
        catch (Exception exception) when (exception is IOException or InvalidDataException or OperationCanceledException or ObjectDisposedException)
        {
            _broken = true;
            throw;
        }
    }
}
