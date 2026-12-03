namespace Hub.Documents.Ocr;

// opt-in per-stage wall-time + managed-allocation attribution (HUB_OCR_TIMING=1).
// Linear pipeline assumption: entries record delta since the previous mark, so
// Mark("x") attributes the cost of the stage that ran since the last mark to "x".
// Null when disabled — call sites use null-conditional, zero allocation when off.
public sealed class StageTiming
{
    public sealed class Entry
    {
        public string Stage { get; set; } = "";
        public double Ms { get; set; }
        public long AllocKb { get; set; }
    }

    private readonly System.Diagnostics.Stopwatch _sw = System.Diagnostics.Stopwatch.StartNew();
    private long _lastAlloc = GC.GetAllocatedBytesForCurrentThread();
    public readonly List<Entry> Entries = new();

    public void Mark(string stage)
    {
        double ms = _sw.Elapsed.TotalMilliseconds;
        long alloc = GC.GetAllocatedBytesForCurrentThread();
        Entries.Add(new Entry { Stage = stage, Ms = Math.Round(ms, 2), AllocKb = (alloc - _lastAlloc) / 1024 });
        _sw.Restart();
        _lastAlloc = alloc;
    }

    // aggregated values measured inside the parallel recognition loop (thread-local ticks)
    public void MarkAggregates(long prepMs, long inferMs, long decodeMs)
    {
        Entries.Add(new Entry { Stage = "rec-prep-cpu-ms", Ms = prepMs, AllocKb = 0 });
        Entries.Add(new Entry { Stage = "rec-infer-cpu-ms", Ms = inferMs, AllocKb = 0 });
        Entries.Add(new Entry { Stage = "rec-decode-cpu-ms", Ms = decodeMs, AllocKb = 0 });
    }
}
