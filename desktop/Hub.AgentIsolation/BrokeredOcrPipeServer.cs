using System.ComponentModel;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Principal;

namespace Hub.AgentIsolation;

/// <summary>
/// Session-scoped, ACL-restricted named-pipe listener exposing exactly one fixed-shape operation:
/// broker-mediated execution of the pinned OCR worker. It is not a generic process or command
/// channel. The server runs outside the assistant AppContainer; clients inside that container can
/// connect because the pipe DACL explicitly grants only the session package SID in addition to
/// the creating user/system.
/// </summary>
public sealed record BrokeredOcrPipeExecution(byte[] OutputBytes, int WorkerExitCode);

public sealed class BrokeredOcrPipeServer : IAsyncDisposable
{
    private const int MaxConcurrentConnections = 4;
    // Exactly one spare listener instance: all four workers may be busy while one replacement
    // instance is already listening. The bound remains tight; queued connects still time out below.
    private const int MaxPipeInstances = MaxConcurrentConnections + 1;
    private static readonly TimeSpan InputTransferTimeout = TimeSpan.FromSeconds(30);
    private static readonly TimeSpan ResponseWriteTimeout = TimeSpan.FromSeconds(30);
    private static readonly TimeSpan InstanceRetryInitialDelay = TimeSpan.FromMilliseconds(50);
    private static readonly TimeSpan InstanceRetryMaximumDelay = TimeSpan.FromMilliseconds(500);

    private readonly Func<BrokeredOcrRequest, byte[], CancellationToken, Task<BrokeredOcrPipeExecution>> _executor;
    private readonly CancellationTokenSource _lifetime = new();
    private readonly SemaphoreSlim _connectionSlots = new(MaxConcurrentConnections, MaxConcurrentConnections);
    private readonly object _sync = new();
    private readonly List<Task> _connections = new();
    private readonly Task _acceptLoop;
    private readonly string _packageSid;
    private int _disposeStarted;

    private BrokeredOcrPipeServer(
        string pipeName,
        string packageSid,
        Func<BrokeredOcrRequest, byte[], CancellationToken, Task<BrokeredOcrPipeExecution>> executor)
    {
        PipeName = pipeName;
        _executor = executor;
        _packageSid = packageSid;
        var firstPipe = CreatePipeInstance(pipeName, packageSid);
        _acceptLoop = Task.Run(() => AcceptLoopAsync(firstPipe));
    }

    public string PipeName { get; }

    internal Task Completion => _acceptLoop;

    public static BrokeredOcrPipeServer Create(
        AppContainerSession container,
        Func<BrokeredOcrRequest, byte[], CancellationToken, Task<BrokeredOcrPipeExecution>> executor)
    {
        ArgumentNullException.ThrowIfNull(container);
        ArgumentNullException.ThrowIfNull(executor);
        var pipeName = "hub-ocr-" + Guid.NewGuid().ToString("N");
        return new BrokeredOcrPipeServer(pipeName, container.PackageSid, executor);
    }

    private async Task AcceptLoopAsync(NamedPipeServerStream firstPipe)
    {
        NamedPipeServerStream? pipe = firstPipe;
        while (!_lifetime.IsCancellationRequested)
        {
            try
            {
                pipe ??= await CreateReplacementPipeInstanceAsync(_lifetime.Token).ConfigureAwait(false);
                var listening = pipe;
                await listening.WaitForConnectionAsync(_lifetime.Token).ConfigureAwait(false);
                pipe = null;
                TrackConnection(Task.Run(() => HandleConnectionAsync(listening)));
            }
            catch (OperationCanceledException) when (_lifetime.IsCancellationRequested)
            {
                try { pipe?.Dispose(); } catch { }
                break;
            }
            catch
            {
                // A broken or refused instance must never be the end of the session listener.
                // Drop only that instance, back off briefly, and recreate the single replacement.
                try { pipe?.Dispose(); } catch { }
                pipe = null;
                try { await Task.Delay(InstanceRetryInitialDelay, _lifetime.Token).ConfigureAwait(false); }
                catch (OperationCanceledException) when (_lifetime.IsCancellationRequested) { }
            }
        }
    }

    private async Task<NamedPipeServerStream> CreateReplacementPipeInstanceAsync(CancellationToken cancellationToken)
    {
        var delay = InstanceRetryInitialDelay;
        for (;;)
        {
            cancellationToken.ThrowIfCancellationRequested();
            try
            {
                return CreatePipeInstance(PipeName, _packageSid);
            }
            catch
            {
                // Instance creation can transiently fail while all bounded instances are still
                // tearing down. Keep the listener alive with capped backoff; never spin and never
                // create more than MaxPipeInstances kernel instances.
                await Task.Delay(delay, cancellationToken).ConfigureAwait(false);
                delay = delay < InstanceRetryMaximumDelay ? delay + delay : InstanceRetryMaximumDelay;
            }
        }
    }

