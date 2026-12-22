using Hub.AgentIsolation;
using Hub.Desktop.Interop;
using Hub.Desktop.OpenCode;
using Xunit;

namespace Hub.Desktop.Tests;

/// <summary>
/// Lease semantics of the application-wide shared relay: one physical bind for compatible
/// windows, conflict rejection for anything divergent, exact-once teardown ownership.
/// </summary>
public sealed class SharedOpenCodeBrokerTests
{
    private const string WorkingDirectory = @"C:\Users\Test\opencode\workspace\project";

    private sealed class FakePhysicalHost : IOpenCodeAssistantBrokerHost
    {
        public int BindCalls;
        public int RevokeCalls;
        public int DisposeCalls;
        public int ApiRequestCalls;
        public int RegisterCalls;
        public int ForgetCalls;
        public TaskCompletionSource? BindGate;
        public bool CompleteBindWithFailure;
        public OpenCodeBrokerHostState State { get; private set; } = OpenCodeBrokerHostState.Unbound;
        public OpenCodeUserBinding? Binding { get; private set; }
        public string? WorkingDirectory { get; private set; }

        public async Task<OpenCodeBrokerBindResult> BindAsync(OpenCodeUserBinding binding, OpenCodeAssistantRuntime runtime, CancellationToken cancellationToken = default)
        {
            BindCalls++;
            if (BindGate is not null)
            {
                await BindGate.Task;
            }

            if (cancellationToken.IsCancellationRequested || CompleteBindWithFailure)
            {
                return OpenCodeBrokerBindResult.Failure(OpenCodeBrokerHostState.Unbound, "bind-cancelled", "OpenCode relay binding was cancelled.");
            }

            Binding = binding;
            WorkingDirectory = SharedOpenCodeBrokerTests.WorkingDirectory;
            State = OpenCodeBrokerHostState.Running;
            return OpenCodeBrokerBindResult.Success(SharedOpenCodeBrokerTests.WorkingDirectory);
        }

        public Task<OpenCodeBrokerBindResult> BindAsync(OpenCodeUserBinding binding, CancellationToken cancellationToken = default) =>
            Task.FromResult(OpenCodeBrokerBindResult.Failure(OpenCodeBrokerHostState.Unavailable, "invalid-assistant-binding", "A verified HUB grant is required."));

        public bool TryValidateBindingEvidence(OpenCodeUserBindingEvidence evidence, out OpenCodeUserBinding? binding, out string? errorCode)
        {
            binding = new OpenCodeUserBinding(evidence.HubUserId, evidence.HubUsername, evidence.SessionGeneration, "windows-user");
            errorCode = null;
            return true;
        }

        public Task CloseAsync(CancellationToken cancellationToken = default) => RevokeAsync(cancellationToken);

        public Task RevokeAsync(CancellationToken cancellationToken = default)
        {
            RevokeCalls++;
            Binding = null;
            WorkingDirectory = null;
            State = OpenCodeBrokerHostState.Unbound;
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
            ApiRequestCalls++;
            stream = null;
            errorCode = null;
            errorMessage = null;
            return State == OpenCodeBrokerHostState.Running;
        }

        public void RegisterCreatedSession(string bridgeInstanceId, string sessionId) => RegisterCalls++;
        public void ForgetSession(string bridgeInstanceId, string sessionId) => ForgetCalls++;

        public ValueTask DisposeAsync()
        {
            DisposeCalls++;
            State = OpenCodeBrokerHostState.Disposed;
            return ValueTask.CompletedTask;
        }
    }

    private static OpenCodeAssistantRuntime CreateRuntime(
        string grant = "grant-one",
        string baseUri = "http://127.0.0.1:8123",
        string[]? models = null,
        OpenCodeAssistantWebProfile? webProfile = null)
    {
        var approved = models ?? ["auto"];
        return OpenCodeAssistantRuntimeFactory.Create(
            new Uri(baseUri),
            new OpenCodeAssistantGrantEvidence("hubag1." + grant + ".sig", "2099-01-01T00:00:00Z", approved[0], approved),
            webProfile);
    }

    private static readonly OpenCodeUserBinding UserBinding = new(9142, "shared-test", 7, "windows-user");

    private static string AuthorizationOf(OpenCodeAssistantRuntime runtime) =>
        runtime.HeaderSource.GetHeaders().Single(pair => pair.Key == "authorization").Value;

