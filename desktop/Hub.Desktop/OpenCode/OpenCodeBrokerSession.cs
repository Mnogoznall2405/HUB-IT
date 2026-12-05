using System.IO;
using System.Net.Http;
using Hub.AgentIsolation;

namespace Hub.Desktop.OpenCode;

public enum OpenCodeBrokerSessionState
{
    Created,
    Starting,
    Running,
    Shutdown,
    Faulted,
    Disposed,
}

public sealed record OpenCodeBrokerRuntimeOptions
{
    public OpenCodeAssistantRuntime? AssistantRuntime { get; init; }
    /// <summary>
    /// Root of the permanent per-user data tree (for example %ProgramData%\HUB-IT\OpenCode). When null,
    /// the session keeps the fully ephemeral in-profile workspace and in-memory database.
    /// </summary>
    public string? PersistentDataRoot { get; init; }
    internal Func<long, bool>? AllowDocumentExport { get; init; }
    internal Func<long, bool>? AllowAutomaticDocumentExport { get; init; }
    internal Func<string> ResolveDocuments { get; init; } = OpenCodeExportDirectory.ResolveDocuments;
    internal Func<Hub.Desktop.Downloads.DesktopFileLauncher> CreateDocumentLauncher { get; init; } = static () => new();
    internal string DocumentReceiptRoot { get; init; } = Configuration.DesktopPaths.Root;
    public TimeSpan HandshakeTimeout { get; init; } = TimeSpan.FromSeconds(15);
    public TimeSpan ShutdownTimeout { get; init; } = TimeSpan.FromSeconds(8);
}

public interface IOpenCodeBrokerSession : IAsyncDisposable
{
    OpenCodeBrokerSessionState State { get; }
    string WorkingDirectory { get; }
    string? FaultCode { get; }
    Task StartAsync(CancellationToken cancellationToken = default);
    ValueTask<OpenCodeApiStream> StartApiRequestAsync(OpenCodeApiRequestMetadata request, CancellationToken cancellationToken = default);
}

public interface IOpenCodeBrokerSessionFactory
{
    IOpenCodeBrokerSession Create(OpenCodeUserBinding binding, OpenCodeRuntimeArtifactSet artifacts);
}

/// <summary>
/// Owns exactly one sealed runtime copy, AppContainer profile, pipe set, process, and broker.
/// Cleanup is reverse-order and startup failure transfers nothing to the caller.
/// </summary>
public sealed class OpenCodeBrokerSession : IOpenCodeBrokerSession
{
    // top-level runtime directories validated in place and granted read-only instead of being
    // copied into every session profile — see the seal call in Create
    private static readonly IReadOnlySet<string> SessionCopyExcludedTopLevelDirectories =
        new HashSet<string>(StringComparer.Ordinal) { "ocr" };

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

    private readonly OpenCodeBrokerRuntimeOptions _options;
        private readonly AppContainerReadOnlyGrant? _ocrPayloadGrant;
private readonly Func<HttpMessageHandler> _handlerFactory;
    private readonly AppContainerSession _container;
    private readonly IsolatedProcessPipeSet _pipes;
    private readonly IsolatedProcess _process;
    private readonly OpenCodePipeBroker _broker;
    private readonly HttpMessageHandler _handler;
    private readonly FileStream? _runtimeLock;
    private readonly OpenCodeDocumentExport? _documentExport;
    private readonly CancellationTokenSource? _exportLifetime;
    private Task? _exportWorker;
    private int _disposeStarted;

