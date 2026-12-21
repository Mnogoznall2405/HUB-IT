using System.IO;
using System.Net.Http;
using System.Text;
using System.Threading.Channels;
using Hub.AgentIsolation;
using Hub.Desktop.Diagnostics;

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
    /// <summary>
    /// Managed owner-policy gate for unattended automatic export only. Explicit manual
    /// open/reveal/save actions must remain available as the manual-download-only path.
    /// </summary>
    internal Func<long, bool>? AllowDocumentExport { get; init; }
    /// <summary>
    /// Headless server helper opt-out: no document export object is constructed at all,
    /// so no shell/file open, reveal or save path can exist for a server-side runtime.
    /// </summary>
    internal bool SharedServerMode { get; init; }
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
    internal static bool IsOcrEnabled(string? setting, bool packaged) =>
        setting is null ? packaged : setting == "1" || setting.Equals("true", StringComparison.OrdinalIgnoreCase);

    // top-level runtime directories validated in place and granted read-only instead of being
    // copied into every session profile — see the seal call in Create
    // OrdinalIgnoreCase: artifact validation accepts the tree case-insensitively (Windows
    // semantics), so the exclusion must match case-insensitively too. A case-only rename of the
    // ocr directory must never cause the payload to be copied into the outer assistant container.
    private static readonly IReadOnlySet<string> SessionCopyExcludedTopLevelDirectories =
        new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "ocr" };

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
    private readonly Func<HttpMessageHandler> _handlerFactory;
    private readonly AppContainerSession _container;
    private readonly IsolatedProcessPipeSet _pipes;
    private readonly IsolatedProcess _process;
    private readonly OpenCodePipeBroker _broker;
    private readonly HttpMessageHandler _handler;
    private readonly FileStream? _runtimeLock;
    private readonly BrokeredOcrPipeServer? _ocrPipeServer;
    private readonly IDisposable? _ocrExecutor;
    private readonly OpenCodeDocumentExport? _documentExport;
    private readonly CancellationTokenSource? _exportLifetime;
    private Task? _exportWorker;
    private int _disposeStarted;
    private int _sharedExportBusy;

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
        BrokeredOcrPipeServer? ocrPipeServer,
        IDisposable? ocrExecutor,
        OpenCodeDocumentExport? documentExport)
    {
        _options = options;
        _ocrPipeServer = ocrPipeServer;
        _ocrExecutor = ocrExecutor;
        _handlerFactory = handlerFactory;
        _container = container;
        _pipes = pipes;
        _process = process;
        _broker = broker;
        _handler = handler;
        _runtimeLock = runtimeLock;
        _documentExport = documentExport;
        _exportLifetime = documentExport is not null || options.SharedServerMode ? new() : null;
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
        BrokeredOcrPipeServer? ocrPipeServer = null;
        IDisposable? ocrExecutor = null;
        string? persistentUserRoot = null;
        var phaseErrorMark = "opencode_bind_session_error";
        try
        {
            if (effectiveOptions.PersistentDataRoot is not null)
            {
                phaseErrorMark = "opencode_bind_storage_error";
                DesktopPerfBench.Mark("opencode_bind_storage_start");
                persistentUserRoot = OpenCodePersistentStorage.PrepareUserRoot(effectiveOptions.PersistentDataRoot, binding);
                // A contender must not touch the ACL while the active runtime holds this lock.
                runtimeLock = OpenCodePersistentStorage.AcquireRuntimeLock(persistentUserRoot);
                OpenCodePersistentStorage.VerifyOrInitializeBinding(persistentUserRoot, binding);
                DesktopPerfBench.Mark("opencode_bind_storage_end");
                phaseErrorMark = "opencode_bind_session_error";
            }

            phaseErrorMark = "opencode_bind_appcontainer_error";
            DesktopPerfBench.Mark("opencode_bind_appcontainer_start");
            container = AppContainerSession.Create();
            DesktopPerfBench.Mark("opencode_bind_appcontainer_end");
            // The OCR payload is pinned at bind and verified on first use by the broker-side
            // executor. It must not be copied into or ACL-granted to the outer assistant container:
            // keeping it excluded preserves the pre-OCR provisioning cost and, more importantly,
            // prevents the in-container document host from reaching worker/model bytes directly.
            phaseErrorMark = "opencode_bind_copy_seal_error";
            DesktopPerfBench.Mark("opencode_bind_copy_seal_start");
            var runtime = container.SealRuntimeCopyReadExecute(artifacts.RuntimeRoot, SessionCopyExcludedTopLevelDirectories);
            if (artifacts.DownloadManifestPath is { } manifestPath)
            {
                // The per-user download cache is writable. Validate the actual session copy before launch.
                OpenCodeRuntimeArtifactValidator.ValidateDownloadedSessionCopy(runtime.RootPath, manifestPath);
            }
            DesktopPerfBench.Mark("opencode_bind_copy_seal_end");
            phaseErrorMark = "opencode_bind_session_error";
            if (effectiveOptions.AssistantRuntime is { } assistantRuntime)
            {
                // Corporate instructions cross the AppContainer boundary through the freshly sealed
                // runtime copy, exactly like pipe-shim.js and the document-MCP host. Writing after
                // sealing lets the new file inherit the copy's read/execute ACL; it is outside both
                // the model-visible project workspace and the persistent mutable data tree.
                var instructionsPath = Path.Combine(runtime.RootPath, OpenCodeAssistantRuntime.InstructionsFileName);
                File.WriteAllText(instructionsPath, assistantRuntime.InstructionsMarkdown, new UTF8Encoding(encoderShouldEmitUTF8Identifier: false));
                effectiveOptions = effectiveOptions with
                {
                    AssistantRuntime = assistantRuntime.WithInstructionsFile(instructionsPath),
                };
            }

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

            // Variant A broker-mediated OCR: the in-container document host never receives worker,
            // model, tessdata or manifest paths and never receives an ACL grant to that payload.
            // With OCR enabled, the trusted broker exposes exactly one fixed-shape
            // invocation operation over a session ACL-restricted named pipe. The pipe carries input
            // bytes and page/profile parameters only; this executor alone owns worker paths, model
            // grants and argv construction, and launches every worker in a fresh sibling AppContainer.
            // If the pinned broker-side payload is incomplete or fails validation there is no direct
            // in-container fallback: OCR remains unavailable/fail-closed for this session.
            var ocrRoot = artifacts.DownloadManifestPath is null
                ? Path.Combine(artifacts.RuntimeRoot, "ocr")
                : artifacts.SeparateOcrRoot;
            var ocrSetting = System.Environment.GetEnvironmentVariable("HUB_DOCUMENTS_OCR_ENABLED");
            if (ocrRoot is not null && IsOcrEnabled(ocrSetting, OpenCodeKitIdentity.ExpectedKitId.Length > 0))
            {
                phaseErrorMark = "opencode_bind_ocr_error";
                DesktopPerfBench.Mark("opencode_bind_ocr_start");
                // Bind pins the manifest. The first OCR invocation copies and verifies the
                // worker tree, keeping that cost off the ordinary assistant startup path.
                // Provisioning remains fail-closed for OCR only, with no direct in-container
                // fallback; the copy is still re-verified against the pinned manifest whenever it
                // runs. A structurally absent payload exposes no pipe at all, exactly as before.
                var lazyOcrExecutor = LazyBrokeredOcrExecutor.TryCreate(ocrRoot, artifacts.OcrModelManifestSha256, artifacts.OcrTreePins);
                if (lazyOcrExecutor is not null)
                {
                    ocrExecutor = lazyOcrExecutor;
                    ocrPipeServer = BrokeredOcrPipeServer.Create(container, lazyOcrExecutor.ExecuteAsync);
                    environment["HUB_DOCUMENTS_OCR_ENABLED"] = "1";
                    environment["HUB_DOCUMENTS_OCR_BROKER_PIPE"] = ocrPipeServer.PipeName;
                }

                DesktopPerfBench.Mark("opencode_bind_ocr_end");
                phaseErrorMark = "opencode_bind_session_error";
            }

            var allowlist = BaseInitEnvironmentAllowlist.ToList();
            if (environment.ContainsKey("HUB_DOCUMENTS_OCR_ENABLED"))
            {
                allowlist.AddRange([
                    "HUB_DOCUMENTS_OCR_ENABLED",
                    "HUB_DOCUMENTS_OCR_BROKER_PIPE",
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
                phaseErrorMark = "opencode_bind_storage_grant_error";
                DesktopPerfBench.Mark("opencode_bind_storage_grant_start");
                OpenCodePersistentStorage.GrantContainerAccess(persistentUserRoot, container.PackageSid);
                DesktopPerfBench.Mark("opencode_bind_storage_grant_end");
                phaseErrorMark = "opencode_bind_session_error";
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
            phaseErrorMark = "opencode_bind_process_error";
            DesktopPerfBench.Mark("opencode_bind_process_start");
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
            DesktopPerfBench.Mark("opencode_bind_process_end");
            phaseErrorMark = "opencode_bind_session_error";
            var allowExport = effectiveOptions.AllowDocumentExport;
            var allowAutomaticExport = effectiveOptions.AllowAutomaticDocumentExport;
            // The export object must exist even when the managed owner policy denies unattended
            // automatic export: explicit open/reveal/save actions are manual-download-only
            // operations and are authorized again by session-family ownership inside the action path.
            var export = !effectiveOptions.SharedServerMode && persistentUserRoot is not null && effectiveOptions.AssistantRuntime is not null
                ? new OpenCodeDocumentExport(binding.HubUserId, effectiveOptions.DocumentReceiptRoot,
                    effectiveOptions.ResolveDocuments, () => allowExport?.Invoke(binding.HubUserId) == true,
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
                    BindMailIntentAsync = effectiveOptions.AssistantRuntime?.MailIntents is { } mailIntents ? mailIntents.BindAsync : null,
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
                ocrPipeServer,
                ocrExecutor,
                export);
            runtimeLock = null;
            ocrPipeServer = null;
            ocrExecutor = null;
            return session;
        }
        catch
        {
            DesktopPerfBench.Mark(phaseErrorMark);
            try { broker?.DisposeAsync().AsTask().Wait(TimeSpan.FromSeconds(3)); } catch { }
            try { process?.Dispose(); } catch { }
            try { pipes?.Dispose(); } catch { }
            try { handler?.Dispose(); } catch { }
            try { runtimeLock?.Dispose(); } catch { }
            try { ocrPipeServer?.DisposeAsync().AsTask().Wait(TimeSpan.FromSeconds(5)); } catch { }
            try { ocrExecutor?.Dispose(); } catch { }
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
            DesktopPerfBench.Mark("opencode_bind_pipe_start");
            await _broker.StartAsync(cancellationToken).ConfigureAwait(false);
            DesktopPerfBench.Mark("opencode_bind_pipe_ready");
            State = OpenCodeBrokerSessionState.Running;
            if (_documentExport is not null)
            {
                var lifetime = _exportLifetime!.Token;
                _exportWorker = Task.Run(() => _documentExport.RunAsync(_broker, lifetime));
            }
        }
        catch (Exception exception)
        {
            DesktopPerfBench.Mark("opencode_bind_pipe_error");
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

        // Headless shared server only: a hub-export request rewritten by the trusted server host
        // is the one verified document retrieval path. No shell open/reveal, no disk file, exactly
        // one in-flight export per broker; every failure is an empty 409 without a single byte.
        if (_options.SharedServerMode && request.Path.EndsWith("/hub-document", StringComparison.Ordinal))
        {
            if (!OpenCodeApiPolicy.TryValidate(request.Method, request.Path, request.Headers, request.Body,
                    WorkingDirectory, new(), out var checkedRequest, out _)
                || checkedRequest!.SessionId is not { } sharedSessionId
                || !_broker.IsFamilySession(sharedSessionId)
                || !OpenCodeDocumentAction.TryParse(request.Body, out var exportAction)
                || exportAction.Action != "save"
                || Interlocked.Exchange(ref _sharedExportBusy, 1) != 0)
            {
                return ValueTask.FromResult(OpenCodePipeBroker.CreateDocumentActionResponse(Task.FromResult(409), static () => { }));
            }

            return ValueTask.FromResult(StartVerifiedExport(sharedSessionId, exportAction, cancellationToken));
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
            var outcome = Task.Run(() => _documentExport.RunAction(_broker, sessionId, action, token), token);
            _ = outcome.ContinueWith(_ => cancellation.Dispose(), CancellationToken.None,
                TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
            return ValueTask.FromResult(OpenCodePipeBroker.CreateDocumentActionResponse(outcome, () =>
            {
                try { cancellation.Cancel(); } catch (ObjectDisposedException) { }
            }));
        }

        return _broker.StartApiRequestAsync(request, cancellationToken);
    }

    /// <summary>
    /// The one verified retrieval path of the headless shared server: re-read the completed tool
    /// result through the broker, revalidate size/SHA-256/passive content of the exact downloaded
    /// bytes entirely in memory, and only then release a single payload chunk to the caller. No
    /// disk file, shell open or reveal can exist here; any failure yields an empty 409.
    /// </summary>
    private OpenCodeApiStream StartVerifiedExport(string sessionId, OpenCodeDocumentAction action, CancellationToken cancellationToken)
    {
        var cancellation = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, _exportLifetime?.Token ?? CancellationToken.None);
        cancellation.CancelAfter(TimeSpan.FromSeconds(30));
        var token = cancellation.Token;
        var channel = Channel.CreateBounded<byte[]>(1);
        var response = new TaskCompletionSource<OpenCodeApiResponseMetadata>(TaskCreationOptions.RunContinuationsAsynchronously);
        var outcome = Task.Run(async () =>
        {
            try
            {
                byte[]? payload = null;
                var result = await OpenCodeDocumentResults.ReadSuccessfulResultAsync(
                    _broker, sessionId, action.MessageId, action.ToolId, token).ConfigureAwait(false);
                if (result is { } document
                    && !document.Name.EndsWith(".eml", StringComparison.OrdinalIgnoreCase)
                    && _broker.IsFamilySession(sessionId))
                {
                    await using var source = await _broker.StartDocumentDownloadAsync(document.Name, token).ConfigureAwait(false);
                    using var bytes = new MemoryStream((int)document.Size);
                    if (await OpenCodeDocumentExport.CopyVerifiedAsync(source, document, bytes, token).ConfigureAwait(false)
                        && _broker.IsFamilySession(sessionId))
                    {
                        payload = bytes.ToArray();
                    }
                }

                token.ThrowIfCancellationRequested();
                if (payload is not null)
                {
                    response.TrySetResult(new OpenCodeApiResponseMetadata(200, "",
                        [new KeyValuePair<string, string>("content-type", "application/octet-stream")]));
                    channel.Writer.TryWrite(payload);
                }
                else
                {
                    response.TrySetResult(new OpenCodeApiResponseMetadata(409, "", []));
                }
            }
            catch (Exception)
            {
                response.TrySetResult(new OpenCodeApiResponseMetadata(409, "", []));
            }
            finally
            {
                channel.Writer.TryComplete();
                cancellation.Dispose();
                Interlocked.Exchange(ref _sharedExportBusy, 0);
            }
        });
        return new OpenCodeApiStream(0, response.Task, channel.Reader, outcome, () =>
        {
            try { cancellation.Cancel(); } catch (ObjectDisposedException) { }
        });
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposeStarted, 1) != 0)
        {
            return;
        }

        var failures = new List<Exception>();
        try
        {
            if (_ocrPipeServer is not null)
                await _ocrPipeServer.DisposeAsync().AsTask().WaitAsync(_options.ShutdownTimeout).ConfigureAwait(false);
        }
        catch (Exception exception) { failures.Add(exception); }
        _documentExport?.Revoke();
        _exportLifetime?.Cancel();
        try
        {
            using var shutdownCancellation = new CancellationTokenSource(_options.ShutdownTimeout);
            await _broker.ShutdownAsync().WaitAsync(shutdownCancellation.Token).ConfigureAwait(false);
            // ShutdownAsync only writes the frame. Give the shim its bounded cleanup window to
            // release the scheduler lease before disposing the job forcibly stops the process.
            if (_broker.State == OpenCodePipeBrokerState.Shutdown)
                await _process.WaitForExitAsync(TimeSpan.FromMilliseconds(1500), shutdownCancellation.Token).ConfigureAwait(false);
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
        try { _ocrExecutor?.Dispose(); } catch (Exception exception) { failures.Add(exception); }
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
