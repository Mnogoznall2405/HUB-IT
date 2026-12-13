using System.Buffers.Binary;
using System.Net;
using System.Text;
using System.Text.Json;
using Hub.AgentIsolation;
using Xunit;

namespace Hub.Desktop.Tests;

public sealed class OpenCodePipeBrokerTests
{
    private static readonly TimeSpan TestTimeout = TimeSpan.FromSeconds(5);

    [Fact]
    public async Task HandshakeWritesProtocolV2InitAndRejectsApiUseBeforeRunning()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        await using var broker = CreateBroker(duplex, DenyEgressPolicy.Instance, new ControlledHttpMessageHandler());
        var startTask = broker.StartAsync();

        var init = await peer.ReadFrameAsync();
        Assert.Equal(PipeFrameType.Init, init.Type);
        Assert.Equal(0u, init.StreamId);
        using (var document = JsonDocument.Parse(init.Payload))
        {
            Assert.Equal(2, document.RootElement.GetProperty("version").GetInt32());
            Assert.Equal(
                ["SYSTEMROOT", "TEMP"],
                document.RootElement.GetProperty("envAllowlist").EnumerateArray().Select(item => item.GetString()!).ToArray());
        }

        await Assert.ThrowsAsync<InvalidOperationException>(async () =>
            await broker.StartApiRequestAsync(ApiRequest()).AsTask());