    private OpenCodeBrokerSession(
        OpenCodeBrokerRuntimeOptions options,
        Func<HttpMessageHandler> handlerFactory,
        AppContainerSession container,
        IsolatedProcessPipeSet pipes,
        IsolatedProcess process,
        OpenCodePipeBroker broker,
        HttpMessageHandler handler,
        string workingDirectory,
        FileStream? runtimeLock,
        AppContainerReadOnlyGrant? ocrPayloadGrant,
        OpenCodeDocumentExport? documentExport)
    {
        _options = options;
        _ocrPayloadGrant = ocrPayloadGrant;
        _handlerFactory = handlerFactory;
        _container = container;
        _pipes = pipes;
        _process = process;
        _broker = broker;
        _handler = handler;
        _runtimeLock = runtimeLock;
        _documentExport = documentExport;
        _exportLifetime = documentExport is null ? null : new();
        WorkingDirectory = workingDirectory;
        State = OpenCodeBrokerSessionState.Created;
    }

    public OpenCodeBrokerSessionState State { get; private set; }
    public string WorkingDirectory { get; }
    public string? FaultCode { get; private set; }
    internal bool HasBoundPersistentStorage => _runtimeLock is not null;
    internal string ErrorOutputForDiagnostics => _pipes.GetErrorOutput();
    internal string RuntimeDiagnosticsForTests => $"state={State} broker={_broker.State} brokerFault={_broker.Fault?.GetType().Name}: {_broker.Fault?.Message} processExited={_process.HasExited} exitCode={(_process.HasExited ? _process.ExitCode.ToString() : "running")}";

