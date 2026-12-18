using System.Text.Json;
using System.Text.Json.Nodes;
using Hub.Agent.Core.Configuration;
using Hub.Agent.Core.Diagnostics;
using Hub.Agent.Core.Inventory;
using Hub.Agent.Core.Inventory.Collectors;
using Hub.Agent.Core.Scan;
using Hub.Agent.Core.Spool;
using Hub.Agent.Core.Support;
using Hub.Agent.Core.Transport;

namespace Hub.Agent.Core.Runtime;

public sealed class AgentRunner : IDisposable
{
    private readonly AgentConfig _config;
    private readonly AgentPaths _paths;
    private readonly AgentLog _log;
    private readonly InventorySpool _spool;
    private readonly InventoryClient _client;
    private readonly ScanAgentService _scanAgent;
    private readonly InventoryRefresh _refresh = new();
    private readonly bool _allowNetwork;
    private bool _lastSendOk;

    public AgentRunner(AgentConfig config, AgentPaths paths, AgentLog log, bool allowSend = false)
    {
        _config = config;
        _paths = paths;
        _log = log;
        _allowNetwork = allowSend || AgentPaths.IsInstalledBuild;
        _spool = new InventorySpool(paths, log);
        if (config.PersistState) _spool.Delivery.Restore(paths.StatusFile, DateTimeOffset.UtcNow.ToUnixTimeSeconds());
        _client = new InventoryClient(config, log);
        _scanAgent = new ScanAgentService(paths, log, _client.SetApiKey);
    }

    public JsonObject Collect(bool fullSnapshot, string reportType)
        => WithScanObservation(InventoryCollector.Build(_config, _paths, _log, _spool, _scanAgent.IsRunning, fullSnapshot, reportType));

    public async Task<bool> CheckConfigurationAsync(CancellationToken cancellationToken)
    {
        var ok = true;
        if (string.IsNullOrWhiteSpace(_config.ServerUrl))
        {
            _log.Error("SERVER_URL is empty");
            ok = false;
        }

        if (string.IsNullOrWhiteSpace(_config.ApiKey))
        {
            _log.Error("API_KEY is empty");
            ok = false;
        }

        if (!ok)
        {
            return false;
        }

        if (!Uri.TryCreate(_config.ServerUrl, UriKind.Absolute, out var uri))
        {
            _log.Error($"SERVER_URL is not a valid absolute URI: {_config.ServerUrl}");
            return false;
        }

        if (!string.Equals(uri.Scheme, "https", StringComparison.OrdinalIgnoreCase))
        {
            _log.Warn($"SERVER_URL is not HTTPS: {_config.ServerUrl}");
        }

        try
        {
            var addresses = await System.Net.Dns.GetHostAddressesAsync(uri.Host, cancellationToken).ConfigureAwait(false);
            _log.Info($"DNS resolve host={uri.Host} -> {string.Join(", ", addresses.Take(6).Select(item => item.ToString()))}");
        }
        catch (Exception ex)
        {
            _log.Error($"DNS resolve failed for {uri.Host}: {ex.Message}");
            return false;
        }

        if (!await _client.CheckHealthAsync(cancellationToken).ConfigureAwait(false))
        {
            return false;
        }

        return await _client.ProbeAuthorizationAsync(cancellationToken).ConfigureAwait(false);
    }

    public async Task<int> RunOnceAsync(CancellationToken cancellationToken)
    {
        var startedAt = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        var payload = Collect(fullSnapshot: true, reportType: "full_snapshot");
        MaybeNotifyReboot(payload);
        var sent = await SendDataAsync(payload, cancellationToken).ConfigureAwait(false);

        WriteStatus(new Dictionary<string, object?>
        {
            ["last_inventory_ok_at"] = sent ? DateTimeOffset.UtcNow.ToUnixTimeSeconds() : null,
            ["inventory_queue_depth"] = _spool.PendingDepth(),
            ["scan_outbox_depth"] = CountJson(_paths.ScanOutboxPendingDir),
            ["last_scan_ingest_ok_at"] = ReadScanLastIngest(),
            ["last_error"] = sent ? string.Empty : "INVENTORY_SEND_FAILED",
            ["version"] = AgentVersion.Value,
            ["uptime_sec"] = Math.Max(0, DateTimeOffset.UtcNow.ToUnixTimeSeconds() - startedAt),
            ["updated_at"] = DateTimeOffset.UtcNow.ToUnixTimeSeconds(),
        });

        return sent ? 0 : 1;
    }

