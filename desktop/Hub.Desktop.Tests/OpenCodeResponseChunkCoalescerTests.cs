using System.Text;
using Hub.Desktop.Interop;
using Xunit;

namespace Hub.Desktop.Tests;

public sealed class OpenCodeResponseChunkCoalescerTests
{
    private static List<byte[]> Collect(out Action<byte[], int, int> sink)
    {
        var frames = new List<byte[]>();
        sink = (array, offset, length) =>
        {
            // Consumers must copy inside the callback because the frame memory is reused;
            // doing exactly that here also proves the reuse does not corrupt earlier frames.
            var copy = new byte[length];
            Buffer.BlockCopy(array, offset, copy, 0, length);
            frames.Add(copy);
        };
        return frames;
    }

    [Fact]
    public void SmallChunksCoalesceIntoSingleFrameUntilFlush()
    {
        var frames = Collect(out var sink);
        var coalescer = new OpenCodeResponseChunkCoalescer(16);
        coalescer.Append(Encoding.ASCII.GetBytes("hello"), sink);
        coalescer.Append(Encoding.ASCII.GetBytes(" "), sink);
        coalescer.Append(Encoding.ASCII.GetBytes("world"), sink);
        Assert.Empty(frames); // nothing emitted before a flush point — the frame is not full
        coalescer.Flush(sink);
        Assert.Single(frames);
        Assert.Equal("hello world", Encoding.ASCII.GetString(frames[0]));
    }

    [Fact]
    public void ExactFrameBoundaryEmitsImmediately()
    {
        var frames = Collect(out var sink);
        var coalescer = new OpenCodeResponseChunkCoalescer(4);
        coalescer.Append(Encoding.ASCII.GetBytes("abcd"), sink);
        Assert.Single(frames);
        Assert.Equal("abcd", Encoding.ASCII.GetString(frames[0]));
        coalescer.Flush(sink);
        Assert.Single(frames); // nothing remains buffered
    }

    [Fact]
    public void LargeChunkSplitsIntoFullFramesPlusRemainder()
    {
        var frames = Collect(out var sink);
        var coalescer = new OpenCodeResponseChunkCoalescer(4);
        coalescer.Append(Encoding.ASCII.GetBytes("abcdefghi"), sink);
        Assert.Equal(2, frames.Count);
        Assert.Equal("abcd", Encoding.ASCII.GetString(frames[0]));
        Assert.Equal("efgh", Encoding.ASCII.GetString(frames[1]));
        coalescer.Flush(sink);
        Assert.Equal(3, frames.Count);
        Assert.Equal("i", Encoding.ASCII.GetString(frames[2]));
    }

    [Fact]
    public void FrameBytesAreBitExactAcrossArbitraryChunkings()
    {
        var rng = new Random(42);
        var payload = new byte[4096];
        rng.NextBytes(payload);

        foreach (var chunking in new[] { 1, 3, 7, 64, 1024, 4096 })
        {
            var frames = Collect(out var sink);
            var coalescer = new OpenCodeResponseChunkCoalescer(16 * 1024);
            for (var offset = 0; offset < payload.Length; offset += chunking)
            {
                var slice = new byte[Math.Min(chunking, payload.Length - offset)];
                Buffer.BlockCopy(payload, offset, slice, 0, slice.Length);
                coalescer.Append(slice, sink);
            }

            coalescer.Flush(sink);
            var reassembled = frames.SelectMany(f => f).ToArray();
            Assert.Equal(payload, reassembled);
        }
    }

    [Fact]
    public void BurstOfSmallChunksProducesFarFewerPostsThanPerChunkForwarding()
    {
        // Evidence-shaped A/B: 200 token-sized SSE deltas arriving in one burst. Per-chunk
        // forwarding posts 200 messages; coalescing posts ceil(bytes/frame) = 5, and zero latency
        // is added because the flush happens at the same moment the channel runs empty.
        var frames = Collect(out var sink);
        var coalescer = new OpenCodeResponseChunkCoalescer(16 * 1024);
        var token = new byte[400];
        for (var i = 0; i < 200; i++)
        {
            coalescer.Append(token, sink);
        }

        Assert.Equal(4, frames.Count); // 50000 bytes emitted as full frames during the burst
        coalescer.Flush(sink);
        Assert.Equal(5, frames.Count); // +1 partial tail — versus 200 posts uncoalesced
    }

    [Fact]
    public void EmptyChunkIsANoOp()
    {
        var frames = Collect(out var sink);
        var coalescer = new OpenCodeResponseChunkCoalescer(4);
        coalescer.Append(Array.Empty<byte>(), sink);
        coalescer.Flush(sink);
        Assert.Empty(frames);
    }

    [Fact]
    public void InvalidFrameSizeIsRejected()
    {
        Assert.Throws<ArgumentOutOfRangeException>(() => new OpenCodeResponseChunkCoalescer(0));
    }
}
