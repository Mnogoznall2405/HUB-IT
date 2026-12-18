using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Hub.Agent.Core.Scan;

/// <summary>
/// Strict persistence for rotate_key payloads. Values are never included in
/// exception messages; callers must publish them in memory only after this method returns.
/// </summary>
public static class AgentKeyRotation
{
    private static readonly (string PayloadField, string EnvName)[] KeyMap =
    {
        ("itinv_api_key", "ITINV_AGENT_API_KEY"),
        ("scan_api_key", "SCAN_AGENT_API_KEY"),
    };

    private static readonly Regex Assignment = new(
        @"^(?<prefix>\s*(?:export\s+)?)(?<key>[A-Za-z_][A-Za-z0-9_]*)\s*=",
        RegexOptions.Compiled | RegexOptions.CultureInvariant | RegexOptions.IgnoreCase);

    private static readonly HashSet<string> ReservedDeviceNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "CON", "PRN", "AUX", "NUL",
        "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
        "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    };

    public static IReadOnlyDictionary<string, string> Apply(JsonObject? payload, string agentEnvPath, string? scanEnvPath)
    {
        var updates = ReadUpdates(payload);
        var agentPath = ValidateEnvFilePath(agentEnvPath, "agent env file");
        var scanPath = updates.ContainsKey("SCAN_AGENT_API_KEY") && !string.IsNullOrWhiteSpace(scanEnvPath)
            ? ValidateEnvFilePath(scanEnvPath, "scan env file")
            : null;

        var writes = new List<(string Path, IReadOnlyDictionary<string, string> Updates, bool Primary)>();
        if (scanPath is not null
            && updates.TryGetValue("SCAN_AGENT_API_KEY", out var scanKey)
            && !string.Equals(scanPath, agentPath, StringComparison.OrdinalIgnoreCase))
        {
            writes.Add((scanPath, new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
            {
                ["SCAN_AGENT_API_KEY"] = scanKey,
            }, Primary: false));
        }

        writes.Add((agentPath, updates, Primary: true));

        var staged = new List<StagedWrite>();
        try
        {
            foreach (var (path, fileUpdates, primary) in writes)
            {
                var existing = File.Exists(path) ? File.ReadAllText(path, Encoding.UTF8) : string.Empty;
                var rendered = RenderEnvFile(existing, fileUpdates);
                staged.Add(StageWrite(path, rendered, primary));
            }

            var committed = 0;
            try
            {
                for (; committed < staged.Count; committed++)
                {
                    File.Move(staged[committed].TempPath, staged[committed].TargetPath, overwrite: true);
                }
            }
            catch (Exception commitError)
            {
                RollbackSecondaryWrites(staged, committed);
                Cleanup(staged, includeRollbackCopies: true);
                throw new InvalidOperationException("rotate_key persistence failed", commitError);
            }

            Cleanup(staged, includeRollbackCopies: true);
            return new Dictionary<string, string>(updates, StringComparer.Ordinal);
        }
        catch (Exception ex) when (ex is not ArgumentException && ex is not InvalidOperationException)
        {
            Cleanup(staged, includeRollbackCopies: true);
            throw new InvalidOperationException("rotate_key persistence failed", ex);
        }
        catch
        {
            Cleanup(staged, includeRollbackCopies: true);
            throw;
        }
    }

    private static Dictionary<string, string> ReadUpdates(JsonObject? payload)
    {
        var updates = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var (field, envName) in KeyMap)
        {
            var node = payload?[field];
            if (node is null)
            {
                continue;
            }

            if (node is not JsonValue jsonValue || !jsonValue.TryGetValue<string>(out var rawValue))
            {
                throw new ArgumentException($"rotate_key: {field} must be a string");
            }

            if (rawValue.Any(symbol => symbol is '\r' or '\n' or '\0'))
            {
                throw new ArgumentException($"rotate_key: {field} contains a forbidden line terminator or NUL");
            }

            var value = rawValue.Trim();
            if (value.Length == 0)
            {
                continue;
            }

            ValidateKey(field, value);
            updates[envName] = value;
        }

        if (updates.Count == 0)
        {
            throw new ArgumentException("rotate_key payload must contain a non-empty itinv_api_key and/or scan_api_key");
        }