    public static OpenCodeBrokerSession Create(
        OpenCodeUserBinding binding,
        OpenCodeRuntimeArtifactSet artifacts,
        OpenCodeBrokerRuntimeOptions? options = null,
        Func<HttpMessageHandler>? handlerFactory = null)
    {
        ArgumentNullException.ThrowIfNull(binding);
        ArgumentNullException.ThrowIfNull(artifacts);
        var effectiveOptions = options ?? new OpenCodeBrokerRuntimeOptions();
        handlerFactory ??= () => new OpenCodeEgressHttpMessageHandler();

        AppContainerSession? container = null;
        IsolatedProcessPipeSet? pipes = null;
        IsolatedProcess? process = null;
        OpenCodePipeBroker? broker = null;
        HttpMessageHandler? handler = null;
        FileStream? runtimeLock = null;
        AppContainerReadOnlyGrant? ocrPayloadGrant = null;
        string? persistentUserRoot = null;
        try
        {
            if (effectiveOptions.PersistentDataRoot is not null)
            {
                persistentUserRoot = OpenCodePersistentStorage.PrepareUserRoot(effectiveOptions.PersistentDataRoot, binding);
                // A contender must not touch the ACL while the active runtime holds this lock.
                runtimeLock = OpenCodePersistentStorage.AcquireRuntimeLock(persistentUserRoot);
                OpenCodePersistentStorage.VerifyOrInitializeBinding(persistentUserRoot, binding);
            }

            container = AppContainerSession.Create();
            // the OCR payload (466+ MiB of models/tessdata) is integrity-validated in place by
            // the whole-tree manifest validation and reaches the container through a read-only
            // ACL grant below — copying it into every session profile would multiply session
            // startup cost and disk usage for zero isolation benefit: the container only ever
            // reads those bytes, exactly as the grant permits. excluding it keeps per-session
            // provisioning cost at the pre-OCR baseline whether the feature is enabled or not
            var runtime = container.SealRuntimeCopyReadExecute(artifacts.RuntimeRoot, SessionCopyExcludedTopLevelDirectories);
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

            // The kit carries the OCR payload under the same sealed, manifest-verified runtime root.
            // Point the pinned document-MCP child at those bytes but do not enable OCR here: the
            // existing HUB_DOCUMENTS_OCR_ENABLED host flag remains the explicit opt-in. Wordlists
            // intentionally have no variable; the worker resolves ocr/wordlists from the models path.
            var ocrRoot = Path.Combine(artifacts.RuntimeRoot, "ocr");
            var ocrWorker = Path.Combine(ocrRoot, "worker", "Hub.Documents.Worker.exe");
            var ocrModels = Path.Combine(ocrRoot, "models", "ppocrv5-cyrillic");
            var ocrStructureModels = Path.Combine(ocrRoot, "models", "structure");
            var ocrTessdata = Path.Combine(ocrRoot, "tessdata-fast");
            var ocrTessdataBest = Path.Combine(ocrRoot, "tessdata-best");
            var ocrWordlists = Path.Combine(ocrRoot, "wordlists");
            var ocrManifest = Path.Combine(ocrRoot, "MANIFEST.json");
            if (File.Exists(ocrWorker)
                && Directory.Exists(ocrModels)
                && Directory.Exists(ocrStructureModels)
                && Directory.Exists(ocrTessdata)
                && Directory.Exists(ocrTessdataBest)
                && File.Exists(ocrManifest))
            {
                environment["HUB_DOCUMENTS_OCR_WORKER"] = ocrWorker;
                environment["HUB_DOCUMENTS_OCR_MODELS"] = ocrModels;
                environment["HUB_DOCUMENTS_OCR_STRUCTURE_MODELS"] = ocrStructureModels;
                environment["HUB_DOCUMENTS_OCR_TESSDATA"] = ocrTessdata;
                environment["HUB_DOCUMENTS_OCR_TESSDATA_BEST"] = ocrTessdataBest;
                if (Directory.Exists(ocrWordlists))
                {
                    environment["HUB_DOCUMENTS_OCR_WORDLISTS"] = ocrWordlists;
                }
                // the document-MCP child runs inside this session container and must read the
                // payload in place; one read-only grant replaces the former 466 MiB private copy.
                // the grant is session-scoped and disposed with the session
                ocrPayloadGrant = AppContainerReadOnlyGrant.Grant(container, ocrRoot);
                environment["HUB_DOCUMENTS_OCR_MANIFEST"] = ocrManifest;
                if (!string.IsNullOrWhiteSpace(artifacts.OcrWorkerSha256))
                {
                    environment["HUB_DOCUMENTS_OCR_WORKER_SHA256"] = artifacts.OcrWorkerSha256;
                }
                var ocrEnabled = System.Environment.GetEnvironmentVariable("HUB_DOCUMENTS_OCR_ENABLED");
                if (!string.IsNullOrWhiteSpace(ocrEnabled))
                {
                    environment["HUB_DOCUMENTS_OCR_ENABLED"] = ocrEnabled;
                }
            }

            var allowlist = BaseInitEnvironmentAllowlist.ToList();
            if (environment.ContainsKey("HUB_DOCUMENTS_OCR_WORKER"))
            {
                allowlist.AddRange([
                    "HUB_DOCUMENTS_OCR_WORKER",
                    "HUB_DOCUMENTS_OCR_MODELS",
                    "HUB_DOCUMENTS_OCR_STRUCTURE_MODELS",
                    "HUB_DOCUMENTS_OCR_TESSDATA",
                    "HUB_DOCUMENTS_OCR_TESSDATA_BEST",
                    "HUB_DOCUMENTS_OCR_WORDLISTS",
                    "HUB_DOCUMENTS_OCR_MANIFEST",
                    "HUB_DOCUMENTS_OCR_WORKER_SHA256",
                    "HUB_DOCUMENTS_OCR_ENABLED",
                ]);
            }

            if (!string.IsNullOrWhiteSpace(effectiveOptions.AssistantRuntime?.WebSearchEndpoint))
            {
                environment["HUB_EXA_MCP_ENDPOINT"] = effectiveOptions.AssistantRuntime.WebSearchEndpoint;
                allowlist.Add("HUB_EXA_MCP_ENDPOINT");
            }

            var workingDirectory = Path.Combine(container.WorkspacePath, "project");
            if (persistentUserRoot is not null)
            {
                // The permanent tree lives outside the disposable profile: the SQLite database and the
                // OpenCode project workspace survive restarts and crash recovery through the stock WAL
                // mechanics, and only this exact container SID receives a data grant.
                OpenCodePersistentStorage.GrantContainerAccess(persistentUserRoot, container.PackageSid);
                environment["XDG_DATA_HOME"] = Path.Combine(persistentUserRoot, "data");
                workingDirectory = Path.Combine(persistentUserRoot, "project");
            }
            else
            {
                Directory.CreateDirectory(workingDirectory);
            }

            var arguments = persistentUserRoot is null
                ? new[] { Path.Combine(runtime.RootPath, "pipe-shim.js") }
                : new[] { Path.Combine(runtime.RootPath, "pipe-shim.js"), "--persistent-sqlite" };
            pipes = new IsolatedProcessPipeSet();
            process = IsolatedProcess.Start(new IsolatedProcessLaunchOptions
            {
                Executable = executable,
                Arguments = arguments,
                PersistentWorkspaceRoot = persistentUserRoot,
                WorkingDirectory = workingDirectory,
                EnvironmentVariables = environment,
                Limits = new AgentIsolationLimits
                {
                    // bun plus the pinned document-MCP child need headroom for transient overlap
                    // when a pooled MCP connection is restarted after a failure.
                    ActiveProcessLimit = 8,
                    ProcessMemoryLimitBytes = 1536L * 1024 * 1024,
                    JobMemoryLimitBytes = 2048L * 1024 * 1024,
                    // Agent tasks can legitimately stream and reason for far longer than the
                    // original two-minute smoke-test budget; memory and process count remain capped.
                    PerProcessUserTimeLimit = TimeSpan.FromHours(2),
                    PerJobUserTimeLimit = TimeSpan.FromHours(2),
                },
                AppContainer = container,
                StandardPipes = pipes,
                AppContainerMode = AppContainerIsolationMode.Standard,
            });
            var allowExport = effectiveOptions.AllowDocumentExport;
            var allowAutomaticExport = effectiveOptions.AllowAutomaticDocumentExport;
            var export = persistentUserRoot is not null && effectiveOptions.AssistantRuntime is not null
                && allowExport?.Invoke(binding.HubUserId) == true
                ? new OpenCodeDocumentExport(binding.HubUserId, effectiveOptions.DocumentReceiptRoot,
                    effectiveOptions.ResolveDocuments, () => allowExport(binding.HubUserId),
                    () => allowAutomaticExport?.Invoke(binding.HubUserId) != false,
                    effectiveOptions.CreateDocumentLauncher())
                : null;
            handler = handlerFactory();
            broker = new OpenCodePipeBroker(
                pipes.OutputReader,
                pipes.InputWriter,
                CreateEgressPolicy(effectiveOptions, binding),
                handler,
                () => { try { process.Terminate(); } catch { } },
                new OpenCodePipeBrokerOptions
                {
                    InitEnvironmentAllowlist = allowlist,
                    InitConfigJson = effectiveOptions.AssistantRuntime?.ConfigJson,
                    IsolatedWorkingDirectory = workingDirectory,
                    ApiPolicy = new OpenCodeApiPolicyOptions
                    {
                        ApprovedModels = effectiveOptions.AssistantRuntime?.ApprovedModels ?? new HashSet<string>(StringComparer.Ordinal),
                        EnableQuestionReplies = effectiveOptions.AssistantRuntime is not null,
                    },
                    HandshakeTimeout = effectiveOptions.HandshakeTimeout,
                    ExecutionSucceeded = export is null ? null : export.OnExecutionSucceeded,
                    WebSearchEndpoint = effectiveOptions.AssistantRuntime?.WebSearchEndpoint is { } endpoint ? new Uri(endpoint) : null,
                    EnableWebfetch = effectiveOptions.AssistantRuntime?.WebProfile is { Enabled: true, WebfetchEnabled: true },
                    EgressAuditCallback = OpenCodeWebfetchAuditClient.Create(effectiveOptions.AssistantRuntime),
                });
            var session = new OpenCodeBrokerSession(
                effectiveOptions,
                handlerFactory,
                container,
                pipes,
                process,
                broker,
                handler,
                OpenCodeApiPolicy.NormalizeDirectory(workingDirectory),
                runtimeLock,
                ocrPayloadGrant,
                export);
            runtimeLock = null;
            ocrPayloadGrant = null;
            return session;
        }
        catch
        {
            try { broker?.DisposeAsync().AsTask().Wait(TimeSpan.FromSeconds(3)); } catch { }
            try { process?.Dispose(); } catch { }
            try { pipes?.Dispose(); } catch { }
            try { handler?.Dispose(); } catch { }
            try { runtimeLock?.Dispose(); } catch { }
            try { ocrPayloadGrant?.Dispose(); } catch { }
            try { container?.Dispose(); } catch { }
            throw;
        }
    }

