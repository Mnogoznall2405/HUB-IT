namespace Hub.AgentIsolation;

public sealed partial class OpenCodePipeBroker : IAsyncDisposable
{
    private readonly Stream _shimOutputStream;
    private readonly Stream _shimInputStream;
    private readonly bool _leaveOpen;
    private readonly PipeFrameReader _reader;
    private readonly PipeFrameWritePump _writePump;
    private readonly IOpenCodeEgressPolicy _egressPolicy;
    private readonly OpenCodeEgressExecutor _egressExecutor;
    private readonly Action? _peerTerminator;
    private readonly OpenCodePipeBrokerOptions _options;
    private readonly OpenCodeSessionFamilyTracker _sessionFamily = new();
    private readonly OpenCodeUploadProvenanceTracker _uploadProvenance = new();
    private readonly object _sync = new();
    private readonly CancellationTokenSource _sessionCancellation = new();
    private readonly SemaphoreSlim _apiLifecycleLock = new(1, 1);
    private readonly SemaphoreSlim _shutdownLock = new(1, 1);
    private readonly TaskCompletionSource _readyCompletion = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly TaskCompletionSource _sessionCompletion = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly Dictionary<uint, ApiStreamState> _apiStreams = new();
    private readonly Dictionary<uint, CanceledApiStreamState> _canceledApiStreams = new();
    private readonly Queue<uint> _canceledApiStreamOrder = new();
    private readonly Dictionary<uint, EgressStreamState> _egressStreams = new();
    private uint _lastEgressStreamId;
    private long _bufferedEgressBodyBytes;
    private OpenCodePipeBrokerState _state;
    private Exception? _fault;
    private bool _startAttempted;
    private bool _shutdownFrameAttempted;
    private bool _disposeStarted;
    private bool _peerTerminationRequested;
    private uint _nextApiStreamId;
    private DateTimeOffset _ingressWindowStartedAt = DateTimeOffset.UtcNow;
    private int _ingressFramesInWindow;
    private long _ingressBytesInWindow;
    private Task? _readLoopTask;
    private Task? _writePumpMonitorTask;

    public OpenCodePipeBroker(
        Stream shimOutputStream,
        Stream shimInputStream,
        IOpenCodeEgressPolicy egressPolicy,
        HttpMessageHandler httpMessageHandler,
        Action? peerTerminator = null,
        OpenCodePipeBrokerOptions? options = null)
        : this(shimOutputStream, shimInputStream, egressPolicy, httpMessageHandler, peerTerminator, options, leaveOpen: false)
    {
    }

    internal OpenCodePipeBroker(
        Stream shimOutputStream,
        Stream shimInputStream,
        IOpenCodeEgressPolicy egressPolicy,
        HttpMessageHandler httpMessageHandler,
        Action? peerTerminator,
        OpenCodePipeBrokerOptions? options,
        bool leaveOpen)
    {
        _shimOutputStream = shimOutputStream ?? throw new ArgumentNullException(nameof(shimOutputStream));
        _shimInputStream = shimInputStream ?? throw new ArgumentNullException(nameof(shimInputStream));
        _egressPolicy = egressPolicy ?? throw new ArgumentNullException(nameof(egressPolicy));
        ArgumentNullException.ThrowIfNull(httpMessageHandler);
        _peerTerminator = peerTerminator;
        _leaveOpen = leaveOpen;
        var validatedOptions = options ?? new OpenCodePipeBrokerOptions();
        validatedOptions.Validate();
        _options = validatedOptions with
        {
            InitEnvironmentAllowlist = validatedOptions.InitEnvironmentAllowlist.ToArray(),
        };
        _options.Validate();
        _reader = new PipeFrameReader(_shimOutputStream);
        _writePump = new PipeFrameWritePump(
            new PipeFrameWriter(_shimInputStream),
            _options.MaxQueuedWriteFrames,
            _options.MaxQueuedWriteBytes,
            _options.MaxQueuedWriteBytesPerStream,
            _options.ControlWriteTimeout,
            _peerTerminator);
        _egressExecutor = new OpenCodeEgressExecutor(httpMessageHandler, _writePump, disposeHandler: false, auditCallback: _options.EgressAuditCallback);
        _state = OpenCodePipeBrokerState.Created;
    }

    public OpenCodePipeBrokerState State
    {
        get
        {
            lock (_sync)
            {
                return _state;
            }
        }
    }

    public Exception? Fault
    {
        get
        {
            lock (_sync)
            {
                return _fault;
            }
        }
    }

