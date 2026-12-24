using System.ComponentModel;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Xml.Linq;

namespace Hub.Agent.Core.Inventory.Collectors;

internal static class WindowsStabilityCollector
{
    private const int Limit = 12;
    private const int Week = 7 * 86400;
    private const string Filter = "*[System[TimeCreated[timediff(@SystemTime) <= 604800000] and " +
        "((Provider[@Name='Microsoft-Windows-Kernel-Power'] and EventID=41) or " +
        "(Provider[@Name='Microsoft-Windows-WER-SystemErrorReporting'] and EventID=1001))]]";

    internal static Dictionary<string, object?> Collect() => Build(WindowsEventReader.Read("System", Filter), DateTimeOffset.UtcNow.ToUnixTimeSeconds());

    internal static Dictionary<string, object?> Build(IEnumerable<string> records, long now)
    {
        // IDs 41 and 1001 can describe the same restart. Keep log entries, not an incident count.
        var events = new List<Dictionary<string, object?>>();
        var seen = new HashSet<(int, long)>();
        var truncated = false;
        foreach (var record in records.Take(Limit + 1))
        {
            var root = XElement.Parse(record);
            var ns = root.Name.Namespace;
            var system = root.Element(ns + "System") ?? throw new InvalidDataException();
            var provider = (string?)system.Element(ns + "Provider")?.Attribute("Name");
            var id = (int?)system.Element(ns + "EventID");
            if ((provider, id) is not (("Microsoft-Windows-Kernel-Power", 41) or ("Microsoft-Windows-WER-SystemErrorReporting", 1001))) continue;
            var created = (string?)system.Element(ns + "TimeCreated")?.Attribute("SystemTime");
            if (!DateTimeOffset.TryParse(created, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var time))
                throw new InvalidDataException();
            var at = time.ToUnixTimeSeconds();
            if (at > now || at < now - Week || !seen.Add((id.Value, at))) continue;
            if (events.Count == Limit) { truncated = true; break; }
            var item = new Dictionary<string, object?> { ["id"] = id.Value, ["at"] = at };
            var code = root.Element(ns + "EventData")?.Elements(ns + "Data")
                .FirstOrDefault(node => (string?)node.Attribute("Name") == "BugcheckCode")?.Value;
            if (id == 41 && uint.TryParse(code, NumberStyles.None, CultureInfo.InvariantCulture, out var value) && value != 0)
                item["bugcheck"] = $"0x{value:X8}";
            events.Add(item);
        }
        return new() { ["collected_at"] = now, ["events"] = events, ["truncated"] = truncated };
    }

}

internal static class WindowsEventReader
{
    internal static IEnumerable<string> Read(string channel, string filter)
    {
        const int channelPath = 1, newestFirst = 0x200, renderXml = 1, noMoreItems = 259;
        var query = EvtQuery(IntPtr.Zero, channel, filter, channelPath | newestFirst);
        if (query == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        try
        {
            var buffer = new char[32768];
            while (true)
            {
                if (!EvtNext(query, 1, out var entry, 250, 0, out _))
                {
                    var error = Marshal.GetLastWin32Error();
                    if (error == noMoreItems) yield break;
                    throw new Win32Exception(error);
                }
                try
                {
                    if (!EvtRender(IntPtr.Zero, entry, renderXml, buffer.Length * sizeof(char), buffer, out var bytes, out _))
                        throw new Win32Exception(Marshal.GetLastWin32Error());
                    yield return new string(buffer, 0, bytes / sizeof(char) - 1);
                }
                finally { EvtClose(entry); }
            }
        }
        finally { EvtClose(query); }
    }

    [DllImport("wevtapi.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern IntPtr EvtQuery(IntPtr session, string path, string query, int flags);
    [DllImport("wevtapi.dll", SetLastError = true)]
    private static extern bool EvtNext(IntPtr query, int count, out IntPtr entry, int timeout, int flags, out int returned);
    [DllImport("wevtapi.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern bool EvtRender(IntPtr context, IntPtr entry, int flags, int size, [Out] char[] buffer, out int used, out int properties);
    [DllImport("wevtapi.dll")]
    private static extern bool EvtClose(IntPtr handle);
}
