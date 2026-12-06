using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

namespace Hub.Assistant.Preflight.Isolation;

// Attribution: the suspended-create/proc-thread-attribute/job-list/handle-list sequence is
// a deliberately reduced diagnostic reimplementation of desktop/Hub.AgentIsolation/IsolatedProcess.cs.
// It supports exactly one standard (non-LPAC) AppContainer process with three inherited
// anonymous-pipe handles; it does not implement production feature parity.
internal static class CanaryProcessLauncher
{
    public static LaunchedCanaryProcess Start(
        string executablePath,
        IReadOnlyList<string> arguments,
        string workingDirectory,
        IReadOnlyDictionary<string, string?> environmentVariables,
        PreflightAppContainerSession appContainer,
        WindowsJobObject job,
        CanaryPipeSet pipes)
    {
        if (string.IsNullOrWhiteSpace(executablePath) || !Path.IsPathFullyQualified(executablePath))
        {
            throw new ArgumentException("A fully qualified canary executable path is required.", nameof(executablePath));
        }

        if (!File.Exists(executablePath))
        {
            throw new FileNotFoundException("The canary executable copy does not exist.", executablePath);
        }

        var environmentBlock = IntPtr.Zero;
        var attributeList = IntPtr.Zero;
        var jobListMemory = IntPtr.Zero;
        var securityCapabilitiesMemory = IntPtr.Zero;
        var handleListMemory = IntPtr.Zero;
        SafeKernelHandle? processHandle = null;
        SafeKernelHandle? threadHandle = null;
        try
        {
            environmentBlock = BuildEnvironmentBlock(environmentVariables);
            const uint attributeCount = 3;
            nuint attributeListSize = 0;
            NativeMethods.InitializeProcThreadAttributeList(IntPtr.Zero, attributeCount, 0, ref attributeListSize);
            if (attributeListSize == 0)
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "InitializeProcThreadAttributeList did not return a size.");
            }

