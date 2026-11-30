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
    public int? MockLlmPort { get; init; }
    public OpenCodeAssistantRuntime? AssistantRuntime { get; init; }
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
    private int _disposeStarted;

    private OpenCodeBrokerSession(
        OpenCodeBrokerRuntimeOptions options,
        Func<HttpMessageHandler> handlerFactory,
        AppContainerSession container,
        IsolatedProcessPipeSet pipes,
        IsolatedProcess process,
        OpenCodePipeBroker broker,
        HttpMessageHandler handler,
        string workingDirectory)
    {
        _options = options;
        _handlerFactory = handlerFactory;
        _container = container;
        _pipes = pipes;
        _process = process;
        _broker = broker;
        _handler = handler;
        WorkingDirectory = workingDirectory;
        State = OpenCodeBrokerSessionState.Created;
    }

    public OpenCodeBrokerSessionState State { get; private set; }
    public string WorkingDirectory { get; }
    public string? FaultCode { get; private set; }

    public static OpenCodeBrokerSession Create(
        OpenCodeUserBinding binding,
        OpenCodeRuntimeArtifactSet artifacts,
        OpenCodeBrokerRuntimeOptions? options = null,
        Func<HttpMessageHandler>? handlerFactory = null)
    {
        ArgumentNullException.ThrowIfNull(binding);
        ArgumentNullException.ThrowIfNull(artifacts);
        var effectiveOptions = options ?? new OpenCodeBrokerRuntimeOptions();
        effectiveOptions = effectiveOptions with
        {
            MockLlmPort = effectiveOptions.MockLlmPort is >= 1 and <= 65535 ? effectiveOptions.MockLlmPort : null,
        };
        handlerFactory ??= () => new OpenCodeEgressHttpMessageHandler();

        AppContainerSession? container = null;
        IsolatedProcessPipeSet? pipes = null;
        IsolatedProcess? process = null;
        OpenCodePipeBroker? broker = null;
        HttpMessageHandler? handler = null;
        try
        {
            container = AppContainerSession.Create();
            var runtime = container.SealRuntimeCopyReadExecute(artifacts.RuntimeRoot);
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
            var allowlist = BaseInitEnvironmentAllowlist.ToList();
            if (effectiveOptions.MockLlmPort is int mockPort)
            {
                // Explicit test/development composition only. Production OpenCodeBrokerHost creates options without a mock port.
                environment["OPENCODE_MOCK_PORT"] = mockPort.ToString(System.Globalization.CultureInfo.InvariantCulture);
                allowlist.Add("OPENCODE_MOCK_PORT");
            }

            var workingDirectory = Path.Combine(container.WorkspacePath, "project");
            Directory.CreateDirectory(workingDirectory);
            pipes = new IsolatedProcessPipeSet();
            process = IsolatedProcess.Start(new IsolatedProcessLaunchOptions
            {
                Executable = executable,
                Arguments = [Path.Combine(runtime.RootPath, "pipe-shim.js")],
                WorkingDirectory = workingDirectory,
                EnvironmentVariables = environment,
                Limits = new AgentIsolationLimits
                {
                    ActiveProcessLimit = 4,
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
            handler = handlerFactory();
            broker = new OpenCodePipeBroker(
                pipes.OutputReader,
                pipes.InputWriter,
                CreateEgressPolicy(effectiveOptions),
                handler,
                () => { try { process.Terminate(); } catch { } },
                new OpenCodePipeBrokerOptions
                {
                    InitEnvironmentAllowlist = allowlist,
                    InitConfigJson = effectiveOptions.AssistantRuntime?.ConfigJson,
                    HandshakeTimeout = effectiveOptions.HandshakeTimeout,
                });
            return new OpenCodeBrokerSession(
                effectiveOptions,
                handlerFactory,
                container,
                pipes,
                process,
                broker,
                handler,
                OpenCodeRelayRequestValidator.NormalizeDirectory(workingDirectory));
        }
        catch
        {
            try { broker?.DisposeAsync().AsTask().Wait(TimeSpan.FromSeconds(3)); } catch { }
            try { process?.Dispose(); } catch { }
            try { pipes?.Dispose(); } catch { }
            try { handler?.Dispose(); } catch { }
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
        }
        catch (Exception exception)
        {
            State = OpenCodeBrokerSessionState.Faulted;
            FaultCode = exception is OpenCodePipeBrokerException brokerException ? brokerException.Code : "startup-failed";
            throw;
        }
    }

    public ValueTask<OpenCodeApiStream> StartApiRequestAsync(OpenCodeApiRequestMetadata request, CancellationToken cancellationToken = default)
    {
        if (State != OpenCodeBrokerSessionState.Running || _broker.State != OpenCodePipeBrokerState.Running)
        {
            throw new InvalidOperationException("The OpenCode broker session is not ready.");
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
        try { _process.Dispose(); } catch (Exception exception) { failures.Add(exception); }
        try { _pipes.Dispose(); } catch (Exception exception) { failures.Add(exception); }
        try { _handler.Dispose(); } catch (Exception exception) { failures.Add(exception); }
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

    private static IOpenCodeEgressPolicy CreateEgressPolicy(OpenCodeBrokerRuntimeOptions options)
    {
        if (options.AssistantRuntime is not null)
        {
            return options.AssistantRuntime.EgressPolicy;
        }

        if (options.MockLlmPort is not int port)
        {
            return new ExactUriEgressPolicy([]);
        }

        return new ExactUriEgressPolicy([
            new OpenCodeEgressRule
            {
                Scheme = "http",
                Host = "127.0.0.1",
                Port = port,
                Methods = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "POST" },
                ExactPaths = new HashSet<string>(StringComparer.Ordinal) { "/v1/chat/completions" },
                ExactQuery = string.Empty,
                AllowedRequestHeaders = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "content-type", "accept", "user-agent" },
                NetworkScope = OpenCodeEgressNetworkScope.PrivateNetworkAllowed,
                MaxRequestBodyBytes = 1024 * 1024,
                MaxResponseBodyBytes = 1024 * 1024,
                TotalTimeout = TimeSpan.FromSeconds(30),
                InjectedHeaders = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase),
            },
        ]);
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

