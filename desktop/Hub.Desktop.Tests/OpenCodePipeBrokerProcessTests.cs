using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using Hub.AgentIsolation;
using Xunit;

namespace Hub.Desktop.Tests;

public sealed class OpenCodePipeBrokerProcessTests
{
    [Fact]
    public async Task BrokerCanGetApiInfoFromRealPipeShimProcess()
    {
        if (!string.Equals(Environment.GetEnvironmentVariable("HUB_RUN_OPENCODE_SHIM_TESTS"), "1", StringComparison.Ordinal))
        {
            return;
        }

        var artifacts = OpenCodeShimTestArtifacts.Resolve();
        var bun = artifacts.BunExe;
        var shim = artifacts.PipeShimJs;

        var workspace = Path.Combine(Path.GetTempPath(), "opencode-broker-test-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(workspace);
        using var process = new Process();
        process.StartInfo = new ProcessStartInfo(bun, shim)
        {
            WorkingDirectory = workspace,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
        };
        process.Start();
        try
        {
            using var handler = new OpenCodeEgressHttpMessageHandler();
            await using var broker = new OpenCodePipeBroker(
                process.StandardOutput.BaseStream,
                process.StandardInput.BaseStream,
                new ExactUriEgressPolicy([]),
                handler,
                () => { try { process.Kill(entireProcessTree: true); } catch { } },
                new OpenCodePipeBrokerOptions
                {
                    InitEnvironmentAllowlist = ["HOME", "USERPROFILE", "TEMP", "TMP", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"],
                    HandshakeTimeout = TimeSpan.FromSeconds(10),
                });
            await broker.StartAsync().WaitAsync(TimeSpan.FromSeconds(10));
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
            Assert.Contains("2.4.2", Encoding.UTF8.GetString(body.ToArray()), StringComparison.Ordinal);
        }
        finally
        {
            try { if (!process.HasExited) process.Kill(entireProcessTree: true); } catch { }
            try { Directory.Delete(workspace, recursive: true); } catch { }
        }
    }

    [Fact]
    public async Task BrokerCanUseCoreApisFromShimInsideStandardAppContainerWithoutNetworkCapabilities()
    {
        if (!string.Equals(Environment.GetEnvironmentVariable("HUB_RUN_OPENCODE_SHIM_TESTS"), "1", StringComparison.Ordinal))
        {
            return;
        }

        var artifacts = OpenCodeShimTestArtifacts.Resolve();
        var bun = artifacts.BunExe;
        var shim = artifacts.PipeShimJs;
        var photonWasm = artifacts.PhotonWasm;
        var ptyPackage = artifacts.PtyPackageDirectory;

        using var fixture = new ShimFixture();
        using var container = AppContainerSession.Create();
        var staging = Path.Combine(fixture.Path, "runtime-source");
        Directory.CreateDirectory(staging);
        File.Copy(bun, Path.Combine(staging, "bun.exe"));
        File.Copy(shim, Path.Combine(staging, "pipe-shim.js"));
        File.Copy(photonWasm, Path.Combine(staging, Path.GetFileName(photonWasm)));

        CopyDirectory(ptyPackage, Path.Combine(staging, "node_modules", "@opencode", "pty-win32-x64"));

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

        using var pipes = new IsolatedProcessPipeSet();
        using var process = IsolatedProcess.Start(new IsolatedProcessLaunchOptions
        {
            Executable = executable,
            Arguments = [Path.Combine(runtime.RootPath, "pipe-shim.js")],
            WorkingDirectory = container.WorkspacePath,
            EnvironmentVariables = environment,
            Limits = new AgentIsolationLimits
            {
                ActiveProcessLimit = 4,
                ProcessMemoryLimitBytes = 1536L * 1024 * 1024,
                JobMemoryLimitBytes = 2048L * 1024 * 1024,
                PerProcessUserTimeLimit = TimeSpan.FromMinutes(2),
                PerJobUserTimeLimit = TimeSpan.FromMinutes(2),
            },
            AppContainer = container,
            StandardPipes = pipes,
            AppContainerMode = AppContainerIsolationMode.Standard,
        });

        try
        {
            using var handler = new OpenCodeEgressHttpMessageHandler();
            await using var broker = new OpenCodePipeBroker(
                pipes.OutputReader,
                pipes.InputWriter,
                new ExactUriEgressPolicy([]),
                handler,
                () => { try { process.Terminate(); } catch { } },
                new OpenCodePipeBrokerOptions
                {
                    InitEnvironmentAllowlist = ["HOME", "USERPROFILE", "TEMP", "TMP", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"],
                    HandshakeTimeout = TimeSpan.FromSeconds(15),
                },
                leaveOpen: true);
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
            Assert.Contains("2.4.2", Encoding.UTF8.GetString(body.ToArray()), StringComparison.Ordinal);

            await using var eventStream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata("GET", "/api/event", [])).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
            var eventMetadata = await eventStream.ResponseStart.WaitAsync(TimeSpan.FromSeconds(10));
            Assert.Equal(200, eventMetadata.Status);
            Assert.Contains("text/event-stream", eventMetadata.Headers.FirstOrDefault(header => string.Equals(header.Key, "content-type", StringComparison.OrdinalIgnoreCase)).Value, StringComparison.OrdinalIgnoreCase);

            using var eventReadTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            var firstEventChunk = await eventStream.Body.ReadAsync(eventReadTimeout.Token);
            Assert.Contains("server.connected", Encoding.UTF8.GetString(firstEventChunk), StringComparison.Ordinal);

            await using var listStream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata("GET", "/api/session", [])).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
            var listBody = await ReadResponseBody(listStream);
            Assert.Equal(200, (await listStream.ResponseStart).Status);
            using (var listDocument = JsonDocument.Parse(listBody))
            {
                Assert.Equal(JsonValueKind.Array, listDocument.RootElement.GetProperty("data").ValueKind);
            }

            eventStream.Cancel();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => eventStream.Completion);

            var createBody = Encoding.UTF8.GetBytes("{\"title\":\"deterministic-test\",\"model\":{\"providerID\":\"mock\",\"id\":\"chat\"}}");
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
            Assert.True(await process.WaitForExitAsync(TimeSpan.FromSeconds(5)), "The real shim process did not exit after the broker Shutdown frame. stderr=" + pipes.GetErrorOutput());
            await pipes.ErrorDrainCompleted.WaitAsync(TimeSpan.FromSeconds(5));
        }
        catch (Exception exception)
        {
            throw new InvalidOperationException("The AppContainer shim broker smoke failed. stderr=" + pipes.GetErrorOutput(), exception);
        }
        finally
        {
            try { if (!process.HasExited) process.Terminate(); } catch { }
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
        var bun = artifacts.BunExe;
        var shim = artifacts.PipeShimJs;
        var photonWasm = artifacts.PhotonWasm;
        var ptyPackage = artifacts.PtyPackageDirectory;

        using var llm = new MockOpenAiServer();
        using var fixture = new ShimFixture();
        using var container = AppContainerSession.Create();
        var staging = Path.Combine(fixture.Path, "runtime-source");
        Directory.CreateDirectory(staging);
        File.Copy(bun, Path.Combine(staging, "bun.exe"));
        File.Copy(shim, Path.Combine(staging, "pipe-shim.js"));
        File.Copy(photonWasm, Path.Combine(staging, Path.GetFileName(photonWasm)));

        CopyDirectory(ptyPackage, Path.Combine(staging, "node_modules", "@opencode", "pty-win32-x64"));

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
        environment["OPENCODE_MOCK_PORT"] = llm.Port.ToString(System.Globalization.CultureInfo.InvariantCulture);
        var projectDirectory = Path.Combine(container.WorkspacePath, "project");
        Directory.CreateDirectory(projectDirectory);

        using var pipes = new IsolatedProcessPipeSet();
        using var process = IsolatedProcess.Start(new IsolatedProcessLaunchOptions
        {
            Executable = executable,
            Arguments = [Path.Combine(runtime.RootPath, "pipe-shim.js")],
            WorkingDirectory = projectDirectory,
            EnvironmentVariables = environment,
            Limits = new AgentIsolationLimits
            {
                ActiveProcessLimit = 4,
                ProcessMemoryLimitBytes = 1536L * 1024 * 1024,
                JobMemoryLimitBytes = 2048L * 1024 * 1024,
                PerProcessUserTimeLimit = TimeSpan.FromMinutes(2),
                PerJobUserTimeLimit = TimeSpan.FromMinutes(2),
            },
            AppContainer = container,
            StandardPipes = pipes,
            AppContainerMode = AppContainerIsolationMode.Standard,
        });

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
            await using var broker = new OpenCodePipeBroker(
                pipes.OutputReader,
                pipes.InputWriter,
                policy,
                handler,
                () => { try { process.Terminate(); } catch { } },
                new OpenCodePipeBrokerOptions
                {
                    InitEnvironmentAllowlist = ["HOME", "USERPROFILE", "TEMP", "TMP", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "OPENCODE_MOCK_PORT"],
                    HandshakeTimeout = TimeSpan.FromSeconds(15),
                },
                leaveOpen: true);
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
                sawMock = (providerText + modelText).Contains("mock", StringComparison.Ordinal);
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

            llm.ArmHangForNextRequest();
            await using var cancelPromptStream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata(
                "POST",
                $"/api/session/{sessionId}/prompt",
                [new KeyValuePair<string, string>("content-type", "application/json")],
                promptBody)).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
            _ = await ReadResponseBody(cancelPromptStream);
            await llm.HangingRequestStarted.Task.WaitAsync(TimeSpan.FromSeconds(15));

            await using var interruptStream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata(
                "POST",
                $"/api/session/{sessionId}/interrupt",
                [])).AsTask().WaitAsync(TimeSpan.FromSeconds(10));
            var interruptBody = await ReadResponseBody(interruptStream);
            Assert.Equal(200, (await interruptStream.ResponseStart).Status);
            Assert.Contains("\"interrupted\":true", Encoding.UTF8.GetString(interruptBody), StringComparison.Ordinal);
            await llm.HangingRequestDisconnected.Task.WaitAsync(TimeSpan.FromSeconds(10));

