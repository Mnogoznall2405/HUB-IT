using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;

namespace Hub.AgentIsolation;

/// <summary>
/// Owns one unique AppContainer profile for one isolated broker session.
/// The disposable profile storage is the writable scratch boundary;
/// broker code must treat its contents as untrusted output after worker execution.
/// </summary>
public sealed class AppContainerSession : IDisposable
{
    private const int ErrorAlreadyExists = 183;
    private static readonly object ProcessLocalProfileLock = new();

    private readonly SafeAppContainerSidHandle _packageSidHandle;
    private readonly IReadOnlyList<SafeAppContainerSidHandle> _capabilitySidHandles;
    private readonly IntPtr _capabilitiesMemory;
    private readonly uint _capabilityCount;
    private readonly object _lifetimeLock = new();
    private int _activeLeases;
    private int _disposed;
    private bool _profileDeleted;

    private AppContainerSession(
        string profileName,
        SafeAppContainerSidHandle packageSidHandle,
        string packageSid,
        string profilePath,
        IReadOnlyList<SafeAppContainerSidHandle> capabilitySidHandles,
        IntPtr capabilitiesMemory,
        uint capabilityCount)
    {
        ProfileName = profileName;
        _packageSidHandle = packageSidHandle;
        _capabilitySidHandles = capabilitySidHandles;
        _capabilitiesMemory = capabilitiesMemory;
        _capabilityCount = capabilityCount;
        PackageSid = packageSid;
        ProfilePath = profilePath;
        WorkspacePath = Path.Combine(profilePath, "workspace");
        TempPath = Path.Combine(WorkspacePath, "Temp");
    }

    public string ProfileName { get; }
    public string PackageSid { get; }
    public string ProfilePath { get; }
    public string WorkspacePath { get; }
    public string TempPath { get; }

    internal IntPtr PackageSidPointer => _packageSidHandle.DangerousGetHandle();
    internal IntPtr CapabilitiesPointer => _capabilitiesMemory;
    internal uint CapabilityCount => _capabilityCount;

    internal LifetimeLease AcquireLifetimeLease()
    {
        lock (_lifetimeLock)
        {
            if (_disposed != 0)
            {
                throw new ObjectDisposedException(nameof(AppContainerSession));
            }

            _activeLeases++;
            return new LifetimeLease(this);
        }
    }

    private void ReleaseLifetimeLease()
    {
        lock (_lifetimeLock)
        {
            _activeLeases--;
        }
    }

    internal sealed class LifetimeLease : IDisposable
    {
        private AppContainerSession? _session;

        internal LifetimeLease(AppContainerSession session)
        {
            _session = session;
        }

        public void Dispose()
        {
            var session = Interlocked.Exchange(ref _session, null);
            session?.ReleaseLifetimeLease();
        }
    }

