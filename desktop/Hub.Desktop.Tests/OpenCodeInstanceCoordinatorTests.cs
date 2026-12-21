using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text.Json;
using System.Threading.Channels;
using Hub.AgentIsolation;
using Hub.Desktop.Interop;
using Hub.Desktop.OpenCode;
using Xunit;

namespace Hub.Desktop.Tests;

public sealed class OpenCodeInstanceCoordinatorTests
{
    private const string WorkingDirectory = @"C:\Users\Test\AppData\Local\Packages\HubIT.OC1.test\workspace\project";
    private static readonly string InstanceA = new string('a', 32);
    private static readonly string InstanceB = new string('b', 32);

    [Theory]
    [InlineData("agent", "cancel")]
    [InlineData("ocr", "revoke")]
    [InlineData("agent", "close")]
    [InlineData("ocr", "reset")]
    [InlineData("agent", "open")]
    [InlineData("ocr", "dispose")]
    public async Task EndingInstallationCancelsWorkWithoutWaitingOrDeliveringStaleEvents(string component, string end)
    {
        var posts = new ConcurrentQueue<string>();
        Func<bool>? current = null;
        using var coordinator = new OpenCodeInstanceCoordinator(new FakeBrokerHost(), new(), (json, probe) =>
        {
            posts.Enqueue(json);
            if (json.Contains("opencode.packageProgress", StringComparison.Ordinal)) current = probe;
        });
        var download = new ControlledInstall();
        var install = coordinator.InstallAgentAsync(download.RunAsync, component, InstanceA, "install", version: 0);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var token = await download.Started.Task.WaitAsync(timeout.Token);
        Assert.NotNull(current);
        Assert.True(current());
        Assert.False(token.IsCancellationRequested);

        if (end == "dispose")
            coordinator.Dispose();
        else
            await (end switch
            {
                "cancel" => coordinator.DispatchAsync(Cancel(InstanceA, "cancel", "install")),
                "revoke" => coordinator.DispatchAsync(LifecycleEnd(InstanceA, revoke: true)),
                "close" => coordinator.DispatchAsync(Close(InstanceA)),
                "reset" => coordinator.ResetDocumentAsync(),
                "open" => coordinator.DispatchAsync(Open(InstanceA, "replacement")),
                _ => throw new ArgumentOutOfRangeException(nameof(end)),
            }).WaitAsync(timeout.Token);

        Assert.True(token.IsCancellationRequested);
        Assert.False(current());
        Assert.False(install.IsCompleted);
        if (end == "cancel")
            Assert.True(HasPost(posts, "opencode.cancelResult", "cancel", "status", "accepted"));
        if (end == "open")
            Assert.True(HasPost(posts, "opencode.openResult", "replacement", "status", "bound"));

        download.Finish.SetResult();
        await install.WaitAsync(timeout.Token);
        Assert.Single(posts, json =>
        {
            using var message = JsonDocument.Parse(json);
            return message.RootElement.GetProperty("requestId").ValueEquals("install");
        });
    }

    [Fact]
    public async Task CompletedInstallStaysDeliverableOnlyUntilItsFrameIsRevoked()
    {
        var posts = new ConcurrentQueue<string>();
        Func<bool>? ready = null;
        using var coordinator = new OpenCodeInstanceCoordinator(new FakeBrokerHost(), new(), (json, probe) =>
        {
            posts.Enqueue(json);
            if (json.Contains("agent-package-ready", StringComparison.Ordinal)) ready = probe;
        });
        await coordinator.InstallAgentAsync((_, _) => Task.CompletedTask, "ocr", InstanceA, "install", version: 0);
        Assert.True(HasPost(posts, "opencode.error", "install", "code", "agent-package-ready"));
        Assert.NotNull(ready);
        Assert.True(ready());
        await coordinator.DispatchAsync(LifecycleEnd(InstanceA, revoke: true));
        Assert.False(ready());
    }