    private async Task HandleConnectionAsync(NamedPipeServerStream pipe)
    {
        var slotAcquired = false;
        // The input deadline starts at accept time, not after a connection slot becomes free:
        // otherwise clients queued behind four busy workers could hold spare instances forever.
        using var inputTransferTimeout = new CancellationTokenSource(InputTransferTimeout);
        using var inputReadCancellation = CancellationTokenSource.CreateLinkedTokenSource(
            _lifetime.Token,
            inputTransferTimeout.Token);
        try
        {
            VerifyConnectedClient(pipe);
            await _connectionSlots.WaitAsync(inputReadCancellation.Token).ConfigureAwait(false);
            slotAcquired = true;

            BrokeredOcrRequest request;
            byte[] input;
            var headerLength = await BrokeredOcrWire.ReadLengthAsync(pipe, inputReadCancellation.Token).ConfigureAwait(false);
            var header = await BrokeredOcrWire.ReadExactAsync(pipe, headerLength, inputReadCancellation.Token).ConfigureAwait(false);
            request = BrokeredOcrWire.ParseRequest(header);
            if (request.InputLength > int.MaxValue)
                throw new BrokeredOcrException("input-too-large", "The OCR input exceeds the fixed broker budget.");

            input = await BrokeredOcrWire.ReadExactAsync(pipe, checked((int)request.InputLength), inputReadCancellation.Token).ConfigureAwait(false);

            using var requestCancellation = CancellationTokenSource.CreateLinkedTokenSource(_lifetime.Token);
            using var monitorCancellation = new CancellationTokenSource();
            var monitor = MonitorDisconnectAsync(pipe, monitorCancellation.Token, requestCancellation);
            BrokeredOcrPipeExecution execution;
            try
            {
                execution = await _executor(request, input, requestCancellation.Token).ConfigureAwait(false);
                if (execution.OutputBytes.Length == 0 || execution.OutputBytes.LongLength > BrokeredOcrWire.MaxOutputBytes)
                    throw new BrokeredOcrException("output-invalid", "The OCR executor produced no bounded result output.");
            }
            finally
            {
                monitorCancellation.Cancel();
                try { await monitor.ConfigureAwait(false); } catch { }
            }

            var output = execution.OutputBytes;
            var response = BrokeredOcrWire.SerializeResponse(execution.WorkerExitCode, output.LongLength);
            // Writing a bounded response must also be bounded in time; otherwise a client that
            // never reads after submitting a valid request could retain a connection slot forever.
            using var responseWriteTimeout = new CancellationTokenSource(ResponseWriteTimeout);
            using var responseWriteCancellation = CancellationTokenSource.CreateLinkedTokenSource(
                requestCancellation.Token,
                responseWriteTimeout.Token);
            await pipe.WriteAsync(BrokeredOcrWire.LengthPrefix(response.Length), responseWriteCancellation.Token).ConfigureAwait(false);
            await pipe.WriteAsync(response, responseWriteCancellation.Token).ConfigureAwait(false);
            await pipe.WriteAsync(output, responseWriteCancellation.Token).ConfigureAwait(false);
            await pipe.FlushAsync(responseWriteCancellation.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (inputTransferTimeout.IsCancellationRequested && !_lifetime.IsCancellationRequested)
        {
            await TryWriteErrorAsync(pipe, new BrokeredOcrException("input-transfer-timeout", "The brokered OCR input did not arrive within the fixed transfer budget.")).ConfigureAwait(false);
        }
        catch (Exception exception) when (exception is not OperationCanceledException)
        {
            await TryWriteErrorAsync(pipe, exception).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (_lifetime.IsCancellationRequested)
        {
        }
        finally
        {
            try { pipe.Dispose(); } catch { }
            if (slotAcquired)
            {
                _connectionSlots.Release();
            }
        }
    }

    private void VerifyConnectedClient(NamedPipeServerStream pipe)
    {
        try
        {
            if (!NativeMethods.GetNamedPipeClientProcessId(pipe.SafePipeHandle, out var clientProcessId))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "GetNamedPipeClientProcessId failed.");
            }

            AppContainerTokenVerifier.VerifyPipeClientProcess(clientProcessId, _packageSid);
        }
        catch (Exception exception) when (exception is not BrokeredOcrException)
        {
            throw new BrokeredOcrException("client-container-mismatch", "The brokered OCR pipe client is not the exact session AppContainer.");
        }
    }

    private async Task TryWriteErrorAsync(NamedPipeServerStream pipe, Exception exception)
    {
        if (!pipe.IsConnected || _lifetime.IsCancellationRequested) return;
        try
        {
            var code = exception is BrokeredOcrException brokered ? brokered.Code : "ocr-executor-failed";
            var message = exception is BrokeredOcrException ? exception.Message : "The brokered OCR invocation failed.";
            var payload = BrokeredOcrWire.SerializeError(code, message);
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            await pipe.WriteAsync(BrokeredOcrWire.LengthPrefix(payload.Length), timeout.Token).ConfigureAwait(false);
            await pipe.WriteAsync(payload, timeout.Token).ConfigureAwait(false);
            await pipe.FlushAsync(timeout.Token).ConfigureAwait(false);
        }
        catch
        {
            // The peer may already be gone; listener teardown must remain best effort.
        }
    }

    private static async Task MonitorDisconnectAsync(
        NamedPipeServerStream pipe,
        CancellationToken monitorToken,
        CancellationTokenSource requestCancellation)
    {
        try
        {
            var probe = new byte[1];
            _ = await pipe.ReadAsync(probe, monitorToken).ConfigureAwait(false);
            // Any completion before the executor finishes is abnormal for this fixed one-shot
            // protocol: EOF means disconnect; a byte means the peer appended unsanctioned data.
            requestCancellation.Cancel();
        }
        catch (OperationCanceledException) when (monitorToken.IsCancellationRequested)
        {
        }
        catch
        {
            requestCancellation.Cancel();
        }
    }

    private void TrackConnection(Task task)
    {
        lock (_sync)
        {
            _connections.RemoveAll(item => item.IsCompleted);
            _connections.Add(task);
        }
    }

    private static NamedPipeServerStream CreatePipeInstance(string pipeName, string packageSid)
    {
        if (!OperatingSystem.IsWindows()) throw new PlatformNotSupportedException("Brokered OCR named pipes require Windows.");
        var userSid = WindowsIdentity.GetCurrent().User?.Value
            ?? throw new InvalidOperationException("The broker Windows user SID is unavailable.");
        // DACL: protected, full control only for SYSTEM and the broker user. The container package
        // receives only FILE_GENERIC_READ|FILE_WRITE_DATA (0x12008b). FILE_GENERIC_WRITE is not
        // granted: it includes FILE_APPEND_DATA, the same bit as FILE_CREATE_PIPE_INSTANCE, and would
        // let the container inject rogue server instances. SACL: low mandatory label.
        var sddl = $"D:P(A;;FA;;;SY)(A;;FA;;;{userSid})(A;;0x12008b;;;{packageSid})S:(ML;;NW;;;LW)";
        if (!NativeMethods.ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out var securityDescriptor, out _))
        {
            throw new Win32Exception(Marshal.GetLastWin32Error(), "Could not create the brokered OCR pipe security descriptor.");
        }

        try
        {
            var attributes = new NativeMethods.SecurityAttributes
            {
                Length = (uint)Marshal.SizeOf<NativeMethods.SecurityAttributes>(),
                SecurityDescriptor = securityDescriptor,
                InheritHandle = false,
            };
            var handle = NativeMethods.CreateNamedPipeW(
                @"\\.\pipe\" + pipeName,
                NativeMethods.PipeAccessDuplex | NativeMethods.FileFlagOverlapped,
                NativeMethods.PipeTypeByte | NativeMethods.PipeReadmodeByte | NativeMethods.PipeWait | NativeMethods.PipeRejectRemoteClients,
                MaxPipeInstances,
                64 * 1024,
                64 * 1024,
                0,
                ref attributes);
            if (handle.IsInvalid)
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "Could not create the brokered OCR named pipe.");
            }

            return new NamedPipeServerStream(PipeDirection.InOut, isAsync: true, isConnected: false, handle);
        }
        finally
        {
            NativeMethods.LocalFree(securityDescriptor);
        }
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposeStarted, 1) != 0) return;
        _lifetime.Cancel();
        Task[] connections;
        lock (_sync)
        {
            connections = _connections.ToArray();
        }

        try { await _acceptLoop.WaitAsync(TimeSpan.FromSeconds(3)).ConfigureAwait(false); } catch { }
        try { await Task.WhenAll(connections).WaitAsync(TimeSpan.FromSeconds(5)).ConfigureAwait(false); } catch { }
        _lifetime.Dispose();
        _connectionSlots.Dispose();
    }
}
