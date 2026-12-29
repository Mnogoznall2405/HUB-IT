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
using Hub.Shared.DocumentValidation;

namespace Hub.Desktop.OpenCode;

internal sealed class OpenCodeDocumentExport(
    long userId, string desktopDataRoot, Func<string> documents, Func<bool> automaticOwnerAllowed, Func<bool> automaticAllowed, DesktopFileLauncher launcher)
{
    private const int MaxReceipts = 8192;
    private readonly Channel<(string SessionId, string IdleId)> _turns = Channel.CreateBounded<(string, string)>(16);
    private readonly object _commitLock = new();
    private bool _revoked;
    private int _actionInProgress;

    // Automatic publication reserves the receipt before the file is renamed and
    // closed. A click during that interval must wait before checking either file.
    // Fixed stripes bound memory even for a long history of distinct tool IDs.
    private static readonly SemaphoreSlim[] PublicationGates =
        Enumerable.Range(0, 64).Select(_ => new SemaphoreSlim(1, 1)).ToArray();

    private sealed class PublicationLease(SemaphoreSlim gate) : IDisposable
    {
        public void Dispose() => gate.Release();
    }

    private static async Task<PublicationLease> AcquirePublicationAsync(string key, CancellationToken token)
    {
        var gate = PublicationGates[(uint)StringComparer.Ordinal.GetHashCode(key) % PublicationGates.Length];
        await gate.WaitAsync(token).ConfigureAwait(false);
        return new PublicationLease(gate);
    }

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
            if (!automaticOwnerAllowed() || !automaticAllowed() || !broker.IsFamilySession(sessionId))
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
                        if (automaticOwnerAllowed() && automaticAllowed() && broker.IsFamilySession(sessionId))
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
        using var lease = await AcquirePublicationAsync(key, cancellationToken).ConfigureAwait(false);
        if (File.Exists(Path.Combine(Receipts, key)))
            return;

        var directory = Path.Combine(documents(), "HUB Assistant");
        using var destination = new OpenCodeExportDirectory(directory, createMissing: true);
        using var temporary = destination.CreateTemporary(TempName());
        var published = false;
        try
        {
            await using var source = await broker.StartDocumentDownloadAsync(result.Name, cancellationToken).ConfigureAwait(false);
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
                if (!automaticOwnerAllowed() || !automaticAllowed() || !broker.IsFamilySession(sessionId))
                    return;
                if (!Reserve(receipts, key, $"{result.Size}\n{result.Sha256}\n{name}"))
                    return;
                lock (_commitLock)
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    if (!_revoked && automaticOwnerAllowed() && automaticAllowed() && broker.IsFamilySession(sessionId))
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

    internal enum ExportedCopyState
    {
        Valid,
        Missing,
        Invalid,
    }

    internal async Task<(int Status, OpenCodeSavedDocument? Document)> RunAction(OpenCodePipeBroker broker, string sessionId, OpenCodeDocumentAction action, CancellationToken cancellationToken)
    {
        // Manual actions are explicit user gestures. The owner-policy gate is intentionally
        // limited to unattended automatic export; manual save/open still revalidates the exact
        // completed tool result and the transferred bytes before touching Documents.
        if (Interlocked.CompareExchange(ref _actionInProgress, 1, 0) != 0)
            return (409, null);
        try
        {
            cancellationToken.ThrowIfCancellationRequested();
            var key = ReceiptName(sessionId, action.MessageId, action.ToolId);
            using var lease = await AcquirePublicationAsync(key, cancellationToken).ConfigureAwait(false);
            cancellationToken.ThrowIfCancellationRequested();
            if (!broker.IsFamilySession(sessionId))
                return (404, null);
            if (action.Action == "save")
                return await RunSaveActionAsync(broker, sessionId, action, cancellationToken).ConfigureAwait(false);

            var state = TryVerifyExportedCopy(sessionId, action.MessageId, action.ToolId,
                out var path, out _, out _, out _);
            if (state == ExportedCopyState.Invalid)
                return (409, null);
            if (state == ExportedCopyState.Missing)
            {
                var saved = await RunSaveActionAsync(broker, sessionId, action, cancellationToken).ConfigureAwait(false);
                if (saved.Status != 200)
                    return (saved.Status, null);
                state = TryVerifyExportedCopy(sessionId, action.MessageId, action.ToolId,
                    out path, out _, out _, out _);
            }
            if (state != ExportedCopyState.Valid || path is null)
                return (404, null);
            lock (_commitLock)
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (_revoked)
                    return (404, null);
                var status = action.Action == "reveal" ? launcher.TryRevealInFolder(path) : launcher.TryOpen(path, preserveZone: true);
                return (status == DesktopFileActionResult.Succeeded ? 204 : 409, null);
            }
        }
        catch (Win32Exception exception) when (exception.NativeErrorCode is 2 or 3)
        {
            return (404, null);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            return (409, null);
        }
        catch (Exception exception) when (exception is IOException or Win32Exception or COMException or UnauthorizedAccessException)
        {
            return (409, null);
        }
        finally
        {
            Volatile.Write(ref _actionInProgress, 0);
        }
    }

    private async Task<(int Status, OpenCodeSavedDocument? Document)> RunSaveActionAsync(OpenCodePipeBroker broker, string sessionId, OpenCodeDocumentAction action, CancellationToken cancellationToken)
    {
        if (!broker.IsFamilySession(sessionId))
            return (404, null);

        var state = TryVerifyExportedCopy(sessionId, action.MessageId, action.ToolId,
            out var existingPath, out var existingSize, out var existingSha256, out var receiptFileName);
        if (state == ExportedCopyState.Valid && existingPath is not null)
            return (200, new OpenCodeSavedDocument(existingPath, existingSize, existingSha256!));
        if (state == ExportedCopyState.Invalid)
            return (409, null);

        var result = await OpenCodeDocumentResults.ReadSuccessfulResultAsync(
            broker, sessionId, action.MessageId, action.ToolId, cancellationToken).ConfigureAwait(false);
        if (result is null)
            return (404, null);
        if (!await PublishManualAsync(broker, sessionId, result, receiptFileName, cancellationToken).ConfigureAwait(false))
            return (409, null);

        // The receipt now exists; re-read it so the answer carries the exact committed path,
        // including any dedupe suffix chosen during publication.
        state = TryVerifyExportedCopy(sessionId, action.MessageId, action.ToolId,
            out var committedPath, out var committedSize, out var committedSha256, out _);
        return state == ExportedCopyState.Valid && committedPath is not null
            ? (200, new OpenCodeSavedDocument(committedPath, committedSize, committedSha256!))
            : (409, null);
    }

    internal ExportedCopyState TryVerifyExportedCopy(string sessionId, string messageId, string toolId,
        out string? path, out long size, out string? sha256, out string? fileName)
    {
        path = null;
        size = 0;
        sha256 = null;
        fileName = null;
        try
        {
            using var receipts = new OpenCodeExportDirectory(Receipts);
            using var receipt = receipts.OpenRead(ReceiptName(sessionId, messageId, toolId));
            if (receipt.Length is <= 0 or > 256)
                return ExportedCopyState.Invalid;
            using var reader = new StreamReader(receipt, Encoding.ASCII, detectEncodingFromByteOrderMarks: false);
            var fields = reader.ReadToEnd().Split('\n');
            if (fields.Length != 3 || !long.TryParse(fields[0], out size) || size is <= 0 or > OpenCodeDocumentResults.MaxFileBytes
                || fields[1].Length != 64 || !fields[1].All(Uri.IsHexDigit)
                || !Regex.IsMatch(fields[2], @"\A[A-Za-z0-9][A-Za-z0-9_-]{0,94}(?: \([1-9][0-9]?\))?\.(?:docx|xlsx|pptx|pdf|txt|csv|tsv|eml)\z"))
                return ExportedCopyState.Invalid;

            sha256 = fields[1];
            fileName = fields[2];
            using var destination = new OpenCodeExportDirectory(Path.Combine(documents(), "HUB Assistant"));
            FileStream file;
            try
            {
                file = destination.OpenRead(fileName);
            }
            catch (Win32Exception exception) when (exception.NativeErrorCode is 2 or 3)
            {
                return ExportedCopyState.Missing;
            }

            using (file)
            {
                if (file.Length != size || Convert.ToHexString(SHA256.HashData(file)) != sha256)
                    return ExportedCopyState.Invalid;
            }

            path = Path.Combine(destination.FullPath, fileName);
            return ExportedCopyState.Valid;
        }
        catch (Win32Exception exception) when (exception.NativeErrorCode is 2 or 3)
        {
            return ExportedCopyState.Missing;
        }
    }

    private async Task<bool> PublishManualAsync(OpenCodePipeBroker broker, string sessionId,
        OpenCodeDocumentResult result, string? receiptFileName, CancellationToken cancellationToken)
    {
        var key = ReceiptName(sessionId, result.MessageId, result.ToolId);
        var directory = Path.Combine(documents(), "HUB Assistant");
        using var destination = new OpenCodeExportDirectory(directory, createMissing: true);
        using var temporary = destination.CreateTemporary(TempName());
        var published = false;
        try
        {
            await using var source = await broker.StartDocumentDownloadAsync(result.Name, cancellationToken).ConfigureAwait(false);
            if (!await CopyVerifiedAsync(source, result, temporary, cancellationToken).ConfigureAwait(false))
                return false;

            Directory.CreateDirectory(desktopDataRoot);
            using var receipts = new OpenCodeExportDirectory(Receipts, createMissing: true);
            if (receiptFileName is not null)
            {
                lock (_commitLock)
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    if (!_revoked && broker.IsFamilySession(sessionId))
                        published = destination.TryRenameNew(temporary, receiptFileName);
                }
                return published;
            }

            for (var index = 0; index <= 99; index++)
            {
                var extension = Path.GetExtension(result.Name);
                var stem = result.Name[..^extension.Length];
                var name = index == 0 ? result.Name : $"{stem} ({index}){extension}";
                if (File.Exists(Path.Combine(directory, name)) || Directory.Exists(Path.Combine(directory, name)))
                    continue;

                cancellationToken.ThrowIfCancellationRequested();
                if (!broker.IsFamilySession(sessionId) || !Reserve(receipts, key, $"{result.Size}\n{result.Sha256}\n{name}"))
                    return false;
                lock (_commitLock)
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    if (!_revoked && broker.IsFamilySession(sessionId))
                        published = destination.TryRenameNew(temporary, name);
                }
                return published;
            }

            return false;
        }
        finally
        {
            if (!published)
                OpenCodeExportDirectory.DeleteOnClose(temporary);
        }
    }

    private static string TempName() => $".hub-{Guid.NewGuid():N}.tmp";

    private static string ReceiptName(string sessionId, string messageId, string toolId) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes($"{sessionId}\n{messageId}\n{toolId}")));

    internal static async Task<bool> CopyVerifiedAsync(OpenCodeApiStream source, OpenCodeDocumentResult result,
        Stream destination, CancellationToken cancellationToken)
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
        if (!OpenCodePassiveArtifactValidation.IsPassiveArtifact(destination, Path.GetExtension(result.Name).ToLowerInvariant()))
            return false;
        if (destination is FileStream disk)
            disk.Flush(flushToDisk: true);
        return true;
    }
}