    public async Task StartAsync(CancellationToken cancellationToken = default)
    {
        if (State is OpenCodeBrokerSessionState.Faulted or OpenCodeBrokerSessionState.Disposed)
        {
            throw new InvalidOperationException("The OpenCode broker session cannot be restarted after failure or disposal.");
        }

        State = OpenCodeBrokerSessionState.Starting;
        try
        {
            await _broker.StartAsync(cancellationToken).ConfigureAwait(false);
            State = OpenCodeBrokerSessionState.Running;
            if (_documentExport is not null)
            {
                var lifetime = _exportLifetime!.Token;
                _exportWorker = Task.Run(() => _documentExport.RunAsync(_broker, lifetime));
            }
        }
        catch (Exception exception)
        {
            State = OpenCodeBrokerSessionState.Faulted;
            FaultCode = exception is OpenCodePipeBrokerException brokerException ? brokerException.Code : "startup-failed";
            throw;
        }
    }

    internal void RegisterRestoredSession(string sessionId, string? parentSessionId) =>
        _broker.RegisterRestoredSession(sessionId, parentSessionId);

    internal ValueTask<OpenCodeApiStream> ReplyToWebPermissionAsync(
        OpenCodeApiRequestMetadata request, OpenCodeWebPermission displayed, CancellationToken cancellationToken) =>
        _broker.ReplyToWebPermissionAsync(request, displayed, cancellationToken);

