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
                var name = index == 0 ? result.Name : $"{result.Name[..^5]} ({index}){result.Name[^5..]}";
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
                || !Regex.IsMatch(fields[2], @"\A[A-Za-z0-9][A-Za-z0-9_-]{0,94}(?: \([1-9][0-9]?\))?\.(?:docx|xlsx)\z"))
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
        if (!IsGeneratedOfficePackage(destination, result.Name.EndsWith(".docx", StringComparison.Ordinal)))
            return false;
        destination.Flush(flushToDisk: true);
        return true;
    }

    private static bool IsGeneratedOfficePackage(Stream file, bool word)
    {
        // The MCP tool already deep-validates the document. These are the bounded package
        // parts the pinned generators can produce, not a general-purpose Office parser.
        try
        {
            // The pinned generators write an ordinary ZIP without comments or ZIP64.
            // Bound the central directory before ZipArchive materializes its entries.
            Span<byte> end = stackalloc byte[22];
            if (file.Length < end.Length)
                return false;
            file.Position = file.Length - end.Length;
            file.ReadExactly(end);
            var entries = BinaryPrimitives.ReadUInt16LittleEndian(end[10..]);
            var centralSize = BinaryPrimitives.ReadUInt32LittleEndian(end[12..]);
            var centralOffset = BinaryPrimitives.ReadUInt32LittleEndian(end[16..]);
            if (BinaryPrimitives.ReadUInt32LittleEndian(end) != 0x06054b50
                || BinaryPrimitives.ReadUInt32LittleEndian(end[4..]) != 0
                || BinaryPrimitives.ReadUInt16LittleEndian(end[8..]) != entries
                || entries is < 3 or > 20 || centralSize > 4096
                || (long)centralOffset + centralSize != file.Length - end.Length
                || BinaryPrimitives.ReadUInt16LittleEndian(end[20..]) != 0)
                return false;

            using var archive = new ZipArchive(file, ZipArchiveMode.Read, leaveOpen: true);
            if (archive.Entries.Count != entries)
                return false;

            var names = new HashSet<string>(StringComparer.Ordinal);
            long total = 0;
            foreach (var entry in archive.Entries)
            {
                total += entry.Length;
                if (entry.Length < 0 || total > 32 * 1024 * 1024 || !names.Add(entry.FullName)
                    || !IsGeneratedPart(entry.FullName, word))
                    return false;
                if (entry.FullName is not ("[Content_Types].xml" or "word/document.xml" or "xl/workbook.xml" or "xl/worksheets/sheet1.xml")
                    && !entry.FullName.EndsWith(".rels", StringComparison.Ordinal))
                    continue;
                using var stream = entry.Open();
                using var xml = XmlReader.Create(stream, new XmlReaderSettings
                {
                    DtdProcessing = DtdProcessing.Prohibit,
                    MaxCharactersInDocument = 32 * 1024 * 1024,
                });
                while (xml.Read())
                {
                    if (xml.NodeType != XmlNodeType.Element)
                        continue;
                    if (xml.LocalName == "Relationship")
                    {
                        var target = xml.GetAttribute("Target");
                        if (xml.GetAttribute("TargetMode") is not (null or "Internal")
                            || string.IsNullOrEmpty(target) || target.Contains(':') || target.Contains('\\')
                            || target.StartsWith("//", StringComparison.Ordinal))
                            return false;
                    }
                    else if (xml.GetAttribute("ContentType") is { } contentType
                        && (contentType.Contains("macro", StringComparison.OrdinalIgnoreCase)
                            || contentType.Contains("oleObject", StringComparison.OrdinalIgnoreCase)))
                        return false;
                    else if (xml.LocalName is "fldSimple" or "fldChar" or "instrText" or "altChunk"
                        or "f" or "definedName" or "externalReference" or "extLst")
                        return false;
                }
            }
            return names.Contains("[Content_Types].xml") && names.Contains("_rels/.rels")
                && (word ? names.Contains("word/document.xml")
                    : names.Contains("xl/workbook.xml") && names.Contains("xl/worksheets/sheet1.xml"));
        }
        catch (Exception exception) when (exception is InvalidDataException or XmlException)
        {
            return false;
        }
    }

    private static bool IsGeneratedPart(string name, bool word) =>
        name is "[Content_Types].xml" or "_rels/.rels" or "docProps/app.xml"
        || Regex.IsMatch(name, @"\Apackage/services/metadata/core-properties/[0-9a-f]{32}\.psmdcp\z")
        || (word ? name == "word/document.xml"
            : name is "xl/workbook.xml" or "xl/sharedStrings.xml" or "xl/styles.xml" or "xl/worksheets/sheet1.xml"
                or "xl/theme/theme1.xml" or "xl/_rels/workbook.xml.rels");
}
