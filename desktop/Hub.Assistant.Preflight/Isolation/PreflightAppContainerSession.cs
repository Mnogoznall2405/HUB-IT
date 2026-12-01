using System.Runtime.InteropServices;
using System.Security.Principal;

namespace Hub.Assistant.Preflight.Isolation;

internal sealed record AppContainerCleanupResult(
    bool ProfileDeleteSucceeded,
    bool FolderRemoved,
    int? LastDeleteHResult,
    string? Error)
{
    public bool NoResidue => ProfileDeleteSucceeded && FolderRemoved;
}

// Attribution: profile lifetime and cleanup semantics are a reduced diagnostic adaptation
// of desktop/Hub.AgentIsolation/AppContainerSession.cs. This implementation intentionally
// supports only a zero-capability standard AppContainer, report-oriented cleanup evidence,
// and no runtime feature parity with the production session type.
internal sealed class PreflightAppContainerSession : IDisposable
{
    private const int ErrorAlreadyExists = 183;
    private readonly SafeAppContainerSidHandle _packageSidHandle;
    private AppContainerCleanupResult? _cleanupResult;

    private PreflightAppContainerSession(
        string profileName,
        SafeAppContainerSidHandle packageSidHandle,
        string packageSid,
        string derivedPackageSid,
        string profilePath)
    {
        ProfileName = profileName;
        _packageSidHandle = packageSidHandle;
        PackageSid = packageSid;
        DerivedPackageSid = derivedPackageSid;
        ProfilePath = profilePath;
        PackageRootPath = Path.GetDirectoryName(profilePath.TrimEnd(Path.DirectorySeparatorChar)) ?? profilePath;
        WorkspacePath = Path.Combine(profilePath, "workspace");
        TempPath = Path.Combine(WorkspacePath, "Temp");
    }

    internal string ProfileName { get; }

    internal string PackageSid { get; }

    internal string DerivedPackageSid { get; }

    internal string ProfilePath { get; }

    internal string PackageRootPath { get; }

    internal string WorkspacePath { get; }

    internal string TempPath { get; }

    internal IntPtr PackageSidPointer => _packageSidHandle.DangerousGetHandle();

    internal static PreflightAppContainerSession Create()
    {
        if (!OperatingSystem.IsWindows())
        {
            throw new PlatformNotSupportedException("AppContainer preflight is supported only on Windows.");
        }

        var profileName = "HUBIT.Preflight." + Guid.NewGuid().ToString("N");
        SafeAppContainerSidHandle? sidHandle = null;
        string? profilePath = null;
        try
        {
            var hr = NativeMethods.CreateAppContainerProfile(
                profileName,
                "HUB-IT preflight diagnostic",
                "Short-lived HUB-IT preflight AppContainer probe profile",
                IntPtr.Zero,
                0,
                out var rawSid);
            if (hr == HResultFromWin32(ErrorAlreadyExists))
            {
                hr = NativeMethods.DeriveAppContainerSidFromAppContainerName(profileName, out rawSid);
            }

            if (hr < 0)
            {
                throw new HResultException(hr, "CreateAppContainerProfile");
            }

            if (rawSid == IntPtr.Zero)
            {
                throw new InvalidOperationException("CreateAppContainerProfile succeeded but returned a null package SID pointer.");
            }

            sidHandle = new SafeAppContainerSidHandle(rawSid);
            var packageSid = new SecurityIdentifier(sidHandle.DangerousGetHandle()).Value;
            var derivedPackageSid = DeriveSid(profileName);
            profilePath = GetProfilePath(packageSid);
            ValidateProfilePath(profilePath);
            Directory.CreateDirectory(profilePath);
            AppContainerDirectorySecurity.RestrictProfileRoot(profilePath, packageSid);
            var workspace = Path.Combine(profilePath, "workspace");
            var temp = Path.Combine(workspace, "Temp");
            Directory.CreateDirectory(temp);
            AppContainerDirectorySecurity.GrantWorkspaceWrite(workspace, packageSid);
            var session = new PreflightAppContainerSession(profileName, sidHandle, packageSid, derivedPackageSid, profilePath);
            sidHandle = null;
            return session;
        }
        catch
        {
            sidHandle?.Dispose();
            TryDeleteProfileAfterCreateFailure(profileName, profilePath);
            throw;
        }
    }

