using System.Security.AccessControl;
using System.Security.Principal;

namespace Hub.Assistant.Preflight.Isolation;

// Attribution: this is a reduced diagnostic adaptation of
// desktop/Hub.AgentIsolation/AppContainerDirectorySecurity.cs. It preserves the
// repository's explicit-ACL model (current user/SYSTEM/Administrators full control,
// package SID read+execute for runtime, package SID modify only for workspace) without
// copying the full production verification surface.
internal static class AppContainerDirectorySecurity
{
    internal static void RestrictProfileRoot(string profilePath, string packageSid)
    {
        var currentUser = CurrentUserSid();
        var security = new DirectorySecurity();
        security.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
        AddRuntimeRules(security, packageSid, currentUser, InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit);
        new DirectoryInfo(profilePath).SetAccessControl(security);
    }

    internal static void GrantWorkspaceWrite(string workspacePath, string packageSid)
    {
        var security = new DirectoryInfo(workspacePath).GetAccessControl();
        security.AddAccessRule(new FileSystemAccessRule(
            new SecurityIdentifier(packageSid),
            FileSystemRights.Modify,
            InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
            PropagationFlags.None,
            AccessControlType.Allow));
        new DirectoryInfo(workspacePath).SetAccessControl(security);
    }

    internal static void SealRuntimeTreeReadExecute(string root, string packageSid)
    {
        var currentUser = CurrentUserSid();
        foreach (var directory in Directory.EnumerateDirectories(root, "*", SearchOption.AllDirectories))
        {
            SealDirectory(directory, packageSid, currentUser);
        }

        SealDirectory(root, packageSid, currentUser);
        foreach (var file in Directory.EnumerateFiles(root, "*", SearchOption.AllDirectories))
        {
            var security = new FileSecurity();
            security.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
            AddRuntimeRules(security, packageSid, currentUser, InheritanceFlags.None);
            new FileInfo(file).SetAccessControl(security);
        }
    }

    internal static void ValidateNoReparsePoints(string root)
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
            throw new ArgumentException($"Diagnostic runtime trees must not contain symlink, junction, or other reparse-point entries: {path}", nameof(path));
        }
    }

    private static void SealDirectory(string directory, string packageSid, string currentUserSid)
    {
        var security = new DirectorySecurity();
        security.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
        AddRuntimeRules(security, packageSid, currentUserSid, InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit);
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

    private static string CurrentUserSid()
    {
        return WindowsIdentity.GetCurrent().User?.Value
            ?? throw new InvalidOperationException("The current Windows user SID is unavailable.");
    }
}