    public static AppContainerSession Create(AppContainerCapabilities capabilities = AppContainerCapabilities.None)
    {
        if (!OperatingSystem.IsWindows())
        {
            throw new PlatformNotSupportedException("AppContainer isolation is supported only on Windows.");
        }

        var profileName = "HubIT.OC1." + Guid.NewGuid().ToString("N");
        var capabilitySidHandles = CreateCapabilitySidHandles(capabilities);
        var capabilitiesMemory = BuildCapabilityMemory(capabilitySidHandles, out var capabilityCount);
        try
        {
            lock (ProcessLocalProfileLock)
            {
                using var mutex = AcquireProfileMutex();
                var hr = NativeMethods.CreateAppContainerProfile(
                    profileName,
                    "HUB-IT isolated agent session",
                    "Per-session HUB-IT agent containment profile",
                    capabilitiesMemory,
                    capabilityCount,
                    out var rawSid);
                if (hr == HResultFromWin32(ErrorAlreadyExists))
                {
                    hr = NativeMethods.DeriveAppContainerSidFromAppContainerName(profileName, out rawSid);
                }

                if (hr < 0)
                {
                    Marshal.ThrowExceptionForHR(hr);
                }

                if (rawSid == IntPtr.Zero)
                {
                    throw new InvalidOperationException("AppContainer profile creation did not return a package SID.");
                }

                var sidHandle = new SafeAppContainerSidHandle(rawSid);
                try
                {
                    var packageSid = new SecurityIdentifier(sidHandle.DangerousGetHandle()).Value;
                    var profilePath = GetProfilePath(packageSid);
                    ValidateProfilePath(profilePath);
                    Directory.CreateDirectory(profilePath);
                    Directory.CreateDirectory(Path.Combine(profilePath, "workspace"));
                    Directory.CreateDirectory(Path.Combine(profilePath, "workspace", "Temp"));
                    Directory.CreateDirectory(Path.Combine(profilePath, "workspace", "Packages", profileName, "AC", "Temp"));
                    var session = new AppContainerSession(
                        profileName,
                        sidHandle,
                        packageSid,
                        profilePath,
                        capabilitySidHandles,
                        capabilitiesMemory,
                        capabilityCount);
                    AppContainerDirectorySecurity.RestrictProfileRoot(session);
                    AppContainerDirectorySecurity.GrantWorkspaceWrite(session, session.WorkspacePath);
                    return session;
                }
                catch
                {
                    sidHandle.Dispose();
                    NativeMethods.DeleteAppContainerProfile(profileName);
                    throw;
                }
            }
        }
        catch
        {
            FreeCapabilityResources(capabilitySidHandles, capabilitiesMemory);
            throw;
        }
    }

    private static IReadOnlyList<SafeAppContainerSidHandle> CreateCapabilitySidHandles(AppContainerCapabilities capabilities)
    {
        if ((capabilities & ~(AppContainerCapabilities.RegistryRead | AppContainerCapabilities.LpacCom | AppContainerCapabilities.PrivateNetworkClientServer)) != 0)
        {
            throw new ArgumentOutOfRangeException(nameof(capabilities), "Only explicitly allowlisted LPAC compatibility capabilities can be requested.");
        }

        var names = new List<string>();
        if (capabilities.HasFlag(AppContainerCapabilities.RegistryRead))
        {
            names.Add("registryRead");
        }

        if (capabilities.HasFlag(AppContainerCapabilities.LpacCom))
        {
            names.Add("lpacCom");
        }

        if (capabilities.HasFlag(AppContainerCapabilities.PrivateNetworkClientServer))
        {
            names.Add("privateNetworkClientServer");
        }

        var result = new List<SafeAppContainerSidHandle>();
        try
        {
            foreach (var name in names)
            {
                foreach (var sid in DeriveCapabilitySidStrings(name))
                {
                    if (!NativeMethods.ConvertStringSidToSidW(sid, out var rawSid))
                    {
                        throw new Win32Exception(Marshal.GetLastWin32Error(), $"Failed to convert capability SID '{sid}'.");
                    }

                    result.Add(new SafeAppContainerSidHandle(rawSid, useLocalFree: true));
                }
            }

            return result;
        }
        catch
        {
            foreach (var handle in result)
            {
                handle.Dispose();
            }

            throw;
        }
    }

    private static IReadOnlyList<string> DeriveCapabilitySidStrings(string capabilityName)
    {
        if (!NativeMethods.DeriveCapabilitySidsFromName(
                capabilityName,
                out var groupSids,
                out var groupCount,
                out var capabilitySids,
                out var capabilityCount))
        {
            throw new Win32Exception(Marshal.GetLastWin32Error(), $"Failed to derive capability SIDs for '{capabilityName}'.");
        }

        var result = new List<string>();
        try
        {
            for (var index = 0; index < capabilityCount; index++)
            {
                var sidPointer = Marshal.ReadIntPtr(capabilitySids, checked((int)(index * IntPtr.Size)));
                if (sidPointer != IntPtr.Zero)
                {
                    result.Add(new SecurityIdentifier(sidPointer).Value);
                }
            }

            return result;
        }
        finally
        {
            FreeSidArray(groupSids, groupCount, freeElements: true);
            FreeSidArray(capabilitySids, capabilityCount, freeElements: true);
        }
    }

