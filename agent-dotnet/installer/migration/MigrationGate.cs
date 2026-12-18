using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Xml;

internal static partial class MigrationGate
{
    private const string CanonicalTaskName = "HUB-IT Agent";
    private const string PilotTaskName = "HUB-IT Agent (C#)";
    private const string LegacyTaskName = "IT-Invent Agent";

    [STAThread]
    private static int Main(string[] args)
    {
        try
        {
#if LEGACY_PYTHON
            if (args != null && args.Length == 2 && args[0] == "legacy-check")
                return CheckMigration() && CheckLegacyPython(args[1]) ? 0 : 2;
#endif
            if (args == null || args.Length != 1)
            {
                return 2;
            }

            bool ok;
            if (args[0] == "check")
            {
                ok = CheckMigration() && ValidatePythonSource();
            }
            else if (args[0] == "upgrade-check")
            {
                ok = CheckMigration() && ValidateUpgradeSource();
            }
            else if (args[0] == "remove-check")
            {
                ok = CheckRemoval();
            }
            else if (args[0] == "resume")
            {
                ok = ResumeAgent();
            }
            else
            {
                return 2;
            }

            return ok ? 0 : 2;
        }
        catch (Exception)
        {
            return 2;
        }
    }

    private static bool CheckMigration()
    {
        var paths = AgentPaths.Create();
        return ValidateFixedPaths(paths)
               && ValidateCanonicalExecutablePresent(paths)
               && ValidateEnvironmentOverridesAbsent()
               && ValidateCanonicalEnvFile(paths)
               && ValidateTrustedDataStorage(paths)
               && !ExistsWithoutLinks(paths.PendingUpdateMarker)
               && ValidateTasks(false)
               && ValidateNoAgentProcess(paths)
               && ValidatePilotHasNoWork(paths);
    }

    private static bool CheckRemoval()
    {
        var paths = AgentPaths.Create();
        return ValidateFixedPaths(paths)
               && ValidateCanonicalExecutablePresent(paths)
               && ValidateEnvironmentOverridesAbsent()
               && ValidateCanonicalEnvFile(paths)
               && ValidateTrustedDataStorage(paths)
               && ValidateRemovalTaskState()
               && ValidateNoAgentProcess(paths)
               && ValidateNoPendingScanWork(paths)
               && !ExistsWithoutLinks(paths.PendingUpdateMarker);
    }

    private static bool ValidatePythonSource()
    {
        var installed = FileVersionInfo.GetVersionInfo(AgentPaths.Create().CanonicalExe);
        return IsPythonSource(installed.ProductVersion, installed.FileVersion);
    }

    internal static bool IsPythonSource(string product, string file)
    {
        return product == "1.4.26" && file == "1.4.26.0";
    }

    private static bool ValidateUpgradeSource()
    {
        var paths = AgentPaths.Create();
        if (!ValidateTasks(true) || !ValidatePilotInstallAbsent(paths) || !ValidateTrustedProgramCache(paths))
        {
            return false;
        }

        var installed = FileVersionInfo.GetVersionInfo(paths.CanonicalExe);
        return IsSupportedUpgradeVersion(installed.ProductVersion, installed.FileVersion, Assembly.GetExecutingAssembly().GetName().Version);
    }

    internal static bool IsSupportedUpgradeVersion(string product, string file, Version release)
    {
        Version installed;
        if (string.IsNullOrEmpty(product) || !Version.TryParse(product, out installed)
            || installed.Build < 0 || installed.Revision >= 0
            || !string.Equals(installed.ToString(3), product, StringComparison.Ordinal)
            || !string.Equals(file, product + ".0", StringComparison.Ordinal)
            || release == null || release.Build < 0)
        {
            return false;
        }

        var target = new Version(release.Major, release.Minor, release.Build);
        return installed >= new Version(1, 4, 28) && installed < target;
    }

