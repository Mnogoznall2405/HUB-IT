using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;

namespace Hub.AgentIsolation;

/// <summary>
/// Additive, reversible read+execute ACL grant of one directory tree to an AppContainer
/// package SID. Unlike the destructive sealing used for copied runtimes, this primitive
/// never removes or weakens existing access — it adds exactly one allow rule per node for
/// the session package and revokes those same rules on dispose. Intended for large shared
/// read-only inputs (OCR models, traineddata) that cannot be copied into the container
/// profile per invocation. Re-ACL of the original tree is not acceptable there: other
/// users and services must retain their access, and orphaned entries must not accumulate
/// across sessions.
/// </summary>
public sealed class AppContainerReadOnlyGrant : IDisposable
{
    private readonly string _root;
    private readonly SecurityIdentifier _packageSid;
    private readonly List<string> _grantedNodes = new();
    private int _disposed;

    private AppContainerReadOnlyGrant(string root, SecurityIdentifier packageSid)
    {
        _root = root;
        _packageSid = packageSid;
    }

    public static AppContainerReadOnlyGrant Grant(AppContainerSession session, string directory)
    {
        ArgumentNullException.ThrowIfNull(session);
        if (!Directory.Exists(directory))
        {
            throw new DirectoryNotFoundException($"Directory does not exist: {directory}");
        }

        var fullPath = Path.GetFullPath(directory).TrimEnd(Path.DirectorySeparatorChar);
        // junctions/reparse points inside the granted tree would silently extend the container's
        // read access beyond the approved directory — reject them exactly like the sealing path does
        AppContainerDirectorySecurity.ValidateNoReparsePoints(fullPath);
        var packageSid = new SecurityIdentifier(session.PackageSid);
        var grant = new AppContainerReadOnlyGrant(fullPath, packageSid);
        var treeLock = AcquireTreeLock(fullPath);
        try
        {
            try
            {
                grant.GrantTree();
                grant.VerifyGranted();
            }
            catch
            {
                grant.RevokeAll();
                throw;
            }
        }
        finally
        {
            treeLock.ReleaseMutex();
            treeLock.Dispose();
        }

        return grant;
    }

    private void GrantTree()
    {
        GrantDirectoryNode(_root);
        foreach (var childDirectory in Directory.EnumerateDirectories(_root, "*", SearchOption.AllDirectories))
        {
            GrantDirectoryNode(childDirectory);
        }

        foreach (var file in Directory.EnumerateFiles(_root, "*", SearchOption.AllDirectories))
        {
            GrantFileNode(file);
        }
    }

    private void GrantDirectoryNode(string path)
    {
        var security = new DirectoryInfo(path).GetAccessControl();
        var rule = new FileSystemAccessRule(
            _packageSid,
            FileSystemRights.ReadAndExecute | FileSystemRights.Traverse,
            InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
            PropagationFlags.None,
            AccessControlType.Allow);
        security.AddAccessRule(rule);
        new DirectoryInfo(path).SetAccessControl(security);
        _grantedNodes.Add(path);
    }

    private void GrantFileNode(string path)
    {
        var security = new FileInfo(path).GetAccessControl();
        var rule = new FileSystemAccessRule(
            _packageSid,
            FileSystemRights.ReadAndExecute | FileSystemRights.Traverse,
            InheritanceFlags.None,
            PropagationFlags.None,
            AccessControlType.Allow);
        security.AddAccessRule(rule);
        new FileInfo(path).SetAccessControl(security);
        _grantedNodes.Add(path);
    }

