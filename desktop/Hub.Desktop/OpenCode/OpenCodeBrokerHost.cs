using System.IO;
using System.Text.Json;
using Hub.AgentIsolation;
using Hub.Desktop.Diagnostics;

namespace Hub.Desktop.OpenCode;

public enum OpenCodeBrokerHostState
{
    Unbound,
    Starting,
    Running,
    Faulted,
    Unavailable,
    Disposed,
}

public sealed record OpenCodeBrokerBindResult(
    bool IsSuccess,
    OpenCodeBrokerHostState State,
    string? ErrorCode,
    string? ErrorMessage,
    string? WorkingDirectory)
{
    internal bool SeparateOcrInstalled { get; init; }

    public static OpenCodeBrokerBindResult Success(string workingDirectory) =>
        new(true, OpenCodeBrokerHostState.Running, null, null, workingDirectory);

    public static OpenCodeBrokerBindResult Failure(OpenCodeBrokerHostState state, string code, string message) =>
        new(false, state, code, message, null);
}

public interface IOpenCodeAssistantBrokerHost : IOpenCodeBrokerHost
{
    Task<OpenCodeBrokerBindResult> BindAsync(
        OpenCodeUserBinding binding,
        OpenCodeAssistantRuntime assistantRuntime,
        CancellationToken cancellationToken = default);
}

public interface IOpenCodeBrokerHost : IAsyncDisposable
{
    OpenCodeBrokerHostState State { get; }
    OpenCodeUserBinding? Binding { get; }
    string? WorkingDirectory { get; }
    bool TryValidateBindingEvidence(OpenCodeUserBindingEvidence evidence, out OpenCodeUserBinding? binding, out string? errorCode);
    Task<OpenCodeBrokerBindResult> BindAsync(OpenCodeUserBinding binding, CancellationToken cancellationToken = default);
    Task CloseAsync(CancellationToken cancellationToken = default);
    Task RevokeAsync(CancellationToken cancellationToken = default);
    bool TryStartApiRequest(
        string bridgeInstanceId,
        OpenCodeValidatedApiRequest request,
        CancellationToken cancellationToken,
        out OpenCodeApiStream? stream,
        out string? errorCode,
        out string? errorMessage);
    void RegisterCreatedSession(string bridgeInstanceId, string sessionId);
    void ForgetSession(string bridgeInstanceId, string sessionId);
}

public sealed class OpenCodeBrokerHost : IOpenCodeAssistantBrokerHost
{
    private readonly IOpenCodeRuntimeArtifactProvider _artifactProvider;
    private readonly IOpenCodeBrokerSessionFactory _sessionFactory;
    private readonly IOpenCodeUserBindingIssuer _bindingIssuer;
    private readonly string _windowsUsername;
    private readonly SemaphoreSlim _lifecycleLock = new(1, 1);
    private readonly object _ownershipLock = new();
    private readonly Dictionary<string, string> _sessionOwners = new(StringComparer.Ordinal);
    private IOpenCodeBrokerSession? _session;
    private bool _disposed;

    public OpenCodeBrokerHost(
        IOpenCodeRuntimeArtifactProvider artifactProvider,
        IOpenCodeBrokerSessionFactory sessionFactory,
        IOpenCodeUserBindingIssuer bindingIssuer,
        string windowsUsername)
    {
        _artifactProvider = artifactProvider ?? throw new ArgumentNullException(nameof(artifactProvider));
        _sessionFactory = sessionFactory ?? throw new ArgumentNullException(nameof(sessionFactory));
        _bindingIssuer = bindingIssuer ?? throw new ArgumentNullException(nameof(bindingIssuer));
        _windowsUsername = string.IsNullOrWhiteSpace(windowsUsername)
            ? throw new ArgumentException("A host-side Windows username is required.", nameof(windowsUsername))
            : windowsUsername;
        State = OpenCodeBrokerHostState.Unbound;
    }

    public OpenCodeBrokerHostState State { get; private set; }
    public OpenCodeUserBinding? Binding { get; private set; }
    public string? WorkingDirectory { get; private set; }
    internal string SessionErrorOutputForDiagnostics => (_session as OpenCodeBrokerSession)?.ErrorOutputForDiagnostics ?? string.Empty;
    internal string SessionRuntimeDiagnosticsForTests => (_session as OpenCodeBrokerSession)?.RuntimeDiagnosticsForTests ?? string.Empty;
    internal bool HasRunningSession => _session?.State == OpenCodeBrokerSessionState.Running;
    internal OpenCodeAgentDownload? AgentPackage => (_artifactProvider as OpenCodeRuntimeArtifactProvider)?.AgentPackage;
    internal OpenCodeAgentDownload? OcrPackage => (_artifactProvider as OpenCodeRuntimeArtifactProvider)?.OcrPackage;