    [Fact]
    public async Task ConcurrentCompatibleBindsProduceExactlyOnePhysicalBind()
    {
        var physical = new FakePhysicalHost { BindGate = new TaskCompletionSource() };
        await using var broker = new SharedOpenCodeBroker(physical);
        var first = broker.CreateWindow();
        var second = broker.CreateWindow();
        var runtimeA = CreateRuntime(grant: "same-grant");
        var runtimeB = CreateRuntime(grant: "same-grant");

        var bindA = first.BindAsync(UserBinding, runtimeA);
        var bindB = second.BindAsync(UserBinding, runtimeB);
        physical.BindGate!.SetResult();
        var results = await Task.WhenAll(bindA, bindB);

        Assert.Equal(1, physical.BindCalls);
        Assert.All(results, result => Assert.True(result.IsSuccess));
        Assert.Equal(OpenCodeBrokerHostState.Running, first.State);
        Assert.Equal(OpenCodeBrokerHostState.Running, second.State);
        Assert.NotNull(first.Runtime);
        Assert.Same(first.Runtime, second.Runtime);
        Assert.Equal(UserBinding, first.Binding);
        Assert.Equal(WorkingDirectory, first.WorkingDirectory);
        Assert.Equal(WorkingDirectory, second.WorkingDirectory);
    }

    [Fact]
    public async Task GrantOwnerKeepsSharedGrantUntilReleaseThenElectedPeerTakesOver()
    {
        var physical = new FakePhysicalHost();
        await using var broker = new SharedOpenCodeBroker(physical);
        var first = broker.CreateWindow();
        var second = broker.CreateWindow();
        var runtimeA = CreateRuntime(grant: "grant-one");
        var runtimeB = CreateRuntime(grant: "grant-two");

        Assert.True((await first.BindAsync(UserBinding, runtimeA)).IsSuccess);
        var shared = first.Runtime!;
        Assert.Equal("Bearer " + "hubag1.grant-one.sig", AuthorizationOf(shared));

        // A mere join neither replaces the working grant nor disturbs approved prompts.
        Assert.True((await second.BindAsync(UserBinding, runtimeB)).IsSuccess);
        Assert.Equal(1, physical.BindCalls);
        Assert.Same(shared, second.Runtime);
        Assert.Equal("Bearer " + "hubag1.grant-one.sig", AuthorizationOf(shared));

        // A peer refresh updates only its own backup while the owner stays authoritative.
        second.UpdateVerifiedGrant(shared, "hubag1.grant-two-b.sig");
        Assert.Equal("Bearer " + "hubag1.grant-one.sig", AuthorizationOf(shared));

        // The owner's refresh propagates into the shared runtime immediately.
        first.UpdateVerifiedGrant(shared, "hubag1.grant-one-b.sig");
        Assert.Equal("Bearer " + "hubag1.grant-one-b.sig", AuthorizationOf(shared));

        // When the owner leaves, the elected peer's latest verified grant takes over and stays usable.
        await first.DisposeAsync();
        Assert.Equal("Bearer " + "hubag1.grant-two-b.sig", AuthorizationOf(shared));
        Assert.Equal(OpenCodeBrokerHostState.Running, second.State);
        Assert.True(second.TryStartApiRequest("bridge", null!, CancellationToken.None, out _, out _, out _));
        Assert.Equal(0, physical.RevokeCalls);
    }

    [Fact]
    public async Task DivergentRuntimeIsRejectedWhileTheFirstWindowStaysUsable()
    {
        var physical = new FakePhysicalHost();
        await using var broker = new SharedOpenCodeBroker(physical);
        var first = broker.CreateWindow();
        Assert.True((await first.BindAsync(UserBinding, CreateRuntime())).IsSuccess);

        var divergentWeb = OpenCodeAssistantWebProfile.Disabled with { BlockedHostSuffixes = ["evil.example"] };
        foreach (var runtime in new[]
        {
            CreateRuntime(baseUri: "http://127.0.0.1:9999"),
            CreateRuntime(models: ["auto", "other-model"]),
            CreateRuntime(webProfile: divergentWeb),
        })
        {
            var second = broker.CreateWindow();
            var result = await second.BindAsync(UserBinding, runtime);
            Assert.False(result.IsSuccess);
            Assert.Equal("relay-session-conflict", result.ErrorCode);
            Assert.Equal(OpenCodeBrokerHostState.Unbound, second.State);
            Assert.Null(second.Binding);
        }

        Assert.Equal(1, physical.BindCalls);
        Assert.Equal(OpenCodeBrokerHostState.Running, first.State);
        Assert.True(first.TryStartApiRequest("bridge", null!, CancellationToken.None, out _, out _, out _));
    }

