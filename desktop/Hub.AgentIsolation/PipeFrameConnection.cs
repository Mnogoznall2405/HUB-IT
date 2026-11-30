namespace Hub.AgentIsolation;

/// <summary>
/// Full-duplex frame connection over the separate child input/output pipe streams.
/// Broken reads or writes invalidate the connection and close both streams unless leaveOpen is selected.
/// </summary>
public sealed class PipeFrameConnection : IDisposable
{
    private readonly Stream _readStream;
    private readonly Stream _writeStream;
    private readonly bool _leaveOpen;
    private bool _disposed;

    public PipeFrameConnection(Stream readStream, Stream writeStream, bool leaveOpen = false)
    {
        _readStream = readStream ?? throw new ArgumentNullException(nameof(readStream));
        _writeStream = writeStream ?? throw new ArgumentNullException(nameof(writeStream));
        _leaveOpen = leaveOpen;
        Reader = new PipeFrameReader(readStream);
        Writer = new PipeFrameWriter(writeStream);
    }

    public PipeFrameReader Reader { get; }
    public PipeFrameWriter Writer { get; }
    public bool IsBroken => Reader.IsBroken || Writer.IsBroken;

    public async ValueTask<PipeFrame?> ReadAsync(CancellationToken cancellationToken = default)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        try
        {
            return await Reader.ReadAsync(cancellationToken).ConfigureAwait(false);
        }
        catch
        {
            if (Reader.IsBroken)
            {
                Dispose();
            }

            throw;
        }
    }

    public async ValueTask WriteAsync(PipeFrame frame, CancellationToken cancellationToken = default)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        try
        {
            await Writer.WriteAsync(frame, cancellationToken).ConfigureAwait(false);
        }
        catch
        {
            if (Writer.IsBroken)
            {
                Dispose();
            }

            throw;
        }
    }

    public void Dispose()
    {
        if (_disposed)
        {
            return;
        }

        _disposed = true;
        if (_leaveOpen)
        {
            return;
        }

        _readStream.Dispose();
        _writeStream.Dispose();
    }
}
