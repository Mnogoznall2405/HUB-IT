using Hub.Desktop.Interop;
using Xunit;

namespace Hub.Desktop.Tests;

public sealed class BoundedUiPostGateTests
{
    private sealed class ManualSynchronizationContext : SynchronizationContext
    {
        public readonly Queue<(SendOrPostCallback Callback, object? State)> Pending = new();

        public override void Post(SendOrPostCallback d, object? state)
        {
            lock (Pending)
            {
                Pending.Enqueue((d, state));
            }
        }

        public int DrainCount(int max)
        {
            var drained = 0;
            while (drained < max)
            {
                (SendOrPostCallback Callback, object? State) item;
                lock (Pending)
                {
                    if (Pending.Count == 0) break;
                    item = Pending.Dequeue();
                }

                item.Callback(item.State);
                drained++;
            }

            return drained;
        }

        public int Count
        {
            get { lock (Pending) { return Pending.Count; } }
        }
    }

    [Fact]
    public async Task ProducerBlocksOnceWindowIsFullAndResumesAfterDrain()
    {
        var context = new ManualSynchronizationContext();
        var gate = new BoundedUiPostGate(context, maxOutstandingPosts: 4, uiThreadId: 0);
        var executed = 0;

        // Fill the window from a background producer; the consumer never drains yet.
        var producer = Task.Run(() =>
        {
            for (var i = 0; i < 4; i++)
            {
                Assert.True(gate.Post(() => Interlocked.Increment(ref executed)));
            }
        });
        Assert.True(await Task.WhenAny(producer, Task.Delay(TimeSpan.FromSeconds(5))) == producer, "The first four posts must fit the window without blocking.");
        Assert.Equal(4, context.Count);

        // The fifth post must block because nothing has drained.
        var blocked = Task.Run(() => gate.Post(() => Interlocked.Increment(ref executed)));
        Assert.False(await Task.WhenAny(blocked, Task.Delay(TimeSpan.FromMilliseconds(300))) == blocked, "The fifth post must wait while the window is full.");

        // Draining one callback releases exactly one slot, letting the blocked post through.
        Assert.Equal(1, context.DrainCount(1));
        Assert.True(await Task.WhenAny(blocked, Task.Delay(TimeSpan.FromSeconds(5))) == blocked, "The blocked post must proceed once a slot frees.");
        Assert.Equal(1, executed);
    }

    [Fact]
    public async Task DisposeReleasesWaitingProducersAndDropsNewPosts()
    {
        var context = new ManualSynchronizationContext();
        var gate = new BoundedUiPostGate(context, maxOutstandingPosts: 1, uiThreadId: 0);
        Assert.True(gate.Post(() => { }));

        var waitStarted = new ManualResetEventSlim();
        var blocked = Task.Run(() =>
        {
            waitStarted.Set();
            return gate.Post(() => { });
        });
        Assert.True(waitStarted.Wait(TimeSpan.FromSeconds(5)));
        Thread.Sleep(100); // let the producer park inside the gate
        Assert.False(blocked.IsCompleted);

        gate.Dispose();
        Assert.True(await Task.WhenAny(blocked, Task.Delay(TimeSpan.FromSeconds(5))) == blocked, "Dispose must wake the parked producer.");
        Assert.False(await blocked, "A producer woken by disposal must report the post as dropped.");
        Assert.False(gate.Post(() => { }), "Posts after disposal must be dropped.");
    }

    [Fact]
    public async Task UiThreadCallerBypassesTheGateEvenWhenFull()
    {
        var context = new ManualSynchronizationContext();
        var gate = new BoundedUiPostGate(context, maxOutstandingPosts: 1, uiThreadId: 0);
        Assert.True(gate.Post(() => { })); // fills the only slot

        var executed = 0;
        // The simulated UI thread is a dedicated worker — the test thread itself must NOT carry
        // the manual context or its own async continuations would queue into a context nobody drains.
        var uiCall = Task.Run(() =>
        {
            var prev = SynchronizationContext.Current;
            SynchronizationContext.SetSynchronizationContext(context);
            try
            {
                // On the draining thread the gate must not block even though the window is full —
                // otherwise the only thread able to free slots would deadlock against itself.
                return gate.Post(() => Interlocked.Increment(ref executed));
            }
            finally
            {
                SynchronizationContext.SetSynchronizationContext(prev);
            }
        });
        Assert.True(await Task.WhenAny(uiCall, Task.Delay(TimeSpan.FromSeconds(5))) == uiCall, "A UI-thread post must execute inline without waiting for a slot.");
        Assert.True(await uiCall);
        Assert.Equal(1, executed);
    }

    [Fact]
    public void NullContextExecutesInlineWithoutGateAccounting()
    {
        var gate = new BoundedUiPostGate(null, maxOutstandingPosts: 1);
        var executed = 0;
        for (var i = 0; i < 10; i++)
        {
            Assert.True(gate.Post(() => executed++));
        }

        Assert.Equal(10, executed);
    }

    [Fact]
    public async Task BackpressureBoundsOutstandingPayloads()
    {
        // Evidence-shaped scenario: a fast producer floods 16 KiB-chunk messages while the consumer
        // is stalled. Before the gate every one of them would queue; now the outstanding count is
        // hard-capped by the window.
        var context = new ManualSynchronizationContext();
        const int window = 8;
        var gate = new BoundedUiPostGate(context, maxOutstandingPosts: window, uiThreadId: 0);
        var payload = new string('x', 44 * 1024); // worst-case UTF-16 envelope per 16 KiB chunk
        var posted = 0;
        var producersDone = new ManualResetEventSlim();

        var producer = Task.Run(() =>
        {
            for (var i = 0; i < 64; i++)
            {
                if (!gate.Post(() => GC.KeepAlive(payload)))
                {
                    break;
                }

                Interlocked.Increment(ref posted);
            }

            producersDone.Set();
        });

        Thread.Sleep(500);
        Assert.False(producersDone.Wait(0), "The producer must be throttled by the window.");
        Assert.True(posted <= window, $"posted={posted} must never exceed the window while nothing drains");
        Assert.True(context.Count <= window, "the undrained queue is hard-capped");

        // Drain everything; the producer completes all 64 posts without loss.
        while (Volatile.Read(ref posted) < 64)
        {
            if (context.DrainCount(8) == 0)
            {
                Thread.Sleep(10);
            }
        }

        Assert.True(await Task.WhenAny(producer, Task.Delay(TimeSpan.FromSeconds(10))) == producer);
        Assert.Equal(64, posted);
    }
}
