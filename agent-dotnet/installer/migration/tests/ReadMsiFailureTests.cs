using System;
using System.IO;
using System.Text;

internal static class ReadMsiFailureTests
{
    private const string Stamp = "1798500000";

    private static void Expect(string dir, string expected)
    {
        if (MigrationGate.ReadClosedAttempt(dir, Stamp) != expected)
            throw new InvalidOperationException("Expected " + expected);
    }

    public static int Main(string[] args)
    {
        string dir = args[0];
        string log = Path.Combine(dir, "msiexec-" + Stamp + ".log");
        string exit = Path.ChangeExtension(log, ".exitcode");
        if (MigrationGate.ReadClosedAttempt(dir, "../" + Stamp) != "invalid") return 1;
        const string attempt = "0123456789ab4cde8f0123456789abcd";
        string current = Path.Combine(dir, "msiexec-" + attempt);
        File.WriteAllText(current + ".exitcode", "1603");
        File.WriteAllText(current + ".log", "CustomAction CheckMigration returned actual error code 44");
        if (MigrationGate.ReadClosedAttempt(dir, attempt) != "CheckMigration:44"
            || MigrationGate.ReadClosedAttempt(dir, attempt + ".log") != "invalid"
            || MigrationGate.ReadClosedAttempt(dir, "../" + attempt) != "invalid")
            throw new InvalidOperationException("Wrong diagnostic attempt");
        Expect(dir, "exit-missing");
        File.WriteAllText(exit, "0");
        Expect(dir, "log-missing");
        File.WriteAllText(log, "CustomAction StopForUpgrade returned actual error code 44");
        Expect(dir, "no-matching-exit");
        File.WriteAllText(exit, "1603");
        using (File.Open(log, FileMode.Open, FileAccess.Write, FileShare.ReadWrite))
            Expect(dir, "sharing-violation");
        Expect(dir, "StopForUpgrade:44");
        if (MsiDiagnosticExit.Encode("StopForUpgrade:44") != 10100044
            || MsiDiagnosticExit.Encode("StartUpdated:52") != 10400052
            || MsiDiagnosticExit.Encode("InstallFiles:ReturnValue3") != 11300000
            || MsiDiagnosticExit.Encode("CustomAction:44") != 10000005
            || MsiDiagnosticExit.Encode("StopForUpgrade:0") != 10000005
            || MsiDiagnosticExit.Encode("unknown") != 10000004
            || MsiDiagnosticExit.Encode("log-missing") != 10000012
            || MsiDiagnosticExit.Encode("sharing-violation") != 10000016)
            throw new InvalidOperationException("Invalid diagnostic result mapping");
        int reads = 0;
        Func<string, string> read = stamp => {
            reads++;
            if (stamp != Stamp) throw new InvalidOperationException("Wrong attempt");
            return MigrationGate.ReadClosedAttempt(dir, stamp);
        };
        string target = MsiDiagnosticExit.HostDigest("TEST-PC");
        if (MsiDiagnosticExit.Run("OTHER-PC", target, Stamp, 599, 600, read) != 10000001
            || MsiDiagnosticExit.Run("TEST-PC", target, Stamp, 600, 600, read) != 10000002
            || reads != 0 || MsiDiagnosticExit.Run("test-pc", target, Stamp, 599, 600, read) != 10100044
            || reads != 1) throw new InvalidOperationException("Target restriction failed");
        const string noise = "Property(S): INSTALLDIR = CustomAction StartUpdated returned actual error code 52\r\n";
        const string cleanup = "MainEngineThread is returning 1603\r\nNote: 1: 1402 2: private-value";
        File.WriteAllText(log, noise + cleanup);
        Expect(dir, "unknown");
        foreach (Encoding encoding in new Encoding[] { new UTF8Encoding(false), Encoding.Unicode, Encoding.GetEncoding(1251) })
        {
            File.WriteAllText(log, noise + "Действие закончено 14:48:06: InstallFiles. Возвращенное значение 3.\r\n"
                + "CustomAction StartUpdated returned actual error code 52\r\n" + cleanup, encoding);
            Expect(dir, "InstallFiles:ReturnValue3");
        }
        File.WriteAllText(log, new string('x', 9 * 1024 * 1024) + "\r\n"
            + "MSI (s) (6C:78) [14:48:06:495]: CustomAction CheckCleanSlate returned actual error code 88 (note)");
        Expect(dir, "CheckCleanSlate:88");
        using (var stream = File.OpenWrite(log)) stream.SetLength(64L * 1024 * 1024 + 1);
        Expect(dir, "oversize");
        Console.WriteLine("Closed log checks passed");
        return 0;
    }
}
