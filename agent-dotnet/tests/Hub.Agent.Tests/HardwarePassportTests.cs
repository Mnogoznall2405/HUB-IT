using System.Text.Json;
using Hub.Agent.Core.Inventory;
using Hub.Agent.Core.Inventory.Collectors;
using Xunit;

namespace Hub.Agent.Tests;

public sealed class HardwarePassportTests
{
    [Fact]
    public void PassportKeepsUnknownsAndInconsistentSlotsWithoutLeakingProviderIdentity()
    {
        var calls = new List<(string Scope, string Query)>();
        List<Dictionary<string, object?>> Query(string scope, string sql)
        {
            calls.Add((scope, sql));
            if (sql.Contains("Win32_BaseBoard")) return Rows(Row(("Manufacturer", "Fixture"), ("Product", "Board")));
            if (sql.Contains("Win32_BIOS")) return Rows(Row(("Manufacturer", "Fixture"), ("SMBIOSBIOSVersion", "1.2")));
            if (sql.Contains("Win32_PhysicalMemoryArray")) return Rows(Row(("MemoryDevices", 1)));
            if (sql.Contains("Win32_PhysicalMemory"))
                return Rows(Row(("Capacity", 4096), ("DeviceLocator", "A"), ("SMBIOSMemoryType", 26), ("ConfiguredClockSpeed", 3200)),
                    Row(("Capacity", 0), ("DeviceLocator", "B"), ("SMBIOSMemoryType", 0)));
            if (sql.Contains("Win32_VideoController")) return Rows(Row(("Name", "GPU"), ("AdapterRAM", 0)));
            if (sql.Contains("Win32_Battery")) return Rows(Row(("Name", "Battery"), ("EstimatedChargeRemaining", 50), ("BatteryStatus", 2)));
            if (sql.Contains("Win32_Printer")) return Rows(Row(("Name", "Printer"), ("Default", true), ("WorkOffline", false), ("PrinterStatus", 3)));
            if (sql.Contains("Win32_Service")) return Rows(Row(("State", "Running")));
            if (sql.Contains("PrintQueue")) return Rows(Row(("Jobs", 0)));
            if (sql.Contains("BatteryStaticData")) return Rows(Row(("InstanceName", "private-instance-a"), ("DesignedCapacity", 100)));
            if (sql.Contains("BatteryFullChargedCapacity")) return Rows(Row(("InstanceName", "private-instance-a"), ("FullChargedCapacity", 80)));
            throw new InvalidOperationException();
        }

        var result = HardwarePassportCollector.Collect(Query);
        Assert.Equal("Fixture Board", result["board"]);
        Assert.Equal("Fixture 1.2", result["bios"]);
        Assert.Equal(1L, result["ram_slots_total"]);
        Assert.Equal(2L, result["ram_slots_used"]);
        Assert.Null(result["ram_slots_free"]);
        var modules = Assert.IsType<List<Dictionary<string, object?>>>(result["ram_modules"]);
        Assert.Equal("DDR4", modules[0]["type"]);
        Assert.Equal(3200L, modules[0]["speed_mhz"]);
        Assert.Null(modules[1]["type"]);
        Assert.Null(modules[1]["capacity_bytes"]);
        Assert.Equal(80.0, result["battery_health_percent"]);
        Assert.Equal(0L, result["print_jobs"]);
        Assert.Equal("Running", result["spooler_state"]);
        var serialized = JsonSerializer.Serialize(result);
        Assert.DoesNotContain("private-instance-a", serialized);
        Assert.DoesNotContain("InstanceName", serialized);
        Assert.Equal(11, calls.Count);
        Assert.All(calls.Where(call => call.Query.Contains("BatteryStaticData") || call.Query.Contains("BatteryFullChargedCapacity")),
            call => Assert.Equal(Wmi.WmiNamespace, call.Scope));
        Assert.DoesNotContain(calls, call => call.Query.Contains("Win32_PrintJob") || call.Query.Contains("Document") || call.Query.Contains("Owner"));
    }

    [Theory]
    [InlineData(0, "battery-a")]
    [InlineData(120, "battery-a")]
    [InlineData(80, "battery-b")]
    public void BatteryHealthRequiresMatchingSensibleCapacities(int full, string name)
    {
        var result = HardwarePassportCollector.Collect((scope, sql) =>
        {
            if (sql.Contains("BatteryStaticData")) return Rows(Row(("InstanceName", "battery-a"), ("DesignedCapacity", 100)));
            if (sql.Contains("BatteryFullChargedCapacity")) return Rows(Row(("InstanceName", name), ("FullChargedCapacity", full)));
            return new List<Dictionary<string, object?>>();
        });
        Assert.Null(result["battery_health_percent"]);
        Assert.Null(result["ram_slots_total"]);
        Assert.Null(result["ram_slots_used"]);
        Assert.Null(result["print_jobs"]);
    }

    [Fact]
    public void MissingProviderDoesNotDiscardOtherSectionsAndListsAreBounded()
    {
        var result = HardwarePassportCollector.Collect((scope, sql) =>
        {
            if (sql.Contains("Win32_BIOS")) throw new InvalidOperationException();
            if (sql.Contains("Win32_Printer"))
                return Enumerable.Range(0, 100).Select(index => Row(("Name", $"Printer-{index}"))).ToList();
            return new List<Dictionary<string, object?>>();
        });
        Assert.Null(result["bios"]);
        Assert.Equal(64, Assert.IsType<List<Dictionary<string, object?>>>(result["printers"]).Count);
    }

    [Fact]
    public async Task WorkerReturnsImmediatelyWhenBusyAndConsumesOneResult()
    {
        var pending = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var calls = 0;
        var expected = new Dictionary<string, object?> { ["board"] = "fixture" };
        var worker = new HardwarePassportWorker(() =>
        {
            Interlocked.Increment(ref calls);
            pending.Task.GetAwaiter().GetResult();
            return expected;
        });
        var first = worker.Start();
        Assert.Same(first, worker.Start());
        Assert.Null(worker.Take(first, TimeSpan.Zero));
        pending.SetResult();
        await first.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Same(expected, worker.Take(first, TimeSpan.Zero));
        Assert.Null(worker.Take(first, TimeSpan.Zero));
        var second = worker.Start();
        await second.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(2, calls);
        Assert.Same(expected, worker.Take(second, TimeSpan.Zero));
    }

    private static Dictionary<string, object?> Row(params (string Key, object? Value)[] items)
        => items.ToDictionary(item => item.Key, item => item.Value, StringComparer.OrdinalIgnoreCase);

    private static List<Dictionary<string, object?>> Rows(params Dictionary<string, object?>[] rows) => rows.ToList();
}
