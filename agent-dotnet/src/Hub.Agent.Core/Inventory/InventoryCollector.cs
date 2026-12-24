using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Nodes;
using Hub.Agent.Core.Configuration;
using Hub.Agent.Core.Diagnostics;
using Hub.Agent.Core.Inventory.Collectors;
using Hub.Agent.Core.Spool;
using Hub.Agent.Core.Support;

namespace Hub.Agent.Core.Inventory;

/// <summary>Builds the inventory payload. Field names match the Python agent and the server model.</summary>
public static class InventoryCollector
{
    public static JsonObject Build(
        AgentConfig config,
        AgentPaths paths,
        AgentLog log,
        InventorySpool spool,
        bool scanAlive,
        bool includeFullSnapshot,
        string reportType,
        bool deferProfiles = false,
        bool profilesRunning = false,
        bool lightweight = false)
    {
        lightweight = lightweight && !includeFullSnapshot;
        var timer = Stopwatch.StartNew();
        var timings = new Dictionary<string, long>();
        T Measure<T>(string name, Func<T> run)
        {
            var start = timer.ElapsedMilliseconds;
            try
            {
                return run();
            }
            finally
            {
                timings[name] = timer.ElapsedMilliseconds - start;
            }
        }

        var passportStarted = timer.Elapsed;
        var passportTask = includeFullSnapshot ? HardwarePassportCollector.Start() : null;
        var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        var (sample, health) = Measure("health", () =>
        {
            var sample = HealthCollector.Take();
            return (sample, HealthCollector.Health(sample));
        });
        Dictionary<string, object?>? network = includeFullSnapshot ? Measure("network", NetworkCollector.Collect) : null;
        var (hostname, mac, observedMac, userLogin, userFullName, ipList) = Measure("host", () =>
        {
            var login = HostCollector.ActiveConsoleUser();
            var macs = HostCollector.InventoryMacs();
            var addresses = network is not null && network.GetValueOrDefault("active_ipv4") is List<string> active
                ? Text.Dedupe(active)
                : HostCollector.ActiveIpv4();
            return (HostCollector.Hostname(), macs.Initial, macs.Observed, login, HostCollector.UserFullName(login), addresses);
        });
        var collectOutlook = !lightweight && !config.SkipOutlook;
        var outlook = !collectOutlook ? null : Measure("outlook", () => OutlookCollector.Collect(
            userLogin,
            config,
            paths,
            log,
            forceRefresh: includeFullSnapshot,
            persistState: config.PersistState));
        var profiles = lightweight ? null : Measure("profiles", () => ProfileSizesCollector.Collect(
            paths,
            log,
            allowScan: includeFullSnapshot && !config.SkipProfileSizes && !deferProfiles,
            persistState: config.PersistState));
        var refresh = deferProfiles && !config.SkipProfileSizes
            && (profilesRunning || (includeFullSnapshot && profiles is not null && ProfileSizesCollector.NeedsRefresh(profiles, now)));
        var runtime = RuntimeBlock(spool, scanAlive, paths);
        runtime["hub_desktop"] = DesktopObservation.Read();
        var identity = InventoryIdentity.Resolve(paths, mac, config.PersistState);
        if (identity is not null)
        {
            InventoryIdentity.Apply(runtime, identity, observedMac, InventoryIdentity.CurrentHardwareHash(includeFullSnapshot));
            mac = identity.AnchorMac;
        }
        if (refresh)
        {
            runtime["profile_refresh_pending"] = true;
        }
        runtime["collector_ms"] = timings;

        var payload = new Dictionary<string, object?>
        {
            ["hostname"] = hostname,
            ["mac_address"] = mac,
            ["current_user"] = userLogin,
            ["user_login"] = userLogin,
            ["user_full_name"] = userFullName,
            ["ip_primary"] = ipList.FirstOrDefault() ?? string.Empty,
            ["ip_list"] = ipList,
            ["timestamp"] = now,
            ["report_type"] = reportType,
            ["last_seen_at"] = now,
            ["health"] = health,
            ["uptime_seconds"] = sample.UptimeSeconds,
            ["cpu_load_percent"] = sample.CpuLoadPercent,
            ["ram_used_percent"] = sample.RamUsedPercent,
            ["last_reboot_at"] = sample.BootTime,
            ["agent_runtime"] = runtime,
        };
        if (collectOutlook)
        {
            payload["outlook"] = outlook;
        }
        if (profiles is not null && (!deferProfiles || (!refresh && Text.ToLong(profiles.GetValueOrDefault("collected_at"), 0) > 0)))
        {
            payload["user_profile_sizes"] = profiles;
        }

        var budget = TimeSpan.FromSeconds(config.RunCommandTimeoutSec);
        var sections = new SnapshotSections(payload, runtime, log.Warn, budget);
        List<Dictionary<string, object?>>? logicalDisks = null;
        if (includeFullSnapshot)
        {
            T? Optional<T>(string name, Func<T> collect) where T : class
                => Measure(name, () => sections.Add(name, collect));

            // The server needs the serial for first enrollment. Never substitute
            // a partial identity just because an optional section timed out.
            payload["system_serial"] = Measure("system_serial", SystemCollector.SystemSerial);
            payload["ram_gb"] = sample.TotalRamGb;
            payload["network"] = network;
            logicalDisks = Optional("logical_disks", DiskCollector.LogicalDisks);
            Optional("cpu_model", SystemCollector.CpuModel);
            Optional("monitors", MonitorCollector.Collect);
            Optional("storage", DiskCollector.PhysicalDisks);
            var os = Optional("os_info", SystemCollector.OsInfo);
            if (os is not null)
            {
                Measure("windows_stability", () => sections.Add("windows_stability", WindowsStabilityCollector.Collect,
                    TimeSpan.FromSeconds(1), target: os));
            }
            var securityTimings = new SecurityTimings();
            var security = Optional("security", () => SecurityCollector.Collect(config, securityTimings));
            securityTimings.CopyTo(runtime);
            if (config.SecurityPostureEnabled)
            {
                var admins = security?.GetValueOrDefault("local_admins") as List<string>;
                Optional("windows_accounts", () => AccountPolicyCollector.Collect(config.RunCommandTimeoutSec, admins));
            }
            Optional("updates", SystemCollector.Updates);
            payload["last_full_snapshot_at"] = now;

            if (config.ForceSoftwareInventory || SoftwareInventoryDue(config, paths, now))
            {
                // Store package enumeration already has a separate 90-second timeout.
                var softwareBudget = config.SoftwareStoreAppsEnabled ? budget + TimeSpan.FromSeconds(90) : budget;
                Measure("software", () => sections.Add("software_inventory",
                    () => SoftwareCollector.Collect(config.SoftwareStoreAppsEnabled, config.PortableSoftwareSources),
                    softwareBudget));
            }

            if (config.UsbInventoryEnabled)
            {
                Optional("usb_devices", UsbCollector.Collect);
            }
        }

        payload["ops_health"] = Measure("ops_health", () => HealthCollector.OpsHealth(logicalDisks, paths));
        if (passportTask is not null)
        {
            var remaining = TimeSpan.FromMilliseconds(Math.Max(0, 1000 - (timer.Elapsed - passportStarted).TotalMilliseconds));
            var passport = Measure("hardware_passport", () => HardwarePassportCollector.Take(passportTask, remaining));
            if (passport is not null)
            {
                payload["hardware_passport"] = passport;
            }
            else
            {
                sections.Skip("hardware_passport", "unavailable");
            }
        }
        runtime["collection_ms"] = timer.ElapsedMilliseconds;

        log.Info($"Inventory timing type={reportType} collection_ms={runtime["collection_ms"]} collector_ms={JsonSerializer.Serialize(timings)}");
        log.Info(
            $"Inventory collected for host={payload.GetValueOrDefault("hostname")} " +
            $"user={payload.GetValueOrDefault("current_user")} type={reportType}");

        return JsonSerializer.SerializeToNode(payload) as JsonObject ?? new JsonObject();
    }