    public async Task<int> RunLoopAsync(CancellationToken cancellationToken)
    {
        var startedAt = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        long nextFullSnapshotAt = 0;
        long nextRegularAt = 0;
        long lastStatusWriteAt = 0;
        long lastHeartbeatTimestamp = 0;
        var lastInventoryOkAt = (long?)null;
        var lastError = string.Empty;
        var allowProfileDelivery = true;
        var refreshAttempted = false;
        Dictionary<string, object?>? completedProfiles = null;
        using var profileCancellation = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        var profiles = new ProfileRefresh(token => Task.Run(
            () => ProfileSizesCollector.Collect(_paths, _log, true, persistState: _config.PersistState, cancellationToken: token, background: true),
            token));
        var endpoint = _allowNetwork ? InventoryWake.Endpoint(_config) : null;
        var wake = endpoint is null ? null : new InventoryWake(_config.CaBundle);
        Task? listener = null;

        if (_allowNetwork)
        {
            _scanAgent.Start();
        }
        else
        {
            _log.Info("Scan sidecar is not started in a development build without --allow-send");
        }
        try
        {
            while (!cancellationToken.IsCancellationRequested)
            {
                if (completedProfiles is not null || wake is not null)
                {
                    var nowUtc = DateTimeOffset.UtcNow;
                    if (nowUtc.ToUnixTimeSeconds() == lastHeartbeatTimestamp)
                    {
                        await Task.Delay(DateTimeOffset.FromUnixTimeSeconds(lastHeartbeatTimestamp + 1) - nowUtc, cancellationToken).ConfigureAwait(false);
                    }
                }

                var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
                var includeFullSnapshot = now >= nextFullSnapshotAt;
                var reportType = includeFullSnapshot ? "full_snapshot" : "heartbeat";
                var requestedFull = includeFullSnapshot && _refresh.Pending is not null;
                var lightweight = !includeFullSnapshot && (completedProfiles is not null || now < nextRegularAt);
                if (requestedFull)
                {
                    refreshAttempted = true;
                }

                try
                {
                    var collectConfig = requestedFull && _config.SoftwareInventoryIntervalHours > 0
                        ? _config with { ForceSoftwareInventory = true }
                        : _config;
                    var payload = WithScanObservation(InventoryCollector.Build(
                        collectConfig, _paths, _log, _spool, _scanAgent.IsRunning, includeFullSnapshot, reportType,
                        deferProfiles: !_config.SkipProfileSizes,
                        profilesRunning: profiles.Running || (completedProfiles is not null && !allowProfileDelivery),
                        lightweight: lightweight));
                    if (requestedFull)
                    {
                        payload["agent_runtime"]!["inventory_refresh_id"] = _refresh.Pending;
                    }
                    var deliverProfiles = completedProfiles is not null && (allowProfileDelivery || includeFullSnapshot);
                    if (deliverProfiles)
                    {
                        payload["user_profile_sizes"] = JsonSerializer.SerializeToNode(completedProfiles);
                        payload["agent_runtime"]!.AsObject().Remove("profile_refresh_pending");
                    }

                    if (!includeFullSnapshot)
                    {
                        lastHeartbeatTimestamp = Text.ToLong(payload["timestamp"], 0);
                    }
                    if (_allowNetwork && endpoint is null && _config.AllowPilotWake)
                    {
                        endpoint = InventoryWake.PilotEndpoint(_config, payload);
                        if (endpoint is not null) wake = new InventoryWake();
                    }
                    wake?.Observe(payload);
                    MaybeNotifyReboot(payload);
                    var sent = await SendDataAsync(payload, cancellationToken).ConfigureAwait(false);
                    if (sent)
                    {
                        if (wake is not null && endpoint is not null && (listener is null || listener.IsCompletedSuccessfully)
                            && (_config.RefreshSocketEnabled || InventoryWake.PilotEndpoint(_config, payload) == endpoint))
                        {
                            listener = wake.RunAsync(endpoint, payload, () => _client.CurrentApiKey, _log, profileCancellation.Token);
                        }
                        if (deliverProfiles)
                        {
                            completedProfiles = null;
                        }
                        lastInventoryOkAt = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
                        lastError = string.Empty;
                        if (!lightweight)
                        {
                            nextRegularAt = now + Math.Min(600, _config.OutlookRefreshSec);
                        }
                        if (requestedFull)
                        {
                            refreshAttempted = false;
                        }
                    }
                    else
                    {
                        lastError = "INVENTORY_SEND_FAILED";
                    }

                    if (includeFullSnapshot)
                    {
                        allowProfileDelivery = sent;
                        nextFullSnapshotAt = sent
                            ? now + _config.FullSnapshotIntervalSec
                            : DateTimeOffset.UtcNow.ToUnixTimeSeconds() + Math.Min(_config.HeartbeatIntervalSec, 300);
                        if (sent && payload["agent_runtime"]?["profile_refresh_pending"]?.GetValue<bool>() == true)
                        {
                            profiles.Start(profileCancellation.Token);
                        }
                    }
                }
                catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
                {
                    break;
                }
                catch (Exception ex)
                {
                    _log.Exception("Unexpected error in main loop", ex);
                    lastError = $"MAIN_LOOP_ERROR:{ex.GetType().Name}";
                    if (includeFullSnapshot)
                    {
                        allowProfileDelivery = false;
                        nextFullSnapshotAt = DateTimeOffset.UtcNow.ToUnixTimeSeconds() + Math.Min(_config.HeartbeatIntervalSec, 300);
                    }
                }

                if (now - lastStatusWriteAt >= 30)
                {
                    WriteStatus(new Dictionary<string, object?>
                    {
                        ["last_inventory_ok_at"] = lastInventoryOkAt,
                        ["inventory_queue_depth"] = _spool.PendingDepth(),
                        ["scan_outbox_depth"] = CountJson(_paths.ScanOutboxPendingDir),
                        ["last_scan_ingest_ok_at"] = ReadScanLastIngest(),
                        ["last_error"] = lastError,
                        ["version"] = AgentVersion.Value,
                        ["uptime_sec"] = Math.Max(0, DateTimeOffset.UtcNow.ToUnixTimeSeconds() - startedAt),
                        ["updated_at"] = DateTimeOffset.UtcNow.ToUnixTimeSeconds(),
                    });
                    lastStatusWriteAt = now;
                }

                if (!includeFullSnapshot && _refresh.Pending is not null && !refreshAttempted)
                {
                    nextFullSnapshotAt = 0;
                    continue;
                }

                var sleepSeconds = Math.Min(
                    _config.HeartbeatIntervalSec + Random.Shared.Next(0, _config.HeartbeatJitterSec + 1),
                    (int)Math.Clamp(nextFullSnapshotAt - DateTimeOffset.UtcNow.ToUnixTimeSeconds(), 1, int.MaxValue));
                _log.Info($"Sleeping {sleepSeconds} seconds before next cycle");
                try
                {
                    var result = await profiles.WaitAsync(TimeSpan.FromSeconds(sleepSeconds), cancellationToken, wake).ConfigureAwait(false);
                    if (result is not null)
                    {
                        completedProfiles = result;
                    }
                }
                catch (OperationCanceledException)
                {
                    break;
                }
                catch (Exception ex)
                {
                    _log.Warn($"Profile refresh failed: {ex.GetType().Name}");
                }
            }
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
        }
        finally
        {
            profileCancellation.Cancel();
            if (listener is not null)
            {
                try
                {
                    await listener.ConfigureAwait(false);
                }
                catch (OperationCanceledException)
                {
                }
                catch (Exception ex)
                {
                    _log.Warn($"Inventory notification stop: {ex.GetType().Name}");
                }
            }
            await profiles.StopAsync().ConfigureAwait(false);
            _scanAgent.Stop();
        }
        return 0;
    }

