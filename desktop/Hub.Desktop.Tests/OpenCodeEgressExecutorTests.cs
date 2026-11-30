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

    private sealed class ControlledHttpMessageHandler : HttpMessageHandler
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