    public bool TryValidateBindingEvidence(OpenCodeUserBindingEvidence evidence, out OpenCodeUserBinding? binding, out string? errorCode)
    {
        binding = null;
        errorCode = null;
        try
        {
            binding = _bindingIssuer.Issue(evidence, _windowsUsername);
            return true;
        }
        catch (ArgumentException)
        {
            errorCode = "invalid-user-binding";
            return false;
        }
    }

    public Task<OpenCodeBrokerBindResult> BindAsync(OpenCodeUserBinding binding, CancellationToken cancellationToken = default) =>
        BindCoreAsync(binding, null, cancellationToken);

    public Task<OpenCodeBrokerBindResult> BindAsync(
        OpenCodeUserBinding binding,
        OpenCodeAssistantRuntime assistantRuntime,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(assistantRuntime);
        return BindCoreAsync(binding, assistantRuntime, cancellationToken);
    }

    private async Task<OpenCodeBrokerBindResult> BindCoreAsync(
        OpenCodeUserBinding binding,
        OpenCodeAssistantRuntime? assistantRuntime,
        CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(binding);
        if (_disposed)
        {
            return OpenCodeBrokerBindResult.Failure(OpenCodeBrokerHostState.Disposed, "relay-disposed", "The OpenCode relay is disposed.");
        }

        DesktopPerfBench.Mark("opencode_bind_lock_enter");
        await _lifecycleLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        DesktopPerfBench.Mark("opencode_bind_lock_acquired");
        try
        {
            if (assistantRuntime is null && Binding == binding && _session?.State == OpenCodeBrokerSessionState.Running)
            {
                State = OpenCodeBrokerHostState.Running;
                return OpenCodeBrokerBindResult.Success(WorkingDirectory!);
            }

            if (Binding is not null && Binding != binding)
            {
                _bindingIssuer.Revoke(Binding);
            }

            var artifactValidationInProgress = false;
            var hadPreviousSession = _session is not null;
            if (hadPreviousSession)
            {
                DesktopPerfBench.Mark("opencode_bind_dispose_previous_start");
            }

            await DisposeCurrentSessionLocked().ConfigureAwait(false);
            if (hadPreviousSession)
            {
                DesktopPerfBench.Mark("opencode_bind_dispose_previous_end");
            }

            Binding = binding;
            State = OpenCodeBrokerHostState.Starting;
            IOpenCodeBrokerSession? session = null;
            try
            {
                artifactValidationInProgress = true;
                var artifacts = _artifactProvider.ResolveAndValidate();
                artifactValidationInProgress = false;
                if (assistantRuntime is not null && _sessionFactory is not IOpenCodeAssistantBrokerSessionFactory)
                {
                    throw new InvalidOperationException("The OpenCode session factory does not support assistant runtime configuration.");
                }

                session = assistantRuntime is null
                    ? _sessionFactory.Create(binding, artifacts)
                    : ((IOpenCodeAssistantBrokerSessionFactory)_sessionFactory).Create(binding, artifacts, assistantRuntime);
                await session.StartAsync(cancellationToken).ConfigureAwait(false);
                _session = session;
                WorkingDirectory = session.WorkingDirectory;
                State = OpenCodeBrokerHostState.Running;
                return OpenCodeBrokerBindResult.Success(session.WorkingDirectory) with
                {
                    SeparateOcrInstalled = artifacts.SeparateOcrRoot is not null,
                };
            }
            catch (OpenCodeKitCompatibilityException exception)
            {
                State = OpenCodeBrokerHostState.Unavailable;
                Binding = null;
                if (session is not null)
                {
                    await session.DisposeAsync().ConfigureAwait(false);
                }

                return OpenCodeBrokerBindResult.Failure(State, "artifact-kit-mismatch", exception.Message);
            }
            catch (OpenCodeUnboundStorageException exception)
            {
                State = OpenCodeBrokerHostState.Unavailable;
                Binding = null;
                return OpenCodeBrokerBindResult.Failure(State, "storage-binding-missing", exception.Message);
            }
            catch (InvalidOperationException exception) when (exception.Message.Contains("artifact", StringComparison.OrdinalIgnoreCase))
            {
                if (artifactValidationInProgress)
                {
                    DesktopPerfBench.Mark("opencode_bind_validate_error");
                }

                State = OpenCodeBrokerHostState.Unavailable;
                Binding = null;
                if (session is not null)
                {
                    await session.DisposeAsync().ConfigureAwait(false);
                }

                return OpenCodeBrokerBindResult.Failure(State, "relay-unavailable", "The pinned OpenCode runtime artifact is missing or invalid.");
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                if (artifactValidationInProgress)
                {
                    DesktopPerfBench.Mark("opencode_bind_validate_error");
                }

                State = OpenCodeBrokerHostState.Unbound;
                Binding = null;
                if (session is not null)
                {
                    await session.DisposeAsync().ConfigureAwait(false);
                }

                return OpenCodeBrokerBindResult.Failure(State, "bind-cancelled", "OpenCode relay binding was cancelled.");
            }
            catch
            {
                if (artifactValidationInProgress)
                {
                    DesktopPerfBench.Mark("opencode_bind_validate_error");
                }

                State = OpenCodeBrokerHostState.Faulted;
                Binding = null;
                if (session is not null)
                {
                    await session.DisposeAsync().ConfigureAwait(false);
                }

                return OpenCodeBrokerBindResult.Failure(State, "relay-start-failed", "The isolated OpenCode relay failed to start.");
            }
        }
        finally
        {
            DesktopPerfBench.Mark("opencode_bind_end");
            _lifecycleLock.Release();
        }
    }

