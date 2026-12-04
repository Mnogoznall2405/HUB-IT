using System.IO;
using System.Security.AccessControl;
using System.Security.Principal;

namespace Hub.Desktop.OpenCode;

internal sealed class OpenCodeUnboundStorageException()
    : InvalidOperationException("Existing OpenCode data has no verified storage binding.");

/// <summary>
/// Manages the permanent per-user OpenCode data tree under the centrally provisioned HUB-IT root.
/// The Desktop user owns their subtree through the installer-provisioned CREATOR OWNER inheritance,
/// and each disposable AppContainer receives a Modify grant scoped to exactly that subtree.
/// </summary>
public static class OpenCodePersistentStorage
{
    public const string DataRootEnvironmentVariable = "HUB_OPENCODE_DATA_ROOT";
    private const string DefaultRootFolderName = "OpenCode";
    private const string AppContainerSidPrefix = "S-1-15-2-";
    private const string BindingFileName = "storage.binding";

    public static string ResolveDataRoot(bool developmentEnabled)
    {
        if (developmentEnabled
            && Environment.GetEnvironmentVariable(DataRootEnvironmentVariable) is { } overrideRoot
            && !string.IsNullOrWhiteSpace(overrideRoot))
        {
            return Path.GetFullPath(overrideRoot);
        }

        var programData = Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData);
        return Path.Combine(programData, "HUB-IT", DefaultRootFolderName);
    }

    /// <summary>
    /// Creates (or reuses) the caller-owned per-user tree and returns it. The key is stable across
    /// re-logins because session generations change while the HUB user id does not.
    /// </summary>
    public static string PrepareUserRoot(string dataRoot, OpenCodeUserBinding binding)
    {
        ArgumentNullException.ThrowIfNull(binding);
        // Flat layout directly under the root: the installer ACL grants users FILE_ADD_SUBDIRECTORY on
        // the root only, so each user creates and owns their own key directory. An intermediate shared
        // "users" folder would instead be owned by whoever created it first and block everyone else.
        var key = string.Create(
            System.Globalization.CultureInfo.InvariantCulture,
            $"u{binding.HubUserId}.w{SanitizeSegment(binding.WindowsUsername)}");
        var userRoot = Path.Combine(Path.GetFullPath(dataRoot), key);
        ValidateStoragePaths(userRoot);
        Directory.CreateDirectory(Path.Combine(userRoot, "project"));
        Directory.CreateDirectory(Path.Combine(userRoot, "data"));
        return userRoot;
    }

    /// <summary>
    /// Grants exactly one active AppContainer package SID modify access to the user tree and removes
    /// orphaned grants of earlier disposable profiles. Orphaned SIDs are harmless once their profile
    /// is deleted, but unbounded accumulation would make the ACL unreadable over time.
    /// </summary>
    public static void GrantContainerAccess(string userRoot, string packageSidString)
    {
        ValidateStoragePaths(userRoot);
        var directory = new DirectoryInfo(userRoot);
        var acl = directory.GetAccessControl();
        var currentSid = new SecurityIdentifier(packageSidString);
        var orphaned = new List<FileSystemAccessRule>();
        foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, false, typeof(SecurityIdentifier)))
        {
            if (rule.AccessControlType != AccessControlType.Allow)
            {
                continue;
            }

            var sidText = rule.IdentityReference.Value;
            if (sidText.StartsWith(AppContainerSidPrefix, StringComparison.Ordinal)
                && !string.Equals(sidText, packageSidString, StringComparison.Ordinal))
            {
                orphaned.Add(rule);
            }
        }

        foreach (var rule in orphaned)
        {
            acl.RemoveAccessRuleSpecific(rule);
        }

        acl.AddAccessRule(new FileSystemAccessRule(
            currentSid,
            FileSystemRights.Modify,
            InheritanceFlags.ObjectInherit | InheritanceFlags.ContainerInherit,
            PropagationFlags.None,
            AccessControlType.Allow));
        directory.SetAccessControl(acl);
    }

    /// <summary>
    /// Holds an exclusive-write lock file for the lifetime of one active runtime so that a second
    /// Desktop instance cannot attach another broker to the same SQLite/workspace pair. The handle
    /// is released by the OS even when Desktop crashes, so no stale-lock cleanup is required.
    /// </summary>
    public static FileStream AcquireRuntimeLock(string userRoot)
    {
        var lockPath = Path.Combine(userRoot, "runtime.lock");
        try
        {
            return new FileStream(lockPath, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.Read, 1, FileOptions.DeleteOnClose);
        }
        catch (IOException exception)
        {
            throw new InvalidOperationException(
                "Another active HUB Assistant runtime already owns this user's persistent workspace.", exception);
        }
    }

    internal static void VerifyOrInitializeBinding(string userRoot, OpenCodeUserBinding binding)
    {
        ValidateStoragePaths(userRoot);
        using var identity = WindowsIdentity.GetCurrent();
        var sid = identity.User ?? throw new InvalidOperationException("The Windows storage owner is unknown.");
        var expected = FormattableString.Invariant($"v1:{sid.Value}:{binding.HubUserId}");
        var path = Path.Combine(userRoot, BindingFileName);
        var file = new FileInfo(path);
        if (file.Exists)
        {
            var security = file.GetAccessControl(AccessControlSections.Access | AccessControlSections.Owner);
            var rules = security.GetAccessRules(true, true, typeof(SecurityIdentifier));
            if (!sid.Equals(security.GetOwner(typeof(SecurityIdentifier)))
                || !security.AreAccessRulesProtected || rules.Count != 1
                || rules[0] is not FileSystemAccessRule rule || !rule.IdentityReference.Equals(sid)
                || rule.AccessControlType != AccessControlType.Allow
                || file.Length != expected.Length || File.ReadAllText(path) != expected)
            {
                throw new InvalidOperationException("The OpenCode storage binding is not valid.");
            }

            return;
        }

        var databaseDirectory = Path.Combine(userRoot, "data", "opencode");
        if (Directory.Exists(databaseDirectory) && Directory.EnumerateFileSystemEntries(databaseDirectory).Any())
        {
            throw new OpenCodeUnboundStorageException();
        }

        var acl = new FileSecurity();
        acl.SetOwner(sid);
        acl.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
        acl.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.FullControl, AccessControlType.Allow));
        using var fileStream = file.Create(FileMode.CreateNew, FileSystemRights.Write, FileShare.None, 4096, FileOptions.None, acl);
        using var writer = new StreamWriter(fileStream);
        writer.Write(expected);
    }

    private static void ValidateStoragePaths(string userRoot)
    {
        // These checks reject existing redirects; they do not authenticate a tree owned by the Windows user.
        for (var directory = new DirectoryInfo(userRoot); directory is not null; directory = directory.Parent)
        {
            RejectReparsePoint(directory.FullName);
        }

        RejectReparsePoint(Path.Combine(userRoot, "project"));
        RejectReparsePoint(Path.Combine(userRoot, "runtime.lock"));
        RejectReparsePoint(Path.Combine(userRoot, BindingFileName));
        var data = Path.Combine(userRoot, "data");
        RejectReparsePoint(data);
        var databaseDirectory = Path.Combine(data, "opencode");
        RejectReparsePoint(databaseDirectory);
        foreach (var suffix in new[] { "", "-wal", "-shm", "-journal" })
        {
            RejectReparsePoint(Path.Combine(databaseDirectory, "opencode.sqlite" + suffix));
        }
    }

    private static void RejectReparsePoint(string path)
    {
        try
        {
            if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
            {
                throw new InvalidOperationException("OpenCode persistent storage does not allow reparse points.");
            }
        }
        catch (FileNotFoundException) { }
        catch (DirectoryNotFoundException) { }
    }

    private static string SanitizeSegment(string value)
    {
        var chars = value.Trim().Select(static c => char.IsLetterOrDigit(c) || c is '-' or '_' ? c : '_').ToArray();
        var sanitized = new string(chars);
        return sanitized.Length <= 32 ? sanitized : sanitized[..32];
    }
}
