using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

namespace Hub.AgentIsolation;

/// <summary>
/// Starts one broker-selected executable suspended, assigns it to a Windows Job Object,
/// and only then resumes its primary thread. This type is a process-resource boundary;
/// it does not by itself provide filesystem or network isolation.
/// </summary>
public sealed class IsolatedProcess : IDisposable
{
    private const uint StillActive = 259;

    private readonly WindowsJobObject _job;
    private readonly SafeKernelHandle _processHandle;
    private readonly AppContainerSession.LifetimeLease _sessionLease;
    private readonly Process _process;
    private int _disposed;

    private IsolatedProcess(WindowsJobObject job, SafeKernelHandle processHandle, AppContainerSession.LifetimeLease sessionLease, int processId)
    {
        _job = job;
        _processHandle = processHandle;
        _sessionLease = sessionLease;
        _process = Process.GetProcessById(processId);
        ProcessId = processId;
    }

    public int ProcessId { get; }

    public static IsolatedProcess Start(IsolatedProcessLaunchOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        if (!OperatingSystem.IsWindows())
        {
            throw new PlatformNotSupportedException("Windows Job Object isolation is supported only on Windows.");
        }

        ValidateOptions(options);
        var sessionLease = options.AppContainer.AcquireLifetimeLease();
        var leaseTransferred = false;
        WindowsJobObject? job = null;
        var environmentBlock = IntPtr.Zero;
        var attributeList = IntPtr.Zero;
        var jobListMemory = IntPtr.Zero;
        var securityCapabilitiesMemory = IntPtr.Zero;
        var lpacPolicyMemory = IntPtr.Zero;
        var handleListMemory = IntPtr.Zero;
        SafeKernelHandle? processHandle = null;
        SafeKernelHandle? threadHandle = null;
        IsolatedProcessPipeSet.PipeInheritanceHandles? pipeHandles = null;
        try
        {
            job = WindowsJobObject.Create(options.Limits);
            environmentBlock = BuildEnvironmentBlock(options.EnvironmentVariables);
            var usePipes = options.StandardPipes is not null;
            var useLpacPolicy = options.AppContainerMode switch
            {
                AppContainerIsolationMode.LessPrivilege => true,
                AppContainerIsolationMode.Standard => false,
                _ => throw new ArgumentException("Unhandled AppContainer isolation mode.", nameof(options)),
            };
            var attributeCount = 2u + (usePipes ? 1u : 0u) + (useLpacPolicy ? 1u : 0u);
            nuint attributeListSize = 0;
            NativeMethods.InitializeProcThreadAttributeList(IntPtr.Zero, attributeCount, 0, ref attributeListSize);
            if (attributeListSize == 0)
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "InitializeProcThreadAttributeList did not return a size.");
            }

            attributeList = Marshal.AllocHGlobal((nint)attributeListSize);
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
                AppContainerSid = options.AppContainer.PackageSidPointer,
                Capabilities = options.AppContainer.CapabilitiesPointer,
                CapabilityCount = options.AppContainer.CapabilityCount,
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

            if (usePipes)
            {
                pipeHandles = options.StandardPipes!.BeginOneShotInheritance();
                handleListMemory = Marshal.AllocHGlobal(IntPtr.Size * 3);
                Marshal.WriteIntPtr(handleListMemory, pipeHandles.Value.Input);
                Marshal.WriteIntPtr(IntPtr.Add(handleListMemory, IntPtr.Size), pipeHandles.Value.Output);
                Marshal.WriteIntPtr(IntPtr.Add(handleListMemory, IntPtr.Size * 2), pipeHandles.Value.Error);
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
            }