    public async Task CloseAsync(CancellationToken cancellationToken = default)
    {
        await _lifecycleLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            await DisposeCurrentSessionLocked().ConfigureAwait(false);
            if (!_disposed)
            {
                State = Binding is null ? OpenCodeBrokerHostState.Unbound : OpenCodeBrokerHostState.Unbound;
            }
        }
        finally
        {
            _lifecycleLock.Release();
        }
    }

    public async Task RevokeAsync(CancellationToken cancellationToken = default)
    {
        await _lifecycleLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            if (Binding is not null)
            {
                _bindingIssuer.Revoke(Binding);
            }

            Binding = null;
            await DisposeCurrentSessionLocked().ConfigureAwait(false);
            if (!_disposed)
            {
                State = OpenCodeBrokerHostState.Unbound;
            }
        }
        finally
        {
            _lifecycleLock.Release();
        }
    }

    public bool TryStartApiRequest(
        string bridgeInstanceId,
        OpenCodeValidatedApiRequest request,
        CancellationToken cancellationToken,
        out OpenCodeApiStream? stream,
        out string? errorCode,
        out string? errorMessage)
    {
        stream = null;
        errorCode = null;
        errorMessage = null;
        if (string.IsNullOrWhiteSpace(bridgeInstanceId) || bridgeInstanceId.Length > 64)
        {
            errorCode = "invalid-bridge";
            errorMessage = "The bridge instance is invalid.";
            return false;
        }

        var lockTaken = false;
        try
        {
            // Session replacement/disposal holds the same lifecycle lock. Taking it here closes the
            // capture race where a request read a running session just as close/revoke disposed it.
            // API start is normally only an enqueue into the write pump; shutdown then cancels the
            // captured stream deterministically after this short critical section.
            _lifecycleLock.Wait(cancellationToken);
            lockTaken = true;

            if (_disposed)
            {
                errorCode = "relay-disposed";
                errorMessage = "The OpenCode relay is disposed.";
                return false;
            }

            var binding = Binding;
            var session = _session;
            if (binding is null || session is null || State != OpenCodeBrokerHostState.Running || session.State != OpenCodeBrokerSessionState.Running)
            {
                errorCode = "relay-not-ready";
                errorMessage = "The OpenCode relay is not ready for this user generation.";
                return false;
            }

            if (request.Kind is OpenCodeValidatedEndpointKind.SessionBound or OpenCodeValidatedEndpointKind.Prompt)
            {
                var ownerKey = OwnerKey(binding);
                bool owned;
                lock (_ownershipLock)
                {
                    owned = _sessionOwners.TryGetValue(request.SessionId!, out var owner) && owner == ownerKey;
                }

                if (!owned && (session is not OpenCodeBrokerSession { HasBoundPersistentStorage: true } persistentSession
                    || !RestoreOwnerAsync(persistentSession, request.SessionId!, ownerKey, cancellationToken).GetAwaiter().GetResult()))
                {
                    errorCode = "session-not-owned";
                    errorMessage = "The session is unknown to this user bridge or belongs to another bridge.";
                    return false;
                }
            }

            if (request.DisplayedWebPermission is not null && session is not OpenCodeBrokerSession)
            {
                errorCode = "permission-request-denied";
                errorMessage = "Web permission replies require the isolated assistant runtime.";
                return false;
            }

            var valueTask = request.DisplayedWebPermission is { } displayed
                ? ((OpenCodeBrokerSession)session).ReplyToWebPermissionAsync(request.Request, displayed, cancellationToken)
                : session.StartApiRequestAsync(request.Request, cancellationToken);
            stream = valueTask.IsCompletedSuccessfully ? valueTask.Result : valueTask.AsTask().GetAwaiter().GetResult();
            return true;
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            errorCode = "request-cancelled";
            errorMessage = "The relay request was cancelled.";
            return false;
        }
        catch (ObjectDisposedException)
        {
            errorCode = "relay-disposed";
            errorMessage = "The OpenCode relay is disposed.";
            return false;
        }
        catch
        {
            errorCode = "relay-request-failed";
            errorMessage = "The isolated OpenCode relay could not accept the request.";
            return false;
        }
        finally
        {
            if (lockTaken)
            {
                try
                {
                    _lifecycleLock.Release();
                }
                catch (ObjectDisposedException)
                {
                    // A concurrent terminal dispose may complete after cancellation; the lock is gone either way.
                }
            }
        }
    }
    public void RegisterCreatedSession(string bridgeInstanceId, string sessionId)
    {
        var binding = Binding;
        if (binding is null || !OpenCodeApiPolicy.IsValidSessionId(sessionId))
        {
            return;
        }

        lock (_ownershipLock)
        {
            _sessionOwners[sessionId] = OwnerKey(binding);
        }
    }

    public void ForgetSession(string bridgeInstanceId, string sessionId)
    {
        var binding = Binding;
        if (binding is null)
        {
            return;
        }

        var ownerKey = OwnerKey(binding);
        lock (_ownershipLock)
        {
            if (_sessionOwners.TryGetValue(sessionId, out var owner) && owner == ownerKey)
            {
                _sessionOwners.Remove(sessionId);
            }
        }
    }

    public async ValueTask DisposeAsync()
    {
        if (_disposed)
        {
            return;
        }

        await _lifecycleLock.WaitAsync().ConfigureAwait(false);
        try
        {
            _disposed = true;
            if (Binding is not null)
            {
                _bindingIssuer.Revoke(Binding);
            }

            Binding = null;
            await DisposeCurrentSessionLocked().ConfigureAwait(false);
            State = OpenCodeBrokerHostState.Disposed;
        }
        finally
        {
            _lifecycleLock.Release();
            _lifecycleLock.Dispose();
        }
    }

    private async Task DisposeCurrentSessionLocked()
    {
        var session = _session;
        _session = null;
        WorkingDirectory = null;
        lock (_ownershipLock)
        {
            _sessionOwners.Clear();
        }

        if (session is not null)
        {
            await session.DisposeAsync().ConfigureAwait(false);
        }
    }

    private async Task<bool> RestoreOwnerAsync(
        OpenCodeBrokerSession session, string sessionId, string ownerKey, CancellationToken cancellationToken)
    {
        if (!OpenCodeApiPolicy.IsValidSessionId(sessionId))
        {
            return false;
        }

        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(5));
        var token = timeout.Token;
        await using var lookup = await session.StartApiRequestAsync(
            new OpenCodeApiRequestMetadata("GET", "/api/session/" + sessionId, []), token).ConfigureAwait(false);
        if ((await lookup.ResponseStart.WaitAsync(token).ConfigureAwait(false)).Status != 200)
        {
            return false;
        }

        using var body = new MemoryStream();
        await foreach (var chunk in lookup.Body.ReadAllAsync(token).ConfigureAwait(false))
        {
            if (body.Length + chunk.Length > 128 * 1024)
            {
                return false;
            }
            body.Write(chunk);
        }
        await lookup.Completion.WaitAsync(token).ConfigureAwait(false);
        body.Position = 0;
        using var result = JsonDocument.Parse(body);
        var data = result.RootElement.GetProperty("data");
        if (!data.GetProperty("id").ValueEquals(sessionId))
        {
            return false;
        }

        string? parentSessionId = null;
        if (data.TryGetProperty("parentID", out var parentElement))
        {
            if (parentElement.ValueKind != JsonValueKind.String
                || !OpenCodeApiPolicy.IsValidSessionId(parentElement.GetString())
                || parentElement.ValueEquals(sessionId))
            {
                return false;
            }

            parentSessionId = parentElement.GetString();
        }

        // Only a verified detail response from this user's store can restore SSE membership.
        session.RegisterRestoredSession(sessionId, parentSessionId);
        lock (_ownershipLock)
        {
            _sessionOwners[sessionId] = ownerKey;
        }
        return true;
    }

    private static string OwnerKey(OpenCodeUserBinding binding) => binding.RuntimeKey;
}
