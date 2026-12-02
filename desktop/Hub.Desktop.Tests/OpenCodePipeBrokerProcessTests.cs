using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using Hub.AgentIsolation;
using Xunit;

namespace Hub.Desktop.Tests;

public sealed partial class OpenCodePipeBrokerProcessTests
{
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task PersistentSqliteReopensSessionWithoutCopyingAcrossAppContainers(bool crash)
    {
        if (Environment.GetEnvironmentVariable("HUB_RUN_OPENCODE_SHIM_TESTS") != "1") return;

        using var fixture = new ShimFixture();
        Directory.CreateDirectory(Path.Combine(fixture.Path, "project"));
        const string title = "Persistent session canary";
        string id;
        string previousProfile;
        using (var source = StartIsolatedShimHarness(OpenCodeShimTestArtifacts.Resolve(), persistentTestRoot: fixture.Path))
        {
            previousProfile = source.ProfilePath;
            using var handler = new OpenCodeEgressHttpMessageHandler();
            await using var broker = source.CreateBroker(new ExactUriEgressPolicy([]), handler);
            await broker.StartAsync().WaitAsync(TimeSpan.FromSeconds(15));
            var body = JsonSerializer.SerializeToUtf8Bytes(new { title, model = new { providerID = "hub", id = "chat" } });
            await using (var created = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata(
                "POST", "/api/session", [new("content-type", "application/json")], body)).AsTask().WaitAsync(TimeSpan.FromSeconds(10)))
            {
                Assert.True((await created.ResponseStart.WaitAsync(TimeSpan.FromSeconds(10))).Status is 200 or 201);
                using var result = JsonDocument.Parse(await ReadResponseBody(created));
                id = result.RootElement.GetProperty("data").GetProperty("id").GetString()!;
                Assert.False(string.IsNullOrEmpty(id));
            }
            if (crash) source.Process.Terminate();
            else await broker.ShutdownAsync().WaitAsync(TimeSpan.FromSeconds(10));
            Assert.True(await source.Process.WaitForExitAsync(TimeSpan.FromSeconds(10)), source.Pipes.GetErrorOutput());
        }