    private static void FreeSidArray(IntPtr array, uint count, bool freeElements)
    {
        if (array == IntPtr.Zero)
        {
            return;
        }

        if (freeElements)
        {
            for (var index = 0; index < count; index++)
            {
                var element = Marshal.ReadIntPtr(array, checked((int)(index * IntPtr.Size)));
                if (element != IntPtr.Zero)
                {
                    NativeMethods.LocalFree(element);
                }
            }
        }

        NativeMethods.LocalFree(array);
    }

    private static IntPtr BuildCapabilityMemory(IReadOnlyList<SafeAppContainerSidHandle> handles, out uint count)
    {
        count = checked((uint)handles.Count);
        if (handles.Count == 0)
        {
            return IntPtr.Zero;
        }

        var elementSize = Marshal.SizeOf<SidAndAttributes>();
        var memory = Marshal.AllocHGlobal(checked(elementSize * handles.Count));
        for (var index = 0; index < handles.Count; index++)
        {
            var element = new SidAndAttributes
            {
                Sid = handles[index].DangerousGetHandle(),
                Attributes = 0x00000004,
            };
            Marshal.StructureToPtr(element, IntPtr.Add(memory, index * elementSize), fDeleteOld: false);
        }

        return memory;
    }

    private static void FreeCapabilityResources(IReadOnlyList<SafeAppContainerSidHandle> handles, IntPtr memory)
    {
        foreach (var handle in handles)
        {
            handle.Dispose();
        }

        if (memory != IntPtr.Zero)
        {
            Marshal.FreeHGlobal(memory);
        }
    }

    public IReadOnlyDictionary<string, string?> CreateBaseEnvironment()
    {
        return new Dictionary<string, string?>
        {
            ["SystemRoot"] = Environment.GetEnvironmentVariable("SystemRoot"),
            ["SystemDrive"] = Environment.GetEnvironmentVariable("SystemDrive"),
            ["LOCALAPPDATA"] = WorkspacePath,
            ["TEMP"] = TempPath,
            ["TMP"] = TempPath,
            ["DOTNET_CLI_TELEMETRY_OPTOUT"] = "1",
        };
    }


    public IsolatedWorkspaceOutputAccess CreateOutputAccess()
    {
        return new IsolatedWorkspaceOutputAccess(WorkspacePath);
    }

    public IsolatedRuntime SealRuntimeCopyReadExecute(string sourceDirectory)
    {
        return SealRuntimeCopyReadExecute(sourceDirectory, null);
    }

    // excludedTopLevelDirectoryNames skips whole top-level directories of the source tree. the
    // only legitimate use is payload that is integrity-validated in place and reaches the
    // container through explicit read-only ACL grants instead of a private copy — sealing a
    // partial tree must never be used to smuggle mutable bytes into the session
    public IsolatedRuntime SealRuntimeCopyReadExecute(string sourceDirectory, IReadOnlySet<string>? excludedTopLevelDirectoryNames)
    {
        if (string.IsNullOrWhiteSpace(sourceDirectory) || !Path.IsPathFullyQualified(sourceDirectory))
        {
            throw new ArgumentException("A fully qualified runtime source directory is required.", nameof(sourceDirectory));
        }

        var fullSource = Path.GetFullPath(sourceDirectory).TrimEnd(Path.DirectorySeparatorChar);
        if (!Directory.Exists(fullSource))
        {
            throw new DirectoryNotFoundException($"Runtime source directory does not exist: {fullSource}");
        }

        var runtimeRoot = Path.Combine(ProfilePath, "runtime-" + Guid.NewGuid().ToString("N"));
        if (Directory.Exists(runtimeRoot) || File.Exists(runtimeRoot))
        {
            throw new InvalidOperationException("This AppContainer session already has a sealed runtime copy.");
        }

        try
        {
            CopyRuntimeTree(fullSource, runtimeRoot, excludedTopLevelDirectoryNames);
            return new IsolatedRuntime(AppContainerDirectorySecurity.SealRuntimeReadExecute(this, runtimeRoot), this);
        }
        catch
        {
            try
            {
                Directory.Delete(runtimeRoot, recursive: true);
            }
            catch (IOException)
            {
            }
            catch (UnauthorizedAccessException)
            {
            }

            throw;
        }
    }

