using System.Text.Json;
using Hub.Agent.Core.Configuration;
using Hub.Agent.Core.Inventory;
using Hub.Agent.Core.Inventory.Collectors;
using Xunit;

namespace Hub.Agent.Tests;

public sealed class SecurityCollectorTests
{
    [Fact]
    public void BoundedMembershipUsesSingleGroupAndOneVolumeSnapshot()
    {
        var provider = new FakeProvider();
        var timings = new SecurityTimings();
        var budget = 0;
        var names = JsonSerializer.Serialize(new[] { " Ωmega ", "beta", "Alpha", "alpha" });

        var security = SecurityCollector.Collect(
            new AgentConfig(),
            timings,
            provider.Query,
            seconds =>
            {
                budget = seconds;
                return (0, names, string.Empty);
            },
            (_, _, _) => null);

        Assert.Equal(6, budget);
        Assert.Equal(1, provider.VolumeReads);
        Assert.Equal(1, provider.AntivirusReads);
        Assert.Equal(1, provider.FirewallReads);
        Assert.Equal(1, provider.DefenderReads);
        Assert.Equal(1, provider.TpmReads);

        var bitlocker = Assert.IsType<Dictionary<string, object?>>(security["bitlocker"]);
        Assert.Equal("On", bitlocker["system_drive_protection"]);
        Assert.Equal("FullyEncrypted", bitlocker["system_drive_status"]);
        var volumes = Assert.IsType<List<Dictionary<string, object?>>>(security["bitlocker_volumes"]);
        Assert.Equal(2, volumes.Count);
        Assert.Equal("C:\\", volumes[0]["mount"]);
        Assert.Equal("D:\\", volumes[1]["mount"]);
        Assert.Equal("On", volumes[0]["protection"]);
        Assert.Equal("FullyEncrypted", volumes[0]["status"]);

        Assert.Equal(new[] { "Alpha", "beta", "Ωmega" }, Assert.IsType<List<string>>(security["local_admins"]));
        Assert.Contains("firewall", security);

        var runtime = new Dictionary<string, object?>();
        timings.CopyTo(runtime);
        Assert.False(runtime.ContainsKey("security_pending"));
        var elapsed = Assert.IsType<Dictionary<string, long>>(runtime["security_ms"]);
        Assert.Equal(
            new[] { "antivirus", "bitlocker", "defender", "firewall", "local_admins", "tpm" },
            elapsed.Keys.OrderBy(key => key, StringComparer.Ordinal));
        Assert.All(elapsed.Values, value => Assert.True(value >= 0));
    }

    [Fact]
    public void DisabledPostureSkipsMembershipAndOptionalProviders()
    {
        var provider = new FakeProvider();
        var timings = new SecurityTimings();
        var membershipCalls = 0;

        var security = SecurityCollector.Collect(
            new AgentConfig { SecurityPostureEnabled = false },
            timings,
            provider.Query,
            _ =>
            {
                membershipCalls++;
                return (0, "[]", string.Empty);
            },
            (_, _, _) => null);

        Assert.Equal(0, membershipCalls);
        Assert.Equal(1, provider.VolumeReads);
        Assert.Equal(0, provider.FirewallReads);
        Assert.Equal(0, provider.DefenderReads);
        Assert.Equal(0, provider.TpmReads);
        Assert.DoesNotContain("local_admins", security);
        Assert.DoesNotContain("bitlocker_volumes", security);

        var runtime = new Dictionary<string, object?>();
        timings.CopyTo(runtime);
        var elapsed = Assert.IsType<Dictionary<string, long>>(runtime["security_ms"]);
        Assert.Equal(new[] { "antivirus", "bitlocker" }, elapsed.Keys.OrderBy(key => key, StringComparer.Ordinal));
    }

    [Fact]
    public void EmptyMembershipIsAuthoritativeAndUsesConfiguredFiveSecondBudget()
    {
        var provider = new FakeProvider();
        var budget = 0;

        var security = SecurityCollector.Collect(
            new AgentConfig { RunCommandTimeoutSec = 5 },
            new SecurityTimings(),
            provider.Query,
            seconds =>
            {
                budget = seconds;
                return (0, "[]", string.Empty);
            },
            (_, _, _) => null);

        Assert.Equal(5, budget);
        Assert.Empty(Assert.IsType<List<string>>(security["local_admins"]));
    }

