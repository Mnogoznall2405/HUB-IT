using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Hub.Agent.Core.Configuration;
using Hub.Agent.Core.Diagnostics;
using Hub.Agent.Core.Inventory;
using Hub.Agent.Core.Runtime;
using Hub.Agent.Core.Spool;
using Hub.Agent.Core.Support;
using Hub.Agent.Core.Transport;
using Xunit;

namespace Hub.Agent.Tests;

public sealed class InventoryRefreshTests : IDisposable
{
    private const string RefreshId = "0123456789abcdef0123456789abcdef";
    private readonly string _root = Path.Combine(Path.GetTempPath(), "hub-refresh-tests", Guid.NewGuid().ToString("N"));
    private readonly AgentPaths _paths;
    private readonly AgentLog _log;

    public InventoryRefreshTests()
    {
        _paths = new AgentPaths(_root).EnsureWritable();
        _log = AgentLog.Create(Path.Combine(_root, "test.log"), mirrorToConsole: false);
    }

    [Fact]
    public async Task WakeInterruptsOnlyTheDelayAndPreservesProfileCollection()
    {
        var wake = new InventoryWake();
        var result = new TaskCompletionSource<Dictionary<string, object?>>(TaskCreationOptions.RunContinuationsAsynchronously);
        var profiles = new ProfileRefresh(_ => result.Task);
        profiles.Start(CancellationToken.None);
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(4));
        var wait = profiles.WaitAsync(TimeSpan.FromMinutes(3), stop.Token, wake);
        Assert.True(wake.Signal("inventory.keepalive"u8, 0));
        Assert.False(wake.Signal("other"u8, 0));
        Assert.False(wait.IsCompleted);
        Assert.True(wake.Signal("inventory.refresh"u8, 100));
        Assert.Null(await wait);
        Assert.True(profiles.Running);
        Assert.True(wake.Signal("inventory.refresh"u8, 101));
        var next = profiles.WaitAsync(TimeSpan.FromMinutes(3), stop.Token, wake);
        Assert.False(next.IsCompleted);
        var data = new Dictionary<string, object?> { ["collected_at"] = 1L };
        result.SetResult(data);
        Assert.Same(data, await next);
        Assert.True(wake.Signal("inventory.refresh"u8, 10100));
        await wake.DelayAsync(TimeSpan.FromMinutes(3), stop.Token);
        stop.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => wake.DelayAsync(TimeSpan.FromMinutes(3), stop.Token));
    }

    [Fact]
    public void WakeIsOptInWithNoCrossOriginOrPlaintextFallback()
    {
        var config = new AgentConfig { ServerUrl = "https://example.invalid:8443/api/v1/inventory" };
        Assert.Null(InventoryWake.Endpoint(config));
        config = config with { RefreshSocketEnabled = true };
        Assert.Equal("wss://example.invalid:8443/api/v1/inventory", InventoryWake.Endpoint(config)!.AbsoluteUri);
        Assert.Null(InventoryWake.Endpoint(config with { PersistState = false }));
        Assert.Null(InventoryWake.Endpoint(config with { CaBundle = "custom" }));
        var missing = AgentConfig.Load(new Dictionary<string, string?>
        {
            ["ITINV_AGENT_REFRESH_WS_ENABLED"] = "1",
            ["ITINV_AGENT_CA_BUNDLE"] = Path.Combine(_root, "missing.cer"),
        });
        Assert.Null(InventoryWake.Endpoint(missing));
        Assert.Null(InventoryWake.Endpoint(config with { ServerUrl = "http://example.invalid/api/v1/inventory" }));
        Assert.Null(InventoryWake.Endpoint(config with { ServerUrl = config.ServerUrl + "?x=1" }));
    }

    [Fact]
    public void PilotWakeRequiresPinnedPersistentIdentityAndAllowsLocalOptOut()
    {
        const string id = "0123456789ab4cde8f0123456789abcd";
        var pin = Convert.ToHexString(SHA256.HashData(Encoding.ASCII.GetBytes(id)));
        var runtime = new JsonObject { ["inventory_agent_id"] = id, ["inventory_hardware_hash"] = new string('a', 64) };
        var report = new JsonObject { ["agent_runtime"] = runtime };
        var env = new Dictionary<string, string?>();
        var config = AgentConfig.Load(env);
        Assert.Null(InventoryWake.PilotEndpoint(config, report, null));
        Assert.Null(InventoryWake.PilotEndpoint(config, report, new string('0', 64)));
        Assert.Equal("wss://hubit.zsgp.ru/api/v1/inventory", InventoryWake.PilotEndpoint(config, report, pin)?.AbsoluteUri);
        Assert.Null(InventoryWake.PilotEndpoint(config with { PersistState = false }, report, pin));
        Assert.Null(InventoryWake.PilotEndpoint(config with { ServerUrl = "https://example.invalid/api/v1/inventory" }, report, pin));
        Assert.Null(InventoryWake.PilotEndpoint(config with { ServerUrl = config.ServerUrl + "?foo" }, report, pin));
        env["ITINV_AGENT_REFRESH_WS_ENABLED"] = "0";
        Assert.Null(InventoryWake.PilotEndpoint(AgentConfig.Load(env), report, pin));
        env.Clear();
        env["ITINV_AGENT_CA_BUNDLE"] = Path.Combine(_root, "missing.crt");
        Assert.Null(InventoryWake.PilotEndpoint(AgentConfig.Load(env), report, pin));
        runtime.Remove("inventory_hardware_hash");
        Assert.Null(InventoryWake.PilotEndpoint(config, report, pin));
        runtime["inventory_hardware_hash"] = new string('a', 64);
        runtime["inventory_agent_id"] = "1123456789ab4cde8f0123456789abcd";
        Assert.Null(InventoryWake.PilotEndpoint(config, report, pin));
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("<html>")]
    [InlineData("[]")]
    [InlineData("{\"success\":false,\"inventory_refresh_id\":\"0123456789abcdef0123456789abcdef\"}")]
    [InlineData("{\"success\":true,\"inventory_refresh_id\":42}")]
    [InlineData("{\"success\":true,\"inventory_refresh_id\":\"01234567-89ab-cdef-0123-456789abcdef\"}")]
    [InlineData("{\"success\":true,\"inventory_refresh_id\":\"bad\"}")]
    public void RefreshIdRequiresValidAcknowledgementAndExactGuid(string? body)
    {
        Assert.Null(InventoryClient.ReadRefreshId(body));
    }

    [Fact]
    public void RefreshIdIsNormalized()
    {
        Assert.Equal(RefreshId, InventoryClient.ReadRefreshId(
            "{\"success\":true,\"inventory_refresh_id\":\"0123456789ABCDEF0123456789ABCDEF\"}"));
    }

    [Fact]
    public void RequestsCoalesceRespectRateLimitAndRejectReplay()
    {
        var refresh = new InventoryRefresh();
        Assert.False(refresh.Request(null, 100));
        Assert.True(refresh.Request(RefreshId, 100));
        Assert.False(refresh.Request("second", 300));
        refresh.Complete();
        Assert.False(refresh.Request(RefreshId, 300));
        Assert.False(refresh.Request("second", 219));
        Assert.True(refresh.Request("second", 220));
        Assert.Equal("second", refresh.Pending);
    }

    [Fact]
    public async Task RequestedSnapshotSurvivesQueueFailureAndCompletesOnlyAfterItsAck()
    {
        var responses = new Queue<(HttpStatusCode Status, string Body)>(new[]
        {
            (HttpStatusCode.Unauthorized, "{}"),
            (HttpStatusCode.OK, $"{{\"success\":true,\"inventory_refresh_id\":\"{RefreshId}\"}}"),
            (HttpStatusCode.Unauthorized, "{}"),
            (HttpStatusCode.OK, "{\"success\":true}"),
        });
        var handler = new FixtureHandler(responses);
        var config = new AgentConfig { ApiKey = "fixture", ServerUrl = "http://127.0.0.1/inventory" };
        using var client = new InventoryClient(config, _log, handler);
        var spool = new InventorySpool(_paths, _log);
        var refresh = new InventoryRefresh();

        Assert.False(await Send(Report("full_snapshot", 100), spool, client, config, refresh));
        Assert.Equal(1, spool.PendingDepth());
        Assert.True(await Send(Report("heartbeat", 101), spool, client, config, refresh));
        Assert.Equal(RefreshId, refresh.Pending);

        var requested = Report("full_snapshot", 102, refresh.Pending);
        Assert.False(await Send(requested, spool, client, config, refresh));
        Assert.Equal(RefreshId, refresh.Pending);
        Assert.True(await Send(Report("full_snapshot", 103, refresh.Pending), spool, client, config, refresh));
        Assert.Null(refresh.Pending);
        Assert.Equal(RefreshId, handler.Payloads[2]["agent_runtime"]!["inventory_refresh_id"]!.GetValue<string>());
        Assert.Equal(RefreshId, handler.Payloads[3]["agent_runtime"]!["inventory_refresh_id"]!.GetValue<string>());
    }

    [Fact]
    public async Task BacklogAndFullAcknowledgementsCannotTriggerRefresh()
    {
        var responses = new Queue<(HttpStatusCode Status, string Body)>(new[]
        {
            (HttpStatusCode.OK, "{\"success\":true}"),
            (HttpStatusCode.OK, $"{{\"success\":true,\"inventory_refresh_id\":\"{RefreshId}\"}}"),
            (HttpStatusCode.OK, $"{{\"success\":true,\"inventory_refresh_id\":\"{RefreshId}\"}}"),
        });
        var config = new AgentConfig { ApiKey = "fixture", ServerUrl = "http://127.0.0.1/inventory" };
        using var client = new InventoryClient(config, _log, new FixtureHandler(responses));
        var spool = new InventorySpool(_paths, _log);
        var refresh = new InventoryRefresh();
        spool.Enqueue(Report("heartbeat", 100));

        Assert.True(await Send(Report("heartbeat", 101), spool, client, config, refresh));
        Assert.Null(refresh.Pending);
        Assert.True(await Send(Report("full_snapshot", 102), spool, client, config, refresh));
        Assert.Null(refresh.Pending);
    }

    [Fact]
    public async Task SoftwareSettingsInvalidateOnlyTheAcknowledgedCollection()
    {
        var responses = new Queue<(HttpStatusCode Status, string Body)>(new[]
        {
            (HttpStatusCode.OK, "{\"success\":true}"),
            (HttpStatusCode.OK, "{\"success\":true,\"stale_ignored\":true}"),
            (HttpStatusCode.OK, "{\"success\":true}"),
        });
        var handler = new FixtureHandler(responses);
        var config = new AgentConfig { ApiKey = "fixture", ServerUrl = "http://127.0.0.1/inventory", PortableSoftwareSources = @"C:\FirstTool" };
        using var client = new InventoryClient(config, _log, handler);
        var spool = new InventorySpool(_paths, _log);
        var refresh = new InventoryRefresh();
        var report = Report("full_snapshot", 100000);
        report["software_inventory"] = new JsonObject { ["count"] = 1, ["snapshot_hash"] = "a", ["collected_at"] = 100000 };
        Assert.True(await Send(report, spool, client, config, refresh));
        Assert.False(InventoryCollector.SoftwareInventoryDue(config, _paths, 100001));
        Assert.True(InventoryCollector.SoftwareInventoryDue(config with { SoftwareStoreAppsEnabled = false }, _paths, 100001));
        var changed = config with { PortableSoftwareSources = @"D:\NextTool" };
        Assert.True(InventoryCollector.SoftwareInventoryDue(changed, _paths, 100001));
        Assert.False(InventoryCollector.SoftwareInventoryDue(changed with { SoftwareInventoryIntervalHours = 0 }, _paths, 100001));
        Assert.True(await Send(report, spool, client, changed, refresh));
        Assert.True(InventoryCollector.SoftwareInventoryDue(changed, _paths, 100002));
        Assert.True(await Send(report, spool, client, changed, refresh));
        Assert.False(InventoryCollector.SoftwareInventoryDue(changed, _paths, 100003));
        Assert.False(InventoryCollector.SoftwareInventoryDue(changed with { PortableSoftwareSources = @" D:\NextTool;D:\NextTool; " }, _paths, 100003));
        Assert.True(InventoryCollector.SoftwareInventoryDue(changed with { PortableSoftwareSources = "" }, _paths, 100003));
        var state = File.ReadAllText(_paths.SoftwareInventoryStateFile);
        Assert.DoesNotContain("NextTool", state);
        Assert.All(handler.Payloads, sent => Assert.DoesNotContain("settings_hash", sent.ToJsonString()));
        var legacy = JsonNode.Parse(state)!.AsObject();
        legacy.Remove("settings_hash");
        File.WriteAllText(_paths.SoftwareInventoryStateFile, legacy.ToJsonString());
        Assert.True(InventoryCollector.SoftwareInventoryDue(changed, _paths, 100003));
    }

    [Fact]
    public async Task SoftwareCadenceStartsOnlyAfterCurrentNonStaleAcknowledgement()
    {
        var responses = new Queue<(HttpStatusCode Status, string Body)>(new[]
        {
            (HttpStatusCode.Unauthorized, "{}"),
            (HttpStatusCode.OK, "{\"success\":true,\"stale_ignored\":true}"),
            (HttpStatusCode.OK, "{\"success\":true,\"queued\":true}"),
            (HttpStatusCode.OK, "{\"success\":true}"),
            (HttpStatusCode.OK, "{\"success\":true}"),
        });
        var handler = new FixtureHandler(responses);
        var config = new AgentConfig { ApiKey = "fixture", ServerUrl = "http://127.0.0.1/inventory", InventoryQueueBatch = 0 };
        using var client = new InventoryClient(config, _log, handler);
        var spool = new InventorySpool(_paths, _log);
        var refresh = new InventoryRefresh();
        var report = Report("full_snapshot", 100000);
        report["software_inventory"] = new JsonObject { ["count"] = 1, ["snapshot_hash"] = "first", ["collected_at"] = 100000 };

        Assert.False(await Send(report, spool, client, config, refresh));
        Assert.True(InventoryCollector.SoftwareInventoryDue(config, _paths, 100001));
        Assert.True(await Send(report, spool, client, config, refresh));
        Assert.True(InventoryCollector.SoftwareInventoryDue(config, _paths, 100002));
        Assert.True(await Send(report, spool, client, config, refresh));
        Assert.False(InventoryCollector.SoftwareInventoryDue(config, _paths, 100003));
        Assert.True(InventoryCollector.SoftwareInventoryDue(config, _paths, 100000 + 24 * 3600));
        Assert.True(InventoryCollector.SoftwareInventoryDue(config, _paths, 99999));

        var failedPath = Assert.Single(spool.PendingPaths());
        var failedItem = Assert.IsType<JsonObject>(spool.Read(failedPath));
        failedItem["next_attempt_at"] = DateTimeOffset.UtcNow.ToUnixTimeSeconds() + 3600;
        spool.Write(failedPath, failedItem);
        var backlog = Report("full_snapshot", 90000);
        backlog["software_inventory"] = new JsonObject { ["count"] = 2, ["snapshot_hash"] = "old", ["collected_at"] = 90000 };
        spool.Enqueue(backlog);
        report["software_inventory"]!["collected_at"] = 110000;
        Assert.True(await Send(report, spool, client, config with { PersistState = false, InventoryQueueBatch = 1 }, refresh));
        Assert.Equal(90000, handler.Payloads[4]["software_inventory"]!["collected_at"]!.GetValue<int>());
        var state = JsonNode.Parse(File.ReadAllText(_paths.SoftwareInventoryStateFile))!;
        Assert.Equal(100000, state["collected_at"]!.GetValue<int>());
        Assert.Equal("first", state["snapshot_hash"]!.GetValue<string>());
        Assert.Equal(1, state["count"]!.GetValue<int>());
        Assert.True(InventoryCollector.SoftwareInventoryDue(config, _paths, 186400));
        InventoryCollector.WriteSoftwareState(config, _paths, new JsonObject { ["collected_at"] = 0 }, _log);
        Assert.True(InventoryCollector.SoftwareInventoryDue(config, _paths, 1));
    }

    [Fact]
    public async Task BacklogAcknowledgementCannotReplaceCurrentSoftwareState()
    {
        var responses = new Queue<(HttpStatusCode Status, string Body)>(new[]
        {
            (HttpStatusCode.OK, "{\"success\":true}"),
            (HttpStatusCode.OK, "{\"success\":true}"),
        });
        var handler = new FixtureHandler(responses);
        var config = new AgentConfig { ApiKey = "fixture", ServerUrl = "http://127.0.0.1/inventory", InventoryQueueBatch = 1 };
        using var client = new InventoryClient(config, _log, handler);
        var spool = new InventorySpool(_paths, _log);
        var refresh = new InventoryRefresh();
        InventoryCollector.WriteSoftwareState(config, _paths, new JsonObject { ["collected_at"] = 100000, ["snapshot_hash"] = "current", ["count"] = 1 }, _log);
        var backlog = Report("full_snapshot", 90000);
        backlog["software_inventory"] = new JsonObject { ["collected_at"] = 90000, ["snapshot_hash"] = "old", ["count"] = 2 };
        spool.Enqueue(backlog);

        Assert.True(await Send(Report("heartbeat", 100001), spool, client, config, refresh));
        Assert.Equal(90000, handler.Payloads[1]["software_inventory"]!["collected_at"]!.GetValue<int>());
        Assert.Equal(100000, JsonNode.Parse(File.ReadAllText(_paths.SoftwareInventoryStateFile))!["collected_at"]!.GetValue<int>());
    }


    [Fact]
    public async Task DeliverySurvivesRecoveryAndBacklogAckCannotHideStaleCurrentReport()
    {
        var handler = new FixtureHandler(new(new (HttpStatusCode, string)[]
        {
            (HttpStatusCode.Unauthorized, "{}"),
            (HttpStatusCode.OK, "{\"success\":true,\"queued\":true}"),
            (HttpStatusCode.OK, "{\"success\":true,\"stale_ignored\":true}"),
            (HttpStatusCode.OK, "{\"success\":true}"),
        }));
        var config = new AgentConfig { ApiKey = "fixture", ServerUrl = "http://127.0.0.1/inventory", InventoryQueueBatch = 0 };
        using var client = new InventoryClient(config, _log, handler);
        var spool = new InventorySpool(_paths, _log);
        var refresh = new InventoryRefresh();
        JsonNode Sample() => System.Text.Json.JsonSerializer.SerializeToNode(spool.Delivery.Snapshot(DateTimeOffset.UtcNow.ToUnixTimeSeconds()))!;
        Assert.False(await Send(Report("full_snapshot", 1), spool, client, config, refresh));
        Assert.Equal("access", Sample()["reason"]!.GetValue<string>());
        Assert.Null(Sample()["last_ack_at"]);
        var failure = Sample()["last_failure_at"]!.GetValue<long>();
        Assert.True(await Send(Report("heartbeat", 2), spool, client, config, refresh));
        var ack = Sample()["last_ack_at"]!.GetValue<long>();
        Assert.Equal("ack", Sample()["outcome"]!.GetValue<string>());
        var path = Assert.Single(spool.PendingPaths());
        var pending = spool.Read(path)!;
        pending["next_attempt_at"] = 0;
        spool.Write(path, pending);
        Assert.True(await Send(Report("heartbeat", 3), spool, client, config with { InventoryQueueBatch = 1 }, refresh));
        Assert.Empty(spool.PendingPaths());
        Assert.Equal("stale", Sample()["outcome"]!.GetValue<string>());
        File.WriteAllText(_paths.StatusFile, new JsonObject { ["inventory_delivery"] = Sample() }.ToJsonString());
        spool = new InventorySpool(_paths, _log);
        spool.Delivery.Restore(_paths.StatusFile, DateTimeOffset.UtcNow.ToUnixTimeSeconds());
        Assert.Equal(ack, Sample()["last_ack_at"]!.GetValue<long>());
        Assert.Equal(failure, Sample()["last_failure_at"]!.GetValue<long>());
        Assert.Equal("stale", Sample()["outcome"]!.GetValue<string>());
        Assert.Equal("access", Sample()["reason"]!.GetValue<string>());
    }

    [Fact]
    public void PendingAgeReflectsOriginalEnqueueNotRetryOrPayloadTime()
    {
        var spool = new InventorySpool(_paths, _log);
        Assert.Null(spool.PendingSample(1700000200).OldestSeconds);
        foreach (var at in new[] { 1700000100, 1700000000 })
        {
            var path = Path.Combine(_paths.QueuePendingDir, $"{at}_{Guid.NewGuid():N}.json");
            spool.Write(path, new JsonObject { ["last_error"] = "private", ["attempts"] = 3 });
        }
        Assert.Equal(2, spool.PendingSample(1700000200).Depth);
        Assert.Equal(200L, spool.PendingSample(1700000200).OldestSeconds);
        Assert.Null(spool.PendingSample(1600000000).OldestSeconds);
    }

    [Fact]
    public void DeliveryDoesNotForwardUntrustedStatusOrRawErrors()
    {
        var state = new InventoryDelivery();
        File.WriteAllText(_paths.StatusFile, "{\"inventory_delivery\":{\"last_failure_at\":12,\"outcome\":\"failed\",\"reason\":\"private text\"}}");
        state.Restore(_paths.StatusFile, 13);
        Assert.DoesNotContain("private", System.Text.Json.JsonSerializer.Serialize(state.Snapshot(13)));
        state.Record(SendResult.Fail(null, "private text"), 15);
        Assert.DoesNotContain("private", System.Text.Json.JsonSerializer.Serialize(state.Snapshot(16)));
        state.Record(SendResult.Fail(200, "INVALID_ACK"), 17);
        Assert.Contains("invalid_ack", System.Text.Json.JsonSerializer.Serialize(state.Snapshot(18)));
    }
    private Task<bool> Send(JsonObject payload, InventorySpool spool, InventoryClient client, AgentConfig config, InventoryRefresh refresh)
        => AgentRunner.SendDataAsync(payload, spool, client, config, _log, refresh, CancellationToken.None, _paths);

    private static JsonObject Report(string type, int timestamp, string? refreshId = null)
        => new()
        {
            ["report_type"] = type,
            ["timestamp"] = timestamp,
            ["agent_runtime"] = new JsonObject { ["inventory_refresh_id"] = refreshId },
        };

    public void Dispose()
    {
        _log.Dispose();
        try { Directory.Delete(_root, recursive: true); } catch (Exception) { }
    }

    private sealed class FixtureHandler(Queue<(HttpStatusCode Status, string Body)> responses) : HttpMessageHandler
    {
        internal List<JsonNode> Payloads { get; } = new();

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Payloads.Add(JsonNode.Parse(await request.Content!.ReadAsStringAsync(cancellationToken))!);
            var response = responses.Dequeue();
            return new HttpResponseMessage(response.Status) { Content = new StringContent(response.Body) };
        }
    }
}
