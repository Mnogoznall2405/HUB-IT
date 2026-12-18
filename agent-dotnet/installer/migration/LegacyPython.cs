using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;

internal static partial class MigrationGate
{
    private static readonly Dictionary<string, string[]> LegacyPins = new Dictionary<string, string[]>
    {
        { "1.4.17", new[] { "{6B4BC161-B9FD-4A18-88F5-D7A1899D23BC}", "60026BF39483EFAB94F3DDF78CC93F36DD345139CE643FD1A765CD2CD6AF0C47" } },
        { "1.4.18", new[] { "{A66212EE-D9D8-4145-9E49-850565A956C3}", "34D91D7FE34F7958871D0B10E3ACC06ADCAA30FCA24BF164DBF54745724C36BF" } },
        { "1.4.19", new[] { "{009127DC-CB7F-42C2-9EAE-23AE8A898143}", "12A82353F1E7ADB27A89465D9FB96A6ECF13408BC165B75AC31422C6D9315B19" } },
        { "1.4.20", new[] { "{9B4E3207-70D0-4D1E-B029-C25F60B408C4}", "390FD02DC5DF11A2756B8BC2B1AB7726BBA21056A53220A319C420985AC23703" } },
        { "1.4.21", new[] { "{2671682D-2125-4F6D-999D-A82CBC9F0011}", "9D45A40C3EB32A9EE19193F99DB12D53B1725DE13B72BB7F3D1ECB27F86E17EF" } },
        { "1.4.22", new[] { "{E6332FAA-5339-4CEE-9A1C-C3D9AC0DF9F7}", "A5A92389180810E315DFC652B910E21A1A89ACC01FB5505566EB97A8CEE2D013" } },
        { "1.4.23", new[] { "{96C542B6-9E73-4AE2-B9C8-3C6D7142FDF3}", "18CAFD3F37196C3CE12BA14EDC47AA004AC407F352FFCF75FB718311BA63002C" } },
        { "1.4.24", new[] { "{E25F6435-3A37-46EB-9CD6-EB1126583FCC}", "469BC9FED678B6C6CBA228D0CE2169EF3021C4AB54AFC5D53AA1774EE14F0A16" } },
        { "1.4.25", new[] { "{19935025-53E0-4875-8546-522E69120AC9}", "4A33C92F20F6B53BF046E6F3F1ED122E4B79800A982F3E9A888D878A0827B2D1" } },
    };

    [DllImport("msi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint MsiEnumRelatedProductsW(string code, uint reserved, uint index, StringBuilder product);

    [DllImport("msi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint MsiGetProductInfoW(string product, string property, StringBuilder value, ref uint valueLength);

    [DllImport("msi.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint MsiGetProductInfoExW(string product, string userSid, uint context, string property, StringBuilder value, ref uint valueLength);

    internal static bool MatchesLegacyPython(string productCode, string registeredVersion, string product, string file, string digest)
    {
        string[] pin;
        return product != null && LegacyPins.TryGetValue(product, out pin)
               && registeredVersion == product && file == product + ".0"
               && string.Equals(pin[0], productCode, StringComparison.OrdinalIgnoreCase)
               && pin[1] == digest;
    }

    internal static bool IsLegacyProbeTaskName(string name)
    {
        return string.Equals(name, "HUB-IT Telegram Probe", StringComparison.OrdinalIgnoreCase)
               || string.Equals(name, "HUB-IT MAX Probe", StringComparison.OrdinalIgnoreCase)
               || string.Equals(name, "HUB-IT Browser Probe", StringComparison.OrdinalIgnoreCase);
    }

    internal static bool ValidateLegacyQueues(string dataRoot, string systemRoot)
    {
        try
        {
            string[] required =
            {
                Path.Combine(dataRoot, "Agent", "Spool", "inventory", "pending"),
                Path.Combine(dataRoot, "Agent", "Spool", "inventory", "dead_letter"),
                Path.Combine(dataRoot, "ScanAgent", "outbox", "pending"),
                Path.Combine(dataRoot, "ScanAgent", "outbox", "dead_letter"),
            };
            foreach (var directory in required)
            {
                if (!ExistsWithoutLinks(directory) || HasEntries(directory))
                {
                    return false;
                }
            }

            string[] optional =
            {
                Path.Combine(dataRoot, "AgentUpgrade", "Agent"),
                Path.Combine(dataRoot, "AgentUpgrade", "ScanAgent"),
                Path.Combine(systemRoot, "Temp", "inventory", "pending"),
                Path.Combine(systemRoot, "Temp", "inventory", "dead_letter"),
            };
            foreach (var directory in optional)
            {
                if (HasEntries(directory))
                {
                    return false;
                }
            }
            return true;
        }
        catch (Exception)
        {
            return false;
        }
    }

    private static bool CheckLegacyPython(string productCode)
    {
        var paths = AgentPaths.Create();
        var programData = Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData);
        var systemRoot = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
        Guid parsed;
        if (!Guid.TryParseExact(productCode, "B", out parsed)
            || !ValidateTasks(true)
            || !ValidatePilotInstallAbsent(paths)
            || !ValidateNoPendingScanWork(paths)
            || !ValidateLegacyQueues(paths.DataRoot, systemRoot)
            || ExistsWithoutLinks(Path.Combine(programData, "IT-Invent", "Agent"))
            || ExistsWithoutLinks(Path.Combine(programData, "IT-Invent", "ScanAgent"))
            || ExistsWithoutLinks(Path.Combine(paths.CanonicalDirectory, ".env")))
        {
            return false;
        }

        var canonical = new StringBuilder(39);
        var another = new StringBuilder(39);
        var pilot = new StringBuilder(39);
        if (MsiEnumRelatedProductsW("{A285621C-4B2F-4BE6-9AD3-799896D4F901}", 0, 0, canonical) != 0
            || MsiEnumRelatedProductsW("{A285621C-4B2F-4BE6-9AD3-799896D4F901}", 0, 1, another) != 259
            || MsiEnumRelatedProductsW("{5C1E5A0E-8D2B-4A6F-9E77-3B8E1B0C6A41}", 0, 0, pilot) != 259
            || !string.Equals(canonical.ToString(), productCode, StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        var registered = new StringBuilder(64);
        var machine = new StringBuilder(64);
        uint registeredLength = (uint)registered.Capacity;
        uint machineLength = (uint)machine.Capacity;
        if (MsiGetProductInfoW(productCode, "VersionString", registered, ref registeredLength) != 0
            || MsiGetProductInfoExW(productCode, null, 4, "VersionString", machine, ref machineLength) != 0
            || !string.Equals(registered.ToString(), machine.ToString(), StringComparison.Ordinal))
        {
            return false;
        }

        using (var stream = new FileStream(paths.CanonicalExe, FileMode.Open, FileAccess.Read, FileShare.Read))
        using (var sha = SHA256.Create())
        {
            var installed = FileVersionInfo.GetVersionInfo(paths.CanonicalExe);
            var digest = BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "");
            return MatchesLegacyPython(productCode, registered.ToString(), installed.ProductVersion, installed.FileVersion, digest);
        }
    }
}