    internal Task SessionCompletion => _sessionCompletion.Task;

    internal Task ReadLoopCompletion => _readLoopTask ?? Task.CompletedTask;
    internal int WritePumpStreamQuotaCount => _writePump.StreamQuotaCount;
    internal int CanceledApiStreamCount
    {
        get
        {
            lock (_sync)
            {
                return _canceledApiStreams.Count;
            }
        }
    }

    public async Task StartAsync(CancellationToken cancellationToken = default)
    {
        lock (_sync)
        {
            ThrowIfDisposedNoLock();
            if (_startAttempted)
            {
                throw new InvalidOperationException("The broker start handshake can be attempted only once.");
            }

            if (_state != OpenCodePipeBrokerState.Created)
            {
                throw new InvalidOperationException("The broker cannot be started after shutdown or faulting has begun.");
            }

            _startAttempted = true;
            _state = OpenCodePipeBrokerState.Starting;
            _readLoopTask = Task.Run(ReadLoopAsync);
            _writePumpMonitorTask = Task.Run(MonitorWritePumpAsync);
        }

        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        deadline.CancelAfter(_options.HandshakeTimeout);
        try
        {
            var initPayload = OpenCodePipeBrokerProtocol.SerializeInit(_options.InitEnvironmentAllowlist, _options.InitConfigJson);
            var receipt = await _writePump.EnqueueAsync(new PipeFrame(PipeFrameType.Init, 0, initPayload), deadline.Token).ConfigureAwait(false);
            await receipt.Completion.WaitAsync(deadline.Token).ConfigureAwait(false);
            await _readyCompletion.Task.WaitAsync(deadline.Token).ConfigureAwait(false);
        }
        catch (Exception exception)
        {
            // A shim whose init/ready handshake fails can never become a valid protocol peer:
            // protocol v2 permits exactly one handshake attempt. Ownership of that failed peer
            // therefore stays with the broker even when the write side timed out or the caller
            // cancelled the wait, otherwise a hung child would survive indefinitely.
            FaultSession(exception, terminatePeer: true);
            throw;
        }
    }

