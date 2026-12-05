using System.ComponentModel;
using System.Runtime.InteropServices;

namespace Hub.AgentIsolation;

internal sealed class WindowsJobObject : IDisposable
{
    private readonly SafeKernelHandle _handle;

    private WindowsJobObject(SafeKernelHandle handle)
    {
        _handle = handle;
    }

    internal SafeKernelHandle Handle => _handle;

    public static WindowsJobObject Create(AgentIsolationLimits limits)
    {
        ArgumentNullException.ThrowIfNull(limits);
        ValidateLimits(limits);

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

    public void Assign(SafeKernelHandle processHandle)
    {
        ArgumentNullException.ThrowIfNull(processHandle);
        if (!NativeMethods.AssignProcessToJobObject(_handle, processHandle))
        {
            throw new Win32Exception(Marshal.GetLastWin32Error(), "AssignProcessToJobObject failed.");
        }
    }

    public void Terminate(uint exitCode)
    {
        if (!NativeMethods.TerminateJobObject(_handle, exitCode))
        {
            throw new Win32Exception(Marshal.GetLastWin32Error(), "TerminateJobObject failed.");
        }
    }

    public JobObjectAccountingSnapshot QueryAccounting()
    {
        if (!NativeMethods.QueryInformationJobObject(
                _handle,
                NativeMethods.JobObjectBasicAccountingInformation,
                out var information,
                (uint)Marshal.SizeOf<JobObjectBasicAccountingInformation>(),
                IntPtr.Zero))
        {
            throw new Win32Exception(Marshal.GetLastWin32Error(), "QueryInformationJobObject failed.");
        }

        return new JobObjectAccountingSnapshot(
            information.TotalProcesses,
            information.ActiveProcesses,
            information.TotalTerminatedProcesses);
    }

    public JobObjectResourceUsage QueryResourceUsage()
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

        return new JobObjectResourceUsage(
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

    private static JobObjectExtendedLimitInformation BuildLimitInformation(AgentIsolationLimits limits)
    {
        var basic = new JobObjectBasicLimitInformation();
        var extended = new JobObjectExtendedLimitInformation();

        basic.LimitFlags |= NativeMethods.JobObjectLimitKillOnJobClose;
        basic.LimitFlags |= NativeMethods.JobObjectLimitActiveProcess;
        basic.ActiveProcessLimit = checked((uint)limits.ActiveProcessLimit);
        basic.LimitFlags |= NativeMethods.JobObjectLimitProcessMemory;
        extended.ProcessMemoryLimit = checked((nuint)limits.ProcessMemoryLimitBytes);
        basic.LimitFlags |= NativeMethods.JobObjectLimitJobMemory;
        extended.JobMemoryLimit = checked((nuint)limits.JobMemoryLimitBytes);
        basic.LimitFlags |= NativeMethods.JobObjectLimitProcessTime;
        basic.PerProcessUserTimeLimit = checked((long)limits.PerProcessUserTimeLimit.Ticks);
        basic.LimitFlags |= NativeMethods.JobObjectLimitJobTime;
        basic.PerJobUserTimeLimit = checked((long)limits.PerJobUserTimeLimit.Ticks);

        if (limits.BelowNormalPriority)
        {
            basic.LimitFlags |= NativeMethods.JobObjectLimitPriorityClass;
            basic.PriorityClass = NativeMethods.BelowNormalPriorityClass;
        }

        extended.BasicLimitInformation = basic;
        return extended;
    }

    private static void ValidateLimits(AgentIsolationLimits limits)
    {
        if (limits.ActiveProcessLimit <= 0)
        {
            throw new ArgumentOutOfRangeException(nameof(limits.ActiveProcessLimit), "Active process limit must be positive.");
        }

        if (limits.ProcessMemoryLimitBytes <= 0)
        {
            throw new ArgumentOutOfRangeException(nameof(limits.ProcessMemoryLimitBytes), "Process memory limit must be positive.");
        }

        if (limits.JobMemoryLimitBytes <= 0)
        {
            throw new ArgumentOutOfRangeException(nameof(limits.JobMemoryLimitBytes), "Job memory limit must be positive.");
        }

        if (limits.PerProcessUserTimeLimit <= TimeSpan.Zero)
        {
            throw new ArgumentOutOfRangeException(nameof(limits.PerProcessUserTimeLimit), "Per-process time limit must be positive.");
        }

        if (limits.PerJobUserTimeLimit <= TimeSpan.Zero)
        {
            throw new ArgumentOutOfRangeException(nameof(limits.PerJobUserTimeLimit), "Per-job time limit must be positive.");
        }
    }
}

internal readonly record struct JobObjectAccountingSnapshot(uint TotalProcesses, uint ActiveProcesses, uint TotalTerminatedProcesses);

internal readonly record struct JobObjectResourceUsage(
    uint TotalProcesses,
    uint ActiveProcesses,
    uint TotalTerminatedProcesses,
    TimeSpan TotalUserTime,
    TimeSpan TotalKernelTime,
    ulong PeakProcessMemoryBytes,
    ulong PeakJobMemoryBytes);
