using System.ComponentModel;
using System.IO.Pipes;
using System.Runtime.InteropServices;

namespace Hub.AgentIsolation;

public sealed record BrokeredOcrPipeResult(byte[] OutputBytes, int WorkerExitCode);

/// <summary>
/// One-shot client for the broker-owned OCR invocation pipe. The client can only supply the
/// hash-pinned input bytes and fixed recognition parameters; all executable/model choices and
/// process launch authority remain on the broker side.
/// </summary>
public static class BrokeredOcrPipeClient
{
    private const int ErrorPipeBusy = 231;
    private static readonly TimeSpan ConnectRetryDelay = TimeSpan.FromMilliseconds(50);

    public static async Task<BrokeredOcrPipeResult> InvokeAsync(
        string pipeName,
        byte[] inputBytes,
        string expectedSha256,
        IReadOnlyList<int> pages,
        string profile,
        int timeoutMs,
        CancellationToken cancellationToken)
    {
        if (string.IsNullOrWhiteSpace(pipeName) || pipeName.Length > 240 || pipeName.IndexOfAny(['/', '\\', '\0']) >= 0)
            throw new BrokeredOcrException("invalid-pipe-name", "The brokered OCR pipe name is invalid.");

        var request = new BrokeredOcrRequest(expectedSha256, profile, pages.ToArray(), inputBytes.LongLength, timeoutMs);
        var header = BrokeredOcrWire.SerializeRequest(request);
        using var pipe = await ConnectWithMinimalAccessAsync(pipeName, cancellationToken).ConfigureAwait(false);
        using var cancellation = cancellationToken.Register(static state => ((IDisposable)state!).Dispose(), pipe);
        try
        {
            await pipe.WriteAsync(BrokeredOcrWire.LengthPrefix(header.Length), cancellationToken).ConfigureAwait(false);
            await pipe.WriteAsync(header, cancellationToken).ConfigureAwait(false);
            await pipe.WriteAsync(inputBytes, cancellationToken).ConfigureAwait(false);
            await pipe.FlushAsync(cancellationToken).ConfigureAwait(false);

            var responseLength = await BrokeredOcrWire.ReadLengthAsync(pipe, cancellationToken).ConfigureAwait(false);
            var responsePayload = await BrokeredOcrWire.ReadExactAsync(pipe, responseLength, cancellationToken).ConfigureAwait(false);
            var metadata = BrokeredOcrWire.ParseResponse(responsePayload, out var outputLength);
            if (metadata.WorkerExitCode is not (0 or 5)) throw new BrokeredOcrException("worker-exit-contract", "The brokered OCR worker violated its fixed exit-code contract.");
            if (outputLength > int.MaxValue) throw new BrokeredOcrException("output-too-large", "The brokered OCR output is too large.");
            var output = await BrokeredOcrWire.ReadExactAsync(pipe, checked((int)outputLength), cancellationToken).ConfigureAwait(false);
            return new BrokeredOcrPipeResult(output, metadata.WorkerExitCode);
        }
        catch (Exception exception) when (cancellationToken.IsCancellationRequested
            && exception is IOException or ObjectDisposedException or OperationCanceledException)
        {
            throw new OperationCanceledException(cancellationToken);
        }
    }

    private static async Task<FileStream> ConnectWithMinimalAccessAsync(string pipeName, CancellationToken cancellationToken)
    {
        if (!OperatingSystem.IsWindows()) throw new PlatformNotSupportedException("Brokered OCR named pipes require Windows.");
        var path = @"\\.\pipe\" + pipeName;
        // .NET NamedPipeClientStream asks for GENERIC_READ|GENERIC_WRITE. For named pipes the
        // generic-write mapping includes FILE_CREATE_PIPE_INSTANCE, so use raw CreateFileW with
        // the exact data rights the one-shot protocol needs and nothing else.
        // FILE_GENERIC_READ|FILE_WRITE_DATA, expanded: read data/attributes/EA/control,
        // write data, and synchronize. Crucially it omits FILE_APPEND_DATA, which is the same
        // object-specific bit as FILE_CREATE_PIPE_INSTANCE for named pipes.
        const uint desiredAccess = 0x0012008b;
        const uint flags = NativeMethods.FileFlagOverlapped | NativeMethods.SecuritySqosPresent | NativeMethods.SecurityIdentification;
        for (;;)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var handle = NativeMethods.CreateFileW(
                path,
                desiredAccess,
                0,
                IntPtr.Zero,
                NativeMethods.OpenExisting,
                flags,
                IntPtr.Zero);
            if (!handle.IsInvalid)
            {
                return new FileStream(handle, FileAccess.ReadWrite, 4096, isAsync: true);
            }

            var error = Marshal.GetLastWin32Error();
            handle.Dispose();
            if (error != ErrorPipeBusy)
            {
                throw new IOException("Could not connect to the brokered OCR pipe.", new Win32Exception(error));
            }

            await Task.Delay(ConnectRetryDelay, cancellationToken).ConfigureAwait(false);
        }
    }
}
