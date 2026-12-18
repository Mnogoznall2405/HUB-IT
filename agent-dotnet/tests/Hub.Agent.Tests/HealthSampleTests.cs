using System.Text.Json;
using Hub.Agent.Core.Inventory;
using Hub.Agent.Core.Inventory.Collectors;
using Xunit;

namespace Hub.Agent.Tests;

public sealed class HealthSampleTests
{
    [Fact]
    public void IdleCpuAndMissingCounterAreDifferentObservations()
    {
        (ulong, ulong, ulong) start = (20, 100, 40);
        Assert.Null(Native.CpuUsage(null, start));
        Assert.Null(Native.CpuUsage(start, null));
        Assert.Null(Native.CpuUsage(start, start));
        Assert.Null(Native.CpuUsage(start, (21, 99, 41)));
        Assert.Null(Native.CpuUsage(start, (30, 101, 41)));
        Assert.Equal(0d, Native.CpuUsage(start, (30, 110, 40)));
        Assert.Equal(100d, Native.CpuUsage(start, (20, 101, 44)));
        Assert.Equal(66.7, Native.CpuUsage(start, (21, 102, 41)));
    }

    [Fact]
    public void MissingMemoryDoesNotInventAnEmptyMachine()
    {
        var missing = Native.MemoryUsage(0, 0);
        var sample = new HealthCollector.Sample(12, 0, missing.Percent, missing.TotalBytes, 1700000000);
        var health = JsonSerializer.SerializeToElement(HealthCollector.Health(sample));
        Assert.Null(sample.TotalRamGb);
        Assert.Equal(JsonValueKind.Null, health.GetProperty("ram_used_percent").ValueKind);
        Assert.Equal(0, health.GetProperty("cpu_load_percent").GetDouble());
        Assert.Equal(12, health.GetProperty("uptime_seconds").GetInt64());
        Assert.Null(Native.MemoryUsage(8, 9).Percent);
        Assert.Equal(0d, Native.MemoryUsage(8, 8).Percent);
        Assert.Equal(100d, Native.MemoryUsage(8, 0).Percent);
        Assert.Equal(66.7, Native.MemoryUsage(12, 4).Percent);
    }
}
