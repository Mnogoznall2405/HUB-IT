using System.Globalization;
using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Hub.Agent.Core.Support;

namespace Hub.Agent.Core.Scan;

public sealed partial class ScanAgentService
{
    private const string UpdateWorkerName = "Hub.UpdateWorker.exe";

    private static readonly string[] UpdateWorkerEnvironmentAllowlist =
    {
        "SystemRoot",
        "windir",
        "TEMP",
        "TMP",
        "ProgramData",
        "ProgramFiles",
        "SystemDrive",
        "CommonProgramFiles",
    };

    public static int RunUpdateWorker(string attempt) =>
        FinishMsiUpdate(
            attempt,
            (msi, log) => RunInstaller(
                Path.Combine(Environment.SystemDirectory, "msiexec.exe"),
                new[] { "/i", msi, "/qn", "/norestart", "/l*v", log },
                CancellationToken.None));

    internal static int FinishMsiUpdate(string attempt, Func<string, string, int> install)
    {
        try
        {
            if (!Guid.TryParseExact(attempt, "N", out _))
            {
                return 2;
            }

            var processPath = Environment.ProcessPath;
            if (string.IsNullOrEmpty(processPath)
                || !Path.IsPathFullyQualified(processPath)
                || !string.Equals(Path.GetFileName(processPath), UpdateWorkerName, StringComparison.OrdinalIgnoreCase))
            {
                return 2;
            }

            var upgradeDir = Path.GetDirectoryName(Path.GetFullPath(processPath));
            if (string.IsNullOrEmpty(upgradeDir)
                || !string.Equals(new DirectoryInfo(upgradeDir).Name, "AgentUpgrade", StringComparison.OrdinalIgnoreCase))
            {
                return 2;
            }

            return FinishMsiUpdateInDirectory(upgradeDir, attempt, install);
        }
        catch (Exception)
        {
            return 2;
        }
    }

    internal static int FinishMsiUpdateInDirectory(string upgradeDir, string attempt, Func<string, string, int> install)
    {
        try
        {
            if (!Guid.TryParseExact(attempt, "N", out _) || install is null)
            {
                return 2;
            }

            var fullUpgradeDir = Path.GetFullPath(upgradeDir);
            if (!string.Equals(new DirectoryInfo(fullUpgradeDir).Name, "AgentUpgrade", StringComparison.OrdinalIgnoreCase))
            {
                return 2;
            }

            var programDataRoot = Path.GetDirectoryName(fullUpgradeDir);
            if (string.IsNullOrEmpty(programDataRoot))
            {
                return 2;
            }

            var packageDir = Path.Combine(fullUpgradeDir, "package");
            if (!TryValidateTrustedDirectoryChain(fullUpgradeDir, programDataRoot)
                || !TryValidateTrustedDirectoryChain(packageDir, programDataRoot))
            {
                return 2;
            }

            var workerPath = Path.Combine(fullUpgradeDir, UpdateWorkerName);
            var markerPath = Path.Combine(fullUpgradeDir, "pending_update.json");
            if (!IsTrustedConcreteFile(workerPath) || !IsTrustedConcreteFile(markerPath))
            {
                return 2;
            }

            var markerInfo = new FileInfo(markerPath);
            if (markerInfo.Length <= 0 || markerInfo.Length > 64 * 1024)
            {
                return 2;
            }

            if (JsonNode.Parse(File.ReadAllText(markerPath)) is not JsonObject marker)
            {
                return 2;
            }

            var taskId = StrictBoundedString(marker, "task_id", 128);
            var expectedVersion = StrictBoundedString(marker, "expected_version", 64);
            var markerAttempt = StrictBoundedString(marker, "attempt_id", 64);
            var sha = StrictBoundedString(marker, "msi_sha256", 64)?.ToLowerInvariant();
            if (taskId is null
                || expectedVersion is null
                || !string.Equals(markerAttempt, attempt, StringComparison.Ordinal)
                || sha is null
                || sha.Length != 64
                || sha.Any(symbol => !Uri.IsHexDigit(symbol)))
            {
                return 2;
            }

            var msiPath = Path.Combine(packageDir, $"agent-{sha}.msi");
            var logPath = Path.Combine(packageDir, $"msiexec-{attempt}.log");
            var exitPath = Path.Combine(packageDir, $"msiexec-{attempt}.exitcode");
            var claimPath = Path.Combine(packageDir, $"msiexec-{attempt}.claim");
            if (!SamePath(marker["msi_path"]?.ToString(), msiPath)
                || !SamePath(marker["log_path"]?.ToString(), logPath)
                || !SamePath(marker["exit_code_path"]?.ToString(), exitPath)
                || !IsTrustedConcreteFile(msiPath)
                || PathExistsAny(logPath)
                || PathExistsAny(exitPath))
            {
                return 2;
            }

            using var packageStream = new FileStream(msiPath, FileMode.Open, FileAccess.Read, FileShare.Read, 81920, FileOptions.SequentialScan);
            var actual = Convert.ToHexString(SHA256.HashData(packageStream)).ToLowerInvariant();
            if (!string.Equals(actual, sha, StringComparison.Ordinal))
            {
                return 2;
            }

            using var claim = new FileStream(claimPath, FileMode.CreateNew, FileAccess.Write, FileShare.None);
            var code = install(msiPath, logPath);
            AtomicFile.WriteAllText(exitPath, code.ToString(CultureInfo.InvariantCulture));
            return 0;
        }
        catch (Exception)
        {
            return 2;
        }
    }