    [Fact]
    public async Task WrongIdentityOrGenerationIsRejectedWhileTheFirstWindowStaysUsable()
    {
        var physical = new FakePhysicalHost();
        await using var broker = new SharedOpenCodeBroker(physical);
        var first = broker.CreateWindow();
        Assert.True((await first.BindAsync(UserBinding, CreateRuntime())).IsSuccess);

        foreach (var binding in new[]
        {
            UserBinding with { HubUserId = 9999 },
            UserBinding with { SessionGeneration = 8 },
            UserBinding with { WindowsUsername = "other-windows-user" },
        })
        {
            var second = broker.CreateWindow();
            var result = await second.BindAsync(binding, CreateRuntime());
            Assert.False(result.IsSuccess);
            Assert.Equal("relay-session-conflict", result.ErrorCode);
        }

        Assert.Equal(1, physical.BindCalls);
        Assert.Equal(OpenCodeBrokerHostState.Running, first.State);
    }

    [Fact]
    public async Task TrustedHelperJoinsSameEmployeeAcrossGenerationsButNeverAnotherIdentity()
    {
        var physical = new FakePhysicalHost();
        await using var broker = new SharedOpenCodeBroker(physical) { AllowSharedEmployeeSessions = true };
        var first = broker.CreateWindow();
        Assert.True((await first.BindAsync(UserBinding, CreateRuntime())).IsSuccess);

        // The whole point of the server-helper opt-in: a concurrent login of the SAME
        // employee differs only in the session generation and joins the live runtime.
        var peer = broker.CreateWindow();
        Assert.True((await peer.BindAsync(UserBinding with { SessionGeneration = 8 }, CreateRuntime())).IsSuccess);
        Assert.Equal(1, physical.BindCalls);

        // Every other identity deviation stays fatal even for the trusted helper.
        foreach (var binding in new[]
        {
            UserBinding with { HubUserId = 9999, SessionGeneration = 8 },
            UserBinding with { WindowsUsername = "other-windows-user", SessionGeneration = 8 },
        })
        {
            var intruder = broker.CreateWindow();
            var result = await intruder.BindAsync(binding, CreateRuntime());
            Assert.False(result.IsSuccess);
            Assert.Equal("relay-session-conflict", result.ErrorCode);
        }

        Assert.Equal(1, physical.BindCalls);
        Assert.Equal(OpenCodeBrokerHostState.Running, first.State);
        Assert.Equal(OpenCodeBrokerHostState.Running, peer.State);
    }

    [Fact]
    public async Task OnlyTheLastLeaseRevokesExactlyOnce()
    {
        var physical = new FakePhysicalHost();
        await using var broker = new SharedOpenCodeBroker(physical);
        var first = broker.CreateWindow();
        var second = broker.CreateWindow();
        Assert.True((await first.BindAsync(UserBinding, CreateRuntime())).IsSuccess);
        Assert.True((await second.BindAsync(UserBinding, CreateRuntime())).IsSuccess);

        await first.RevokeAsync();
        Assert.Equal(0, physical.RevokeCalls);
        Assert.Equal(OpenCodeBrokerHostState.Running, second.State);
        Assert.Equal(OpenCodeBrokerHostState.Unbound, first.State);
        Assert.Null(first.Binding);
        Assert.Null(first.WorkingDirectory);

        await second.RevokeAsync();
        Assert.Equal(1, physical.RevokeCalls);
        Assert.Equal(OpenCodeBrokerHostState.Unbound, second.State);

        // A later window can bind fresh after the shared runtime is gone.
        var third = broker.CreateWindow();
        Assert.True((await third.BindAsync(UserBinding, CreateRuntime())).IsSuccess);
        Assert.Equal(2, physical.BindCalls);
    }

    [Fact]
    public async Task WindowDisposeReleasesOnlyItsOwnLeaseAndDoubleDisposeIsIdempotent()
    {
        var physical = new FakePhysicalHost();
        await using var broker = new SharedOpenCodeBroker(physical);
        var first = broker.CreateWindow();
        var second = broker.CreateWindow();
        Assert.True((await first.BindAsync(UserBinding, CreateRuntime())).IsSuccess);
        Assert.True((await second.BindAsync(UserBinding, CreateRuntime())).IsSuccess);

        await first.DisposeAsync();
        await first.DisposeAsync();
        Assert.Equal(0, physical.RevokeCalls);
        Assert.Equal(OpenCodeBrokerHostState.Disposed, first.State);
        Assert.Equal(OpenCodeBrokerHostState.Running, second.State);

        await second.DisposeAsync();
        await second.DisposeAsync();
        Assert.Equal(1, physical.RevokeCalls);
    }

