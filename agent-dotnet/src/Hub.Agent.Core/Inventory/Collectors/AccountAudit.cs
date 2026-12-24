using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Xml.Linq;
using Hub.Agent.Core.Support;
using Microsoft.Win32;

namespace Hub.Agent.Core.Inventory.Collectors;

internal sealed class AccountAudit
{
    internal sealed class History
    {
        internal long? Created;
        internal List<long> Changes { get; } = [];
    }

    internal Dictionary<string, History> Accounts { get; } = new(StringComparer.OrdinalIgnoreCase);
    private readonly List<object> _changes = [];
    private readonly Dictionary<string, int> _settings = new(StringComparer.OrdinalIgnoreCase);
    private bool? _automaticLogon;
    private string _security = "unavailable";
    private string _laps = "unavailable";
    private long? _rotation;
    private long? _cycle;
    private bool? _cycleOk;

    internal object Report(bool? joined) => new
    {
        domain_joined = joined,
        auto_logon = _automaticLogon,
        min_length = Number("MinimumPasswordLength"),
        complexity = Number("PasswordComplexity") switch { 1 => true, 0 => false, _ => (bool?)null },
        min_age_days = Number("MinimumPasswordAge"),
        max_age_days = Number("MaximumPasswordAge"),
        history_length = Number("PasswordHistorySize"),
        lockout_threshold = Number("LockoutBadCount"),
        lockout_minutes = Number("LockoutDuration"),
        reset_minutes = Number("ResetLockoutCount"),
        security_log = _security,
        password_changes = _changes,
        laps_log = _laps,
        laps_cycle_at = _cycle,
        laps_cycle_ok = _cycleOk,
        laps_rotation_at = _rotation,
    };

    private int? Number(string name) => _settings.TryGetValue(name, out var value) ? value : null;

    internal static AccountAudit Collect(int seconds, bool joined)
    {
        var audit = new AccountAudit();
        if (seconds < 1) return audit;
        var clock = Stopwatch.StartNew();
        try
        {
            using var key = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon");
            if (key is not null)
                audit._automaticLogon = key.GetValue("AutoAdminLogon", null, RegistryValueOptions.DoNotExpandEnvironmentNames)
                    ?.ToString() switch { "1" => true, "0" => false, _ => null };
        }
        catch (Exception ex) when (ProviderError(ex)) { }
        try { audit.ReadPolicy(Math.Min(seconds, 3), joined); }
        catch (Exception ex) when (ProviderError(ex)) { }

        var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        bool Expired() => clock.Elapsed.TotalSeconds >= seconds;
        if (Expired()) return audit;
        audit._security = "read";
        // Separate queries prevent frequent account edits from crowding out older policy events.
        foreach (var (id, limit) in new[] { (4739, 64), (4720, 256), (4738, 256) })
        {
            if (Expired()) { audit._security = "limited"; break; }
            try
            {
                var filter = $"*[System[Provider[@Name='Microsoft-Windows-Security-Auditing'] and EventID={id}]]";
                var count = 0;
                foreach (var xml in WindowsEventReader.Read("Security", filter).Take(limit + 1))
                {
                    if (++count > limit || Expired()) { audit._security = "limited"; break; }
                    audit.AddEvent(xml, now);
                }
            }
            catch (Exception ex) when (ProviderError(ex)) { audit._security = "unavailable"; break; }
        }
        if (Expired()) return audit;
        try
        {
            const string channel = "Microsoft-Windows-LAPS/Operational";
            foreach (var ids in new[] { "EventID=10020", "EventID=10004 or EventID=10005" })
            {
                var xml = WindowsEventReader.Read(channel, $"*[System[{ids}]]").FirstOrDefault();
                if (xml is not null) audit.AddEvent(xml, now);
            }
            audit._laps = "read";
        }
        catch (Exception ex) when (ProviderError(ex)) { }
        return audit;
    }

    private static bool ProviderError(Exception ex) => ex is Win32Exception or IOException
        or UnauthorizedAccessException or System.Security.SecurityException or System.Xml.XmlException;

