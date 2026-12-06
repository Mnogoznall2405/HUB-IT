using System.Threading.Channels;

namespace Hub.AgentIsolation;

public sealed class OpenCodeApiStream : IAsyncDisposable
{
    private readonly Action _cancel;
    private int _cancelRequested;

    internal OpenCodeApiStream(
        uint streamId,
        Task<OpenCodeApiResponseMetadata> responseStart,
        ChannelReader<byte[]> body,
        Task completion,
        Action cancel)
    {
        StreamId = streamId;
        ResponseStart = responseStart ?? throw new ArgumentNullException(nameof(responseStart));
        Body = body ?? throw new ArgumentNullException(nameof(body));
        Completion = completion ?? throw new ArgumentNullException(nameof(completion));
        _cancel = cancel ?? throw new ArgumentNullException(nameof(cancel));
    }

    public uint StreamId { get; }
    public Task<OpenCodeApiResponseMetadata> ResponseStart { get; }
    public ChannelReader<byte[]> Body { get; }
    public Task Completion { get; }

    public void Cancel()
    {
        if (Interlocked.Exchange(ref _cancelRequested, 1) == 0)
        {
            _cancel();
        }
    }

    public ValueTask DisposeAsync()
    {
        Cancel();
        return ValueTask.CompletedTask;
    }
}