    private void RevokeAll()
    {
        if (_grantedNodesSnapshot.Count == 0)
            _grantedNodesSnapshot.AddRange(_grantedNodes);
        // reverse order: files and deep nodes first, root last
        for (var i = _grantedNodes.Count - 1; i >= 0; i--)
        {
            try
            {
                var node = _grantedNodes[i];
                if (Directory.Exists(node))
                {
                    var info = new DirectoryInfo(node);
                    var security = info.GetAccessControl();
                    PurgePackageRules(security);
                    info.SetAccessControl(security);
                }
                else if (File.Exists(node))
                {
                    var info = new FileInfo(node);
                    var security = info.GetAccessControl();
                    PurgePackageRules(security);
                    info.SetAccessControl(security);
                }
            }
            catch
            {
                // best effort: a revoked-later ACE is a read-only leftover for a session SID
                // that ceases to exist with the container; it grants nothing to anyone else.
            }
        }

        _grantedNodes.Clear();
    }

    private void PurgePackageRules(FileSystemSecurity security)
    {
        var rules = security.GetAccessRules(includeExplicit: true, includeInherited: false, typeof(SecurityIdentifier));
        var toRemove = new List<FileSystemAccessRule>();
        foreach (FileSystemAccessRule rule in rules)
        {
            if (rule.IdentityReference.Equals(_packageSid) && rule.AccessControlType == AccessControlType.Allow)
            {
                toRemove.Add(rule);
            }
        }

        foreach (var rule in toRemove)
        {
            security.RemoveAccessRuleSpecific(rule);
        }
    }

    private void VerifyGranted()
    {
        // post-grant verification: if the ACL write was lost to a concurrent modification the
        // container would fail closed inside — surface it here instead, before any launch
        var security = new DirectoryInfo(_root).GetAccessControl();
        var rules = security.GetAccessRules(includeExplicit: true, includeInherited: false, typeof(SecurityIdentifier));
        foreach (FileSystemAccessRule rule in rules)
        {
            if (rule.IdentityReference.Equals(_packageSid) && rule.AccessControlType == AccessControlType.Allow)
                return;
        }

        throw new InvalidOperationException("Read-only grant verification failed: the package rule is absent after granting.");
    }

    /// <summary>
    /// Verifies the revocation actually removed the package rules — detectable evidence of
    /// concurrent ACL modification or a failed revoke rather than a silent leftover grant.
    /// Returns true when no package ACEs remain on any granted node.
    /// </summary>
    public bool VerifyRevoked()
    {
        var leftovers = 0;
        foreach (var node in _grantedNodesSnapshot)
        {
            try
            {
                FileSystemSecurity security;
                if (Directory.Exists(node))
                    security = new DirectoryInfo(node).GetAccessControl();
                else if (File.Exists(node))
                    security = new FileInfo(node).GetAccessControl();
                else
                    continue;
                var rules = security.GetAccessRules(includeExplicit: true, includeInherited: false, typeof(SecurityIdentifier));
                foreach (FileSystemAccessRule rule in rules)
                {
                    if (rule.IdentityReference.Equals(_packageSid) && rule.AccessControlType == AccessControlType.Allow)
                        leftovers++;
                }
            }
            catch
            {
                // unreadable node after revoke — conservative: count as leftover evidence
                leftovers++;
            }
        }

        return leftovers == 0;
    }

    private readonly List<string> _grantedNodesSnapshot = new();

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
        {
            return;
        }

        var treeLock = AcquireTreeLock(_root);
        try
        {
            RevokeAll();
        }
        finally
        {
            treeLock.ReleaseMutex();
            treeLock.Dispose();
        }
    }

    // machine-wide (session-scope) serialization of the ACL read-modify-write cycle per
    // canonical tree path: without it, concurrent invocations sharing the same models or
    // tessdata tree overwrite each other's DACLs — lost grants fail closed, lost revokes
    // leave permanent leftover ACEs. same naming pattern as the profile mutex
    private static Mutex AcquireTreeLock(string canonicalPath)
    {
        var hash = Convert.ToHexString(SHA256.HashData(Encoding.ASCII.GetBytes(canonicalPath.ToUpperInvariant())))[..24];
        var mutex = new Mutex(initiallyOwned: false, name: @"Local\HubIT.OC1.AclGrant." + hash);
        mutex.WaitOne();
        return mutex;
    }
}
