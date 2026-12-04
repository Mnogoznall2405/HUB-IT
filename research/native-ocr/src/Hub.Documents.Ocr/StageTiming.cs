using System.Diagnostics;
using System.Runtime.InteropServices;

namespace Hub.Documents.Ocr;

// opt-in per-stage resource attribution (HUB_OCR_TIMING=1), corrected methodology:
// - AllocKb: GC.GetTotalAllocatedBytes — process-wide managed allocations across ALL
//   threads (the previous GetAllocatedBytesForCurrentThread silently missed everything
//   the parallel recognition loop and threadpool workers allocated)
// - CpuMs: Process.TotalProcessorTime delta — real CPU consumed by the whole process
//   during the stage; CpuMs > Ms signals parallel saturation, CpuMs << Ms signals I/O
//   or idle waits. Never conflated with wall time.
// - IoReadKb/IoWriteKb: GetProcessIoCounters — real disk I/O bytes per stage
// - PrivateMb/WorkingSetMb: point-in-time commit/rss at the mark, not deltas
// - Gc0/1/2: collection count deltas per stage — exposes where GC pressure is created
// Linear pipeline assumption: entries record delta since the previous mark.
// Null when disabled — call sites use null-conditional, zero allocation when off.
public sealed class StageTiming
{
    public sealed class Entry
    {
        public string Stage { get; set; } = "";
        public double Ms { get; set; }
        public double CpuMs { get; set; }
        public long AllocKb { get; set; }
        public long IoReadKb { get; set; }
        public long IoWriteKb { get; set; }
        public long PrivateMb { get; set; }
        public long WorkingSetMb { get; set; }
        public int Gc0 { get; set; }
        public int Gc1 { get; set; }
        public int Gc2 { get; set; }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IO_COUNTERS
    {
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
        public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }

    [DllImport("kernel32.dll")]
    private static extern bool GetProcessIoCounters(IntPtr hProcess, out IO_COUNTERS counters);

    private static readonly Process Proc = Process.GetCurrentProcess();
    private static readonly bool MemDiagEnabled = Environment.GetEnvironmentVariable("HUB_OCR_MEMDIAG") == "1";

    private readonly Stopwatch _sw = Stopwatch.StartNew();
    private long _lastAlloc = GC.GetTotalAllocatedBytes(false);
    private double _lastCpu = Proc.TotalProcessorTime.TotalMilliseconds;
    private ulong _lastIoRead, _lastIoWrite;
    private int _lastG0 = GC.CollectionCount(0), _lastG1 = GC.CollectionCount(1), _lastG2 = GC.CollectionCount(2);
    public readonly List<Entry> Entries = new();

    public StageTiming()
    {
        if (GetProcessIoCounters(Proc.Handle, out var io))
        {
            _lastIoRead = io.ReadTransferCount;
            _lastIoWrite = io.WriteTransferCount;
        }
    }

    public void Mark(string stage)
    {
        double ms = _sw.Elapsed.TotalMilliseconds;
        long alloc = GC.GetTotalAllocatedBytes(false);
        double cpu = Proc.TotalProcessorTime.TotalMilliseconds;
        ulong ioR = 0, ioW = 0;
        if (GetProcessIoCounters(Proc.Handle, out var io))
        {
            ioR = io.ReadTransferCount;
            ioW = io.WriteTransferCount;
        }
        int g0 = GC.CollectionCount(0), g1 = GC.CollectionCount(1), g2 = GC.CollectionCount(2);
        Proc.Refresh();
        Entries.Add(new Entry
        {
            Stage = stage,
            Ms = Math.Round(ms, 2),
            CpuMs = Math.Round(cpu - _lastCpu, 2),
            AllocKb = (alloc - _lastAlloc) / 1024,
            IoReadKb = (long)(ioR - _lastIoRead) / 1024,
            IoWriteKb = (long)(ioW - _lastIoWrite) / 1024,
            PrivateMb = Proc.PrivateMemorySize64 / 1048576,
            WorkingSetMb = Proc.WorkingSet64 / 1048576,
            Gc0 = g0 - _lastG0,
            Gc1 = g1 - _lastG1,
            Gc2 = g2 - _lastG2,
        });
        _sw.Restart();
        _lastAlloc = alloc;
        _lastCpu = cpu;
        _lastIoRead = ioR;
        _lastIoWrite = ioW;
        _lastG0 = g0; _lastG1 = g1; _lastG2 = g2;

        // P0 stage memory timeline: stderr snapshots per stage when memdiag enabled —
        // the jsonl serialization chain does not reliably carry timing for all page
        // paths, stderr is the proven diagnostics channel (same as MemProbe).
        if (MemDiagEnabled)
        {
            var wsNow = Proc.WorkingSet64 / 1048576.0;
            var privNow = Proc.PrivateMemorySize64 / 1048576.0;
            var gcNow = GC.GetTotalMemory(false) / 1048576.0;
            Console.Error.WriteLine($"[stage-mem] {stage}: ws={wsNow:F0} priv={privNow:F0} gc={gcNow:F0}");
        }    }

    // per-thread ELAPSED sums measured inside the parallel recognition loop. These are
    // sums of wall-time across worker threads, NOT cpu time — named honestly as sum-ms.
    // The parallel-loop stage entry itself carries real process CpuMs for comparison.
    public void MarkAggregates(long prepMs, long inferMs, long decodeMs)
    {
        Entries.Add(new Entry { Stage = "rec-prep-elapsed-sum-ms", Ms = prepMs, AllocKb = 0 });
        Entries.Add(new Entry { Stage = "rec-infer-elapsed-sum-ms", Ms = inferMs, AllocKb = 0 });
        Entries.Add(new Entry { Stage = "rec-decode-elapsed-sum-ms", Ms = decodeMs, AllocKb = 0 });
    }
}
