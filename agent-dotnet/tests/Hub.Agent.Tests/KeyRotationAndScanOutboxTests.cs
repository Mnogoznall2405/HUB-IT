using System.Net;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Hub.Agent.Core;
using Hub.Agent.Core.Configuration;
using Hub.Agent.Core.Diagnostics;
using Hub.Agent.Core.Scan;
using Hub.Agent.Core.Support;
using Hub.Agent.Core.Transport;
using Xunit;

namespace Hub.Agent.Tests;

public sealed class KeyRotationAndScanOutboxTests : IDisposable
{
    private readonly string _root;
    private readonly AgentLog _log;

    public KeyRotationAndScanOutboxTests()
    {
        _root = Path.Combine(Path.GetTempPath(), "hub-agent-rotation-tests", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_root);
        _log = AgentLog.Create(Path.Combine(_root, "test.log"), mirrorToConsole: false);
    }

    [Fact]
    public void RotationRewritesOnlyRequestedKeysAndPreservesUnrelatedLines()
    {
        var agentEnv = Path.Combine(_root, "agent.env");
        var scanEnv = Path.Combine(_root, "scan.env");
        var inventoryKey = NewSecret("itinv");
        var scanKey = NewSecret("scan");
        File.WriteAllText(agentEnv,
            "# keep this comment\n" +
            "itinv_agent_api_key=old-inventory\n" +
            "ITINV_AGENT_API_KEY=old-inventory\n" +
            "EXPORT SCAN_AGENT_API_KEY=old-scan\n" +
            "UNRELATED=value # keep this too\n" +
            "scan_agent_api_key=old-duplicate\n");
        File.WriteAllText(scanEnv, "SCAN_AGENT_API_KEY=old-scan\nOTHER_SCAN_SETTING=1\n");

        var updates = AgentKeyRotation.Apply(new JsonObject
        {
            ["itinv_api_key"] = inventoryKey,
            ["scan_api_key"] = scanKey,
        }, agentEnv, scanEnv);

        Assert.Equal(inventoryKey, updates["ITINV_AGENT_API_KEY"]);
        Assert.Equal(scanKey, updates["SCAN_AGENT_API_KEY"]);

        var agentLines = File.ReadAllLines(agentEnv);
        Assert.Contains("# keep this comment", agentLines);
        Assert.Contains("UNRELATED=value # keep this too", agentLines);
        Assert.Contains("itinv_agent_api_key=" + inventoryKey, agentLines);
        Assert.Contains("ITINV_AGENT_API_KEY=" + inventoryKey, agentLines);
        Assert.Contains("EXPORT SCAN_AGENT_API_KEY=" + scanKey, agentLines);
        Assert.Contains("scan_agent_api_key=" + scanKey, agentLines);
        Assert.Equal(2, agentLines.Count(line => line.EndsWith("SCAN_AGENT_API_KEY=" + scanKey, StringComparison.OrdinalIgnoreCase)));
        Assert.DoesNotContain(agentLines, line => line.Contains("old-", StringComparison.Ordinal));

        var scanLines = File.ReadAllLines(scanEnv);
        Assert.Contains("OTHER_SCAN_SETTING=1", scanLines);
        Assert.Contains("SCAN_AGENT_API_KEY=" + scanKey, scanLines);
        Assert.DoesNotContain(scanLines, line => line.Contains("ITINV_AGENT_API_KEY", StringComparison.Ordinal));

        var agentSecurity = new FileInfo(agentEnv).GetAccessControl();
        Assert.True(agentSecurity.AreAccessRulesProtected);
        var broadPrincipals = new[] { "S-1-1-0", "S-1-5-32-545" };
        foreach (var ruleObject in agentSecurity.GetAccessRules(true, false, typeof(System.Security.Principal.SecurityIdentifier)))
        {
            var rule = Assert.IsType<FileSystemAccessRule>(ruleObject);
            Assert.DoesNotContain(rule.IdentityReference.Value, broadPrincipals);
        }
    }

    [Fact]
    public void InvalidOrMissingRotationInputDoesNotRewriteEitherEnvFile()
    {
        var agentEnv = Path.Combine(_root, "agent-invalid.env");
        var scanEnv = Path.Combine(_root, "scan-invalid.env");
        const string agentBefore = "ITINV_AGENT_API_KEY=before-agent\nUNRELATED=1\n";
        const string scanBefore = "SCAN_AGENT_API_KEY=before-scan\n";
        File.WriteAllText(agentEnv, agentBefore);
        File.WriteAllText(scanEnv, scanBefore);

        Assert.Throws<ArgumentException>(() => AgentKeyRotation.Apply(new JsonObject(), agentEnv, scanEnv));
        Assert.Throws<ArgumentException>(() => AgentKeyRotation.Apply(new JsonObject
        {
            ["itinv_api_key"] = NewSecret("valid"),
            ["scan_api_key"] = "short",
        }, agentEnv, scanEnv));
        Assert.Throws<ArgumentException>(() => AgentKeyRotation.Apply(new JsonObject
        {
            ["scan_api_key"] = NewSecret("scan") + "\n" + NewSecret("suffix"),
        }, agentEnv, scanEnv));
        Assert.Throws<ArgumentException>(() => AgentKeyRotation.Apply(new JsonObject
        {
            ["scan_api_key"] = "\n" + NewSecret("scan"),
        }, agentEnv, scanEnv));
        Assert.Throws<ArgumentException>(() => AgentKeyRotation.Apply(new JsonObject
        {
            ["scan_api_key"] = 123,
        }, agentEnv, scanEnv));
        Assert.Throws<ArgumentException>(() => AgentKeyRotation.Apply(new JsonObject
        {
            ["scan_api_key"] = "\"" + NewSecret("scan") + "\"",
        }, agentEnv, scanEnv));
        Assert.Throws<ArgumentException>(() => AgentKeyRotation.Apply(new JsonObject
        {
            ["scan_api_key"] = NewSecret("scan"),
        }, "relative.env", scanEnv));
        Assert.Throws<ArgumentException>(() => AgentKeyRotation.Apply(new JsonObject
        {
            ["scan_api_key"] = NewSecret("scan"),
        }, agentEnv + ":stream", scanEnv));

        Assert.Equal(agentBefore, File.ReadAllText(agentEnv));
        Assert.Equal(scanBefore, File.ReadAllText(scanEnv));
        Assert.Empty(Directory.EnumerateFiles(_root, ".*.tmp"));
    }

