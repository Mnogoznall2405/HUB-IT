using System;
using System.IO;

internal static class LegacyPythonTests
{
    private const string Code17 = "{6B4BC161-B9FD-4A18-88F5-D7A1899D23BC}";
    private const string Hash17 = "60026BF39483EFAB94F3DDF78CC93F36DD345139CE643FD1A765CD2CD6AF0C47";
    private const string Code25 = "{19935025-53E0-4875-8546-522E69120AC9}";
    private const string Hash25 = "4A33C92F20F6B53BF046E6F3F1ED122E4B79800A982F3E9A888D878A0827B2D1";

    private static int Main()
    {
        var failures = 0;
        failures += ExpectMatch("first supported", Code17, "1.4.17", "1.4.17", "1.4.17.0", Hash17, true);
        failures += ExpectMatch("last supported", Code25, "1.4.25", "1.4.25", "1.4.25.0", Hash25, true);
        failures += ExpectMatch("code case", Code17.ToLowerInvariant(), "1.4.17", "1.4.17", "1.4.17.0", Hash17, true);
        failures += ExpectMatch("swapped code", Code25, "1.4.17", "1.4.17", "1.4.17.0", Hash17, false);
        failures += ExpectMatch("multiple codes", Code17 + ";" + Code25, "1.4.17", "1.4.17", "1.4.17.0", Hash17, false);
        failures += ExpectMatch("changed hash", Code17, "1.4.17", "1.4.17", "1.4.17.0", Hash25, false);
        failures += ExpectMatch("registered mismatch", Code17, "1.4.18", "1.4.17", "1.4.17.0", Hash17, false);
        failures += ExpectMatch("file mismatch", Code17, "1.4.17", "1.4.17", "1.4.17.1", Hash17, false);
        failures += ExpectMatch("preview", Code17, "1.4.17-preview", "1.4.17-preview", "1.4.17-preview.0", Hash17, false);
        failures += ExpectMatch("null product", Code17, "1.4.17", null, "1.4.17.0", Hash17, false);
        failures += ExpectMatch("null code", null, "1.4.17", "1.4.17", "1.4.17.0", Hash17, false);
        foreach (var version in new[] { "1.4.11", "1.4.14", "1.4.15", "1.4.16", "1.4.26", "1.4.27", "1.4.28" })
        {
            failures += ExpectMatch("unsupported " + version, Code17, version, version, version + ".0", Hash17, false);
        }
        if (MigrationGate.IsPythonSource("1.4.17", "1.4.17.0")
            || MigrationGate.IsPythonSource("1.4.25", "1.4.25.0")) failures++;
        foreach (var name in new[] { "ITInventAgentMsiHelper", "ITInventBrowserProbe", "ITInventMaxProbe", "ITInventTelegramProbe", "ITInventOutlookProbe" })
        {
            if (!MigrationGate.IsAgentProcessName(name.ToUpperInvariant())) failures++;
        }
        foreach (var name in new[] { "HUB-IT Telegram Probe", "HUB-IT MAX Probe", "HUB-IT Browser Probe" })
        {
            if (!MigrationGate.IsLegacyProbeTaskName(name.ToUpperInvariant())) failures++;
        }
        if (MigrationGate.IsLegacyProbeTaskName("HUB-IT Agent")) failures++;
        failures += TestQueues();
        Console.WriteLine(failures == 0 ? "LegacyPythonTests: passed" : "LegacyPythonTests: failed=" + failures);
        return failures == 0 ? 0 : 1;
    }

    private static int ExpectMatch(string name, string code, string registered, string product, string file, string digest, bool expected)
    {
        var actual = MigrationGate.MatchesLegacyPython(code, registered, product, file, digest);
        if (actual == expected) return 0;
        Console.WriteLine("FAIL " + name);
        return 1;
    }

    private static int TestQueues()
    {
        var root = Path.Combine(Path.GetTempPath(), "legacy-gate-" + Guid.NewGuid().ToString("N"));
        var data = Path.Combine(root, "data");
        var windows = Path.Combine(root, "windows");
        var required = new[]
        {
            Path.Combine(data, "Agent", "Spool", "inventory", "pending"),
            Path.Combine(data, "Agent", "Spool", "inventory", "dead_letter"),
            Path.Combine(data, "ScanAgent", "outbox", "pending"),
            Path.Combine(data, "ScanAgent", "outbox", "dead_letter"),
        };
        var optional = new[]
        {
            Path.Combine(data, "AgentUpgrade", "Agent"),
            Path.Combine(data, "AgentUpgrade", "ScanAgent"),
            Path.Combine(windows, "Temp", "inventory", "pending"),
            Path.Combine(windows, "Temp", "inventory", "dead_letter"),
        };
        var failures = 0;
        try
        {
            foreach (var directory in required) Directory.CreateDirectory(directory);
            if (!MigrationGate.ValidateLegacyQueues(data, windows)) failures++;
            foreach (var directory in required)
            {
                var item = Path.Combine(directory, "fixture.json");
                File.WriteAllText(item, "{}");
                if (MigrationGate.ValidateLegacyQueues(data, windows)) failures++;
                File.Delete(item);
                Directory.Delete(directory);
                if (MigrationGate.ValidateLegacyQueues(data, windows)) failures++;
                Directory.CreateDirectory(directory);
            }
            foreach (var directory in optional)
            {
                Directory.CreateDirectory(directory);
                var item = Path.Combine(directory, "fixture.json");
                File.WriteAllText(item, "{}");
                if (MigrationGate.ValidateLegacyQueues(data, windows)) failures++;
                File.Delete(item);
            }
            if (!MigrationGate.ValidateLegacyQueues(data, windows)) failures++;
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
        return failures;
    }
}
