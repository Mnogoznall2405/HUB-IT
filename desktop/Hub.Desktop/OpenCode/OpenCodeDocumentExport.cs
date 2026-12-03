using System.Buffers.Binary;
using System.ComponentModel;
using System.IO;
using System.IO.Compression;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Channels;
using System.Xml;
using Hub.AgentIsolation;
using Hub.Desktop.Diagnostics;
using Hub.Desktop.Downloads;

namespace Hub.Desktop.OpenCode;

internal sealed class OpenCodeDocumentExport(
    long userId, string desktopDataRoot, Func<string> documents, Func<bool> allowed, DesktopFileLauncher launcher)
{
    private const int MaxReceipts = 8192;
    private readonly Channel<(string SessionId, string IdleId)> _turns = Channel.CreateBounded<(string, string)>(16);
    private readonly object _commitLock = new();
    private bool _revoked;
    private int _actionInProgress;
    private string Receipts => Path.Combine(desktopDataRoot, $"opencode-receipts-u{userId}");

    internal void OnExecutionSucceeded(string sessionId, string idleId) => _turns.Writer.TryWrite((sessionId, idleId));

    internal void Revoke()
    {
        lock (_commitLock)
            _revoked = true;
        _turns.Writer.TryComplete();
    }

    internal async Task RunAsync(OpenCodePipeBroker broker, CancellationToken lifetime)
    {
        await foreach (var (sessionId, idleId) in _turns.Reader.ReadAllAsync(lifetime).ConfigureAwait(false))
        {
            if (!allowed() || !broker.IsFamilySession(sessionId))
                continue;
            using var deadline = CancellationTokenSource.CreateLinkedTokenSource(lifetime);
            deadline.CancelAfter(TimeSpan.FromSeconds(30));
            try
            {
                var results = await OpenCodeDocumentResults.ReadSuccessfulTurnAsync(broker, sessionId, idleId, deadline.Token)
                    .ConfigureAwait(false);
                foreach (var result in results)
                {
                    deadline.Token.ThrowIfCancellationRequested();
                    try
                    {
                        if (allowed() && broker.IsFamilySession(sessionId))
                            await PublishAsync(broker, sessionId, result, deadline.Token).ConfigureAwait(false);
                    }
                    catch (Exception exception) when (exception is IOException or Win32Exception or COMException or UnauthorizedAccessException)
                    {
                        DesktopLog.Warning($"Assistant document export not completed; error_type={exception.GetType().Name}");
                    }
                }
            }
            catch (OperationCanceledException) when (lifetime.IsCancellationRequested)
            {
                return;
            }
            catch (Exception exception)
            {
                DesktopLog.Warning($"Assistant document export not completed; error_type={exception.GetType().Name}");
            }
        }
    }

    internal async Task PublishAsync(
        OpenCodePipeBroker broker, string sessionId, OpenCodeDocumentResult result, CancellationToken cancellationToken)
    {
        var key = ReceiptName(sessionId, result.MessageId, result.ToolId);
        if (File.Exists(Path.Combine(Receipts, key)))
            return;

        var directory = Path.Combine(documents(), "HUB Assistant");
        using var destination = new OpenCodeExportDirectory(directory, createMissing: true);
        using var temporary = destination.CreateTemporary(TempName());
        var published = false;
        try
        {
            await using var source = await broker.StartApiRequestAsync(
                new("GET", "/api/hub-documents/download?name=" + result.Name, []), cancellationToken).ConfigureAwait(false);
            if (!await CopyVerifiedAsync(source, result, temporary, cancellationToken).ConfigureAwait(false))
                return;

            Directory.CreateDirectory(desktopDataRoot);
            using var receipts = new OpenCodeExportDirectory(Receipts, createMissing: true);
            for (var index = 0; index <= 99; index++)
            {
                var extension = Path.GetExtension(result.Name);
                var stem = result.Name[..^extension.Length];
                var name = index == 0 ? result.Name : $"{stem} ({index}){extension}";
                if (File.Exists(Path.Combine(directory, name)) || Directory.Exists(Path.Combine(directory, name)))
                    continue;

                // Reserve durably before the document commit: a crash may leave a receipt without
                // a file, but may never produce a second copy on replay. Open checks the file.
                cancellationToken.ThrowIfCancellationRequested();
                if (!allowed() || !broker.IsFamilySession(sessionId))
                    return;
                if (!Reserve(receipts, key, $"{result.Size}\n{result.Sha256}\n{name}"))
                    return;
                lock (_commitLock)
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    if (!_revoked && allowed() && broker.IsFamilySession(sessionId))
                        published = destination.TryRenameNew(temporary, name);
                }
                // Another process claimed the destination after the existence check. Keep the
                // reservation rather than adopting or overwriting that file.
                return;
            }
        }
        finally
        {
            if (!published)
                OpenCodeExportDirectory.DeleteOnClose(temporary);
        }
    }

    private static bool Reserve(OpenCodeExportDirectory receipts, string key, string value)
    {
        if (Directory.EnumerateFileSystemEntries(receipts.FullPath).Take(MaxReceipts).Count() >= MaxReceipts)
            return false;
        using var temporary = receipts.CreateTemporary(TempName());
        var committed = false;
        try
        {
            temporary.Write(Encoding.ASCII.GetBytes(value));
            temporary.Flush(flushToDisk: true);
            committed = receipts.TryRenameNew(temporary, key);
            return committed;
        }
        finally
        {
            if (!committed)
                OpenCodeExportDirectory.DeleteOnClose(temporary);
        }
    }

    internal int RunAction(string sessionId, OpenCodeDocumentAction action, CancellationToken cancellationToken)
    {
        if (!allowed())
            return 404;
        if (Interlocked.CompareExchange(ref _actionInProgress, 1, 0) != 0)
            return 409;
        try
        {
            using var receipts = new OpenCodeExportDirectory(Receipts);
            using var receipt = receipts.OpenRead(ReceiptName(sessionId, action.MessageId, action.ToolId));
            if (receipt.Length is <= 0 or > 256)
                return 404;
            using var reader = new StreamReader(receipt, Encoding.ASCII, detectEncodingFromByteOrderMarks: false);
            var fields = reader.ReadToEnd().Split('\n');
            if (fields.Length != 3 || !long.TryParse(fields[0], out var size) || size is <= 0 or > OpenCodeDocumentResults.MaxFileBytes
                || fields[1].Length != 64 || !fields[1].All(Uri.IsHexDigit)
                || !Regex.IsMatch(fields[2], @"\A[A-Za-z0-9][A-Za-z0-9_-]{0,94}(?: \([1-9][0-9]?\))?\.(?:docx|xlsx|pptx|pdf|txt|csv|tsv|eml)\z"))
                return 404;

            using var destination = new OpenCodeExportDirectory(Path.Combine(documents(), "HUB Assistant"));
            using var file = destination.OpenRead(fields[2]);
            if (file.Length != size || Convert.ToHexString(SHA256.HashData(file)) != fields[1])
                return 404;
            var path = Path.Combine(destination.FullPath, fields[2]);
            file.Dispose();
            lock (_commitLock)
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (_revoked || !allowed())
                    return 404;
                var status = action.Reveal ? launcher.TryRevealInFolder(path) : launcher.TryOpen(path, preserveZone: true);
                return status == DesktopFileActionResult.Succeeded ? 204 : 409;
            }
        }
        catch (Win32Exception exception) when (exception.NativeErrorCode is 2 or 3)
        {
            return 404;
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            return 409;
        }
        catch (Exception exception) when (exception is IOException or Win32Exception or COMException or UnauthorizedAccessException)
        {
            return 409;
        }
        finally
        {
            Volatile.Write(ref _actionInProgress, 0);
        }
    }

    private static string TempName() => $".hub-{Guid.NewGuid():N}.tmp";

    private static string ReceiptName(string sessionId, string messageId, string toolId) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes($"{sessionId}\n{messageId}\n{toolId}")));

    internal static async Task<bool> CopyVerifiedAsync(OpenCodeApiStream source, OpenCodeDocumentResult result,
        FileStream destination, CancellationToken cancellationToken)
    {
        var metadata = await source.ResponseStart.WaitAsync(cancellationToken).ConfigureAwait(false);
        if (metadata.Status != 200
            || !metadata.Headers.Any(p => p.Key.Equals("content-type", StringComparison.OrdinalIgnoreCase)
                && p.Value == "application/octet-stream"))
            return false;

        using var digest = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        long size = 0;
        await foreach (var chunk in source.Body.ReadAllAsync(cancellationToken).ConfigureAwait(false))
        {
            size += chunk.Length;
            if (size > result.Size || size > OpenCodeDocumentResults.MaxFileBytes)
                return false;
            digest.AppendData(chunk);
            await destination.WriteAsync(chunk, cancellationToken).ConfigureAwait(false);
        }

        await source.Completion.WaitAsync(cancellationToken).ConfigureAwait(false);
        if (size != result.Size || Convert.ToHexString(digest.GetHashAndReset()) != result.Sha256)
            return false;
        destination.Position = 0;
        if (!OpenCodePassiveArtifactValidation.IsPassiveArtifact(destination, Path.GetExtension(result.Name)))
            return false;
        destination.Flush(flushToDisk: true);
        return true;
    }
}