    public async Task ShutdownAsync(CancellationToken cancellationToken = default)
    {
        await _shutdownLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            await _apiLifecycleLock.WaitAsync(cancellationToken).ConfigureAwait(false);
            try
            {
                ShutdownWork work;
                lock (_sync)
                {
                    if (_state is OpenCodePipeBrokerState.Faulted or OpenCodePipeBrokerState.Disposed || _shutdownFrameAttempted)
                    {
                        return;
                    }

                    _shutdownFrameAttempted = true;
                    _writePump.CloseAdmission();
                    work = StopStreamsForShutdownNoLock();
                    if (_state == OpenCodePipeBrokerState.Created)
                    {
                        _state = OpenCodePipeBrokerState.Shutdown;
                        _sessionCompletion.TrySetResult();
                        return;
                    }

                    _state = OpenCodePipeBrokerState.Shutdown;
                }

                CompleteShutdownWork(work);
                _sessionCancellation.Cancel();
                try
                {
                    using var timeout = new CancellationTokenSource(_options.ControlWriteTimeout);
                    var receipt = await _writePump.EnqueueAsync(
                        new PipeFrame(PipeFrameType.Shutdown, 0, ReadOnlyMemory<byte>.Empty),
                        timeout.Token,
                        allowDuringClose: true).ConfigureAwait(false);
                    await receipt.Completion.WaitAsync(timeout.Token).ConfigureAwait(false);
                    _sessionCompletion.TrySetResult();
                }
                catch (Exception exception)
                {
                    var failure = new OpenCodePipeBrokerException(
                        "write-failed",
                        "The Shutdown frame could not be written within the control timeout.",
                        exception);
                    FaultSession(failure, terminatePeer: false, faultAfterShutdown: true);
                    throw failure;
                }
                finally
                {
                    _sessionCancellation.Cancel();
                }
            }
            finally
            {
                _apiLifecycleLock.Release();
            }
        }
        finally
        {
            _shutdownLock.Release();
        }
    }

    public async ValueTask DisposeAsync()
    {
        lock (_sync)
        {
            if (_disposeStarted)
            {
                return;
            }

            _disposeStarted = true;
        }

        try
        {
            await ShutdownAsync().ConfigureAwait(false);
        }
        catch
        {
            // Disposal must remain idempotent and must not hide the original session fault.
        }

        lock (_sync)
        {
            _state = OpenCodePipeBrokerState.Disposed;
        }

        _sessionCancellation.Cancel();
        if (!_leaveOpen)
        {
            _shimOutputStream.Dispose();
            _shimInputStream.Dispose();
        }

        try
        {
            await _writePump.DisposeAsync().ConfigureAwait(false);
        }
        catch
        {
            // A faulted physical pipe has already faulted the session through the write-pump monitor.
        }

        if (_readLoopTask is not null)
        {
            try
            {
                await _readLoopTask.WaitAsync(_options.ControlWriteTimeout).ConfigureAwait(false);
            }
            catch
            {
                // Process lifetime ownership is intentionally outside this first broker slice.
            }
        }

        if (_writePumpMonitorTask is not null)
        {
            try
            {
                await _writePumpMonitorTask.WaitAsync(_options.ControlWriteTimeout).ConfigureAwait(false);
            }
            catch
            {
                // The monitor only reports faults already represented by the session state.
            }
        }

        _sessionCompletion.TrySetResult();
        _sessionCancellation.Dispose();
        _apiLifecycleLock.Dispose();
        _shutdownLock.Dispose();
    }

    private async Task ReadLoopAsync()
    {
        try
        {
            for (;;)
            {
                var frame = await _reader.ReadAsync(_sessionCancellation.Token).ConfigureAwait(false);
                if (frame is null)
                {
                    HandleEndOfInput();
                    return;
                }

                try
                {
                    AccountIngressFrame(frame.Value);
                    HandleFrame(frame.Value);
                }
                catch (Exception exception)
                {
                    FaultSession(exception, terminatePeer: true);
                    return;
                }
            }
        }
        catch (OperationCanceledException) when (IsStopping())
        {
        }
        catch (Exception exception)
        {
            FaultSession(exception, terminatePeer: true);
        }
    }

    private void AccountIngressFrame(PipeFrame frame)
    {
        // Every shim-to-host frame consumes both a frame slot and its five-byte frame header plus payload.
        // Zero-length keepalive/control frames therefore cannot be used as an unaccounted read-loop CPU drain.
        var now = DateTimeOffset.UtcNow;
        if (now - _ingressWindowStartedAt >= _options.IngressAccountingWindow)
        {
            _ingressWindowStartedAt = now;
            _ingressFramesInWindow = 0;
            _ingressBytesInWindow = 0;
        }

        _ingressFramesInWindow++;
        _ingressBytesInWindow += frame.Payload.Length + 5L;
        if (_ingressFramesInWindow > _options.MaxIngressFramesPerWindow
            || _ingressBytesInWindow > _options.MaxIngressBytesPerWindow)
        {
            throw new OpenCodePipeBrokerException("ingress-rate-limit", "The shim exceeded the broker ingress frame or byte rate allowance.");
        }
    }

    private void HandleFrame(PipeFrame frame)
    {
        if (!_readyCompletion.Task.IsCompletedSuccessfully && frame.Type != PipeFrameType.Ready)
        {
            throw new OpenCodePipeBrokerException("protocol-fatal", "The shim sent a frame before completing the protocol handshake.");
        }

        switch (frame.Type)
        {
            case PipeFrameType.Ready:
                HandleReady(frame);
                return;
            case PipeFrameType.ResponseStart:
            case PipeFrameType.ResponseData:
            case PipeFrameType.ResponseEnd:
                HandleApiResponseFrame(frame);
                return;
            case PipeFrameType.Error:
                HandleErrorFrame(frame);
                return;
            case PipeFrameType.EgressRequestStart:
                HandleEgressRequestStart(frame);
                return;
            case PipeFrameType.EgressRequestData:
                HandleEgressRequestData(frame);
                return;
            case PipeFrameType.EgressRequestEnd:
                HandleEgressRequestEnd(frame);
                return;
            case PipeFrameType.EgressCancel:
                HandleEgressCancel(frame);
                return;
            default:
                throw new OpenCodePipeBrokerException("protocol-fatal", $"The shim sent {frame.Type}, which is not valid in the host-to-shim direction.");
        }
    }

    private void HandleReady(PipeFrame frame)
    {
        if (frame.StreamId != 0)
        {
            throw new OpenCodePipeBrokerException("protocol-fatal", "The Ready frame must use control stream zero.");
        }

        OpenCodePipeBrokerProtocol.ValidateReady(frame.Payload);
        lock (_sync)
        {
            if (_state != OpenCodePipeBrokerState.Starting || _readyCompletion.Task.IsCompleted)
            {
                throw new OpenCodePipeBrokerException("protocol-fatal", "The shim sent a duplicate or out-of-state Ready frame.");
            }

            _state = OpenCodePipeBrokerState.Running;
            _readyCompletion.TrySetResult();
        }
    }

    private void HandleEndOfInput()
    {
        if (IsStopping())
        {
            return;
        }

        FaultSession(new EndOfStreamException("The shim output pipe ended before all active protocol streams completed."), terminatePeer: true);
    }

    private async Task MonitorWritePumpAsync()
    {
        try
        {
            await _writePump.Completion.ConfigureAwait(false);
        }
        catch (Exception exception)
        {
            FaultSession(
                new OpenCodePipeBrokerException("write-failed", "The shared shim pipe write pump failed.", exception),
                terminatePeer: false);
        }
    }

    private void FaultSession(Exception fault, bool terminatePeer, bool faultAfterShutdown = false)
    {
        List<ApiStreamState> apiStates;
        List<EgressStreamState> egressStates;
        var invokeTerminator = false;
        lock (_sync)
        {
            if (_state is OpenCodePipeBrokerState.Faulted or OpenCodePipeBrokerState.Disposed
                || (!faultAfterShutdown && _state == OpenCodePipeBrokerState.Shutdown))
            {
                return;
            }

            _state = OpenCodePipeBrokerState.Faulted;
            _fault = fault;
            apiStates = _apiStreams.Values.ToList();
            _apiStreams.Clear();
            _canceledApiStreams.Clear();
            egressStates = _egressStreams.Values.ToList();
            _egressStreams.Clear();
            _readyCompletion.TrySetException(fault);
            _sessionCompletion.TrySetException(fault);
            if (terminatePeer && !_peerTerminationRequested)
            {
                _peerTerminationRequested = true;
                invokeTerminator = true;
            }
        }

        foreach (var stream in apiStates)
        {
            stream.Fail(fault);
        }

        foreach (var stream in egressStates)
        {
            stream.CancelExecution();
        }

        _sessionCancellation.Cancel();
        if (invokeTerminator)
        {
            try
            {
                _peerTerminator?.Invoke();
            }
            catch
            {
                // Peer cleanup failure must not replace the protocol fault that caused it.
            }
        }
    }

    private bool IsStopping()
    {
        lock (_sync)
        {
            return _state is OpenCodePipeBrokerState.Shutdown or OpenCodePipeBrokerState.Faulted or OpenCodePipeBrokerState.Disposed;
        }
    }

    private void ThrowIfDisposedNoLock()
    {
        if (_disposeStarted || _state == OpenCodePipeBrokerState.Disposed)
        {
            throw new ObjectDisposedException(nameof(OpenCodePipeBroker));
        }
    }

    private void ThrowIfNotRunningNoLock()
    {
        ThrowIfDisposedNoLock();
        if (_state != OpenCodePipeBrokerState.Running)
        {
            throw new InvalidOperationException("The OpenCode pipe broker is not running.");
        }
    }

    private ShutdownWork StopStreamsForShutdownNoLock()
    {
        var apiStates = _apiStreams.Values.ToList();
        _apiStreams.Clear();
        _canceledApiStreams.Clear();
        var egressStates = _egressStreams.Values.ToList();
        _egressStreams.Clear();
        return new ShutdownWork(apiStates, egressStates);
    }

    private static void CompleteShutdownWork(ShutdownWork work)
    {
        foreach (var stream in work.ApiStreams)
        {
            stream.CancelComplete();
        }

        foreach (var stream in work.EgressStreams)
        {
            stream.CancelExecution();
        }
    }

    private void QueueFrame(PipeFrame frame)
    {
        _ = Task.Run(async () =>
        {
            try
            {
                using var timeout = new CancellationTokenSource(_options.ControlWriteTimeout);
                var receipt = await _writePump.EnqueueAsync(frame, timeout.Token).ConfigureAwait(false);
                await receipt.Completion.WaitAsync(timeout.Token).ConfigureAwait(false);
            }
            catch (Exception exception)
            {
                if (!IsStopping())
                {
                    FaultSession(
                        new OpenCodePipeBrokerException("write-failed", "A broker control or error frame could not be written.", exception),
                        terminatePeer: false);
                }
            }
        });
    }

    private sealed record ShutdownWork(
        IReadOnlyList<ApiStreamState> ApiStreams,
        IReadOnlyList<EgressStreamState> EgressStreams);
}
