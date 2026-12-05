using System.ComponentModel;
using System.Runtime.InteropServices;

namespace Hub.Assistant.Preflight.Isolation;

internal sealed record JobLimits(
    uint ActiveProcessLimit,
    ulong ProcessMemoryLimitBytes,
    ulong JobMemoryLimitBytes,
    TimeSpan PerProcessUserTimeLimit,
    TimeSpan PerJobUserTimeLimit);

internal sealed record JobUsageSnapshot(
    uint TotalProcesses,
    uint ActiveProcesses,
    uint TotalTerminatedProcesses,
    TimeSpan TotalUserTime,
    TimeSpan TotalKernelTime,
    ulong PeakProcessMemoryBytes,
    ulong PeakJobMemoryBytes);

// Attribution: reduced diagnostic adaptation of desktop/Hub.AgentIsolation/WindowsJobObject.cs.
internal sealed class WindowsJobObject : IDisposable
{
    private readonly SafeKernelHandle _handle;

    private WindowsJobObject(SafeKernelHandle handle)
    {
        _handle = handle;
    }

    internal SafeKernelHandle Handle => _handle;

    internal static WindowsJobObject Create(JobLimits limits)
    {
        var rawHandle = NativeMethods.CreateJobObjectW(IntPtr.Zero, null);
        if (rawHandle == IntPtr.Zero)
        {
            throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateJobObject failed.");
        }

        var handle = new SafeKernelHandle(rawHandle);
        try
        {
            var information = BuildLimitInformation(limits);
            if (!NativeMethods.SetInformationJobObject(
                    handle,
                    NativeMethods.JobObjectExtendedLimitInformation,
                    ref information,
                    (uint)Marshal.SizeOf<JobObjectExtendedLimitInformation>()))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "SetInformationJobObject failed.");
            }

            return new WindowsJobObject(handle);
        }
        catch
        {
            handle.Dispose();
            throw;
        }
    }

    internal void Terminate(uint exitCode)
    {
        if (!NativeMethods.TerminateJobObject(_handle, exitCode))
        {
            throw new Win32Exception(Marshal.GetLastWin32Error(), "TerminateJobObject failed.");
        }
    }

    internal JobUsageSnapshot QueryUsage()
    {
        if (!NativeMethods.QueryInformationJobObject(
                _handle,
                NativeMethods.JobObjectBasicAccountingInformation,
                out var accounting,
                (uint)Marshal.SizeOf<JobObjectBasicAccountingInformation>(),
                IntPtr.Zero))
        {
            throw new Win32Exception(Marshal.GetLastWin32Error(), "QueryInformationJobObject failed for basic accounting.");
        }

        if (!NativeMethods.QueryInformationJobObjectExtended(
                _handle,
                NativeMethods.JobObjectExtendedLimitInformation,
                out var limits,
                (uint)Marshal.SizeOf<JobObjectExtendedLimitInformation>(),
                IntPtr.Zero))
        {
            throw new Win32Exception(Marshal.GetLastWin32Error(), "QueryInformationJobObject failed for extended accounting.");
        }

        return new JobUsageSnapshot(
            accounting.TotalProcesses,
            accounting.ActiveProcesses,
            accounting.TotalTerminatedProcesses,
            TimeSpan.FromTicks(accounting.TotalUserTime),
            TimeSpan.FromTicks(accounting.TotalKernelTime),
            checked((ulong)limits.PeakProcessMemoryUsed),
            checked((ulong)limits.PeakJobMemoryUsed));
    }

    public void Dispose()
    {
        _handle.Dispose();
    }

    private static JobObjectExtendedLimitInformation BuildLimitInformation(JobLimits limits)
    {
        var basic = new JobObjectBasicLimitInformation
        {
            LimitFlags = NativeMethods.JobObjectLimitKillOnJobClose
                | NativeMethods.JobObjectLimitActiveProcess
                | NativeMethods.JobObjectLimitProcessMemory
                | NativeMethods.JobObjectLimitJobMemory
                | NativeMethods.JobObjectLimitProcessTime
                | NativeMethods.JobObjectLimitJobTime,
            ActiveProcessLimit = limits.ActiveProcessLimit,
            PerProcessUserTimeLimit = checked((long)limits.PerProcessUserTimeLimit.Ticks),
            PerJobUserTimeLimit = checked((long)limits.PerJobUserTimeLimit.Ticks),
        };
        var extended = new JobObjectExtendedLimitInformation
        {
            BasicLimitInformation = basic,
            ProcessMemoryLimit = checked((nuint)limits.ProcessMemoryLimitBytes),
            JobMemoryLimit = checked((nuint)limits.JobMemoryLimitBytes),
        };
        return extended;
    }
}