        await peer.WriteFrameAsync(PipeFrameType.Ready, 0, ReadyPayload());
        await startTask.WaitAsync(TestTimeout);
        Assert.Equal(OpenCodePipeBrokerState.Running, broker.State);
    }

    [Fact]
    public async Task HandshakeTimeoutIsBoundedFaultsTheSessionAndTerminatesTheUnusablePeer()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        var terminations = 0;
        var options = new OpenCodePipeBrokerOptions { HandshakeTimeout = TimeSpan.FromMilliseconds(30) };
        await using var broker = CreateBroker(
            duplex,
            DenyEgressPolicy.Instance,
            new ControlledHttpMessageHandler(),
            peerTerminator: () => terminations++,
            options: options);
        var startTask = broker.StartAsync();
        var init = await peer.ReadFrameAsync();
        Assert.Equal(PipeFrameType.Init, init.Type);

        await Assert.ThrowsAnyAsync<OperationCanceledException>(async () => await startTask.WaitAsync(TestTimeout));
        await broker.ReadLoopCompletion.WaitAsync(TestTimeout);
        Assert.Equal(OpenCodePipeBrokerState.Faulted, broker.State);
        Assert.Equal(1, terminations);
    }

    [Fact]
    public async Task InvalidReadyFaultsHandshakeAndTerminatesPeer()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        var terminations = 0;
        await using var broker = CreateBroker(
            duplex,
            DenyEgressPolicy.Instance,
            new ControlledHttpMessageHandler(),
            peerTerminator: () => terminations++);
        var startTask = broker.StartAsync();
        var init = await peer.ReadFrameAsync();
        Assert.Equal(PipeFrameType.Init, init.Type);

        await peer.WriteFrameAsync(PipeFrameType.Ready, 0, "{\"version\":1}"u8.ToArray());

        await Assert.ThrowsAsync<OpenCodePipeBrokerException>(async () => await startTask.WaitAsync(TestTimeout));
        await broker.ReadLoopCompletion.WaitAsync(TestTimeout);
        Assert.Equal(OpenCodePipeBrokerState.Faulted, broker.State);
        Assert.Equal(1, terminations);
    }

    [Fact]
    public async Task ApiRequestsUseFreshStreamIdsAndInterleavedResponsesStayDemultiplexed()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        await using var broker = await StartBrokerAsync(duplex, peer);

        var first = await broker.StartApiRequestAsync(ApiRequest(path: "/api/session", body: "{}"u8.ToArray())).AsTask();
        var second = await broker.StartApiRequestAsync(ApiRequest(path: "/api/session", body: null)).AsTask();
        Assert.NotEqual(first.StreamId, second.StreamId);

        var firstRequest = await peer.ReadFrameAsync();
        var secondRequest = await peer.ReadFrameAsync();
        Assert.Equal(PipeFrameType.Request, firstRequest.Type);
        Assert.Equal(PipeFrameType.Request, secondRequest.Type);
        Assert.Equal(first.StreamId, firstRequest.StreamId);
        Assert.Equal(second.StreamId, secondRequest.StreamId);
        using (var requestJson = JsonDocument.Parse(firstRequest.Payload))
        {
            Assert.Equal("POST", requestJson.RootElement.GetProperty("method").GetString());
            Assert.Equal("/api/session", requestJson.RootElement.GetProperty("path").GetString());
            Assert.Equal("application/json", requestJson.RootElement.GetProperty("headers").GetProperty("content-type").GetString());
            Assert.Equal(Convert.ToBase64String("{}"u8.ToArray()), requestJson.RootElement.GetProperty("bodyBase64").GetString());
        }

        using (var requestJson = JsonDocument.Parse(secondRequest.Payload))
        {
            Assert.False(requestJson.RootElement.TryGetProperty("bodyBase64", out _));
        }

        await peer.WriteFrameAsync(PipeFrameType.ResponseStart, first.StreamId, ApiResponseStartPayload(200));
        await peer.WriteFrameAsync(PipeFrameType.ResponseStart, second.StreamId, ApiResponseStartPayload(201));
        await peer.WriteFrameAsync(PipeFrameType.ResponseData, first.StreamId, "first-a"u8.ToArray());
        await peer.WriteFrameAsync(PipeFrameType.ResponseData, second.StreamId, "second-a"u8.ToArray());
        await peer.WriteFrameAsync(PipeFrameType.ResponseData, first.StreamId, "first-b"u8.ToArray());
        await peer.WriteFrameAsync(PipeFrameType.ResponseEnd, second.StreamId, ReadOnlyMemory<byte>.Empty);
        await peer.WriteFrameAsync(PipeFrameType.ResponseEnd, first.StreamId, ReadOnlyMemory<byte>.Empty);

        var firstMetadata = await first.ResponseStart.WaitAsync(TestTimeout);
        var secondMetadata = await second.ResponseStart.WaitAsync(TestTimeout);
        Assert.Equal(200, firstMetadata.Status);
        Assert.Equal(201, secondMetadata.Status);
        Assert.Equal("application/json", firstMetadata.Headers.Single().Value);
        Assert.Equal("first-a", Encoding.UTF8.GetString(await ReadChunkAsync(first)));
        Assert.Equal("second-a", Encoding.UTF8.GetString(await ReadChunkAsync(second)));
        Assert.Equal("first-b", Encoding.UTF8.GetString(await ReadChunkAsync(first)));
        await second.Completion.WaitAsync(TestTimeout);
        await first.Completion.WaitAsync(TestTimeout);
    }

    [Fact]
    public async Task EventStreamProjectionIsNotBoundedByTheCumulativeCatalogResponseLimit()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        var options = new OpenCodePipeBrokerOptions
        {
            InitEnvironmentAllowlist = ["SYSTEMROOT", "TEMP"],
            IsolatedWorkingDirectory = @"C:\workspace\project",
            MaxApiResponseBodyBytes = 32,
        };
        await using var broker = await StartBrokerAsync(duplex, peer, options: options);
        var stream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata("GET", "/api/event", [])).AsTask();
        _ = await peer.ReadFrameAsync();
        var connected = Encoding.UTF8.GetBytes("data: {\"id\":\"evt_test\",\"type\":\"server.connected\",\"data\":{}}\n\n");
        Assert.True(connected.Length > options.MaxApiResponseBodyBytes);

        await peer.WriteFrameAsync(PipeFrameType.ResponseStart, stream.StreamId, ApiResponseStartPayload(200, "text/event-stream"));
        await peer.WriteFrameAsync(PipeFrameType.ResponseData, stream.StreamId, connected);
        await peer.WriteFrameAsync(PipeFrameType.ResponseEnd, stream.StreamId, ReadOnlyMemory<byte>.Empty);

        var metadata = await stream.ResponseStart.WaitAsync(TestTimeout);
        Assert.Equal(200, metadata.Status);
        Assert.Equal(Encoding.UTF8.GetString(connected), Encoding.UTF8.GetString(await ReadChunkAsync(stream)));
        await stream.Completion.WaitAsync(TestTimeout);
    }

    [Theory]
    [InlineData("GET", "/api/info")]
    [InlineData("GET", "/api/event")]
    [InlineData("GET", "/api/session")]
    [InlineData("POST", "/api/session")]
    [InlineData("GET", "/api/session/active")]
    [InlineData("GET", "/api/session/ses_0123456789abcdefABCDEF0123")]
    [InlineData("GET", "/api/session?limit=50&order=desc&parentID=null&archived=false")]
    [InlineData("GET", "/api/session?search=alpha%20beta&project=global&subpath=src%2Fapp")]
    [InlineData("GET", "/api/location")]
    [InlineData("GET", "/api/location?location%5Bdirectory%5D=C%3A%5C%5Cworkspace%5C%5Cproject")]
    [InlineData("GET", "/api/project")]
    [InlineData("GET", "/api/project?archived=true")]
    [InlineData("GET", "/api/agent")]
    [InlineData("GET", "/api/agent?location%5Bdirectory%5D=C%3A%5C%5Cworkspace%5C%5Cproject")]
    [InlineData("GET", "/api/provider?location%5Bdirectory%5D=C%3A%5C%5Cworkspace%5C%5Cproject")]
    [InlineData("GET", "/api/provider")]
    [InlineData("GET", "/api/model?location%5Bdirectory%5D=C%3A%5C%5Cworkspace%5C%5Cproject")]
    [InlineData("GET", "/api/model?location%5Bdirectory%5D=C%3A%5C%5Cworkspace%5C%5Cproject&types=chat")]
    [InlineData("GET", "/api/model/default")]
    [InlineData("GET", "/api/model/default?location%5Bdirectory%5D=C%3A%5C%5Cworkspace%5C%5Cproject")]
    [InlineData("POST", "/api/session/ses_0123456789abcdefABCDEF0123/prompt")]
    [InlineData("GET", "/api/session/ses_0123456789abcdefABCDEF0123/message")]
    [InlineData("GET", "/api/session/ses_0123456789abcdefABCDEF0123/message?limit=200&order=asc&type=user")]
    [InlineData("GET", "/api/session/ses_0123456789abcdefABCDEF0123/message?cursor=eyJpZCI6Im1zZyJ9&type=assistant")]
    [InlineData("POST", "/api/session/ses_0123456789abcdefABCDEF0123/interrupt")]
    [InlineData("POST", "/api/session/ses_0123456789abcdefABCDEF0123/interrupt?resume=true")]
    [InlineData("POST", "/api/experimental/session/ses_0123456789abcdefABCDEF0123/wait")]
    public async Task BrokerAllowlistAdmitsOnlyReviewedBootstrapEndpoints(string method, string path)
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        await using var broker = await StartBrokerAsync(duplex, peer);

        var isPrompt = method == "POST" && path.EndsWith("/prompt", StringComparison.Ordinal);
        IReadOnlyList<KeyValuePair<string, string>> headers = isPrompt ? [new KeyValuePair<string, string>("content-type", "application/json")] : [];
        byte[]? body = isPrompt ? Encoding.UTF8.GetBytes("{\"text\":\"ping\"}") : null;
        var stream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata(method, path, headers, body)).AsTask();
        var request = await peer.ReadFrameAsync();

        Assert.Equal(stream.StreamId, request.StreamId);
        using var document = JsonDocument.Parse(request.Payload);
        Assert.Equal(method, document.RootElement.GetProperty("method").GetString());
        Assert.Equal(path, document.RootElement.GetProperty("path").GetString());
    }

    [Fact]
    public async Task ProjectedCatalogsAnswerAtBrokerWithoutReachingShim()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        await using var broker = await StartBrokerAsync(duplex, peer);
        var locationQuery = "?location%5Bdirectory%5D=" + Uri.EscapeDataString(@"C:\workspace\project");
        var expectations = new (string Path, string ExpectedJson)[]
        {
            ("/api/config", "[]"),
            ("/api/vcs" + locationQuery, "branch"),
            ("/api/command" + locationQuery, "location"),
            ("/api/integration" + locationQuery, "location"),
            ("/api/mcp/resource" + locationQuery, "resources"),
            ("/api/reference" + locationQuery, "location"),
            ("/api/skill" + locationQuery, "location"),
            ("/api/shell" + locationQuery, "location"),
            ("/api/form" + locationQuery, "location"),
        };

        foreach (var (path, expectedJson) in expectations)
        {
            await using var stream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata("GET", path, [])).AsTask();
            var metadata = await stream.ResponseStart.WaitAsync(TestTimeout);
            Assert.Equal(200, metadata.Status);
            var body = Encoding.UTF8.GetString(await ReadChunkAsync(stream));
            Assert.Contains(expectedJson, body, StringComparison.Ordinal);
            await stream.Completion.WaitAsync(TestTimeout);
        }

        await using var forwarded = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata("GET", "/api/info", [])).AsTask();
        var nextFrame = await peer.ReadFrameAsync();
        using var document = JsonDocument.Parse(nextFrame.Payload);
        Assert.Equal("/api/info", document.RootElement.GetProperty("path").GetString());
    }

    [Fact]
    public async Task McpCatalogReportsOnlyPinnedServerStatusesWithoutRawDetails()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        await using var broker = await StartBrokerAsync(duplex, peer);
        var path = "/api/mcp?location%5Bdirectory%5D=" + Uri.EscapeDataString(@"C:\workspace\project");

        await using var stream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata("GET", path, []));
        Assert.NotEqual(0u, stream.StreamId);
        var request = await peer.ReadFrameAsync();
        Assert.Equal(stream.StreamId, request.StreamId);

        await peer.WriteFrameAsync(PipeFrameType.ResponseStart, stream.StreamId, ApiResponseStartPayload(200));
        await peer.WriteFrameAsync(PipeFrameType.ResponseData, stream.StreamId, Encoding.UTF8.GetBytes("""
            {"location":{"directory":"C:\\workspace\\project"},"data":[
              {"name":"hub","status":{"status":"connected"},"title":"private-title","integrationID":"private-id"},
              {"name":"docs","status":{"status":"failed","error":"private-error"}},
              {"name":"unapproved","status":{"status":"connected"}}
            ]}
            """));
        await peer.WriteFrameAsync(PipeFrameType.ResponseEnd, stream.StreamId, ReadOnlyMemory<byte>.Empty);

        Assert.Equal(200, (await stream.ResponseStart.WaitAsync(TestTimeout)).Status);
        var body = Encoding.UTF8.GetString(await ReadChunkAsync(stream));
        using var document = JsonDocument.Parse(body);
        var entries = document.RootElement.GetProperty("data").EnumerateArray().ToArray();
        Assert.Equal(new[] { "hub", "docs" }, entries.Select(entry => entry.GetProperty("name").GetString()));
        Assert.Equal("connected", entries[0].GetProperty("status").GetProperty("status").GetString());
        Assert.Equal("failed", entries[1].GetProperty("status").GetProperty("status").GetString());
        Assert.False(string.IsNullOrWhiteSpace(entries[1].GetProperty("status").GetProperty("error").GetString()));
        Assert.DoesNotContain("private-", body, StringComparison.Ordinal);
        await stream.Completion.WaitAsync(TestTimeout);
    }

    [Fact]
    public async Task EmptyCatalogLocationIsCanonicalizedToIsolatedWorkingDirectory()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        await using var broker = await StartBrokerAsync(duplex, peer);

        await using var stream = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata(
            "GET",
            "/api/provider?location%5Bdirectory%5D=",
            [])).AsTask();
        var request = await peer.ReadFrameAsync();

        using var document = JsonDocument.Parse(request.Payload);
        Assert.Equal(
            "/api/provider?location%5Bdirectory%5D=" + Uri.EscapeDataString(@"C:\workspace\project"),
            document.RootElement.GetProperty("path").GetString());
    }

    [Fact]
    public async Task BrokerExplicitlyDeniesExecutionMutationAndAdministrationRouteFamiliesWithoutForwardingThem()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        await using var broker = await StartBrokerAsync(duplex, peer);
        var deniedRequests = new[]
        {
            new OpenCodeApiRequestMetadata("POST", "/api/terminal", []),
            new OpenCodeApiRequestMetadata("POST", "/api/pty", []),
            new OpenCodeApiRequestMetadata("GET", "/api/pty/example", []),
            new OpenCodeApiRequestMetadata("POST", "/api/shell", []),
            new OpenCodeApiRequestMetadata("POST", "/api/session/ses_test/shell", []),
            new OpenCodeApiRequestMetadata("POST", "/api/session/ses_test/command", []),
            new OpenCodeApiRequestMetadata("POST", "/api/session/ses_test/permission", []),
            new OpenCodeApiRequestMetadata("POST", "/api/experimental/session/ses_test/terminal", []),
            new OpenCodeApiRequestMetadata("GET", "/api/experimental/persistent-pty/pty_example", []),
            new OpenCodeApiRequestMetadata("GET", "/api/experimental/machine/link", []),
            new OpenCodeApiRequestMetadata("GET", "/api/machine/link", []),
            new OpenCodeApiRequestMetadata("GET", "/api/debug/heap-dump", []),
            new OpenCodeApiRequestMetadata("PATCH", "/api/experimental/config", []),
            new OpenCodeApiRequestMetadata("GET", "/api/config/shell", []),
            new OpenCodeApiRequestMetadata("POST", "/api/provider", []),
            new OpenCodeApiRequestMetadata("PATCH", "/api/model/default", []),
            new OpenCodeApiRequestMetadata("POST", "/api/plugin/update", []),
            new OpenCodeApiRequestMetadata("POST", "/api/share", []),
            new OpenCodeApiRequestMetadata("POST", "/api/update", []),
            new OpenCodeApiRequestMetadata("POST", "/api/experimental/mcp/example/connect", []),
            new OpenCodeApiRequestMetadata("POST", "/api/experimental/fs/write", []),
            new OpenCodeApiRequestMetadata("POST", "/api/rpc/example/method", []),
            new OpenCodeApiRequestMetadata("PATCH", "/api/credential/example", []),
            new OpenCodeApiRequestMetadata("POST", "/api/integration/example/connect/key", []),
        };

        foreach (var denied in deniedRequests)
        {
            var exception = await Assert.ThrowsAsync<ArgumentException>(() => broker.StartApiRequestAsync(denied).AsTask());
            Assert.False(string.IsNullOrWhiteSpace(exception.Message));
        }

        await using var allowed = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata("GET", "/api/info", [])).AsTask();
        var nextFrame = await peer.ReadFrameAsync();
        using var document = JsonDocument.Parse(nextFrame.Payload);
        Assert.Equal("/api/info", document.RootElement.GetProperty("path").GetString());
        Assert.Equal(OpenCodePipeBrokerState.Running, broker.State);
    }

    [Theory]
    [InlineData("POST", "/api/info")]
    [InlineData("GET", "/api/info?debug=true")]
    [InlineData("GET", "/api/model")]
    [InlineData("GET", "/api/model?types=chat")]
    [InlineData("GET", "/api/model?location%5Bdirectory%5D=C%3A%5C%5Cworkspace&types=chat&types=image")]
    [InlineData("GET", "/api/model?location%5Bdirectory%5D=C%3A%5C%5Cworkspace&location%5Bdirectory%5D=C%3A%5C%5Cother")]
    [InlineData("GET", "/api/project?archived=yes")]
    [InlineData("GET", "/api/session/active?limit=1")]
    [InlineData("GET", "/api/session?limit=0")]
    [InlineData("GET", "/api/session?unknown=x")]
    [InlineData("GET", "/api/session?limit=1&%6Cimit=2")]
    [InlineData("GET", "/api/session/ses_0123456789abcdefABCDEF0123?limit=1")]
    [InlineData("GET", "/api/session/ses_0123456789abcdefABCDEF0123/message?type=tool")]
    [InlineData("GET", "/api/session/ses_0123456789abcdefABCDEF0123/message?cursor=abc&order=asc")]
    [InlineData("GET", "/api/provider/example")]
    [InlineData("GET", "/api/%70%74%79")]
    [InlineData("POST", "/api/session/ses_test/%73%68%65%6c%6c")]
    [InlineData("GET", "/api/../api/info")]
    [InlineData("GET", "/api/session//message")]
    [InlineData("GET", "/api/session/ses_test/message")]
    [InlineData("POST", "/api/session/ses_0123456789abcdefABCDEF12/prompt")]
    [InlineData("POST", "/api/session/ses_0123456789abcdefABCDEF0123/interrupt?resume=false")]
    [InlineData("POST", "/api/session/ses_0123456789abcdefABCDEF0123/interrupt?resume=true&extra=1")]
    [InlineData("GET", "/API/info")]
    [InlineData("DELETE", "/api/session/ses_0123456789abcdefABCDEF0123")]
    [InlineData("PATCH", "/api/session/ses_0123456789abcdefABCDEF0123")]
    public async Task BrokerDefaultDenyRejectsUnlistedMethodsQueriesAndNonCanonicalEndpoints(string method, string path)
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        await using var broker = await StartBrokerAsync(duplex, peer);

        var exception = await Assert.ThrowsAsync<ArgumentException>(() =>
            broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata(method, path, [])).AsTask());
        Assert.False(string.IsNullOrWhiteSpace(exception.Message));

        await using var allowed = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata("GET", "/api/info", [])).AsTask();
        var nextFrame = await peer.ReadFrameAsync();
        using var document = JsonDocument.Parse(nextFrame.Payload);
        Assert.Equal("/api/info", document.RootElement.GetProperty("path").GetString());
        Assert.Equal(OpenCodePipeBrokerState.Running, broker.State);
    }

    [Fact]
    public async Task ApiErrorIsNonterminalUntilResponseEnd()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        await using var broker = await StartBrokerAsync(duplex, peer);
        var stream = await broker.StartApiRequestAsync(ApiRequest()).AsTask();
        var request = await peer.ReadFrameAsync();
        Assert.Equal(stream.StreamId, request.StreamId);

        await peer.WriteFrameAsync(PipeFrameType.ResponseStart, stream.StreamId, ApiResponseStartPayload(200));
        await peer.WriteFrameAsync(PipeFrameType.Error, stream.StreamId, ErrorPayload("upstream", "temporary upstream failure"));
        await peer.WriteFrameAsync(PipeFrameType.ResponseData, stream.StreamId, "partial"u8.ToArray());
        await peer.WriteFrameAsync(PipeFrameType.ResponseEnd, stream.StreamId, ReadOnlyMemory<byte>.Empty);

        var metadata = await stream.ResponseStart.WaitAsync(TestTimeout);
        Assert.Equal(200, metadata.Status);
        Assert.Equal("partial", Encoding.UTF8.GetString(await ReadChunkAsync(stream)));
        var exception = await Assert.ThrowsAsync<OpenCodePipeBrokerException>(async () => await stream.Completion.WaitAsync(TestTimeout));
        Assert.Equal("upstream", exception.Code);
    }

    [Fact]
    public async Task ApiCancelWritesLogicalCancelAndDrainsPostCancelFrames()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        await using var broker = await StartBrokerAsync(duplex, peer);
        var canceled = await broker.StartApiRequestAsync(ApiRequest(path: "/api/session")).AsTask();
        _ = await peer.ReadFrameAsync();

        canceled.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(async () => await canceled.Completion.WaitAsync(TestTimeout));
        var cancel = await peer.ReadFrameAsync();
        Assert.Equal(PipeFrameType.Cancel, cancel.Type);
        Assert.Equal(canceled.StreamId, cancel.StreamId);

        var surviving = await broker.StartApiRequestAsync(ApiRequest(path: "/api/session")).AsTask();
        var survivingRequest = await peer.ReadFrameAsync();
        Assert.Equal(surviving.StreamId, survivingRequest.StreamId);
        await peer.WriteFrameAsync(PipeFrameType.ResponseStart, canceled.StreamId, ApiResponseStartPayload(200));
        await peer.WriteFrameAsync(PipeFrameType.ResponseData, canceled.StreamId, "late"u8.ToArray());
        await peer.WriteFrameAsync(PipeFrameType.ResponseEnd, canceled.StreamId, ReadOnlyMemory<byte>.Empty);
        await peer.WriteFrameAsync(PipeFrameType.ResponseStart, surviving.StreamId, ApiResponseStartPayload(204));
        await peer.WriteFrameAsync(PipeFrameType.ResponseEnd, surviving.StreamId, ReadOnlyMemory<byte>.Empty);

        var metadata = await surviving.ResponseStart.WaitAsync(TestTimeout);
        Assert.Equal(204, metadata.Status);
        await surviving.Completion.WaitAsync(TestTimeout);
        Assert.Equal(OpenCodePipeBrokerState.Running, broker.State);
    }

    [Fact]
    public async Task FullApiBodyChannelCancelsOnlyThatStreamWithoutBlockingTheReadLoop()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        var options = new OpenCodePipeBrokerOptions { MaxApiResponseBufferedFrames = 1 };
        await using var broker = await StartBrokerAsync(duplex, peer, options: options);
        // POST starts a session observer that races this test to drain the bounded
        // channel. GET leaves the channel unread until we check the overflow.
        var request = new OpenCodeApiRequestMetadata("GET", "/api/session", []);
        var overflowing = await broker.StartApiRequestAsync(request).AsTask();
        var surviving = await broker.StartApiRequestAsync(request).AsTask();
        _ = await peer.ReadFrameAsync();
        _ = await peer.ReadFrameAsync();

        await peer.WriteFrameAsync(PipeFrameType.ResponseStart, overflowing.StreamId, ApiResponseStartPayload(200));
        await peer.WriteFrameAsync(PipeFrameType.ResponseData, overflowing.StreamId, "buffered"u8.ToArray());
        await peer.WriteFrameAsync(PipeFrameType.ResponseData, overflowing.StreamId, "overflow"u8.ToArray());
        await peer.WriteFrameAsync(PipeFrameType.ResponseEnd, overflowing.StreamId, ReadOnlyMemory<byte>.Empty);
        await peer.WriteFrameAsync(PipeFrameType.ResponseStart, surviving.StreamId, ApiResponseStartPayload(204));
        await peer.WriteFrameAsync(PipeFrameType.ResponseEnd, surviving.StreamId, ReadOnlyMemory<byte>.Empty);

        var cancel = await peer.ReadFrameAsync();
        Assert.Equal(PipeFrameType.Cancel, cancel.Type);
        Assert.Equal(overflowing.StreamId, cancel.StreamId);
        var failure = await Assert.ThrowsAsync<OpenCodePipeBrokerException>(async () => await overflowing.Completion.WaitAsync(TestTimeout));
        Assert.Equal("response-backpressure", failure.Code);
        var metadata = await surviving.ResponseStart.WaitAsync(TestTimeout);
        Assert.Equal(204, metadata.Status);
        await surviving.Completion.WaitAsync(TestTimeout);
        Assert.Equal(OpenCodePipeBrokerState.Running, broker.State);
    }

    [Fact]
    public async Task ApiDataBeforeStartIsProtocolFatal()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        var terminations = 0;
        await using var broker = await StartBrokerAsync(duplex, peer, peerTerminator: () => terminations++);
        var stream = await broker.StartApiRequestAsync(ApiRequest()).AsTask();
        _ = await peer.ReadFrameAsync();

        await peer.WriteFrameAsync(PipeFrameType.ResponseData, stream.StreamId, "too-early"u8.ToArray());

        await broker.ReadLoopCompletion.WaitAsync(TestTimeout);
        Assert.Equal(OpenCodePipeBrokerState.Faulted, broker.State);
        Assert.Equal(1, terminations);
        await Assert.ThrowsAsync<OpenCodePipeBrokerException>(async () => await stream.Completion.WaitAsync(TestTimeout));
    }

    [Fact]
    public async Task DuplicateApiResponseStartIsProtocolFatal()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        await using var broker = await StartBrokerAsync(duplex, peer);
        var stream = await broker.StartApiRequestAsync(ApiRequest()).AsTask();
        _ = await peer.ReadFrameAsync();

        await peer.WriteFrameAsync(PipeFrameType.ResponseStart, stream.StreamId, ApiResponseStartPayload(200));
        await peer.WriteFrameAsync(PipeFrameType.ResponseStart, stream.StreamId, ApiResponseStartPayload(200));

        await broker.ReadLoopCompletion.WaitAsync(TestTimeout);
        Assert.Equal(OpenCodePipeBrokerState.Faulted, broker.State);
        await Assert.ThrowsAsync<OpenCodePipeBrokerException>(async () => await stream.Completion.WaitAsync(TestTimeout));
    }

    [Fact]
    public async Task CleanEofBeforeApiEndFaultsTheActiveStream()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        var terminations = 0;
        await using var broker = await StartBrokerAsync(duplex, peer, peerTerminator: () => terminations++);
        var stream = await broker.StartApiRequestAsync(ApiRequest()).AsTask();
        _ = await peer.ReadFrameAsync();

        peer.CompleteShimOutput();

        await Assert.ThrowsAsync<EndOfStreamException>(async () => await stream.Completion.WaitAsync(TestTimeout));
        await broker.ReadLoopCompletion.WaitAsync(TestTimeout);
        Assert.Equal(OpenCodePipeBrokerState.Faulted, broker.State);
        Assert.Equal(1, terminations);
    }

    [Fact]
    public async Task EgressAllowedRequestReassemblesChunksAndStreamsExecutorResponse()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        var policy = new StaticEgressPolicy(OpenCodeEgressDecision.Allow(Permit()));
        var handler = new ControlledHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("egress-response"),
        });
        await using var broker = await StartBrokerAsync(duplex, peer, policy, handler);
        const uint streamId = 41;

        await peer.WriteFrameAsync(PipeFrameType.EgressCancel, 999, ReadOnlyMemory<byte>.Empty);
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestStart, streamId, EgressStartPayload(bodyMode: "buffered"));
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestData, streamId, "hello-"u8.ToArray());
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestData, streamId, "world"u8.ToArray());
        Assert.Equal(0, handler.Calls);
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestEnd, streamId, ReadOnlyMemory<byte>.Empty);

        var start = await peer.ReadFrameAsync();
        Assert.Equal(PipeFrameType.EgressResponseStart, start.Type);
        Assert.Equal(streamId, start.StreamId);
        using (var startJson = JsonDocument.Parse(start.Payload))
        {
            Assert.Equal(200, startJson.RootElement.GetProperty("status").GetInt32());
        }

        var data = await peer.ReadFrameAsync();
        var end = await peer.ReadFrameAsync();
        Assert.Equal(PipeFrameType.EgressResponseData, data.Type);
        Assert.Equal("egress-response", Encoding.UTF8.GetString(data.Payload.Span));
        Assert.Equal(PipeFrameType.EgressResponseEnd, end.Type);
        Assert.Equal(1, policy.Calls);
        Assert.Equal(1, handler.Calls);
        Assert.Equal("hello-world", handler.RequestBody);
        Assert.Equal("POST", handler.Method);
        Assert.Equal("https://llm.example.test/v1/chat/completions", handler.Url);
        Assert.Equal(1, handler.HeaderValues("content-type").Count(value => value == "application/json"));
    }


    [Theory]
    [InlineData(524288)]
    [InlineData(1048576)]
    [InlineData(2097152)]
    [InlineData(4194304)]
    [InlineData(6291456)]
    public async Task EgressBufferedRequestTransportCarriesBoundedPayloadsUpToSixMiB(int payloadBytes)
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        var permit = Permit() with { MaxRequestBodyBytes = 6 * 1024 * 1024 };
        var policy = new StaticEgressPolicy(OpenCodeEgressDecision.Allow(permit));
        var handler = new ControlledHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.NoContent));
        await using var broker = await StartBrokerAsync(duplex, peer, policy, handler);
        const uint streamId = 52;
        var chunk = new byte[64 * 1024];
        for (var index = 0; index < chunk.Length; index++)
        {
            chunk[index] = (byte)(index % 251);
        }

        await peer.WriteFrameAsync(PipeFrameType.EgressRequestStart, streamId, EgressStartPayload(bodyMode: "buffered", timeoutMilliseconds: 15 * 60 * 1000));
        var remaining = payloadBytes;
        while (remaining > 0)
        {
            var size = Math.Min(remaining, chunk.Length);
            await peer.WriteFrameAsync(PipeFrameType.EgressRequestData, streamId, chunk.AsMemory(0, size));
            remaining -= size;
        }
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestEnd, streamId, ReadOnlyMemory<byte>.Empty);

        var responseStart = await peer.ReadFrameAsync();
        var responseEnd = await peer.ReadFrameAsync();
        Assert.Equal(PipeFrameType.EgressResponseStart, responseStart.Type);
        Assert.Equal(PipeFrameType.EgressResponseEnd, responseEnd.Type);
        Assert.Equal(payloadBytes, handler.RequestBodyLength);
    }

    [Fact]
    public async Task EgressPolicyDenialReturnsControlledErrorAndDoesNotExecute()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        var policy = new StaticEgressPolicy(OpenCodeEgressDecision.Deny("uri-not-allowed"));
        var handler = new ControlledHttpMessageHandler();
        await using var broker = await StartBrokerAsync(duplex, peer, policy, handler);
        const uint streamId = 42;

        await peer.WriteFrameAsync(PipeFrameType.EgressRequestStart, streamId, EgressStartPayload(bodyMode: "none"));
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestEnd, streamId, ReadOnlyMemory<byte>.Empty);

        var error = await peer.ReadFrameAsync();
        Assert.Equal(PipeFrameType.EgressError, error.Type);
        Assert.Equal(streamId, error.StreamId);
        using var errorJson = JsonDocument.Parse(error.Payload);
        Assert.Equal("uri-not-allowed", errorJson.RootElement.GetProperty("code").GetString());
        Assert.Equal(0, handler.Calls);
    }

    [Fact]
    public async Task WebEgressConsumesOnlyTheMatchingOnceAndInterruptRevokesAnotherApproval()
    {
        const string session = "ses_0123456789abcdefghijklmnop";
        const string otherSession = "ses_1123456789abcdefghijklmnop";
        const string first = "per_0123456789abcdefghijklmnop";
        const string second = "per_1123456789abcdefghijklmnop";
        const string url = "https://docs.example.test/current";
        const string otherUrl = "https://docs.example.test/reference";
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        var handler = new ControlledHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.NoContent));
        var authorizationCalls = 0;
        var auditObserved = new TaskCompletionSource<OpenCodeEgressAuditEvent>(TaskCreationOptions.RunContinuationsAsynchronously);
        var policy = new OpenCodeWebfetchRateLimitPolicy(
            new ExactUriEgressPolicy([], allowPublicWebGet: true),
            987_654_321,
            30,
            (_, permissionRequestId, _) =>
            {
                authorizationCalls++;
                Assert.Equal(first, permissionRequestId);
                return Task.FromResult(new OpenCodeWebfetchAuthorizationResult(true, new string('a', 32)));
            });
        await using var broker = await StartBrokerAsync(duplex, peer, policy,
            handler, options: new()
            {
                EnableWebfetch = true,
                EgressAuditCallback = (auditEvent, _) =>
                {
                    auditObserved.TrySetResult(auditEvent);
                    return Task.CompletedTask;
                },
            });
        broker.RegisterRestoredSession(session, null);
        broker.RegisterRestoredSession(otherSession, null);

        var a = new OpenCodeWebPermission(session, first, "webfetch", url);
        var b = new OpenCodeWebPermission(session, second, "webfetch", otherUrl);
        await CheckPendingAsync(a with { SessionId = otherSession }, 404, native: null);
        await CheckPendingAsync(a, 404, native: a with { Action = "shell" });
        await CheckPendingAsync(a, 204, native: a);
        await CheckPendingAsync(b, 204, native: b);
        await CheckEgressAsync(41, url, null, false);
        await CheckEgressAsync(42, otherUrl, first, false);
        Assert.Equal(0, authorizationCalls);
        await CheckEgressAsync(43, url, first, true);
        Assert.Equal(1, authorizationCalls);
        await CheckEgressAsync(44, url, first, false);
        Assert.Equal(1, authorizationCalls);

        await using var interrupt = await broker.StartApiRequestAsync(ApiRequest($"/api/session/{session}/interrupt"));
        var interrupted = await peer.ReadFrameAsync();
        Assert.Equal(PipeFrameType.Request, interrupted.Type);
        await CheckEgressAsync(45, otherUrl, second, false);
        await peer.WriteFrameAsync(PipeFrameType.ResponseStart, interrupted.StreamId, ApiResponseStartPayload(204));
        await peer.WriteFrameAsync(PipeFrameType.ResponseEnd, interrupted.StreamId, ReadOnlyMemory<byte>.Empty);
        Assert.Equal(1, handler.Calls);
        Assert.Equal(1, authorizationCalls);
        Assert.Empty(handler.HeaderValues(OpenCodeWebPermission.EgressHeader));
        var auditEvent = await auditObserved.Task.WaitAsync(TestTimeout);
        Assert.Equal(new string('a', 32), auditEvent.OperationId);
        Assert.Equal("ok", auditEvent.Outcome);
        Assert.Equal(url, auditEvent.Url.AbsoluteUri);

        async Task CheckPendingAsync(OpenCodeWebPermission shown, int expected, OpenCodeWebPermission? native)
        {
            using var timeout = new CancellationTokenSource(TestTimeout);
            var pending = broker.ReplyToWebPermissionAsync(
                ApiRequest($"/api/session/{shown.SessionId}/permission/{shown.RequestId}/reply", """{"decision":"once"}"""u8.ToArray()),
                shown, timeout.Token).AsTask();
            var read = await peer.ReadFrameAsync();
            Assert.Equal(PipeFrameType.Request, read.Type);
            await peer.WriteFrameAsync(PipeFrameType.ResponseStart, read.StreamId, ApiResponseStartPayload(native is null ? 404 : 200));
            if (native is not null)
                await peer.WriteFrameAsync(PipeFrameType.ResponseData, read.StreamId, JsonSerializer.SerializeToUtf8Bytes(new
                {
                    data = new { id = native.RequestId, sessionID = native.SessionId, action = native.Action, resources = new[] { native.Target }, source = new { type = "tool" } },
                }));
            await peer.WriteFrameAsync(PipeFrameType.ResponseEnd, read.StreamId, ReadOnlyMemory<byte>.Empty);
            if (expected == 204)
            {
                var reply = await peer.ReadFrameAsync();
                Assert.Equal(PipeFrameType.Request, reply.Type);
                await peer.WriteFrameAsync(PipeFrameType.ResponseStart, reply.StreamId, ApiResponseStartPayload(204));
                await peer.WriteFrameAsync(PipeFrameType.ResponseEnd, reply.StreamId, ReadOnlyMemory<byte>.Empty);
            }
            await using var response = await pending.WaitAsync(TestTimeout);
            Assert.Equal(expected, (await response.ResponseStart.WaitAsync(TestTimeout)).Status);
        }

        async Task CheckEgressAsync(uint stream, string target, string? approval, bool allowed)
        {
            await peer.WriteFrameAsync(PipeFrameType.EgressRequestStart, stream, JsonSerializer.SerializeToUtf8Bytes(new
            {
                method = "GET", url = target, redirect = "never", timeout = 5000, bodyMode = "none",
                headers = approval is null ? Array.Empty<string[]>() : new[] { new[] { OpenCodeWebPermission.EgressHeader, approval } },
            }));
            await peer.WriteFrameAsync(PipeFrameType.EgressRequestEnd, stream, ReadOnlyMemory<byte>.Empty);
            var frame = await peer.ReadFrameAsync();
            Assert.Equal(stream, frame.StreamId);
            Assert.Equal(allowed ? PipeFrameType.EgressResponseStart : PipeFrameType.EgressError, frame.Type);
            if (allowed)
                Assert.Equal(PipeFrameType.EgressResponseEnd, (await peer.ReadFrameAsync()).Type);
            else
            {
                using var error = JsonDocument.Parse(frame.Payload);
                Assert.Equal("web-approval-required", error.RootElement.GetProperty("code").GetString());
            }
        }
    }

    [Fact]
    public async Task EgressPolicyDenialBeforeEndDrainsRequestBodyAndSessionCanContinue()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        var policy = new DelegateEgressPolicy(metadata =>
            metadata.Url.Host == "denied.example.test"
                ? OpenCodeEgressDecision.Deny("uri-not-allowed")
                : OpenCodeEgressDecision.Allow(Permit()));
        var handler = new ControlledHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.NoContent));
        await using var broker = await StartBrokerAsync(duplex, peer, policy, handler);

        await peer.WriteFrameAsync(
            PipeFrameType.EgressRequestStart,
            45,
            EgressStartPayload(bodyMode: "buffered", url: "https://denied.example.test/upload"));
        var denial = await peer.ReadFrameAsync();
        Assert.Equal(PipeFrameType.EgressError, denial.Type);
        Assert.Equal(45u, denial.StreamId);

        await peer.WriteFrameAsync(PipeFrameType.EgressRequestData, 45, "late-body"u8.ToArray());
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestEnd, 45, ReadOnlyMemory<byte>.Empty);
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestStart, 46, EgressStartPayload(bodyMode: "none"));
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestEnd, 46, ReadOnlyMemory<byte>.Empty);

        var responseStart = await peer.ReadFrameAsync();
        var responseEnd = await peer.ReadFrameAsync();
        Assert.Equal(PipeFrameType.EgressResponseStart, responseStart.Type);
        Assert.Equal(46u, responseStart.StreamId);
        Assert.Equal(PipeFrameType.EgressResponseEnd, responseEnd.Type);
        Assert.Equal(1, handler.Calls);
        Assert.Equal(OpenCodePipeBrokerState.Running, broker.State);
    }

    [Fact]
    public async Task EgressBodyLimitErrorDrainsRemainingChunksAndSessionCanContinue()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        var policy = new StaticEgressPolicy(OpenCodeEgressDecision.Allow(Permit()));
        var handler = new ControlledHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.NoContent));
        var options = new OpenCodePipeBrokerOptions { MaxEgressRequestBodyBytes = 4 };
        await using var broker = await StartBrokerAsync(duplex, peer, policy, handler, options: options);

        await peer.WriteFrameAsync(PipeFrameType.EgressRequestStart, 50, EgressStartPayload(bodyMode: "buffered"));
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestData, 50, "12345"u8.ToArray());
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestData, 50, "drained"u8.ToArray());
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestEnd, 50, ReadOnlyMemory<byte>.Empty);
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestStart, 51, EgressStartPayload(bodyMode: "none"));
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestEnd, 51, ReadOnlyMemory<byte>.Empty);

        var frames = new List<PipeFrame>();
        for (var index = 0; index < 3; index++)
        {
            frames.Add(await peer.ReadFrameAsync());
        }

        var error = Assert.Single(frames, frame => frame.Type == PipeFrameType.EgressError && frame.StreamId == 50u);
        using (var errorJson = JsonDocument.Parse(error.Payload))
        {
            Assert.Equal("request-too-large", errorJson.RootElement.GetProperty("code").GetString());
        }

        Assert.Single(frames, frame => frame.Type == PipeFrameType.EgressResponseStart && frame.StreamId == 51u);
        Assert.Single(frames, frame => frame.Type == PipeFrameType.EgressResponseEnd && frame.StreamId == 51u);
        Assert.Equal(OpenCodePipeBrokerState.Running, broker.State);
    }

    [Fact]
    public async Task EgressPermitRequestBodyCapIsEnforcedBeforeExecution()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        var permit = Permit() with { MaxRequestBodyBytes = 4 };
        var policy = new StaticEgressPolicy(OpenCodeEgressDecision.Allow(permit));
        var handler = new ControlledHttpMessageHandler();
        await using var broker = await StartBrokerAsync(duplex, peer, policy, handler);

        await peer.WriteFrameAsync(PipeFrameType.EgressRequestStart, 55, EgressStartPayload(bodyMode: "buffered"));
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestData, 55, "12"u8.ToArray());
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestData, 55, "345"u8.ToArray());
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestEnd, 55, ReadOnlyMemory<byte>.Empty);

        var error = await peer.ReadFrameAsync();
        Assert.Equal(PipeFrameType.EgressError, error.Type);
        Assert.Equal(55u, error.StreamId);
        using var errorJson = JsonDocument.Parse(error.Payload);
        Assert.Equal("request-too-large", errorJson.RootElement.GetProperty("code").GetString());
        Assert.Equal(0, handler.Calls);
    }

    [Fact]
    public async Task EgressCancelCancelsExecutionWithoutTouchingSharedPipeWrites()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        var policy = new StaticEgressPolicy(OpenCodeEgressDecision.Allow(Permit()));
        var handler = new ControlledHttpMessageHandler();
        await using var broker = await StartBrokerAsync(duplex, peer, policy, handler);

        await peer.WriteFrameAsync(PipeFrameType.EgressRequestStart, 60, EgressStartPayload(bodyMode: "none"));
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestEnd, 60, ReadOnlyMemory<byte>.Empty);
        await handler.Started.Task.WaitAsync(TestTimeout);
        await peer.WriteFrameAsync(PipeFrameType.EgressCancel, 60, ReadOnlyMemory<byte>.Empty);

        await handler.Canceled.Task.WaitAsync(TestTimeout);
        Assert.Equal(OpenCodePipeBrokerState.Running, broker.State);
    }

    [Fact]
    public async Task EgressDataAfterEndIsProtocolFatal()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        var terminations = 0;
        var policy = new StaticEgressPolicy(OpenCodeEgressDecision.Allow(Permit()));
        var handler = new ControlledHttpMessageHandler();
        await using var broker = await StartBrokerAsync(
            duplex,
            peer,
            policy,
            handler,
            peerTerminator: () => terminations++);

        await peer.WriteFrameAsync(PipeFrameType.EgressRequestStart, 75, EgressStartPayload(bodyMode: "none"));
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestEnd, 75, ReadOnlyMemory<byte>.Empty);
        await handler.Started.Task.WaitAsync(TestTimeout);
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestData, 75, "late"u8.ToArray());

        await broker.ReadLoopCompletion.WaitAsync(TestTimeout);
        Assert.Equal(OpenCodePipeBrokerState.Faulted, broker.State);
        Assert.Equal(1, terminations);
    }

    [Fact]
    public async Task ReusedEgressStreamIdIsProtocolFatal()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        var terminations = 0;
        await using var broker = await StartBrokerAsync(duplex, peer, peerTerminator: () => terminations++);

        await peer.WriteFrameAsync(PipeFrameType.EgressRequestStart, 70, EgressStartPayload(bodyMode: "none"));
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestStart, 70, EgressStartPayload(bodyMode: "none"));

        await broker.ReadLoopCompletion.WaitAsync(TestTimeout);
        Assert.Equal(OpenCodePipeBrokerState.Faulted, broker.State);
        Assert.Equal(1, terminations);
    }



    [Fact]
    public async Task StreamingEgressUploadModeIsRejectedUntilFlowControlExists()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        var policy = new StaticEgressPolicy(OpenCodeEgressDecision.Allow(Permit()));
        var handler = new ControlledHttpMessageHandler();
        await using var broker = await StartBrokerAsync(duplex, peer, policy, handler);

        await peer.WriteFrameAsync(PipeFrameType.EgressRequestStart, 95, EgressStartPayload(bodyMode: "stream"));
        var error = await peer.ReadFrameAsync();
        Assert.Equal(PipeFrameType.EgressError, error.Type);
        Assert.Contains("body-mode-not-supported", Encoding.UTF8.GetString(error.Payload.Span), StringComparison.Ordinal);
        Assert.Equal(0, handler.Calls);
    }

    [Fact]
    public async Task EgressStreamIdsMustIncreaseWithoutRetainingQuotaEntries()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        var policy = new StaticEgressPolicy(OpenCodeEgressDecision.Allow(Permit()));
        var handler = new ControlledHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.NoContent));
        await using var broker = await StartBrokerAsync(duplex, peer, policy, handler);

        await peer.WriteFrameAsync(PipeFrameType.EgressRequestStart, 90, EgressStartPayload(bodyMode: "none"));
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestEnd, 90, ReadOnlyMemory<byte>.Empty);
        var responseStart = await peer.ReadFrameAsync();
        Assert.Equal(PipeFrameType.EgressResponseStart, responseStart.Type);
        var responseEnd = await peer.ReadFrameAsync();
        Assert.Equal(PipeFrameType.EgressResponseEnd, responseEnd.Type);
        var quotaReleased = false;
        for (var attempt = 0; attempt < 50 && !quotaReleased; attempt++)
        {
            quotaReleased = broker.WritePumpStreamQuotaCount <= 1;
            if (!quotaReleased)
            {
                await Task.Delay(20);
            }
        }

        Assert.True(quotaReleased, $"Unexpected retained quota entries: {broker.WritePumpStreamQuotaCount}");

        await peer.WriteFrameAsync(PipeFrameType.EgressRequestStart, 89, EgressStartPayload(bodyMode: "none"));
        await broker.ReadLoopCompletion.WaitAsync(TestTimeout);
        Assert.Equal(OpenCodePipeBrokerState.Faulted, broker.State);
    }

    [Fact]
    public async Task CanceledApiTombstonesAreBounded()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        var options = new OpenCodePipeBrokerOptions { MaxCanceledApiStreams = 3 };
        await using var broker = await StartBrokerAsync(duplex, peer, options: options);

        for (var index = 0; index < 8; index++)
        {
            var stream = await broker.StartApiRequestAsync(ApiRequest(path: "/api/session")).AsTask();
            _ = await peer.ReadFrameAsync();
            stream.Cancel();
            _ = await peer.ReadFrameAsync();
        }

        Assert.True(broker.CanceledApiStreamCount <= 3, $"Canceled API tombstones were not bounded: {broker.CanceledApiStreamCount}");
    }


    [Fact]
    public async Task ShutdownBeforeStartIsTerminalAndCannotBeReversed()
    {
        using var duplex = new TestDuplex();
        await using var broker = CreateBroker(duplex, DenyEgressPolicy.Instance, new ControlledHttpMessageHandler());

        await broker.ShutdownAsync().WaitAsync(TestTimeout);

        Assert.Equal(OpenCodePipeBrokerState.Shutdown, broker.State);
        await Assert.ThrowsAsync<InvalidOperationException>(async () => await broker.StartAsync());
        Assert.Equal(OpenCodePipeBrokerState.Shutdown, broker.State);
    }

    [Fact]
    public async Task IngressFrameRateIncludesNoopCancelFrames()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        var options = new OpenCodePipeBrokerOptions
        {
            MaxIngressFramesPerWindow = 2,
            IngressAccountingWindow = TimeSpan.FromMinutes(1),
        };
        await using var broker = await StartBrokerAsync(duplex, peer, options: options);

        await peer.WriteFrameAsync(PipeFrameType.EgressCancel, 999, ReadOnlyMemory<byte>.Empty);
        await peer.WriteFrameAsync(PipeFrameType.EgressCancel, 999, ReadOnlyMemory<byte>.Empty);

        await broker.ReadLoopCompletion.WaitAsync(TestTimeout);
        Assert.Equal(OpenCodePipeBrokerState.Faulted, broker.State);
        Assert.Contains("ingress frame", broker.Fault?.Message ?? broker.Fault?.ToString() ?? string.Empty, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task EgressRequestDeadlineCanEndAnActivelyStreamingResponse()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        var policy = new StaticEgressPolicy(OpenCodeEgressDecision.Allow(Permit()));
        var handler = new ControlledHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StreamContent(new PacedResponseStream()),
        });
        await using var broker = await StartBrokerAsync(duplex, peer, policy, handler);
        const uint streamId = 78;
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestStart, streamId, EgressStartPayload("none", timeoutMilliseconds: 1000));
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestEnd, streamId, ReadOnlyMemory<byte>.Empty);

        Assert.Equal(PipeFrameType.EgressResponseStart, (await peer.ReadFrameAsync()).Type);
        var received = 0;
        while (true)
        {
            var frame = await peer.ReadFrameAsync();
            Assert.Equal(streamId, frame.StreamId);
            if (frame.Type == PipeFrameType.EgressResponseData)
            {
                received += frame.Payload.Length;
                continue;
            }

            Assert.Equal(PipeFrameType.EgressError, frame.Type);
            using var error = JsonDocument.Parse(frame.Payload);
            Assert.Equal("timeout", error.RootElement.GetProperty("code").GetString());
            break;
        }

        Assert.InRange(received, 1, PacedResponseStream.BodyLength - 1);
        Assert.Equal(OpenCodePipeBrokerState.Running, broker.State);
    }

    [Fact]
    public async Task EgressMaximumLlmRequestedTimeoutIsAccepted()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        var policy = new StaticEgressPolicy(OpenCodeEgressDecision.Allow(Permit()));
        var handler = new ControlledHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("ok"),
        });
        await using var broker = await StartBrokerAsync(duplex, peer, policy, handler);
        const uint streamId = 79;

        await peer.WriteFrameAsync(PipeFrameType.EgressRequestStart, streamId, EgressStartPayload("none", timeoutMilliseconds: 15 * 60 * 1000));
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestEnd, streamId, ReadOnlyMemory<byte>.Empty);

        var sawResponseStart = false;
        var sawResponseEnd = false;
        for (var index = 0; index < 4 && !sawResponseEnd; index++)
        {
            var frame = await peer.ReadFrameAsync();
            Assert.Equal(streamId, frame.StreamId);
            Assert.NotEqual(PipeFrameType.EgressError, frame.Type);
            sawResponseStart |= frame.Type == PipeFrameType.EgressResponseStart;
            sawResponseEnd |= frame.Type == PipeFrameType.EgressResponseEnd;
        }

        Assert.True(sawResponseStart);
        Assert.True(sawResponseEnd);
        Assert.Equal(1, handler.Calls);
    }

    [Fact]
    public async Task EgressRequestedTimeoutAboveLlmBoundIsRejectedBeforeExecution()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        var policy = new StaticEgressPolicy(OpenCodeEgressDecision.Allow(Permit()));
        var handler = new ControlledHttpMessageHandler();
        await using var broker = await StartBrokerAsync(duplex, peer, policy, handler);
        const uint streamId = 81;

        await peer.WriteFrameAsync(PipeFrameType.EgressRequestStart, streamId, EgressStartPayload("none", timeoutMilliseconds: 15 * 60 * 1000 + 1));
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestEnd, streamId, ReadOnlyMemory<byte>.Empty);

        var error = await peer.ReadFrameAsync();
        Assert.Equal(PipeFrameType.EgressError, error.Type);
        Assert.Equal(streamId, error.StreamId);
        using var document = JsonDocument.Parse(error.Payload);
        Assert.Equal("invalid-timeout", document.RootElement.GetProperty("code").GetString());
        Assert.Equal(0, handler.Calls);
    }

    private sealed class PacedResponseStream() : MemoryStream(new byte[BodyLength])
    {
        public const int BodyLength = 24;

        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            await Task.Delay(100, cancellationToken);
            return await base.ReadAsync(buffer[..1], cancellationToken);
        }
    }

    [Fact]
    public async Task EgressLifetimeExpiresBeforeEndAndReleasesResources()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        var policy = new StaticEgressPolicy(OpenCodeEgressDecision.Allow(Permit()));
        var handler = new ControlledHttpMessageHandler();
        await using var broker = await StartBrokerAsync(duplex, peer, policy, handler);

        await peer.WriteFrameAsync(PipeFrameType.EgressRequestStart, 77, EgressStartPayload(bodyMode: "buffered", timeoutMilliseconds: 30));
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestData, 77, "never-ended"u8.ToArray());

        var error = await peer.ReadFrameAsync();
        Assert.Equal(PipeFrameType.EgressError, error.Type);
        Assert.Equal(77u, error.StreamId);
        using (var document = JsonDocument.Parse(error.Payload))
        {
            Assert.Equal("timeout", document.RootElement.GetProperty("code").GetString());
        }

        var quotaReleased = false;
        for (var attempt = 0; attempt < 50 && !quotaReleased; attempt++)
        {
            quotaReleased = broker.WritePumpStreamQuotaCount <= 1;
            if (!quotaReleased)
            {
                await Task.Delay(20);
            }
        }

        Assert.True(quotaReleased, $"Unexpected retained quota entries: {broker.WritePumpStreamQuotaCount}");
        Assert.Equal(0, handler.Calls);

        // A timeout/error can race the peer's final upload frame. The broker must drain that
        // logical end instead of killing the whole runtime as an unknown-stream violation.
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestEnd, 77, ReadOnlyMemory<byte>.Empty);
        await Task.Delay(50);
        Assert.Equal(OpenCodePipeBrokerState.Running, broker.State);
    }

    [Fact]
    public async Task MalformedJsonInputFaultsSessionAndTerminatesPeer()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        var terminations = 0;
        await using var broker = await StartBrokerAsync(duplex, peer, peerTerminator: () => terminations++);

        await peer.WriteFrameAsync(PipeFrameType.EgressRequestStart, 80, "{"u8.ToArray());

        await broker.ReadLoopCompletion.WaitAsync(TestTimeout);
        Assert.Equal(OpenCodePipeBrokerState.Faulted, broker.State);
        Assert.Equal(1, terminations);
        Assert.IsType<OpenCodePipeBrokerException>(broker.Fault);
    }

    [Fact]
    public async Task TruncatedInputFaultsSessionAndTerminatesPeer()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        var terminations = 0;
        await using var broker = await StartBrokerAsync(duplex, peer, peerTerminator: () => terminations++);
        var truncated = new byte[7];
        BinaryPrimitives.WriteUInt32LittleEndian(truncated.AsSpan(0, 4), 12);
        truncated[4] = (byte)PipeFrameType.ResponseData;

        await peer.WriteRawOutputAsync(truncated);
        peer.CompleteShimOutput();

        await broker.ReadLoopCompletion.WaitAsync(TestTimeout);
        Assert.Equal(OpenCodePipeBrokerState.Faulted, broker.State);
        Assert.Equal(1, terminations);
    }

    [Fact]
    public async Task ApiCancelCannotCancelAnAcceptedSharedPhysicalWrite()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        var gatedWrite = new GatedWriteStream(duplex.BrokerOutput);
        await using var broker = await StartBrokerAsync(duplex, peer, brokerOutputOverride: gatedWrite);
        gatedWrite.Arm();

        var stream = await broker.StartApiRequestAsync(ApiRequest(body: "{}"u8.ToArray())).AsTask();
        await gatedWrite.WriteStarted.Task.WaitAsync(TestTimeout);
        stream.Cancel();
        gatedWrite.Release();

        var request = await peer.ReadFrameAsync();
        var cancel = await peer.ReadFrameAsync();
        Assert.Equal(PipeFrameType.Request, request.Type);
        Assert.Equal(stream.StreamId, request.StreamId);
        using (var requestJson = JsonDocument.Parse(request.Payload))
        {
            Assert.Equal(Convert.ToBase64String("{}"u8.ToArray()), requestJson.RootElement.GetProperty("bodyBase64").GetString());
        }

        Assert.Equal(PipeFrameType.Cancel, cancel.Type);
        Assert.Equal(stream.StreamId, cancel.StreamId);
        Assert.Equal(OpenCodePipeBrokerState.Running, broker.State);
    }

    [Fact]
    public async Task ShutdownWritesOneShutdownFrameCancelsActiveStreamsAndIsIdempotent()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        await using var broker = await StartBrokerAsync(duplex, peer);
        var stream = await broker.StartApiRequestAsync(ApiRequest()).AsTask();
        _ = await peer.ReadFrameAsync();

        var firstShutdown = broker.ShutdownAsync();
        var secondShutdown = broker.ShutdownAsync();
        await Task.WhenAll(firstShutdown, secondShutdown).WaitAsync(TestTimeout);
        await broker.ShutdownAsync().WaitAsync(TestTimeout);

        var shutdown = await peer.ReadFrameAsync();
        Assert.Equal(PipeFrameType.Shutdown, shutdown.Type);
        Assert.Equal(0u, shutdown.StreamId);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(async () => await stream.Completion.WaitAsync(TestTimeout));
        Assert.Equal(OpenCodePipeBrokerState.Shutdown, broker.State);
        await Assert.ThrowsAsync<InvalidOperationException>(async () => await broker.StartApiRequestAsync(ApiRequest()).AsTask());
    }

    [Fact]
    public async Task ShutdownWriteTimeoutFaultsSessionCompletionAndDoesNotRetryTheFrame()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        var gatedWrite = new GatedWriteStream(duplex.BrokerOutput);
        var options = new OpenCodePipeBrokerOptions { ControlWriteTimeout = TimeSpan.FromMilliseconds(50) };
        await using var broker = await StartBrokerAsync(
            duplex,
            peer,
            options: options,
            brokerOutputOverride: gatedWrite);
        gatedWrite.Arm();

        var shutdownTask = broker.ShutdownAsync();
        await gatedWrite.WriteStarted.Task.WaitAsync(TestTimeout);
        var failure = await Assert.ThrowsAsync<OpenCodePipeBrokerException>(async () => await shutdownTask.WaitAsync(TestTimeout));

        Assert.Equal("write-failed", failure.Code);
        Assert.Equal(OpenCodePipeBrokerState.Faulted, broker.State);
        Assert.Same(failure, broker.Fault);
        await Assert.ThrowsAsync<OpenCodePipeBrokerException>(async () => await broker.SessionCompletion.WaitAsync(TestTimeout));
        gatedWrite.Release();
        await broker.ShutdownAsync().WaitAsync(TestTimeout);
    }

    [Fact]
    public async Task DisposeAsyncIsIdempotent()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        var broker = await StartBrokerAsync(duplex, peer);

        await broker.DisposeAsync().AsTask().WaitAsync(TestTimeout);
        await broker.DisposeAsync().AsTask().WaitAsync(TestTimeout);

        Assert.Equal(OpenCodePipeBrokerState.Disposed, broker.State);
    }

    [Fact]
    public async Task PromptImageFileRequiresBrokeredUploadProvenance()
    {
        var workspace = Path.Combine(Path.GetTempPath(), "hub-broker-provenance-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(Path.Combine(workspace, "input"));
        try
        {
            using var duplex = new TestDuplex();
            var peer = new FakeShimPeer(duplex);
            var options = new OpenCodePipeBrokerOptions { IsolatedWorkingDirectory = workspace };
            await using var broker = await StartBrokerAsync(duplex, peer, options: options);
            var id = "0123456789abcdef0123456789abcdef";
            var bytes = Enumerable.Range(0, 96).Select(static value => (byte)value).ToArray();
            var file = Path.Combine(workspace, "input", id + ".png");
            await File.WriteAllBytesAsync(file, bytes);
            var uri = new Uri(file).AbsoluteUri;
            var body = JsonSerializer.SerializeToUtf8Bytes(new
            {
                id = "msg_abc123",
                text = "inspect image",
                files = new[] { new { uri, name = id + ".png" } },
            });
            var promptPath = "/api/session/ses_0123456789abcdefABCDEF0123/prompt";

            await Assert.ThrowsAsync<ArgumentException>(async () =>
                await broker.StartApiRequestAsync(ApiRequest(path: promptPath, body: body)).AsTask());

            var upload = await broker.StartApiRequestAsync(new OpenCodeApiRequestMetadata(
                "POST",
                "/api/hub-documents/upload?id=" + id + "&ext=png&last=1",
                [],
                bytes)).AsTask();
            var uploadFrame = await peer.ReadFrameAsync();
            Assert.Equal(PipeFrameType.Request, uploadFrame.Type);
            await peer.WriteFrameAsync(PipeFrameType.ResponseStart, upload.StreamId, ApiResponseStartPayload(200));
            await peer.WriteFrameAsync(PipeFrameType.ResponseData, upload.StreamId, Encoding.UTF8.GetBytes("{\"path\":\"input/" + id + ".png\"}"));
            await peer.WriteFrameAsync(PipeFrameType.ResponseEnd, upload.StreamId, ReadOnlyMemory<byte>.Empty);

            var prompt = await broker.StartApiRequestAsync(ApiRequest(path: promptPath, body: body)).AsTask();
            var promptFrame = await peer.ReadFrameAsync();
            Assert.Equal(PipeFrameType.Request, promptFrame.Type);
            Assert.Equal(prompt.StreamId, promptFrame.StreamId);
            using var promptFrameJson = JsonDocument.Parse(promptFrame.Payload);
            var normalizedBody = Convert.FromBase64String(promptFrameJson.RootElement.GetProperty("bodyBase64").GetString()!);
            using var normalizedJson = JsonDocument.Parse(normalizedBody);
            var normalizedFile = normalizedJson.RootElement.GetProperty("files")[0];
            Assert.Equal("image/png", normalizedFile.GetProperty("mime").GetString());
            Assert.Equal(uri, normalizedFile.GetProperty("uri").GetString());
        }
        finally
        {
            try { Directory.Delete(workspace, recursive: true); } catch (IOException) { }
        }
    }

    private static OpenCodePipeBroker CreateBroker(
        TestDuplex duplex,
        IOpenCodeEgressPolicy policy,
        HttpMessageHandler handler,
        Action? peerTerminator = null,
        OpenCodePipeBrokerOptions? options = null,
        Stream? brokerOutputOverride = null)
    {
        return new OpenCodePipeBroker(
            duplex.BrokerInput,
            brokerOutputOverride ?? duplex.BrokerOutput,
            policy,
            handler,
            peerTerminator,
            options ?? new OpenCodePipeBrokerOptions
            {
                InitEnvironmentAllowlist = ["SYSTEMROOT", "TEMP"],
                IsolatedWorkingDirectory = @"C:\workspace\project",
            },
            leaveOpen: true);
    }

    private static async Task<OpenCodePipeBroker> StartBrokerAsync(
        TestDuplex duplex,
        FakeShimPeer peer,
        IOpenCodeEgressPolicy? policy = null,
        ControlledHttpMessageHandler? handler = null,
        Action? peerTerminator = null,
        OpenCodePipeBrokerOptions? options = null,
        Stream? brokerOutputOverride = null)
    {
        var broker = CreateBroker(
            duplex,
            policy ?? DenyEgressPolicy.Instance,
            handler ?? new ControlledHttpMessageHandler(),
            peerTerminator,
            options,
            brokerOutputOverride);
        var startTask = broker.StartAsync();
        var init = await peer.ReadFrameAsync();
        Assert.Equal(PipeFrameType.Init, init.Type);
        await peer.WriteFrameAsync(PipeFrameType.Ready, 0, ReadyPayload());
        await startTask.WaitAsync(TestTimeout);
        return broker;
    }

    [Fact]
    public async Task EgressEmptyAndSmallFragmentsReassembleByteExact()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        var policy = new StaticEgressPolicy(OpenCodeEgressDecision.Allow(Permit()));
        var handler = new ControlledHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.NoContent));
        await using var broker = await StartBrokerAsync(duplex, peer, policy, handler);

        await peer.WriteFrameAsync(PipeFrameType.EgressRequestStart, 45, EgressStartPayload(bodyMode: "buffered"));
        var chunks = new[] { "alpha-", "", "beta-", "", "", "gamma" };
        foreach (var chunk in chunks)
        {
            await peer.WriteFrameAsync(PipeFrameType.EgressRequestData, 45, Encoding.UTF8.GetBytes(chunk));
        }

        await peer.WriteFrameAsync(PipeFrameType.EgressRequestEnd, 45, ReadOnlyMemory<byte>.Empty);
        var responseStart = await peer.ReadFrameAsync();
        Assert.Equal(PipeFrameType.EgressResponseStart, responseStart.Type);
        var responseEnd = await peer.ReadFrameAsync();
        Assert.Equal(PipeFrameType.EgressResponseEnd, responseEnd.Type);
        Assert.Equal("alpha-beta-gamma", handler.RequestBody);
        Assert.Equal(16, handler.RequestBodyLength);
    }

    [Fact]
    public async Task EgressLargeFragmentReassemblesToExactLength()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        var policy = new StaticEgressPolicy(OpenCodeEgressDecision.Allow(Permit()));
        var handler = new ControlledHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.NoContent));
        await using var broker = await StartBrokerAsync(duplex, peer, policy, handler);

        var large = new byte[48 * 1024];
        for (var index = 0; index < large.Length; index++)
        {
            large[index] = (byte)(index % 251);
        }

        await peer.WriteFrameAsync(PipeFrameType.EgressRequestStart, 45, EgressStartPayload(bodyMode: "buffered"));
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestData, 45, large);
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestEnd, 45, ReadOnlyMemory<byte>.Empty);
        var responseStart = await peer.ReadFrameAsync();
        Assert.Equal(PipeFrameType.EgressResponseStart, responseStart.Type);
        var responseEnd = await peer.ReadFrameAsync();
        Assert.Equal(PipeFrameType.EgressResponseEnd, responseEnd.Type);
        Assert.Equal(48 * 1024, handler.RequestBodyLength);
    }

    [Fact]
    public async Task EgressParallelStreamsReassembleIndependentBodies()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        var policy = new StaticEgressPolicy(OpenCodeEgressDecision.Allow(Permit()));
        var bodies = new List<string?>();
        var handler = new ControlledHttpMessageHandler(request =>
        {
            lock (bodies)
            {
                bodies.Add(request.Content?.ReadAsStringAsync().GetAwaiter().GetResult());
            }

            return new HttpResponseMessage(HttpStatusCode.NoContent);
        });
        await using var broker = await StartBrokerAsync(duplex, peer, policy, handler);

        await peer.WriteFrameAsync(PipeFrameType.EgressRequestStart, 45, EgressStartPayload(bodyMode: "buffered"));
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestStart, 46, EgressStartPayload(bodyMode: "buffered"));
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestData, 45, "first-1-"u8.ToArray());
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestData, 46, "second-1-"u8.ToArray());
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestData, 45, "first-2"u8.ToArray());
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestData, 46, "second-2"u8.ToArray());
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestEnd, 45, ReadOnlyMemory<byte>.Empty);
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestEnd, 46, ReadOnlyMemory<byte>.Empty);

        var started = new HashSet<uint>();
        var ended = new HashSet<uint>();
        while (ended.Count < 2)
        {
            var frame = await peer.ReadFrameAsync();
            if (frame.Type == PipeFrameType.EgressResponseStart)
            {
                started.Add(frame.StreamId);
            }
            else if (frame.Type == PipeFrameType.EgressResponseEnd)
            {
                ended.Add(frame.StreamId);
            }
            else
            {
                Assert.Fail($"Unexpected frame type {frame.Type} on stream {frame.StreamId}.");
            }
        }

        Assert.Equal([45u, 46u], started.OrderBy(id => id).ToArray());
        Assert.Equal([45u, 46u], ended.OrderBy(id => id).ToArray());
        Assert.Equal(2, handler.Calls);
        lock (bodies)
        {
            Assert.Contains("first-1-first-2", bodies);
            Assert.Contains("second-1-second-2", bodies);
        }
    }

    [Fact]
    public async Task EgressAggregateLimitAccountsAssemblyReservationAcrossParallelStreams()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        var policy = new StaticEgressPolicy(OpenCodeEgressDecision.Allow(Permit()));
        var handler = new ControlledHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.NoContent));
        var options = new OpenCodePipeBrokerOptions { MaxTotalEgressBufferedBodyBytes = 8192 };
        await using var broker = await StartBrokerAsync(duplex, peer, policy, handler, options: options);

        var chunk = new byte[2000];
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestStart, 45, EgressStartPayload(bodyMode: "buffered"));
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestData, 45, chunk);
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestStart, 46, EgressStartPayload(bodyMode: "buffered"));
        await peer.WriteFrameAsync(PipeFrameType.EgressRequestData, 46, chunk);

        // Each 2000-byte segment reserves 2 * 2000 + 128 = 4128 bytes; two open streams would
        // reach 8256 against the 8192 aggregate cap, so the second stream must be rejected while
        // the first one still completes.
        var error = await peer.ReadFrameAsync();
        Assert.Equal(PipeFrameType.EgressError, error.Type);
        Assert.Equal(46u, error.StreamId);
        Assert.Contains("aggregate-body-limit", Encoding.UTF8.GetString(error.Payload.Span));

        await peer.WriteFrameAsync(PipeFrameType.EgressRequestEnd, 45, ReadOnlyMemory<byte>.Empty);
        var responseStart = await peer.ReadFrameAsync();
        Assert.Equal(PipeFrameType.EgressResponseStart, responseStart.Type);
        Assert.Equal(45u, responseStart.StreamId);
        var responseEnd = await peer.ReadFrameAsync();
        Assert.Equal(PipeFrameType.EgressResponseEnd, responseEnd.Type);
        Assert.Equal(1, handler.Calls);
        Assert.Equal(OpenCodePipeBrokerState.Running, broker.State);
    }

    [Fact]
    public async Task EgressQuotaIsReleasedAfterCompletionAndReadmitsSameSizeStream()
    {
        using var duplex = new TestDuplex();
        var peer = new FakeShimPeer(duplex);
        var policy = new StaticEgressPolicy(OpenCodeEgressDecision.Allow(Permit()));
        var handler = new ControlledHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.NoContent));
        var options = new OpenCodePipeBrokerOptions { MaxTotalEgressBufferedBodyBytes = 8192 };
        await using var broker = await StartBrokerAsync(duplex, peer, policy, handler);

        var chunk = new byte[2000];
        for (uint streamId = 45; streamId <= 46; streamId++)
        {
            await peer.WriteFrameAsync(PipeFrameType.EgressRequestStart, streamId, EgressStartPayload(bodyMode: "buffered"));
            await peer.WriteFrameAsync(PipeFrameType.EgressRequestData, streamId, chunk);
            await peer.WriteFrameAsync(PipeFrameType.EgressRequestEnd, streamId, ReadOnlyMemory<byte>.Empty);
            var responseStart = await peer.ReadFrameAsync();
            Assert.Equal(PipeFrameType.EgressResponseStart, responseStart.Type);
            Assert.Equal(streamId, responseStart.StreamId);
            var responseEnd = await peer.ReadFrameAsync();
            Assert.Equal(PipeFrameType.EgressResponseEnd, responseEnd.Type);
            // The aggregate quota is released in the execution task finally block, which races
            // the response frame flush; give it a bounded moment before re-admission.
            await Task.Delay(250);
        }

        // Under the 8192 aggregate cap a second concurrent stream would have been rejected, so two
        // sequential admissions of the same 4128-byte reservation prove the quota was fully released.
        Assert.Equal(2, handler.Calls);
        Assert.Equal(OpenCodePipeBrokerState.Running, broker.State);
    }

    private static byte[] ReadyPayload()
    {
        return "{\"version\":2}"u8.ToArray();
    }

    private static OpenCodeApiRequestMetadata ApiRequest(string path = "/api/session", byte[]? body = null)
    {
        return new OpenCodeApiRequestMetadata(
            "POST",
            path,
            [new KeyValuePair<string, string>("content-type", "application/json")],
            body);
    }

    private static byte[] ApiResponseStartPayload(int status, string contentType = "application/json")
    {
        return JsonSerializer.SerializeToUtf8Bytes(new
        {
            status,
            statusText = "OK",
            headers = new Dictionary<string, string> { ["content-type"] = contentType },
        });
    }

    private static byte[] ErrorPayload(string code, string message)
    {
        return JsonSerializer.SerializeToUtf8Bytes(new { code, message });
    }

    private static byte[] EgressStartPayload(string bodyMode, string url = "https://llm.example.test/v1/chat/completions", int timeoutMilliseconds = 30000)
    {
        return JsonSerializer.SerializeToUtf8Bytes(new
        {
            method = "POST",
            url,
            redirect = "never",
            timeout = timeoutMilliseconds,
            headers = new[] { new[] { "content-type", "application/json" } },
            bodyMode,
        });
    }

    private static OpenCodeEgressPermit Permit()
    {
        return new OpenCodeEgressPermit
        {
            MaxRequestBodyBytes = 1024 * 1024,
            MaxResponseBodyBytes = 1024 * 1024,
            TotalTimeout = TimeSpan.FromMinutes(1),
            InjectedHeaders = new Dictionary<string, string>(),
            AllowedRequestHeaders = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "content-type" },
            NetworkScope = OpenCodeEgressNetworkScope.PublicInternetOnly,
        };
    }

    private static async Task<byte[]> ReadChunkAsync(OpenCodeApiStream stream)
    {
        return await stream.Body.ReadAsync().AsTask().WaitAsync(TestTimeout);
    }

    private sealed class DenyEgressPolicy : IOpenCodeEgressPolicy
    {
        public static DenyEgressPolicy Instance { get; } = new();

        public ValueTask<OpenCodeEgressDecision> EvaluateAsync(OpenCodeEgressRequestMetadata request, CancellationToken cancellationToken = default)
        {
            return ValueTask.FromResult(OpenCodeEgressDecision.Deny("denied"));
        }
    }

    private sealed class StaticEgressPolicy : IOpenCodeEgressPolicy
    {
        private readonly OpenCodeEgressDecision _decision;

        public StaticEgressPolicy(OpenCodeEgressDecision decision)
        {
            _decision = decision;
        }

        public int Calls { get; private set; }

        public ValueTask<OpenCodeEgressDecision> EvaluateAsync(OpenCodeEgressRequestMetadata request, CancellationToken cancellationToken = default)
        {
            Calls++;
            return ValueTask.FromResult(_decision);
        }
    }

    private sealed class DelegateEgressPolicy : IOpenCodeEgressPolicy
    {
        private readonly Func<OpenCodeEgressRequestMetadata, OpenCodeEgressDecision> _decide;

        public DelegateEgressPolicy(Func<OpenCodeEgressRequestMetadata, OpenCodeEgressDecision> decide)
        {
            _decide = decide;
        }

        public ValueTask<OpenCodeEgressDecision> EvaluateAsync(OpenCodeEgressRequestMetadata request, CancellationToken cancellationToken = default)
        {
            return ValueTask.FromResult(_decide(request));
        }
    }

    private sealed class ControlledHttpMessageHandler : HttpMessageHandler, IOpenCodeControlledEgressTransport
    {
        private readonly Func<HttpRequestMessage, HttpResponseMessage>? _response;
        private int _calls;

        public ControlledHttpMessageHandler(Func<HttpRequestMessage, HttpResponseMessage>? response = null)
        {
            _response = response;
        }

        public int Calls => Volatile.Read(ref _calls);
        public string? Method { get; private set; }
        public string? Url { get; private set; }
        public string? RequestBody { get; private set; }
        public int? RequestBodyLength { get; private set; }
        public TaskCompletionSource Started { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource Canceled { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private HttpRequestMessage? Request { get; set; }

        public IEnumerable<string> HeaderValues(string name)
        {
            if (Request is not null && Request.Headers.TryGetValues(name, out var values))
            {
                return values;
            }

            if (Request?.Content is not null && Request.Content.Headers.TryGetValues(name, out var contentValues))
            {
                return contentValues;
            }

            return [];
        }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Interlocked.Increment(ref _calls);
            Request = request;
            Method = request.Method.Method;
            Url = request.RequestUri?.ToString();
            if (request.Content is null)
            {
                RequestBody = null;
                RequestBodyLength = null;
            }
            else
            {
                var body = await request.Content.ReadAsByteArrayAsync(cancellationToken);
                RequestBodyLength = body.Length;
                RequestBody = body.Length <= 1024 ? Encoding.UTF8.GetString(body) : null;
            }
            Started.TrySetResult();
            if (_response is not null)
            {
                return _response(request);
            }

            try
            {
                await Task.Delay(Timeout.InfiniteTimeSpan, cancellationToken);
                throw new InvalidOperationException("The infinite test delay completed unexpectedly.");
            }
            catch (OperationCanceledException)
            {
                Canceled.TrySetResult();
                throw;
            }
        }
    }

    private sealed class GatedWriteStream : Stream
    {
        private readonly Stream _inner;
        private int _armed;
        private int _blocked;

        public GatedWriteStream(Stream inner)
        {
            _inner = inner;
        }

        public TaskCompletionSource WriteStarted { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private TaskCompletionSource ReleaseWrite { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public override bool CanRead => false;
        public override bool CanSeek => false;
        public override bool CanWrite => true;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }

        public void Arm()
        {
            Volatile.Write(ref _armed, 1);
        }

        public void Release()
        {
            ReleaseWrite.TrySetResult();
        }

        public override void Flush()
        {
        }

        public override Task FlushAsync(CancellationToken cancellationToken)
        {
            return Task.CompletedTask;
        }

        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

        public override async ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default)
        {
            if (Volatile.Read(ref _armed) == 1 && Interlocked.Exchange(ref _blocked, 1) == 0)
            {
                WriteStarted.TrySetResult();
                await ReleaseWrite.Task.WaitAsync(cancellationToken);
            }

            await _inner.WriteAsync(buffer, cancellationToken);
        }
    }

    private sealed class FakeShimPeer
    {
        private readonly TestDuplex _duplex;
        private readonly PipeFrameReader _reader;
        private readonly PipeFrameWriter _writer;

        public FakeShimPeer(TestDuplex duplex)
        {
            _duplex = duplex;
            _reader = new PipeFrameReader(duplex.ShimInput);
            _writer = new PipeFrameWriter(duplex.ShimOutput);
        }

        public async Task<PipeFrame> ReadFrameAsync()
        {
            var frame = await _reader.ReadAsync().AsTask().WaitAsync(TestTimeout);
            Assert.NotNull(frame);
            return frame.Value;
        }

        public async Task WriteFrameAsync(PipeFrameType type, uint streamId, ReadOnlyMemory<byte> payload)
        {
            await _writer.WriteAsync(new PipeFrame(type, streamId, payload)).AsTask().WaitAsync(TestTimeout);
        }

        public async Task WriteRawOutputAsync(byte[] bytes)
        {
            await _duplex.ShimOutput.WriteAsync(bytes).AsTask().WaitAsync(TestTimeout);
        }

        public void CompleteShimOutput()
        {
            _duplex.CompleteShimOutput();
        }
    }

    private sealed class TestDuplex : IDisposable
    {
        private readonly MemoryPipe _brokerToShim = new();
        private readonly MemoryPipe _shimToBroker = new();

        public TestDuplex()
        {
            BrokerInput = new MemoryPipeStream(_shimToBroker, canRead: true, canWrite: false);
            BrokerOutput = new MemoryPipeStream(_brokerToShim, canRead: false, canWrite: true);
            ShimInput = new MemoryPipeStream(_brokerToShim, canRead: true, canWrite: false);
            ShimOutput = new MemoryPipeStream(_shimToBroker, canRead: false, canWrite: true);
        }

        public Stream BrokerInput { get; }
        public Stream BrokerOutput { get; }
        public Stream ShimInput { get; }
        public Stream ShimOutput { get; }

        public void CompleteShimOutput()
        {
            _shimToBroker.CompleteWriting();
        }

        public void Dispose()
        {
            _brokerToShim.CompleteWriting();
            _shimToBroker.CompleteWriting();
        }
    }

    private sealed class MemoryPipeStream : Stream
    {
        private readonly MemoryPipe _pipe;
        private readonly bool _canRead;
        private readonly bool _canWrite;

        public MemoryPipeStream(MemoryPipe pipe, bool canRead, bool canWrite)
        {
            _pipe = pipe;
            _canRead = canRead;
            _canWrite = canWrite;
        }

        public override bool CanRead => _canRead;
        public override bool CanSeek => false;
        public override bool CanWrite => _canWrite;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override Task FlushAsync(CancellationToken cancellationToken) => Task.CompletedTask;
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            if (!_canRead)
            {
                throw new NotSupportedException();
            }

            return _pipe.ReadAsync(buffer, cancellationToken);
        }

        public override ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default)
        {
            if (!_canWrite)
            {
                throw new NotSupportedException();
            }

            cancellationToken.ThrowIfCancellationRequested();
            _pipe.Write(buffer);
            return ValueTask.CompletedTask;
        }
    }

    private sealed class MemoryPipe
    {
        private readonly object _sync = new();
        private readonly Queue<byte[]> _chunks = new();
        private TaskCompletionSource _available = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private byte[]? _current;
        private int _currentOffset;
        private bool _writerCompleted;

        public void Write(ReadOnlyMemory<byte> buffer)
        {
            if (buffer.IsEmpty)
            {
                return;
            }

            TaskCompletionSource pulse;
            lock (_sync)
            {
                if (_writerCompleted)
                {
                    throw new IOException("The test memory pipe is complete.");
                }

                _chunks.Enqueue(buffer.ToArray());
                pulse = _available;
                _available = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            }

            pulse.TrySetResult();
        }

        public void CompleteWriting()
        {
            TaskCompletionSource pulse;
            lock (_sync)
            {
                if (_writerCompleted)
                {
                    return;
                }

                _writerCompleted = true;
                pulse = _available;
                _available = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            }

            pulse.TrySetResult();
        }

        public async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken)
        {
            for (;;)
            {
                Task? wait = null;
                lock (_sync)
                {
                    if (_current is null && _chunks.Count > 0)
                    {
                        _current = _chunks.Dequeue();
                        _currentOffset = 0;
                    }

                    if (_current is not null)
                    {
                        var count = Math.Min(buffer.Length, _current.Length - _currentOffset);
                        _current.AsSpan(_currentOffset, count).CopyTo(buffer.Span);
                        _currentOffset += count;
                        if (_currentOffset == _current.Length)
                        {
                            _current = null;
                            _currentOffset = 0;
                        }

                        return count;
                    }

                    if (_writerCompleted)
                    {
                        return 0;
                    }

                    wait = _available.Task;
                }

                await wait.WaitAsync(cancellationToken).ConfigureAwait(false);
            }
        }
    }
}
