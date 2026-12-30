using System.Net;
using System.Security.AccessControl;
using System.Text;
using System.Text.Json.Nodes;
using Hub.Agent.Core;
using Hub.Agent.Core.Diagnostics;
using Hub.Agent.Core.Scan;
using Hub.Agent.Core.Support;
using Xunit;

namespace Hub.Agent.Tests;

public sealed class PendingUpdateVerificationTests : IDisposable
{
    private readonly string _root;
    private readonly AgentLog _log;

    public PendingUpdateVerificationTests()
    {
        _root = Path.Combine(Path.GetTempPath(), "hub-agent-pending-update-tests", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_root);
        _log = AgentLog.Create(Path.Combine(_root, "test.log"), mirrorToConsole: false);
    }

    [Fact]
    public async Task TerminalSuccessIsRetriedAfterHttpFailureAndMarkerIsDeletedOnlyAfterDelivery()
    {
        var paths = new AgentPaths(Path.Combine(_root, "data")).EnsureWritable();
        var fixture = WriteMarker(paths, AgentVersion.Value, exitCode: 0);
        var handler = new PendingHandler(_ => new HttpResponseMessage(HttpStatusCode.InternalServerError));
        using var service = CreateService(paths, handler);

        await service.ProcessPendingUpdateAsync(CancellationToken.None);
        Assert.True(File.Exists(fixture.MarkerPath));
        Assert.Equal(1, handler.TaskResultPosts);
        var firstMarker = File.ReadAllText(fixture.MarkerPath);
        Assert.Contains("exit_recorded_at", firstMarker, StringComparison.Ordinal);

        await Task.Delay(1100);
        handler.Respond = _ => ValidAckResponse();
        await service.ProcessPendingUpdateAsync(CancellationToken.None);

        Assert.Equal(2, handler.TaskResultPosts);
        Assert.False(File.Exists(fixture.MarkerPath));
        var finalResult = handler.LastTaskResultBody ?? string.Empty;
        Assert.Contains("\"status\":\"completed\"", finalResult, StringComparison.Ordinal);
        Assert.Contains("\"verified\":true", finalResult, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("MSI (s) (6C:78) [14:48:06:495]: CustomAction StopForUpgrade returned actual error code 44 (note)", "StopForUpgrade", 44)]
    [InlineData("Action ended 14:48:06: InstallFiles. Return value 3.", "InstallFiles", null)]
    [InlineData("CustomAction CheckCleanSlate returned actual error code 88", "CheckCleanSlate", 88)]
    public async Task FailedMigrationPostsOnlyTheFirstKnownAction(string line, string action, int? code)
    {
        var paths = new AgentPaths(Path.Combine(_root, "data")).EnsureWritable();
        var fixture = WriteMarker(paths, AgentVersion.Value, exitCode: 1603);
        File.WriteAllText(fixture.LogPath,
            "Property(S): TEST = CustomAction CheckMigration returned actual error code 2\r\n"
            + line + "\r\nAction ended 14:48:06: InstallFinalize. Return value 3.\r\n"
            + string.Concat(Enumerable.Repeat("Note: 1: 1402 2: private-value\r\n", 70)), Encoding.Unicode);
        var handler = new PendingHandler(_ => ValidAckResponse());
        using var service = CreateService(paths, handler);
        await service.ProcessPendingUpdateAsync(CancellationToken.None);

        var body = JsonNode.Parse(handler.LastTaskResultBody!)!;
        Assert.Equal("failed", body["status"]!.GetValue<string>());
        Assert.Equal(1603, body["result"]!["msi_exit_code"]!.GetValue<int>());
        var diagnostic = body["result"]!["msi_diagnostic"];
        Assert.NotNull(diagnostic);
        Assert.Equal(action, diagnostic["action"]!.GetValue<string>());
        Assert.Equal(code, diagnostic["custom_code"]?.GetValue<int>());
        Assert.DoesNotContain("private-value", handler.LastTaskResultBody, StringComparison.Ordinal);
        Assert.False(File.Exists(fixture.MarkerPath));
    }

    [Fact]
    public async Task FailureSurvivesRestartAfterLostAckAndLogRotation()
    {
        var paths = new AgentPaths(Path.Combine(_root, "data")).EnsureWritable();
        var fixture = WriteMarker(paths, AgentVersion.Value, exitCode: 1603);
        File.WriteAllText(fixture.LogPath, "CustomAction StopForUpgrade returned actual error code 44 (note: private)");
        var handler = new PendingHandler(_ => new HttpResponseMessage(HttpStatusCode.BadGateway));
        using (var first = CreateService(paths, handler))
            await first.ProcessPendingUpdateAsync(CancellationToken.None);
        Assert.True(File.Exists(fixture.MarkerPath));
        Assert.DoesNotContain("private", File.ReadAllText(fixture.MarkerPath), StringComparison.Ordinal);
        var original = JsonNode.Parse(handler.LastTaskResultBody!)!;
        File.Delete(fixture.ExitPath);
        File.Delete(fixture.LogPath);
        var restored = new PendingHandler(_ => ValidAckResponse());
        using (var second = CreateService(paths, restored))
            await second.ProcessPendingUpdateAsync(CancellationToken.None);
        var replay = JsonNode.Parse(restored.LastTaskResultBody!)!;
        Assert.Equal("failed", replay["status"]!.GetValue<string>());
        Assert.Equal(44, replay["result"]!["msi_diagnostic"]!["custom_code"]!.GetValue<int>());
        Assert.True(JsonNode.DeepEquals(original["result"], replay["result"]));
        Assert.False(File.Exists(fixture.MarkerPath));
    }

    [Theory]
    [InlineData("CustomAction Unknown returned actual error code 54", false)]
    [InlineData("CustomAction VerifyUpdate returned actual error code 123456", false)]
    [InlineData("CustomAction VerifyUpdate returned actual error code 51", true)]
    public async Task FailureIgnoresUnknownOrUnrelatedLog(string line, bool wrongAttempt)
    {
        var paths = new AgentPaths(Path.Combine(_root, "data")).EnsureWritable();
        var fixture = WriteMarker(paths, AgentVersion.Value, exitCode: 1603);
        var log = wrongAttempt ? Path.Combine(fixture.PackageRoot, "another.log") : fixture.LogPath;
        File.WriteAllText(log, line);
        if (wrongAttempt)
        {
            var marker = JsonNode.Parse(File.ReadAllText(fixture.MarkerPath))!;
            marker["log_path"] = log;
            AtomicFile.WriteAllText(fixture.MarkerPath, marker.ToJsonString());
        }
        var handler = new PendingHandler(_ => ValidAckResponse());
        using var service = CreateService(paths, handler);
        await service.ProcessPendingUpdateAsync(CancellationToken.None);
        var body = JsonNode.Parse(handler.LastTaskResultBody!)!;
        Assert.Equal("failed", body["status"]!.GetValue<string>());
        Assert.Null(body["result"]!["msi_diagnostic"]);
        Assert.Null(body["result"]!["log_tail"]);
    }

    [Fact]
    public async Task ReplacedTaskCannotInheritSavedFailure()
    {
        var paths = new AgentPaths(Path.Combine(_root, "data")).EnsureWritable();
        var fixture = WriteMarker(paths, AgentVersion.Value, exitCode: 1603);
        var handler = new PendingHandler(_ => new HttpResponseMessage(HttpStatusCode.BadGateway));
        using var service = CreateService(paths, handler);
        await service.ProcessPendingUpdateAsync(CancellationToken.None);
        File.Delete(fixture.ExitPath);
        var replacement = JsonNode.Parse(File.ReadAllText(fixture.MarkerPath))!;
        replacement["task_id"] = "new-task";
        AtomicFile.WriteAllText(fixture.MarkerPath, replacement.ToJsonString());
        handler.Respond = _ => ValidAckResponse();
        await service.ProcessPendingUpdateAsync(CancellationToken.None);
        Assert.Equal(2, handler.TaskResultPosts);
        var replay = JsonNode.Parse(handler.LastTaskResultBody!)!;
        Assert.Equal("acknowledged", replay["status"]!.GetValue<string>());
        Assert.True(File.Exists(fixture.MarkerPath));
    }

    public static IEnumerable<object[]> InvalidAckBodies()
    {
        yield return new object[] { 0, string.Empty };
        yield return new object[] { 0, "<html>proxy</html>" };
        yield return new object[] { 0, "{\"success\":" };
        yield return new object[] { 0, "{\"success\":false}" };
        yield return new object[] { 0, "{\"success\":\"true\"}" };
        yield return new object[] { 0, "{\"ok\":true}" };
        yield return new object[] { 1603, "{\"success\":false}" };
    }

    [Theory]
    [MemberData(nameof(InvalidAckBodies))]
    public async Task TerminalResultIsRetainedUntilStrictJsonAck(int exitCode, string invalidBody)
    {
        var paths = new AgentPaths(Path.Combine(_root, "data", Guid.NewGuid().ToString("N"))).EnsureWritable();
        var fixture = WriteMarker(paths, AgentVersion.Value, exitCode);
        var handler = new PendingHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(invalidBody, Encoding.UTF8, "application/json"),
        });
        using var service = CreateService(paths, handler);