            attributeList = Marshal.AllocHGlobal(checked((nint)attributeListSize));
            if (!NativeMethods.InitializeProcThreadAttributeList(attributeList, attributeCount, 0, ref attributeListSize))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "InitializeProcThreadAttributeList failed.");
            }

            jobListMemory = Marshal.AllocHGlobal(IntPtr.Size);
            Marshal.WriteIntPtr(jobListMemory, job.Handle.DangerousGetHandle());
            if (!NativeMethods.UpdateProcThreadAttribute(
                    attributeList,
                    0,
                    NativeMethods.ProcThreadAttributeJobList,
                    jobListMemory,
                    (nuint)IntPtr.Size,
                    IntPtr.Zero,
                    IntPtr.Zero))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "UpdateProcThreadAttribute failed for the job list.");
            }

            securityCapabilitiesMemory = Marshal.AllocHGlobal(Marshal.SizeOf<SecurityCapabilities>());
            var securityCapabilities = new SecurityCapabilities
            {
                AppContainerSid = appContainer.PackageSidPointer,
                Capabilities = IntPtr.Zero,
                CapabilityCount = 0,
                Reserved = 0,
            };
            Marshal.StructureToPtr(securityCapabilities, securityCapabilitiesMemory, fDeleteOld: false);
            if (!NativeMethods.UpdateProcThreadAttribute(
                    attributeList,
                    0,
                    NativeMethods.ProcThreadAttributeSecurityCapabilities,
                    securityCapabilitiesMemory,
                    (nuint)Marshal.SizeOf<SecurityCapabilities>(),
                    IntPtr.Zero,
                    IntPtr.Zero))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "UpdateProcThreadAttribute failed for AppContainer security capabilities.");
            }

            var pipeHandles = pipes.BeginOneShotInheritance();
            handleListMemory = Marshal.AllocHGlobal(IntPtr.Size * 3);
            Marshal.WriteIntPtr(handleListMemory, pipeHandles.Input);
            Marshal.WriteIntPtr(IntPtr.Add(handleListMemory, IntPtr.Size), pipeHandles.Output);
            Marshal.WriteIntPtr(IntPtr.Add(handleListMemory, IntPtr.Size * 2), pipeHandles.Error);
            if (!NativeMethods.UpdateProcThreadAttribute(
                    attributeList,
                    0,
                    NativeMethods.ProcThreadAttributeHandleList,
                    handleListMemory,
                    (nuint)(IntPtr.Size * 3),
                    IntPtr.Zero,
                    IntPtr.Zero))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "UpdateProcThreadAttribute failed for the pipe handle list.");
            }

            var startupInfo = new StartupInfoEx
            {
                StartupInfo = new StartupInfo
                {
                    cb = Marshal.SizeOf<StartupInfoEx>(),
                    dwFlags = NativeMethods.StartfUseStdHandles,
                    hStdInput = pipeHandles.Input,
                    hStdOutput = pipeHandles.Output,
                    hStdError = pipeHandles.Error,
                },
                lpAttributeList = attributeList,
            };
            var commandLine = new StringBuilder(BuildCommandLine(executablePath, arguments));
            const uint creationFlags = NativeMethods.CreateSuspended
                | NativeMethods.CreateUnicodeEnvironment
                | NativeMethods.CreateNoWindow
                | NativeMethods.ExtendedStartupInfoPresent;
            if (!NativeMethods.CreateProcessW(
                    null,
                    commandLine,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    bInheritHandles: true,
                    creationFlags,
                    environmentBlock,
                    workingDirectory,
                    ref startupInfo,
                    out var processInformation))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateProcess failed for the AppContainer/job/pipe canary.");
            }

            processHandle = new SafeKernelHandle(processInformation.hProcess);
            threadHandle = new SafeKernelHandle(processInformation.hThread);
            if (!NativeMethods.IsProcessInJob(processHandle, job.Handle, out var isInJob))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "IsProcessInJob failed for the canary process.");
            }

            if (!isInJob)
            {
                throw new InvalidOperationException("The canary process was not associated with its job before startup.");
            }

            AppContainerTokenVerifier.VerifyBeforeResume(processHandle, appContainer.PackageSid);
            if (NativeMethods.ResumeThread(threadHandle) < 0)
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "ResumeThread failed for the canary process.");
            }

            var launched = new LaunchedCanaryProcess(processHandle, processInformation.dwProcessId);
            processHandle = null;
            return launched;
        }
        catch
        {
            if (processHandle is not null)
            {
                try
                {
                    _ = NativeMethods.TerminateProcess(processHandle, 1);
                    _ = NativeMethods.WaitForSingleObject(processHandle, 1000);
                }
                catch
                {
                }
            }

            throw;
        }
        finally
        {
            pipes.CloseLocalClientHandleCopies();
            threadHandle?.Dispose();
            processHandle?.Dispose();
            if (environmentBlock != IntPtr.Zero)
            {
                Marshal.FreeHGlobal(environmentBlock);
            }

            if (attributeList != IntPtr.Zero)
            {
                NativeMethods.DeleteProcThreadAttributeList(attributeList);
                Marshal.FreeHGlobal(attributeList);
            }

            if (jobListMemory != IntPtr.Zero)
            {
                Marshal.FreeHGlobal(jobListMemory);
            }

            if (securityCapabilitiesMemory != IntPtr.Zero)
            {
                Marshal.FreeHGlobal(securityCapabilitiesMemory);
            }

            if (handleListMemory != IntPtr.Zero)
            {
                Marshal.FreeHGlobal(handleListMemory);
            }
        }
    }

    private static IntPtr BuildEnvironmentBlock(IReadOnlyDictionary<string, string?> variables)
    {
        var builder = new StringBuilder();
        foreach (var pair in variables.OrderBy(pair => pair.Key, StringComparer.OrdinalIgnoreCase))
        {
            if (string.IsNullOrWhiteSpace(pair.Key) || pair.Key.Contains('=', StringComparison.Ordinal) || pair.Key.Contains('\0', StringComparison.Ordinal))
            {
                throw new ArgumentException("Environment variable names must be non-empty and must not contain '=' or NUL.", nameof(variables));
            }

            if (pair.Value is null)
            {
                continue;
            }

            if (pair.Value.Contains('\0', StringComparison.Ordinal))
            {
                throw new ArgumentException("Environment values must not contain NUL characters.", nameof(variables));
            }

            builder.Append(pair.Key).Append('=').Append(pair.Value).Append('\0');
        }

        builder.Append('\0');
        var bytes = Encoding.Unicode.GetBytes(builder.ToString());
        var block = Marshal.AllocHGlobal(bytes.Length);
        Marshal.Copy(bytes, 0, block, bytes.Length);
        return block;
    }

    private static string BuildCommandLine(string executablePath, IReadOnlyList<string> arguments)
    {
        var builder = new StringBuilder(QuoteArgument(executablePath));
        foreach (var argument in arguments)
        {
            if (argument.Contains('\0', StringComparison.Ordinal))
            {
                throw new ArgumentException("Process arguments must not contain NUL characters.", nameof(arguments));
            }

            builder.Append(' ').Append(QuoteArgument(argument));
        }

        return builder.ToString();
    }

    private static string QuoteArgument(string argument)
    {
        if (argument.Length > 0 && !argument.Any(char.IsWhiteSpace) && !argument.Contains('"'))
        {
            return argument;
        }

        var builder = new StringBuilder("\"");
        var backslashCount = 0;
        foreach (var character in argument)
        {
            if (character == '\\')
            {
                backslashCount++;
                continue;
            }

            if (character == '"')
            {
                builder.Append('\\', backslashCount * 2 + 1).Append(character);
                backslashCount = 0;
                continue;
            }

            if (backslashCount > 0)
            {
                builder.Append('\\', backslashCount);
                backslashCount = 0;
            }

            builder.Append(character);
        }

        if (backslashCount > 0)
        {
            builder.Append('\\', backslashCount * 2);
        }

        return builder.Append('"').ToString();
    }
}

