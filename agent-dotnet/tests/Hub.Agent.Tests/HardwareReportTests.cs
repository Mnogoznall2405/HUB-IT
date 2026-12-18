using System.Text.Json;
using Hub.Agent.Core.Inventory.Collectors;
using Xunit;
using Row = System.Collections.Generic.Dictionary<string, object?>;

namespace Hub.Agent.Tests;

public sealed class HardwareReportTests
{
    private static List<Row> Disks(List<Row> drives, List<Row> counters) => DiskCollector.PhysicalDisks((_, sql) =>
        sql.Contains("MSFT_PhysicalDisk") ? drives : sql.Contains("MSFT_StorageReliabilityCounter") ? counters : []);

    [Fact]
    public void UnidentifiedDiskDoesNotInheritDriveZeroCounters()
    {
        var drives = Disks([new() { ["FriendlyName"] = "A" }, new() { ["FriendlyName"] = "B", ["DeviceId"] = "0" }],
            [new() { ["DeviceId"] = "PHYSICALDRIVE0", ["Wear"] = 95, ["Temperature"] = 70, ["ReadErrorsTotal"] = 0UL, ["WriteErrorsUncorrected"] = 3UL }]);
        Assert.Null(drives[0]["wear_out_percentage"]);
        Assert.Null(drives[0]["temperature"]);
        Assert.Equal(95L, drives[1]["wear_out_percentage"]);
        var info = Assert.IsType<Row>(drives[1]["extended_info"]);
        Assert.Equal(0L, info["read_errors_total"]);
        Assert.Equal(3L, info["write_errors_uncorrected"]);
        Assert.Null(info["write_errors_total"]);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void DuplicateIdsOnEitherSidePreventCounterAttribution(bool duplicateDrive)
    {
        var drives = new List<Row> { new() { ["FriendlyName"] = "A", ["DeviceId"] = "7" } };
        var counters = new List<Row> { new() { ["DeviceId"] = "7", ["Temperature"] = 72 } };
        if (duplicateDrive) drives.Add(new() { ["FriendlyName"] = "B", ["DeviceId"] = "PHYSICALDRIVE7" });
        else counters.Add(new() { ["DeviceId"] = "PHYSICALDRIVE7", ["Temperature"] = 12 });
        var result = Disks(drives, counters);
        Assert.Equal(drives.Count, result.Count);
        Assert.All(result, d => Assert.Null(d["temperature"]));
    }

    [Fact]
    public void InvalidCountersAreNotReportedAsMeasurements()
    {
        var disk = Assert.Single(Disks([new() { ["FriendlyName"] = "SSD", ["DeviceId"] = "1" }],
            [new() { ["DeviceId"] = "1", ["Wear"] = 255, ["Temperature"] = 255, ["PowerOnHours"] = uint.MaxValue,
                ["StartStopCycleCount"] = -1, ["ReadErrorsUncorrected"] = ulong.MaxValue, ["WriteErrorsTotal"] = false }]));
        Assert.Null(disk["temperature"]);
        Assert.Null(disk["wear_out_percentage"]);
        var info = Assert.IsType<Row>(disk["extended_info"]);
        foreach (var name in new[] { "power_on_hours", "start_stop_cycle_count", "read_errors_uncorrected", "write_errors_total" })
            Assert.Null(info[name]);
    }

    [Fact]
    public void OnlySystemMemorySlotsAndValidSpeedsAreCounted()
    {
        var passport = HardwarePassportCollector.Collect((_, sql) =>
        {
            if (sql.Contains("Win32_PhysicalMemoryArray")) return [new() { ["Use"] = 3, ["MemoryDevices"] = 4 }, new() { ["Use"] = 4, ["MemoryDevices"] = 8 }];
            if (sql.Contains("Win32_PhysicalMemory")) return [new() { ["Manufacturer"] = " Test ", ["PartNumber"] = " ABC ", ["Speed"] = 3200, ["ConfiguredClockSpeed"] = 65535 }];
            return [];
        });
        Assert.Equal(4L, passport["ram_slots_total"]);
        Assert.Equal(3L, passport["ram_slots_free"]);
        var module = Assert.Single(Assert.IsType<List<Row>>(passport["ram_modules"]));
        Assert.Equal("Test", module["manufacturer"]);
        Assert.Equal("ABC", module["part_number"]);
        Assert.Equal(3200L, module["speed_mhz"]);
    }

    [Theory]
    [InlineData(0, true)]
    [InlineData(0x40000000, false)]
    public void BatteryCapacityUnitsAreNotGuessed(int flags, bool absolute)
    {
        var data = HardwarePassportCollector.Collect((_, sql) =>
        {
            if (sql.Contains("BatteryStaticData")) return [new() { ["InstanceName"] = "private", ["Capabilities"] = flags, ["DesignedCapacity"] = 50000 }];
            if (sql.Contains("BatteryFullChargedCapacity")) return [new() { ["InstanceName"] = "PRIVATE", ["FullChargedCapacity"] = 35000 }];
            return [];
        });
        Assert.Equal(70d, data["battery_health_percent"]);
        Assert.Equal(30d, data["battery_wear_percent"]);
        Assert.Equal(absolute ? 50000L : (long?)null, data["battery_design_capacity_mwh"]);
        Assert.Equal(absolute ? 35000L : (long?)null, data["battery_full_charge_capacity_mwh"]);
        Assert.DoesNotContain("private", JsonSerializer.Serialize(data));
    }

    [Fact]
    public void PreferredTimingIsPerMonitorAndNeverGuessedFromInvalidEdid()
    {
        var edid = new byte[128];
        Array.Fill(edid, (byte)255, 1, 6);
        edid[18] = 1; edid[19] = 4; edid[24] = 2;
        edid[54] = 2; edid[55] = 58;
        edid[56] = 128; edid[58] = 0x70;
        edid[59] = 56; edid[61] = 0x40;
        edid[127] = unchecked((byte)-edid.Sum(x => x));
        var invalid = edid.ToArray();
        invalid[56]++;
        var rows = new List<Row> { new() { ["InstanceName"] = "first", ["UserFriendlyName"] = "Panel 27".Select(c => (ushort)c).ToArray() }, new() { ["InstanceName"] = "second" } };
        var monitors = MonitorCollector.Collect(rows, id => id == "first" ? edid : invalid);
        Assert.Equal("Panel 27", monitors[0]["model"]);
        Assert.Equal("1920x1080", monitors[0]["preferred_resolution"]);
        Assert.Null(monitors[1]["preferred_resolution"]);
        Assert.Null(monitors[1]["model"]);
        Assert.DoesNotContain("InstanceName", JsonSerializer.Serialize(monitors));
    }
}