        using var restored = StartIsolatedShimHarness(OpenCodeShimTestArtifacts.Resolve(), persistentTestRoot: fixture.Path);
        Assert.NotEqual(previousProfile, restored.ProfilePath);
        using var restoreHandler = new OpenCodeEgressHttpMessageHandler();
        await using var reader = restored.CreateBroker(new ExactUriEgressPolicy([]), restoreHandler);
        await reader.StartAsync().WaitAsync(TimeSpan.FromSeconds(15));
        await using var list = await reader.StartApiRequestAsync(new OpenCodeApiRequestMetadata("GET", "/api/session", [])).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Equal(200, (await list.ResponseStart.WaitAsync(TimeSpan.FromSeconds(10))).Status);
        using var sessions = JsonDocument.Parse(await ReadResponseBody(list));
        Assert.Contains(sessions.RootElement.GetProperty("data").EnumerateArray(), entry =>
            entry.GetProperty("id").GetString() == id && entry.GetProperty("title").GetString() == title);
        await reader.ShutdownAsync().WaitAsync(TimeSpan.FromSeconds(10));
    }

    [Fact]
    public async Task BrokerCanUseCoreApisFromShimInsideStandardAppContainerWithoutNetworkCapabilities()
    {
        if (!string.Equals(Environment.GetEnvironmentVariable("HUB_RUN_OPENCODE_SHIM_TESTS"), "1", StringComparison.Ordinal))
        {
            return;
        }

        var artifacts = OpenCodeShimTestArtifacts.Resolve();
        using var harness = StartIsolatedShimHarness(artifacts);

        try
        {
            using var handler = new OpenCodeEgressHttpMessageHandler();
            await using var broker = harness.CreateBroker(new ExactUriEgressPolicy([]), handler);
            await broker.StartAsync().WaitAsync(TimeSpan.FromSeconds(15));
            await using var stream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata("GET", "/api/info", [])).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
            var metadata = await stream.ResponseStart.WaitAsync(TimeSpan.FromSeconds(10));
            Assert.Equal(200, metadata.Status);
            var body = new MemoryStream();
            using var bodyTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            await foreach (var chunk in stream.Body.ReadAllAsync(bodyTimeout.Token))
            {
                body.Write(chunk);
            }

            await stream.Completion.WaitAsync(TimeSpan.FromSeconds(10));
            Assert.Contains("2.4.3", Encoding.UTF8.GetString(body.ToArray()), StringComparison.Ordinal);

            await using var eventStream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata("GET", "/api/event", [])).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
            var eventMetadata = await eventStream.ResponseStart.WaitAsync(TimeSpan.FromSeconds(10));
            Assert.Equal(200, eventMetadata.Status);
            Assert.Contains("text/event-stream", eventMetadata.Headers.FirstOrDefault(header => string.Equals(header.Key, "content-type", StringComparison.OrdinalIgnoreCase)).Value, StringComparison.OrdinalIgnoreCase);

            using var eventReadTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            string firstEvent;
            do
            {
                firstEvent = Encoding.UTF8.GetString(await eventStream.Body.ReadAsync(eventReadTimeout.Token));
            }
            while (!firstEvent.Contains("server.connected", StringComparison.Ordinal));

            await using var listStream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata("GET", "/api/session", [])).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
            var listBody = await ReadResponseBody(listStream);
            Assert.Equal(200, (await listStream.ResponseStart).Status);
            using (var listDocument = JsonDocument.Parse(listBody))
            {
                Assert.Equal(JsonValueKind.Array, listDocument.RootElement.GetProperty("data").ValueKind);
            }

            eventStream.Cancel();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => eventStream.Completion);

            var createBody = Encoding.UTF8.GetBytes("{\"title\":\"deterministic-test\",\"model\":{\"providerID\":\"hub\",\"id\":\"chat\"}}");
            await using var createStream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata(
                "POST",
                "/api/session",
                [new KeyValuePair<string, string>("content-type", "application/json")],
                createBody)).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
            var createdBody = await ReadResponseBody(createStream);
            var createMetadata = await createStream.ResponseStart;
            Assert.True(createMetadata.Status is 200 or 201, "Unexpected session.create status " + createMetadata.Status + ": " + Encoding.UTF8.GetString(createdBody));
            using (var createdDocument = JsonDocument.Parse(createdBody))
            {
                Assert.False(string.IsNullOrWhiteSpace(createdDocument.RootElement.GetProperty("data").GetProperty("id").GetString()));
            }

            await broker.ShutdownAsync().WaitAsync(TimeSpan.FromSeconds(10));
            Assert.True(await harness.Process.WaitForExitAsync(TimeSpan.FromSeconds(5)), "The real shim process did not exit after the broker Shutdown frame. stderr=" + harness.Pipes.GetErrorOutput());
            await harness.Pipes.ErrorDrainCompleted.WaitAsync(TimeSpan.FromSeconds(5));
        }
        catch (Exception exception)
        {
            throw new InvalidOperationException("The AppContainer shim broker smoke failed. stderr=" + harness.Pipes.GetErrorOutput(), exception);
        }
        finally
        {
            try { if (!harness.Process.HasExited) harness.Process.Terminate(); } catch { }
        }
    }


    [Fact]
    public async Task RealOpenCodeCanUsePermittedMockLlmThroughBrokerInsideStandardAppContainer()
    {
        if (!string.Equals(Environment.GetEnvironmentVariable("HUB_RUN_OPENCODE_SHIM_TESTS"), "1", StringComparison.Ordinal))
        {
            return;
        }

        var artifacts = OpenCodeShimTestArtifacts.Resolve();
        using var llm = new MockOpenAiServer();
        using var harness = StartIsolatedShimHarness(artifacts, useProjectDirectory: true);
        var projectDirectory = harness.WorkingDirectory;

        var eventText = new StringBuilder();
        try
        {
            var policy = new ExactUriEgressPolicy([
                new OpenCodeEgressRule
                {
                    Scheme = "http",
                    Host = "127.0.0.1",
                    Port = llm.Port,
                    Methods = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "POST" },
                    ExactPaths = new HashSet<string>(StringComparer.Ordinal) { "/v1/chat/completions" },
                    ExactQuery = string.Empty,
                    AllowedRequestHeaders = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
                    {
                        "content-type",
                        "accept",
                        "user-agent",
                    },
                    NetworkScope = OpenCodeEgressNetworkScope.PrivateNetworkAllowed,
                    MaxRequestBodyBytes = 1024 * 1024,
                    MaxResponseBodyBytes = 1024 * 1024,
                    TotalTimeout = TimeSpan.FromSeconds(30),
                    InjectedHeaders = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase),
                },
            ]);
            using var handler = new OpenCodeEgressHttpMessageHandler();
            await using var broker = harness.CreateBroker(policy, handler, CreateHubTestConfigJson(llm.Port));
            await broker.StartAsync().WaitAsync(TimeSpan.FromSeconds(15));

            await using var eventStream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata("GET", "/api/event", [])).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
            var eventMetadata = await eventStream.ResponseStart.WaitAsync(TimeSpan.FromSeconds(10));
            Assert.Equal(200, eventMetadata.Status);
            var eventReader = Task.Run(async () =>
            {
                try
                {
                    await foreach (var chunk in eventStream.Body.ReadAllAsync(CancellationToken.None))
                    {
                        eventText.Append(Encoding.UTF8.GetString(chunk));
                    }
                }
                catch (OperationCanceledException)
                {
                }
            });

            var createBody = Encoding.UTF8.GetBytes("{}");
            await using var createStream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata(
                "POST",
                "/api/session",
                [new KeyValuePair<string, string>("content-type", "application/json")],
                createBody)).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
            var createdBody = await ReadResponseBody(createStream);
            using var createdDocument = JsonDocument.Parse(createdBody);
            var sessionId = createdDocument.RootElement.GetProperty("data").GetProperty("id").GetString();
            Assert.False(string.IsNullOrWhiteSpace(sessionId));

            var providerText = string.Empty;
            var modelText = string.Empty;
            var sawMock = false;
            for (var attempt = 0; attempt < 30 && !sawMock; attempt++)
            {
                await using var providersStream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata("GET", "/api/provider?location%5Bdirectory%5D=" + Uri.EscapeDataString(projectDirectory), [])).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
                providerText = Encoding.UTF8.GetString(await ReadResponseBody(providersStream));
                await using var modelsStream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata("GET", "/api/model?location%5Bdirectory%5D=" + Uri.EscapeDataString(projectDirectory), [])).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
                modelText = Encoding.UTF8.GetString(await ReadResponseBody(modelsStream));
                sawMock = HasActiveMockProviderAndChatModel(providerText, modelText);
                if (!sawMock) await Task.Delay(500);
            }

            Assert.True(sawMock, "The configured mock provider/model did not activate. providers=" + providerText + " models=" + modelText);

            var promptBody = Encoding.UTF8.GetBytes("{\"text\":\"ping\"}");
            await using var promptStream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata(
                "POST",
                $"/api/session/{sessionId}/prompt",
                [new KeyValuePair<string, string>("content-type", "application/json")],
                promptBody)).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
            var promptResponse = await ReadResponseBody(promptStream);
            Assert.Equal(200, (await promptStream.ResponseStart).Status);

            await llm.FirstChatRequest.Task.WaitAsync(TimeSpan.FromSeconds(15));
            await using var waitStream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata(
                "POST",
                $"/api/experimental/session/{sessionId}/wait",
                [])).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
            _ = await ReadResponseBody(waitStream);
            Assert.Equal(204, (await waitStream.ResponseStart).Status);

            await using var messagesStream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata(
                "GET",
                $"/api/session/{sessionId}/message",
                [])).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
            var messagesBody = await ReadResponseBody(messagesStream);
            Assert.Equal(200, (await messagesStream.ResponseStart).Status);
            Assert.Contains("mock-ok", Encoding.UTF8.GetString(messagesBody), StringComparison.Ordinal);
            Assert.Contains(llm.ChatRequests, body => body.Contains("\"ping\"", StringComparison.Ordinal) && body.Contains("\"stream\":true", StringComparison.Ordinal));
            Assert.True(llm.CompletedResponseChunkWrites >= 4, "The mock LLM did not write the completed SSE response as incremental delayed chunks. writes=" + llm.CompletedResponseChunkWrites);

            llm.ArmHangForNextRequest();
            await using var cancelPromptStream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata(
                "POST",
                $"/api/session/{sessionId}/prompt",
                [new KeyValuePair<string, string>("content-type", "application/json")],
                promptBody)).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
            _ = await ReadResponseBody(cancelPromptStream);
            await llm.HangingRequestStarted.Task.WaitAsync(TimeSpan.FromSeconds(15));

            var interruptStarted = Stopwatch.GetTimestamp();
            await using var interruptStream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata(
                "POST",
                $"/api/session/{sessionId}/interrupt",
                [])).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
            var interruptBody = await ReadResponseBody(interruptStream);
            Assert.Equal(200, (await interruptStream.ResponseStart).Status);
            Assert.Contains("\"interrupted\":true", Encoding.UTF8.GetString(interruptBody), StringComparison.Ordinal);
            await llm.HangingRequestDisconnected.Task.WaitAsync(TimeSpan.FromSeconds(10));
            var upstreamDisconnectMs = Stopwatch.GetElapsedTime(interruptStarted).TotalMilliseconds;
            Assert.True(upstreamDisconnectMs < 2_000, "Upstream cancellation took too long: " + upstreamDisconnectMs + " ms");
            var upstreamRequestsAfterInterrupt = llm.ChatRequests.Count;
            await Task.Delay(500);
            Assert.Equal(upstreamRequestsAfterInterrupt, llm.ChatRequests.Count);

            eventStream.Cancel();
            await eventReader.WaitAsync(TimeSpan.FromSeconds(5));
            var events = eventText.ToString();
            Assert.Contains("server.connected", events, StringComparison.Ordinal);
            Assert.Contains("mock-ok", events, StringComparison.Ordinal);

            await broker.ShutdownAsync().WaitAsync(TimeSpan.FromSeconds(10));
            Assert.True(await harness.Process.WaitForExitAsync(TimeSpan.FromSeconds(5)), "The real shim process did not exit after the broker Shutdown frame. stderr=" + harness.Pipes.GetErrorOutput());
            if (await Task.WhenAny(harness.Pipes.ErrorDrainCompleted, Task.Delay(TimeSpan.FromSeconds(1))) != harness.Pipes.ErrorDrainCompleted)
            {
                harness.Pipes.Dispose();
            }

            await harness.Pipes.ErrorDrainCompleted.WaitAsync(TimeSpan.FromSeconds(5));
        }
        catch (Exception exception)
        {
            throw new InvalidOperationException("The real OpenCode mock-LLM broker test failed. stderr=" + harness.Pipes.GetErrorOutput() + " requests=" + string.Join("\n---\n", llm.ChatRequests) + " events=" + eventText, exception);
        }
        finally
        {
            try { if (!harness.Process.HasExited) harness.Process.Terminate(); } catch { }
        }
    }

    [Fact]
    public async Task RepeatedRealShimCreateShutdownCyclesInsideStandardAppContainerReleaseResources()
    {
        if (!string.Equals(Environment.GetEnvironmentVariable("HUB_RUN_OPENCODE_SHIM_TESTS"), "1", StringComparison.Ordinal))
        {
            return;
        }

        var artifacts = OpenCodeShimTestArtifacts.Resolve();
        var measurements = new List<string>();
        for (var cycle = 1; cycle <= 3; cycle++)
        {
            var harness = StartIsolatedShimHarness(artifacts);
            var profilePath = harness.ProfilePath;
            var fixturePath = harness.FixturePath;
            try
            {
                using var handler = new OpenCodeEgressHttpMessageHandler();
                await using var broker = harness.CreateBroker(new ExactUriEgressPolicy([]), handler);
                await broker.StartAsync().WaitAsync(TimeSpan.FromSeconds(15));

                await using var stream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata("GET", "/api/info", [])).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
                var metadata = await stream.ResponseStart.WaitAsync(TimeSpan.FromSeconds(10));
                Assert.Equal(200, metadata.Status);
                var body = await ReadResponseBody(stream);
                Assert.Contains("2.4.3", Encoding.UTF8.GetString(body), StringComparison.Ordinal);

                using var processMetrics = Process.GetProcessById(harness.Process.ProcessId);
                var runningUsage = CaptureResourceUsage(processMetrics);

                await broker.ShutdownAsync().WaitAsync(TimeSpan.FromSeconds(10));
                Assert.True(await harness.Process.WaitForExitAsync(TimeSpan.FromSeconds(5)), "The real shim process did not exit after the broker Shutdown frame in cycle " + cycle + ". stderr=" + harness.Pipes.GetErrorOutput());
                Assert.Equal(0, harness.Process.ExitCode);
                await harness.Pipes.ErrorDrainCompleted.WaitAsync(TimeSpan.FromSeconds(5));

                var finalUsage = CaptureResourceUsage(processMetrics);
                var usage = finalUsage.FallbackTo(runningUsage);
                var jobUsage = harness.Process.QueryJobResourceUsage();
                Assert.Equal(0u, jobUsage.ActiveProcesses);
                Assert.True(jobUsage.TotalProcesses >= 1u, "The job accounting did not count the shim process in cycle " + cycle + ".");
                Assert.True(jobUsage.PeakProcessMemoryBytes > 0ul, "The job accounting did not report per-process peak memory in cycle " + cycle + ".");
                Assert.True(jobUsage.PeakJobMemoryBytes > 0ul, "The job accounting did not report job peak memory in cycle " + cycle + ".");
                Assert.True(usage.PeakWorkingSetBytes.HasValue, "Peak working set was unavailable in cycle " + cycle + ".");
                Assert.True(usage.UserCpuTime.HasValue, "User CPU time was unavailable in cycle " + cycle + ".");
                var peakWorkingSetBytes = usage.PeakWorkingSetBytes.GetValueOrDefault();
                var userCpuTime = usage.UserCpuTime.GetValueOrDefault();
                var totalCpuTime = usage.TotalCpuTime ?? userCpuTime;
                Assert.True(peakWorkingSetBytes > 0, "Peak working set must be positive in cycle " + cycle + ".");
                Assert.True(peakWorkingSetBytes <= harness.Limits.ProcessMemoryLimitBytes, FormattableString.Invariant($"Peak working set {peakWorkingSetBytes} exceeded the per-process memory limit {harness.Limits.ProcessMemoryLimitBytes} in cycle {cycle}."));
                Assert.True(peakWorkingSetBytes <= harness.Limits.JobMemoryLimitBytes, FormattableString.Invariant($"Peak working set {peakWorkingSetBytes} exceeded the job memory limit {harness.Limits.JobMemoryLimitBytes} in cycle {cycle}."));
                Assert.True(jobUsage.PeakProcessMemoryBytes <= (ulong)harness.Limits.ProcessMemoryLimitBytes, FormattableString.Invariant($"Job peak process memory {jobUsage.PeakProcessMemoryBytes} exceeded the per-process memory limit {harness.Limits.ProcessMemoryLimitBytes} in cycle {cycle}."));
                Assert.True(jobUsage.PeakJobMemoryBytes <= (ulong)harness.Limits.JobMemoryLimitBytes, FormattableString.Invariant($"Job peak memory {jobUsage.PeakJobMemoryBytes} exceeded the job memory limit {harness.Limits.JobMemoryLimitBytes} in cycle {cycle}."));
                Assert.True(userCpuTime <= harness.Limits.PerProcessUserTimeLimit, FormattableString.Invariant($"User CPU {userCpuTime} exceeded the per-process CPU limit {harness.Limits.PerProcessUserTimeLimit} in cycle {cycle}."));
                Assert.True(jobUsage.TotalUserTime <= harness.Limits.PerJobUserTimeLimit, FormattableString.Invariant($"Job user CPU {jobUsage.TotalUserTime} exceeded the per-job CPU limit {harness.Limits.PerJobUserTimeLimit} in cycle {cycle}."));

                var measurement = FormattableString.Invariant($"cycle {cycle}: peakWorkingSetBytes={peakWorkingSetBytes}, userCpuMs={userCpuTime.TotalMilliseconds:F3}, totalCpuMs={totalCpuTime.TotalMilliseconds:F3}, jobProcesses={jobUsage.TotalProcesses}, jobPeakMemoryBytes={jobUsage.PeakJobMemoryBytes}, jobUserCpuMs={jobUsage.TotalUserTime.TotalMilliseconds:F3}");
                measurements.Add(measurement);
                Console.WriteLine("OpenCode shim lifecycle " + measurement);
            }
            catch (Exception exception)
            {
                throw new InvalidOperationException("OpenCode shim lifecycle cycle " + cycle + " failed. stderr=" + harness.Pipes.GetErrorOutput(), exception);
            }
            finally
            {
                try { if (!harness.Process.HasExited) harness.Process.Terminate(); } catch { }
                harness.Dispose();
            }

            Assert.False(Directory.Exists(profilePath), "The AppContainer profile directory was not cleaned up in cycle " + cycle + ": " + profilePath);
            Assert.False(Directory.Exists(fixturePath), "The staged shim artifact directory was not cleaned up in cycle " + cycle + ": " + fixturePath);
        }

        Assert.Equal(3, measurements.Count);
    }

    [Fact]
    public async Task RealOpenCodeSpawnsPinnedDocsMcpThroughRestrictedSpawnerInsideStandardAppContainer()
    {
        if (!string.Equals(Environment.GetEnvironmentVariable("HUB_RUN_OPENCODE_SHIM_TESTS"), "1", StringComparison.Ordinal))
        {
            return;
        }

        var artifacts = OpenCodeShimTestArtifacts.Resolve();
        using var llm = new MockOpenAiServer();
        using var harness = StartIsolatedShimHarness(artifacts, useProjectDirectory: true);
        try
        {
            var policy = new ExactUriEgressPolicy([
                new OpenCodeEgressRule
                {
                    Scheme = "http",
                    Host = "127.0.0.1",
                    Port = llm.Port,
                    Methods = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "POST" },
                    ExactPaths = new HashSet<string>(StringComparer.Ordinal) { "/v1/chat/completions" },
                    ExactQuery = string.Empty,
                    AllowedRequestHeaders = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
                    {
                        "content-type",
                        "accept",
                        "user-agent",
                    },
                    NetworkScope = OpenCodeEgressNetworkScope.PrivateNetworkAllowed,
                    MaxRequestBodyBytes = 1024 * 1024,
                    MaxResponseBodyBytes = 1024 * 1024,
                    TotalTimeout = TimeSpan.FromSeconds(30),
                    InjectedHeaders = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase),
                },
            ]);
            using var handler = new OpenCodeEgressHttpMessageHandler();
            await using var broker = harness.CreateBroker(policy, handler, CreateHubTestConfigJson(llm.Port, includeDocsMcp: true));
            await broker.StartAsync().WaitAsync(TimeSpan.FromSeconds(15));

            var createBody = Encoding.UTF8.GetBytes("{}");
            await using var createStream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata(
                "POST",
                "/api/session",
                [new KeyValuePair<string, string>("content-type", "application/json")],
                createBody)).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
            var createdBody = await ReadResponseBody(createStream);
            using var createdDocument = JsonDocument.Parse(createdBody);
            var sessionId = createdDocument.RootElement.GetProperty("data").GetProperty("id").GetString();
            Assert.False(string.IsNullOrWhiteSpace(sessionId));

            var promptBody = Encoding.UTF8.GetBytes("{\"text\":\"ping\"}");
            await using var promptStream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata(
                "POST",
                $"/api/session/{sessionId}/prompt",
                [new KeyValuePair<string, string>("content-type", "application/json")],
                promptBody)).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
            _ = await ReadResponseBody(promptStream);
            await llm.FirstChatRequest.Task.WaitAsync(TimeSpan.FromSeconds(20));
            await using var firstWaitStream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata(
                "POST",
                $"/api/experimental/session/{sessionId}/wait",
                [])).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
            _ = await ReadResponseBody(firstWaitStream);
            Assert.Equal(204, (await firstWaitStream.ResponseStart).Status);

            // The first turn can race the cold start of the self-contained .NET MCP child: OpenCode's
            // startup grace is deliberately short, while connection setup continues in the background.
            // A second turn is the stable observable point at which tools/list must already have reached
            // the model catalog. This still exercises the real Bun→dotnet spawn inside the AppContainer.
            await using var secondPromptStream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata(
                "POST",
                $"/api/session/{sessionId}/prompt",
                [new KeyValuePair<string, string>("content-type", "application/json")],
                promptBody)).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
            _ = await ReadResponseBody(secondPromptStream);

            var deadline = DateTime.UtcNow.AddSeconds(20);
            while ((!harness.Pipes.GetErrorOutput().Contains("mcp-spawn allow:", StringComparison.Ordinal)
                    || !llm.ChatRequests.Any(request => request.Contains("create_xlsx", StringComparison.Ordinal)))
                && DateTime.UtcNow < deadline)
            {
                await Task.Delay(200);
            }

            var stderr = harness.Pipes.GetErrorOutput();
            var modelRequests = string.Join("\n---\n", llm.ChatRequests);
            Assert.True(stderr.Contains("mcp-spawn allow:", StringComparison.Ordinal), "No pinned spawn audit. stderr=" + stderr + " requests=" + modelRequests);
            Assert.Contains("Hub.AgentTools.exe", stderr, StringComparison.Ordinal);
            Assert.True(modelRequests.Contains("create_xlsx", StringComparison.Ordinal), "No model request exposed the docs create_xlsx tool; tools/list did not reach the model catalog. requests=" + modelRequests + " stderr=" + stderr);

            await broker.ShutdownAsync().WaitAsync(TimeSpan.FromSeconds(10));
            Assert.True(await harness.Process.WaitForExitAsync(TimeSpan.FromSeconds(8)), "The shim did not exit after Shutdown. stderr=" + harness.Pipes.GetErrorOutput());
            var jobUsage = harness.Process.QueryJobResourceUsage();
            Assert.Equal(0u, jobUsage.ActiveProcesses);
        }
        catch (Exception exception)
        {
            throw new InvalidOperationException("The pinned docs MCP AppContainer spawn test failed. stderr=" + harness.Pipes.GetErrorOutput(), exception);
        }
        finally
        {
            try { if (!harness.Process.HasExited) harness.Process.Terminate(); } catch { }
        }
    }

    private static IsolatedShimHarness StartIsolatedShimHarness(
        OpenCodeShimArtifactSet artifacts,
        bool useProjectDirectory = false,
        Action<Dictionary<string, string?>>? configureEnvironment = null,
        string? persistentTestRoot = null)
    {
        var fixture = new ShimFixture();
        AppContainerSession? container = null;
        IsolatedProcessPipeSet? pipes = null;
        try
        {
            container = AppContainerSession.Create();
            var staging = Path.Combine(fixture.Path, "runtime-source");
            Directory.CreateDirectory(staging);
            File.Copy(artifacts.BunExe, Path.Combine(staging, "bun.exe"));
            File.Copy(artifacts.PipeShimJs, Path.Combine(staging, "pipe-shim.js"));
            File.Copy(artifacts.PhotonWasm, Path.Combine(staging, Path.GetFileName(artifacts.PhotonWasm)));
            var agentToolsDirectory = Path.Combine(staging, "agent-tools");
            Directory.CreateDirectory(agentToolsDirectory);
            File.Copy(artifacts.AgentToolsExe, Path.Combine(agentToolsDirectory, "Hub.AgentTools.exe"));

            CopyDirectory(artifacts.PtyPackageDirectory, Path.Combine(staging, "node_modules", "@opencode", "pty-win32-x64"));

            var runtime = container.SealRuntimeCopyReadExecute(staging);
            var executable = runtime.GetExecutable("bun.exe");
            var environment = new Dictionary<string, string?>(StringComparer.OrdinalIgnoreCase);
            foreach (var variable in container.CreateBaseEnvironment())
            {
                environment[variable.Key] = variable.Value;
            }

            environment["HOME"] = container.WorkspacePath;
            environment["USERPROFILE"] = container.WorkspacePath;
            environment["XDG_CACHE_HOME"] = Path.Combine(container.WorkspacePath, ".cache");
            environment["XDG_CONFIG_HOME"] = Path.Combine(container.WorkspacePath, ".config");
            environment["XDG_DATA_HOME"] = Path.Combine(container.WorkspacePath, ".local", "share");
            environment["XDG_STATE_HOME"] = Path.Combine(container.WorkspacePath, ".local", "state");
            configureEnvironment?.Invoke(environment);

            var workingDirectory = container.WorkspacePath;
            if (persistentTestRoot is not null)
            {
                // Only the synthetic test fixture is granted access here; production needs a trusted ACL issuer.
                var directory = new DirectoryInfo(persistentTestRoot);
                var acl = directory.GetAccessControl();
                acl.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(container.PackageSid),
                    FileSystemRights.Modify, InheritanceFlags.ObjectInherit | InheritanceFlags.ContainerInherit,
                    PropagationFlags.None, AccessControlType.Allow));
                directory.SetAccessControl(acl);
                environment["XDG_DATA_HOME"] = Path.Combine(persistentTestRoot, "data");
                workingDirectory = Path.Combine(persistentTestRoot, "project");
            }
            else if (useProjectDirectory)
            {
                workingDirectory = Path.Combine(container.WorkspacePath, "project");
                Directory.CreateDirectory(workingDirectory);
            }

            var limits = new AgentIsolationLimits
            {
                ActiveProcessLimit = 4,
                ProcessMemoryLimitBytes = 1536L * 1024 * 1024,
                JobMemoryLimitBytes = 2048L * 1024 * 1024,
                PerProcessUserTimeLimit = TimeSpan.FromMinutes(2),
                PerJobUserTimeLimit = TimeSpan.FromMinutes(2),
            };
            pipes = new IsolatedProcessPipeSet();
            var process = IsolatedProcess.Start(new IsolatedProcessLaunchOptions
            {
                Executable = executable,
                Arguments = persistentTestRoot is null
                    ? [Path.Combine(runtime.RootPath, "pipe-shim.js")]
                    : [Path.Combine(runtime.RootPath, "pipe-shim.js"), "--persistent-sqlite"],
                WorkingDirectory = workingDirectory,
                EnvironmentVariables = environment,
                Limits = limits,
                AppContainer = container,
                StandardPipes = pipes,
                AppContainerMode = AppContainerIsolationMode.Standard,
                PersistentWorkspaceRoot = persistentTestRoot,
            });
            return new IsolatedShimHarness(fixture, container, pipes, process, workingDirectory, limits);
        }
        catch
        {
            try { pipes?.Dispose(); } catch { }
            try { container?.Dispose(); } catch { }
            try { fixture.Dispose(); } catch { }
            throw;
        }
    }

    private static ShimResourceUsage CaptureResourceUsage(Process process)
    {
        return new ShimResourceUsage(
            TryCaptureResourceValue(() => process.PeakWorkingSet64),
            TryCaptureResourceValue(() => process.UserProcessorTime),
            TryCaptureResourceValue(() => process.TotalProcessorTime));
    }

    private static T? TryCaptureResourceValue<T>(Func<T> capture)
        where T : struct
    {
        try
        {
            return capture();
        }
        catch (InvalidOperationException)
        {
            return null;
        }
        catch (NotSupportedException)
        {
            return null;
        }
        catch (System.ComponentModel.Win32Exception)
        {
            return null;
        }
    }

    private static bool HasActiveMockProviderAndChatModel(string providerJson, string modelJson)
    {
        using var providers = JsonDocument.Parse(providerJson);
        using var models = JsonDocument.Parse(modelJson);
        // Provider activation is intentionally projected away: the stock GUI treats every
        // listed provider as connected and never reads that field.
        var hasProvider = providers.RootElement.GetProperty("data").EnumerateArray().Any(provider =>
            provider.GetProperty("id").GetString() == "hub");
        var hasModel = models.RootElement.GetProperty("data").EnumerateArray().Any(model =>
            model.GetProperty("providerID").GetString() == "hub"
            && model.GetProperty("modelID").GetString() == "chat"
            && model.GetProperty("enabled").GetBoolean());
        return hasProvider && hasModel;
    }

    private static async Task<byte[]> ReadResponseBody(OpenCodeApiStream stream)
    {
        var body = new MemoryStream();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        await foreach (var chunk in stream.Body.ReadAllAsync(timeout.Token))
        {
            body.Write(chunk);
        }

        await stream.Completion.WaitAsync(TimeSpan.FromSeconds(10));
        return body.ToArray();
    }

    private static void CopyDirectory(string source, string target)
    {
        Directory.CreateDirectory(target);
        foreach (var file in Directory.EnumerateFiles(source, "*", SearchOption.AllDirectories))
        {
            var relative = Path.GetRelativePath(source, file);
            var destination = Path.Combine(target, relative);
            Directory.CreateDirectory(Path.GetDirectoryName(destination)!);
            File.Copy(file, destination, overwrite: true);
        }
    }

    private readonly record struct ShimResourceUsage(long? PeakWorkingSetBytes, TimeSpan? UserCpuTime, TimeSpan? TotalCpuTime)
    {
        public ShimResourceUsage FallbackTo(ShimResourceUsage fallback)
        {
            return new ShimResourceUsage(
                PeakWorkingSetBytes ?? fallback.PeakWorkingSetBytes,
                UserCpuTime ?? fallback.UserCpuTime,
                TotalCpuTime ?? fallback.TotalCpuTime);
        }
    }

    private static string CreateHubTestConfigJson(int port, bool includeDocsMcp = false)
    {
        object mcp = includeDocsMcp
            ? new
            {
                timeout = new { startup = 20_000, catalog = 10_000, execution = 120_000 },
                servers = new
                {
                    docs = new
                    {
                        type = "local",
                        command = new[] { "Hub.AgentTools.exe", "--workspace", "." },
                        cwd = ".",
                        codemode = false,
                        protocol = "legacy",
                    },
                },
            }
            : new { };
        var config = new
        {
            update = "disable",
            share = "disabled",
            automations = false,
            snapshots = false,
            plugins = Array.Empty<string>(),
            mcp,
            model = "hub/chat",
            default_agent = "build",
            experimental = new
            {
                subagent_depth = 1,
            },
            agents = new
            {
                build = new { mode = "primary" },
                plan = new { mode = "primary" },
                general = new { mode = "subagent" },
                explore = new { mode = "subagent" },
            },
            providers = new
            {
                hub = new
                {
                    package = "@opencode/ai/providers/openai-compatible",
                    settings = new
                    {
                        baseURL = $"http://127.0.0.1:{port}/v1",
                        apiKey = "broker-injected",
                        headerTimeout = 10_000,
                        chunkTimeout = 30_000,
                    },
                    models = new
                    {
                        chat = new { },
                    },
                },
            },
            permissions = new object[]
            {
                new { action = "shell", resource = "*", effect = "deny" },
                new { action = "edit", resource = "*", effect = "allow" },
                new { action = "webfetch", resource = "*", effect = "deny" },
                new { action = "websearch", resource = "*", effect = "deny" },
                new { action = "external_directory", resource = "*", effect = "deny" },
                new { action = "subagent", resource = "*", effect = "allow" },
                new { action = "question", resource = "*", effect = "allow" },
            },
            policies = new object[]
            {
                new { action = "plugin.use", resource = "*", effect = "deny" },
                new { action = "mcp.use", resource = "*", effect = "deny" },
                new { action = "skill.use", resource = "*", effect = "deny" },
                new { action = "websearch.use", resource = "*", effect = "deny" },
                new { action = "integration.connect", resource = "*", effect = "deny" },
                new { action = "integration.use", resource = "*", effect = "deny" },
                new { action = "integration.use", resource = "hub", effect = "allow" },
                new { action = "provider.use", resource = "opencode", effect = "deny" },
                new { action = "provider.use", resource = "hub", effect = "allow" },
                new { action = "mcp.use", resource = "docs", effect = "allow" },
            },
        };
        return JsonSerializer.Serialize(config);
    }

    private sealed class IsolatedShimHarness : IDisposable
    {
        private static readonly string[] BaseInitEnvironmentAllowlist =
        [
            "HOME",
            "USERPROFILE",
            "TEMP",
            "TMP",
            "XDG_CACHE_HOME",
            "XDG_CONFIG_HOME",
            "XDG_DATA_HOME",
            "XDG_STATE_HOME",
        ];

        private readonly ShimFixture _fixture;
        private readonly AppContainerSession _container;
        private readonly IsolatedProcessPipeSet _pipes;
        private readonly IsolatedProcess _process;
        private int _disposed;

        public IsolatedShimHarness(
            ShimFixture fixture,
            AppContainerSession container,
            IsolatedProcessPipeSet pipes,
            IsolatedProcess process,
            string workingDirectory,
            AgentIsolationLimits limits)
        {
            _fixture = fixture;
            _container = container;
            _pipes = pipes;
            _process = process;
            WorkingDirectory = workingDirectory;
            Limits = limits;
        }

        public string FixturePath => _fixture.Path;
        public string ProfilePath => _container.ProfilePath;
        public string WorkingDirectory { get; }
        public AgentIsolationLimits Limits { get; }
        public IsolatedProcessPipeSet Pipes => _pipes;
        public IsolatedProcess Process => _process;

        public OpenCodePipeBroker CreateBroker(
            IOpenCodeEgressPolicy egressPolicy,
            HttpMessageHandler handler,
            params string[] additionalInitEnvironment)
        {
            return CreateBroker(egressPolicy, handler, CreateHubTestConfigJson(18742), additionalInitEnvironment);
        }

        public OpenCodePipeBroker CreateBroker(
            IOpenCodeEgressPolicy egressPolicy,
            HttpMessageHandler handler,
            string? initConfigJson,
            params string[] additionalInitEnvironment)
        {
            var allowlist = additionalInitEnvironment.Length == 0
                ? BaseInitEnvironmentAllowlist
                : BaseInitEnvironmentAllowlist.Concat(additionalInitEnvironment).ToArray();
            return new OpenCodePipeBroker(
                _pipes.OutputReader,
                _pipes.InputWriter,
                egressPolicy,
                handler,
                () => { try { _process.Terminate(); } catch { } },
                new OpenCodePipeBrokerOptions
                {
                    InitEnvironmentAllowlist = allowlist,
                    InitConfigJson = initConfigJson,
                    IsolatedWorkingDirectory = WorkingDirectory,
                    ApiPolicy = new OpenCodeApiPolicyOptions
                    {
                        ApprovedModels = new HashSet<string>(StringComparer.Ordinal) { "hub/chat", "hub/auto" },
                    },
                    HandshakeTimeout = TimeSpan.FromSeconds(15),
                },
                leaveOpen: true);
        }

        public void Dispose()
        {
            if (Interlocked.Exchange(ref _disposed, 1) != 0)
            {
                return;
            }

            var failures = new List<Exception>();
            DisposeResource(_process, failures);
            DisposeResource(_pipes, failures);
            DisposeResource(_container, failures);
            DisposeResource(_fixture, failures);
            if (failures.Count == 1)
            {
                throw failures[0];
            }

            if (failures.Count > 1)
            {
                throw new AggregateException("Multiple isolated shim harness resources failed to dispose.", failures);
            }
        }

        private static void DisposeResource(IDisposable resource, List<Exception> failures)
        {
            try
            {
                resource.Dispose();
            }
            catch (Exception exception)
            {
                failures.Add(exception);
            }
        }
    }

    private sealed class MockOpenAiServer : IDisposable
    {
        private readonly TcpListener _listener;
        private readonly Task _acceptLoop;
        private readonly CancellationTokenSource _stop = new();
        private readonly List<TcpClient> _clients = [];
        private readonly object _clientSync = new();
        private int _hangNextRequest;
        private int _completedResponseChunkWrites;

        public MockOpenAiServer()
        {
            _listener = new TcpListener(IPAddress.Loopback, 0);
            _listener.Start();
            Port = ((IPEndPoint)_listener.LocalEndpoint).Port;
            _acceptLoop = Task.Run(AcceptLoopAsync);
        }

        public int Port { get; }
        public List<string> ChatRequests { get; } = [];
        public int CompletedResponseChunkWrites => Volatile.Read(ref _completedResponseChunkWrites);
        public TaskCompletionSource FirstChatRequest { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource HangingRequestStarted { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource HangingRequestDisconnected { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public void ArmHangForNextRequest()
        {
            Interlocked.Exchange(ref _hangNextRequest, 1);
        }

        private async Task AcceptLoopAsync()
        {
            try
            {
                while (!_stop.IsCancellationRequested)
                {
                    var client = await _listener.AcceptTcpClientAsync(_stop.Token).ConfigureAwait(false);
                    lock (_clientSync)
                    {
                        _clients.Add(client);
                    }

                    _ = Task.Run(() => HandleClientAsync(client));
                }
            }
            catch (OperationCanceledException)
            {
            }
            catch (ObjectDisposedException)
            {
            }
            catch (SocketException)
            {
            }
        }

        private async Task HandleClientAsync(TcpClient client)
        {
            try
            {
                using (client)
                {
                    var stream = client.GetStream();
                    var headerBytes = new MemoryStream();
                    var one = new byte[1];
                    var matched = 0;
                    while (matched < 4 && headerBytes.Length < 64 * 1024)
                    {
                        var read = await stream.ReadAsync(one.AsMemory(0, 1)).ConfigureAwait(false);
                        if (read == 0)
                        {
                            return;
                        }

                        headerBytes.WriteByte(one[0]);
                        var expected = "\r\n\r\n"[matched];
                        matched = one[0] == expected ? matched + 1 : one[0] == '\r' ? 1 : 0;
                    }

                    var headers = Encoding.ASCII.GetString(headerBytes.ToArray());
                    var contentLength = 0;
                    foreach (var line in headers.Split("\r\n", StringSplitOptions.RemoveEmptyEntries))
                    {
                        if (line.StartsWith("content-length:", StringComparison.OrdinalIgnoreCase))
                        {
                            contentLength = int.Parse(line[(line.IndexOf(':') + 1)..].Trim(), System.Globalization.CultureInfo.InvariantCulture);
                        }
                    }

                    var body = new byte[contentLength];
                    var offset = 0;
                    while (offset < body.Length)
                    {
                        var read = await stream.ReadAsync(body.AsMemory(offset, body.Length - offset)).ConfigureAwait(false);
                        if (read == 0)
                        {
                            return;
                        }

                        offset += read;
                    }

                    var bodyText = Encoding.UTF8.GetString(body);
                    lock (_clientSync)
                    {
                        ChatRequests.Add(bodyText);
                    }

                    FirstChatRequest.TrySetResult();
                    var hang = Interlocked.Exchange(ref _hangNextRequest, 0) == 1;
                    if (!hang)
                    {
                        await WriteIncrementalSseResponse(stream, CompleteSseChunks()).ConfigureAwait(false);
                        return;
                    }

                    HangingRequestStarted.TrySetResult();
                    await WriteResponse(stream, HangingSsePrefix()).ConfigureAwait(false);
                    var buffer = new byte[1024];
                    try
                    {
                        while (await stream.ReadAsync(buffer.AsMemory(0, buffer.Length)).ConfigureAwait(false) != 0)
                        {
                        }
                    }
                    catch (IOException)
                    {
                    }
                    catch (SocketException)
                    {
                    }

                    HangingRequestDisconnected.TrySetResult();
                }
            }
            catch
            {
                HangingRequestDisconnected.TrySetResult();
            }
        }

        private static async Task WriteResponse(NetworkStream stream, string body)
        {
            var response = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n" + body;
            var bytes = Encoding.UTF8.GetBytes(response);
            await stream.WriteAsync(bytes).ConfigureAwait(false);
            await stream.FlushAsync().ConfigureAwait(false);
        }

        private async Task WriteIncrementalSseResponse(NetworkStream stream, IReadOnlyList<string> chunks)
        {
            var headers = Encoding.ASCII.GetBytes("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n");
            await stream.WriteAsync(headers).ConfigureAwait(false);
            await stream.FlushAsync().ConfigureAwait(false);
            for (var index = 0; index < chunks.Count; index++)
            {
                await stream.WriteAsync(Encoding.UTF8.GetBytes(chunks[index])).ConfigureAwait(false);
                await stream.FlushAsync().ConfigureAwait(false);
                Interlocked.Increment(ref _completedResponseChunkWrites);
                if (index + 1 < chunks.Count)
                {
                    await Task.Delay(75).ConfigureAwait(false);
                }
            }
        }

        private static string[] CompleteSseChunks()
        {
            return
            [
                "data: {\"id\":\"chatcmpl-mock\",\"object\":\"chat.completion.chunk\",\"created\":1,\"model\":\"chat\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"mock-\"}}]}\n\n",
                "data: {\"id\":\"chatcmpl-mock\",\"object\":\"chat.completion.chunk\",\"created\":1,\"model\":\"chat\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"ok\"}}]}\n\n",
                "data: {\"id\":\"chatcmpl-mock\",\"object\":\"chat.completion.chunk\",\"created\":1,\"model\":\"chat\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":2,\"total_tokens\":3}}\n\n",
                "data: [DONE]\n\n",
            ];
        }

        private static string HangingSsePrefix()
        {
            return "data: {\"id\":\"chatcmpl-hang\",\"object\":\"chat.completion.chunk\",\"created\":1,\"model\":\"chat\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hang\"}}]}\n\n";
        }

        public void Dispose()
        {
            _stop.Cancel();
            try { _listener.Stop(); } catch { }
            lock (_clientSync)
            {
                foreach (var client in _clients)
                {
                    try { client.Dispose(); } catch { }
                }
            }

            _stop.Dispose();
        }
    }

    private sealed class ShimFixture : IDisposable
    {
        public ShimFixture()
        {
            Path = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "opencode-shim-fixture-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(Path);
        }

        public string Path { get; }

        public void Dispose()
        {
            try
            {
                Directory.Delete(Path, recursive: true);
            }
            catch (IOException)
            {
            }
            catch (UnauthorizedAccessException)
            {
            }
        }
    }

}