    private void CopyRuntimeTree(string sourceDirectory, string targetDirectory, IReadOnlySet<string>? excludedTopLevelDirectoryNames = null)
    {
        var sourceRoot = Path.GetFullPath(sourceDirectory).TrimEnd(Path.DirectorySeparatorChar);
        var targetRoot = Path.GetFullPath(targetDirectory).TrimEnd(Path.DirectorySeparatorChar);
        var profileRoot = Path.GetFullPath(ProfilePath).TrimEnd(Path.DirectorySeparatorChar);
        if (sourceRoot.StartsWith(profileRoot + Path.DirectorySeparatorChar, StringComparison.Ordinal)
            || string.Equals(sourceRoot, profileRoot, StringComparison.Ordinal))
        {
            throw new ArgumentException("Runtime source must be outside the disposable AppContainer profile.", nameof(sourceDirectory));
        }

        Directory.CreateDirectory(targetRoot);
        var pending = new Stack<(string Source, string Target)>();
        pending.Push((sourceRoot, targetRoot));
        while (pending.Count > 0)
        {
            var (source, target) = pending.Pop();
            ValidateRuntimeCopyEntry(source);
            foreach (var file in Directory.EnumerateFiles(source))
            {
                ValidateRuntimeCopyEntry(file);
                File.Copy(file, Path.Combine(target, Path.GetFileName(file)), overwrite: false);
            }

            foreach (var child in Directory.EnumerateDirectories(source))
            {
                ValidateRuntimeCopyEntry(child);
                if (source == sourceRoot
                    && excludedTopLevelDirectoryNames is not null
                    && excludedTopLevelDirectoryNames.Contains(Path.GetFileName(child)))
                {
                    continue;
                }
                var childTarget = Path.Combine(target, Path.GetFileName(child));
                Directory.CreateDirectory(childTarget);
                pending.Push((child, childTarget));
            }
        }
    }

    private static void ValidateRuntimeCopyEntry(string path)
    {
        if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
        {
            throw new ArgumentException($"Runtime trees must not contain symlink, junction, or other reparse-point entries: {path}", nameof(path));
        }
    }


    public void Dispose()
    {
        lock (_lifetimeLock)
        {
            if (_disposed == 2)
            {
                return;
            }

            if (_activeLeases != 0)
            {
                throw new InvalidOperationException("The AppContainer session still has active isolated processes. Dispose those processes before deleting the profile.");
            }

            _disposed = 1;
            lock (ProcessLocalProfileLock)
            {
                using var mutex = AcquireProfileMutex();
                if (!_profileDeleted)
                {
                    Exception? lastFailure = null;
                    for (var attempt = 0; attempt < 30; attempt++)
                    {
                        var hr = NativeMethods.DeleteAppContainerProfile(ProfileName);
                        if (hr >= 0)
                        {
                            _profileDeleted = true;
                            lastFailure = null;
                            break;
                        }

                        lastFailure = Marshal.GetExceptionForHR(hr);
                        Thread.Sleep(200);
                    }

                    if (!_profileDeleted)
                    {
                        throw new InvalidOperationException($"Failed to delete AppContainer profile '{ProfileName}'.", lastFailure);
                    }
                }
            }

            DeleteProfileTree(ProfilePath);
            if (Directory.Exists(ProfilePath))
            {
                throw new IOException($"AppContainer profile directory '{ProfilePath}' still exists after cleanup.");
            }

            FreeCapabilityResources(_capabilitySidHandles, _capabilitiesMemory);
            _packageSidHandle.Dispose();
            _disposed = 2;
        }
    }

