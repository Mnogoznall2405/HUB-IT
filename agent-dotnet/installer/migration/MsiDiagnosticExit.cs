using System;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;

// install_package returns only the exit code. Keep these IDs stable; zero in
// the low five decimal places denotes ReturnValue3, not a custom action code.
internal static class MsiDiagnosticExit
{
    private const int Base = 10000000;
    // Index is the on-wire reason. Append only; 5 is reserved for invalid input.
    private static readonly string[] Reasons = {
        null, null, null, "no-matching-exit", "unknown", null, "unavailable",
        "unsafe-path", "root-untrusted", "upgrade-missing", "upgrade-untrusted",
        "exit-missing", "log-missing", "exit-untrusted", "log-untrusted",
        "access-denied", "sharing-violation", "io-error", "oversize",
        "package-missing", "package-untrusted"
    };
    private static readonly string[] Actions = {
        "StopForUpgrade", "CheckCleanSlate", "VerifyUpdate", "StartUpdated",
        "CheckMigration", "CheckRemoval", "VerifyPilotFiles", "ResumeAgent",
        "LaunchConditions", "InstallValidate", "InstallInitialize", "RemoveExistingProducts",
        "InstallFiles", "InstallFinalize", "WriteRegistryValues", "StartServices",
        "StopServices", "InstallServices"
    };

    internal static int Encode(string result)
    {
        int reason = Array.IndexOf(Reasons, result);
        if (reason > 0) return Base + reason;
        int separator = result.IndexOf(':');
        if (separator <= 0) return Base + 5;
        int action = Array.IndexOf(Actions, result.Substring(0, separator)) + 1;
        if (action == 0) return Base + 5;
        string value = result.Substring(separator + 1);
        int code = 0;
        if (value != "ReturnValue3" && (!int.TryParse(value, NumberStyles.None,
            CultureInfo.InvariantCulture, out code) || code < 1 || code > 99999)) return Base + 5;
        return Base + action * 100000 + code;
    }

    internal static string HostDigest(string host)
    {
        using (var sha = SHA256.Create())
            return BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(host.ToUpperInvariant()))).Replace("-", "");
    }

    internal static int Run(string host, string expected, string stamp, long now, long expires,
                            Func<string, string> read)
    {
        if (HostDigest(host) != expected) return Base + 1;
        if (now >= expires) return Base + 2;
        return Encode(read(stamp));
    }

#if BOUND_READER
    public static int Main(string[] args)
    {
        if (args.Length != 0) return Base + 5;
        try
        {
            return Run(Environment.MachineName, ReaderTarget.HostHash, ReaderTarget.Stamp,
                       DateTimeOffset.UtcNow.ToUnixTimeSeconds(), ReaderTarget.Expires,
                       MigrationGate.ReadLocalAttempt);
        }
        catch (Exception) { return Base + 6; }
    }
#endif
}
