using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;

namespace Hub.AgentIsolation;

internal static class AppContainerDirectorySecurity
{
    public static string SealRuntimeReadExecute(AppContainerSession session, string directory)
    {
        ArgumentNullException.ThrowIfNull(session);
        if (!Directory.Exists(directory))
        {
            throw new DirectoryNotFoundException($"Directory does not exist: {directory}");
        }

        var fullPath = Path.GetFullPath(directory).TrimEnd(Path.DirectorySeparatorChar);
        ValidateOutsideProfile(session, fullPath);
        ValidateNoReparsePoints(fullPath);
        var currentUser = WindowsIdentity.GetCurrent().User?.Value
            ?? throw new InvalidOperationException("The current Windows user SID is unavailable.");
        SealDirectoryTree(fullPath, session.PackageSid, currentUser);
        VerifySealedDirectoryTree(fullPath, session.PackageSid);
        return fullPath;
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


    private static void ValidateNoReparsePoints(string root)
    {
        var pending = new Stack<string>();
        ValidateNotReparsePoint(root);
        pending.Push(root);
        while (pending.Count > 0)
        {
            var directory = pending.Pop();
            foreach (var file in Directory.EnumerateFiles(directory))
            {
                ValidateNotReparsePoint(file);
            }

            foreach (var child in Directory.EnumerateDirectories(directory))
            {
                ValidateNotReparsePoint(child);
                pending.Push(child);
            }
        }
    }

    private static void ValidateNotReparsePoint(string path)
    {
        if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
        {
            throw new ArgumentException($"Runtime trees must not contain symlink, junction, or other reparse-point entries: {path}", nameof(path));
        }
    }

    private static void VerifySealedDirectoryTree(string root, string packageSid)
    {
        VerifySealedDirectory(root, packageSid);
        foreach (var directory in Directory.EnumerateDirectories(root, "*", SearchOption.AllDirectories))
        {
            VerifySealedDirectory(directory, packageSid);
        }

        foreach (var file in Directory.EnumerateFiles(root, "*", SearchOption.AllDirectories))
        {
            var security = new FileInfo(file).GetAccessControl();
            VerifySealedSecurity(security, packageSid, file);
        }
    }

    private static void VerifySealedDirectory(string directory, string packageSid)
    {
        var security = new DirectoryInfo(directory).GetAccessControl();
        VerifySealedSecurity(security, packageSid, directory);
    }

    private static void VerifySealedSecurity(FileSystemSecurity security, string packageSid, string path)
    {
        if (!security.AreAccessRulesProtected)
        {
            throw new InvalidOperationException($"The sealed runtime ACL still inherits access rules: {path}");
        }

        const FileSystemRights dangerousRights = FileSystemRights.WriteData
            | FileSystemRights.AppendData
            | FileSystemRights.WriteAttributes
            | FileSystemRights.WriteExtendedAttributes
            | FileSystemRights.DeleteSubdirectoriesAndFiles
            | FileSystemRights.Delete
            | FileSystemRights.ChangePermissions
            | FileSystemRights.TakeOwnership;
        var packageIdentifier = new SecurityIdentifier(packageSid);
        foreach (FileSystemAccessRule rule in security.GetAccessRules(includeExplicit: true, includeInherited: true, typeof(SecurityIdentifier)))
        {
            if (rule.IdentityReference.Equals(packageIdentifier) && (rule.FileSystemRights & dangerousRights) != 0)
            {
                throw new InvalidOperationException($"The sealed runtime grants writable rights to the AppContainer package: {path}");
            }
        }
    }

    private static void SealDirectoryTree(string root, string packageSid, string currentUserSid)
    {
        SealDirectory(root, packageSid, currentUserSid);
        foreach (var childDirectory in Directory.EnumerateDirectories(root, "*", SearchOption.AllDirectories))
        {
            SealDirectory(childDirectory, packageSid, currentUserSid);
        }

        foreach (var file in Directory.EnumerateFiles(root, "*", SearchOption.AllDirectories))
        {
            var security = new FileSecurity();
            security.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
            AddRuntimeRules(security, packageSid, currentUserSid, InheritanceFlags.None);
            new FileInfo(file).SetAccessControl(security);
        }
    }

    private static void SealDirectory(string directory, string packageSid, string currentUserSid)
    {
        var security = new DirectorySecurity();
        security.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
        AddRuntimeRules(
            security,
            packageSid,
            currentUserSid,
            InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit);
        new DirectoryInfo(directory).SetAccessControl(security);
    }

    private static void AddRuntimeRules(FileSystemSecurity security, string packageSid, string currentUserSid, InheritanceFlags inheritance)
    {
        AddRule(security, currentUserSid, FileSystemRights.FullControl, inheritance);
        AddRule(security, "S-1-5-18", FileSystemRights.FullControl, inheritance);
        AddRule(security, "S-1-5-32-544", FileSystemRights.FullControl, inheritance);
        AddRule(security, packageSid, FileSystemRights.ReadAndExecute | FileSystemRights.Traverse, inheritance);
    }

    private static void AddRule(FileSystemSecurity security, string sid, FileSystemRights rights, InheritanceFlags inheritance)
    {
        security.AddAccessRule(new FileSystemAccessRule(
            new SecurityIdentifier(sid),
            rights,
            inheritance,
            PropagationFlags.None,
            AccessControlType.Allow));
    }

    private static void ValidateOutsideProfile(AppContainerSession session, string path)
    {
        var fullPath = Path.GetFullPath(path).TrimEnd(Path.DirectorySeparatorChar);
        var profileRoot = Path.GetFullPath(session.ProfilePath).TrimEnd(Path.DirectorySeparatorChar);
        var prefix = profileRoot + Path.DirectorySeparatorChar;
        if (string.Equals(fullPath, profileRoot, StringComparison.OrdinalIgnoreCase)
            || fullPath.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
        {
            throw new ArgumentException("The read-only runtime tree must be outside the writable AppContainer profile.", nameof(path));
        }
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

