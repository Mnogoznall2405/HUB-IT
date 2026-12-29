using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using Hub.AgentIsolation;
using Hub.Desktop.Interop;
using Hub.Desktop.OpenCode;
using Xunit;

namespace Hub.Desktop.Tests;

public sealed partial class OpenCodePipeBrokerProcessTests
{
    [Fact]
    public async Task RealOpenCodeCompletesConsecutivePromptsThroughHubGatewayEgress()
    {
        if (!string.Equals(Environment.GetEnvironmentVariable("HUB_RUN_OPENCODE_SHIM_TESTS"), "1", StringComparison.Ordinal))
        {
            return;
        }

        var artifacts = OpenCodeShimTestArtifacts.Resolve();
        using var gateway = new FakeHubGatewayServer();
        var externalBase = Environment.GetEnvironmentVariable("HUB_B09_GATEWAY_BASE");
        var baseUri = new Uri(string.IsNullOrWhiteSpace(externalBase) ? $"http://127.0.0.1:{gateway.Port}" : externalBase);
        var runtime = OpenCodeAssistantRuntimeFactory.Create(
            baseUri,
            new OpenCodeAssistantGrantEvidence(Environment.GetEnvironmentVariable("HUB_B09_GRANT") is { Length: > 0 } b09Grant ? b09Grant : "hubag1.test-only-claims.test-only-sig", "2099-01-01T00:00:00Z", "auto", ["auto"]));
        using var harness = StartIsolatedShimHarness(
            artifacts,
            useProjectDirectory: true,
            configureRuntime: sealedRuntime =>
            {
                var instructionsPath = Path.Combine(sealedRuntime.RootPath, OpenCodeAssistantRuntime.InstructionsFileName);
                File.WriteAllText(instructionsPath, runtime.InstructionsMarkdown);
                runtime = runtime.WithInstructionsFile(instructionsPath);
            });
        var projectDirectory = harness.WorkingDirectory;
        var eventText = new StringBuilder();
        try
        {
            using var handler = new OpenCodeEgressHttpMessageHandler();
            await using var broker = harness.CreateBroker(runtime.EgressPolicy, handler, runtime.ConfigJson);
            await broker.StartAsync().WaitAsync(TimeSpan.FromSeconds(15));

            await using var eventStream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata("GET", "/api/event", [])).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
            Assert.Equal(200, (await eventStream.ResponseStart.WaitAsync(TimeSpan.FromSeconds(10))).Status);
            var eventReader = Task.Run(async () =>
            {
                try
                {
                    await foreach (var chunk in eventStream.Body.ReadAllAsync(CancellationToken.None))
                    {
                        lock (eventText)
                        {
                            eventText.Append(Encoding.UTF8.GetString(chunk));
                        }
                    }
                }
                catch (OperationCanceledException)
                {
                }
            });

            await using var createStream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata(
                "POST",
                "/api/session",
                [new KeyValuePair<string, string>("content-type", "application/json")],
                Encoding.UTF8.GetBytes("{}"))).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
            using var createdDocument = JsonDocument.Parse(await ReadResponseBody(createStream));
            var sessionId = createdDocument.RootElement.GetProperty("data").GetProperty("id").GetString();
            Assert.False(string.IsNullOrWhiteSpace(sessionId));

