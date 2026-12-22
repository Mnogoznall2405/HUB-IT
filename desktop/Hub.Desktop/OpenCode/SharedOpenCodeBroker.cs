using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Hub.AgentIsolation;

namespace Hub.Desktop.OpenCode;

/// <summary>
/// Application-owned single physical OpenCode relay shared by every HUB window.
/// Each WebView receives one disposable <see cref="Window"/> lease; no client can reach
/// another client's binding, runtime configuration or streams. The physical host is bound
/// once for the first verified window and revoked only when the last lease ends.
/// </summary>
public sealed class SharedOpenCodeBroker(IOpenCodeAssistantBrokerHost host) : IAsyncDisposable
{
    private readonly SemaphoreSlim _gate = new(1, 1);
    private readonly HashSet<Window> _attached = [];
    private OpenCodeAssistantRuntime? _runtime;
    private OpenCodeBrokerBindResult? _bound;
    private Window? _grantOwner;
    private bool _disposed;

    internal IOpenCodeAssistantBrokerHost Host => host;

    /// <summary>
    /// Trusted server-helper opt-in (never set by any Desktop window): simultaneous logins
    /// of one verified employee may share the runtime when every runtime is mailbox-free.
    /// The scope itself (read-only or actions) is enforced by the spawning Python relay;
    /// here only the binding equality is relaxed across differing session generations of
    /// the same user.
    /// </summary>
    internal bool AllowSharedEmployeeSessions { get; init; }

    public Window CreateWindow() => new(this);

    private static bool Compatible(OpenCodeAssistantRuntime a, OpenCodeAssistantRuntime b) =>
        a.TrustedBaseUri == b.TrustedBaseUri && a.ConfigJson == b.ConfigJson && a.InstructionsMarkdown == b.InstructionsMarkdown &&
        a.ApprovedModels.SetEquals(b.ApprovedModels) && a.WebSearchEndpoint == b.WebSearchEndpoint &&
        a.WebProfile.BlockedHostSuffixes.SequenceEqual(b.WebProfile.BlockedHostSuffixes, StringComparer.Ordinal) &&
        (a.WebProfile with { BlockedHostSuffixes = b.WebProfile.BlockedHostSuffixes }) == b.WebProfile;

