using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;

namespace Hub.AgentIsolation;

internal static class AppContainerDirectorySecurity
{
    public static void GrantRuntimeReadExecute(AppContainerSession session, string directory)
    {
        GrantDirectoryAccess(
            session,
            directory,
            FileSystemRights.ReadAndExecute | FileSystemRights.Traverse);
    }

    public static void GrantWorkspaceWrite(AppContainerSession session, string directory)
    {
        ValidateInsideProfile(session, directory);
        GrantDirectoryAccess(
            session,
            directory,
            FileSystemRights.Modify);
    }


    public static void SetLowIntegrityLabel(AppContainerSession session, string path)
    {
        if (!NativeMethods.ConvertStringSecurityDescriptorToSecurityDescriptorW(
                "S:(ML;OICI;NW;;;LW)",
                1,
                out var securityDescriptor,
                out _))
        {
            throw new Win32Exception(Marshal.GetLastWin32Error(), "Failed to convert the low-integrity SDDL.");
        }

        try
        {
            if (!NativeMethods.GetSecurityDescriptorSacl(securityDescriptor, out var present, out var sacl, out _) || !present)
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "The low-integrity security descriptor did not contain a SACL.");
            }

            var result = NativeMethods.SetNamedSecurityInfoW(
                path,
                1,
                0x00000010,
                IntPtr.Zero,
                IntPtr.Zero,
                IntPtr.Zero,
                sacl);
            if (result != 0)
            {
                throw new Win32Exception((int)result, "Failed to set the low-integrity label.");
            }
        }
        finally
        {
            NativeMethods.LocalFree(securityDescriptor);
        }
    }

    private static void GrantDirectoryAccess(AppContainerSession session, string directory, FileSystemRights rights)
    {
        ArgumentNullException.ThrowIfNull(session);
        if (!Directory.Exists(directory))
        {
            throw new DirectoryNotFoundException($"Directory does not exist: {directory}");
        }

        var fullPath = Path.GetFullPath(directory).TrimEnd(Path.DirectorySeparatorChar);
        var directoryInfo = new DirectoryInfo(fullPath);
        var security = directoryInfo.GetAccessControl();
        foreach (var sid in new[] { session.PackageSid })
        {
            var rule = new FileSystemAccessRule(
                new SecurityIdentifier(sid),
                rights,
                InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                PropagationFlags.None,
                AccessControlType.Allow);
            security.AddAccessRule(rule);
        }

        directoryInfo.SetAccessControl(security);
    }

    private static void ValidateInsideProfile(AppContainerSession session, string path)
    {
        var fullPath = Path.GetFullPath(path).TrimEnd(Path.DirectorySeparatorChar);
        var profileRoot = Path.GetFullPath(session.ProfilePath).TrimEnd(Path.DirectorySeparatorChar);
        var prefix = profileRoot + Path.DirectorySeparatorChar;
        if (!string.Equals(fullPath, profileRoot, StringComparison.OrdinalIgnoreCase)
            && !fullPath.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
        {
            throw new ArgumentException("Access can be changed only inside the session AppContainer profile.", nameof(path));
        }
    }
}