    // Export, never configure. Restrict the temporary directory before secedit writes any data.
    private void ReadPolicy(int seconds, bool joined)
    {
        using var identity = WindowsIdentity.GetCurrent();
        if (identity.User is not { } owner) return;
        var acl = new DirectorySecurity();
        acl.SetAccessRuleProtection(true, false);
        acl.AddAccessRule(new FileSystemAccessRule(owner, FileSystemRights.FullControl,
            InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
        var folder = new DirectoryInfo(Path.Combine(Path.GetTempPath(), $"hub-policy-{Guid.NewGuid():N}"));
        folder.Create(acl);
        var file = Path.Combine(folder.FullName, "policy.inf");
        var log = Path.Combine(folder.FullName, "export.log");
        try
        {
            var arguments = new List<string> { "/export" };
            // On standalone Windows /mergedpolicy can succeed with an empty template.
            if (joined) arguments.Add("/mergedpolicy");
            arguments.AddRange(["/cfg", file, "/areas", "SECURITYPOLICY", "/log", log, "/quiet"]);
            var result = ProcessRunner.RunResult(Path.Combine(Environment.SystemDirectory, "secedit.exe"), arguments, seconds);
            if (result.ExitCode == 0) ParsePolicy(File.ReadLines(file).Take(256));
        }
        finally
        {
            File.Delete(file);
            File.Delete(log);
            folder.Delete();
        }
    }

    internal void ParsePolicy(IEnumerable<string> lines)
    {
        var systemAccess = false;
        foreach (var line in lines)
        {
            var part = line.Trim();
            if (part.StartsWith('['))
            {
                if (systemAccess) break;
                systemAccess = part.Equals("[System Access]", StringComparison.OrdinalIgnoreCase);
                continue;
            }
            if (!systemAccess) continue;
            var pair = part.Split('=', 2, StringSplitOptions.TrimEntries);
            if (pair.Length != 2 || pair[0] is not ("MinimumPasswordLength" or "PasswordComplexity"
                or "MinimumPasswordAge" or "MaximumPasswordAge" or "PasswordHistorySize" or "LockoutBadCount"
                or "LockoutDuration" or "ResetLockoutCount")) continue;
            if (!int.TryParse(pair[1], NumberStyles.Integer, CultureInfo.InvariantCulture, out var value)) continue;
            if (value == -1 && pair[0] == "MaximumPasswordAge") value = 0;
            if (value is >= 0 and <= 65535) _settings[pair[0]] = value;
        }
    }

    internal void AddEvent(string xml, long now)
    {
        var root = XElement.Parse(xml);
        var ns = root.Name.Namespace;
        var system = root.Element(ns + "System");
        if (!DateTimeOffset.TryParse((string?)system?.Element(ns + "TimeCreated")?.Attribute("SystemTime"),
            CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var date)) return;
        var at = date.ToUnixTimeSeconds();
        if (at <= 0 || at > now) return;
        var id = (string?)system?.Element(ns + "EventID");
        var provider = (string?)system?.Element(ns + "Provider")?.Attribute("Name");
        if (provider == "Microsoft-Windows-LAPS")
        {
            if (id == "10020") _rotation = at;
            if (id is "10004" or "10005") { _cycle = at; _cycleOk = id == "10004"; }
            return;
        }
        if (provider != "Microsoft-Windows-Security-Auditing") return;
        var data = root.Element(ns + "EventData")?.Elements(ns + "Data");
        string? Field(string name) => data?.FirstOrDefault(x => (string?)x.Attribute("Name") == name)?.Value.Trim();
        if (id == "4739")
        {
            // 4739 also covers lockout and logoff rules. Only retain password attributes.
            string[] known = ["MinPasswordLength", "PasswordProperties", "MinPasswordAge", "MaxPasswordAge", "PasswordHistoryLength"];
            var fields = known.Where(name => Field(name) is not (null or "" or "-")).ToArray();
            if (fields.Length > 0 && _changes.Count < 10) _changes.Add(new { at, fields });
            return;
        }
        if (id is not ("4720" or "4738") || Field("TargetSid") is not { Length: > 0 } sid) return;
        if (!Accounts.TryGetValue(sid, out var history)) Accounts[sid] = history = new History();
        if (id == "4720") history.Created ??= at;
        else if (history.Changes.Count < 5 && !history.Changes.Contains(at)) history.Changes.Add(at);
    }
}