internal sealed class LaunchedCanaryProcess : IDisposable
{
    private const uint StillActive = 259;
    private readonly SafeKernelHandle _processHandle;

    internal LaunchedCanaryProcess(SafeKernelHandle processHandle, int processId)
    {
        _processHandle = processHandle;
        ProcessId = processId;
    }

    internal int ProcessId { get; }

    internal bool WaitForExit(TimeSpan timeout)
    {
        var milliseconds = timeout == Timeout.InfiniteTimeSpan
            ? NativeMethods.Infinite
            : checked((uint)Math.Min(Math.Max(timeout.TotalMilliseconds, 0), NativeMethods.Infinite - 1));
        var result = NativeMethods.WaitForSingleObject(_processHandle, milliseconds);
        if (result == NativeMethods.WaitObject0)
        {
            return true;
        }

        if (result == NativeMethods.WaitTimeout)
        {
            return false;
        }

        throw new Win32Exception(Marshal.GetLastWin32Error(), "WaitForSingleObject failed for the canary process.");
    }

    internal int ExitCode
    {
        get
        {
            if (!NativeMethods.GetExitCodeProcess(_processHandle, out var exitCode))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "GetExitCodeProcess failed for the canary process.");
            }

            if (exitCode == StillActive)
            {
                throw new InvalidOperationException("The canary process is still running.");
            }

            return unchecked((int)exitCode);
        }
    }

    internal void Terminate()
    {
        if (!NativeMethods.TerminateProcess(_processHandle, 1))
        {
            var error = Marshal.GetLastWin32Error();
            if (!WaitForExit(TimeSpan.Zero))
            {
                throw new Win32Exception(error, "TerminateProcess failed for the canary process.");
            }
        }
    }

    public void Dispose()
    {
        if (!WaitForExit(TimeSpan.Zero))
        {
            try
            {
                _ = NativeMethods.TerminateProcess(_processHandle, 1);
                _ = NativeMethods.WaitForSingleObject(_processHandle, 1000);
            }
            catch
            {
            }
        }

        _processHandle.Dispose();
    }
}