    private static string? StrictBoundedString(JsonObject marker, string name, int maxLength)
    {
        if (marker[name] is not JsonValue value || !value.TryGetValue<string>(out var text))
        {
            return null;
        }

        return text.Length > 0 && text.Length <= maxLength && !text.Any(char.IsControl) ? text : null;
    }

    private static bool SamePath(string? rawPath, string expectedPath)
    {
        try
        {
            return !string.IsNullOrEmpty(rawPath)
                   && !rawPath.Any(char.IsControl)
                   && Path.IsPathFullyQualified(rawPath)
                   && string.Equals(Path.GetFullPath(rawPath), expectedPath, StringComparison.OrdinalIgnoreCase);
        }
        catch (Exception)
        {
            return false;
        }
    }

    private static bool IsTrustedConcreteFile(string path)
    {
        return File.Exists(path) && !HasReparsePoint(path) && IsTrustedExistingFile(path);
    }

    private static bool PathExistsAny(string path)
    {
        try
        {
            File.GetAttributes(path);
            return true;
        }
        catch (FileNotFoundException)
        {
            return false;
        }
        catch (DirectoryNotFoundException)
        {
            return false;
        }
        catch (Exception)
        {
            return true;
        }
    }

    private string StageUpdateWorker(string upgradeRoot, string sourcePath)
    {
        if (!ValidateTrustedDirectoryNode(upgradeRoot, isTarget: true) || HasReparsePoint(upgradeRoot))
        {
            throw new InvalidOperationException("Self-update worker directory is not trusted");
        }

        var workerPath = Path.Combine(upgradeRoot, UpdateWorkerName);
        if (!Path.IsPathFullyQualified(sourcePath)
            || !IsTrustedExistingFile(workerPath) || HasReparsePoint(workerPath)
            || !IsTrustedExistingFile(sourcePath) || HasReparsePoint(sourcePath))
        {
            throw new InvalidOperationException("Self-update worker source or destination is not trusted");
        }

        var tempPath = Path.Combine(upgradeRoot, $".{UpdateWorkerName}.{Guid.NewGuid():N}.tmp");
        try
        {
            using (var source = new FileStream(sourcePath, FileMode.Open, FileAccess.Read, FileShare.Read, 81920, FileOptions.SequentialScan))
            using (var target = new FileStream(tempPath, FileMode.CreateNew, FileAccess.Write, FileShare.None, 81920, FileOptions.WriteThrough))
            {
                source.CopyTo(target);
                target.Flush(flushToDisk: true);
            }

            if (!IsTrustedExistingFile(tempPath) || HasReparsePoint(tempPath))
            {
                throw new InvalidOperationException("Staged self-update worker is not trusted");
            }

            File.Move(tempPath, workerPath, overwrite: true);
            if (!IsTrustedExistingFile(workerPath) || HasReparsePoint(workerPath))
            {
                throw new InvalidOperationException("Self-update worker destination is not trusted");
            }

            return workerPath;
        }
        catch (Exception)
        {
            TryDelete(tempPath);
            throw;
        }
    }

    private static void StartUpdateWorker(string workerPath, string upgradeRoot, string attempt)
    {
        if (!string.Equals(Path.GetFileName(workerPath), UpdateWorkerName, StringComparison.OrdinalIgnoreCase)
            || !string.Equals(Path.GetFullPath(Path.GetDirectoryName(workerPath) ?? string.Empty), Path.GetFullPath(upgradeRoot), StringComparison.OrdinalIgnoreCase)
            || !IsTrustedConcreteFile(workerPath)
            || !ValidateTrustedDirectoryNode(upgradeRoot, isTarget: true))
        {
            throw new InstallerLaunchException("Failed to start self-update worker");
        }

        var info = new System.Diagnostics.ProcessStartInfo(workerPath)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            WorkingDirectory = upgradeRoot,
        };
        info.ArgumentList.Add("--finish-msi-update");
        info.ArgumentList.Add(attempt);
        info.Environment.Clear();
        foreach (var name in UpdateWorkerEnvironmentAllowlist)
        {
            var value = Environment.GetEnvironmentVariable(name);
            if (!string.IsNullOrEmpty(value))
            {
                info.Environment[name] = value;
            }
        }

        System.Diagnostics.Process? process;
        try
        {
            process = System.Diagnostics.Process.Start(info);
        }
        catch (Exception ex)
        {
            throw new InstallerLaunchException("Failed to start self-update worker", ex);
        }

        using var started = process ?? throw new InstallerLaunchException("Failed to start self-update worker");
    }
}