    [Fact]
    public async Task ManagerDisposeDetachesEveryWindowAndDisposesThePhysicalHostOnce()
    {
        var physical = new FakePhysicalHost();
        var broker = new SharedOpenCodeBroker(physical);
        var first = broker.CreateWindow();
        var second = broker.CreateWindow();
        Assert.True((await first.BindAsync(UserBinding, CreateRuntime())).IsSuccess);
        Assert.True((await second.BindAsync(UserBinding, CreateRuntime())).IsSuccess);

        await broker.DisposeAsync();
        await broker.DisposeAsync();
        Assert.Equal(1, physical.DisposeCalls);
        Assert.Null(first.Runtime);
        Assert.Null(second.Runtime);

        var third = broker.CreateWindow();
        var result = await third.BindAsync(UserBinding, CreateRuntime());
        Assert.False(result.IsSuccess);
        Assert.Equal("relay-disposed", result.ErrorCode);
        Assert.Equal(1, physical.BindCalls);
    }

    [Fact]
    public async Task DetachedWindowCannotDispatchRequestsOrTouchSessionOwnership()
    {
        var physical = new FakePhysicalHost();
        await using var broker = new SharedOpenCodeBroker(physical);
        var first = broker.CreateWindow();
        var second = broker.CreateWindow();
        Assert.True((await first.BindAsync(UserBinding, CreateRuntime())).IsSuccess);
        Assert.True((await second.BindAsync(UserBinding, CreateRuntime())).IsSuccess);

        await first.RevokeAsync();
        Assert.False(first.TryStartApiRequest("bridge", null!, CancellationToken.None, out _, out var errorCode, out _));
        Assert.Equal("relay-not-ready", errorCode);
        var apiCallsBefore = physical.ApiRequestCalls;
        var registerBefore = physical.RegisterCalls;
        var forgetBefore = physical.ForgetCalls;
        first.RegisterCreatedSession("bridge", "ses_detached");
        first.ForgetSession("bridge", "ses_detached");
        Assert.Equal(apiCallsBefore, physical.ApiRequestCalls);
        Assert.Equal(registerBefore, physical.RegisterCalls);
        Assert.Equal(forgetBefore, physical.ForgetCalls);

        // The surviving window still dispatches through the same physical host.
        Assert.True(second.TryStartApiRequest("bridge", null!, CancellationToken.None, out _, out _, out _));
        second.RegisterCreatedSession("bridge", "ses_alive");
        Assert.Equal(registerBefore + 1, physical.RegisterCalls);
    }

    [Fact]
    public async Task CancelledFirstBindLeavesNoLeaseBehind()
    {
        var physical = new FakePhysicalHost { BindGate = new TaskCompletionSource(), CompleteBindWithFailure = true };
        await using var broker = new SharedOpenCodeBroker(physical);
        var first = broker.CreateWindow();
        using var cancellation = new CancellationTokenSource();
        var bind = first.BindAsync(UserBinding, CreateRuntime(), cancellation.Token);
        physical.BindGate!.SetResult();
        cancellation.Cancel();

        var result = await bind;
        Assert.False(result.IsSuccess);
        Assert.Equal(OpenCodeBrokerHostState.Unbound, first.State);
        Assert.Null(first.Runtime);
        Assert.False(first.TryStartApiRequest("bridge", null!, CancellationToken.None, out _, out _, out _));

        // Nothing leaked: a retry binds the physical host as if the cancelled attempt never happened.
        physical.CompleteBindWithFailure = false;
        var retry = await first.BindAsync(UserBinding, CreateRuntime());
        Assert.True(retry.IsSuccess);
        Assert.Equal(2, physical.BindCalls);
    }

    [Fact]
    public async Task BindWithoutVerifiedRuntimeIsAlwaysRejected()
    {
        var physical = new FakePhysicalHost();
        await using var broker = new SharedOpenCodeBroker(physical);
        var window = broker.CreateWindow();
        var result = await ((IOpenCodeBrokerHost)window).BindAsync(UserBinding);
        Assert.False(result.IsSuccess);
        Assert.Equal("invalid-assistant-binding", result.ErrorCode);
        Assert.Equal(0, physical.BindCalls);
    }
}
