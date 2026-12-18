using System.Net.NetworkInformation;
using Hub.Agent.Core.Inventory;
using Hub.Agent.Core.Inventory.Collectors;
using Hub.Agent.Core.Support;
using Xunit;

namespace Hub.Agent.Tests;

public sealed class InventoryIdentityTests : IDisposable
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), "identity-fixture-" + Guid.NewGuid().ToString("N"));

    [Fact]
    public void PhysicalAdapterWinsRegardlessOfHyperVEnumerationOrder()
    {
        var physical = ("Ethernet", "Intel Ethernet", NetworkInterfaceType.Ethernet, PhysicalAddress.Parse("001122334455"));
        var hyperV = ("vEthernet (Default Switch)", "Hyper-V Virtual Ethernet Adapter", NetworkInterfaceType.Ethernet, PhysicalAddress.Parse("00155D334455"));
        Assert.Equal("00-11-22-33-44-55", HostCollector.SelectObservedMac(new[] { hyperV, physical }));
        Assert.Equal("00-11-22-33-44-55", HostCollector.SelectObservedMac(new[] { physical, hyperV }));
    }

    [Fact]
    public void ConcurrentEnrollmentAndLaterAdapterChangesPreserveIdentity()
    {
        var paths = new AgentPaths(_root).EnsureWritable();
        var values = new InventoryIdentity?[24];
        Parallel.For(0, values.Length, i => values[i] = InventoryIdentity.Resolve(paths, "00-11-22-33-44-55", true));
        var first = Assert.IsType<InventoryIdentity>(values[0]);
        Assert.All(values, value => Assert.Equal(first, value));
        var reopened = InventoryIdentity.Resolve(new AgentPaths(_root), "02-AA-BB-CC-DD-EE", true);
        Assert.Equal(first, reopened);
        Assert.Equal(first, InventoryIdentity.Resolve(new AgentPaths(_root), "", true));
        var runtime = new Dictionary<string, object?>();
        InventoryIdentity.Apply(runtime, first, "02-AA-BB-CC-DD-EE", null);
        Assert.Equal("02-AA-BB-CC-DD-EE", runtime["observed_mac_address"]);
        InventoryIdentity.Apply(runtime, first, "", null);
        Assert.Equal("", runtime["observed_mac_address"]);
        Assert.Equal("00-11-22-33-44-55", first.AnchorMac);
    }

    [Fact]
    public void DryRunDoesNotCreateAnIdentityAndInvalidFileIsNeverReplaced()
    {
        var paths = new AgentPaths(_root);
        Assert.Null(InventoryIdentity.Resolve(paths, "00-11-22-33-44-55", false));
        Assert.False(Directory.Exists(paths.AgentRoot));
        Directory.CreateDirectory(paths.AgentRoot);
        var path = Path.Combine(paths.AgentRoot, "inventory_identity.json");
        const string invalid = "{\"Id\":\"invalid\",\"AnchorMac\":\"00-11-22-33-44-55\"}";
        File.WriteAllText(path, invalid);
        Assert.Throws<InvalidDataException>(() => InventoryIdentity.Resolve(paths, "00-11-22-33-44-55", true));
        Assert.Equal(invalid, File.ReadAllText(path));
    }

    [Fact]
    public void InvalidAdaptersAndHardwarePlaceholdersAreIgnored()
    {
        var paths = new AgentPaths(_root).EnsureWritable();
        Assert.Throws<InvalidDataException>(() => InventoryIdentity.Resolve(paths, "00-00-00-00-00-00", true));
        Assert.Throws<InvalidDataException>(() => InventoryIdentity.Resolve(paths, "01-11-22-33-44-55", true));
        Assert.Throws<InvalidDataException>(() => InventoryIdentity.Resolve(paths, "00-11-22", true));
        var invalid = ("Ethernet", "Adapter", NetworkInterfaceType.Ethernet, PhysicalAddress.Parse("010000000001"));
        Assert.Equal("", HostCollector.SelectObservedMac(new[] { invalid }));
        Assert.Null(InventoryIdentity.HardwareHash(null));
        Assert.Null(InventoryIdentity.HardwareHash("00000000-0000-0000-0000-000000000000"));
        Assert.Null(InventoryIdentity.HardwareHash("ffffffff-ffff-ffff-ffff-ffffffffffff"));
        Assert.NotEqual(InventoryIdentity.HardwareHash("00112233-4455-6677-8899-aabbccddeeff"),
                        InventoryIdentity.HardwareHash("10112233-4455-6677-8899-aabbccddeeff"));
    }

    [Fact]
    public void HardwareReadRecoversOnNextFullWithoutWmiOnHeartbeat()
    {
        string? cache = null;
        var calls = 0;
        string? Read() => ++calls == 1 ? null : new string('a', 64);
        Assert.Null(InventoryIdentity.ResolveHardwareHash(ref cache, true, Read));
        Assert.Null(InventoryIdentity.ResolveHardwareHash(ref cache, false, Read));
        Assert.Equal(new string('a', 64), InventoryIdentity.ResolveHardwareHash(ref cache, true, Read));
        Assert.Equal(cache, InventoryIdentity.ResolveHardwareHash(ref cache, false, Read));
        Assert.Equal(2, calls);
    }

    public void Dispose()
    {
        if (Directory.Exists(_root)) Directory.Delete(_root, true);
    }
}
