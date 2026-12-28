namespace Hub.AgentIsolation;

/// <summary>
/// Bounded asynchronous write pump for protocol frames. Logical-stream cancellation is only
/// permitted before a frame is accepted; accepted frames are written completely or fault the session.
/// </summary>
internal sealed class PipeFrameWritePump : IAsyncDisposable
{
    private readonly PipeFrameWriter _writer;
    private readonly AsyncByteQuota _frameSlots;
    private readonly AsyncByteQuota _totalBytes;
    private readonly int _perStreamBytes;
    private readonly int _promptBytes;
    private readonly TimeSpan? _writeTimeout;
    private readonly Action? _writeStalled;
    private readonly object _sync = new();
    private readonly Queue<PendingWrite> _queue = new();
    private readonly Dictionary<(byte Namespace, uint StreamId), AsyncByteQuota> _streamQuotas = new();
    private readonly TaskCompletionSource _completion = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private bool _pumpActive;
    private bool _accepting = true;
    private bool _admissionClosing;
    private Exception? _fault;

    public PipeFrameWritePump(PipeFrameWriter writer, int maxQueuedFrames, int maxQueuedBytes, int maxQueuedBytesPerStream, TimeSpan? writeTimeout = null, Action? writeStalled = null)
    {
        _writer = writer ?? throw new ArgumentNullException(nameof(writer));
        if (maxQueuedFrames <= 0)
        {
            throw new ArgumentOutOfRangeException(nameof(maxQueuedFrames));
        }

        if (maxQueuedBytes <= 0)
        {
            throw new ArgumentOutOfRangeException(nameof(maxQueuedBytes));
        }

        if (maxQueuedBytesPerStream <= 0 || maxQueuedBytesPerStream > maxQueuedBytes)
        {
            throw new ArgumentOutOfRangeException(nameof(maxQueuedBytesPerStream));
        }

        _frameSlots = new AsyncByteQuota(maxQueuedFrames);
        _totalBytes = new AsyncByteQuota(maxQueuedBytes);
        _perStreamBytes = maxQueuedBytesPerStream;
        _promptBytes = maxQueuedBytesPerStream == OpenCodePipeBrokerOptions.DefaultWriteBytesPerStream
            ? Math.Min(maxQueuedBytes, PipeFrameCodec.MaxPromptFrameBytes) : maxQueuedBytesPerStream;
        if (writeTimeout <= TimeSpan.Zero)
        {
            throw new ArgumentOutOfRangeException(nameof(writeTimeout));
        }

        _writeTimeout = writeTimeout;
        _writeStalled = writeStalled;
    }

    public Task Completion => _completion.Task;

    public async ValueTask<PipeFrameWriteReceipt> EnqueueAsync(PipeFrame frame, CancellationToken cancellationToken = default, bool allowDuringClose = false)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (!allowDuringClose && AdmissionClosing)
        {
            throw new InvalidOperationException("The pipe frame write pump is closing to new stream frames.");
        }

        var frameBytes = checked(9 + frame.Payload.Length);
        if (frameBytes > frame.WriteLimit)
        {
            throw new InvalidDataException($"Pipe frame is {frameBytes} bytes; the maximum is {frame.WriteLimit}.");
        }

        var streamLimit = frame.IsPrompt && frame.Type == PipeFrameType.Request ? _promptBytes : _perStreamBytes;
        if (frameBytes > streamLimit)
        {
            throw new InvalidDataException("Pipe frame exceeds the per-stream write queue allowance by itself.");
        }