        await service.ProcessPendingUpdateAsync(CancellationToken.None);

        Assert.True(File.Exists(fixture.MarkerPath));
        Assert.Equal(1, handler.TaskResultPosts);
        Assert.Contains(exitCode == 0 ? "\"status\":\"completed\"" : "\"status\":\"failed\"", handler.LastTaskResultBody, StringComparison.Ordinal);

        handler.Respond = _ => ValidAckResponse();
        await service.ProcessPendingUpdateAsync(CancellationToken.None);

        Assert.Equal(2, handler.TaskResultPosts);
        Assert.False(File.Exists(fixture.MarkerPath));

        using var fresh = CreateService(paths, handler);
        await fresh.ProcessPendingUpdateAsync(CancellationToken.None);
        Assert.Equal(2, handler.TaskResultPosts);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task TerminalMarkerWithoutUsableTaskIdIsNeverSentOrDropped(bool emptyTaskId)
    {
        var paths = new AgentPaths(Path.Combine(_root, "data", Guid.NewGuid().ToString("N"))).EnsureWritable();
        var fixture = WriteMarker(paths, AgentVersion.Value, exitCode: 0);
        var marker = JsonNode.Parse(File.ReadAllText(fixture.MarkerPath))!.AsObject();
        if (emptyTaskId)
        {
            marker["task_id"] = string.Empty;
        }
        else
        {
            marker.Remove("task_id");
        }

        AtomicFile.WriteAllText(fixture.MarkerPath, marker.ToJsonString());
        var handler = new PendingHandler(_ => ValidAckResponse());
        using var service = CreateService(paths, handler);

        await service.ProcessPendingUpdateAsync(CancellationToken.None);
        await service.ProcessPendingUpdateAsync(CancellationToken.None);

        Assert.True(File.Exists(fixture.MarkerPath));
        Assert.Equal(0, handler.TaskResultPosts);
    }

