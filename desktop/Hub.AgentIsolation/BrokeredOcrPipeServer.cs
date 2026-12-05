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
    private static readonly TimeSpan InputTransferTimeout = TimeSpan.FromSeconds(30);
    private static readonly TimeSpan ResponseWriteTimeout = TimeSpan.FromSeconds(30);

    private readonly Func<BrokeredOcrRequest, byte[], CancellationToken, Task<BrokeredOcrPipeExecution>> _executor;
    private readonly CancellationTokenSource _lifetime = new();
    private readonly SemaphoreSlim _connectionSlots = new(MaxConcurrentConnections, MaxConcurrentConnections);
    private readonly object _sync = new();
    private readonly List<Task> _connections = new();
    private readonly Task _acceptLoop;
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
        var nextPipe = firstPipe;
        try
        {
            while (!_lifetime.IsCancellationRequested)
            {
                var pipe = nextPipe;
                nextPipe = null!;
                await pipe.WaitForConnectionAsync(_lifetime.Token).ConfigureAwait(false);
                TrackConnection(Task.Run(() => HandleConnectionAsync(pipe)));
                if (_lifetime.IsCancellationRequested) break;
                nextPipe = CreatePipeInstance(PipeName, CurrentPackageSid);
            }
        }
        catch (OperationCanceledException) when (_lifetime.IsCancellationRequested)
        {
            try { nextPipe?.Dispose(); } catch { }
        }
        catch
        {
            try { nextPipe?.Dispose(); } catch { }
            // Listener failure is fail-closed: subsequent connects fail because the random pipe no longer exists.
        }
    }

    // The package SID is immutable after construction; keeping it here avoids re-marshalling it
    // through the mutable executor delegate for every replacement pipe instance.
    private string CurrentPackageSid => _packageSid;
    private readonly string _packageSid;

    private async Task HandleConnectionAsync(NamedPipeServerStream pipe)
    {
        await _connectionSlots.WaitAsync().ConfigureAwait(false);
        try
        {
            // The worker timeout cannot begin before the fixed input message has arrived, so the
            // broker needs an independent transfer deadline. Without it four clients that connect
            // and trickle or withhold bytes could occupy every connection slot indefinitely.
            using var inputTransferTimeout = new CancellationTokenSource(InputTransferTimeout);
            using var inputReadCancellation = CancellationTokenSource.CreateLinkedTokenSource(
                _lifetime.Token,
                inputTransferTimeout.Token);
            BrokeredOcrRequest request;
            byte[] input;
            try
            {
                var headerLength = await BrokeredOcrWire.ReadLengthAsync(pipe, inputReadCancellation.Token).ConfigureAwait(false);
                var header = await BrokeredOcrWire.ReadExactAsync(pipe, headerLength, inputReadCancellation.Token).ConfigureAwait(false);
                request = BrokeredOcrWire.ParseRequest(header);
                if (request.InputLength > int.MaxValue)
                    throw new BrokeredOcrException("input-too-large", "The OCR input exceeds the fixed broker budget.");

                input = await BrokeredOcrWire.ReadExactAsync(pipe, checked((int)request.InputLength), inputReadCancellation.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (inputTransferTimeout.IsCancellationRequested && !_lifetime.IsCancellationRequested)
            {
                throw new BrokeredOcrException("input-transfer-timeout", "The brokered OCR input did not arrive within the fixed transfer budget.");
            }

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
            _connectionSlots.Release();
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
        // DACL: protected, full control only for SYSTEM and the broker user, generic read/write
        // for exactly this session's AppContainer package SID. SACL: low mandatory label so the
        // low-integrity container client is not blocked by no-write-up. No Everyone/Apps ACE.
        var sddl = $"D:P(A;;FA;;;SY)(A;;FA;;;{userSid})(A;;GRGW;;;{packageSid})S:(ML;;NW;;;LW)";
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
                MaxConcurrentConnections,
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
