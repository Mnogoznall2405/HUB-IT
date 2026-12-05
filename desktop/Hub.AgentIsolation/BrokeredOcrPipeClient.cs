using System.IO.Pipes;

namespace Hub.AgentIsolation;

public sealed record BrokeredOcrPipeResult(byte[] OutputBytes, int WorkerExitCode);

/// <summary>
/// One-shot client for the broker-owned OCR invocation pipe. The client can only supply the
/// hash-pinned input bytes and fixed recognition parameters; all executable/model choices and
/// process launch authority remain on the broker side.
/// </summary>
public static class BrokeredOcrPipeClient
{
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
        using var pipe = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut, PipeOptions.Asynchronous);
        using var cancellation = cancellationToken.Register(static state => ((IDisposable)state!).Dispose(), pipe);
        try
        {
            await pipe.ConnectAsync(cancellationToken).ConfigureAwait(false);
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
}
