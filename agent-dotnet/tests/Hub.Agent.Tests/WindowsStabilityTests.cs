using System.Text.Json;
using Hub.Agent.Core.Inventory;
using Hub.Agent.Core.Inventory.Collectors;
using Xunit;

namespace Hub.Agent.Tests;

public sealed class WindowsStabilityTests
{
    private const long Now = 1800000000;
    private static string Event(long at, string provider = "Microsoft-Windows-Kernel-Power", int id = 41, string code = "159") =>
        $"<Event xmlns='http://schemas.microsoft.com/win/2004/08/events/event'><System><Provider Name='{provider}'/><EventID>{id}</EventID><TimeCreated SystemTime='{DateTimeOffset.FromUnixTimeSeconds(at):O}'/></System><EventData><Data Name='BugcheckCode'>{code}</Data><Data Name='param2'>private-path</Data></EventData></Event>";

    [Fact]
    public void OnlyRecentSystemEvidenceSurvivesWithoutTextOrDuplicateRecords()
    {
        var result = WindowsStabilityCollector.Build(new[] { Event(Now), Event(Now), Event(Now - 1, code: "0"),
            Event(Now - 2, "Microsoft-Windows-WER-SystemErrorReporting", 1001), Event(Now, "Other"),
            Event(Now + 1), Event(Now - 604801), Event(Now - 3, id: 1001) }, Now);
        var json = JsonSerializer.SerializeToElement(result);
        Assert.DoesNotContain("private-path", json.ToString());
        Assert.False(json.GetProperty("truncated").GetBoolean());
        var events = json.GetProperty("events");
        Assert.Equal(3, events.GetArrayLength());
        Assert.Equal("0x0000009F", events[0].GetProperty("bugcheck").GetString());
        Assert.False(events[1].TryGetProperty("bugcheck", out _));
        Assert.Equal(1001, events[2].GetProperty("id").GetInt32());
        Assert.False(events[2].TryGetProperty("bugcheck", out _));
    }

    [Fact]
    public void ReadsAtMostOneExtraRecordAndFlagsTruncation()
    {
        var input = Enumerable.Range(0, 100).Select(i => i > 12 ? throw new Exception() : Event(Now - i));
        var json = JsonSerializer.SerializeToElement(WindowsStabilityCollector.Build(input, Now));
        Assert.Equal(12, json.GetProperty("events").GetArrayLength());
        Assert.True(json.GetProperty("truncated").GetBoolean());
    }

    [Fact]
    public void FailedLogIsNotAnEmptyLogAndDoesNotDropOsData()
    {
        var os = new Dictionary<string, object?> { ["caption"] = "Windows" };
        var payload = new Dictionary<string, object?> { ["os_info"] = os };
        var runtime = new Dictionary<string, object?>();
        var sections = new SnapshotSections(payload, runtime, _ => { }, TimeSpan.FromSeconds(3));
        sections.Add("windows_stability", () => WindowsStabilityCollector.Build(new[] { "bad xml" }, Now), target: os);
        Assert.DoesNotContain("windows_stability", os);
        Assert.Contains("collector_skipped", runtime);
        Assert.Equal("Windows", os["caption"]);
        sections.Add("windows_stability", () => WindowsStabilityCollector.Build(Array.Empty<string>(), Now), target: os);
        Assert.DoesNotContain("windows_stability", payload);
        Assert.Equal(0, JsonSerializer.SerializeToElement(os["windows_stability"]).GetProperty("events").GetArrayLength());
    }
}
