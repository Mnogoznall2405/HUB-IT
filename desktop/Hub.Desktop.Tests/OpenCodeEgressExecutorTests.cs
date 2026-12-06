using System.Net;
using System.Text;
using System.Text.Json;
using Hub.AgentIsolation;
using Xunit;

namespace Hub.Desktop.Tests;

public sealed class OpenCodeEgressExecutorTests
{
    [Fact]
    public async Task ExecutesPermittedRequestAndStreamsBoundedResponseFrames()
    {
        var handler = new ControlledHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("hello-response"),
        });
        using var stream = new MemoryStream();
        var pump = new PipeFrameWritePump(new PipeFrameWriter(stream), 16, 1024 * 1024, 512 * 1024);
        var executor = new OpenCodeEgressExecutor(handler, pump);

        await executor.ExecuteAsync(7, Execution(body: "request-body"u8.ToArray()), CancellationToken.None);
        await pump.DisposeAsync();

        var request = handler.Request!;
        Assert.NotNull(request);
        Assert.Equal(HttpMethod.Post, request.Method);
        Assert.Equal("request-body", handler.RequestBody);
        Assert.Equal("host-credential", string.Join(",", request.Headers.GetValues("authorization")));
        Assert.Equal("application/json", request.Content?.Headers.ContentType?.MediaType);

        var frames = await ReadFrames(stream);
        Assert.Equal([PipeFrameType.EgressResponseStart, PipeFrameType.EgressResponseData, PipeFrameType.EgressResponseEnd], frames.Select(frame => frame.Type).ToArray());
        Assert.All(frames, frame => Assert.Equal(7u, frame.StreamId));
        using var start = JsonDocument.Parse(frames[0].Payload);
        Assert.Equal(200, start.RootElement.GetProperty("status").GetInt32());
        Assert.Equal("hello-response", Encoding.UTF8.GetString(frames[1].Payload.Span));
    }

    [Fact]
    public async Task PublicFetchRecordsHttpFailureWithoutTreatingItAsTransportFailure()
    {
        const string operationId = "fixture-operation";
        var handler = new ControlledHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.NotFound));
        using var stream = new MemoryStream();
        var pump = new PipeFrameWritePump(new PipeFrameWriter(stream), 16, 1024 * 1024, 512 * 1024);
        var outcomes = new List<OpenCodeEgressAuditEvent>();
        var executor = new OpenCodeEgressExecutor(handler, pump, auditCallback: (outcome, _) =>
        {
            outcomes.Add(outcome);
            return Task.CompletedTask;
        });
        var execution = new OpenCodeEgressExecutionRequest(
            new OpenCodeEgressRequestMetadata("GET", new Uri("https://docs.example.test/missing"), []),
            Permit() with { NetworkScope = OpenCodeEgressNetworkScope.PublicInternetOnly },
            null, operationId);

        await executor.ExecuteAsync(11, execution, CancellationToken.None);
        await pump.DisposeAsync();

        var audit = Assert.Single(outcomes);
        Assert.Equal(operationId, audit.OperationId);
        Assert.Equal(404, audit.StatusCode);
        Assert.Equal("error", audit.Outcome);
        Assert.Equal(PipeFrameType.EgressResponseEnd, (await ReadFrames(stream))[^1].Type);
    }


    [Fact]
    public async Task SandboxHeadersRequirePositivePermitAllowlist()
    {
        var handler = new ControlledHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.NoContent));
        using var stream = new MemoryStream();
        var pump = new PipeFrameWritePump(new PipeFrameWriter(stream), 16, 1024 * 1024, 512 * 1024);
        var executor = new OpenCodeEgressExecutor(handler, pump);
        var metadata = new OpenCodeEgressRequestMetadata(
            "POST",
            new Uri("https://llm.example.test/v1/chat/completions"),
            [
                new KeyValuePair<string, string>("content-type", "application/json"),
                new KeyValuePair<string, string>("x-opencode-test", "sandbox-value"),
            ]);
        var execution = new OpenCodeEgressExecutionRequest(metadata, Permit(), null);

        await executor.ExecuteAsync(21, execution, CancellationToken.None);
        Assert.False(handler.Request!.Headers.Contains("x-opencode-test"));

        var allowedPermit = Permit() with
        {
            AllowedRequestHeaders = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "content-type", "x-opencode-test" },
        };
        await executor.ExecuteAsync(22, execution with { Permit = allowedPermit }, CancellationToken.None);
        Assert.Equal("sandbox-value", string.Join(",", handler.Request!.Headers.GetValues("x-opencode-test")));
        await pump.DisposeAsync();
    }

    [Fact]
    public async Task ResponseOverPolicyLimitProducesErrorAndNoSuccessEnd()
    {
        var handler = new ControlledHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("too-large"),
        });
        using var stream = new MemoryStream();
        var pump = new PipeFrameWritePump(new PipeFrameWriter(stream), 16, 1024 * 1024, 512 * 1024);
        var executor = new OpenCodeEgressExecutor(handler, pump);
        var execution = Execution(body: null) with
        {
            Permit = Permit() with { MaxResponseBodyBytes = 2 },
        };

        await executor.ExecuteAsync(9, execution, CancellationToken.None);
        await pump.DisposeAsync();

        var frames = await ReadFrames(stream);
        Assert.Equal(PipeFrameType.EgressError, frames[^1].Type);
        Assert.DoesNotContain(frames, frame => frame.Type == PipeFrameType.EgressResponseEnd);
        using var error = JsonDocument.Parse(frames[^1].Payload);
        Assert.Equal("response-too-large", error.RootElement.GetProperty("code").GetString());
    }

    [Fact]
    public async Task NullBodyStatusDoesNotEmitResponseData()
    {
        var handler = new ControlledHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.NoContent));
        using var stream = new MemoryStream();
        var pump = new PipeFrameWritePump(new PipeFrameWriter(stream), 16, 1024 * 1024, 512 * 1024);
        var executor = new OpenCodeEgressExecutor(handler, pump);

        await executor.ExecuteAsync(11, Execution(body: null), CancellationToken.None);
        await pump.DisposeAsync();

        var frames = await ReadFrames(stream);
        Assert.Equal([PipeFrameType.EgressResponseStart, PipeFrameType.EgressResponseEnd], frames.Select(frame => frame.Type).ToArray());
    }

    [Fact]
    public async Task TransportFailureIsRedactedToControlledErrorFrame()
    {
        var handler = new ControlledHttpMessageHandler(_ => throw new HttpRequestException("secret upstream detail"));
        using var stream = new MemoryStream();
        var pump = new PipeFrameWritePump(new PipeFrameWriter(stream), 16, 1024 * 1024, 512 * 1024);
        var executor = new OpenCodeEgressExecutor(handler, pump);

        await executor.ExecuteAsync(13, Execution(body: null), CancellationToken.None);
        await pump.DisposeAsync();

        var frames = await ReadFrames(stream);
        Assert.Single(frames);
        Assert.Equal(PipeFrameType.EgressError, frames[0].Type);
        using var error = JsonDocument.Parse(frames[0].Payload);
        Assert.Equal("network", error.RootElement.GetProperty("code").GetString());
        Assert.DoesNotContain("secret upstream detail", error.RootElement.GetProperty("message").GetString(), StringComparison.Ordinal);
    }


    [Fact]
    public void UncontrolledTransportIsRejectedFailClosed()
    {
        using var stream = new MemoryStream();
        var pump = new PipeFrameWritePump(new PipeFrameWriter(stream), 16, 1024 * 1024, 512 * 1024);
        using var uncontrolled = new SocketsHttpHandler { AllowAutoRedirect = false };

        Assert.Throws<ArgumentException>(() => new OpenCodeEgressExecutor(uncontrolled, pump));
    }

    [Theory]
    [InlineData("127.0.0.1", OpenCodeEgressNetworkScope.PublicInternetOnly, false)]
    [InlineData("10.0.0.8", OpenCodeEgressNetworkScope.PublicInternetOnly, false)]
    [InlineData("192.168.1.10", OpenCodeEgressNetworkScope.PublicInternetOnly, false)]
    [InlineData("169.254.10.10", OpenCodeEgressNetworkScope.PublicInternetOnly, false)]
    [InlineData("127.0.0.1", OpenCodeEgressNetworkScope.PrivateNetworkAllowed, true)]
    [InlineData("10.0.0.8", OpenCodeEgressNetworkScope.PrivateNetworkAllowed, true)]
    [InlineData("8.8.8.8", OpenCodeEgressNetworkScope.PublicInternetOnly, true)]
    [InlineData("::1", OpenCodeEgressNetworkScope.PublicInternetOnly, false)]
    [InlineData("fc00::1", OpenCodeEgressNetworkScope.PublicInternetOnly, false)]
    [InlineData("64:ff9b::808:808", OpenCodeEgressNetworkScope.PublicInternetOnly, false)]
    [InlineData("2001::1", OpenCodeEgressNetworkScope.PublicInternetOnly, false)]
    [InlineData("2002::1", OpenCodeEgressNetworkScope.PublicInternetOnly, false)]
    [InlineData("2001:db8::1", OpenCodeEgressNetworkScope.PublicInternetOnly, false)]
    [InlineData("192.88.99.1", OpenCodeEgressNetworkScope.PublicInternetOnly, false)]
    [InlineData("198.19.255.255", OpenCodeEgressNetworkScope.PublicInternetOnly, false)]
    [InlineData("240.0.0.1", OpenCodeEgressNetworkScope.PublicInternetOnly, false)]
    [InlineData("4000::1", OpenCodeEgressNetworkScope.PublicInternetOnly, false)]
    [InlineData("5f00::1", OpenCodeEgressNetworkScope.PublicInternetOnly, false)]
    [InlineData("2001:2::1", OpenCodeEgressNetworkScope.PublicInternetOnly, false)]
    [InlineData("3fff::1", OpenCodeEgressNetworkScope.PublicInternetOnly, false)]
    [InlineData("2001:4860:4860::8888", OpenCodeEgressNetworkScope.PublicInternetOnly, true)]
    [InlineData("2606:4700:4700::1111", OpenCodeEgressNetworkScope.PublicInternetOnly, true)]
    public void NetworkScopeFiltersResolvedAddresses(string address, OpenCodeEgressNetworkScope scope, bool expected)
    {
        Assert.Equal(expected, OpenCodeEgressHttpMessageHandler.IsIPAddressPermitted(IPAddress.Parse(address), scope));
    }

    [Fact]
    public async Task ControlledTransportDoesNotFollowRedirectToLeakRequestCredentials()
    {
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var port = ((System.Net.IPEndPoint)listener.LocalEndpoint).Port;
        var initialRequests = 0;
        var targetRequests = 0;
        using var serverCancellation = new CancellationTokenSource();
        var serverTask = Task.Run(async () =>
        {
            while (!serverCancellation.IsCancellationRequested)
            {
                System.Net.Sockets.TcpClient client;
                try
                {
                    client = await listener.AcceptTcpClientAsync(serverCancellation.Token);
                }
                catch (OperationCanceledException)
                {
                    break;
                }

                _ = Task.Run(async () =>
                {
                    using (client)
                    {
                        await using var network = client.GetStream();
                        var buffer = new byte[4096];
                        var read = await network.ReadAsync(buffer);
                        var request = Encoding.ASCII.GetString(buffer, 0, read);
                        if (request.StartsWith("GET /target ", StringComparison.Ordinal))
                        {
                            Interlocked.Increment(ref targetRequests);
                            await WriteHttpResponse(network, "204 No Content");
                        }
                        else
                        {
                            Interlocked.Increment(ref initialRequests);
                            await WriteHttpResponse(network, "302 Found", ("Location", "/target"));
                        }
                    }
                });
            }
        });

        using var stream = new MemoryStream();
        var pump = new PipeFrameWritePump(new PipeFrameWriter(stream), 16, 1024 * 1024, 512 * 1024);
        using var handler = new OpenCodeEgressHttpMessageHandler();
        var executor = new OpenCodeEgressExecutor(handler, pump);
        var execution = Execution(body: null) with
        {
            Metadata = Execution(body: null).Metadata with
            {
                Method = "GET",
                Url = new Uri($"http://127.0.0.1:{port}/redirect"),
            },
            Permit = Permit() with { NetworkScope = OpenCodeEgressNetworkScope.PrivateNetworkAllowed },
        };

        await executor.ExecuteAsync(17, execution, CancellationToken.None);
        serverCancellation.Cancel();
        try
        {
            await serverTask.WaitAsync(TimeSpan.FromSeconds(5));
        }
        catch (TimeoutException)
        {
        }

        await pump.DisposeAsync();
        var frames = await ReadFrames(stream);
        Assert.Equal(PipeFrameType.EgressResponseStart, frames[0].Type);
        using var start = JsonDocument.Parse(frames[0].Payload);
        Assert.Equal(302, start.RootElement.GetProperty("status").GetInt32());
        Assert.Equal(1, initialRequests);
        Assert.Equal(0, targetRequests);
    }

    [Fact]
    public async Task PublicInternetScopeRejectsLoopbackBeforeConnecting()
    {
        using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var port = ((System.Net.IPEndPoint)listener.LocalEndpoint).Port;
        var accepted = 0;
        using var serverCancellation = new CancellationTokenSource();
        var serverTask = Task.Run(async () =>
        {
            while (!serverCancellation.IsCancellationRequested)
            {
                try
                {
                    using var client = await listener.AcceptTcpClientAsync(serverCancellation.Token);
                    Interlocked.Increment(ref accepted);
                }
                catch (OperationCanceledException)
                {
                    break;
                }
            }
        });

        using var stream = new MemoryStream();
        var pump = new PipeFrameWritePump(new PipeFrameWriter(stream), 16, 1024 * 1024, 512 * 1024);
        using var handler = new OpenCodeEgressHttpMessageHandler();
        var executor = new OpenCodeEgressExecutor(handler, pump);
        var execution = Execution(body: null) with
        {
            Metadata = Execution(body: null).Metadata with
            {
                Method = "GET",
                Url = new Uri($"http://127.0.0.1:{port}/"),
            },
        };

        await executor.ExecuteAsync(19, execution, CancellationToken.None);
        serverCancellation.Cancel();
        try
        {
            await serverTask.WaitAsync(TimeSpan.FromSeconds(5));
        }
        catch (TimeoutException)
        {
        }

        await pump.DisposeAsync();
        var frames = await ReadFrames(stream);
        Assert.Single(frames);
        Assert.Equal(PipeFrameType.EgressError, frames[0].Type);
        Assert.Equal(0, accepted);
    }

    private static async Task WriteHttpResponse(System.Net.Sockets.NetworkStream stream, string status, params (string Name, string Value)[] headers)
    {
        var extra = string.Concat(headers.Select(header => $"{header.Name}: {header.Value}\r\n"));
        var response = Encoding.ASCII.GetBytes($"HTTP/1.1 {status}\r\n{extra}Content-Length: 0\r\nConnection: close\r\n\r\n");
        await stream.WriteAsync(response);
    }

    private static OpenCodeEgressExecutionRequest Execution(byte[]? body)
    {
        return new OpenCodeEgressExecutionRequest(
            new OpenCodeEgressRequestMetadata(
                "POST",
                new Uri("https://llm.example.test/v1/chat/completions"),
                [
                    new KeyValuePair<string, string>("content-type", "application/json"),
                    new KeyValuePair<string, string>("authorization", "sandbox-secret"),
                ]),
            Permit(),
            body);
    }

    private static OpenCodeEgressPermit Permit()
    {
        return new OpenCodeEgressPermit
        {
            MaxRequestBodyBytes = 1024,
            MaxResponseBodyBytes = 4096,
            TotalTimeout = TimeSpan.FromMinutes(1),
            InjectedHeaders = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
            {
                ["authorization"] = "host-credential",
            },
            AllowedRequestHeaders = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "content-type" },
            NetworkScope = OpenCodeEgressNetworkScope.PublicInternetOnly,
        };
    }

    private static async Task<List<PipeFrame>> ReadFrames(MemoryStream stream)
    {
        var frames = new List<PipeFrame>();
        stream.Position = 0;
        for (;;)
        {
            var frame = await PipeFrameCodec.ReadAsync(stream);
            if (frame is null)
            {
                return frames;
            }

            frames.Add(frame.Value);
        }
    }

    private sealed class ControlledHttpMessageHandler : HttpMessageHandler, IOpenCodeControlledEgressTransport
    {
        private readonly Func<HttpRequestMessage, HttpResponseMessage> _response;

        public ControlledHttpMessageHandler(Func<HttpRequestMessage, HttpResponseMessage> response)
        {
            _response = response;
        }

        public HttpRequestMessage? Request { get; private set; }
        public string? RequestBody { get; private set; }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Request = request;
            RequestBody = request.Content is null ? null : await request.Content.ReadAsStringAsync(cancellationToken);
            return _response(request);
        }
    }
}