    private static Dictionary<string, object?> RuntimeBlock(
        InventorySpool spool,
        bool scanAlive,
        AgentPaths paths)
    {
        var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        var (depth, oldestSeconds) = spool.PendingSample(now);
        return new()
        {
            ["agent_version"] = AgentVersion.Value,
            ["inventory_refresh_supported"] = true,
            ["inventory_queue_depth"] = depth,
            ["inventory_queue_oldest_seconds"] = oldestSeconds,
            ["inventory_delivery"] = spool.Delivery.Snapshot(now),
            ["inventory_dead_letter_depth"] = spool.DeadDepth(),
            ["scan_outbox_depth"] = CountJsonFiles(paths.ScanOutboxPendingDir),
            ["scan_dead_letter_depth"] = CountJsonFiles(paths.ScanOutboxDeadDir),
            ["last_scan_ingest_ok_at"] = ReadScanLastIngest(paths.ScanAgentStatusFile),
            ["sidecars"] = new Dictionary<string, object?>
            {
                ["scan"] = new Dictionary<string, object?> { ["alive"] = scanAlive },
                ["fs_egress"] = new Dictionary<string, object?>
                {
                    ["enabled"] = false,
                    ["alive"] = false,
                },
                ["telegram_probe"] = new Dictionary<string, object?>
                {
                    ["enabled"] = false,
                    ["running"] = false,
                },
                ["browser_probe"] = new Dictionary<string, object?>
                {
                    ["enabled"] = false,
                    ["running"] = false,
                    ["liveness_stale"] = false,
                },
            },
        };
    }