    internal IReadOnlyDictionary<string, string?> CreateBaseEnvironment()
    {
        return new Dictionary<string, string?>
        {
            ["SystemRoot"] = Environment.GetEnvironmentVariable("SystemRoot"),
            ["SystemDrive"] = Environment.GetEnvironmentVariable("SystemDrive"),
            ["LOCALAPPDATA"] = WorkspacePath,
            ["APPDATA"] = WorkspacePath,
            ["USERPROFILE"] = WorkspacePath,
            ["TEMP"] = TempPath,
            ["TMP"] = TempPath,
            ["DOTNET_CLI_TELEMETRY_OPTOUT"] = "1",
            ["DOTNET_NOLOGO"] = "1",
        };
    }

    internal AppContainerCleanupResult Cleanup()
    {
        if (_cleanupResult is not null)
        {
            return _cleanupResult;
        }

        var deleteSucceeded = false;
        int? lastHResult = null;
        string? error = null;
        for (var attempt = 0; attempt < 10 && !deleteSucceeded; attempt++)
        {
            var hr = NativeMethods.DeleteAppContainerProfile(ProfileName);
            lastHResult = hr;
            if (hr >= 0)
            {
                deleteSucceeded = true;
                break;
            }

            error = Marshal.GetExceptionForHR(hr)?.Message ?? "Unknown AppContainer profile deletion error.";
            Thread.Sleep(100);
        }

        string? treeError = null;
        try
        {
            DeleteProfileTree(ProfilePath);
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or System.Security.SecurityException)
        {
            treeError = exception.Message;
        }

        if (!string.Equals(PackageRootPath, ProfilePath, StringComparison.OrdinalIgnoreCase)
            && Directory.Exists(PackageRootPath)
            && !Directory.EnumerateFileSystemEntries(PackageRootPath).Any())
        {
            try
            {
                Directory.Delete(PackageRootPath, recursive: false);
            }
            catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or System.Security.SecurityException)
            {
                treeError ??= "The empty AppContainer package root could not be removed: " + exception.Message;
            }
        }

        var folderRemoved = !Directory.Exists(ProfilePath) && !Directory.Exists(PackageRootPath);
        if (!folderRemoved && treeError is null)
        {
            treeError = "The AppContainer profile folder or package root still exists after deletion.";
        }

        _cleanupResult = new AppContainerCleanupResult(
            deleteSucceeded,
            folderRemoved,
            deleteSucceeded ? null : lastHResult,
            deleteSucceeded ? treeError : error ?? treeError);
        _packageSidHandle.Dispose();
        return _cleanupResult;
    }

    public void Dispose()
    {
        _ = Cleanup();
    }

    private static string DeriveSid(string profileName)
    {
        var hr = NativeMethods.DeriveAppContainerSidFromAppContainerName(profileName, out var rawSid);
        if (hr < 0)
        {
            throw new HResultException(hr, "DeriveAppContainerSidFromAppContainerName");
        }

        if (rawSid == IntPtr.Zero)
        {
            throw new InvalidOperationException("DeriveAppContainerSidFromAppContainerName returned a null SID pointer.");
        }

        using var handle = new SafeAppContainerSidHandle(rawSid);
        return new SecurityIdentifier(handle.DangerousGetHandle()).Value;
    }

    private static string GetProfilePath(string packageSid)
    {
        var hr = NativeMethods.GetAppContainerFolderPath(packageSid, out var pathPointer);
        if (hr < 0)
        {
            throw new HResultException(hr, "GetAppContainerFolderPath");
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

    private static void TryDeleteProfileAfterCreateFailure(string profileName, string? profilePath)
    {
        try
        {
            _ = NativeMethods.DeleteAppContainerProfile(profileName);
        }
        catch
        {
        }

        if (!string.IsNullOrWhiteSpace(profilePath))
        {
            try
            {
                DeleteProfileTree(profilePath);
            }
            catch
            {
            }
        }
    }

    private static int HResultFromWin32(int win32Error)
    {
        return unchecked((int)(0x80070000u | (uint)win32Error));
    }
}