        return updates;
    }

    private static void ValidateKey(string field, string value)
    {
        if (value.Length < 32)
        {
            throw new ArgumentException($"rotate_key: {field} is too short");
        }

        if (value.Length >= 2
            && ((value[0] == '"' && value[^1] == '"') || (value[0] == '\'' && value[^1] == '\'')))
        {
            throw new ArgumentException($"rotate_key: {field} must not be quoted");
        }

        foreach (var symbol in value)
        {
            if (symbol < 0x20 || symbol == 0x7f || symbol > 0x7e)
            {
                throw new ArgumentException($"rotate_key: {field} contains a character that is invalid in an HTTP header");
            }
        }
    }

    private static string ValidateEnvFilePath(string rawPath, string description)
    {
        if (string.IsNullOrWhiteSpace(rawPath))
        {
            throw new ArgumentException($"rotate_key: {description} path is empty");
        }

        string fullPath;
        try
        {
            var expanded = Environment.ExpandEnvironmentVariables(rawPath.Trim());
            if (expanded.IndexOfAny(new[] { '*', '?' }) >= 0
                || expanded.Any(char.IsControl)
                || !Path.IsPathFullyQualified(expanded))
            {
                throw new ArgumentException($"rotate_key: {description} path is unsafe");
            }

            fullPath = Path.GetFullPath(expanded);
        }
        catch (ArgumentException)
        {
            throw;
        }
        catch (Exception ex)
        {
            throw new ArgumentException($"rotate_key: {description} path is invalid", ex);
        }

        var root = Path.GetPathRoot(fullPath) ?? string.Empty;
        if (!Path.IsPathFullyQualified(fullPath)
            || root.Length < 2
            || root[1] != ':'
            || fullPath.StartsWith(@"\\", StringComparison.Ordinal)
            || fullPath.StartsWith(@"//", StringComparison.Ordinal))
        {
            throw new ArgumentException($"rotate_key: {description} path must be a local absolute file path");
        }

        try
        {
            if (new DriveInfo(root).DriveType != DriveType.Fixed)
            {
                throw new ArgumentException($"rotate_key: {description} path must be on a fixed local drive");
            }
        }
        catch (ArgumentException)
        {
            throw;
        }
        catch (Exception ex)
        {
            throw new ArgumentException($"rotate_key: {description} path is invalid", ex);
        }

        var fileName = Path.GetFileName(fullPath);
        var deviceStem = fileName.Split('.')[0];
        if (fileName.Length == 0
            || fileName.IndexOf(':') >= 0
            || ReservedDeviceNames.Contains(deviceStem)
            || Directory.Exists(fullPath)
            || ContainsReparsePoint(fullPath))
        {
            throw new ArgumentException($"rotate_key: {description} path is unsafe");
        }

        return fullPath;
    }

    private static bool ContainsReparsePoint(string fullPath)
    {
        try
        {
            var root = Path.GetPathRoot(fullPath);
            if (string.IsNullOrEmpty(root))
            {
                return true;
            }

            var current = root;
            foreach (var part in fullPath[root.Length..].Split(Path.DirectorySeparatorChar, StringSplitOptions.RemoveEmptyEntries))
            {
                current = Path.Combine(current, part);
                if (!File.Exists(current) && !Directory.Exists(current))
                {
                    continue;
                }

                if ((File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0)
                {
                    return true;
                }
            }
        }
        catch (Exception)
        {
            return true;
        }

        return false;
    }

    private static string RenderEnvFile(string existing, IReadOnlyDictionary<string, string> updates)
    {
        var newline = existing.Contains("\r\n", StringComparison.Ordinal) ? "\r\n" : "\n";
        var lines = existing.Length == 0
            ? new List<string>()
            : existing.Split(new[] { "\r\n", "\n" }, StringSplitOptions.None).ToList();
        if (lines.Count > 0 && lines[^1].Length == 0)
        {
            lines.RemoveAt(lines.Count - 1);
        }

        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        for (var index = 0; index < lines.Count; index++)
        {
            var match = Assignment.Match(lines[index]);
            if (!match.Success)
            {
                continue;
            }

            var key = match.Groups["key"].Value;
            if (!updates.TryGetValue(key, out var value))
            {
                continue;
            }

            lines[index] = match.Groups["prefix"].Value + key + "=" + value;
            seen.Add(key);
        }

        foreach (var (key, value) in updates)
        {
            if (!seen.Contains(key))
            {
                lines.Add(key + "=" + value);
            }
        }

        return string.Join(newline, lines) + newline;
    }

    private static StagedWrite StageWrite(string targetPath, string content, bool primary)
    {
        var directory = Path.GetDirectoryName(targetPath);
        if (string.IsNullOrEmpty(directory))
        {
            throw new ArgumentException("rotate_key: env file path is unsafe");
        }

        Directory.CreateDirectory(directory);
        var fileName = Path.GetFileName(targetPath);
        var tempPath = Path.Combine(directory, "." + fileName + "." + Guid.NewGuid().ToString("N") + ".tmp");
        string? rollbackPath = null;
        try
        {
            if (!primary && File.Exists(targetPath))
            {
                rollbackPath = Path.Combine(directory, "." + fileName + ".rollback." + Guid.NewGuid().ToString("N") + ".tmp");
                WriteProtectedCopy(targetPath, rollbackPath);
            }

            WriteProtectedContent(tempPath, content, targetPath);
            return new StagedWrite(targetPath, tempPath, rollbackPath, primary);
        }
        catch
        {
            DeleteIfExists(tempPath);
            if (rollbackPath is not null)
            {
                DeleteIfExists(rollbackPath);
            }

            throw;
        }
    }

    private static void WriteProtectedCopy(string sourcePath, string rollbackPath)
    {
        using (var source = new FileStream(sourcePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
        using (var target = CreateProtectedFile(rollbackPath, rollbackPath))
        {
            source.CopyTo(target);
            target.Flush(flushToDisk: true);
        }
    }

    private static void WriteProtectedContent(string path, string content, string aclTemplatePath)
    {
        using (var stream = CreateProtectedFile(path, aclTemplatePath))
        using (var writer = new StreamWriter(stream, new UTF8Encoding(encoderShouldEmitUTF8Identifier: false)))
        {
            writer.Write(content);
            writer.Flush();
            stream.Flush(flushToDisk: true);
        }
    }

    private static FileStream CreateProtectedFile(string path, string aclTemplatePath)
    {
        var security = SecurityForReplacement(aclTemplatePath);
        return new FileInfo(path).Create(
            FileMode.CreateNew,
            FileSystemRights.Write,
            FileShare.None,
            4096,
            FileOptions.WriteThrough,
            security);
    }

    private static void RollbackSecondaryWrites(List<StagedWrite> staged, int committedCount)
    {
        for (var index = Math.Min(committedCount, staged.Count) - 1; index >= 0; index--)
        {
            var write = staged[index];
            if (write.Primary)
            {
                continue;
            }

            try
            {
                if (write.RollbackPath is not null && File.Exists(write.RollbackPath))
                {
                    File.Move(write.RollbackPath, write.TargetPath, overwrite: true);
                }
                else if (File.Exists(write.TargetPath))
                {
                    File.Delete(write.TargetPath);
                }
            }
            catch (Exception)
            {
                // The rotation still fails closed: in-memory keys are not published.
            }
        }
    }

    private static void Cleanup(List<StagedWrite> staged, bool includeRollbackCopies)
    {
        foreach (var write in staged)
        {
            DeleteIfExists(write.TempPath);
            if (includeRollbackCopies && write.RollbackPath is not null)
            {
                DeleteIfExists(write.RollbackPath);
            }
        }
    }

    private static void DeleteIfExists(string path)
    {
        try
        {
            if (File.Exists(path))
            {
                File.Delete(path);
            }
        }
        catch (Exception)
        {
            // best effort cleanup of this rotation attempt's own temp file
        }
    }

    private static FileSecurity SecurityForReplacement(string targetPath)
    {
        var restrictive = CreateRestrictiveSecurity();
        if (!File.Exists(targetPath))
        {
            return restrictive;
        }

        try
        {
            var existing = new FileInfo(targetPath).GetAccessControl();
            if (!existing.AreAccessRulesProtected || !IsAlreadyRestricted(existing))
            {
                return restrictive;
            }

            var copy = new FileSecurity();
            copy.SetSecurityDescriptorBinaryForm(existing.GetSecurityDescriptorBinaryForm());
            return copy;
        }
        catch (Exception)
        {
            return restrictive;
        }
    }

    private static FileSecurity CreateRestrictiveSecurity()
    {
        var security = new FileSecurity();
        security.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
        foreach (var sid in AllowedPrincipalSids())
        {
            security.AddAccessRule(new FileSystemAccessRule(
                new SecurityIdentifier(sid),
                FileSystemRights.FullControl,
                InheritanceFlags.None,
                PropagationFlags.None,
                AccessControlType.Allow));
        }

        return security;
    }

    private static bool IsAlreadyRestricted(FileSecurity security)
    {
        var allowed = AllowedPrincipalSids();
        var hasAllowRule = false;
        foreach (var ruleObject in security.GetAccessRules(includeExplicit: true, includeInherited: false, typeof(SecurityIdentifier)))
        {
            if (ruleObject is not FileSystemAccessRule rule)
            {
                return false;
            }

            if (rule.AccessControlType != AccessControlType.Allow)
            {
                return false;
            }

            hasAllowRule = true;
            if (!allowed.Contains(rule.IdentityReference.Value))
            {
                return false;
            }
        }

        return hasAllowRule;
    }

    private static HashSet<string> AllowedPrincipalSids()
    {
        var values = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null).Value,
            new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null).Value,
        };
        try
        {
            var current = WindowsIdentity.GetCurrent().User?.Value;
            if (!string.IsNullOrEmpty(current))
            {
                values.Add(current);
            }
        }
        catch (Exception)
        {
            // SYSTEM and Administrators remain mandatory.
        }

        return values;
    }

    private sealed record StagedWrite(string TargetPath, string TempPath, string? RollbackPath, bool Primary);
}