    [Fact]
    public async Task LateInstallCompletionAndStaleCommandsCannotCancelReplacement()
    {
        var posts = new ConcurrentQueue<string>();
        using var coordinator = CreateCoordinator(new FakeBrokerHost(), posts);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var first = new ControlledInstall();
        var old = coordinator.InstallAgentAsync(first.RunAsync, "agent", InstanceA, "install-a", version: 0);
        var firstToken = await first.Started.Task.WaitAsync(timeout.Token);
        var cancelling = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var release = new ManualResetEventSlim();
        using var registration = firstToken.Register(() =>
        {
            cancelling.SetResult();
            release.Wait(timeout.Token);
        });
        try
        {
            // Even a slow cancellation callback must not hold up the lifecycle queue.
            var revoke = coordinator.DispatchAsync(LifecycleEnd(InstanceA, revoke: true));
            await cancelling.Task.WaitAsync(timeout.Token);
            await revoke.WaitAsync(timeout.Token);
        }
        finally
        {
            release.Set();
        }

        var second = new ControlledInstall();
        var replacement = coordinator.InstallAgentAsync(second.RunAsync, "ocr", InstanceB, "install-b", version: 1);
        var token = await second.Started.Task.WaitAsync(timeout.Token);
        first.Finish.SetCanceled(firstToken);
        await old.WaitAsync(timeout.Token);
        await coordinator.DispatchAsync(Cancel(InstanceA, "foreign", "install-b")).WaitAsync(timeout.Token);
        await coordinator.DispatchAsync(Cancel(InstanceB, "wrong-target", "install-a")).WaitAsync(timeout.Token);
        await coordinator.DispatchAsync(Close(InstanceA)).WaitAsync(timeout.Token);
        Assert.True(HasPost(posts, "opencode.error", "foreign", "code", "stale-instance"));
        Assert.True(HasPost(posts, "opencode.error", "wrong-target", "code", "request-not-found"));
        Assert.False(token.IsCancellationRequested);

        await coordinator.DispatchAsync(Cancel(InstanceB, "cancel-b", "install-b")).WaitAsync(timeout.Token);
        Assert.True(token.IsCancellationRequested);
        second.Finish.SetResult();
        await replacement.WaitAsync(timeout.Token);
    }

    [Fact]
    public async Task CancellingOptionalOcrDoesNotCancelChatOrItsReplacementDownload()
    {
        var host = new FakeBrokerHost();
        var posts = new ConcurrentQueue<string>();
        using var coordinator = CreateCoordinator(host, posts);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(8));
        await coordinator.DispatchAsync(Open(InstanceA));
        var requestId = "ocr_" + InstanceA;
        await coordinator.DispatchAsync(new DesktopInboundMessage(DesktopInboundMessageType.OpenCodeInstallOcr,
            RequestId: requestId, OpenCodeGrant: new(requestId, InstanceA, "hubag1.fake.signature", "2099-01-01T00:00:00Z")));
        Assert.True(HasPost(posts, "opencode.error", requestId, "code", "agent-package-failed"));
        Assert.Equal(1, host.BindCalls);

