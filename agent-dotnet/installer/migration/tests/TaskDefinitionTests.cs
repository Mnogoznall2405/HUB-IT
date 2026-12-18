using System;
using System.Security.AccessControl;

internal static class TaskDefinitionTests
{
    private const string Executable = @"C:\Fixture\ITInventAgent.exe";
    private const string DirectoryName = @"C:\Fixture";

    private const string ValidXml = @"<Task xmlns='http://schemas.microsoft.com/windows/2004/02/mit/task'><Triggers><BootTrigger><Repetition><Interval>PT1H</Interval><Duration>P3650D</Duration></Repetition></BootTrigger></Triggers><Principals><Principal><UserId>S-1-5-18</UserId></Principal></Principals><Actions><Exec><Command>C:\Fixture\ITInventAgent.exe</Command><WorkingDirectory>C:\Fixture</WorkingDirectory></Exec></Actions></Task>";

    private static int Main()
    {
        var failures = 0;
        CheckAcl("(A;OICIIO;0xE0010000;;;AU)", true, false);
        CheckAcl("(A;OICIIOID;0xE0010000;;;AU)", true, false);
        CheckAcl("(A;OICI;0xE0010000;;;AU)", false, false);
        CheckAcl("(A;ID;0x10000;;;AU)", false, false);
        CheckAcl("(A;;0x40;;;AU)", false, false);
        CheckAcl("(A;OICIIO;0xE0010000;;;AU)(A;;0x40000;;;BU)", false, false);
        CheckAcl("(A;;FR;;;AU)", true, true);
        failures += Expect("omitted Enabled uses the XML default", ValidXml, true);
        failures += Expect("explicit enabled trigger", WithTriggerEnabled("true"), true);
        failures += Expect("disabled trigger", WithTriggerEnabled("false"), false);
        failures += Expect("malformed Enabled", WithTriggerEnabled("sometimes"), false);
        failures += Expect("wrong executable path", ValidXml.Replace(@"C:\Fixture\ITInventAgent.exe", @"C:\Fixture\Other.exe"), false);
        failures += Expect("missing working directory", ValidXml.Replace("<WorkingDirectory>C:\\Fixture</WorkingDirectory>", string.Empty), false);
        failures += Expect("unexpected arguments", ValidXml.Replace("</Command>", "</Command><Arguments>--serve</Arguments>"), false);
        failures += Expect("other principal", ValidXml.Replace("S-1-5-18", "DOMAIN\\user"), false);
        failures += Expect("injected second action", ValidXml.Replace("</Actions>", "<Exec><Command>C:\\Windows\\System32\\cmd.exe</Command></Exec></Actions>"), false);
        failures += ExpectVersion("first supported", "1.4.28", "1.4.28.0", true);
        failures += ExpectVersion("previous candidate", "1.4.29", "1.4.29.0", true);
        failures += ExpectVersion("too old", "1.4.27", "1.4.27.0", false);
        failures += ExpectVersion("same version", "1.4.30", "1.4.30.0", false);
        failures += ExpectVersion("future version", "1.4.31", "1.4.31.0", false);
        failures += ExpectVersion("mismatched file", "1.4.29", "1.4.29.1", false);
        failures += ExpectVersion("prerelease product", "1.4.29-preview", "1.4.29.0", false);
        failures += ExpectVersion("four part product", "1.4.29.0", "1.4.29.0", false);
        failures += ExpectVersion("noncanonical product", "1.04.29", "1.04.29.0", false);
        if (!MigrationGate.IsSupportedUpgradeVersion("1.4.30", "1.4.30.0", new Version(1, 4, 31, 0))
            || MigrationGate.IsSupportedUpgradeVersion("1.4.31", "1.4.31.0", new Version(1, 4, 31, 0))) failures++;

        if (!MigrationGate.IsPythonSource("1.4.26", "1.4.26.0") || MigrationGate.IsPythonSource("1.4.26", "1.4.28.0") || MigrationGate.IsPythonSource("1.4.28", "1.4.28.0")) failures++;
        foreach (var name in new[] { "ITInventAgent", "ITINVENTSCANAGENT", "ITInventPdfWorker", "Hub.UpdateWorker" })
        {
            if (!MigrationGate.IsAgentProcessName(name) || !MigrationGate.IsInstalledProcess(DirectoryName + @"\" + name + ".exe", DirectoryName, @"C:\Pilot", @"C:\Upgrade")) failures++;
            if (!MigrationGate.IsInstalledProcess(@"C:\Pilot\" + name + ".exe", DirectoryName, @"C:\Pilot", @"C:\Upgrade")) failures++;
            if (!MigrationGate.IsInstalledProcess(@"C:\Upgrade\" + name + ".exe", DirectoryName, @"C:\Pilot", @"C:\Upgrade")) failures++;
        }
        if (MigrationGate.IsAgentProcessName("OtherAgent") || MigrationGate.IsInstalledProcess(@"C:\Fixture2\ITInventAgent.exe", DirectoryName, @"C:\Pilot", @"C:\Upgrade")) failures++;

        if (failures == 0)
        {
            Console.WriteLine("TaskDefinitionTests: passed");
            return 0;
        }

        Console.WriteLine("TaskDefinitionTests: failed=" + failures);
        return 1;
    }

    private static void CheckAcl(string rule, bool ancestor, bool target)
    {
        var security = new DirectorySecurity();
        security.SetSecurityDescriptorSddlForm("O:BAG:BAD:(A;;FA;;;SY)(A;;FA;;;BA)" + rule);
        if (MigrationGate.HasTrustedOwnerAndAcl(security, false) != ancestor
            || MigrationGate.HasTrustedOwnerAndAcl(security, true) != target)
            throw new Exception("ACL mismatch: " + rule);
    }

    private static string WithTriggerEnabled(string value)
    {
        return ValidXml.Replace("<Repetition>", "<Enabled>" + value + "</Enabled><Repetition>");
    }

    private static int ExpectVersion(string name, string product, string file, bool expected)
    {
        var actual = MigrationGate.IsSupportedUpgradeVersion(product, file, new Version(1, 4, 30, 0));
        if (actual == expected)
        {
            return 0;
        }

        Console.WriteLine("FAIL " + name + ": expected=" + expected + " actual=" + actual);
        return 1;
    }

    private static int Expect(string name, string xml, bool expected)
    {
        var actual = MigrationGate.MatchesCanonicalTask(xml, Executable, DirectoryName);
        if (actual == expected)
        {
            return 0;
        }

        Console.WriteLine("FAIL " + name + ": expected=" + expected + " actual=" + actual);
        return 1;
    }
}
