namespace Hub.Agent.Core.Inventory.Collectors;

internal static class HardwarePassportCollector
{
    private static readonly HardwarePassportWorker Worker = new(() => Collect(Wmi.Query));

    internal static Task<Dictionary<string, object?>> Start() => Worker.Start();

    internal static Dictionary<string, object?>? Take(Task<Dictionary<string, object?>> task, TimeSpan timeout)
        => Worker.Take(task, timeout);

    internal static Dictionary<string, object?> Collect(Func<string, string, List<Dictionary<string, object?>>> query)
    {
        List<Dictionary<string, object?>> Read(string scope, string sql)
        {
            try { return query(scope, sql); }
            catch (Exception) { return new List<Dictionary<string, object?>>(); }
        }

        var boards = Read(Wmi.CimV2, "SELECT Manufacturer,Product FROM Win32_BaseBoard");
        var bios = Read(Wmi.CimV2, "SELECT Manufacturer,SMBIOSBIOSVersion FROM Win32_BIOS");
        var arrays = Read(Wmi.CimV2, "SELECT MemoryDevices,Use FROM Win32_PhysicalMemoryArray");
        var memory = Read(Wmi.CimV2, "SELECT Capacity,DeviceLocator,SMBIOSMemoryType,ConfiguredClockSpeed,Speed,Manufacturer,PartNumber FROM Win32_PhysicalMemory");
        var graphics = Read(Wmi.CimV2, "SELECT Name,AdapterRAM FROM Win32_VideoController");
        var batteries = Read(Wmi.CimV2, "SELECT Name,EstimatedChargeRemaining,BatteryStatus FROM Win32_Battery");
        var printers = Read(Wmi.CimV2, "SELECT Name,DriverName,Default,WorkOffline,PrinterStatus FROM Win32_Printer");
        var spooler = Read(Wmi.CimV2, "SELECT State FROM Win32_Service WHERE Name='Spooler'");
        var jobs = Read(Wmi.CimV2, "SELECT Jobs FROM Win32_PerfFormattedData_Spooler_PrintQueue WHERE Name='_Total'");
        var designs = Read(Wmi.WmiNamespace, "SELECT * FROM BatteryStaticData");
        var capacities = Read(Wmi.WmiNamespace, "SELECT InstanceName,FullChargedCapacity FROM BatteryFullChargedCapacity");

        var battery = BatteryHealth(designs, capacities);
        var slots = arrays.Where(row => Wmi.Long(row, "Use") is null or 3)
            .Select(row => Positive(row, "MemoryDevices") is long count && count < ushort.MaxValue ? count : (long?)null).ToList();
        long? total = slots.Count > 0 && slots.All(value => value.HasValue) ? slots.Sum(value => value!.Value) : null;
        long? used = memory.Count > 0 ? memory.Count : null;
        long? free = total.HasValue && used.HasValue && used <= total ? total - used : null;

        return new Dictionary<string, object?>
        {
            ["board"] = Joined(boards.FirstOrDefault(), "Manufacturer", "Product"),
            ["bios"] = Joined(bios.FirstOrDefault(), "Manufacturer", "SMBIOSBIOSVersion"),
            ["ram_slots_total"] = total,
            ["ram_slots_used"] = used,
            ["ram_slots_free"] = free,
            ["ram_modules"] = memory.Take(64).Select(row => new Dictionary<string, object?>
            {
                ["slot"] = Name(row, "DeviceLocator"),
                ["manufacturer"] = Name(row, "Manufacturer"),
                ["part_number"] = Name(row, "PartNumber"),
                ["capacity_bytes"] = Positive(row, "Capacity"),
                ["type"] = MemoryType(Wmi.Long(row, "SMBIOSMemoryType")),
                ["speed_mhz"] = Speed(row, "ConfiguredClockSpeed") ?? Speed(row, "Speed"),
            }).ToList(),
            ["graphics"] = graphics.Take(64).Select(row => new Dictionary<string, object?>
            {
                ["name"] = Name(row, "Name"),
                ["memory_bytes"] = Positive(row, "AdapterRAM"),
            }).ToList(),
            ["batteries"] = batteries.Take(64).Select(row => new Dictionary<string, object?>
            {
                ["name"] = Name(row, "Name"),
                ["charge_percent"] = Percent(row, "EstimatedChargeRemaining"),
                ["status"] = Positive(row, "BatteryStatus"),
            }).ToList(),
            ["battery_health_percent"] = battery.Health,
            ["battery_wear_percent"] = battery.Health is double health ? Math.Round(100 - health, 1) : null,
            ["battery_design_capacity_mwh"] = battery.Design,
            ["battery_full_charge_capacity_mwh"] = battery.Full,
            ["printers"] = printers.Take(64).Select(row => new Dictionary<string, object?>
            {
                ["name"] = Name(row, "Name"),
                ["driver"] = Name(row, "DriverName"),
                ["is_default"] = Wmi.Bool(row, "Default"),
                ["offline"] = Wmi.Bool(row, "WorkOffline"),
                ["status"] = Positive(row, "PrinterStatus"),
            }).ToList(),
            ["spooler_state"] = spooler.Count > 0 ? Name(spooler[0], "State") : null,
            ["print_jobs"] = jobs.Count > 0 ? NonNegative(jobs[0], "Jobs") : null,
            ["collected_at"] = DateTimeOffset.UtcNow.ToUnixTimeSeconds(),
        };
    }