    public ValueTask<OpenCodeApiStream> StartApiRequestAsync(OpenCodeApiRequestMetadata request, CancellationToken cancellationToken = default)
    {
        if (State != OpenCodeBrokerSessionState.Running || _broker.State != OpenCodePipeBrokerState.Running)
        {
            throw new InvalidOperationException("The OpenCode broker session is not ready.");
        }

        if (_documentExport is not null && request.Path.EndsWith("/hub-document", StringComparison.Ordinal)
            && OpenCodeApiPolicy.TryValidate(request.Method, request.Path, request.Headers, request.Body,
                WorkingDirectory, new(), out var validated, out _)
            && validated!.SessionId is { } sessionId
            && _broker.IsFamilySession(sessionId)
            && OpenCodeDocumentAction.TryParse(request.Body, out var action))
        {
            var cancellation = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, _exportLifetime!.Token);
            var token = cancellation.Token;
            var status = Task.Run(() => _documentExport.RunAction(_broker, sessionId, action, token), token);
            _ = status.ContinueWith(_ => cancellation.Dispose(), CancellationToken.None,
                TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
            return ValueTask.FromResult(OpenCodePipeBroker.CreateDocumentActionResponse(status, () =>
            {
                try { cancellation.Cancel(); } catch (ObjectDisposedException) { }
            }));
        }

        return _broker.StartApiRequestAsync(request, cancellationToken);
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposeStarted, 1) != 0)
        {
            return;
        }

        var failures = new List<Exception>();
        _documentExport?.Revoke();
        _exportLifetime?.Cancel();
        try
        {
            using var shutdownCancellation = new CancellationTokenSource(_options.ShutdownTimeout);
            await _broker.ShutdownAsync().WaitAsync(shutdownCancellation.Token).ConfigureAwait(false);
        }
        catch (Exception exception)
        {
            failures.Add(exception);
        }

        try { await _broker.DisposeAsync().AsTask().WaitAsync(_options.ShutdownTimeout).ConfigureAwait(false); } catch (Exception exception) { failures.Add(exception); }
        if (_exportWorker is not null)
        {
            try { await _exportWorker.WaitAsync(_options.ShutdownTimeout).ConfigureAwait(false); }
            catch (OperationCanceledException) when (_exportLifetime!.IsCancellationRequested) { }
            catch (Exception exception) { failures.Add(exception); }
        }
        _exportLifetime?.Dispose();
        try { _process.Dispose(); } catch (Exception exception) { failures.Add(exception); }
        try { _pipes.Dispose(); } catch (Exception exception) { failures.Add(exception); }
        try { _handler.Dispose(); } catch (Exception exception) { failures.Add(exception); }
        try { _runtimeLock?.Dispose(); } catch (Exception exception) { failures.Add(exception); }
        try { _ocrPayloadGrant?.Dispose(); } catch (Exception exception) { failures.Add(exception); }
        try { _container.Dispose(); } catch (Exception exception) { failures.Add(exception); }
        State = OpenCodeBrokerSessionState.Disposed;
        if (failures.Count == 1)
        {
            throw failures[0];
        }

        if (failures.Count > 1)
        {
            throw new AggregateException("Multiple OpenCode broker session resources failed to dispose.", failures);
        }
    }

    private static IOpenCodeEgressPolicy CreateEgressPolicy(OpenCodeBrokerRuntimeOptions options, OpenCodeUserBinding binding)
    {
        // A missing assistant runtime is deliberately fail-closed: the shim also requires an
        // explicit configuration, so no hidden fallback provider or network path can appear here.
        var policy = options.AssistantRuntime?.EgressPolicy ?? new ExactUriEgressPolicy([]);
        return options.AssistantRuntime is { WebProfile.Enabled: true, WebProfile.WebfetchEnabled: true } runtime
            ? new OpenCodeWebfetchRateLimitPolicy(
                policy,
                binding.HubUserId,
                runtime.WebProfile.PerUserHourlyLimit,
                OpenCodeWebfetchAuditClient.CreateAuthorizationCheck(runtime))
            : policy;
    }
}