    private static void DeleteProfileTree(string root)
    {
        if (!Directory.Exists(root))
        {
            return;
        }

        var pending = new Stack<string>();
        pending.Push(root);
        while (pending.Count > 0)
        {
            var directory = pending.Pop();
            foreach (var file in Directory.EnumerateFiles(directory))
            {
                var attributes = File.GetAttributes(file);
                if ((attributes & FileAttributes.ReparsePoint) != 0)
                {
                    File.Delete(file);
                    continue;
                }

                File.SetAttributes(file, FileAttributes.Normal);
            }

            foreach (var child in Directory.EnumerateDirectories(directory))
            {
                var attributes = File.GetAttributes(child);
                if ((attributes & FileAttributes.ReparsePoint) != 0)
                {
                    Directory.Delete(child, recursive: false);
                    continue;
                }

                File.SetAttributes(child, FileAttributes.Normal);
                pending.Push(child);
            }
        }

        File.SetAttributes(root, FileAttributes.Normal);
        Directory.Delete(root, recursive: true);
    }

    private static string GetProfilePath(string packageSid)
    {
        var hr = NativeMethods.GetAppContainerFolderPath(packageSid, out var pathPointer);
        if (hr < 0)
        {
            Marshal.ThrowExceptionForHR(hr);
        }

        try
        {
            return Marshal.PtrToStringUni(pathPointer)
                ?? throw new InvalidOperationException("GetAppContainerFolderPath returned an empty path.");
        }
        finally
        {
            Marshal.FreeCoTaskMem(pathPointer);
        }
    }

    private static void ValidateProfilePath(string profilePath)
    {
        var localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        var packagesRoot = Path.GetFullPath(Path.Combine(localAppData, "Packages"));
        var fullProfilePath = Path.GetFullPath(profilePath);
        var prefix = packagesRoot.TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
        if (!fullProfilePath.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException($"AppContainer profile path '{fullProfilePath}' is outside the per-user Packages root.");
        }
    }

    private static MutexLease AcquireProfileMutex()
    {
        var mutex = new Mutex(initiallyOwned: false, @"Local\HubIT.OC1.AppContainerProfile");
        if (!mutex.WaitOne(TimeSpan.FromSeconds(120)))
        {
            mutex.Dispose();
            throw new TimeoutException("Timed out waiting for the AppContainer profile operation mutex.");
        }

        return new MutexLease(mutex);
    }

    private static int HResultFromWin32(int error) => unchecked((int)(0x80070000u | (uint)error));

    private sealed class MutexLease : IDisposable
    {
        private readonly Mutex _mutex;

        public MutexLease(Mutex mutex)
        {
            _mutex = mutex;
        }

        public void Dispose()
        {
            _mutex.ReleaseMutex();
            _mutex.Dispose();
        }
    }
}


[Flags]
public enum AppContainerCapabilities
{
    None = 0,
    RegistryRead = 1,
    LpacCom = 2,
    PrivateNetworkClientServer = 4,
}

internal sealed class SafeAppContainerSidHandle : SafeHandle
{
    private readonly bool _useLocalFree;

    internal SafeAppContainerSidHandle(IntPtr handle, bool useLocalFree = false)
        : base(IntPtr.Zero, ownsHandle: true)
    {
        _useLocalFree = useLocalFree;
        SetHandle(handle);
    }

    public override bool IsInvalid => handle == IntPtr.Zero;

    protected override bool ReleaseHandle()
    {
        if (_useLocalFree)
        {
            NativeMethods.LocalFree(handle);
        }
        else
        {
            NativeMethods.FreeSid(handle);
        }

        return true;
    }
}