    private static string? Name(IReadOnlyDictionary<string, object?> row, string key)
        => Wmi.Str(row, key) is { Length: > 0 } value ? value : null;

    private static string? Joined(IReadOnlyDictionary<string, object?>? row, string first, string second)
    {
        if (row is null) return null;
        var values = new[] { Name(row, first), Name(row, second) }.Where(value => value is not null);
        var result = string.Join(" ", values);
        return result.Length > 0 ? result : null;
    }

    private static long? Positive(IReadOnlyDictionary<string, object?> row, string key)
        => Wmi.Long(row, key) is long value && value > 0 ? value : null;

    private static long? Speed(IReadOnlyDictionary<string, object?> row, string key) => Positive(row, key) is long value && value < ushort.MaxValue ? value : null;

    private static long? NonNegative(IReadOnlyDictionary<string, object?> row, string key)
        => Wmi.Long(row, key) is long value && value >= 0 ? value : null;

    private static long? Percent(IReadOnlyDictionary<string, object?> row, string key)
        => Wmi.Long(row, key) is long value && value >= 0 && value <= 100 ? value : null;

    private static string? MemoryType(long? type) => type switch
    {
        24 => "DDR3",
        26 => "DDR4",
        27 => "LPDDR",
        28 => "LPDDR2",
        29 => "LPDDR3",
        30 => "LPDDR4",
        34 => "DDR5",
        35 => "LPDDR5",
        _ => null,
    };

    private static (double? Health, long? Design, long? Full) BatteryHealth(List<Dictionary<string, object?>> designs, List<Dictionary<string, object?>> capacities)
    {
        if (designs.Count == 0 || designs.Count > 64 || designs.Count != capacities.Count) return default;
        var fullByName = new Dictionary<string, long>(StringComparer.OrdinalIgnoreCase);
        foreach (var row in capacities)
        {
            var name = Name(row, "InstanceName");
            var full = Positive(row, "FullChargedCapacity");
            if (name is null || !full.HasValue || full.Value >= uint.MaxValue || !fullByName.TryAdd(name, full.Value)) return default;
        }

        long totalDesign = 0;
        long totalFull = 0;
        bool absolute = true;
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var row in designs)
        {
            var name = Name(row, "InstanceName");
            var design = Positive(row, "DesignedCapacity");
            if (name is null || !seen.Add(name) || !design.HasValue || design.Value >= uint.MaxValue
                || !fullByName.TryGetValue(name, out var full) || full > design.Value) return default;
            // BATTERY_CAPACITY_RELATIVE means provider-specific units, not mWh.
            var flags = Wmi.Long(row, "Capabilities");
            absolute &= flags is >= 0 and <= uint.MaxValue && (flags.Value & 0x40000000) == 0;
            totalDesign += design.Value;
            totalFull += full;
        }

        if (!absolute && designs.Count > 1) return default;
        return (Math.Round(100.0 * totalFull / totalDesign, 1), absolute ? totalDesign : null, absolute ? totalFull : null);
    }
}

internal sealed class HardwarePassportWorker(Func<Dictionary<string, object?>> collect)
{
    private readonly object _lock = new();
    private Task<Dictionary<string, object?>>? _worker;

    internal Task<Dictionary<string, object?>> Start()
    {
        lock (_lock)
        {
            if (_worker is null)
            {
                _worker = Task.Run(collect);
                _ = _worker.ContinueWith(task => _ = task.Exception,
                    CancellationToken.None, TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously,
                    TaskScheduler.Default);
            }
            return _worker;
        }
    }

    internal Dictionary<string, object?>? Take(Task<Dictionary<string, object?>> task, TimeSpan timeout)
    {
        try
        {
            if (!task.Wait(timeout)) return null;
            lock (_lock)
            {
                if (!ReferenceEquals(task, _worker)) return null;
                _worker = null;
            }
            return task.GetAwaiter().GetResult();
        }
        catch (Exception)
        {
            lock (_lock)
            {
                if (ReferenceEquals(task, _worker)) _worker = null;
            }
            return null;
        }
    }
}