public interface IOpenCodeAssistantBrokerSessionFactory : IOpenCodeBrokerSessionFactory
{
    IOpenCodeBrokerSession Create(
        OpenCodeUserBinding binding,
        OpenCodeRuntimeArtifactSet artifacts,
        OpenCodeAssistantRuntime assistantRuntime);
}

public sealed class DefaultOpenCodeBrokerSessionFactory : IOpenCodeAssistantBrokerSessionFactory
{
    private readonly OpenCodeBrokerRuntimeOptions _options;

    public DefaultOpenCodeBrokerSessionFactory(OpenCodeBrokerRuntimeOptions? options = null)
    {
        _options = options ?? new OpenCodeBrokerRuntimeOptions();
    }

    public IOpenCodeBrokerSession Create(OpenCodeUserBinding binding, OpenCodeRuntimeArtifactSet artifacts)
    {
        return OpenCodeBrokerSession.Create(binding, artifacts, _options);
    }

    public IOpenCodeBrokerSession Create(
        OpenCodeUserBinding binding,
        OpenCodeRuntimeArtifactSet artifacts,
        OpenCodeAssistantRuntime assistantRuntime)
    {
        ArgumentNullException.ThrowIfNull(assistantRuntime);
        return OpenCodeBrokerSession.Create(binding, artifacts, _options with { AssistantRuntime = assistantRuntime });
    }
}