    [Theory]
    [MemberData(nameof(MembershipFailures))]
    public void FailedMembershipOmitsWholeSecuritySectionWithoutRawOutput(
        int exitCode,
        string stdout,
        string stderr,
        string sensitive)
    {
        var provider = new FakeProvider();
        var payload = new Dictionary<string, object?>();
        var runtime = new Dictionary<string, object?>();
        var warnings = new List<string>();
        var sections = new SnapshotSections(payload, runtime, warnings.Add, TimeSpan.FromSeconds(3));

        var result = sections.Add<Dictionary<string, object?>>("security_fixture", () => SecurityCollector.Collect(
            new AgentConfig(),
            new SecurityTimings(),
            provider.Query,
            _ => (exitCode, stdout, stderr),
            (_, _, _) => null));

        Assert.Null(result);
        Assert.DoesNotContain("security_fixture", payload);
        var warning = Assert.Single(warnings);
        Assert.DoesNotContain("security_fixture sensitive", warning, StringComparison.OrdinalIgnoreCase);
        if (sensitive.Length > 0)
        {
            Assert.DoesNotContain(sensitive, warning, StringComparison.OrdinalIgnoreCase);
        }
    }

    [Fact]
    public async Task PendingStageTimingIsCopiedAsAFrozenSnapshot()
    {
        var provider = new FakeProvider { BlockFirewall = true };
        var timings = new SecurityTimings();
        var collect = Task.Run(() => SecurityCollector.Collect(
            new AgentConfig(),
            timings,
            provider.Query,
            _ => (0, "[]", string.Empty),
            (_, _, _) => null));

        try
        {
            Assert.True(provider.FirewallEntered.Wait(TimeSpan.FromSeconds(5)));
            await Task.Delay(20);
            var runtime = new Dictionary<string, object?>();
            timings.CopyTo(runtime);

            Assert.Equal("firewall", runtime["security_pending"]);
            var frozen = Assert.IsType<Dictionary<string, long>>(runtime["security_ms"]);
            Assert.True(frozen["firewall"] >= 0);
            var pendingElapsed = frozen["firewall"];

            provider.ReleaseFirewall.Set();
            var security = await collect.WaitAsync(TimeSpan.FromSeconds(5));
            Assert.Contains("local_admins", security);
            Assert.Equal(pendingElapsed, frozen["firewall"]);
            Assert.DoesNotContain("local_admins", frozen.Keys);
        }
        finally
        {
            provider.ReleaseFirewall.Set();
            if (!collect.IsCompleted)
            {
                await collect.WaitAsync(TimeSpan.FromSeconds(5));
            }
        }
    }

    public static IEnumerable<object[]> MembershipFailures()
    {
        yield return new object[] { 1, string.Empty, "sensitive command output", "sensitive command output" };
        yield return new object[] { 0, "not-json-sensitive", string.Empty, "not-json-sensitive" };
        yield return new object[] { 0, " ", string.Empty, string.Empty };
        yield return new object[] { 0, "null", string.Empty, string.Empty };
        yield return new object[] { 0, "[\" \"]", string.Empty, string.Empty };
        yield return new object[] { -1, string.Empty, "timeout", string.Empty };
    }

    private sealed class FakeProvider
    {
        internal int AntivirusReads;
        internal int VolumeReads;
        internal int FirewallReads;
        internal int DefenderReads;
        internal int TpmReads;
        internal bool BlockFirewall;
        internal readonly ManualResetEventSlim FirewallEntered = new();
        internal readonly ManualResetEventSlim ReleaseFirewall = new();

        internal List<Dictionary<string, object?>> Query(string scope, string query)
        {
            if (query.Contains("Win32_GroupUser", StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidOperationException("broad group lookup");
            }

            if (scope == Wmi.VolumeEncryption)
            {
                VolumeReads++;
                return new List<Dictionary<string, object?>>
                {
                    new() { ["DriveLetter"] = "C:", ["ProtectionStatus"] = 1L, ["ConversionStatus"] = 1L },
                    new() { ["DriveLetter"] = "D:", ["ProtectionStatus"] = 0L, ["ConversionStatus"] = 0L },
                };
            }

            if (scope == Wmi.SecurityCenter2)
            {
                AntivirusReads++;
                return new List<Dictionary<string, object?>>();
            }

            if (scope == Wmi.StandardCimv2)
            {
                FirewallReads++;
                if (BlockFirewall)
                {
                    FirewallEntered.Set();
                    ReleaseFirewall.Wait(TimeSpan.FromSeconds(10));
                }

                return new List<Dictionary<string, object?>>
                {
                    new() { ["Name"] = "Domain", ["Enabled"] = 1L },
                };
            }

            if (scope == Wmi.Defender)
            {
                DefenderReads++;
                return new List<Dictionary<string, object?>>();
            }

            if (scope == Wmi.Tpm)
            {
                TpmReads++;
                return new List<Dictionary<string, object?>>();
            }

            throw new InvalidOperationException("unexpected provider");
        }
    }
}