            eventStream.Cancel();
            await eventReader.WaitAsync(TimeSpan.FromSeconds(5));
            var events = eventText.ToString();
            Assert.Contains("server.connected", events, StringComparison.Ordinal);
            Assert.Contains("mock-ok", events, StringComparison.Ordinal);

            await broker.ShutdownAsync().WaitAsync(TimeSpan.FromSeconds(10));
            Assert.True(await process.WaitForExitAsync(TimeSpan.FromSeconds(5)), "The real shim process did not exit after the broker Shutdown frame. stderr=" + pipes.GetErrorOutput());
            if (await Task.WhenAny(pipes.ErrorDrainCompleted, Task.Delay(TimeSpan.FromSeconds(1))) != pipes.ErrorDrainCompleted)
            {
                pipes.Dispose();
            }

            await pipes.ErrorDrainCompleted.WaitAsync(TimeSpan.FromSeconds(5));
        }
        catch (Exception exception)
        {
            throw new InvalidOperationException("The real OpenCode mock-LLM broker test failed. stderr=" + pipes.GetErrorOutput() + " requests=" + string.Join("\n---\n", llm.ChatRequests) + " events=" + eventText, exception);
        }
        finally
        {
            try { if (!process.HasExited) process.Terminate(); } catch { }
        }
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


    private sealed class MockOpenAiServer : IDisposable
    {
        private readonly TcpListener _listener;
        private readonly Task _acceptLoop;
        private readonly CancellationTokenSource _stop = new();
        private readonly List<TcpClient> _clients = [];
        private readonly object _clientSync = new();
        private int _hangNextRequest;

        public MockOpenAiServer()
        {
            _listener = new TcpListener(IPAddress.Loopback, 0);
            _listener.Start();
            Port = ((IPEndPoint)_listener.LocalEndpoint).Port;
            _acceptLoop = Task.Run(AcceptLoopAsync);
        }

        public int Port { get; }
        public List<string> ChatRequests { get; } = [];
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
                        await WriteResponse(stream, CompleteSseBody()).ConfigureAwait(false);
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

        private static string CompleteSseBody()
        {
            return "data: {\"id\":\"chatcmpl-mock\",\"object\":\"chat.completion.chunk\",\"created\":1,\"model\":\"chat\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"mock-ok\"}}]}\n\n"
                + "data: {\"id\":\"chatcmpl-mock\",\"object\":\"chat.completion.chunk\",\"created\":1,\"model\":\"chat\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":1,\"total_tokens\":2}}\n\n"
                + "data: [DONE]\n\n";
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
