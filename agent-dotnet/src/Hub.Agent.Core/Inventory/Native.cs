using System.Runtime.InteropServices;

namespace Hub.Agent.Core.Inventory;

/// <summary>Native calls that replace psutil: uptime, CPU load, memory load, process priority.</summary>
public static class Native
{
    [StructLayout(LayoutKind.Sequential)]
    private struct FileTime
    {
        public uint Low;
        public uint High;

        public readonly ulong ToUInt64() => ((ulong)High << 32) | Low;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MemoryStatusEx
    {
        public uint Length;
        public uint MemoryLoad;
        public ulong TotalPhys;
        public ulong AvailPhys;
        public ulong TotalPageFile;
        public ulong AvailPageFile;
        public ulong TotalVirtual;
        public ulong AvailVirtual;
        public ulong AvailExtendedVirtual;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetSystemTimes(out FileTime idleTime, out FileTime kernelTime, out FileTime userTime);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Auto)]
    private static extern bool GlobalMemoryStatusEx(ref MemoryStatusEx buffer);

    [DllImport("kernel32.dll")]
    private static extern ulong GetTickCount64();

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetPriorityClass(IntPtr process, uint priorityClass);

    private const uint BelowNormalPriorityClass = 0x00004000;

    public static ulong UptimeSeconds => GetTickCount64() / 1000;

    public static (double? CpuPercent, ulong? TotalBytes, double? MemoryLoadPercent) SampleSystem(int sampleMs = 200)
    {
        var status = new MemoryStatusEx { Length = (uint)Marshal.SizeOf<MemoryStatusEx>() };
        var memory = GlobalMemoryStatusEx(ref status) ? MemoryUsage(status.TotalPhys, status.AvailPhys) : default;
        var start = ReadTimes();
        if (start is null) return (null, memory.TotalBytes, memory.Percent);
        Thread.Sleep(Math.Max(0, sampleMs));
        return (CpuUsage(start, ReadTimes()), memory.TotalBytes, memory.Percent);
    }

    private static (ulong Idle, ulong Kernel, ulong User)? ReadTimes() =>
        GetSystemTimes(out var idle, out var kernel, out var user)
            ? (idle.ToUInt64(), kernel.ToUInt64(), user.ToUInt64()) : null;

    internal static double? CpuUsage((ulong Idle, ulong Kernel, ulong User)? start,
        (ulong Idle, ulong Kernel, ulong User)? end)
    {
        if (start is not { } a || end is not { } b || b.Idle < a.Idle || b.Kernel < a.Kernel || b.User < a.User)
            return null;
        // Windows kernel time includes idle time. A stationary clock is not an idle CPU.
        var idle = b.Idle - a.Idle;
        var total = (double)(b.Kernel - a.Kernel) + (b.User - a.User);
        return total <= 0 || idle > total ? null : Math.Round((total - idle) * 100.0 / total, 1);
    }

    internal static (ulong? TotalBytes, double? Percent) MemoryUsage(ulong total, ulong available)
    {
        if (total == 0) return (null, null);
        return (total, available > total ? null : Math.Round((total - available) * 100.0 / total, 1));
    }

    public static bool LowerProcessPriority()
    {
        try
        {
            return SetPriorityClass(GetCurrentProcess(), BelowNormalPriorityClass);
        }
        catch (Exception)
        {
            return false;
        }
    }
}
