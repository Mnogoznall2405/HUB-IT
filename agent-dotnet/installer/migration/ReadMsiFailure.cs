using System;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using Hub.Agent.Core.Diagnostics;
using Microsoft.Win32.SafeHandles;

internal static partial class MigrationGate
{
    [StructLayout(LayoutKind.Sequential)]
    private struct FileMetadata
    {
        public uint Attributes, CreatedLow, CreatedHigh, AccessLow, AccessHigh, WrittenLow, WrittenHigh;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }

    [DllImport("kernel32.dll")]
    private static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileMetadata info);

    private static bool TrustedLogFile(FileStream stream)
    {
        FileMetadata info;
        return GetFileInformationByHandle(stream.SafeFileHandle, out info) && info.Links == 1
            && HasTrustedOwnerAndAcl(stream.GetAccessControl(), true);
    }

    internal static bool ValidAttempt(string stamp)
    {
        return Regex.IsMatch(stamp, @"\A(?:[1-9][0-9]{9}|[0-9a-f]{32})\z");
    }

    internal static string ReadClosedAttempt(string directory, string stamp)
    {
        if (!ValidAttempt(stamp)) return "invalid";
        try
        {
            string prefix = Path.Combine(directory, "msiexec-" + stamp);
            string exit = prefix + ".exitcode";
            string log = prefix + ".log";
            if (!ExistsWithoutLinks(directory)) return "package-missing";
            if (!ValidateTrustedDirectoryNode(directory, true)) return "package-untrusted";
            if (!ExistsWithoutLinks(exit)) return "exit-missing";
            if (!ExistsWithoutLinks(log)) return "log-missing";
            using (var result = File.Open(exit, FileMode.Open, FileAccess.Read, FileShare.Read))
            using (var reader = new StreamReader(result))
            {
                if (!TrustedLogFile(result)) return "exit-untrusted";
                if (result.Length > 32 || reader.ReadToEnd().Trim() != "1603")
                    return "no-matching-exit";
                using (var stream = File.Open(log, FileMode.Open, FileAccess.Read, FileShare.Read))
                {
                    if (!TrustedLogFile(stream)) return "log-untrusted";
                    if (stream.Length > 64L * 1024 * 1024) return "oversize";
                    MsiFailure failure = MsiFailure.Read(stream);
                    if (failure == null) return "unknown";
                    return failure.Action + (failure.CustomCode.HasValue
                        ? ":" + failure.CustomCode.Value.ToString(CultureInfo.InvariantCulture) : ":ReturnValue3");
                }
            }
        }
        catch (UnauthorizedAccessException) { return "access-denied"; }
        catch (IOException ex) { return (ex.HResult & 0xffff) == 32 ? "sharing-violation" : "io-error"; }
        catch (Exception) { return "unavailable"; }
    }

    internal static string ReadLocalAttempt(string stamp)
    {
        var paths = AgentPaths.Create();
        if (!ValidateFixedPaths(paths)) return "unsafe-path";
        if (!ValidateTrustedAncestors(paths.DataRoot)) return "root-untrusted";
        if (!ExistsWithoutLinks(paths.AgentUpgradeDirectory)) return "upgrade-missing";
        if (!ValidateTrustedDirectoryNode(paths.AgentUpgradeDirectory, true)) return "upgrade-untrusted";
        return ReadClosedAttempt(paths.AgentUpgradePackageDirectory, stamp);
    }
}

internal static class ReadMsiFailure
{
    public static int Main(string[] args)
    {
        if (args.Length != 1 || !MigrationGate.ValidAttempt(args[0])) return 64;
        string result;
        try { result = MigrationGate.ReadLocalAttempt(args[0]); }
        catch (Exception) { result = "unavailable"; }
        Console.WriteLine(result);
        return result.Contains(":") ? 0 : 2;
    }
}