    [Fact]
    public async Task CheckpointPreservesAttemptIdAndMalformedMarkerIsRetainedWithoutPosts()
    {
        var paths = new AgentPaths(Path.Combine(_root, "data", Guid.NewGuid().ToString("N"))).EnsureWritable();
        var fixture = WriteMarker(paths, AgentVersion.Value, exitCode: 0);
        var attempt = Guid.NewGuid().ToString("N");
        var marker = JsonNode.Parse(File.ReadAllText(fixture.MarkerPath))!.AsObject();
        marker["attempt_id"] = attempt;
        AtomicFile.WriteAllText(fixture.MarkerPath, marker.ToJsonString());
        var handler = new PendingHandler(_ => new HttpResponseMessage(HttpStatusCode.InternalServerError));
        using var service = CreateService(paths, handler);

        await service.ProcessPendingUpdateAsync(CancellationToken.None);

        var checkpoint = JsonNode.Parse(File.ReadAllText(fixture.MarkerPath))!.AsObject();
        Assert.Equal(attempt, checkpoint["attempt_id"]!.GetValue<string>());
        Assert.True(Text.ToLong(checkpoint["exit_recorded_at"], 0) > 0);
        Assert.Equal(1, handler.TaskResultPosts);

        File.WriteAllText(fixture.MarkerPath, "{\"task_id\":");
        var posts = handler.TaskResultPosts;
        await service.ProcessPendingUpdateAsync(CancellationToken.None);
        Assert.Equal(posts, handler.TaskResultPosts);
        Assert.Equal("{\"task_id\":", File.ReadAllText(fixture.MarkerPath));
    }

    [Fact]
    public async Task BusyUpdateLockDefersSelfUpdateWithoutTerminalFailureOrDownload()
    {
        var paths = new AgentPaths(Path.Combine(_root, "data", Guid.NewGuid().ToString("N"))).EnsureWritable();
        var upgradeRoot = Path.Combine(paths.ProgramDataRoot, "AgentUpgrade");
        Directory.CreateDirectory(Path.Combine(upgradeRoot, "package"));
        SecureUpdateTree(paths);
        var handler = new PendingHandler(_ => ValidAckResponse());
        using var service = CreateService(paths, handler);
        await using var held = new FileStream(Path.Combine(upgradeRoot, "update.lock"), FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None);
        var payload = new JsonObject
        {
            ["msi_url"] = "agent-package",
            ["msi_sha256"] = new string('c', 64),
            ["expected_version"] = "1.4.28",
        };

        var result = await service.RunSelfUpdateAsync(payload, "task-busy", CancellationToken.None);

        Assert.Equal("deferred", result["phase"]!.GetValue<string>());
        Assert.True(result["update_busy"]!.GetValue<bool>());
        Assert.False(result["installer_launched"]!.GetValue<bool>());
        Assert.False(File.Exists(Path.Combine(upgradeRoot, "pending_update.json")));
        Assert.Equal(0, handler.TaskResultPosts);
    }

    [Fact]
    public async Task BusyUpdateLockDoesNotAckOrStartSelfUpdateFromPoll()
    {
        var paths = new AgentPaths(Path.Combine(_root, "data", Guid.NewGuid().ToString("N"))).EnsureWritable();
        var upgradeRoot = Path.Combine(paths.ProgramDataRoot, "AgentUpgrade");
        var packageRoot = Path.Combine(upgradeRoot, "package");
        Directory.CreateDirectory(packageRoot);
        SecureUpdateTree(paths);
        var pollBody = new JsonObject
        {
            ["tasks"] = new JsonArray(new JsonObject
            {
                ["task_id"] = "task-busy",
                ["command"] = "self_update",
                ["attempt_count"] = 1,
                ["payload"] = new JsonObject
                {
                    ["msi_url"] = "agent-package",
                    ["msi_sha256"] = new string('c', 64),
                    ["expected_version"] = "1.4.28",
                },
            }),
        }.ToJsonString();
        var handler = new PendingHandler(request =>
            request.Method == HttpMethod.Get && request.RequestUri?.AbsolutePath.EndsWith("/tasks/poll", StringComparison.Ordinal) == true
                ? new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(pollBody, Encoding.UTF8, "application/json"),
                }
                : ValidAckResponse());
        using var service = CreateService(paths, handler);
        service.LoadPatternsForTests();
        await using var held = new FileStream(Path.Combine(upgradeRoot, "update.lock"), FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None);