        await coordinator.DispatchAsync(Api(InstanceA, "stream"));
        var stream = Assert.Single(host.StartedStreams);
        var first = new ControlledInstall();
        var pending = coordinator.InstallAgentAsync(first.RunAsync, "ocr", InstanceA, "ocr-a", 1, inChat: true);
        var token = await first.Started.Task.WaitAsync(timeout.Token);
        await coordinator.DispatchAsync(Cancel(InstanceA, "stop", "ocr-a"));
        Assert.True(token.IsCancellationRequested);
        var next = new ControlledInstall();
        var retry = coordinator.InstallAgentAsync(next.RunAsync, "ocr", InstanceA, "ocr-b", 1, inChat: true);
        var nextToken = await next.Started.Task.WaitAsync(timeout.Token);
        first.Finish.SetResult();
        await pending.WaitAsync(timeout.Token);
        Assert.False(nextToken.IsCancellationRequested);
        Assert.False(HasPost(posts, "opencode.error", "ocr-a", "code", "agent-package-ready"));
        Assert.Equal(0, stream.CancelCount);
        Assert.Equal(0, host.RevokeCalls);
        next.Finish.SetResult();
        await retry.WaitAsync(timeout.Token);
        Assert.True(HasPost(posts, "opencode.error", "ocr-b", "code", "agent-package-ready"));
        await coordinator.DispatchAsync(Api(InstanceA, "after"));
        Assert.Equal(2, host.StartedStreams.Count);
        Assert.Equal(1, host.BindCalls);
        var last = new ControlledInstall();
        var late = coordinator.InstallAgentAsync(last.RunAsync, "ocr", InstanceA, "ocr-c", 1, inChat: true);
        var lastToken = await last.Started.Task.WaitAsync(timeout.Token);
        await coordinator.DispatchAsync(LifecycleEnd(InstanceA, revoke: true));
        Assert.True(lastToken.IsCancellationRequested);
        last.Finish.SetResult();
        await late.WaitAsync(timeout.Token);
        Assert.False(HasPost(posts, "opencode.error", "ocr-c", "code", "agent-package-ready"));
    }

    [Fact]
    public async Task PortalWithoutGrantCannotBindEvenWithAValidWebViewUserShape()
    {
        var host = new FakeBrokerHost();
        var posts = new ConcurrentQueue<string>();
        using var coordinator = new OpenCodeInstanceCoordinator(
            host, new OpenCodeApiPolicyOptions(), (json, _) => posts.Enqueue(json), new Uri("https://hub.example"));

        await coordinator.DispatchAsync(Open(InstanceA));

        Assert.Equal(0, host.BindCalls);
        Assert.True(HasPost(posts, "opencode.error", "open-a", "code", "invalid-assistant-binding"));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task StaleLifecycleEndIsAcknowledgedAsNoopAndDoesNotCloseCurrentRuntime(bool revoke)
    {
        var host = new FakeBrokerHost();
        var posts = new ConcurrentQueue<string>();
        using var coordinator = CreateCoordinator(host, posts);

        await coordinator.DispatchAsync(Open(InstanceA));
        await coordinator.DispatchAsync(Open(InstanceB, requestId: "open-b"));
        await coordinator.DispatchAsync(LifecycleEnd(InstanceA, revoke));

        Assert.Equal(2, host.BindCalls);
        Assert.Equal(0, host.CloseCalls);
        Assert.Equal(0, host.RevokeCalls);
        Assert.True(HasPost(posts, revoke ? "opencode.revokeResult" : "opencode.closeResult", revoke ? "revoke-a" : "close-a", "status", "stale"));
    }

    [Fact]
    public async Task ReplacementOpenOverlappingOldCloseWinsByEnqueueOrder()
    {
        var host = new FakeBrokerHost();
        var posts = new ConcurrentQueue<string>();
        using var coordinator = CreateCoordinator(host, posts);
        await coordinator.DispatchAsync(Open(InstanceA));

        var bindGate = new TaskCompletionSource<OpenCodeBrokerBindResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        host.BindHandler = _ => bindGate.Task;
        var openReplacement = coordinator.DispatchAsync(Open(InstanceB, requestId: "open-b"));
        var staleClose = coordinator.DispatchAsync(Close(InstanceA));

        Assert.False(staleClose.IsCompleted);
        bindGate.SetResult(OpenCodeBrokerBindResult.Success(WorkingDirectory));
        await Task.WhenAll(openReplacement, staleClose).WaitAsync(TimeSpan.FromSeconds(5));

        Assert.Equal(0, host.CloseCalls);
        Assert.True(HasPost(posts, "opencode.closeResult", "close-a", "status", "stale"));
    }

    [Fact]
    public async Task CloseOverlappingReplacementOpenCompletesBeforeTheNewBind()
    {
        var host = new FakeBrokerHost();
        var posts = new ConcurrentQueue<string>();
        using var coordinator = CreateCoordinator(host, posts);
        await coordinator.DispatchAsync(Open(InstanceA));

        var closeGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        host.CloseHandler = () => closeGate.Task;
        var close = coordinator.DispatchAsync(Close(InstanceA));
        var openReplacement = coordinator.DispatchAsync(Open(InstanceB, requestId: "open-b"));

        Assert.False(openReplacement.IsCompleted);
        closeGate.SetResult();
        await Task.WhenAll(close, openReplacement).WaitAsync(TimeSpan.FromSeconds(5));

        Assert.Equal(1, host.CloseCalls);
        Assert.Equal(2, host.BindCalls);
        await coordinator.DispatchAsync(Api(InstanceB, "req-info"));
        Assert.Single(host.StartedStreams);
    }

    [Fact]
    public async Task DocumentResetRevokesOldRuntimeBeforeReplacementOpen()
    {
        var host = new FakeBrokerHost();
        var posts = new ConcurrentQueue<string>();
        using var coordinator = CreateCoordinator(host, posts);
        await coordinator.DispatchAsync(Open(InstanceA));
        await coordinator.DispatchAsync(Api(InstanceA, "req-active"));
        var oldStream = Assert.Single(host.StartedStreams);

        var reset = coordinator.ResetDocumentAsync();
        var staleRequest = coordinator.DispatchAsync(Api(InstanceA, "req-stale"));
        var replacement = coordinator.DispatchAsync(Open(InstanceB, requestId: "open-b"));
        await Task.WhenAll(reset, staleRequest, replacement).WaitAsync(TimeSpan.FromSeconds(5));
        await coordinator.DispatchAsync(Api(InstanceB, "req-new"));

        Assert.Equal(1, host.RevokeCalls);
        Assert.Equal(1, oldStream.CancelCount);
        Assert.Equal(2, host.StartedStreams.Count);
        Assert.True(HasPost(posts, "opencode.error", "req-stale", "code", "stale-instance"));
    }

    [Fact]
    public async Task WrongInstanceApiRequestIsRejectedBeforeBrokerStart()
    {
        var host = new FakeBrokerHost();
        var posts = new ConcurrentQueue<string>();
        using var coordinator = CreateCoordinator(host, posts);
        await coordinator.DispatchAsync(Open(InstanceA));

        await coordinator.DispatchAsync(Api(InstanceB, "req-foreign"));

        Assert.Empty(host.StartedStreams);
        Assert.True(HasPost(posts, "opencode.error", "req-foreign", "code", "stale-instance"));
    }

    [Fact]
    public async Task UserGenerationChangeInvalidatesPriorInstanceAndCancelsCapturedRequests()
    {
        var host = new FakeBrokerHost();
        var posts = new ConcurrentQueue<string>();
        using var coordinator = CreateCoordinator(host, posts);
        await coordinator.DispatchAsync(Open(InstanceA, generation: 1));
        await coordinator.DispatchAsync(Api(InstanceA, "req-old"));
        var oldStream = Assert.Single(host.StartedStreams);

        await coordinator.DispatchAsync(Open(InstanceB, requestId: "open-b", generation: 2));

        Assert.Equal(1, oldStream.CancelCount);
        Assert.Equal(2, host.Binding!.SessionGeneration);

        await coordinator.DispatchAsync(Api(InstanceA, "req-old-2"));
        Assert.Single(host.StartedStreams);
        Assert.True(HasPost(posts, "opencode.error", "req-old-2", "code", "stale-instance"));
    }

    [Fact]
    public async Task CancelAppliesOnlyToTheMatchingInstance()
    {
        var host = new FakeBrokerHost();
        var posts = new ConcurrentQueue<string>();
        using var coordinator = CreateCoordinator(host, posts);
        await coordinator.DispatchAsync(Open(InstanceA));
        await coordinator.DispatchAsync(Api(InstanceA, "req-active"));
        var stream = Assert.Single(host.StartedStreams);

        await coordinator.DispatchAsync(Cancel(InstanceB, "cancel-wrong", "req-active"));
        Assert.Equal(0, stream.CancelCount);
        Assert.True(HasPost(posts, "opencode.error", "cancel-wrong", "code", "stale-instance"));

        await coordinator.DispatchAsync(Cancel(InstanceA, "cancel-right", "req-active"));
        Assert.Equal(1, stream.CancelCount);
        Assert.True(HasPost(posts, "opencode.cancelResult", "cancel-right", "status", "accepted"));
    }

    [Fact]
    public async Task DisposeCancelsCapturedRequestsAndPreventsNewLifecycleWork()
    {
        var host = new FakeBrokerHost();
        var posts = new ConcurrentQueue<string>();
        var coordinator = CreateCoordinator(host, posts);
        await coordinator.DispatchAsync(Open(InstanceA));
        await coordinator.DispatchAsync(Api(InstanceA, "req-active"));
        var stream = Assert.Single(host.StartedStreams);

        coordinator.Dispose();
        Assert.Equal(1, stream.CancelCount);

        await coordinator.DispatchAsync(Api(InstanceA, "req-after-dispose"));
        await coordinator.DispatchAsync(Close(InstanceA));
        Assert.Single(host.StartedStreams);
        Assert.Equal(0, host.CloseCalls);
    }

    [Fact]
    public async Task CompletedResponseEndProbeSurvivesDeferredUiExecution()
    {
        // The pump enqueues response posts with deferred currency probes and then removes the
        // completed request from the active map in its finally block — long before a real UI
        // thread drains the queued callbacks. Evaluating the probes only after the pump has
        // finished reproduces the production ordering exactly: a successful completion must
        // still deliver its terminal responseEnd, otherwise the GUI promise never resolves.
        var host = new FakeBrokerHost();
        var captured = new List<(string Json, Func<bool>? Probe)>();
        using var coordinator = new OpenCodeInstanceCoordinator(
            host,
            new OpenCodeApiPolicyOptions(),
            (json, probe) =>
            {
                lock (captured)
                {
                    captured.Add((json, probe));
                }
            });

        await coordinator.DispatchAsync(Open(InstanceA));
        await coordinator.DispatchAsync(Api(InstanceA, "req-complete"));
        var stream = Assert.Single(host.StartedStreams);

        stream.Complete(new byte[] { 1, 2, 3 });
        await Task.Delay(400);

        (string Json, Func<bool>? Probe) endPost;
        (string Json, Func<bool>? Probe) dataPost;
        lock (captured)
        {
            endPost = captured.First(entry => entry.Json.Contains("opencode.responseEnd", StringComparison.Ordinal));
            dataPost = captured.First(entry => entry.Json.Contains("opencode.responseData", StringComparison.Ordinal));
        }

        Assert.True(endPost.Probe is null || endPost.Probe());
        Assert.True(dataPost.Probe is null || dataPost.Probe());
    }

    [Fact]
    public async Task CancelledRequestProbesStillDropDeferredPosts()
    {
        // Cancellation is the legitimate reason the deferred probe exists: posts queued before
        // the cancel must not execute afterwards. The completion fix must not weaken this.
        var host = new FakeBrokerHost();
        var captured = new List<(string Json, Func<bool>? Probe)>();
        using var coordinator = new OpenCodeInstanceCoordinator(
            host,
            new OpenCodeApiPolicyOptions(),
            (json, probe) =>
            {
                lock (captured)
                {
                    captured.Add((json, probe));
                }
            });

        await coordinator.DispatchAsync(Open(InstanceA));
        await coordinator.DispatchAsync(Api(InstanceA, "req-streaming"));
        var stream = Assert.Single(host.StartedStreams);

        stream.WriteChunk(new byte[] { 9, 9 });
        await Task.Delay(300);

        (string Json, Func<bool>? Probe) dataPost;
        lock (captured)
        {
            dataPost = captured.First(entry => entry.Json.Contains("opencode.responseData", StringComparison.Ordinal));
        }

        await coordinator.DispatchAsync(Cancel(InstanceA, "cancel-now", "req-streaming"));
        await Task.Delay(200);

        Assert.False(dataPost.Probe is null || dataPost.Probe());
    }

    [Fact]
    public async Task NativePermissionCardRecoversFromTheStockSessionListWithoutAnAskedEvent()
    {
        const string sessionId = "ses_0123456789abcdefghijklmnop";
        const string permissionId = "per_0123456789abcdefghijklmnop";
        const string target = "https://docs.example.test/reference";
        var host = new FakeBrokerHost();
        var received = Channel.CreateUnbounded<JsonElement>();
        using var coordinator = new OpenCodeInstanceCoordinator(host, new OpenCodeApiPolicyOptions(), (json, _) =>
        {
            using var message = JsonDocument.Parse(json);
            Assert.True(received.Writer.TryWrite(message.RootElement.Clone()));
        });

        await coordinator.DispatchAsync(Open(InstanceA));
        var read = Api(InstanceA, "permission-list");
        await coordinator.DispatchAsync(read with
        {
            OpenCodeApi = read.OpenCodeApi! with { Path = $"/api/session/{sessionId}/permission" },
        });

        var stream = Assert.Single(host.StartedStreams);
        stream.Complete(JsonSerializer.SerializeToUtf8Bytes(new
        {
            data = new[] { Request(permissionId, sessionId, "webfetch"), Request("per_1123456789abcdefghijklmnop", sessionId, "shell"),
                Request("per_2123456789abcdefghijklmnop", "ses_1123456789abcdefghijklmnop", "webfetch") },
        }));

        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var cards = new List<JsonElement>();
        while (true)
        {
            var message = await received.Reader.ReadAsync(timeout.Token);
            var type = message.GetProperty("type").GetString();
            if (type == "opencode.webPermissionSnapshot")
                cards.Add(message);
            if (type == "opencode.responseEnd" && message.GetProperty("requestId").GetString() == "permission-list")
                break;
        }
        var card = Assert.Single(cards);
        Assert.Equal(InstanceA, card.GetProperty("instanceId").GetString());
        Assert.Equal(sessionId, card.GetProperty("sessionId").GetString());
        var item = Assert.Single(card.GetProperty("pending").EnumerateArray());
        Assert.Equal(permissionId, item.GetProperty("permissionRequestId").GetString());
        Assert.Equal(target, item.GetProperty("target").GetString());

        static object Request(string id, string sessionID, string action) =>
            new { id, sessionID, action, resources = new[] { target }, source = new { type = "tool" } };
    }

    [Fact]
    public async Task SavedCopyCannotFollowAReplacementInstanceOrAnAlreadyQueuedUiPost()
    {
        var fixture = Directory.CreateTempSubdirectory("hub-copy-session-");
        try
        {
            var host = new FakeBrokerHost();
            var receipt = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
            var results = Channel.CreateUnbounded<(byte[]? Bytes, Func<bool> Current)>();
            using var coordinator = new OpenCodeInstanceCoordinator(host, new OpenCodeApiPolicyOptions(), (json, _) =>
            {
                using var doc = JsonDocument.Parse(json);
                if (doc.RootElement.GetProperty("type").ValueEquals("opencode.documentSaved"))
                    receipt.TrySetResult(doc.RootElement.GetProperty("receiptId").GetString()!);
            }, postSavedCopy: (_, bytes, current) => results.Writer.TryWrite((bytes, current)));
            await coordinator.DispatchAsync(Open(InstanceA));
            var request = Api(InstanceA, "save");
            await coordinator.DispatchAsync(request with
            {
                OpenCodeApi = request.OpenCodeApi! with
                {
                    Method = "POST",
                    Path = "/api/session/ses_0123456789abcdefghijklmnop/hub-document",
                    Headers = [new("content-type", "application/json")],
                    Body = JsonSerializer.SerializeToUtf8Bytes(new { action = "save", messageId = "msg_doc", toolId = "tool1" }),
                },
            });
            var path = Path.Combine(fixture.FullName, "report.txt");
            var bytes = "verified"u8.ToArray();
            await File.WriteAllBytesAsync(path, bytes);
            Assert.Single(host.StartedStreams).Complete(JsonSerializer.SerializeToUtf8Bytes(new
            {
                path, size = bytes.Length, sha256 = Convert.ToHexString(SHA256.HashData(bytes)),
            }));
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            var id = await receipt.Task.WaitAsync(timeout.Token);
            DesktopInboundMessage Read(string instance) => new(DesktopInboundMessageType.OpenCodeReadSaved,
                OpenCodeReadSaved: new("copy-1", instance, id));
            await coordinator.DispatchAsync(Read(InstanceA));
            var queued = await results.Reader.ReadAsync(timeout.Token);
            Assert.True(queued.Current());
            Assert.Equal(bytes, queued.Bytes);
            await coordinator.DispatchAsync(Open(InstanceB, "open-b", generation: 2));
            Assert.False(queued.Current());
            await coordinator.DispatchAsync(Read(InstanceB));
            Assert.Null((await results.Reader.ReadAsync(timeout.Token)).Bytes);
        }
        finally
        {
            fixture.Delete(recursive: true);
        }
    }

    private static OpenCodeInstanceCoordinator CreateCoordinator(FakeBrokerHost host, ConcurrentQueue<string> posts) =>
        new(host, new OpenCodeApiPolicyOptions(), (json, _) => posts.Enqueue(json));

    private static DesktopInboundMessage Open(string instanceId, string requestId = "open-a", long generation = 1) =>
        new(
            DesktopInboundMessageType.OpenCodeOpen,
            OpenCodeBind: new OpenCodeBindCommand(requestId, instanceId, 7, "hub-user", generation),
            RequestId: requestId);

    private static DesktopInboundMessage Close(string instanceId, string requestId = "close-a") =>
        LifecycleEnd(instanceId, revoke: false, requestId);

    private static DesktopInboundMessage LifecycleEnd(string instanceId, bool revoke, string? requestId = null)
    {
        var effectiveRequestId = requestId ?? (revoke ? "revoke-a" : "close-a");
        return new DesktopInboundMessage(
            revoke ? DesktopInboundMessageType.OpenCodeRevoke : DesktopInboundMessageType.OpenCodeClose,
            OpenCodeLifecycle: new OpenCodeLifecycleCommand(effectiveRequestId, instanceId),
            RequestId: effectiveRequestId);
    }

    private static DesktopInboundMessage Api(string instanceId, string requestId) =>
        new(
            DesktopInboundMessageType.OpenCodeApiRequest,
            OpenCodeApi: new OpenCodeApiRequestCommand(
                requestId,
                instanceId,
                "GET",
                "/api/info",
                Array.Empty<KeyValuePair<string, string>>(),
                null),
            RequestId: requestId);

    private static DesktopInboundMessage Cancel(string instanceId, string requestId, string targetRequestId) =>
        new(
            DesktopInboundMessageType.OpenCodeCancel,
            OpenCodeCancel: new OpenCodeCancelCommand(requestId, instanceId, targetRequestId),
            RequestId: requestId);

    private static bool HasPost(ConcurrentQueue<string> posts, string type, string requestId, string property, string expected)
    {
        foreach (var json in posts)
        {
            using var document = System.Text.Json.JsonDocument.Parse(json);
            var root = document.RootElement;
            if (root.GetProperty("type").GetString() == type
                && root.GetProperty("requestId").GetString() == requestId
                && root.TryGetProperty(property, out var value)
                && value.GetString() == expected)
            {
                return true;
            }
        }

        return false;
    }

    private sealed class FakeBrokerHost : IOpenCodeBrokerHost
    {
        public OpenCodeBrokerHostState State { get; private set; } = OpenCodeBrokerHostState.Unbound;
        public OpenCodeUserBinding? Binding { get; private set; }
        public string? WorkingDirectory { get; private set; }
        public int BindCalls { get; private set; }
        public int CloseCalls { get; private set; }
        public int RevokeCalls { get; private set; }
        public Func<OpenCodeUserBinding, Task<OpenCodeBrokerBindResult>>? BindHandler { get; set; }
        public Func<Task>? CloseHandler { get; set; }
        public List<ControlledStream> StartedStreams { get; } = [];

        public bool TryValidateBindingEvidence(OpenCodeUserBindingEvidence evidence, out OpenCodeUserBinding? binding, out string? errorCode)
        {
            binding = new OpenCodeUserBinding(evidence.HubUserId, evidence.HubUsername, evidence.SessionGeneration, "windows-user");
            errorCode = null;
            return true;
        }

        public async Task<OpenCodeBrokerBindResult> BindAsync(OpenCodeUserBinding binding, CancellationToken cancellationToken = default)
        {
            BindCalls++;
            if (BindHandler is not null)
            {
                var handled = await BindHandler(binding);
                if (handled.IsSuccess)
                {
                    Binding = binding;
                    State = OpenCodeBrokerHostState.Running;
                    WorkingDirectory = OpenCodeInstanceCoordinatorTests.WorkingDirectory;
                }
                return handled;
            }

            Binding = binding;
            State = OpenCodeBrokerHostState.Running;
            WorkingDirectory = OpenCodeInstanceCoordinatorTests.WorkingDirectory;
            return OpenCodeBrokerBindResult.Success(OpenCodeInstanceCoordinatorTests.WorkingDirectory);
        }

        public async Task CloseAsync(CancellationToken cancellationToken = default)
        {
            CloseCalls++;
            if (CloseHandler is not null)
            {
                await CloseHandler();
            }

            State = OpenCodeBrokerHostState.Unbound;
            WorkingDirectory = null;
        }

        public Task RevokeAsync(CancellationToken cancellationToken = default)
        {
            RevokeCalls++;
            Binding = null;
            State = OpenCodeBrokerHostState.Unbound;
            WorkingDirectory = null;
            return Task.CompletedTask;
        }

        public bool TryStartApiRequest(
            string bridgeInstanceId,
            OpenCodeValidatedApiRequest request,
            CancellationToken cancellationToken,
            out OpenCodeApiStream? stream,
            out string? errorCode,
            out string? errorMessage)
        {
            var controlled = new ControlledStream(bridgeInstanceId);
            StartedStreams.Add(controlled);
            stream = controlled.Stream;
            errorCode = null;
            errorMessage = null;
            return true;
        }

        public void RegisterCreatedSession(string bridgeInstanceId, string sessionId)
        {
        }

        public void ForgetSession(string bridgeInstanceId, string sessionId)
        {
        }

        public ValueTask DisposeAsync()
        {
            State = OpenCodeBrokerHostState.Disposed;
            return ValueTask.CompletedTask;
        }
    }

    private sealed class ControlledInstall
    {
        public TaskCompletionSource<CancellationToken> Started { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource Finish { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public async Task RunAsync(Action<string, long, long> progress, CancellationToken token)
        {
            progress("download", 1, 2);
            Started.SetResult(token);
            // Simulate a final read that was in flight when cancellation reached the downloader.
            await Finish.Task;
            progress("download", 2, 2);
        }
    }

    private sealed class ControlledStream
    {
        private readonly TaskCompletionSource<OpenCodeApiResponseMetadata> _responseStart = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly TaskCompletionSource _completion = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly Channel<byte[]> _body = Channel.CreateUnbounded<byte[]>();

        public ControlledStream(string instanceId)
        {
            InstanceId = instanceId;
            Stream = new OpenCodeApiStream(
                1,
                _responseStart.Task,
                _body.Reader,
                _completion.Task,
                () =>
                {
                    CancelCount++;
                    _responseStart.TrySetCanceled();
                    _completion.TrySetCanceled();
                    _body.Writer.TryComplete();
                });
        }

        public string InstanceId { get; }
        public OpenCodeApiStream Stream { get; }
        public int CancelCount { get; private set; }

        public void Complete(byte[] data)
        {
            // Mirrors the real runtime/broker JSON API answers, including the local save receipt.
            _responseStart.SetResult(new(200, "OK", [new KeyValuePair<string, string>("content-type", "application/json; charset=utf-8")]));
            Assert.True(_body.Writer.TryWrite(data));
            _body.Writer.Complete();
            _completion.SetResult();
        }

        public void WriteChunk(byte[] data)
        {
            _responseStart.SetResult(new(200, "OK", []));
            Assert.True(_body.Writer.TryWrite(data));
        }
    }
}
