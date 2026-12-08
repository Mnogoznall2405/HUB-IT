namespace Hub.Desktop.Interop;

/// <summary>
/// Opportunistic coalescer for OpenCode response body chunks. SSE/token streams often deliver many
/// small chunks per network burst; forwarding each one as its own WebView2 post multiplies structured
/// clones, UTF-16 envelopes and UI-loop iterations by the chunk count. The coalescer merges bytes up
/// to one response-chunk frame and must only be flushed when the producer would otherwise wait for
/// the network — so coalescing never adds latency, it only removes per-message overhead. Frame bytes
/// are exact and ordered: the reassembled stream is bit-identical to the uncoalesced one.
/// </summary>
public sealed class OpenCodeResponseChunkCoalescer
{
    private readonly byte[] _buffer;
    private int _length;

    public OpenCodeResponseChunkCoalescer(int frameBytes)
    {
        if (frameBytes < 1)
            throw new ArgumentOutOfRangeException(nameof(frameBytes));
        _buffer = new byte[frameBytes];
    }

    /// <summary>
    /// Appends one inbound chunk. Whenever the frame fills, <paramref name="onFrame"/> fires
    /// synchronously with (array, offset, length); large chunks may produce several frames and the
    /// remainder stays buffered. The frame memory is reused after the callback returns, so consumers
    /// must copy or serialize inside the callback — the bridge serializer already does.
    /// </summary>
    public void Append(byte[] chunk, Action<byte[], int, int> onFrame)
    {
        var offset = 0;
        while (offset < chunk.Length)
        {
            var copy = Math.Min(chunk.Length - offset, _buffer.Length - _length);
            Buffer.BlockCopy(chunk, offset, _buffer, _length, copy);
            _length += copy;
            offset += copy;
            if (_length == _buffer.Length)
            {
                onFrame(_buffer, 0, _length);
                _length = 0;
            }
        }
    }

    /// <summary>Emits the buffered partial frame, if any. Must run before the producer waits again.</summary>
    public void Flush(Action<byte[], int, int> onFrame)
    {
        if (_length == 0)
        {
            return;
        }

        onFrame(_buffer, 0, _length);
        _length = 0;
    }
}