    [Fact]
    public async Task RotateKeyTaskPersistsThenPublishesScanAndInventoryKeysWithoutSecretsInResultsOrLogs()
    {
        var paths = new AgentPaths(Path.Combine(_root, "paths-task")).EnsureWritable();
        var agentEnv = Path.Combine(paths.AgentRoot, ".env");
        Directory.CreateDirectory(paths.AgentRoot);
        var oldScan = NewSecret("oldscan");
        var newScan = NewSecret("newscan");
        var newInventory = NewSecret("newinv");
        File.WriteAllText(agentEnv, "SCAN_AGENT_API_KEY=" + oldScan + "\nITINV_AGENT_API_KEY=old-inventory\n");

        var handler = new StubHandler();
        string? inventoryPublished = null;
        using var service = CreateService(paths, handler, oldScan, value => inventoryPublished = value, agentEnv, null);
        var rotatePayload = new JsonObject
        {
            ["itinv_api_key"] = newInventory,
            ["scan_api_key"] = newScan,
        };
        handler.EnqueueJson(new JsonObject
        {
            ["tasks"] = new JsonArray(new JsonObject
            {
                ["task_id"] = "task-rotate",
                ["command"] = "rotate_key",
                ["payload"] = rotatePayload,
            }),
        }.ToJsonString());
        handler.EnqueueJson("{}");
        handler.EnqueueJson("{}");

        service.LoadPatternsForTests();
        await service.PollTasksAsync(CancellationToken.None);

        var resultPosts = handler.Requests
            .Where(request => request.Url.Contains("/tasks/task-rotate/result", StringComparison.Ordinal))
            .ToList();
        Assert.Equal(2, resultPosts.Count);
        Assert.Equal(oldScan, resultPosts[0].ApiKey);
        Assert.Equal(newScan, resultPosts[1].ApiKey);
        var acknowledged = JsonNode.Parse(resultPosts[0].Body)!.AsObject();
        Assert.Equal("acknowledged", acknowledged["status"]!.GetValue<string>());
        Assert.Equal("rotating", acknowledged["result"]!["phase"]!.GetValue<string>());
        var completed = JsonNode.Parse(resultPosts[1].Body)!.AsObject();
        Assert.Equal("completed", completed["status"]!.GetValue<string>());
        Assert.Equal("rotated", completed["result"]!["phase"]!.GetValue<string>());
        Assert.True(completed["result"]!["persisted"]!.GetValue<bool>());
        var keysUpdated = completed["result"]!["keys_updated"]!.AsArray()
            .Select(node => node!.GetValue<string>()).ToArray();
        Assert.Equal(new[] { "ITINV_AGENT_API_KEY", "SCAN_AGENT_API_KEY" }, keysUpdated);

        var serializedResults = string.Join('\n', resultPosts.Select(request => request.Body));
        Assert.DoesNotContain(newScan, serializedResults, StringComparison.Ordinal);
        Assert.DoesNotContain(newInventory, serializedResults, StringComparison.Ordinal);
        Assert.Equal(newScan, service.CurrentApiKey);
        Assert.Equal(newInventory, inventoryPublished);

        var persisted = File.ReadAllText(agentEnv);
        Assert.Contains("SCAN_AGENT_API_KEY=" + newScan, persisted, StringComparison.Ordinal);
        Assert.Contains("ITINV_AGENT_API_KEY=" + newInventory, persisted, StringComparison.Ordinal);
        string logText;
        using (var logStream = new FileStream(_log.Path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
        using (var reader = new StreamReader(logStream))
        {
            logText = reader.ReadToEnd();
        }

        Assert.DoesNotContain(newScan, logText, StringComparison.Ordinal);
        Assert.DoesNotContain(newInventory, logText, StringComparison.Ordinal);
    }

    [Fact]
    public void PrimaryCommitFailureRestoresSecondaryAndDoesNotPublishKey()
    {
        var paths = new AgentPaths(Path.Combine(_root, "paths-rollback")).EnsureWritable();
        var agentEnv = Path.Combine(paths.AgentRoot, ".env");
        var scanEnv = Path.Combine(_root, "scan-rollback.env");
        Directory.CreateDirectory(paths.AgentRoot);
        var oldScan = NewSecret("rollback-old");
        var newScan = NewSecret("rollback-new");
        const string primaryBefore = "SCAN_AGENT_API_KEY=primary-old-scan-value-000000000000\n";
        var secondaryBefore = "# exact secondary\r\nscan_agent_api_key=" + oldScan + "\r\nUNRELATED=keep\r\n";
        File.WriteAllText(agentEnv, primaryBefore);
        File.WriteAllText(scanEnv, secondaryBefore);

        using var primaryLock = new FileStream(agentEnv, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
        var handler = new StubHandler();
        using var service = CreateService(paths, handler, oldScan, null, agentEnv, scanEnv);

        Assert.Throws<InvalidOperationException>(() => service.RunRotateKey(new JsonObject
        {
            ["scan_api_key"] = newScan,
        }));

        Assert.Equal(oldScan, service.CurrentApiKey);
        Assert.Equal(secondaryBefore, File.ReadAllText(scanEnv));
        Assert.Equal(primaryBefore, File.ReadAllText(agentEnv));
        Assert.Empty(Directory.EnumerateFiles(_root, "*.rollback.*.tmp", SearchOption.AllDirectories));
    }

    [Fact]
    public async Task ScanOutboxUsesRotatedKeyAfterRestartWhenRetransmitting()
    {
        var paths = new AgentPaths(Path.Combine(_root, "paths-rekey")).EnsureWritable();
        var agentEnv = Path.Combine(paths.AgentRoot, ".env");
        Directory.CreateDirectory(paths.AgentRoot);
        var oldScan = NewSecret("oldkey");
        var newScan = NewSecret("newkey");
        File.WriteAllText(agentEnv, "SCAN_AGENT_API_KEY=" + oldScan + "\n");

        var firstHandler = new StubHandler();
        firstHandler.EnqueueJson("{}");
        using (var first = CreateService(paths, firstHandler, oldScan, null, agentEnv, null))
        {
            WriteOutboxItem(paths, "0000000001_event.json", ScanPayload("first.txt"));
            await first.DrainOutboxAsync(CancellationToken.None);
            Assert.Equal(oldScan, firstHandler.Requests.Single().ApiKey);
            Assert.Single(Directory.EnumerateFiles(paths.ScanOutboxPendingDir, "*.json"));

            var retryItemPath = Directory.EnumerateFiles(paths.ScanOutboxPendingDir, "*.json").Single();
            var retryItem = JsonNode.Parse(File.ReadAllText(retryItemPath))!.AsObject();
            retryItem["next_attempt_at"] = 0;
            File.WriteAllText(retryItemPath, retryItem.ToJsonString());
            first.RunRotateKey(new JsonObject { ["scan_api_key"] = newScan });
        }

        var secondHandler = new StubHandler();
        secondHandler.EnqueueJson(new JsonObject { ["success"] = true }.ToJsonString());
        using var restarted = CreateService(paths, secondHandler, newScan, null, agentEnv, null);
        await restarted.DrainOutboxAsync(CancellationToken.None);

        Assert.Equal(newScan, secondHandler.Requests.Single().ApiKey);
        Assert.Empty(Directory.EnumerateFiles(paths.ScanOutboxPendingDir, "*.json"));
        Assert.Contains("SCAN_AGENT_API_KEY=" + newScan, File.ReadAllText(agentEnv), StringComparison.Ordinal);
    }

    [Fact]
    public async Task TransientOutboxFailureSurvivesBeyondEightAttemptsAndPermanentStatusGoesDead()
    {
        var paths = new AgentPaths(Path.Combine(_root, "paths-status")).EnsureWritable();
        var transient = WriteOutboxItem(paths, "0000000001_transient.json", ScanPayload("transient.txt"), attempts: 8);
        var permanent = WriteOutboxItem(paths, "0000000002_permanent.json", ScanPayload("permanent.txt"));
        var handler = new StubHandler();
        handler.Enqueue(request =>
        {
            var response = new HttpResponseMessage((HttpStatusCode)503);
            response.Headers.TryAddWithoutValidation("Retry-After", "120");
            return response;
        });
        handler.Enqueue(_ => new HttpResponseMessage((HttpStatusCode)422));

        using var service = CreateService(paths, handler, NewSecret("scan"), null, Path.Combine(paths.AgentRoot, ".env"), null);
        var before = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        await service.DrainOutboxAsync(CancellationToken.None);

        Assert.True(File.Exists(transient));
        var item = JsonNode.Parse(File.ReadAllText(transient))!.AsObject();
        Assert.Equal(9, item["attempts"]!.GetValue<long>());
        var nextAttempt = item["next_attempt_at"]!.GetValue<long>();
        Assert.InRange(nextAttempt - before, 100, 125);
        Assert.False(File.Exists(permanent));
        Assert.Contains(Directory.EnumerateFiles(paths.ScanOutboxDeadDir, "*.json"), path => path.EndsWith("0000000002_permanent.json", StringComparison.Ordinal));
    }

    [Fact]
    public async Task NotDueEntriesDoNotStarveLaterDueOutboxFiles()
    {
        var paths = new AgentPaths(Path.Combine(_root, "paths-fairness")).EnsureWritable();
        var future = DateTimeOffset.UtcNow.ToUnixTimeSeconds() + 3600;
        for (var index = 1; index <= 1001; index++)
        {
            WriteOutboxItem(paths, $"0000{index:00000000}_waiting.json", ScanPayload("waiting.txt"), nextAttemptAt: future);
        }

        var due = WriteOutboxItem(paths, "000000001002_due.json", ScanPayload("due.txt"));
        var handler = new StubHandler();
        handler.EnqueueJson(new JsonObject { ["success"] = true }.ToJsonString());
        using var service = CreateService(paths, handler, NewSecret("scan"), null, Path.Combine(paths.AgentRoot, ".env"), null);

        await service.DrainOutboxAsync(CancellationToken.None);

        Assert.Single(handler.Requests);
        Assert.False(File.Exists(due));
        Assert.Equal(1001, Directory.EnumerateFiles(paths.ScanOutboxPendingDir, "*.json").Count());
    }

    [Fact]
    public async Task RedeliveredLegacyPendingPayloadIsDeliveredButNotDeclaredSuccessfulTraversal()
    {
        var paths = new AgentPaths(Path.Combine(_root, "paths-legacy-orphan")).EnsureWritable();
        var payload = ScanPayload("legacy.txt");
        payload["scan_task_id"] = "legacy-task";
        var legacyItem = new JsonObject
        {
            ["kind"] = "json",
            ["payload"] = payload,
            ["attempts"] = 0,
            ["next_attempt_at"] = 0,
            ["created_at"] = DateTimeOffset.UtcNow.ToUnixTimeSeconds(),
        };
        var legacyPath = Path.Combine(paths.ScanOutboxPendingDir, "0000000001_legacy.json");
        Directory.CreateDirectory(paths.ScanOutboxPendingDir);
        File.WriteAllText(legacyPath, legacyItem.ToJsonString(new JsonSerializerOptions { WriteIndented = true }));
        var unrelatedPayload = ScanPayload("metadata-only.txt");
        unrelatedPayload["scan_task_id"] = "other-task";
        unrelatedPayload["metadata"] = new JsonObject { ["scan_task_id"] = "legacy-task" };
        var unrelatedPath = WriteOutboxItem(paths, "0000000002_metadata_only.json", unrelatedPayload,
            nextAttemptAt: DateTimeOffset.UtcNow.ToUnixTimeSeconds() + 3600);
        var handler = new StubHandler();
        handler.EnqueueJson(new JsonObject
        {
            ["tasks"] = new JsonArray(new JsonObject
            {
                ["task_id"] = "legacy-task",
                ["command"] = "scan_now",
                ["attempt_count"] = 2,
                ["payload"] = new JsonObject
                {
                    ["force_rescan"] = true,
                },
            }),
        }.ToJsonString());
        handler.EnqueueJson(new JsonObject { ["success"] = true }.ToJsonString());
        handler.EnqueueJson(new JsonObject { ["success"] = true }.ToJsonString());
        using var service = CreateService(paths, handler, NewSecret("scan"), null, Path.Combine(paths.AgentRoot, ".env"), null);

        service.LoadPatternsForTests();
        await service.PollTasksAsync(CancellationToken.None);
        var sent = await service.DrainOutboxAsync(CancellationToken.None);

        Assert.Equal(1, sent);
        Assert.Single(handler.Requests, request => request.Url.Contains("/ingest", StringComparison.Ordinal));
        var resultPost = Assert.Single(handler.Requests, request => request.Url.Contains("/tasks/legacy-task/result", StringComparison.Ordinal));
        var body = JsonNode.Parse(resultPost.Body)!.AsObject();
        Assert.Equal("failed", body["status"]!.GetValue<string>());
        Assert.Equal("SCAN_INTERRUPTED", body["error_text"]!.GetValue<string>());
        Assert.False(body["result"]!["ingest_complete"]!.GetValue<bool>());
        Assert.False(File.Exists(legacyPath));
        Assert.True(File.Exists(unrelatedPath));
        Assert.Single(Directory.EnumerateFiles(paths.ScanOutboxPendingDir, "*.json"));
    }

    [Fact]
    public async Task CheckpointFailureRetainsAckedPayloadForRetryAndDoesNotPostResult()
    {
        var paths = new AgentPaths(Path.Combine(_root, "paths-checkpoint-failure")).EnsureWritable();
        var payload = ScanPayload("checkpoint.txt");
        payload["scan_task_id"] = "task-checkpoint";
        payload["event_id"] = "checkpoint-event-id";
        var pendingPath = WriteOutboxItem(paths, "0000000001_checkpoint.json", payload);
        var results = new ScanTaskResultOutbox(paths.ScanAgentRoot, _log);
        results.Save(new ScanTaskReceipt(
            "task-checkpoint",
            new ScanRunStats(1, 1, 0, 0, 0, "completed"),
            new HashSet<string>(StringComparer.Ordinal) { Path.GetFileName(pendingPath) }));
        var markerPath = Directory.EnumerateFiles(Path.Combine(paths.ScanAgentRoot, "outbox", "task_results"), "*.json").Single();
        var firstHandler = new StubHandler();
        firstHandler.EnqueueJson(new JsonObject { ["success"] = true }.ToJsonString());
        using var first = CreateService(paths, firstHandler, NewSecret("scan"), null, Path.Combine(paths.AgentRoot, ".env"), null);

        using (var markerLock = new FileStream(markerPath, FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            await first.DrainOutboxAsync(CancellationToken.None);

            Assert.True(File.Exists(pendingPath));
            Assert.DoesNotContain(firstHandler.Requests, request => request.Url.Contains("/tasks/task-checkpoint/result", StringComparison.Ordinal));
            var lockedMarker = JsonNode.Parse(File.ReadAllText(markerPath))!.AsObject();
            Assert.Contains(lockedMarker["Waiting"]!.AsArray(), node => node!.GetValue<string>() == Path.GetFileName(pendingPath));
        }

        var secondHandler = new StubHandler();
        secondHandler.EnqueueJson(new JsonObject { ["success"] = true }.ToJsonString());
        secondHandler.EnqueueJson(new JsonObject { ["success"] = true }.ToJsonString());
        using var second = CreateService(paths, secondHandler, NewSecret("scan"), null, Path.Combine(paths.AgentRoot, ".env"), null);
        await second.DrainOutboxAsync(CancellationToken.None);

        var retry = Assert.Single(secondHandler.Requests, request => request.Url.Contains("/ingest", StringComparison.Ordinal));
        Assert.Contains("checkpoint-event-id", retry.Body, StringComparison.Ordinal);
        var resultPost = Assert.Single(secondHandler.Requests, request => request.Url.Contains("/tasks/task-checkpoint/result", StringComparison.Ordinal));
        var body = JsonNode.Parse(resultPost.Body)!.AsObject();
        Assert.Equal("server_processing", body["result"]!["phase"]!.GetValue<string>());
        Assert.False(File.Exists(pendingPath));
        Assert.Empty(Directory.EnumerateFiles(Path.Combine(paths.ScanAgentRoot, "outbox", "task_results"), "*.json"));
    }

    [Fact]
    public async Task CorruptOwnerMarkerBlocksOnlyItsPayloadAndUnrelatedOutboxStillDrains()
    {
        var paths = new AgentPaths(Path.Combine(_root, "paths-corrupt-owner")).EnsureWritable();
        var ownedPayload = ScanPayload("owned.txt");
        ownedPayload["scan_task_id"] = "task-corrupt";
        var ownedPath = WriteOutboxItem(paths, "0000000001_owned.json", ownedPayload);
        var unrelatedPath = WriteOutboxItem(paths, "0000000002_unrelated.json", ScanPayload("unrelated.txt"));
        var markerDir = Path.Combine(paths.ScanAgentRoot, "outbox", "task_results");
        Directory.CreateDirectory(markerDir);
        var corruptName = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes("task-corrupt"))) + ".json";
        File.WriteAllText(Path.Combine(markerDir, corruptName), "not valid json");
        var handler = new StubHandler();
        handler.EnqueueJson(new JsonObject { ["success"] = true }.ToJsonString());
        using var service = CreateService(paths, handler, NewSecret("scan"), null, Path.Combine(paths.AgentRoot, ".env"), null);

        var sent = await service.DrainOutboxAsync(CancellationToken.None);

        Assert.Equal(1, sent);
        var ingest = Assert.Single(handler.Requests);
        Assert.Contains("unrelated.txt", ingest.Body, StringComparison.Ordinal);
        Assert.True(File.Exists(ownedPath));
        Assert.False(File.Exists(unrelatedPath));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task PythonHandoffWaitsForAllBatchesAndPreservesSummary(bool redelivery)
    {
        var paths = new AgentPaths(Path.Combine(_root, "paths-python-handoff-" + redelivery)).EnsureWritable();
        const string taskId = "python-task";
        var summary = PythonSummary(21);
        for (var index = 1; index <= 21; index++)
        {
            var name = $"000000{index:000000}_python.json";
            WritePythonItem(paths, name, taskId, index == 21 ? summary : null);
        }

        var handler = new StubHandler();
        if (redelivery)
        {
            handler.EnqueueJson(new JsonObject
            {
                ["tasks"] = new JsonArray(new JsonObject
                {
                    ["task_id"] = taskId,
                    ["command"] = "scan_now",
                    ["attempt_count"] = 2,
                    ["payload"] = new JsonObject { ["force_rescan"] = true },
                }),
            }.ToJsonString());
        }

        for (var index = 0; index < 24; index++)
        {
            handler.EnqueueJson(new JsonObject { ["success"] = true }.ToJsonString());
        }

        using var service = CreateService(paths, handler, NewSecret("scan"), null, Path.Combine(paths.AgentRoot, ".env"), null);
        if (redelivery)
        {
            service.LoadPatternsForTests();
            await service.PollTasksAsync(CancellationToken.None);
        }

        var firstSent = await service.DrainOutboxAsync(CancellationToken.None);

        Assert.Equal(20, firstSent);
        Assert.Equal(20, handler.Requests.Count(request => request.Url.Contains("/ingest", StringComparison.Ordinal)));
        var progressPost = Assert.Single(handler.Requests, request => request.Url.Contains("/tasks/" + taskId + "/result", StringComparison.Ordinal));
        var progress = JsonNode.Parse(progressPost.Body)!.AsObject()["result"]!.AsObject();
        Assert.Equal("agent_outbox", progress["phase"]!.GetValue<string>());
        Assert.False(progress["ingest_complete"]!.GetValue<bool>());
        Assert.Equal(1, progress["outbox_pending"]!.GetValue<int>());
        Assert.Single(Directory.EnumerateFiles(paths.ScanOutboxPendingDir, "*.json"));

        var secondSent = await service.DrainOutboxAsync(CancellationToken.None);

        Assert.Equal(1, secondSent);
        Assert.Equal(21, handler.Requests.Count(request => request.Url.Contains("/ingest", StringComparison.Ordinal)));
        var finalPost = Assert.Single(handler.Requests,
            request => request.Url.Contains("/tasks/" + taskId + "/result", StringComparison.Ordinal)
                       && JsonNode.Parse(request.Body)!.AsObject()["result"]!["phase"]!.GetValue<string>() == "server_processing");
        var finalBody = JsonNode.Parse(finalPost.Body)!.AsObject();
        Assert.Equal("acknowledged", finalBody["status"]!.GetValue<string>());
        var expected = summary.DeepClone().AsObject();
        expected["phase"] = "server_processing";
        expected["ingest_complete"] = true;
        expected["outbox_pending"] = 0;
        Assert.True(JsonNode.DeepEquals(expected, finalBody["result"]));
        Assert.Empty(Directory.EnumerateFiles(paths.ScanOutboxPendingDir, "*.json"));
        Assert.Empty(Directory.EnumerateFiles(Path.Combine(paths.ScanAgentRoot, "outbox", "task_results"), "*.json"));
    }

    [Theory]
    [InlineData("missing-count")]
    [InlineData("conflicting-summaries")]
    public async Task PythonHandoffWithCorruptEmbeddedEvidenceCannotFabricateTraversal(string mode)
    {
        var paths = new AgentPaths(Path.Combine(_root, "paths-python-invalid-" + mode)).EnsureWritable();
        var taskId = "python-invalid-" + mode;
        var first = PythonSummary(mode == "missing-count" ? 3 : 2);
        var second = PythonSummary(2);
        if (mode == "conflicting-summaries")
        {
            second["local_clean"] = 8;
        }

        WritePythonItem(paths, "0000000001_invalid.json", taskId, first);
        WritePythonItem(paths, "0000000002_invalid.json", taskId, mode == "conflicting-summaries" ? second : null);
        var handler = new StubHandler();
        for (var index = 0; index < 4; index++)
        {
            handler.EnqueueJson(new JsonObject { ["success"] = true }.ToJsonString());
        }

        using var service = CreateService(paths, handler, NewSecret("scan"), null, Path.Combine(paths.AgentRoot, ".env"), null);
        var sent = await service.DrainOutboxAsync(CancellationToken.None);

        Assert.Equal(2, sent);
        Assert.Equal(2, handler.Requests.Count(request => request.Url.Contains("/ingest", StringComparison.Ordinal)));
        var resultPost = Assert.Single(handler.Requests, request => request.Url.Contains("/tasks/" + taskId + "/result", StringComparison.Ordinal));
        var body = JsonNode.Parse(resultPost.Body)!.AsObject();
        Assert.Equal("failed", body["status"]!.GetValue<string>());
        Assert.Equal("SCAN_INTERRUPTED", body["error_text"]!.GetValue<string>());
        Assert.False(body["result"]!["ingest_complete"]!.GetValue<bool>());
        Assert.DoesNotContain(handler.Requests,
            request => request.Url.Contains("/tasks/" + taskId + "/result", StringComparison.Ordinal)
                       && JsonNode.Parse(request.Body)!.AsObject()["status"]!.GetValue<string>() != "failed");
    }

    [Theory]
    [InlineData("owner")]
    [InlineData("kind")]
    [InlineData("duplicate-summary")]
    public async Task PythonHandoffMalformedNeighbourDoesNotBlockValidTask(string defect)
    {
        var paths = new AgentPaths(Path.Combine(_root, "paths-python-neighbour-" + defect)).EnsureWritable();
        const string goodTask = "python-good-neighbour";
        const string otherTask = "python-other-neighbour";
        var goodPath = WritePythonItem(paths, "0000000001_good.json", goodTask, PythonSummary(1));
        var badPath = WritePythonItem(paths, "0000000002_bad.json", otherTask, PythonSummary(1));
        var bad = JsonNode.Parse(File.ReadAllText(badPath))!.AsObject();
        if (defect == "owner")
        {
            bad["payload"]!.AsObject()["scan_task_id"] = 42;
        }
        else if (defect == "kind")
        {
            bad["kind"] = 123;
            bad["next_attempt_at"] = DateTimeOffset.UtcNow.ToUnixTimeSeconds() + 3600;
        }

        if (defect == "duplicate-summary")
        {
            var duplicated = bad.ToJsonString().Replace(
                "\"phase\":\"agent_outbox\"",
                "\"phase\":\"agent_outbox\",\"phase\":\"bad\"",
                StringComparison.Ordinal);
            File.WriteAllText(badPath, duplicated);
        }
        else
        {
            File.WriteAllText(badPath, bad.ToJsonString());
        }

        var handler = new StubHandler();
        for (var index = 0; index < 5; index++)
        {
            handler.EnqueueJson(new JsonObject { ["success"] = true }.ToJsonString());
        }

        using var service = CreateService(paths, handler, NewSecret("scan"), null, Path.Combine(paths.AgentRoot, ".env"), null);
        await service.DrainOutboxAsync(CancellationToken.None);

        var goodIngest = Assert.Single(handler.Requests,
            request => request.Url.Contains("/ingest", StringComparison.Ordinal)
                       && request.Body.Contains("0000000001_good.json", StringComparison.Ordinal));
        Assert.Contains("0000000001_good.json", goodIngest.Body, StringComparison.Ordinal);
        var goodResult = Assert.Single(handler.Requests,
            request => request.Url.Contains("/tasks/" + goodTask + "/result", StringComparison.Ordinal)
                       && JsonNode.Parse(request.Body)!.AsObject()["result"]!["phase"]!.GetValue<string>() == "server_processing");
        var goodBody = JsonNode.Parse(goodResult.Body)!.AsObject();
        Assert.Equal("acknowledged", goodBody["status"]!.GetValue<string>());
        Assert.True(goodBody["result"]!["ingest_complete"]!.GetValue<bool>());

        var otherResults = handler.Requests
            .Where(request => request.Url.Contains("/tasks/" + otherTask + "/result", StringComparison.Ordinal))
            .Select(request => JsonNode.Parse(request.Body)!.AsObject())
            .ToList();
        Assert.DoesNotContain(otherResults,
            body => body["status"]!.GetValue<string>() == "completed"
                    || body["result"]!["ingest_complete"]!.GetValue<bool>()
                    || body["result"]!["phase"]!.GetValue<string>() == "server_processing");

        if (defect == "owner")
        {
            Assert.False(File.Exists(badPath));
            Assert.True(File.Exists(Path.Combine(paths.ScanOutboxDeadDir, Path.GetFileName(badPath))));
        }
        else if (defect == "kind")
        {
            Assert.True(File.Exists(badPath));
        }
        else
        {
            Assert.Single(handler.Requests,
                request => request.Url.Contains("/ingest", StringComparison.Ordinal)
                           && request.Body.Contains("0000000002_bad.json", StringComparison.Ordinal));
            var failure = Assert.Single(otherResults);
            Assert.Equal("failed", failure["status"]!.GetValue<string>());
            Assert.Equal("SCAN_INTERRUPTED", failure["error_text"]!.GetValue<string>());
        }
    }

    [Fact]
    public async Task PythonHandoffWaitsForLockedAckedFileBeforeRemovingReceipt()
    {
        var paths = new AgentPaths(Path.Combine(_root, "paths-python-locked")).EnsureWritable();
        const string taskId = "python-locked";
        var pendingPath = WritePythonItem(paths, "0000000001_locked_python.json", taskId, PythonSummary(1));
        var firstHandler = new StubHandler();
        firstHandler.EnqueueJson(new JsonObject { ["success"] = true }.ToJsonString());
        using var first = CreateService(paths, firstHandler, NewSecret("scan"), null, Path.Combine(paths.AgentRoot, ".env"), null);

        using (var lockedPayload = new FileStream(pendingPath, FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            await first.DrainOutboxAsync(CancellationToken.None);

            Assert.True(File.Exists(pendingPath));
            Assert.Single(Directory.EnumerateFiles(Path.Combine(paths.ScanAgentRoot, "outbox", "task_results"), "*.json"));
            Assert.DoesNotContain(firstHandler.Requests, request => request.Url.Contains("/tasks/" + taskId + "/result", StringComparison.Ordinal));
        }

        var secondHandler = new StubHandler();
        secondHandler.EnqueueJson(new JsonObject { ["success"] = true }.ToJsonString());
        using var second = CreateService(paths, secondHandler, NewSecret("scan"), null, Path.Combine(paths.AgentRoot, ".env"), null);
        await second.DrainOutboxAsync(CancellationToken.None);

        Assert.DoesNotContain(secondHandler.Requests, request => request.Url.Contains("/ingest", StringComparison.Ordinal));
        var resultPost = Assert.Single(secondHandler.Requests, request => request.Url.Contains("/tasks/" + taskId + "/result", StringComparison.Ordinal));
        Assert.Equal("server_processing", JsonNode.Parse(resultPost.Body)!["result"]!["phase"]!.GetValue<string>());
        Assert.False(File.Exists(pendingPath));
        Assert.Empty(Directory.EnumerateFiles(Path.Combine(paths.ScanAgentRoot, "outbox", "task_results"), "*.json"));
    }

    [Fact]
    public async Task NativeHandoffRetriesOnlyResultAfterLockedAcceptedFile()
    {
        var paths = new AgentPaths(Path.Combine(_root, "paths-native-handoff-lock")).EnsureWritable();
        const string taskId = "task-native-handoff";
        var payload = ScanPayload("native-locked.txt");
        payload["scan_task_id"] = taskId;
        var pendingPath = WriteOutboxItem(paths, "0000000001_native_locked.json", payload);
        var fileName = Path.GetFileName(pendingPath);
        var results = new ScanTaskResultOutbox(paths.ScanAgentRoot, _log);
        results.Save(new ScanTaskReceipt(
            taskId,
            new ScanRunStats(1, 1, 0, 0, 0, "completed"),
            new HashSet<string>(StringComparer.Ordinal) { fileName }));
        var markerPath = Path.Combine(paths.ScanAgentRoot, "outbox", "task_results", ScanTaskResultOutbox.FileNameFor(taskId));

        var firstHandler = new StubHandler();
        firstHandler.EnqueueJson(new JsonObject { ["success"] = true }.ToJsonString());
        using (var first = CreateService(paths, firstHandler, NewSecret("scan"), null, Path.Combine(paths.AgentRoot, ".env"), null))
        using (var lockedPayload = new FileStream(pendingPath, FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            Assert.False(await first.TryHandoffAsync(CancellationToken.None));

            var ingest = Assert.Single(firstHandler.Requests);
            Assert.EndsWith("/ingest", ingest.Url, StringComparison.Ordinal);
            Assert.True(File.Exists(pendingPath));
            var checkpoint = JsonNode.Parse(File.ReadAllText(markerPath))!.AsObject();
            Assert.Empty(checkpoint["Waiting"]!.AsArray());
            Assert.Contains(checkpoint["Accepted"]!.AsArray(), node => node!.GetValue<string>() == fileName);

            var lockedRestartHandler = new StubHandler();
            using var restartedWhileLocked = CreateService(paths, lockedRestartHandler, NewSecret("scan"), null,
                Path.Combine(paths.AgentRoot, ".env"), null);
            Assert.False(await restartedWhileLocked.TryHandoffAsync(CancellationToken.None));
            Assert.Empty(lockedRestartHandler.Requests);
            Assert.True(File.Exists(pendingPath));
        }

        var strictFailureHandler = new StubHandler();
        strictFailureHandler.EnqueueJson(new JsonObject { ["success"] = false }.ToJsonString());
        using (var strictFailure = CreateService(paths, strictFailureHandler, NewSecret("scan"), null,
            Path.Combine(paths.AgentRoot, ".env"), null))
        {
            Assert.False(await strictFailure.TryHandoffAsync(CancellationToken.None));
        }

        var failedResult = Assert.Single(strictFailureHandler.Requests);
        Assert.Contains("/tasks/" + taskId + "/result", failedResult.Url, StringComparison.Ordinal);
        var failedBody = JsonNode.Parse(failedResult.Body)!.AsObject();
        Assert.Equal("acknowledged", failedBody["status"]!.GetValue<string>());
        Assert.Equal("server_processing", failedBody["result"]!["phase"]!.GetValue<string>());
        Assert.True(failedBody["result"]!["ingest_complete"]!.GetValue<bool>());
        Assert.False(File.Exists(pendingPath));
        Assert.True(File.Exists(markerPath));

        var strictAckHandler = new StubHandler();
        strictAckHandler.EnqueueJson(new JsonObject { ["success"] = true }.ToJsonString());
        using (var strictAck = CreateService(paths, strictAckHandler, NewSecret("scan"), null,
            Path.Combine(paths.AgentRoot, ".env"), null))
        {
            Assert.True(await strictAck.TryHandoffAsync(CancellationToken.None));
        }

        var finalResult = Assert.Single(strictAckHandler.Requests);
        Assert.Contains("/tasks/" + taskId + "/result", finalResult.Url, StringComparison.Ordinal);
        Assert.Empty(Directory.EnumerateFiles(Path.Combine(paths.ScanAgentRoot, "outbox", "task_results"), "*.json"));

        var quietHandler = new StubHandler();
        using var quiet = CreateService(paths, quietHandler, NewSecret("scan"), null, Path.Combine(paths.AgentRoot, ".env"), null);
        Assert.True(await quiet.TryHandoffAsync(CancellationToken.None));
        Assert.Empty(quietHandler.Requests);
        Assert.DoesNotContain(strictFailureHandler.Requests.Concat(strictAckHandler.Requests),
            request => request.Url.Contains("/heartbeat", StringComparison.Ordinal)
                       || request.Url.Contains("/tasks/poll", StringComparison.Ordinal)
                       || request.Url.Contains("/inventory", StringComparison.Ordinal));
    }

    [Theory]
    [InlineData("missing-file")]
    [InlineData("wrong-owner")]
    [InlineData("corrupt-marker")]
    [InlineData("untracked-pending")]
    [InlineData("payload-lock")]
    [InlineData("lease-lock")]
    [InlineData("retry-not-due")]
    public async Task HandoffBlocksOnUnprovenDelivery(string defect)
    {
        var paths = new AgentPaths(Path.Combine(_root, "paths-handoff-block-" + defect)).EnsureWritable();
        const string taskId = "task-handoff-blocked";
        var payload = ScanPayload("blocked.txt");
        payload["scan_task_id"] = defect == "wrong-owner" ? "different-owner" : taskId;
        var nextAttemptAt = defect == "retry-not-due" ? DateTimeOffset.UtcNow.ToUnixTimeSeconds() + 3600 : 0;
        var pendingPath = WriteOutboxItem(paths, "0000000001_blocked.json", payload, nextAttemptAt: nextAttemptAt);
        var fileName = Path.GetFileName(pendingPath);
        var results = new ScanTaskResultOutbox(paths.ScanAgentRoot, _log);
        results.Save(new ScanTaskReceipt(
            taskId,
            new ScanRunStats(1, 1, 0, 0, 0, "completed"),
            new HashSet<string>(StringComparer.Ordinal) { fileName }));
        var markerPath = Path.Combine(paths.ScanAgentRoot, "outbox", "task_results", ScanTaskResultOutbox.FileNameFor(taskId));
        string? untrackedPath = null;
        string? corruptPath = null;
        if (defect == "missing-file")
        {
            File.Delete(pendingPath);
        }
        else if (defect == "corrupt-marker")
        {
            corruptPath = Path.Combine(paths.ScanAgentRoot, "outbox", "task_results", ScanTaskResultOutbox.FileNameFor("corrupt-neighbour"));
            File.WriteAllText(corruptPath, "not valid json");
        }
        else if (defect == "untracked-pending")
        {
            untrackedPath = WriteOutboxItem(paths, "0000000002_untracked.json", ScanPayload("untracked.txt"));
        }

        var handler = new StubHandler();
        for (var index = 0; index < 3; index++)
        {
            handler.EnqueueJson(new JsonObject { ["success"] = true }.ToJsonString());
        }

        using var service = CreateService(paths, handler, NewSecret("scan"), null, Path.Combine(paths.AgentRoot, ".env"), null);
        var ready = false;
        if (defect == "payload-lock")
        {
            using var payloadLock = new FileStream(pendingPath, FileMode.Open, FileAccess.ReadWrite, FileShare.None);
            ready = await service.TryHandoffAsync(CancellationToken.None);
        }
        else if (defect == "lease-lock")
        {
            var leasePath = Path.Combine(paths.ScanAgentRoot, "outbox", "task_results", "delivery.lock");
            Directory.CreateDirectory(Path.GetDirectoryName(leasePath)!);
            using var leaseLock = new FileStream(leasePath, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
            ready = await service.TryHandoffAsync(CancellationToken.None);
        }
        else
        {
            ready = await service.TryHandoffAsync(CancellationToken.None);
        }

        Assert.False(ready);
        if (defect != "missing-file")
        {
            Assert.True(File.Exists(pendingPath));
        }

        if (untrackedPath is not null)
        {
            Assert.True(File.Exists(untrackedPath));
        }

        if (corruptPath is not null)
        {
            Assert.True(File.Exists(corruptPath));
        }

        Assert.True(File.Exists(markerPath));
        Assert.DoesNotContain(handler.Requests,
            request => request.Url.Contains("/heartbeat", StringComparison.Ordinal)
                       || request.Url.Contains("/tasks/poll", StringComparison.Ordinal)
                       || request.Url.Contains("/inventory", StringComparison.Ordinal));
        Assert.DoesNotContain(handler.Requests,
            request => request.Url.Contains("/ingest", StringComparison.Ordinal));
        Assert.DoesNotContain(handler.Requests,
            request => request.Url.Contains("/tasks/", StringComparison.Ordinal)
                       && request.Url.Contains("/result", StringComparison.Ordinal)
                       && JsonNode.Parse(request.Body)!.AsObject()["result"]!["phase"]!.GetValue<string>() == "server_processing");
        Assert.Empty(handler.Requests);
    }

    [Fact]
    public async Task HandoffPermanentRejectionKeepsPendingEvidenceWithoutFinalResult()
    {
        var paths = new AgentPaths(Path.Combine(_root, "paths-handoff-permanent")).EnsureWritable();
        const string taskId = "task-handoff-permanent";
        var payload = ScanPayload("rejected.txt");
        payload["scan_task_id"] = taskId;
        var pendingPath = WriteOutboxItem(paths, "0000000001_rejected.json", payload);
        var results = new ScanTaskResultOutbox(paths.ScanAgentRoot, _log);
        results.Save(new ScanTaskReceipt(
            taskId,
            new ScanRunStats(1, 1, 0, 0, 0, "completed"),
            new HashSet<string>(StringComparer.Ordinal) { Path.GetFileName(pendingPath) }));
        var markerPath = Path.Combine(paths.ScanAgentRoot, "outbox", "task_results", ScanTaskResultOutbox.FileNameFor(taskId));
        var handler = new StubHandler();
        handler.Enqueue(_ => new HttpResponseMessage((HttpStatusCode)422));
        using var service = CreateService(paths, handler, NewSecret("scan"), null, Path.Combine(paths.AgentRoot, ".env"), null);

        Assert.False(await service.TryHandoffAsync(CancellationToken.None));

        var ingest = Assert.Single(handler.Requests);
        Assert.EndsWith("/ingest", ingest.Url, StringComparison.Ordinal);
        Assert.True(File.Exists(pendingPath));
        Assert.False(File.Exists(Path.Combine(paths.ScanOutboxDeadDir, Path.GetFileName(pendingPath))));
        Assert.True(File.Exists(markerPath));
        Assert.DoesNotContain(handler.Requests, request => request.Url.Contains("/result", StringComparison.Ordinal));
        var retryMetadata = JsonNode.Parse(File.ReadAllText(pendingPath))!.AsObject();
        Assert.Equal(0, retryMetadata["attempts"]!.GetValue<long>());
    }

    [Fact]
    public async Task TrackedScanTaskDoesNotFinishBeforeSecondOutboxBatchIsAcknowledged()
    {
        var paths = new AgentPaths(Path.Combine(_root, "paths-batch-barrier")).EnsureWritable();
        var names = new List<string>();
        for (var index = 1; index <= 21; index++)
        {
            var name = $"000000{index:000000}_batch.json";
            names.Add(name);
            var payload = ScanPayload($"batch-{index}.txt");
            payload["scan_task_id"] = "task-batch";
            WriteOutboxItem(paths, name, payload);
        }

        var results = new ScanTaskResultOutbox(paths.ScanAgentRoot, _log);
        results.Save(new ScanTaskReceipt(
            "task-batch",
            new ScanRunStats(21, 21, 0, 0, 0, "completed"),
            names.ToHashSet(StringComparer.Ordinal)));
        var handler = new StubHandler();
        for (var index = 0; index < 22; index++)
        {
            handler.EnqueueJson(new JsonObject { ["success"] = true }.ToJsonString());
        }
        handler.EnqueueJson(new JsonObject { ["success"] = true }.ToJsonString());
        using var service = CreateService(paths, handler, NewSecret("scan"), null, Path.Combine(paths.AgentRoot, ".env"), null);

        var firstSent = await service.DrainOutboxAsync(CancellationToken.None);

        Assert.Equal(20, firstSent);
        Assert.Equal(21, handler.Requests.Count);
        Assert.Single(Directory.EnumerateFiles(paths.ScanOutboxPendingDir, "*.json"));
        var progressPost = Assert.Single(handler.Requests, request => request.Url.Contains("/tasks/task-batch/result", StringComparison.Ordinal));
        var progressBody = JsonNode.Parse(progressPost.Body)!.AsObject();
        Assert.Equal("agent_outbox", progressBody["result"]!["phase"]!.GetValue<string>());
        Assert.False(progressBody["result"]!["ingest_complete"]!.GetValue<bool>());
        Assert.Single(Directory.EnumerateFiles(Path.Combine(paths.ScanAgentRoot, "outbox", "task_results"), "*.json"));

        var secondSent = await service.DrainOutboxAsync(CancellationToken.None);

        Assert.Equal(1, secondSent);
        Assert.Equal(23, handler.Requests.Count);
        Assert.Empty(Directory.EnumerateFiles(paths.ScanOutboxPendingDir, "*.json"));
        var resultPost = Assert.Single(handler.Requests,
            request => request.Url.Contains("/tasks/task-batch/result", StringComparison.Ordinal)
                       && JsonNode.Parse(request.Body)!.AsObject()["result"]!["phase"]!.GetValue<string>() == "server_processing");
        var body = JsonNode.Parse(resultPost.Body)!.AsObject();
        Assert.Equal("acknowledged", body["status"]!.GetValue<string>());
        Assert.Equal("server_processing", body["result"]!["phase"]!.GetValue<string>());
        Assert.True(body["result"]!["ingest_complete"]!.GetValue<bool>());
        Assert.Empty(Directory.EnumerateFiles(Path.Combine(paths.ScanAgentRoot, "outbox", "task_results"), "*.json"));
    }

    [Fact]
    public async Task ConcurrentDrainWithSameScanRootCannotDuplicateIngest()
    {
        var paths = new AgentPaths(Path.Combine(_root, "paths-drain-owner")).EnsureWritable();
        WriteOutboxItem(paths, "0000000001_shared.json", ScanPayload("shared.txt"));
        var firstHandler = new StubHandler();
        var entered = new TaskCompletionSource<object?>(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource<object?>(TaskCreationOptions.RunContinuationsAsynchronously);
        firstHandler.Enqueue(_ =>
        {
            entered.TrySetResult(null);
            release.Task.GetAwaiter().GetResult();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(new JsonObject { ["success"] = true }.ToJsonString(), Encoding.UTF8, "application/json"),
            };
        });
        var secondHandler = new StubHandler();
        secondHandler.EnqueueJson(new JsonObject { ["success"] = true }.ToJsonString());
        using var first = CreateService(paths, firstHandler, NewSecret("scan"), null, Path.Combine(paths.AgentRoot, ".env"), null);
        using var second = CreateService(paths, secondHandler, NewSecret("scan"), null, Path.Combine(paths.AgentRoot, ".env"), null);

        var firstDrain = Task.Run(() => first.DrainOutboxAsync(CancellationToken.None));
        await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        int secondSent;
        try
        {
            secondSent = await second.DrainOutboxAsync(CancellationToken.None);
        }
        finally
        {
            release.TrySetResult(null);
        }

        var firstSent = await firstDrain.WaitAsync(TimeSpan.FromSeconds(5));

        Assert.Equal(0, secondSent);
        Assert.Equal(1, firstSent);
        Assert.Single(firstHandler.Requests);
        Assert.Empty(secondHandler.Requests);
        Assert.Empty(Directory.EnumerateFiles(paths.ScanOutboxPendingDir, "*.json"));
    }

    [Fact]
    public async Task OldestOutboxAgeUsesFilenameTimestampWithoutOpeningPayloadFile()
    {
        var paths = new AgentPaths(Path.Combine(_root, "paths-oldest-age")).EnsureWritable();
        Directory.CreateDirectory(paths.ScanOutboxPendingDir);
        var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        var staleTimestamp = now - 120;
        var lockedPath = Path.Combine(paths.ScanOutboxPendingDir, staleTimestamp + "_locked.json");
        File.WriteAllText(lockedPath, "not-json");
        var handler = new StubHandler();
        handler.EnqueueJson("{}");
        using var service = CreateService(paths, handler, NewSecret("scan"), null, Path.Combine(paths.AgentRoot, ".env"), null);
        await using var exclusiveLock = new FileStream(lockedPath, FileMode.Open, FileAccess.ReadWrite, FileShare.None);

        var heartbeatOk = await service.SendHeartbeatAsync(CancellationToken.None);

        Assert.True(heartbeatOk);
        var heartbeat = JsonNode.Parse(handler.Requests.Single().Body)!.AsObject();
        var age = heartbeat["metadata"]!.AsObject()["outbox_oldest_age_sec"]!.GetValue<long>();
        Assert.InRange(age, 115, 130);
    }

    [Fact]
    public async Task PdfMultipartFallsBackToJsonOnlyForUnavailableEndpointStatuses()
    {
        var paths = new AgentPaths(Path.Combine(_root, "paths-pdf-fallback")).EnsureWritable();
        var payload = PdfPayload();
        var handler = new StubHandler();
        handler.Enqueue(_ => new HttpResponseMessage((HttpStatusCode)404));
        handler.EnqueueJson(new JsonObject { ["success"] = true }.ToJsonString());
        using var service = CreateService(paths, handler, NewSecret("scan"), null, Path.Combine(paths.AgentRoot, ".env"), null);

        var result = await service.SendPayloadAsync(payload, CancellationToken.None);

        Assert.True(result.Success);
        Assert.Equal(2, handler.Requests.Count);
        Assert.EndsWith("/ingest/pdf-slice", handler.Requests[0].Url, StringComparison.Ordinal);
        Assert.EndsWith("/ingest", handler.Requests[1].Url, StringComparison.Ordinal);

        foreach (var status in new[] { 400, 500, 503 })
        {
            var separatePaths = new AgentPaths(Path.Combine(_root, "paths-pdf-" + status)).EnsureWritable();
            var separateHandler = new StubHandler();
            separateHandler.Enqueue(_ => new HttpResponseMessage((HttpStatusCode)status));
            using var separate = CreateService(separatePaths, separateHandler, NewSecret("scan"), null,
                Path.Combine(separatePaths.AgentRoot, ".env"), null);

            var separateResult = await separate.SendPayloadAsync(PdfPayload(), CancellationToken.None);

            Assert.False(separateResult.Success);
            Assert.Equal(status == 400, separateResult.Permanent);
            Assert.Single(separateHandler.Requests);
        }
    }

    [Fact]
    public async Task RestartedForcedReceiptKeepsResolutionsUntilFinalAckAndRemovesOnlyConfirmedDeletedRow()
    {
        var paths = new AgentPaths(Path.Combine(_root, "paths-resolution-retry")).EnsureWritable();
        const string taskId = "task-resolution-retry";
        var deletedPath = Path.Combine(_root, "resolution-deleted.txt");
        var unrelatedPath = Path.Combine(_root, "resolution-unrelated.txt");
        File.WriteAllText(unrelatedPath, "unrelated");
        var statePath = Path.Combine(paths.ScanAgentRoot, "scan_agent_state.json");
        Directory.CreateDirectory(paths.ScanAgentRoot);
        var state = new JsonObject
        {
            ["files"] = new JsonObject
            {
                [deletedPath.ToLowerInvariant()] = new JsonObject
                {
                    ["hash"] = "deleted-hash",
                    ["event_id"] = "deleted-event",
                    ["source_kind"] = "text",
                    ["size"] = 10,
                    ["mtime"] = 100,
                },
                [unrelatedPath.ToLowerInvariant()] = new JsonObject
                {
                    ["hash"] = "unrelated-hash",
                    ["event_id"] = "unrelated-event",
                    ["source_kind"] = "text",
                    ["size"] = 9,
                    ["mtime"] = 100,
                },
            },
            ["hashes"] = new JsonObject
            {
                ["deleted-hash"] = 100,
                ["unrelated-hash"] = 100,
            },
        };
        File.WriteAllText(statePath, state.ToJsonString());

        JsonObject OwnedPayload(string name)
        {
            var payload = ScanPayload(name);
            payload["scan_task_id"] = taskId;
            payload["event_id"] = name + "-event";
            payload["file_hash"] = name + "-hash";
            payload["file_size"] = 1;
            payload["metadata"] = new JsonObject
            {
                ["mtime"] = 100,
                ["analysis_version"] = "scan-ocr3-text10-rus-v9",
                ["analysis_scope"] = "all",
            };
            return payload;
        }

        var firstPath = WriteOutboxItem(paths, "0000000001_first.json", OwnedPayload("first.txt"));
        var secondPath = WriteOutboxItem(paths, "0000000002_second.json", OwnedPayload("second.txt"),
            nextAttemptAt: DateTimeOffset.UtcNow.ToUnixTimeSeconds() + 3600);
        var resolutions = new ScanResolutions(
            new List<ScanResolutionEvent>
            {
                new(deletedPath, "deleted-hash", "deleted-event", "text"),
            },
            new List<ScanResolutionEvent>
            {
                new(unrelatedPath, "clean-old-hash", "clean-event", "text", "clean-current-hash"),
            });
        var results = new ScanTaskResultOutbox(paths.ScanAgentRoot, _log);
        results.Save(new ScanTaskReceipt(
            taskId,
            new ScanRunStats(2, 2, 0, 0, 0, "completed", 1),
            new HashSet<string>(StringComparer.Ordinal) { Path.GetFileName(firstPath), Path.GetFileName(secondPath) },
            Resolutions: resolutions));

        var handler = new StubHandler();
        handler.EnqueueJson(new JsonObject { ["success"] = true }.ToJsonString());
        handler.EnqueueJson(new JsonObject { ["success"] = false }.ToJsonString());
        using (var first = CreateService(paths, handler, NewSecret("scan"), null, Path.Combine(paths.AgentRoot, ".env"), null))
        {
            Assert.Equal(1, await first.DrainOutboxAsync(CancellationToken.None));
        }

        var progressPost = Assert.Single(handler.Requests, request => request.Url.Contains("/tasks/" + taskId + "/result", StringComparison.Ordinal));
        var progress = JsonNode.Parse(progressPost.Body)!.AsObject()["result"]!.AsObject();
        Assert.Equal("agent_outbox", progress["phase"]!.GetValue<string>());
        Assert.False(progress.ContainsKey("force_rescan"));
        Assert.False(progress.ContainsKey("deleted_file_events"));
        Assert.False(progress.ContainsKey("cleaned_file_events"));
        Assert.NotEmpty(Directory.EnumerateFiles(Path.Combine(paths.ScanAgentRoot, "outbox", "task_results"), "*.json"));

        var secondItem = JsonNode.Parse(File.ReadAllText(secondPath))!.AsObject();
        secondItem["next_attempt_at"] = 0;
        File.WriteAllText(secondPath, secondItem.ToJsonString());
        handler.EnqueueJson(new JsonObject { ["success"] = true }.ToJsonString());
        handler.EnqueueJson(new JsonObject { ["success"] = false }.ToJsonString());
        using (var second = CreateService(paths, handler, NewSecret("scan"), null, Path.Combine(paths.AgentRoot, ".env"), null))
        {
            Assert.Equal(1, await second.DrainOutboxAsync(CancellationToken.None));
        }

        var firstFinalPost = handler.Requests
            .Where(request => request.Url.Contains("/tasks/" + taskId + "/result", StringComparison.Ordinal))
            .Skip(1)
            .Single();
        var firstFinal = JsonNode.Parse(firstFinalPost.Body)!.AsObject()["result"]!.AsObject();
        Assert.True(firstFinal["force_rescan"]!.GetValue<bool>());
        var firstDeleted = firstFinal["deleted_file_events"]!.ToJsonString();
        var firstCleaned = firstFinal["cleaned_file_events"]!.ToJsonString();
        Assert.Contains("deleted-event", firstDeleted, StringComparison.Ordinal);
        Assert.Contains("\"file_path\"", firstDeleted, StringComparison.Ordinal);
        Assert.Contains("\"file_hash\"", firstDeleted, StringComparison.Ordinal);
        Assert.Contains("\"event_id\"", firstDeleted, StringComparison.Ordinal);
        Assert.Contains("\"source_kind\"", firstDeleted, StringComparison.Ordinal);
        Assert.DoesNotContain("current_file_hash", firstDeleted, StringComparison.Ordinal);
        Assert.Contains("clean-current-hash", firstCleaned, StringComparison.Ordinal);
        Assert.Contains("\"current_file_hash\"", firstCleaned, StringComparison.Ordinal);
        Assert.NotEmpty(Directory.EnumerateFiles(Path.Combine(paths.ScanAgentRoot, "outbox", "task_results"), "*.json"));
        Assert.True(JsonNode.Parse(File.ReadAllText(statePath))!["files"]!.AsObject().ContainsKey(deletedPath.ToLowerInvariant()));

        handler.EnqueueJson(new JsonObject { ["success"] = true }.ToJsonString());
        using (var third = CreateService(paths, handler, NewSecret("scan"), null, Path.Combine(paths.AgentRoot, ".env"), null))
        {
            Assert.Equal(0, await third.DrainOutboxAsync(CancellationToken.None));
        }

        var retryFinalPost = handler.Requests
            .Where(request => request.Url.Contains("/tasks/" + taskId + "/result", StringComparison.Ordinal))
            .Skip(2)
            .Single();
        var retryFinal = JsonNode.Parse(retryFinalPost.Body)!.AsObject()["result"]!.AsObject();
        Assert.Equal(firstDeleted, retryFinal["deleted_file_events"]!.ToJsonString());
        Assert.Equal(firstCleaned, retryFinal["cleaned_file_events"]!.ToJsonString());
        Assert.Empty(Directory.EnumerateFiles(Path.Combine(paths.ScanAgentRoot, "outbox", "task_results"), "*.json"));
        var savedFiles = JsonNode.Parse(File.ReadAllText(statePath))!["files"]!.AsObject();
        Assert.False(savedFiles.ContainsKey(deletedPath.ToLowerInvariant()));
        Assert.True(savedFiles.ContainsKey(unrelatedPath.ToLowerInvariant()));
    }

    [Fact]
    public async Task ForcedScanCollectsDeletedCleanAndOversizedEventsWithV9Metadata()
    {
        var scanRoot = Path.Combine(_root, "scan-parity-root");
        Directory.CreateDirectory(scanRoot);
        var retainedPath = Path.Combine(scanRoot, "retained.txt");
        var clearedPath = Path.Combine(scanRoot, "cleared.txt");
        var oversizedTextPath = Path.Combine(scanRoot, "oversize.txt");
        var oversizedPdfPath = Path.Combine(scanRoot, "oversize.pdf");
        var removedPath = Path.Combine(scanRoot, "removed.txt");
        File.WriteAllText(retainedPath, "Internal Use Only. Synthetic retained fixture.");
        File.WriteAllText(clearedPath, "A benign replacement.");
        File.WriteAllBytes(oversizedTextPath, new byte[1024 * 1024 + 1]);
        using (var stream = new FileStream(oversizedPdfPath, FileMode.Create, FileAccess.Write, FileShare.None))
        {
            stream.SetLength(PdfWorker.MaxInputBytes + 1L);
        }

        var paths = new AgentPaths(Path.Combine(_root, "paths-scan-parity")).EnsureWritable();
        Directory.CreateDirectory(paths.ScanAgentRoot);
        var statePath = Path.Combine(paths.ScanAgentRoot, "scan_agent_state.json");
        var state = new JsonObject
        {
            ["files"] = new JsonObject
            {
                [removedPath.ToLowerInvariant()] = new JsonObject
                {
                    ["hash"] = "removed-hash",
                    ["event_id"] = "removed-event",
                    ["source_kind"] = "text",
                    ["size"] = 10,
                    ["mtime"] = 100,
                },
                [clearedPath.ToLowerInvariant()] = new JsonObject
                {
                    ["hash"] = "cleared-old-hash",
                    ["event_id"] = "cleared-event",
                    ["source_kind"] = "text",
                    ["size"] = 10,
                    ["mtime"] = 100,
                },
            },
            ["hashes"] = new JsonObject
            {
                ["removed-hash"] = 100,
                ["cleared-old-hash"] = 100,
            },
        };
        File.WriteAllText(statePath, state.ToJsonString());
        var oldRoots = Environment.GetEnvironmentVariable("SCAN_AGENT_ROOTS");
        var oldMax = Environment.GetEnvironmentVariable("SCAN_AGENT_MAX_FILE_MB");
        try
        {
            Environment.SetEnvironmentVariable("SCAN_AGENT_ROOTS", scanRoot);
            Environment.SetEnvironmentVariable("SCAN_AGENT_MAX_FILE_MB", "1");
            var handler = new StubHandler();
            handler.EnqueueJson(new JsonObject
            {
                ["tasks"] = new JsonArray(new JsonObject
                {
                    ["task_id"] = "task-scan-parity",
                    ["command"] = "scan_now",
                    ["payload"] = new JsonObject
                    {
                        ["force_rescan"] = true,
                        ["scan_extensions"] = new JsonArray(".txt", ".pdf"),
                    },
                }),
            }.ToJsonString());
            using var service = CreateService(paths, handler, NewSecret("scan"), null, Path.Combine(paths.AgentRoot, ".env"), null);
            service.LoadPatternsForTests();

            await service.PollTasksAsync(CancellationToken.None);
        }
        finally
        {
            Environment.SetEnvironmentVariable("SCAN_AGENT_ROOTS", oldRoots);
            Environment.SetEnvironmentVariable("SCAN_AGENT_MAX_FILE_MB", oldMax);
        }

        var receipts = new ScanTaskResultOutbox(paths.ScanAgentRoot, _log).Load(out _);
        var receipt = Assert.Single(receipts.Values);
        Assert.Equal(1, receipt.Stats!.LocalClean);
        var deleted = Assert.Single(receipt.Resolutions!.Deleted);
        Assert.Equal("removed-event", deleted.EventId);
        Assert.Equal("removed-hash", deleted.FileHash);
        var cleaned = Assert.Single(receipt.Resolutions.Cleaned);
        Assert.Equal("cleared-event", cleaned.EventId);
        Assert.Equal("cleared-old-hash", cleaned.FileHash);
        Assert.False(string.IsNullOrWhiteSpace(cleaned.CurrentFileHash));
        Assert.NotEqual(cleaned.FileHash, cleaned.CurrentFileHash);

        var payloads = Directory.EnumerateFiles(paths.ScanOutboxPendingDir, "*.json")
            .Select(path => JsonNode.Parse(File.ReadAllText(path))!["payload"]!.AsObject())
            .ToList();
        var retained = Assert.Single(payloads, payload => payload["file_name"]!.GetValue<string>() == "retained.txt");
        Assert.Equal("scan-ocr3-text10-rus-v9", retained["metadata"]!["analysis_version"]!.GetValue<string>());
        var oversizedText = Assert.Single(payloads, payload => payload["file_name"]!.GetValue<string>() == "oversize.txt");
        Assert.Equal("analysis_incomplete", oversizedText["source_kind"]!.GetValue<string>());
        Assert.Equal("file_too_large", oversizedText["metadata"]!["analysis_incomplete_reason"]!.GetValue<string>());
        Assert.Equal(string.Empty, oversizedText["document_b64"]!.GetValue<string>());
        Assert.Equal(string.Empty, oversizedText["text_excerpt"]!.GetValue<string>());
        var oversizedPdf = Assert.Single(payloads, payload => payload["file_name"]!.GetValue<string>() == "oversize.pdf");
        Assert.Equal("pdf_input_too_large", oversizedPdf["metadata"]!["analysis_incomplete_reason"]!.GetValue<string>());
        Assert.Equal(string.Empty, oversizedPdf["pdf_slice_b64"]!.GetValue<string>());
        Assert.DoesNotContain(payloads, payload => payload["file_name"]!.GetValue<string>() == "cleared.txt");
    }

    [Fact]
    public async Task SelectionWithoutDspRuleKeepsPreviousAnalysisVersion()
    {
        var scanRoot = Path.Combine(_root, "scan-selection-root");
        Directory.CreateDirectory(scanRoot);
        File.WriteAllText(Path.Combine(scanRoot, "selected.txt"), "Internal Use Only. Synthetic selection fixture.");
        var paths = new AgentPaths(Path.Combine(_root, "paths-scan-selection")).EnsureWritable();
        var oldRoots = Environment.GetEnvironmentVariable("SCAN_AGENT_ROOTS");
        try
        {
            Environment.SetEnvironmentVariable("SCAN_AGENT_ROOTS", scanRoot);
            var handler = new StubHandler();
            handler.EnqueueJson(new JsonObject
            {
                ["tasks"] = new JsonArray(new JsonObject
                {
                    ["task_id"] = "task-scan-selection",
                    ["command"] = "scan_now",
                    ["payload"] = new JsonObject
                    {
                        ["force_rescan"] = true,
                        ["scan_extensions"] = new JsonArray(".txt"),
                        ["agent_pattern_ids"] = new JsonArray("internal_use_only"),
                    },
                }),
            }.ToJsonString());
            using var service = CreateService(paths, handler, NewSecret("scan"), null, Path.Combine(paths.AgentRoot, ".env"), null);
            service.LoadPatternsForTests();

            await service.PollTasksAsync(CancellationToken.None);
        }
        finally
        {
            Environment.SetEnvironmentVariable("SCAN_AGENT_ROOTS", oldRoots);
        }

        var payload = Directory.EnumerateFiles(paths.ScanOutboxPendingDir, "*.json")
            .Select(path => JsonNode.Parse(File.ReadAllText(path))!["payload"]!.AsObject())
            .Single();
        Assert.Equal("scan-ocr3-text10-rus-v8", payload["metadata"]!["analysis_version"]!.GetValue<string>());
    }

    [Theory]
    [InlineData("WORKSTATION-012-A")]
    [InlineData("WORKSTATION-012-B")]
    public async Task ScanReportsFullNameWithoutChangingBoundId(string hostname)
    {
        var paths = new AgentPaths(Path.Combine(_root, "long-host")).EnsureWritable();
        var handler = new StubHandler();
        var id = Environment.MachineName.ToLowerInvariant();
        handler.EnqueueJson(new JsonObject { ["agent_id"] = hostname.ToLowerInvariant(), ["success"] = true }.ToJsonString());
        handler.EnqueueJson(new JsonObject { ["agent_id"] = id, ["success"] = true }.ToJsonString());
        handler.EnqueueJson("{\"tasks\":[]}");
        using var service = new ScanAgentService(paths, _log, null, handler, "https://scan.test/api/v1/scan",
            NewSecret("scan"), Path.Combine(paths.AgentRoot, ".env"), null, hostnameOverride: hostname);

        await service.SendHeartbeatAsync(CancellationToken.None);
        Assert.False(service.HeartbeatObservation()!["accepted"]!.GetValue<bool>());
        await service.SendHeartbeatAsync(CancellationToken.None);
        Assert.True(service.HeartbeatObservation()!["accepted"]!.GetValue<bool>());
        service.LoadPatternsForTests();
        await service.PollTasksAsync(CancellationToken.None);

        var body = JsonNode.Parse(handler.Requests[0].Body)!;
        Assert.Equal(hostname, body["hostname"]!.GetValue<string>());
        Assert.Equal(id, body["agent_id"]!.GetValue<string>());
        Assert.Contains($"agent_id={id}&", handler.Requests[2].Url, StringComparison.Ordinal);
    }

    [Fact]
    public async Task HeartbeatObservationRequiresAcknowledgementAndKeepsLastSuccess()
    {
        var paths = new AgentPaths(Path.Combine(_root, "paths-observation")).EnsureWritable();
        var handler = new StubHandler();
        var ok = new JsonObject { ["agent_id"] = Environment.MachineName.ToLowerInvariant(), ["success"] = true }.ToJsonString();
        handler.EnqueueJson(ok);
        handler.EnqueueJson("{\"success\":true,\"agent_id\":\"unrelated\"}");
        handler.EnqueueJson("{}");
        handler.Enqueue(_ => new HttpResponseMessage(HttpStatusCode.BadGateway));
        handler.EnqueueJson(ok);
        using var service = CreateService(paths, handler, NewSecret("scan"), null, Path.Combine(paths.AgentRoot, ".env"), null);
        Assert.Null(service.HeartbeatObservation());
        Assert.True(await service.SendHeartbeatAsync(CancellationToken.None));
        var first = service.HeartbeatObservation()!;
        Assert.True(first["accepted"]!.GetValue<bool>());
        var stamp = first["last_ok_at"]!.GetValue<long>();
        Assert.Equal(stamp, first["at"]!.GetValue<long>());
        Assert.Equal(AgentVersion.Value, first["version"]!.GetValue<string>());
        for (int i = 0; i < 3; ++i)
        {
            await service.SendHeartbeatAsync(CancellationToken.None);
            var sample = service.HeartbeatObservation()!;
            Assert.False(sample["accepted"]!.GetValue<bool>());
            Assert.Equal(stamp, sample["last_ok_at"]!.GetValue<long>());
        }
        Assert.True(await service.SendHeartbeatAsync(CancellationToken.None));
        Assert.True(service.HeartbeatObservation()!["accepted"]!.GetValue<bool>());
    }

    [Fact]
    public async Task HeartbeatFailureDoesNotThrowOrPreventTaskPolling()
    {
        var paths = new AgentPaths(Path.Combine(_root, "paths-heartbeat")).EnsureWritable();
        var handler = new StubHandler();
        handler.Enqueue(_ => new HttpResponseMessage((HttpStatusCode)500));
        handler.EnqueueJson(new JsonObject { ["tasks"] = new JsonArray() }.ToJsonString());
        using var service = CreateService(paths, handler, NewSecret("scan"), null, Path.Combine(paths.AgentRoot, ".env"), null);

        var heartbeatOk = await service.SendHeartbeatAsync(CancellationToken.None);
        service.LoadPatternsForTests();
        await service.PollTasksAsync(CancellationToken.None);

        Assert.False(heartbeatOk);
        Assert.Equal(2, handler.Requests.Count);
        Assert.EndsWith("/heartbeat", handler.Requests[0].Url, StringComparison.Ordinal);
        Assert.Contains("/tasks/poll", handler.Requests[1].Url, StringComparison.Ordinal);
        var heartbeat = JsonNode.Parse(handler.Requests[0].Body)!.AsObject();
        Assert.Equal(Environment.MachineName.ToLowerInvariant(), heartbeat["agent_id"]!.GetValue<string>());
        Assert.Equal("online", heartbeat["status"]!.GetValue<string>());
        Assert.True(heartbeat["ip_address"] is not null);
        var metadata = heartbeat["metadata"]!.AsObject();
        Assert.Equal("scan-ocr3-text10-rus-v9", metadata["analysis_version"]!.GetValue<string>());
        Assert.Contains(".pdf", metadata["supported_formats"]!.AsArray().Select(node => node!.GetValue<string>()));
        Assert.Equal(0, metadata["outbox_depth"]!.GetValue<long>());
        Assert.Equal(0, metadata["dead_letter_depth"]!.GetValue<long>());
    }

    [Fact]
    public async Task InventoryClientUsesRotatedKeyForPostAndAuthorizationProbe()
    {
        var oldKey = NewSecret("inventory-old");
        var newKey = NewSecret("inventory-new");
        var handler = new StubHandler();
        handler.EnqueueJson(new JsonObject { ["success"] = true }.ToJsonString());
        handler.EnqueueJson(new JsonObject { ["success"] = true }.ToJsonString());
        handler.EnqueueJson("{}");
        var config = new AgentConfig
        {
            ServerUrl = "http://inventory.test/api/v1/inventory",
            ApiKey = oldKey,
            TimeoutSeconds = 5,
        };
        using var client = new InventoryClient(config, _log, handler);

        var first = await client.PostAsync(new JsonObject { ["timestamp"] = 1 }, CancellationToken.None);
        client.SetApiKey(newKey);
        var second = await client.PostAsync(new JsonObject { ["timestamp"] = 2 }, CancellationToken.None);
        var probe = await client.ProbeAuthorizationAsync(CancellationToken.None);

        Assert.True(first.Success);
        Assert.True(second.Success);
        Assert.True(probe);
        Assert.Equal(oldKey, handler.Requests[0].ApiKey);
        Assert.Equal(newKey, handler.Requests[1].ApiKey);
        Assert.Equal(newKey, handler.Requests[2].ApiKey);
    }

    private ScanAgentService CreateService(
        AgentPaths paths,
        StubHandler handler,
        string scanKey,
        Action<string>? inventoryCallback,
        string agentEnv,
        string? scanEnv)
        => new(paths, _log, inventoryCallback, handler, "http://scan.test/api/v1/scan", scanKey, agentEnv, scanEnv);

    private static JsonObject ScanPayload(string fileName) => new()
    {
        ["agent_id"] = "test-agent",
        ["hostname"] = "test-host",
        ["file_name"] = fileName,
        ["file_path"] = @"C:\Users\test\Desktop\" + fileName,
        ["source_kind"] = "text",
        ["text_excerpt"] = "test",
        ["local_pattern_hits"] = new JsonArray(),
        ["metadata"] = new JsonObject(),
    };

    private static JsonObject PdfPayload()
    {
        var payload = ScanPayload("sample.pdf");
        payload["source_kind"] = "pdf_slice";
        payload["pdf_slice_b64"] = Convert.ToBase64String("%PDF-1.4 test"u8.ToArray());
        payload["document_b64"] = string.Empty;
        return payload;
    }

    private static JsonObject PythonSummary(int pending)
    {
        var summary = JsonNode.Parse("""
            {"phase":"agent_outbox","ingest_complete":false,"outbox_pending":21,"scanned":21,"queued":0,"skipped":0,"deferred":21,"local_incomplete":2,"local_clean":9,"persistence_failed":0,"jobs_total":21,"extension_counts":{".pdf":21}}
            """)!.AsObject();
        summary["outbox_pending"] = pending;
        return summary;
    }

    private static string WritePythonItem(AgentPaths paths, string fileName, string taskId, JsonObject? summary)
    {
        var payload = ScanPayload(fileName);
        payload["scan_task_id"] = taskId;
        payload["event_id"] = fileName;
        var item = new JsonObject
        {
            ["id"] = fileName,
            ["event_id"] = fileName,
            ["payload"] = payload,
            ["attempts"] = 0,
            ["next_attempt_at"] = 0,
        };
        if (summary is not null)
        {
            item["task_result"] = summary.DeepClone();
        }

        Directory.CreateDirectory(paths.ScanOutboxPendingDir);
        var path = Path.Combine(paths.ScanOutboxPendingDir, fileName);
        File.WriteAllText(path, item.ToJsonString());
        return path;
    }

    private static string WriteOutboxItem(
        AgentPaths paths,
        string fileName,
        JsonObject payload,
        int attempts = 0,
        long nextAttemptAt = 0)
    {
        Directory.CreateDirectory(paths.ScanOutboxPendingDir);
        var path = Path.Combine(paths.ScanOutboxPendingDir, fileName);
        var item = new JsonObject
        {
            ["kind"] = "json",
            ["payload"] = payload,
            ["attempts"] = attempts,
            ["next_attempt_at"] = nextAttemptAt,
            ["created_at"] = DateTimeOffset.UtcNow.ToUnixTimeSeconds(),
        };
        File.WriteAllText(path, item.ToJsonString());
        return path;
    }

    private static string NewSecret(string prefix)
        => prefix + "-" + Guid.NewGuid().ToString("N") + Guid.NewGuid().ToString("N")[..8];

    public void Dispose()
    {
        _log.Dispose();
        try
        {
            Directory.Delete(_root, recursive: true);
        }
        catch (Exception)
        {
            // best effort temp cleanup
        }
    }

    private sealed record CapturedRequest(string Method, string Url, string ApiKey, string Body);

    private sealed class StubHandler : HttpMessageHandler
    {
        private readonly object _gate = new();
        private readonly Queue<Func<CapturedRequest, HttpResponseMessage>> _responses = new();

        public List<CapturedRequest> Requests { get; } = new();

        public void Enqueue(Func<CapturedRequest, HttpResponseMessage> response)
        {
            lock (_gate)
            {
                _responses.Enqueue(response);
            }
        }

        public void EnqueueJson(string body, HttpStatusCode status = HttpStatusCode.OK)
        {
            Enqueue(_ => new HttpResponseMessage(status)
            {
                Content = new StringContent(body, Encoding.UTF8, "application/json"),
            });
        }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var body = request.Content is null
                ? string.Empty
                : await request.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false);
            var apiKey = request.Headers.TryGetValues("X-API-Key", out var values)
                ? string.Join(",", values)
                : string.Empty;
            var captured = new CapturedRequest(request.Method.Method, request.RequestUri?.ToString() ?? string.Empty, apiKey, body);
            Func<CapturedRequest, HttpResponseMessage> response;
            lock (_gate)
            {
                Requests.Add(captured);
                if (_responses.Count == 0)
                {
                    throw new HttpRequestException("No stub response queued");
                }

                response = _responses.Dequeue();
            }

            return response(captured);
        }
    }
}