        await service.PollTasksAsync(CancellationToken.None);

        var request = Assert.Single(handler.Requests);
        Assert.StartsWith("GET ", request, StringComparison.Ordinal);
        Assert.Contains("/tasks/poll", request, StringComparison.Ordinal);
        Assert.Equal(0, handler.TaskResultPosts);
        Assert.False(File.Exists(Path.Combine(upgradeRoot, "pending_update.json")));
        Assert.Empty(Directory.GetFiles(packageRoot, "agent-*.msi"));
    }

    [Fact]
    public async Task ReplacedMarkerIsNotDeletedAfterOriginalResultAck()
    {
        var paths = new AgentPaths(Path.Combine(_root, "data", Guid.NewGuid().ToString("N"))).EnsureWritable();
        var fixture = WriteMarker(paths, AgentVersion.Value, exitCode: 0);
        var replacementExit = Path.Combine(fixture.PackageRoot, "replacement.exitcode");
        File.WriteAllText(replacementExit, "1603");
        var replacement = new JsonObject
        {
            ["task_id"] = "replacement-task",
            ["expected_version"] = AgentVersion.Value,
            ["previous_version"] = "1.4.17",
            ["msi_path"] = fixture.MsiPath,
            ["log_path"] = fixture.LogPath,
            ["exit_code_path"] = replacementExit,
            ["launched_at"] = DateTimeOffset.UtcNow.ToUnixTimeSeconds(),
            ["msi_sha256"] = fixture.Sha,
        };
        var handler = new PendingHandler(_ => ValidAckResponse());
        handler.BeforeRespond = () => AtomicFile.WriteAllText(fixture.MarkerPath, replacement.ToJsonString());
        using var service = CreateService(paths, handler);

        await service.ProcessPendingUpdateAsync(CancellationToken.None);

        Assert.True(File.Exists(fixture.MarkerPath));
        var retained = File.ReadAllText(fixture.MarkerPath);
        Assert.Contains("replacement-task", retained, StringComparison.Ordinal);
        Assert.Contains("replacement.exitcode", retained, StringComparison.Ordinal);
    }

    [Fact]
    public async Task MissingExitCodeRemainsPendingThenValidExitVerifiesOnceWritten()
    {
        var paths = new AgentPaths(Path.Combine(_root, "data", Guid.NewGuid().ToString("N"))).EnsureWritable();
        var fixture = WriteMarker(paths, AgentVersion.Value, exitCode: null);
        var handler = new PendingHandler(_ => ValidAckResponse());
        using var service = CreateService(paths, handler);

        await service.ProcessPendingUpdateAsync(CancellationToken.None);

        Assert.True(File.Exists(fixture.MarkerPath));
        Assert.Equal(1, handler.TaskResultPosts);
        Assert.Contains("\"status\":\"acknowledged\"", handler.LastTaskResultBody, StringComparison.Ordinal);
        Assert.DoesNotContain("\"verified\":true", handler.LastTaskResultBody, StringComparison.Ordinal);

        File.WriteAllText(fixture.ExitPath, "3010");
        await service.ProcessPendingUpdateAsync(CancellationToken.None);

        Assert.Equal(2, handler.TaskResultPosts);
        Assert.Contains("\"status\":\"completed\"", handler.LastTaskResultBody, StringComparison.Ordinal);
        Assert.Contains("\"verified\":true", handler.LastTaskResultBody, StringComparison.Ordinal);
        Assert.False(File.Exists(fixture.MarkerPath));
    }

    [Fact]
    public void WorkerRejectsStaleAttemptChangedHashAndWrongPathsWithoutDispatch()
    {
        var fixture = WriteWorkerFixture(Guid.NewGuid().ToString("N"), "synthetic package"u8.ToArray());
        var calls = 0;

        Assert.Equal(2, ScanAgentService.FinishMsiUpdateInDirectory(fixture.UpgradeRoot, Guid.NewGuid().ToString("N"), (_, _) => { calls++; return 0; }));
        Assert.Equal(2, ScanAgentService.FinishMsiUpdateInDirectory(fixture.UpgradeRoot, "not-a-guid", (_, _) => { calls++; return 0; }));

        var wrongPath = JsonNode.Parse(File.ReadAllText(fixture.MarkerPath))!.AsObject();
        wrongPath["msi_path"] = Path.Combine(fixture.PackageRoot, "operator-controlled.msi");
        AtomicFile.WriteAllText(fixture.MarkerPath, wrongPath.ToJsonString());
        Assert.Equal(2, ScanAgentService.FinishMsiUpdateInDirectory(fixture.UpgradeRoot, fixture.Attempt, (_, _) => { calls++; return 0; }));

        var changedHash = JsonNode.Parse(File.ReadAllText(fixture.MarkerPath))!.AsObject();
        var wrongSha = new string('0', 64);
        var wrongShaPath = Path.Combine(fixture.PackageRoot, $"agent-{wrongSha}.msi");
        File.Copy(fixture.MsiPath, wrongShaPath);
        changedHash["msi_path"] = wrongShaPath;
        changedHash["msi_sha256"] = wrongSha;
        AtomicFile.WriteAllText(fixture.MarkerPath, changedHash.ToJsonString());
        Assert.Equal(2, ScanAgentService.FinishMsiUpdateInDirectory(fixture.UpgradeRoot, fixture.Attempt, (_, _) => { calls++; return 0; }));

        Assert.Equal(0, calls);
        Assert.False(File.Exists(fixture.ExitPath));
    }

    [Fact]
    public void WorkerWritesSuccessfulExitAtomicallyAndReplayDoesNotRunTwice()
    {
        var fixture = WriteWorkerFixture(Guid.NewGuid().ToString("N"), "synthetic package"u8.ToArray());
        var calls = 0;

        var first = ScanAgentService.FinishMsiUpdateInDirectory(fixture.UpgradeRoot, fixture.Attempt, (msi, log) =>
        {
            calls++;
            Assert.Equal(fixture.MsiPath, msi);
            Assert.Equal(fixture.LogPath, log);
            return 3010;
        });
        var second = ScanAgentService.FinishMsiUpdateInDirectory(fixture.UpgradeRoot, fixture.Attempt, (_, _) =>
        {
            calls++;
            return 0;
        });

        Assert.Equal(0, first);
        Assert.Equal(2, second);
        Assert.Equal(1, calls);
        Assert.Equal("3010", File.ReadAllText(fixture.ExitPath).Trim());
        Assert.True(File.Exists(fixture.ClaimPath));
    }

    [Fact]
    public async Task WorkerClaimBlocksConcurrentSecondInvocation()
    {
        var fixture = WriteWorkerFixture(Guid.NewGuid().ToString("N"), "synthetic package"u8.ToArray());
        using var entered = new ManualResetEventSlim(false);
        using var release = new ManualResetEventSlim(false);
        var calls = 0;
        var first = Task.Run(() => ScanAgentService.FinishMsiUpdateInDirectory(fixture.UpgradeRoot, fixture.Attempt, (_, _) =>
        {
            calls++;
            entered.Set();
            if (!release.Wait(TimeSpan.FromSeconds(10)))
            {
                throw new TimeoutException();
            }

            return 3010;
        }));

        if (!entered.Wait(TimeSpan.FromSeconds(5)))
        {
            release.Set();
            throw new TimeoutException("first worker invocation did not enter the callback");
        }

        int second;
        try
        {
            second = ScanAgentService.FinishMsiUpdateInDirectory(fixture.UpgradeRoot, fixture.Attempt, (_, _) =>
            {
                calls++;
                return 0;
            });
        }
        finally
        {
            release.Set();
        }

        Assert.Equal(2, second);
        Assert.Equal(0, await first);
        Assert.Equal(1, calls);
        Assert.Equal("3010", File.ReadAllText(fixture.ExitPath).Trim());
        Assert.True(File.Exists(fixture.ClaimPath));
    }

    [Fact]
    public void WorkerLaunchExceptionLeavesClaimAndNeverWritesSuccess()
    {
        var fixture = WriteWorkerFixture(Guid.NewGuid().ToString("N"), "synthetic package"u8.ToArray());
        var calls = 0;

        var result = ScanAgentService.FinishMsiUpdateInDirectory(fixture.UpgradeRoot, fixture.Attempt, (_, _) =>
        {
            calls++;
            throw new InvalidOperationException("synthetic launch failure");
        });
        var replay = ScanAgentService.FinishMsiUpdateInDirectory(fixture.UpgradeRoot, fixture.Attempt, (_, _) =>
        {
            calls++;
            return 0;
        });

        Assert.Equal(2, result);
        Assert.Equal(2, replay);
        Assert.Equal(1, calls);
        Assert.True(File.Exists(fixture.ClaimPath));
        Assert.False(File.Exists(fixture.ExitPath));
    }

    [Theory]
    [InlineData(0)]
    [InlineData(1641)]
    [InlineData(3010)]
    public void SuccessExitCodesVerifyOnlyWhenObservedVersionMatches(int exitCode)
    {
        var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        var marker = new JsonObject
        {
            ["expected_version"] = AgentVersion.Value,
            ["previous_version"] = "1.4.17",
            ["launched_at"] = now - 10,
            ["exit_recorded_at"] = now - 5,
        };

        var matching = ScanAgentService.EvaluatePendingUpdate(marker, exitCode, AgentVersion.Value, now);
        Assert.Equal("completed", matching["status"]!.GetValue<string>());
        Assert.True(matching["verified"]!.GetValue<bool>());

        var wrong = ScanAgentService.EvaluatePendingUpdate(marker, exitCode, "0.0.0", now);
        Assert.Equal("acknowledged", wrong["status"]!.GetValue<string>());
        Assert.False(wrong["verified"]!.GetValue<bool>());

        var afterGrace = ScanAgentService.EvaluatePendingUpdate(marker, exitCode, "0.0.0", now + 181);
        Assert.Equal("failed", afterGrace["status"]!.GetValue<string>());
        Assert.False(afterGrace["verified"]!.GetValue<bool>());
    }

    [Fact]
    public void MissingExitCodeTimesOutOnlyAfterFortyFiveMinutes()
    {
        var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        var marker = new JsonObject
        {
            ["expected_version"] = AgentVersion.Value,
            ["launched_at"] = now - 2699,
        };

        Assert.Equal("acknowledged", ScanAgentService.EvaluatePendingUpdate(marker, null, AgentVersion.Value, now)["status"]!.GetValue<string>());
        marker["launched_at"] = now - 2701;
        var timedOut = ScanAgentService.EvaluatePendingUpdate(marker, null, AgentVersion.Value, now);
        Assert.Equal("failed", timedOut["status"]!.GetValue<string>());
        Assert.Equal("timeout", timedOut["msi_exit_class"]!.GetValue<string>());
    }

    [Fact]
    public async Task WrongObservedVersionIsNeverVerifiedAndMarkerRemainsDuringGrace()
    {
        var paths = new AgentPaths(Path.Combine(_root, "data")).EnsureWritable();
        var fixture = WriteMarker(paths, expectedVersion: "9.9.9", exitCode: 0);
        var handler = new PendingHandler(_ => ValidAckResponse());
        using var service = CreateService(paths, handler);

        await service.ProcessPendingUpdateAsync(CancellationToken.None);

        Assert.True(File.Exists(fixture.MarkerPath));
        Assert.Equal(1, handler.TaskResultPosts);
        var result = handler.LastTaskResultBody ?? string.Empty;
        Assert.Contains("\"status\":\"acknowledged\"", result, StringComparison.Ordinal);
        Assert.DoesNotContain("\"verified\":true", result, StringComparison.Ordinal);
        Assert.DoesNotContain("\"phase\":\"verified\"", result, StringComparison.Ordinal);
    }

    [Fact]
    public async Task MarkerWithExitCodeOutsidePackageIsIgnoredAndNoResultIsPosted()
    {
        var paths = new AgentPaths(Path.Combine(_root, "data")).EnsureWritable();
        var upgradeRoot = Path.Combine(paths.ProgramDataRoot, "AgentUpgrade");
        var packageRoot = Path.Combine(upgradeRoot, "package");
        Directory.CreateDirectory(packageRoot);
        SecureUpdateTree(paths);
        var outsideExit = Path.Combine(_root, "outside.exitcode");
        File.WriteAllText(outsideExit, "0");
        var marker = new JsonObject
        {
            ["task_id"] = "unsafe-task",
            ["expected_version"] = AgentVersion.Value,
            ["previous_version"] = "1.4.17",
            ["msi_path"] = Path.Combine(packageRoot, "update.msi"),
            ["log_path"] = Path.Combine(packageRoot, "msiexec.log"),
            ["exit_code_path"] = outsideExit,
            ["launched_at"] = DateTimeOffset.UtcNow.ToUnixTimeSeconds(),
            ["msi_sha256"] = new string('a', 64),
        };
        var markerPath = Path.Combine(upgradeRoot, "pending_update.json");
        AtomicFile.WriteAllText(markerPath, marker.ToJsonString());
        var handler = new PendingHandler(_ => ValidAckResponse());
        using var service = CreateService(paths, handler);

        await service.ProcessPendingUpdateAsync(CancellationToken.None);

        Assert.True(File.Exists(markerPath));
        Assert.Equal(0, handler.TaskResultPosts);
    }

    [Fact]
    public async Task RepeatedPendingTaskDoesNotLaunchAgainAndConflictingTaskFailsExplicitly()
    {
        var paths = new AgentPaths(Path.Combine(_root, "data")).EnsureWritable();
        var fixture = WriteMarker(paths, AgentVersion.Value, exitCode: null);
        var marker = JsonNode.Parse(File.ReadAllText(fixture.MarkerPath))!.AsObject();
        marker["task_id"] = "task-a";
        AtomicFile.WriteAllText(fixture.MarkerPath, marker.ToJsonString());
        var handler = new PendingHandler(_ => ValidAckResponse());
        using var service = CreateService(paths, handler);
        var payload = new JsonObject
        {
            ["msi_url"] = "agent-package",
            ["msi_sha256"] = new string('c', 64),
            ["expected_version"] = "1.4.19",
        };

        var repeated = await service.RunSelfUpdateAsync(payload, "task-a", CancellationToken.None);
        var conflict = await Assert.ThrowsAsync<InvalidOperationException>(
            () => service.RunSelfUpdateAsync(payload, "task-b", CancellationToken.None));

        Assert.Equal("pending_update", repeated["phase"]!.GetValue<string>());
        Assert.Contains("conflicts", conflict.Message, StringComparison.OrdinalIgnoreCase);
        Assert.Equal(0, handler.TaskResultPosts);
    }

    [Theory]
    [InlineData("(A;OICIIO;0xE0010000;;;AU)", true, false)]
    [InlineData("(A;OICIIOID;0xE0010000;;;AU)", true, false)]
    [InlineData("(A;OICI;0xE0010000;;;AU)", false, false)]
    [InlineData("(A;ID;0x10000;;;AU)", false, false)]
    [InlineData("(A;;0x40;;;AU)", false, false)]
    [InlineData("(A;OICIIO;0xE0010000;;;AU)(A;;0x40000;;;BU)", false, false)]
    [InlineData("(A;;FR;;;AU)", true, true)]
    public void AncestorRightsApplyToThisObjectOnly(string rule, bool ancestor, bool target)
    {
        var security = new DirectorySecurity();
        security.SetSecurityDescriptorSddlForm("O:BAG:BAD:(A;;FA;;;SY)(A;;FA;;;BA)" + rule);
        Assert.Equal(ancestor, ScanAgentService.HasTrustedOwnerAndAcl(security, false));
        Assert.Equal(target, ScanAgentService.HasTrustedOwnerAndAcl(security, true));
    }

    [Fact]
    public void ReadOnlyAceIsNotMistakenForWriteAccessButWriteAceIsRejected()
    {
        var paths = new AgentPaths(Path.Combine(_root, "data")).EnsureWritable();
        var staging = Path.Combine(paths.ProgramDataRoot, "AgentUpgrade", "package");
        Directory.CreateDirectory(staging);
        SecureUpdateTree(paths);
        Assert.True(ScanAgentService.TryValidateTrustedDirectoryChain(staging, paths.ProgramDataRoot));

        var everyone = new System.Security.Principal.SecurityIdentifier(System.Security.Principal.WellKnownSidType.WorldSid, null);
        var security = new DirectoryInfo(staging).GetAccessControl();
        security.AddAccessRule(new System.Security.AccessControl.FileSystemAccessRule(
            everyone,
            System.Security.AccessControl.FileSystemRights.ReadAndExecute,
            System.Security.AccessControl.InheritanceFlags.None,
            System.Security.AccessControl.PropagationFlags.None,
            System.Security.AccessControl.AccessControlType.Allow));
        new DirectoryInfo(staging).SetAccessControl(security);
        Assert.True(ScanAgentService.TryValidateTrustedDirectoryChain(staging, paths.ProgramDataRoot));

        security.AddAccessRule(new System.Security.AccessControl.FileSystemAccessRule(
            everyone,
            System.Security.AccessControl.FileSystemRights.WriteData,
            System.Security.AccessControl.InheritanceFlags.None,
            System.Security.AccessControl.PropagationFlags.None,
            System.Security.AccessControl.AccessControlType.Allow));
        new DirectoryInfo(staging).SetAccessControl(security);
        Assert.False(ScanAgentService.TryValidateTrustedDirectoryChain(staging, paths.ProgramDataRoot));
    }

    [Fact]
    public void ReparseStagingIsRefusedWithoutChangingAcl()
    {
        var paths = new AgentPaths(Path.Combine(_root, "data")).EnsureWritable();
        var staging = Path.Combine(paths.ProgramDataRoot, "AgentUpgrade", "package");
        Directory.CreateDirectory(staging);
        SecureUpdateTree(paths);
        var before = new DirectoryInfo(paths.ProgramDataRoot).GetAccessControl().GetSecurityDescriptorBinaryForm();
        Directory.Delete(staging);
        var target = Path.Combine(_root, "reparse-target");
        Directory.CreateDirectory(target);
        Directory.CreateSymbolicLink(staging, target);

        Assert.False(ScanAgentService.TryValidateTrustedDirectoryChain(staging, paths.ProgramDataRoot));
        Assert.Equal(before, new DirectoryInfo(paths.ProgramDataRoot).GetAccessControl().GetSecurityDescriptorBinaryForm());
    }

    private static void SecureDirectories(params string[] directories)
    {
        var trustedSids = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "S-1-5-18",
            "S-1-5-32-544",
        };
        using (var identity = System.Security.Principal.WindowsIdentity.GetCurrent())
        {
            if (!string.IsNullOrEmpty(identity.User?.Value))
            {
                trustedSids.Add(identity.User.Value);
            }
        }

        foreach (var directory in directories)
        {
            var security = new System.Security.AccessControl.DirectorySecurity();
            security.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
            foreach (var sid in trustedSids)
            {
                security.AddAccessRule(new System.Security.AccessControl.FileSystemAccessRule(
                    new System.Security.Principal.SecurityIdentifier(sid),
                    System.Security.AccessControl.FileSystemRights.FullControl,
                    System.Security.AccessControl.InheritanceFlags.ContainerInherit
                    | System.Security.AccessControl.InheritanceFlags.ObjectInherit,
                    System.Security.AccessControl.PropagationFlags.None,
                    System.Security.AccessControl.AccessControlType.Allow));
            }

            new DirectoryInfo(directory).SetAccessControl(security);
        }
    }

    private static HttpResponseMessage ValidAckResponse()
    {
        return new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("{\"success\":true}", Encoding.UTF8, "application/json"),
        };
    }

    private ScanAgentService CreateService(AgentPaths paths, HttpMessageHandler handler)
    {
        var env = Path.Combine(paths.AgentRoot, ".env");
        Directory.CreateDirectory(paths.AgentRoot);
        File.WriteAllText(env, string.Empty);
        return new ScanAgentService(paths, _log, null, handler,
            "https://server.test/api/v1/scan", "scan-test-key-000000000000000000000000", env, null);
    }

    private static UpdateFixture WriteMarker(AgentPaths paths, string expectedVersion, int? exitCode)
    {
        var upgradeRoot = Path.Combine(paths.ProgramDataRoot, "AgentUpgrade");
        var packageRoot = Path.Combine(upgradeRoot, "package");
        Directory.CreateDirectory(packageRoot);
        SecureUpdateTree(paths);
        var exitPath = Path.Combine(packageRoot, "msiexec-test.exitcode");
        if (exitCode is not null)
        {
            File.WriteAllText(exitPath, exitCode.Value.ToString(System.Globalization.CultureInfo.InvariantCulture));
        }

        var sha = new string('b', 64);
        var taskId = "task-" + Guid.NewGuid().ToString("N");
        var msiPath = Path.Combine(packageRoot, "update.msi");
        var logPath = Path.Combine(packageRoot, "msiexec-test.log");
        var marker = new JsonObject
        {
            ["task_id"] = taskId,
            ["expected_version"] = expectedVersion,
            ["previous_version"] = "1.4.17",
            ["msi_path"] = msiPath,
            ["log_path"] = logPath,
            ["exit_code_path"] = exitPath,
            ["launched_at"] = DateTimeOffset.UtcNow.ToUnixTimeSeconds(),
            ["msi_sha256"] = sha,
        };
        var markerPath = Path.Combine(upgradeRoot, "pending_update.json");
        AtomicFile.WriteAllText(markerPath, marker.ToJsonString());
        return new UpdateFixture(markerPath, taskId, msiPath, logPath, exitPath, sha, packageRoot, upgradeRoot);
    }

    private WorkerFixture WriteWorkerFixture(string attempt, byte[] packageBytes)
    {
        var root = Path.Combine(_root, "worker", Guid.NewGuid().ToString("N"));
        var upgradeRoot = Path.Combine(root, "AgentUpgrade");
        var packageRoot = Path.Combine(upgradeRoot, "package");
        Directory.CreateDirectory(packageRoot);
        SecureDirectories(root, upgradeRoot, packageRoot);
        var workerPath = Path.Combine(upgradeRoot, "Hub.UpdateWorker.exe");
        File.WriteAllBytes(workerPath, new byte[] { 1, 2, 3 });
        var sha = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(packageBytes)).ToLowerInvariant();
        var msiPath = Path.Combine(packageRoot, $"agent-{sha}.msi");
        File.WriteAllBytes(msiPath, packageBytes);
        var logPath = Path.Combine(packageRoot, $"msiexec-{attempt}.log");
        var exitPath = Path.Combine(packageRoot, $"msiexec-{attempt}.exitcode");
        var claimPath = Path.Combine(packageRoot, $"msiexec-{attempt}.claim");
        var marker = new JsonObject
        {
            ["task_id"] = "worker-task",
            ["expected_version"] = "9.9.9",
            ["previous_version"] = AgentVersion.Value,
            ["msi_path"] = msiPath,
            ["log_path"] = logPath,
            ["exit_code_path"] = exitPath,
            ["launched_at"] = DateTimeOffset.UtcNow.ToUnixTimeSeconds(),
            ["msi_sha256"] = sha,
            ["attempt_id"] = attempt,
        };
        var markerPath = Path.Combine(upgradeRoot, "pending_update.json");
        AtomicFile.WriteAllText(markerPath, marker.ToJsonString());
        return new WorkerFixture(root, upgradeRoot, packageRoot, markerPath, msiPath, logPath, exitPath, claimPath, attempt, sha);
    }

    private static void SecureUpdateTree(AgentPaths paths)
        => SecureDirectories(
            paths.ProgramDataRoot,
            Path.Combine(paths.ProgramDataRoot, "AgentUpgrade"),
            Path.Combine(paths.ProgramDataRoot, "AgentUpgrade", "package"));

    private sealed record UpdateFixture(string MarkerPath, string TaskId, string MsiPath, string LogPath, string ExitPath, string Sha, string PackageRoot, string UpgradeRoot);

    private sealed record WorkerFixture(string Root, string UpgradeRoot, string PackageRoot, string MarkerPath, string MsiPath, string LogPath, string ExitPath, string ClaimPath, string Attempt, string Sha);

    private sealed class PendingHandler : HttpMessageHandler
    {
        public PendingHandler(Func<HttpRequestMessage, HttpResponseMessage> respond)
        {
            Respond = respond;
        }

        public Func<HttpRequestMessage, HttpResponseMessage> Respond { get; set; }
        public Action? BeforeRespond { get; set; }
        public int TaskResultPosts { get; private set; }
        public List<string> Requests { get; } = new();
        public string? LastTaskResultBody { get; private set; }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Requests.Add(request.Method.Method + " " + request.RequestUri?.AbsolutePath);
            if (request.RequestUri?.AbsolutePath.EndsWith("/result", StringComparison.Ordinal) == true)
            {
                TaskResultPosts++;
                LastTaskResultBody = request.Content is null ? string.Empty : await request.Content.ReadAsStringAsync(cancellationToken);
            }

            BeforeRespond?.Invoke();
            return Respond(request);
        }
    }

    public void Dispose()
    {
        _log.Dispose();
        try
        {
            Directory.Delete(_root, recursive: true);
        }
        catch (IOException)
        {
        }
    }
}