            if (useLpacPolicy)
            {
                lpacPolicyMemory = Marshal.AllocHGlobal(sizeof(uint));
                Marshal.WriteInt32(lpacPolicyMemory, unchecked((int)NativeMethods.ProcessCreationAllApplicationPackagesOptOut));
                if (!NativeMethods.UpdateProcThreadAttribute(
                        attributeList,
                        0,
                        NativeMethods.ProcThreadAttributeAllApplicationPackagesPolicy,
                        lpacPolicyMemory,
                        (nuint)sizeof(uint),
                        IntPtr.Zero,
                        IntPtr.Zero))
                {
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "UpdateProcThreadAttribute failed for the LPAC policy.");
                }
            }

            var startupInfo = new StartupInfoEx
            {
                StartupInfo = new StartupInfo
                {
                    cb = Marshal.SizeOf<StartupInfoEx>(),
                    dwFlags = usePipes ? NativeMethods.StartfUseStdHandles : 0,
                    hStdInput = pipeHandles.HasValue ? pipeHandles.Value.Input : IntPtr.Zero,
                    hStdOutput = pipeHandles.HasValue ? pipeHandles.Value.Output : IntPtr.Zero,
                    hStdError = pipeHandles.HasValue ? pipeHandles.Value.Error : IntPtr.Zero,
                },
                lpAttributeList = attributeList,
            };
            var commandLine = new StringBuilder(BuildCommandLine(options.Executable.FullPath!, options.Arguments));
            // DETACHED_PROCESS instead of CREATE_NO_WINDOW: the brokered children are pure pipe
            // workers whose stdio is always redirected, so they need no console at all. A hidden
            // console still allocates a conhost.exe (~6 MiB private) per process; detached does not.
            var creationFlags = NativeMethods.CreateSuspended | NativeMethods.CreateUnicodeEnvironment | NativeMethods.DetachedProcess | NativeMethods.ExtendedStartupInfoPresent;
            if (options.Limits.BelowNormalPriority)
            {
                creationFlags |= NativeMethods.CreateBelowNormalPriorityClass;
            }
            if (!NativeMethods.CreateProcessW(
                    null,
                    commandLine,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    bInheritHandles: usePipes,
                    creationFlags,
                    environmentBlock,
                    options.WorkingDirectory,
                    ref startupInfo,
                    out var processInformation))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateProcess failed.");
            }

            processHandle = new SafeKernelHandle(processInformation.hProcess);
            threadHandle = new SafeKernelHandle(processInformation.hThread);
            if (!NativeMethods.IsProcessInJob(processHandle, job.Handle, out var isInJob))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "IsProcessInJob failed.");
            }

            if (!isInJob)
            {
                throw new InvalidOperationException("The new process was not associated with its isolation job before startup.");
            }

            AppContainerTokenVerifier.VerifyBeforeResume(processHandle, options.AppContainer);
            if (NativeMethods.ResumeThread(threadHandle) < 0)
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "ResumeThread failed.");
            }

            var process = new IsolatedProcess(job, processHandle, sessionLease, processInformation.dwProcessId);
            processHandle = null;
            leaseTransferred = true;
            job = null;
            return process;
        }
        catch
        {
            if (processHandle is not null)
            {
                NativeMethods.TerminateProcess(processHandle, 1);
            }

            job?.Dispose();
            throw;
        }
        finally
        {
            if (pipeHandles.HasValue)
            {
                options.StandardPipes!.MarkClientHandlesInherited();
            }

            if (!leaseTransferred)
            {
                sessionLease.Dispose();
            }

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

            if (lpacPolicyMemory != IntPtr.Zero)
            {
                Marshal.FreeHGlobal(lpacPolicyMemory);
            }

            if (handleListMemory != IntPtr.Zero)
            {
                Marshal.FreeHGlobal(handleListMemory);
            }

        }
    }

    public bool HasExited => WaitForExit(TimeSpan.Zero);

    public int ExitCode
    {
        get
        {
            if (!NativeMethods.GetExitCodeProcess(_processHandle, out var exitCode))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "GetExitCodeProcess failed.");
            }

            if (exitCode == StillActive)
            {
                throw new InvalidOperationException("The isolated process is still running.");
            }

            return unchecked((int)exitCode);
        }
    }

    public bool WaitForExit(TimeSpan timeout)
    {
        ThrowIfDisposed();
        if (timeout < TimeSpan.Zero && timeout != Timeout.InfiniteTimeSpan)
        {
            throw new ArgumentOutOfRangeException(nameof(timeout));
        }

        var milliseconds = timeout == Timeout.InfiniteTimeSpan
            ? NativeMethods.Infinite
            : checked((uint)Math.Min(timeout.TotalMilliseconds, NativeMethods.Infinite - 1));
        var result = NativeMethods.WaitForSingleObject(_processHandle, milliseconds);
        if (result == NativeMethods.WaitObject0)
        {
            return true;
        }

        if (result == 0x00000102)
        {
            return false;
        }

        throw new Win32Exception(Marshal.GetLastWin32Error(), "WaitForSingleObject failed.");
    }

    public async Task<bool> WaitForExitAsync(TimeSpan timeout, CancellationToken cancellationToken = default)
    {
        ThrowIfDisposed();
        if (timeout < TimeSpan.Zero && timeout != Timeout.InfiniteTimeSpan)
        {
            throw new ArgumentOutOfRangeException(nameof(timeout));
        }

        if (timeout == TimeSpan.Zero)
        {
            return WaitForExit(TimeSpan.Zero);
        }

        if (timeout == Timeout.InfiniteTimeSpan)
        {
            await _process.WaitForExitAsync(cancellationToken).ConfigureAwait(false);
            return true;
        }

        using var timeoutCancellation = new CancellationTokenSource(timeout);
        using var linkedCancellation = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, timeoutCancellation.Token);
        try
        {
            await _process.WaitForExitAsync(linkedCancellation.Token).ConfigureAwait(false);
            return true;
        }
        catch (OperationCanceledException) when (timeoutCancellation.IsCancellationRequested && !cancellationToken.IsCancellationRequested)
        {
            return false;
        }
    }

    internal JobObjectAccountingSnapshot QueryJobAccounting()
    {
        ThrowIfDisposed();
        return _job.QueryAccounting();
    }

    internal JobObjectResourceUsage QueryJobResourceUsage()
    {
        ThrowIfDisposed();
        return _job.QueryResourceUsage();
    }

    public void Terminate(uint exitCode = 1)
    {
        ThrowIfDisposed();
        if (!NativeMethods.TerminateProcess(_processHandle, exitCode))
        {
            throw new Win32Exception(Marshal.GetLastWin32Error(), "TerminateProcess failed.");
        }
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
        {
            return;
        }

        Exception? terminationFailure = null;
        try
        {
            if (!WaitForJobQuiescence(TimeSpan.FromSeconds(5), out terminationFailure))
            {
                terminationFailure ??= new InvalidOperationException("Timed out waiting for the isolated job process tree to terminate.");
            }
        }
        finally
        {
            _job.Dispose();
            _processHandle.Dispose();
            _process.Dispose();
            _sessionLease.Dispose();
        }

        if (terminationFailure is not null)
        {
            throw new InvalidOperationException("The isolated process tree could not be quiesced before disposal completed.", terminationFailure);
        }
    }

    private bool WaitForJobQuiescence(TimeSpan timeout, out Exception? failure)
    {
        failure = null;
        try
        {
            if (_job.QueryAccounting().ActiveProcesses == 0)
            {
                return true;
            }

            _job.Terminate(1);
            var deadline = Environment.TickCount64 + (long)timeout.TotalMilliseconds;
            while (Environment.TickCount64 < deadline)
            {
                if (_job.QueryAccounting().ActiveProcesses == 0)
                {
                    return true;
                }

                Thread.Sleep(20);
            }

            return _job.QueryAccounting().ActiveProcesses == 0;
        }
        catch (Win32Exception exception)
        {
            failure = exception;
            return false;
        }
        catch (ObjectDisposedException exception)
        {
            failure = exception;
            return false;
        }
    }

    private void ThrowIfDisposed()
    {
        ObjectDisposedException.ThrowIf(_disposed != 0, this);
    }

    private static void ValidateOptions(IsolatedProcessLaunchOptions options)
    {
        if (!Enum.IsDefined(options.AppContainerMode))
        {
            throw new ArgumentException("Unknown AppContainer isolation mode.", nameof(options));
        }

        if (options.Executable.Runtime is null || string.IsNullOrWhiteSpace(options.Executable.FullPath))
        {
            throw new ArgumentException("Executable must be resolved through a sealed isolated-runtime token.", nameof(options));
        }

        if (!ReferenceEquals(options.Executable.Runtime.AppContainer, options.AppContainer))
        {
            throw new ArgumentException("The sealed runtime token belongs to a different AppContainer session.", nameof(options));
        }

        if (options.WorkingDirectory is not null)
        {
            if (!Path.IsPathFullyQualified(options.WorkingDirectory))
            {
                throw new ArgumentException("Working directory must be fully qualified.", nameof(options));
            }

            if (!Directory.Exists(options.WorkingDirectory))
            {
                throw new DirectoryNotFoundException($"Working directory does not exist: {options.WorkingDirectory}");
            }

            if (options.PersistentWorkspaceRoot is not null)
            {
                if (!Path.IsPathFullyQualified(options.PersistentWorkspaceRoot))
                {
                    throw new ArgumentException("Persistent workspace root must be fully qualified.", nameof(options));
                }

                if (!Directory.Exists(options.PersistentWorkspaceRoot))
                {
                    throw new DirectoryNotFoundException($"Persistent workspace root does not exist: {options.PersistentWorkspaceRoot}");
                }
            }

            var insidePersistentRoot = options.PersistentWorkspaceRoot is not null
                && IsWithinDirectory(options.WorkingDirectory, options.PersistentWorkspaceRoot);
            if (!IsWithinDirectory(options.WorkingDirectory, options.AppContainer.ProfilePath)
                && !insidePersistentRoot)
            {
                throw new ArgumentException("Working directory must be inside the AppContainer profile or the explicitly declared persistent workspace root.", nameof(options));
            }
        }

        foreach (var argument in options.Arguments)
        {
            if (argument.IndexOf('\0') >= 0)
            {
                throw new ArgumentException("Process arguments must not contain NUL characters.", nameof(options));
            }
        }
    }

    private static bool IsWithinDirectory(string path, string directory)
    {
        var fullPath = Path.GetFullPath(path).TrimEnd(Path.DirectorySeparatorChar);
        var directoryWithoutSeparator = Path.GetFullPath(directory).TrimEnd(Path.DirectorySeparatorChar);
        var fullDirectory = directoryWithoutSeparator + Path.DirectorySeparatorChar;
        return string.Equals(fullPath, directoryWithoutSeparator, StringComparison.Ordinal)
            || fullPath.StartsWith(fullDirectory, StringComparison.Ordinal);
    }

    private static IntPtr BuildEnvironmentBlock(IReadOnlyDictionary<string, string?> variables)
    {
        var builder = new StringBuilder();
        foreach (var pair in variables.OrderBy(pair => pair.Key, StringComparer.OrdinalIgnoreCase))
        {
            ValidateEnvironmentKey(pair.Key);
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
        if (builder.Length == 1)
        {
            builder.Insert(0, '\0');
        }

        var bytes = Encoding.Unicode.GetBytes(builder.ToString());
        var block = Marshal.AllocHGlobal(bytes.Length);
        Marshal.Copy(bytes, 0, block, bytes.Length);
        return block;
    }

    private static void ValidateEnvironmentKey(string key)
    {
        if (string.IsNullOrWhiteSpace(key) || key.Contains('=', StringComparison.Ordinal) || key.Contains('\0', StringComparison.Ordinal))
        {
            throw new ArgumentException("Environment variable names must be non-empty and must not contain '=' or NUL.", nameof(key));
        }
    }

    private static string BuildCommandLine(string executablePath, IReadOnlyList<string> arguments)
    {
        var builder = new StringBuilder(QuoteArgument(executablePath));
        foreach (var argument in arguments)
        {
            builder.Append(' ').Append(QuoteArgument(argument));
        }

        return builder.ToString();
    }

    private static string QuoteArgument(string value)
    {
        if (value.Length > 0 && !value.Any(char.IsWhiteSpace) && !value.Contains('"', StringComparison.Ordinal))
        {
            return value;
        }

        var builder = new StringBuilder("\"");
        var pendingBackslashes = 0;
        foreach (var character in value)
        {
            if (character == '\\')
            {
                pendingBackslashes++;
                continue;
            }

            if (character == '"')
            {
                builder.Append('\\', pendingBackslashes * 2);
                builder.Append("\\\"");
                pendingBackslashes = 0;
                continue;
            }

            if (pendingBackslashes > 0)
            {
                builder.Append('\\', pendingBackslashes);
                pendingBackslashes = 0;
            }

            builder.Append(character);
        }

        builder.Append('\\', pendingBackslashes * 2);
        builder.Append('"');
        return builder.ToString();
    }
}