        var immutableFrame = frame with { Payload = frame.Payload.ToArray() };
        var streamQuota = GetStreamQuota(immutableFrame, streamLimit);
        var frameSlotAcquired = false;
        var streamAcquired = false;
        var totalAcquired = false;
        try
        {
            await _frameSlots.AcquireAsync(1, cancellationToken).ConfigureAwait(false);
            frameSlotAcquired = true;
            await streamQuota.AcquireAsync(frameBytes, cancellationToken).ConfigureAwait(false);
            streamAcquired = true;
            await _totalBytes.AcquireAsync(frameBytes, cancellationToken).ConfigureAwait(false);
            totalAcquired = true;

            var pending = new PendingWrite(immutableFrame, frameBytes, streamQuota, _totalBytes, _frameSlots);
            cancellationToken.ThrowIfCancellationRequested();
            lock (_sync)
            {
                ThrowIfUnavailableNoLock();
                if (_admissionClosing && !allowDuringClose)
                {
                    throw new InvalidOperationException("The pipe frame write pump is closing to new stream frames.");
                }

                _queue.Enqueue(pending);
                if (!_pumpActive)
                {
                    _pumpActive = true;
                    _ = Task.Run(PumpAsync);
                }
            }

            return new PipeFrameWriteReceipt(pending.Completion);
        }
        catch
        {
            if (frameSlotAcquired)
            {
                _frameSlots.Release(1);
            }

            if (totalAcquired)
            {
                _totalBytes.Release(frameBytes);
            }

            if (streamAcquired)
            {
                streamQuota.Release(frameBytes);
            }

            throw;
        }
    }

    public bool AdmissionClosing
    {
        get
        {
            lock (_sync)
            {
                return _admissionClosing;
            }
        }
    }

    public void CloseAdmission()
    {
        lock (_sync)
        {
            _admissionClosing = true;
        }
    }

    public async ValueTask DisposeAsync()
    {
        lock (_sync)
        {
            _accepting = false;
            CompleteIfIdleNoLock();
        }

        await Completion.ConfigureAwait(false);
    }

    internal int StreamQuotaCount
    {
        get
        {
            lock (_sync)
            {
                return _streamQuotas.Count;
            }
        }
    }

    public void ReleaseStream(PipeFrameWriteStreamNamespace streamNamespace, uint streamId)
    {
        lock (_sync)
        {
            // Stream identifiers are never reused within a broker namespace. Pending writes keep their
            // quota object alive by reference, so eviction here bounds metadata without changing accounting.
            _streamQuotas.Remove(((byte)streamNamespace, streamId));
        }
    }

    private AsyncByteQuota GetStreamQuota(PipeFrame frame, int streamLimit)
    {
        var key = ((byte)GetStreamNamespace(frame.Type), frame.StreamId);
        lock (_sync)
        {
            if (!_streamQuotas.TryGetValue(key, out var quota))
            {
                quota = new AsyncByteQuota(streamLimit);
                _streamQuotas[key] = quota;
            }

            return quota;
        }
    }

    private static PipeFrameWriteStreamNamespace GetStreamNamespace(PipeFrameType type)
    {
        return type is PipeFrameType.EgressResponseStart or PipeFrameType.EgressResponseData or PipeFrameType.EgressResponseEnd or PipeFrameType.EgressError
            ? PipeFrameWriteStreamNamespace.Egress
            : PipeFrameWriteStreamNamespace.ControlAndApi;
    }

    private async Task PumpAsync()
    {
        for (;;)
        {
            PendingWrite pending;
            lock (_sync)
            {
                if (_queue.Count == 0)
                {
                    _pumpActive = false;
                    CompleteIfIdleNoLock();
                    return;
                }

                pending = _queue.Dequeue();
            }

            try
            {
                var writeTask = _writer.WriteAsync(pending.Frame, CancellationToken.None).AsTask();
                if (_writeTimeout is { } timeout)
                {
                    var completed = await Task.WhenAny(writeTask, Task.Delay(timeout)).ConfigureAwait(false);
                    if (!ReferenceEquals(completed, writeTask))
                    {
                        var timeoutException = new TimeoutException("A pipe frame write exceeded the physical write timeout; the protocol stream is unrecoverably desynchronized.");
                        pending.Release();
                        pending.Completion.TrySetException(timeoutException);
                        try
                        {
                            _writeStalled?.Invoke();
                        }
                        catch
                        {
                            // Peer cleanup failure must not hide the write timeout.
                        }

                        // The physical write cannot be cancelled after bytes may have been emitted.
                        // It is still a live task-owned operation after the protocol timeout, so observe
                        // a late fault instead of leaving an unobserved task exception behind.
                        _ = writeTask.ContinueWith(
                            completed => { _ = completed.Exception; },
                            CancellationToken.None,
                            TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously,
                            TaskScheduler.Default);
                        Fault(timeoutException);
                        return;
                    }
                }

                await writeTask.ConfigureAwait(false);
                pending.Release();
                pending.Completion.TrySetResult();
            }
            catch (Exception exception)
            {
                pending.Release();
                pending.Completion.TrySetException(exception);
                Fault(exception);
                return;
            }
        }
    }

    private void Fault(Exception exception)
    {
        List<PendingWrite> pendingWrites;
        lock (_sync)
        {
            if (_fault is null)
            {
                _fault = exception;
            }

            _accepting = false;
            pendingWrites = _queue.ToList();
            _queue.Clear();
            _completion.TrySetException(_fault);
        }

        foreach (var pending in pendingWrites)
        {
            pending.Release();
            pending.Completion.TrySetException(exception);
        }
    }

    private void ThrowIfUnavailableNoLock()
    {
        if (_fault is not null)
        {
            throw new InvalidOperationException("The pipe frame write pump is faulted.", _fault);
        }

        if (!_accepting)
        {
            throw new InvalidOperationException("The pipe frame write pump is no longer accepting frames.");
        }
    }

    private void CompleteIfIdleNoLock()
    {
        if (!_accepting && !_pumpActive && _queue.Count == 0 && _fault is null)
        {
            _completion.TrySetResult();
        }
    }

    private sealed class PendingWrite
    {
        private readonly AsyncByteQuota _streamQuota;
        private readonly AsyncByteQuota _totalQuota;
        private readonly AsyncByteQuota _frameSlots;

        public PendingWrite(PipeFrame frame, int frameBytes, AsyncByteQuota streamQuota, AsyncByteQuota totalQuota, AsyncByteQuota frameSlots)
        {
            Frame = frame;
            FrameBytes = frameBytes;
            _streamQuota = streamQuota;
            _totalQuota = totalQuota;
            _frameSlots = frameSlots;
        }

        public PipeFrame Frame { get; }
        public int FrameBytes { get; }
        public TaskCompletionSource Completion { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public void Release()
        {
            _frameSlots.Release(1);
            _totalQuota.Release(FrameBytes);
            _streamQuota.Release(FrameBytes);
        }
    }

    private sealed class AsyncByteQuota
    {
        private readonly object _sync = new();
        private readonly LinkedList<WaitingAcquire> _waiters = new();
        private int _available;

        public AsyncByteQuota(int available)
        {
            Capacity = available;
            _available = available;
        }

        private int Capacity { get; }

        public bool IsIdle
        {
            get
            {
                lock (_sync)
                {
                    return _available == Capacity && _waiters.Count == 0;
                }
            }
        }

        public async ValueTask AcquireAsync(int amount, CancellationToken cancellationToken)
        {
            if (amount <= 0)
            {
                throw new ArgumentOutOfRangeException(nameof(amount));
            }

            WaitingAcquire? waiter = null;
            LinkedListNode<WaitingAcquire>? node = null;
            lock (_sync)
            {
                if (_waiters.Count == 0 && amount <= _available)
                {
                    _available -= amount;
                    return;
                }

                cancellationToken.ThrowIfCancellationRequested();
                waiter = new WaitingAcquire(amount);
                node = _waiters.AddLast(waiter);
                waiter.Node = node;
            }

            if (!cancellationToken.CanBeCanceled)
            {
                await waiter.Completion.Task.ConfigureAwait(false);
                return;
            }

            using var registration = cancellationToken.Register(() =>
            {
                lock (_sync)
                {
                    if (waiter.Node is not null)
                    {
                        _waiters.Remove(waiter.Node);
                        waiter.Node = null;
                        waiter.Completion.TrySetCanceled(cancellationToken);
                        ReleaseWaitersNoLock();
                    }
                }
            });
            await waiter.Completion.Task.ConfigureAwait(false);
        }

        public void Release(int amount)
        {
            lock (_sync)
            {
                _available = checked(_available + amount);
                ReleaseWaitersNoLock();
            }
        }

        private void ReleaseWaitersNoLock()
        {
            while (_waiters.First is { } first && first.Value.Amount <= _available)
            {
                _waiters.RemoveFirst();
                first.Value.Node = null;
                _available -= first.Value.Amount;
                first.Value.Completion.TrySetResult();
            }
        }

        private sealed class WaitingAcquire
        {
            public WaitingAcquire(int amount)
            {
                Amount = amount;
            }

            public int Amount { get; }
            public LinkedListNode<WaitingAcquire>? Node { get; set; }
            public TaskCompletionSource Completion { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        }
    }
}

internal readonly struct PipeFrameWriteReceipt
{
    internal PipeFrameWriteReceipt(TaskCompletionSource completion)
    {
        Completion = completion.Task;
    }

    public Task Completion { get; }
}

internal enum PipeFrameWriteStreamNamespace : byte
{
    ControlAndApi = 1,
    Egress = 2,
}