    private async Task<OpenCodeBrokerBindResult> AttachAsync(Window window, OpenCodeUserBinding binding, OpenCodeAssistantRuntime runtime, CancellationToken ct)
    {
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (_disposed || window.Ended)
            {
                return OpenCodeBrokerBindResult.Failure(OpenCodeBrokerHostState.Disposed, "relay-disposed", "Window closed.");
            }

            // A new open supersedes its own prior lease only. Never let it replace a peer's runtime.
            if (_attached.Contains(window))
            {
                await ReleaseLockedAsync(window).ConfigureAwait(false);
            }

            if (_attached.Count != 0)
            {
                // Same user, differing login generation: only the trusted server helper may
                // join, and only when neither runtime carries any mailbox intent surface.
                var bindingMatches = host.Binding == binding
                    || (AllowSharedEmployeeSessions && host.Binding is { } owner
                        && (owner with { SessionGeneration = binding.SessionGeneration }) == binding
                        && runtime.MailIntents is null && _runtime?.MailIntents is null);
                if (!bindingMatches || host.State != OpenCodeBrokerHostState.Running || _runtime is null || !Compatible(_runtime, runtime)
                    || (host is OpenCodeBrokerHost concrete && !concrete.HasRunningSession))
                {
                    return OpenCodeBrokerBindResult.Failure(OpenCodeBrokerHostState.Unavailable, "relay-session-conflict", "A different assistant session is active.");
                }

                // A joining window never mutates the working grant or approved prompts;
                // its verified grant is cached per-lease for owner failover only.
            }
            else
            {
                var result = await host.BindAsync(binding, runtime, ct).ConfigureAwait(false);
                if (!result.IsSuccess)
                {
                    return result;
                }

                _runtime = runtime;
                _bound = result;
            }

            _attached.Add(window);
            window.AttachSnapshot(binding, _bound!.WorkingDirectory);
            window.VerifiedHeaders = runtime.HeaderSource.CloneVerified();
            _grantOwner ??= window;
            window.Runtime = _runtime;
            if (ct.IsCancellationRequested || window.Ended)
            {
                await ReleaseLockedAsync(window).ConfigureAwait(false);
                ct.ThrowIfCancellationRequested();
                return OpenCodeBrokerBindResult.Failure(OpenCodeBrokerHostState.Disposed, "relay-disposed", "Window closed.");
            }

            return _bound!;
        }
        finally
        {
            _gate.Release();
        }
    }

    private async Task ReleaseLockedAsync(Window window)
    {
        window.Runtime = null;
        window.AttachSnapshot(null, null);
        window.VerifiedHeaders = null;
        if (!_attached.Remove(window))
        {
            return;
        }

        if (_grantOwner == window)
        {
            _grantOwner = _attached.FirstOrDefault();
            if (_grantOwner is not null)
            {
                _runtime!.HeaderSource.AdoptVerifiedGrant(_grantOwner.VerifiedHeaders!);
                _runtime.MailIntents?.Clear();
            }
        }

        if (_attached.Count != 0)
        {
            return;
        }

        _runtime?.MailIntents?.Invalidate();
        _runtime = null;
        _bound = null;
        await host.RevokeAsync(CancellationToken.None).ConfigureAwait(false);
    }

    public async ValueTask DisposeAsync()
    {
        await _gate.WaitAsync().ConfigureAwait(false);
        try
        {
            if (_disposed)
            {
                return;
            }

            _disposed = true;
            foreach (var client in _attached)
            {
                client.Runtime = null;
                client.AttachSnapshot(null, null);
                client.VerifiedHeaders = null;
            }

            _grantOwner = null;
            _attached.Clear();
            _runtime?.MailIntents?.Invalidate();
            _runtime = null;
            _bound = null;
            await host.DisposeAsync().ConfigureAwait(false);
        }
        finally
        {
            _gate.Release();
        }
    }

    /// <summary>
    /// One WebView's disposable lease on the shared relay. Exposes package metadata for
    /// install decisions only; the physical host is never handed to a coordinator for binding.
    /// </summary>
    public sealed class Window : IOpenCodeAssistantBrokerHost
    {
        private readonly SharedOpenCodeBroker _owner;
        internal volatile OpenCodeAssistantRuntime? Runtime;
        internal volatile bool Ended;
        internal volatile OpenCodeAssistantGrantHeaderSource? VerifiedHeaders;
        private volatile OpenCodeUserBinding? _snapshotBinding;
        private volatile string? _snapshotWorkingDirectory;

        internal Window(SharedOpenCodeBroker owner) => _owner = owner;

        // Expose only package metadata internally to check/install; never pass the physical
        // host to a coordinator to Bind.
        internal OpenCodeBrokerHost? PackageHost => _owner.Host as OpenCodeBrokerHost;

        private bool Active => !Ended && Runtime is not null;

        internal void AttachSnapshot(OpenCodeUserBinding? binding, string? workingDirectory)
        {
            _snapshotBinding = binding;
            _snapshotWorkingDirectory = workingDirectory;
        }

        public OpenCodeBrokerHostState State => Ended
            ? OpenCodeBrokerHostState.Disposed
            : Active ? _owner.Host.State : OpenCodeBrokerHostState.Unbound;

        // Immutable per-window snapshots captured at attach time: a newer peer binding can
        // never leak into this window's view through the mutable physical host properties.
        public OpenCodeUserBinding? Binding => Active ? _snapshotBinding : null;

        public string? WorkingDirectory => Active ? _snapshotWorkingDirectory : null;

        public Task<OpenCodeBrokerBindResult> BindAsync(OpenCodeUserBinding binding, OpenCodeAssistantRuntime runtime, CancellationToken cancellationToken = default) =>
            _owner.AttachAsync(this, binding, runtime, cancellationToken);

        public Task<OpenCodeBrokerBindResult> BindAsync(OpenCodeUserBinding binding, CancellationToken cancellationToken = default) =>
            Task.FromResult(OpenCodeBrokerBindResult.Failure(OpenCodeBrokerHostState.Unavailable, "invalid-assistant-binding", "A verified HUB grant is required."));

        public bool TryValidateBindingEvidence(OpenCodeUserBindingEvidence evidence, out OpenCodeUserBinding? binding, out string? errorCode) =>
            _owner.Host.TryValidateBindingEvidence(evidence, out binding, out errorCode);

        /// <summary>
        /// Refreshes this lease's verified backup after a server-verified grant rotation.
        /// Only the elected grant owner propagates the rotation into the shared runtime.
        /// </summary>
        internal void UpdateVerifiedGrant(OpenCodeAssistantRuntime expected, string grant)
        {
            _owner._gate.Wait();
            try
            {
                if (!Active || !ReferenceEquals(Runtime, expected))
                {
                    return;
                }

                VerifiedHeaders!.UpdateGrant(grant);
                if (_owner._grantOwner == this)
                {
                    expected.HeaderSource.UpdateGrant(grant);
                    expected.MailIntents?.Clear();
                }
            }
            finally
            {
                _owner._gate.Release();
            }
        }

        public async Task RevokeAsync(CancellationToken cancellationToken = default)
        {
            await _owner._gate.WaitAsync().ConfigureAwait(false);
            try
            {
                await _owner.ReleaseLockedAsync(this).ConfigureAwait(false);
            }
            finally
            {
                _owner._gate.Release();
            }
        }

        public Task CloseAsync(CancellationToken cancellationToken = default) => RevokeAsync(cancellationToken);

        public async ValueTask DisposeAsync()
        {
            Ended = true;
            await RevokeAsync().ConfigureAwait(false);
        }

        public bool TryStartApiRequest(
            string bridgeInstanceId,
            OpenCodeValidatedApiRequest request,
            CancellationToken cancellationToken,
            out OpenCodeApiStream? stream,
            out string? errorCode,
            out string? errorMessage)
        {
            _owner._gate.Wait(cancellationToken);
            try
            {
                if (!Active)
                {
                    stream = null;
                    errorCode = "relay-not-ready";
                    errorMessage = "The OpenCode relay is not ready for this user generation.";
                    return false;
                }

                return _owner.Host.TryStartApiRequest(bridgeInstanceId, request, cancellationToken, out stream, out errorCode, out errorMessage);
            }
            finally
            {
                _owner._gate.Release();
            }
        }

        public void RegisterCreatedSession(string bridgeInstanceId, string sessionId)
        {
            _owner._gate.Wait();
            try
            {
                if (Active)
                {
                    _owner.Host.RegisterCreatedSession(bridgeInstanceId, sessionId);
                }
            }
            finally
            {
                _owner._gate.Release();
            }
        }

        public void ForgetSession(string bridgeInstanceId, string sessionId)
        {
            _owner._gate.Wait();
            try
            {
                if (Active)
                {
                    _owner.Host.ForgetSession(bridgeInstanceId, sessionId);
                }
            }
            finally
            {
                _owner._gate.Release();
            }
        }
    }
}