    private static string SoftwareSettingsHash(AgentConfig config)
    {
        // Source priority matters when the portable scan reaches its limits. Never persist paths.
        var sources = config.PortableSoftwareSources
            .Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .Distinct(StringComparer.OrdinalIgnoreCase);
        return Text.Sha256Hex(JsonSerializer.Serialize(new { config.SoftwareStoreAppsEnabled, sources }));
    }

    internal static bool SoftwareInventoryDue(AgentConfig config, AgentPaths paths, long now)
    {
        if (config.SoftwareInventoryIntervalHours <= 0)
        {
            return false;
        }

        if (!File.Exists(paths.SoftwareInventoryStateFile))
        {
            return true;
        }

        try
        {
            using var document = JsonDocument.Parse(File.ReadAllText(paths.SoftwareInventoryStateFile));
            var root = document.RootElement;
            if (!root.TryGetProperty("filter_version", out var filterVersion) ||
                !filterVersion.TryGetInt32(out var version) ||
                version != SoftwareCollector.FilterVersion ||
                !root.TryGetProperty("settings_hash", out var settingsHash) ||
                settingsHash.GetString() != SoftwareSettingsHash(config))
            {
                return true;
            }

            var lastAt = root.TryGetProperty("collected_at", out var collectedAt) && collectedAt.TryGetInt64(out var parsed)
                ? parsed
                : 0;
            return lastAt <= 0 || lastAt > now || now - lastAt >= config.SoftwareInventoryIntervalHours * 3600L;
        }
        catch (Exception)
        {
            return true;
        }
    }

    internal static void WriteSoftwareState(AgentConfig config, AgentPaths paths, JsonObject software, AgentLog log)
    {
        try
        {
            var state = new Dictionary<string, object?>
            {
                ["collected_at"] = software["collected_at"],
                ["snapshot_hash"] = software["snapshot_hash"],
                ["count"] = software["count"],
                ["filter_version"] = SoftwareCollector.FilterVersion,
                ["settings_hash"] = SoftwareSettingsHash(config),
            };
            AtomicFile.WriteAllText(paths.SoftwareInventoryStateFile, JsonSerializer.Serialize(state));
        }
        catch (Exception ex)
        {
            log.Warn($"Software inventory state write failed: {ex.Message}");
        }
    }

    private static int CountJsonFiles(string directory)
    {
        try
        {
            return Directory.Exists(directory) ? Directory.EnumerateFiles(directory, "*.json").Count() : 0;
        }
        catch (Exception)
        {
            return 0;
        }
    }

    private static long? ReadScanLastIngest(string path)
    {
        try
        {
            if (!File.Exists(path))
            {
                return null;
            }

            using var document = JsonDocument.Parse(File.ReadAllText(path));
            if (document.RootElement.TryGetProperty("last_ingest_ok_at", out var value) && value.TryGetInt64(out var parsed) && parsed > 0)
            {
                return parsed;
            }
        }
        catch (Exception)
        {
            // status file missing or corrupt
        }

        return null;
    }
}
