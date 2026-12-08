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

    public static Task<BrokeredOcrPipeResult> InvokeAsync(
        string pipeName,
        byte[] inputBytes,
        string expectedSha256,
        IReadOnlyList<int> pages,
        string profile,
        int timeoutMs,
        CancellationToken cancellationToken)
        => InvokeAsync(
            pipeName,
            new MemoryStream(inputBytes, writable: false),
            inputBytes.LongLength,
            expectedSha256,
            pages,
            profile,
            timeoutMs,
            cancellationToken);

    public static async Task<BrokeredOcrPipeResult> InvokeAsync(
        string pipeName,
        Stream inputStream,
        long inputLength,
        string expectedSha256,
        IReadOnlyList<int> pages,
        string profile,
        int timeoutMs,
        CancellationToken cancellationToken)
    {
        var outputCapture = new MemoryStream();
        var workerExitCode = await InvokeAsync(
            pipeName,
            inputStream,
            inputLength,
            expectedSha256,
            pages,
            profile,
            timeoutMs,
            outputCapture,
            cancellationToken).ConfigureAwait(false);
        return new BrokeredOcrPipeResult(outputCapture.ToArray(), workerExitCode);
    }

    public static async Task<int> InvokeAsync(
        string pipeName,
        Stream inputStream,
        long inputLength,
        string expectedSha256,
        IReadOnlyList<int> pages,
        string profile,
        int timeoutMs,
        Stream outputSink,
        CancellationToken cancellationToken)
    {
        if (string.IsNullOrWhiteSpace(pipeName) || pipeName.Length > 240 || pipeName.IndexOfAny(['/', '\\', '\0']) >= 0)
            throw new BrokeredOcrException("invalid-pipe-name", "The brokered OCR pipe name is invalid.");
        if (inputLength < 0)
            throw new BrokeredOcrException("invalid-input-length", "The brokered OCR input length is invalid.");

        var request = new BrokeredOcrRequest(expectedSha256, profile, pages.ToArray(), inputLength, timeoutMs);
        var header = BrokeredOcrWire.SerializeRequest(request);
        using var pipe = await ConnectWithMinimalAccessAsync(pipeName, cancellationToken).ConfigureAwait(false);
        using var cancellation = cancellationToken.Register(static state => ((IDisposable)state!).Dispose(), pipe);
        try
        {
            await pipe.WriteAsync(BrokeredOcrWire.LengthPrefix(header.Length), cancellationToken).ConfigureAwait(false);
            await pipe.WriteAsync(header, cancellationToken).ConfigureAwait(false);
            // Stream the verified input in bounded chunks instead of materializing it in this
            // process: the wire contract is length-prefixed raw bytes either way, and the broker
            // re-verifies the received hash before launch, so chunking changes nothing observable.
            var buffer = new byte[64 * 1024];
            var remaining = inputLength;
            while (remaining > 0)
            {
                var read = await inputStream.ReadAsync(buffer.AsMemory(0, (int)Math.Min(buffer.Length, remaining)), cancellationToken).ConfigureAwait(false);
                if (read == 0)
                    throw new BrokeredOcrException("input-truncated", "The brokered OCR input stream ended before the declared length.");
                await pipe.WriteAsync(buffer.AsMemory(0, read), cancellationToken).ConfigureAwait(false);
                remaining -= read;
            }

            await pipe.FlushAsync(cancellationToken).ConfigureAwait(false);

            var responseLength = await BrokeredOcrWire.ReadLengthAsync(pipe, cancellationToken).ConfigureAwait(false);
            var responsePayload = await BrokeredOcrWire.ReadExactAsync(pipe, responseLength, cancellationToken).ConfigureAwait(false);
            var metadata = BrokeredOcrWire.ParseResponse(responsePayload, out var outputLength);
            if (metadata.WorkerExitCode is not (0 or 5)) throw new BrokeredOcrException("worker-exit-contract", "The brokered OCR worker violated its fixed exit-code contract.");
            if (outputLength > int.MaxValue) throw new BrokeredOcrException("output-too-large", "The brokered OCR output is too large.");
            // The untrusted worker output streams straight into the caller-provided sink in
            // bounded chunks. It is data, never instructions either way; chunking the transfer
            // does not change what the strict output parser eventually sees.
            var outputRemaining = outputLength;
            while (outputRemaining > 0)
            {
                var outputRead = await pipe.ReadAsync(buffer.AsMemory(0, (int)Math.Min(buffer.Length, outputRemaining)), cancellationToken).ConfigureAwait(false);
                if (outputRead == 0)
                    throw new BrokeredOcrException("output-truncated", "The brokered OCR pipe closed before the declared output length.");
                await outputSink.WriteAsync(buffer.AsMemory(0, outputRead), cancellationToken).ConfigureAwait(false);
                outputRemaining -= outputRead;
            }

            return metadata.WorkerExitCode;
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