    private static bool ResumeAgent()
    {
        var paths = AgentPaths.Create();
        if (!ValidateFixedPaths(paths)
            || !ValidateEnvironmentOverridesAbsent()
            || !ValidateCanonicalEnvFile(paths)
            || !ValidateTrustedDataStorage(paths)
            || !ValidateTasks(true)
            || !ValidatePilotInstallAbsent(paths)
            || !ValidateNoAgentProcess(paths)
            || !ValidateInstalledFiles(paths)
            || !ValidateTrustedProgramCache(paths))
        {
            return false;
        }

        try
        {
            dynamic service = Activator.CreateInstance(Type.GetTypeFromProgID("Schedule.Service", true));
            service.Connect();
            dynamic task = service.GetFolder(@"\").GetTask(CanonicalTaskName);
            if (task == null)
            {
                return false;
            }

            var snapshot = new TaskSnapshot
            {
                Enabled = Convert.ToBoolean(task.Enabled),
                State = Convert.ToInt32(task.State),
                Xml = Convert.ToString(task.Xml),
            };
            if (!ValidateCanonicalTask(snapshot))
            {
                return false;
            }

            task.Run(null);
            return true;
        }
        catch (Exception)
        {
            return false;
        }
    }

    private static bool ValidateTasks(bool requireNoPilot)
    {
        TaskSnapshot canonical;
        TaskSnapshot pilot;
        bool legacyPresent;
        if (!ReadTasks(out canonical, out pilot, out legacyPresent))
        {
            return false;
        }

        if (legacyPresent || canonical == null || !ValidateCanonicalTask(canonical))
        {
            return false;
        }

        if (requireNoPilot)
        {
            return pilot == null;
        }

        return pilot == null || (!pilot.Enabled && pilot.State != 4);
    }

    private static bool ValidatePilotInstallAbsent(AgentPaths paths)
    {
        return !ExistsWithoutLinks(paths.PilotExe);
    }

    private static bool ValidateRemovalTaskState()
    {
        TaskSnapshot canonical;
        TaskSnapshot pilot;
        bool legacyPresent;
        if (!ReadTasks(out canonical, out pilot, out legacyPresent))
        {
            return false;
        }

        return canonical == null || !canonical.Enabled;
    }

    private static bool ReadTasks(out TaskSnapshot canonical, out TaskSnapshot pilot, out bool legacyPresent)
    {
        canonical = null;
        pilot = null;
        legacyPresent = false;
        try
        {
            dynamic service = Activator.CreateInstance(Type.GetTypeFromProgID("Schedule.Service", true));
            service.Connect();
            var tasks = (IEnumerable)service.GetFolder(@"\").GetTasks(1);
            foreach (object item in tasks)
            {
                dynamic task = item;
                string name = Convert.ToString(task.Name);
#if LEGACY_PYTHON
                if (IsLegacyProbeTaskName(name))
                {
                    return false;
                }
#endif
                bool isCanonical = string.Equals(name, CanonicalTaskName, StringComparison.OrdinalIgnoreCase);
                bool isPilot = string.Equals(name, PilotTaskName, StringComparison.OrdinalIgnoreCase);
                bool isLegacy = string.Equals(name, LegacyTaskName, StringComparison.OrdinalIgnoreCase);
                if (!isCanonical && !isPilot && !isLegacy)
                {
                    continue;
                }

                if (isLegacy)
                {
                    legacyPresent = true;
                    continue;
                }

                var snapshot = new TaskSnapshot
                {
                    Enabled = Convert.ToBoolean(task.Enabled),
                    State = Convert.ToInt32(task.State),
                    Xml = Convert.ToString(task.Xml),
                };
                if (isCanonical)
                {
                    canonical = snapshot;
                }
                else
                {
                    pilot = snapshot;
                }
            }

            return true;
        }
        catch (Exception)
        {
            return false;
        }
    }

    private static bool ValidateCanonicalTask(TaskSnapshot task)
    {
        if (!task.Enabled || task.State != 3)
        {
            return false;
        }

        var paths = AgentPaths.Create();
        return MatchesCanonicalTask(task.Xml, paths.CanonicalExe, paths.CanonicalDirectory);
    }

    internal static bool MatchesCanonicalTask(string xml, string executable, string directory)
    {
        try
        {
            string expectedExecutable;
            string expectedDirectory;
            if (string.IsNullOrWhiteSpace(xml)
                || !TryNormalizeFullLocalPath(executable, out expectedExecutable)
                || !TryNormalizeFullLocalPath(directory, out expectedDirectory))
            {
                return false;
            }

            var document = new XmlDocument { XmlResolver = null };
            document.LoadXml(xml);

            var principals = document.SelectNodes("/*[local-name()='Task']/*[local-name()='Principals']/*");
            if (principals == null || principals.Count != 1 || principals[0].LocalName != "Principal")
            {
                return false;
            }

            var userId = Value(principals[0], "./*[local-name()='UserId']");
            if (!string.Equals(userId, "SYSTEM", StringComparison.OrdinalIgnoreCase)
                && !string.Equals(userId, "S-1-5-18", StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }

            var triggers = document.SelectNodes("/*[local-name()='Task']/*[local-name()='Triggers']/*");
            if (triggers == null || triggers.Count != 1 || triggers[0].LocalName != "BootTrigger")
            {
                return false;
            }

            var enabled = triggers[0].SelectSingleNode("./*[local-name()='Enabled']");
            if (enabled != null && !XmlConvert.ToBoolean(enabled.InnerText.Trim()))
            {
                return false;
            }

            var interval = Value(triggers[0], "./*[local-name()='Repetition']/*[local-name()='Interval']");
            if (!string.Equals(interval, "PT1H", StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }

            var actions = document.SelectNodes("/*[local-name()='Task']/*[local-name()='Actions']/*");
            if (actions == null || actions.Count != 1 || actions[0].LocalName != "Exec")
            {
                return false;
            }

            var command = Value(actions[0], "./*[local-name()='Command']");
            var arguments = Value(actions[0], "./*[local-name()='Arguments']");
            var workingDirectory = Value(actions[0], "./*[local-name()='WorkingDirectory']");
            string actualExecutable;
            string actualDirectory;
            return arguments.Length == 0
                   && TryNormalizeFullLocalPath(command, out actualExecutable)
                   && TryNormalizeFullLocalPath(workingDirectory, out actualDirectory)
                   && string.Equals(actualExecutable, expectedExecutable, StringComparison.OrdinalIgnoreCase)
                   && string.Equals(actualDirectory, expectedDirectory, StringComparison.OrdinalIgnoreCase);
        }
        catch (Exception)
        {
            return false;
        }
    }

    private static string Value(XmlNode node, string xpath)
    {
        var selected = node.SelectSingleNode(xpath);
        return selected == null ? string.Empty : (selected.InnerText ?? string.Empty).Trim();
    }

    private static bool ValidateFixedPaths(AgentPaths paths)
    {
        return IsSafeLocalPath(paths.CanonicalDirectory)
               && IsSafeLocalPath(paths.CanonicalExe)
               && IsSafeLocalPath(paths.PatternsFile)
               && IsSafeLocalPath(paths.DataRoot)
               && IsSafeLocalPath(paths.CanonicalEnvFile)
               && IsSafeLocalPath(paths.AgentUpgradeDirectory)
               && IsSafeLocalPath(paths.AgentUpgradePackageDirectory);
    }

    private static bool ValidateCanonicalExecutablePresent(AgentPaths paths)
    {
        if (!ExistsWithoutLinks(paths.CanonicalExe))
        {
            return false;
        }

        return (File.GetAttributes(paths.CanonicalExe) & FileAttributes.Directory) == 0;
    }

    private static bool ValidateEnvironmentOverridesAbsent()
    {
        string[] names = { "ITINV_AGENT_DATA_ROOT", "ITINV_AGENT_ENV_FILE", "SCAN_AGENT_ENV_FILE" };
        foreach (var name in names)
        {
            if (!string.IsNullOrEmpty(Environment.GetEnvironmentVariable(name))
                || !string.IsNullOrEmpty(Environment.GetEnvironmentVariable(name, EnvironmentVariableTarget.User))
                || !string.IsNullOrEmpty(Environment.GetEnvironmentVariable(name, EnvironmentVariableTarget.Machine)))
            {
                return false;
            }
        }

        return true;
    }

    private static bool ValidateCanonicalEnvFile(AgentPaths paths)
    {
        if (!ExistsWithoutLinks(paths.CanonicalEnvFile))
        {
            return false;
        }

        var attributes = File.GetAttributes(paths.CanonicalEnvFile);
        if ((attributes & FileAttributes.Directory) != 0)
        {
            return false;
        }

        return new FileInfo(paths.CanonicalEnvFile).Length > 0;
    }

    private static bool ValidateTrustedDataStorage(AgentPaths paths)
    {
        return ValidateTrustedDirectoryNode(paths.AgentUpgradePackageDirectory, true)
               && ValidateTrustedDirectoryNode(paths.AgentUpgradeDirectory, true)
               && ValidateTrustedDirectoryNode(paths.DataRoot, false)
               && ValidateTrustedAncestors(Path.GetDirectoryName(paths.DataRoot.TrimEnd(Path.DirectorySeparatorChar)));
    }

    private static bool ValidateTrustedProgramCache(AgentPaths paths)
    {
        return ValidateTrustedDirectoryNode(paths.PackageCacheDirectory, true)
               && ValidateTrustedDirectoryNode(paths.CanonicalDirectory, true)
               && ValidateTrustedAncestors(Path.GetDirectoryName(paths.CanonicalDirectory.TrimEnd(Path.DirectorySeparatorChar)));
    }

    private static bool ValidateTrustedAncestors(string firstAncestor)
    {
        var current = firstAncestor;
        while (!string.IsNullOrEmpty(current))
        {
            var parent = Path.GetDirectoryName(current);
            if (!ValidateTrustedDirectoryNode(current, false))
            {
                return false;
            }

            if (string.IsNullOrEmpty(parent) || string.Equals(parent, current, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }

            current = parent;
        }

        return false;
    }

    private static bool ValidateTrustedDirectoryNode(string path, bool isTarget)
    {
        if (!ExistsWithoutLinks(path))
        {
            return false;
        }

        var attributes = File.GetAttributes(path);
        if ((attributes & FileAttributes.Directory) == 0)
        {
            return false;
        }

        return HasTrustedOwnerAndAcl(new DirectoryInfo(path).GetAccessControl(), isTarget);
    }

    internal static bool HasTrustedOwnerAndAcl(FileSystemSecurity security, bool isTarget)
    {
        var trustedSids = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "S-1-5-18",
            "S-1-5-32-544",
            "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464",
        };
        var owner = security.GetOwner(typeof(SecurityIdentifier)) as SecurityIdentifier;
        if (owner == null || !trustedSids.Contains(owner.Value))
        {
            return false;
        }

        FileSystemRights targetWriteBits =
            FileSystemRights.WriteData
            | FileSystemRights.AppendData
            | FileSystemRights.CreateFiles
            | FileSystemRights.CreateDirectories
            | FileSystemRights.WriteAttributes
            | FileSystemRights.WriteExtendedAttributes
            | FileSystemRights.Delete
            | FileSystemRights.DeleteSubdirectoriesAndFiles
            | FileSystemRights.ChangePermissions
            | FileSystemRights.TakeOwnership;
        FileSystemRights ancestorReplaceBits =
            FileSystemRights.Delete
            | FileSystemRights.DeleteSubdirectoriesAndFiles
            | FileSystemRights.ChangePermissions
            | FileSystemRights.TakeOwnership;
        const int genericAll = 0x10000000;
        const int genericWrite = 0x40000000;
        var dangerousBits = isTarget ? targetWriteBits : ancestorReplaceBits;
        foreach (FileSystemAccessRule rule in security.GetAccessRules(true, true, typeof(SecurityIdentifier)))
        {
            if (rule.AccessControlType != AccessControlType.Allow)
            {
                continue;
            }

            // An inherit-only ACE applies to descendants, which are checked separately.
            // Keep target checks strict because newly created files can inherit it.
            if (!isTarget && (rule.PropagationFlags & System.Security.AccessControl.PropagationFlags.InheritOnly) != 0)
            {
                continue;
            }

            var rawRights = (int)rule.FileSystemRights;
            var hasDangerousAccess = (rule.FileSystemRights & dangerousBits) != 0
                                     || (rawRights & genericAll) != 0
                                     || (isTarget && (rawRights & genericWrite) != 0);
            if (!hasDangerousAccess)
            {
                continue;
            }

            if (!trustedSids.Contains(rule.IdentityReference.Value)
                && rule.IdentityReference.Value != "S-1-3-0")
            {
                return false;
            }
        }

        return true;
    }

    internal static bool IsAgentProcessName(string name)
    {
        return string.Equals(name, "ITInventAgent", StringComparison.OrdinalIgnoreCase)
            || string.Equals(name, "ITInventScanAgent", StringComparison.OrdinalIgnoreCase)
            || string.Equals(name, "ITInventPdfWorker", StringComparison.OrdinalIgnoreCase)
            || string.Equals(name, "Hub.UpdateWorker", StringComparison.OrdinalIgnoreCase)
#if LEGACY_PYTHON
            || string.Equals(name, "ITInventAgentMsiHelper", StringComparison.OrdinalIgnoreCase)
            || string.Equals(name, "ITInventBrowserProbe", StringComparison.OrdinalIgnoreCase)
            || string.Equals(name, "ITInventMaxProbe", StringComparison.OrdinalIgnoreCase)
            || string.Equals(name, "ITInventTelegramProbe", StringComparison.OrdinalIgnoreCase)
            || string.Equals(name, "ITInventOutlookProbe", StringComparison.OrdinalIgnoreCase)
#endif
            ;
    }

    internal static bool IsInstalledProcess(string file, string canonical, string pilot, string upgrade)
    {
        var directory = Path.GetDirectoryName(NormalizePath(file));
        return string.Equals(directory, canonical, StringComparison.OrdinalIgnoreCase)
            || string.Equals(directory, pilot, StringComparison.OrdinalIgnoreCase)
            || string.Equals(directory, upgrade, StringComparison.OrdinalIgnoreCase);
    }

    private static bool ValidateNoAgentProcess(AgentPaths paths)
    {
        try
        {
            foreach (var process in Process.GetProcesses())
            {
                using (process)
                {
                    string processName;
                    try
                    {
                        processName = process.ProcessName;
                    }
                    catch (Exception)
                    {
                        continue;
                    }

                    if (!IsAgentProcessName(processName))
                    {
                        continue;
                    }

                    string file;
                    try
                    {
                        file = process.MainModule.FileName;
                    }
                    catch (Exception)
                    {
                        return false;
                    }

                    if (IsInstalledProcess(file, paths.CanonicalDirectory, Path.GetDirectoryName(paths.PilotExe), paths.AgentUpgradeDirectory))
                    {
                        return false;
                    }
                }
            }

            return true;
        }
        catch (Exception)
        {
            return false;
        }
    }

    private static bool ValidatePilotHasNoWork(AgentPaths paths)
    {
        string[] directories =
        {
            Path.Combine(paths.PilotDataRoot, "ScanAgent", "outbox", "pending"),
            Path.Combine(paths.PilotDataRoot, "ScanAgent", "outbox", "dead_letter"),
            Path.Combine(paths.PilotDataRoot, "Agent", "Spool", "inventory", "pending"),
            Path.Combine(paths.PilotDataRoot, "Agent", "Spool", "inventory", "dead_letter"),
        };
        foreach (var directory in directories)
        {
            if (HasEntries(directory))
            {
                return false;
            }
        }

        var taskResults = Path.Combine(paths.PilotDataRoot, "ScanAgent", "outbox", "task_results");
        if (HasEntries(taskResults, true))
        {
            return false;
        }

        return !ExistsWithoutLinks(Path.Combine(paths.PilotDataRoot, "AgentUpgrade", "pending_update.json"));
    }

    private static bool ValidateNoPendingScanWork(AgentPaths paths)
    {
        if (HasEntries(Path.Combine(paths.DataRoot, "ScanAgent", "outbox", "pending"))
            || HasEntries(Path.Combine(paths.DataRoot, "ScanAgent", "outbox", "dead_letter"))
            || HasEntries(Path.Combine(paths.DataRoot, "ScanAgent", "outbox", "task_results"), true))
        {
            return false;
        }

        return !ExistsWithoutLinks(paths.PendingUpdateMarker);
    }

    private static bool HasEntries(string path, bool allowLock = false)
    {
        if (!ExistsWithoutLinks(path))
        {
            return false;
        }

        var attributes = File.GetAttributes(path);
        if ((attributes & FileAttributes.Directory) == 0)
        {
            throw new IOException("queue path is not a directory");
        }

        foreach (var entry in Directory.EnumerateFileSystemEntries(path))
        {
            var name = Path.GetFileName(entry);
            if (allowLock && string.Equals(name, "delivery.lock", StringComparison.OrdinalIgnoreCase))
            {
                var entryAttributes = File.GetAttributes(entry);
                if ((entryAttributes & FileAttributes.ReparsePoint) != 0
                    || (entryAttributes & FileAttributes.Directory) != 0)
                {
                    throw new IOException("delivery lock is not a regular file");
                }

                continue;
            }

            return true;
        }

        return false;
    }

    private static bool ExistsWithoutLinks(string path)
    {
        string fullPath;
        if (!TryNormalizeFullLocalPath(path, out fullPath))
        {
            throw new IOException("unsafe local path");
        }

        var root = Path.GetPathRoot(fullPath);
        if (string.IsNullOrEmpty(root))
        {
            throw new IOException("path root is missing");
        }

        FileAttributes rootAttributes;
        if (!TryGetExistingAttributes(root, out rootAttributes))
        {
            return false;
        }

        if ((rootAttributes & FileAttributes.ReparsePoint) != 0
            || (rootAttributes & FileAttributes.Directory) == 0)
        {
            throw new IOException("unsafe path root");
        }

        var relative = fullPath.Substring(root.Length);
        var parts = relative.Split(new[] { Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar }, StringSplitOptions.RemoveEmptyEntries);
        var current = root;
        for (var index = 0; index < parts.Length; index++)
        {
            current = Path.Combine(current, parts[index]);
            FileAttributes attributes;
            if (!TryGetExistingAttributes(current, out attributes))
            {
                return false;
            }

            if ((attributes & FileAttributes.ReparsePoint) != 0)
            {
                throw new IOException("reparse path");
            }

            var isTarget = index == parts.Length - 1;
            if (!isTarget && (attributes & FileAttributes.Directory) == 0)
            {
                throw new IOException("intermediate path is not a directory");
            }
        }

        return true;
    }

    private static bool TryGetExistingAttributes(string path, out FileAttributes attributes)
    {
        try
        {
            attributes = File.GetAttributes(path);
            return true;
        }
        catch (FileNotFoundException)
        {
            attributes = 0;
            return false;
        }
        catch (DirectoryNotFoundException)
        {
            attributes = 0;
            return false;
        }
    }

    private static bool ValidateInstalledFiles(AgentPaths paths)
    {
        if (!ExistsWithoutLinks(paths.CanonicalExe) || !ExistsWithoutLinks(paths.PatternsFile))
        {
            return false;
        }

        var exeAttributes = File.GetAttributes(paths.CanonicalExe);
        var patternAttributes = File.GetAttributes(paths.PatternsFile);
        if ((exeAttributes & FileAttributes.Directory) != 0
            || (patternAttributes & FileAttributes.Directory) != 0)
        {
            return false;
        }

        var patterns = new FileInfo(paths.PatternsFile);
        if (patterns.Length <= 0)
        {
            return false;
        }

        var expectedAssembly = Assembly.GetExecutingAssembly().GetName().Version;
        var expectedProduct = expectedAssembly.Major + "." + expectedAssembly.Minor + "." + expectedAssembly.Build;
        var installed = FileVersionInfo.GetVersionInfo(paths.CanonicalExe);
        return string.Equals(installed.FileVersion, expectedAssembly.ToString(), StringComparison.Ordinal)
               && string.Equals(installed.ProductVersion, expectedProduct, StringComparison.Ordinal);
    }

    private static bool IsSafeLocalPath(string path)
    {
        string normalized;
        return TryNormalizeFullLocalPath(path, out normalized);
    }

    private static bool TryNormalizeFullLocalPath(string path, out string normalized)
    {
        normalized = string.Empty;
        try
        {
            if (string.IsNullOrWhiteSpace(path)
                || path.IndexOfAny(Path.GetInvalidPathChars()) >= 0
                || path.StartsWith(@"\\", StringComparison.Ordinal)
                || !Path.IsPathRooted(path)
                || path.Length < 3
                || path[1] != ':'
                || (path[2] != '\\' && path[2] != '/'))
            {
                return false;
            }

            var full = Path.GetFullPath(path);
            if (full.Length > 3)
            {
                full = full.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            }

            var root = Path.GetPathRoot(full) ?? string.Empty;
            if (root.Length < 3 || root[1] != ':' || full.StartsWith(@"\\", StringComparison.Ordinal))
            {
                return false;
            }

            normalized = full;
            return true;
        }
        catch (Exception)
        {
            return false;
        }
    }

    private static string NormalizePath(string path)
    {
        return Path.GetFullPath(path).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
    }

    private sealed class TaskSnapshot
    {
        public bool Enabled;
        public int State;
        public string Xml;
    }

    private sealed class AgentPaths
    {
        public string CanonicalExe;
        public string CanonicalDirectory;
        public string PatternsFile;
        public string PackageCacheDirectory;
        public string PilotExe;
        public string DataRoot;
        public string CanonicalEnvFile;
        public string AgentUpgradeDirectory;
        public string AgentUpgradePackageDirectory;
        public string PendingUpdateMarker;
        public string PilotDataRoot;

        public static AgentPaths Create()
        {
            var programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            var programData = Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData);
            var canonicalDirectory = Path.Combine(programFiles, "HUB-IT", "Agent");
            var dataRoot = Path.Combine(programData, "HUB-IT");
            return new AgentPaths
            {
                CanonicalDirectory = canonicalDirectory,
                CanonicalExe = Path.Combine(canonicalDirectory, "ITInventAgent.exe"),
                PatternsFile = Path.Combine(canonicalDirectory, "patterns_strict.yaml"),
                PackageCacheDirectory = Path.Combine(canonicalDirectory, "PackageCache"),
                PilotExe = Path.Combine(programFiles, "HUB-IT", "Agent (C#)", "ITInventAgent.exe"),
                DataRoot = dataRoot,
                CanonicalEnvFile = Path.Combine(dataRoot, "Agent", ".env"),
                AgentUpgradeDirectory = Path.Combine(dataRoot, "AgentUpgrade"),
                AgentUpgradePackageDirectory = Path.Combine(dataRoot, "AgentUpgrade", "package"),
                PendingUpdateMarker = Path.Combine(dataRoot, "AgentUpgrade", "pending_update.json"),
                PilotDataRoot = Path.Combine(programData, "HUB-IT-CSharp"),
            };
        }
    }
}