            var sawHub = false;
            for (var attempt = 0; attempt < 30 && !sawHub; attempt++)
            {
                await using var modelsStream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata("GET", "/api/model?location%5Bdirectory%5D=" + Uri.EscapeDataString(projectDirectory), [])).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
                var modelText = Encoding.UTF8.GetString(await ReadResponseBody(modelsStream));
                sawHub = modelText.Contains("\"providerID\":\"hub\"", StringComparison.Ordinal);
                if (!sawHub) await Task.Delay(500);
            }

            Assert.True(sawHub, "The hub provider did not activate.");

            for (var index = 1; index <= 3; index++)
            {
                var marker = $"ping-{index}";
                await using var promptStream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata(
                    "POST",
                    $"/api/session/{sessionId}/prompt",
                    [new KeyValuePair<string, string>("content-type", "application/json")],
                    Encoding.UTF8.GetBytes("{\"text\":\"" + marker + "\"}"))).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
                _ = await ReadResponseBody(promptStream);
                Assert.Equal(200, (await promptStream.ResponseStart).Status);

                await gateway.WaitForChatContainingAsync(marker, externalBase is { Length: > 0 } ? TimeSpan.FromSeconds(1) : TimeSpan.FromSeconds(20));
                await using var waitStream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata(
                    "POST",
                    $"/api/experimental/session/{sessionId}/wait",
                    [])).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
                _ = await ReadResponseBody(waitStream, TimeSpan.FromSeconds(30));
                Assert.Equal(204, (await waitStream.ResponseStart).Status);
            }

            const string duplicateId = "msg_9123456789abcdefABCDEF0123";
            const string duplicateMarker = "duplicate-idempotent";
            var duplicateBody = Encoding.UTF8.GetBytes("{\"id\":\"" + duplicateId + "\",\"text\":\"" + duplicateMarker + "\"}");
            for (var attempt = 1; attempt <= 2; attempt++)
            {
                await using var duplicatePromptStream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata(
                    "POST",
                    $"/api/session/{sessionId}/prompt",
                    [new KeyValuePair<string, string>("content-type", "application/json")],
                    duplicateBody)).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
                _ = await ReadResponseBody(duplicatePromptStream);
                Assert.Equal(200, (await duplicatePromptStream.ResponseStart).Status);
            }

            await gateway.WaitForChatContainingAsync(duplicateMarker, externalBase is { Length: > 0 } ? TimeSpan.FromSeconds(1) : TimeSpan.FromSeconds(20));
            await using (var duplicateWaitStream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata(
                "POST",
                $"/api/experimental/session/{sessionId}/wait",
                [])).AsTask().WaitAsync(TimeSpan.FromSeconds(10)))
            {
                _ = await ReadResponseBody(duplicateWaitStream, TimeSpan.FromSeconds(30));
                Assert.Equal(204, (await duplicateWaitStream.ResponseStart).Status);
            }

            var mainRequests = gateway.ChatRequests.Where(body => body.Contains("\"tools\"", StringComparison.Ordinal)).ToList();
            Assert.Contains(mainRequests, body => body.Contains("For delivery alone, skip skills, OCR and document/page reads", StringComparison.Ordinal));
            for (var index = 1; index <= 3; index++)
            {
                var marker = $"ping-{index}";
                // Each prompt reaches the provider exactly once as the newest user turn (no transport retry).
                Assert.Single(mainRequests, body => LastUserText(body) == marker);
            }

            // A rapid retry carrying the same durable user-message id is idempotent:
            // it is admitted once, reaches the provider once, and appears once in history.
            Assert.Single(mainRequests, body => LastUserText(body) == duplicateMarker);

            Assert.All(gateway.Authorizations, value => Assert.Equal("Bearer hubag1.test-only-claims.test-only-sig", value));

            await using var messagesStream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata("GET", $"/api/session/{sessionId}/message", [])).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
            var messages = Encoding.UTF8.GetString(await ReadResponseBody(messagesStream));
            Assert.DoesNotContain("\"error\"", messages, StringComparison.Ordinal);
            Assert.Equal(1, CountUserMessagesWithText(messages, duplicateMarker));

            eventStream.Cancel();
            await eventReader.WaitAsync(TimeSpan.FromSeconds(5));
            await broker.ShutdownAsync().WaitAsync(TimeSpan.FromSeconds(10));
        }
        catch (Exception exception)
        {
            string events;
            lock (eventText)
            {
                events = eventText.ToString();
            }

            throw new InvalidOperationException(
                "The real OpenCode gateway broker test failed. stderr=" + harness.Pipes.GetErrorOutput()
                + "\nrequests=" + string.Join("\n---\n", gateway.ChatRequests.Select(LastUserText))
                + "\nevents=" + events,
                exception);
        }
        finally
        {
            try { if (!harness.Process.HasExited) harness.Process.Terminate(); } catch { }
        }
    }

    [Theory]
    [InlineData("general")]
    [InlineData("explore")]
    public async Task RealSubagentReturnsResultThroughHubGatewayEgress(string agent)
    {
        if (Environment.GetEnvironmentVariable("HUB_RUN_OPENCODE_SHIM_TESTS") != "1") return;

        const string childPrompt = "offline-delegation-child";
        const string childResult = "result-only-from-child-174";
        using var gateway = new MockOpenAiServer();
        var delegated = 0;
        var received = 0;
        var returned = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        gateway.Responder = request =>
        {
            if (!request.Path.EndsWith("/llm/v1/chat/completions", StringComparison.Ordinal))
                return new MockOpenAiServer.MockHttpResponse("application/json", "{}");

            using var body = JsonDocument.Parse(request.Body);
            var user = LastUserText(request.Body);
            object delta = new { content = "done" };
            var finish = "stop";
            if (user.Contains("<background-result", StringComparison.Ordinal) && user.Contains(childResult, StringComparison.Ordinal))
            {
                returned.TrySetResult();
            }
            else if (user.Contains(childPrompt, StringComparison.Ordinal))
            {
                Interlocked.Increment(ref received);
                delta = new { content = childResult };
            }
            else if (body.RootElement.TryGetProperty("tools", out _) && Interlocked.CompareExchange(ref delegated, 1, 0) == 0)
            {
                var arguments = JsonSerializer.Serialize(new { agent, description = "Check delegation", prompt = childPrompt });
                var call = new { index = 0, id = "call_child", type = "function", function = new { name = "subagent", arguments } };
                delta = new { tool_calls = new[] { call } };
                finish = "tool_calls";
            }

            static string Chunk(object delta, string? finish_reason) => "data: " + JsonSerializer.Serialize(new
            {
                id = "chatcmpl-delegation", choices = new[] { new { index = 0, delta, finish_reason } },
            }) + "\n\n";
            return new MockOpenAiServer.MockHttpResponse("text/event-stream",
                Chunk(delta, null) + Chunk(new { }, finish) + "data: [DONE]\n\n");
        };

        var runtime = OpenCodeAssistantRuntimeFactory.Create(new Uri($"http://127.0.0.1:{gateway.Port}"),
            new OpenCodeAssistantGrantEvidence("hubag1.test-only-claims.test-only-sig", "2099-01-01T00:00:00Z", "auto", ["auto"]));
        using var harness = StartIsolatedShimHarness(OpenCodeShimTestArtifacts.Resolve(), useProjectDirectory: true);
        using var handler = new OpenCodeEgressHttpMessageHandler();
        await using var broker = harness.CreateBroker(runtime.EgressPolicy, handler, runtime.ConfigJson);
        await broker.StartAsync().WaitAsync(TimeSpan.FromSeconds(15));

        async Task<byte[]> Post(string path, object? payload, int status)
        {
            var request = payload == null
                ? new OpenCodeApiRequestMetadata("POST", path, [])
                : new OpenCodeApiRequestMetadata("POST", path, [new("content-type", "application/json")], JsonSerializer.SerializeToUtf8Bytes(payload));
            await using var stream = await broker.StartApiRequestAsync(request).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
            var response = await ReadResponseBody(stream, TimeSpan.FromSeconds(30));
            Assert.Equal(status, (await stream.ResponseStart).Status);
            return response;
        }

        using var session = JsonDocument.Parse(await Post("/api/session", new { title = "Offline delegation" }, 200));
        var id = session.RootElement.GetProperty("data").GetProperty("id").GetString();
        await Post($"/api/session/{id}/prompt", new { text = "Delegate this check" }, 200);
        // Subagent calls return a running handle. The result arrives as a later user-role
        // background event, possibly after the parent has already gone idle once.
        await returned.Task.WaitAsync(TimeSpan.FromSeconds(25));
        await Post($"/api/experimental/session/{id}/wait", null, 204);
        Assert.Equal(1, Volatile.Read(ref delegated));
        Assert.Equal(1, Volatile.Read(ref received));
        await broker.ShutdownAsync().WaitAsync(TimeSpan.FromSeconds(10));
    }

    private static string LastUserText(string body)
    {
        try
        {
            using var document = JsonDocument.Parse(body);
            var last = document.RootElement.GetProperty("messages").EnumerateArray().LastOrDefault(item => item.GetProperty("role").GetString() == "user");
            if (last.ValueKind != JsonValueKind.Object || !last.TryGetProperty("content", out var content)) return string.Empty;
            if (content.ValueKind == JsonValueKind.String) return content.GetString() ?? string.Empty;
            return string.Concat(content.EnumerateArray().Select(part => part.TryGetProperty("text", out var text) ? text.GetString() : string.Empty));
        }
        catch (JsonException)
        {
            return "<invalid json>";
        }
    }

    private static int CountUserMessagesWithText(string messagesJson, string expectedText)
    {
        using var document = JsonDocument.Parse(messagesJson);
        var root = document.RootElement;
        var data = root.ValueKind == JsonValueKind.Object && root.TryGetProperty("data", out var wrapped) ? wrapped : root;
        if (data.ValueKind != JsonValueKind.Array) return 0;
        var count = 0;
        foreach (var message in data.EnumerateArray())
        {
            if (!message.TryGetProperty("type", out var typeElement) || typeElement.GetString() != "user") continue;
            var text = new StringBuilder();
            if (message.TryGetProperty("text", out var userText) && userText.ValueKind == JsonValueKind.String)
            {
                text.Append(userText.GetString());
            }

            if (message.TryGetProperty("content", out var content) && content.ValueKind == JsonValueKind.Array)
            {
                foreach (var part in content.EnumerateArray())
                {
                    if (part.TryGetProperty("type", out var partType) && partType.GetString() == "text"
                        && part.TryGetProperty("text", out var textElement))
                    {
                        text.Append(textElement.GetString());
                    }
                }
            }

            if (text.ToString() == expectedText) count++;
        }

        return count;
    }

    private static async Task<byte[]> ReadResponseBody(OpenCodeApiStream stream, TimeSpan timeout)
    {
        var body = new MemoryStream();
        using var cancellation = new CancellationTokenSource(timeout);
        await foreach (var chunk in stream.Body.ReadAllAsync(cancellation.Token))
        {
            body.Write(chunk);
        }

        await stream.Completion.WaitAsync(timeout);
        return body.ToArray();
    }

    /// <summary>
    /// Mimics the HUB assistant gateway behind uvicorn: HTTP/1.1 keep-alive and a chunked
    /// <c>text/event-stream</c> body, unlike the EOF-delimited mock LLM used by the direct path.
    /// </summary>
    private sealed class FakeHubGatewayServer : IDisposable
    {
        private const string ExpectedPath = "/api/v1/assistant/llm/v1/chat/completions";
        private readonly TcpListener _listener;
        private readonly CancellationTokenSource _stop = new();
        private readonly List<TcpClient> _clients = [];
        private readonly object _sync = new();
        private readonly List<string> _chatRequests = [];
        private readonly List<string> _authorizations = [];

        public FakeHubGatewayServer()
        {
            _listener = new TcpListener(IPAddress.Loopback, 0);
            _listener.Start();
            Port = ((IPEndPoint)_listener.LocalEndpoint).Port;
            _ = Task.Run(AcceptLoopAsync);
        }

        public int Port { get; }

        public IReadOnlyList<string> ChatRequests
        {
            get { lock (_sync) return _chatRequests.ToList(); }
        }

        public IReadOnlyList<string> Authorizations
        {
            get { lock (_sync) return _authorizations.ToList(); }
        }

        public async Task WaitForChatContainingAsync(string marker, TimeSpan timeout)
        {
            var deadline = DateTime.UtcNow + timeout;
            while (DateTime.UtcNow < deadline)
            {
                if (ChatRequests.Any(body => body.Contains(marker, StringComparison.Ordinal))) return;
                await Task.Delay(50);
            }
        }

        private async Task AcceptLoopAsync()
        {
            try
            {
                while (!_stop.IsCancellationRequested)
                {
                    var client = await _listener.AcceptTcpClientAsync(_stop.Token).ConfigureAwait(false);
                    lock (_sync) _clients.Add(client);
                    _ = Task.Run(() => HandleConnectionAsync(client));
                }
            }
            catch (Exception exception) when (exception is OperationCanceledException or ObjectDisposedException or SocketException)
            {
            }
        }

        private async Task HandleConnectionAsync(TcpClient client)
        {
            try
            {
                using (client)
                {
                    var stream = client.GetStream();
                    // Keep-alive: serve requests until the client closes the connection.
                    while (await HandleRequestAsync(stream).ConfigureAwait(false))
                    {
                    }
                }
            }
            catch
            {
            }
        }

        private async Task<bool> HandleRequestAsync(NetworkStream stream)
        {
            var headerBytes = new MemoryStream();
            var one = new byte[1];
            var matched = 0;
            while (matched < 4 && headerBytes.Length < 64 * 1024)
            {
                if (await stream.ReadAsync(one.AsMemory(0, 1)).ConfigureAwait(false) == 0) return false;
                headerBytes.WriteByte(one[0]);
                var expected = "\r\n\r\n"[matched];
                matched = one[0] == expected ? matched + 1 : one[0] == '\r' ? 1 : 0;
            }

            var lines = Encoding.ASCII.GetString(headerBytes.ToArray()).Split("\r\n", StringSplitOptions.RemoveEmptyEntries);
            var requestLine = lines.Length > 0 ? lines[0] : string.Empty;
            var contentLength = 0;
            string? authorization = null;
            foreach (var line in lines.Skip(1))
            {
                var colon = line.IndexOf(':');
                if (colon <= 0) continue;
                var name = line[..colon].Trim();
                var value = line[(colon + 1)..].Trim();
                if (name.Equals("content-length", StringComparison.OrdinalIgnoreCase)) contentLength = int.Parse(value, System.Globalization.CultureInfo.InvariantCulture);
                if (name.Equals("authorization", StringComparison.OrdinalIgnoreCase)) authorization = value;
            }

            var body = new byte[contentLength];
            var offset = 0;
            while (offset < body.Length)
            {
                var read = await stream.ReadAsync(body.AsMemory(offset, body.Length - offset)).ConfigureAwait(false);
                if (read == 0) return false;
                offset += read;
            }

            if (!requestLine.StartsWith("POST " + ExpectedPath + " ", StringComparison.Ordinal))
            {
                await stream.WriteAsync(Encoding.ASCII.GetBytes("HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\n\r\n")).ConfigureAwait(false);
                return true;
            }

            var bodyText = Encoding.UTF8.GetString(body);
            lock (_sync)
            {
                _chatRequests.Add(bodyText);
                _authorizations.Add(authorization ?? string.Empty);
            }

            var head = "HTTP/1.1 200 OK\r\ndate: Mon, 01 Jan 2024 00:00:00 GMT\r\nserver: uvicorn\r\ncache-control: no-store\r\nx-accel-buffering: no\r\ncontent-type: text/event-stream; charset=utf-8\r\ntransfer-encoding: chunked\r\n\r\n";
            await stream.WriteAsync(Encoding.ASCII.GetBytes(head)).ConfigureAwait(false);
            await stream.FlushAsync().ConfigureAwait(false);
            string[] events =
            [
                "data: {\"id\":\"chatcmpl-mock\",\"choices\":[{\"delta\":{\"content\":\"mock-\"},\"index\":0}],\"created\":1,\"model\":\"auto\",\"object\":\"chat.completion.chunk\"}\n\n",
                "data: {\"id\":\"chatcmpl-mock\",\"choices\":[{\"delta\":{\"content\":\"ok\"},\"index\":0}],\"created\":1,\"model\":\"auto\",\"object\":\"chat.completion.chunk\"}\n\n",
                "data: {\"id\":\"chatcmpl-mock\",\"choices\":[{\"delta\":{},\"index\":0,\"finish_reason\":\"stop\"}],\"created\":1,\"model\":\"auto\",\"object\":\"chat.completion.chunk\"}\n\n",
                "data: {\"id\":\"chatcmpl-mock\",\"choices\":[],\"created\":1,\"model\":\"auto\",\"object\":\"chat.completion.chunk\",\"usage\":{\"completion_tokens\":2,\"prompt_tokens\":1,\"total_tokens\":3}}\n\n",
                "data: [DONE]\n\n",
            ];
            foreach (var item in events)
            {
                var data = Encoding.UTF8.GetBytes(item);
                await stream.WriteAsync(Encoding.ASCII.GetBytes(data.Length.ToString("x", System.Globalization.CultureInfo.InvariantCulture) + "\r\n")).ConfigureAwait(false);
                await stream.WriteAsync(data).ConfigureAwait(false);
                await stream.WriteAsync("\r\n"u8.ToArray()).ConfigureAwait(false);
                await stream.FlushAsync().ConfigureAwait(false);
                await Task.Delay(50).ConfigureAwait(false);
            }

            await stream.WriteAsync("0\r\n\r\n"u8.ToArray()).ConfigureAwait(false);
            await stream.FlushAsync().ConfigureAwait(false);
            return true;
        }

        public void Dispose()
        {
            _stop.Cancel();
            try { _listener.Stop(); } catch { }
            lock (_sync)
            {
                foreach (var client in _clients)
                {
                    try { client.Dispose(); } catch { }
                }
            }

            _stop.Dispose();
        }
    }
}