    private JsonObject WithScanObservation(JsonObject payload)
    {
        if (payload["agent_runtime"]?["sidecars"]?["scan"] is JsonObject scan && _scanAgent.HeartbeatObservation() is { } observation)
        {
            scan["heartbeat"] = observation;
        }
        return payload;
    }

    private void MaybeNotifyReboot(JsonObject payload)
    {
        var uptime = Text.ToLong(payload["uptime_seconds"], -1);
        var bootTime = Text.ToLong(payload["last_reboot_at"], 0);
        RebootReminder.MaybeNotify(uptime, bootTime, _config, _paths, _log);
    }

    private async Task<bool> SendDataAsync(JsonObject payload, CancellationToken cancellationToken)
    {
        var sent = await SendDataAsync(payload, _spool, _client, _config, _log, _refresh, cancellationToken, _paths).ConfigureAwait(false);
        _lastSendOk = sent;
        return sent;
    }

    internal static async Task<bool> SendDataAsync(
        JsonObject payload,
        InventorySpool spool,
        InventoryClient client,
        AgentConfig config,
        AgentLog log,
        InventoryRefresh refresh,
        CancellationToken cancellationToken,
        AgentPaths paths)
    {
        string enqueuedPath;
        try
        {
            enqueuedPath = spool.Enqueue(payload);
        }
        catch (Exception ex)
        {
            log.Error($"Inventory queue enqueue failed: {ex.Message}");
            spool.Delivery.Record(SendResult.Fail(null, "ENQUEUE"), DateTimeOffset.UtcNow.ToUnixTimeSeconds());
            return false;
        }

        var retrySchedule = spool.Prune(config);
        var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        var queuePaths = spool.PendingPaths().ToList();
        if (queuePaths.Remove(enqueuedPath))
        {
            queuePaths.Insert(0, enqueuedPath);
        }

        var backlogRemaining = Math.Max(0, config.InventoryQueueBatch);
        var sentCurrent = false;
        var attemptedCurrent = false;

        foreach (var path in queuePaths)
        {
            var isCurrent = string.Equals(path, enqueuedPath, StringComparison.OrdinalIgnoreCase);
            if (!isCurrent && backlogRemaining == 0)
            {
                break;
            }

            if (retrySchedule.TryGetValue(path, out var scheduledAt) && scheduledAt > now)
            {
                continue;
            }

            var item = spool.Read(path);
            if (item is null)
            {
                spool.MoveToDead(path, null, "QUEUE_CORRUPT");
                continue;
            }

            if (Text.ToLong(item["next_attempt_at"], 0) > now)
            {
                continue;
            }

            if (item["payload"] is not JsonObject payloadNode)
            {
                spool.MoveToDead(path, item, "QUEUE_INVALID_PAYLOAD");
                continue;
            }

            if (!isCurrent)
            {
                backlogRemaining--;
            }

            var result = await client.PostAsync(payloadNode, cancellationToken).ConfigureAwait(false);
            if (isCurrent)
            {
                attemptedCurrent = true;
                spool.Delivery.Record(result, DateTimeOffset.UtcNow.ToUnixTimeSeconds());
            }
            if (result.Success)
            {
                try
                {
                    File.Delete(path);
                }
                catch (Exception ex)
                {
                    log.Warn($"Inventory queue delete after ACK failed ({path}): {ex.Message}");
                }

                if (isCurrent)
                {
                    sentCurrent = true;
                    // Older queued reports can be acknowledged as stale after this report.
                    if (config.PersistState && !result.StaleIgnored && payload["report_type"]?.ToString() == "full_snapshot"
                        && payload["software_inventory"] is JsonObject software)
                    {
                        InventoryCollector.WriteSoftwareState(config, paths, software, log);
                    }
                    if (payload["report_type"]?.ToString() == "heartbeat")
                    {
                        refresh.Request(result.RefreshId, DateTimeOffset.UtcNow.ToUnixTimeSeconds());
                    }
                    else if (payload["report_type"]?.ToString() == "full_snapshot"
                             && refresh.Pending is not null
                             && payload["agent_runtime"]?["inventory_refresh_id"]?.ToString() == refresh.Pending)
                    {
                        refresh.Complete();
                    }
                }

                continue;
            }

            var attempts = (int)Text.ToLong(item["attempts"], 0) + 1;
            item["attempts"] = attempts;
            item["next_attempt_at"] = DateTimeOffset.UtcNow.ToUnixTimeSeconds() + InventorySpool.BackoffSeconds(attempts);
            item["last_error"] = string.IsNullOrEmpty(result.Error) ? "NET_TIMEOUT_OR_HTTP_ERROR" : result.Error;
            try
            {
                spool.Write(path, item);
            }
            catch (Exception ex)
            {
                log.Warn($"Inventory queue rewrite failed ({path}): {ex.Message}");
            }

            if (isCurrent)
            {
                break;
            }
        }

        if (!attemptedCurrent) spool.Delivery.Record(SendResult.Fail(null, "QUEUE"), DateTimeOffset.UtcNow.ToUnixTimeSeconds());
        return sentCurrent;
    }

    private void WriteStatus(Dictionary<string, object?> payload)
    {
        try
        {
            payload["inventory_delivery"] = _spool.Delivery.Snapshot(DateTimeOffset.UtcNow.ToUnixTimeSeconds());
            AtomicFile.WriteAllText(_paths.StatusFile, JsonSerializer.Serialize(payload));
        }
        catch (Exception ex)
        {
            _log.Debug($"Agent status write failed ({_paths.StatusFile}): {ex.Message}");
        }
    }

    private long? ReadScanLastIngest()
    {
        try
        {
            if (!File.Exists(_paths.ScanAgentStatusFile))
            {
                return null;
            }

            using var document = System.Text.Json.JsonDocument.Parse(File.ReadAllText(_paths.ScanAgentStatusFile));
            if (document.RootElement.TryGetProperty("last_ingest_ok_at", out var value)
                && value.TryGetInt64(out var parsed) && parsed > 0)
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

    private static int CountJson(string directory)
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

    public bool LastSendOk => _lastSendOk;

    public void Dispose()
    {
        _client.Dispose();
        _scanAgent.Dispose();
    }
}
