using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Security.Cryptography;
using System.Text.Json;

namespace Hub.AgentIsolation;

/// <summary>
/// Per-broker provenance for the chunked document upload protocol. The broker instance is
/// already scoped to one employee runtime/workspace, so membership in this in-memory tracker
/// carries that ownership boundary without a database or cross-process registry.
/// </summary>
internal sealed class OpenCodeUploadProvenanceTracker
{
    private const int MaxChunkBytes = 64 * 1024;
    private const long MaxUploadBytes = 8L * 1024 * 1024;
    private const long MaxTotalUploadBytes = 64L * 1024 * 1024;
    private const int MaxActiveUploads = 4;
    private static readonly TimeSpan Expiry = TimeSpan.FromSeconds(60);
    private static readonly HashSet<string> AllowedExtensions = new(StringComparer.Ordinal)
    {
        "png", "jpg", "jpeg", "webp", "gif",
        "docx", "xlsx", "pptx", "pdf", "eml",
        "txt", "md", "markdown", "csv", "tsv", "log", "json", "xml", "yaml", "yml",
    };

    private readonly object _sync = new();
    private readonly Dictionary<string, UploadState> _uploads = new(StringComparer.Ordinal);
    private long _remainingCompletedUploadBytes = MaxTotalUploadBytes;

    public void TrackBrokeredUpload(OpenCodeApiRequestMetadata request)
    {
        if (request.Method != "POST" || !request.Path.StartsWith("/api/hub-documents/upload?", StringComparison.Ordinal))
        {
            return;
        }

        var query = ParseQuery(request.Path[(request.Path.IndexOf('?', StringComparison.Ordinal) + 1)..]);
        if (!query.TryGetValue("id", out var id) || !query.TryGetValue("ext", out var ext) || !query.TryGetValue("last", out var last)
            || id.Length != 32 || id.Any(static ch => !Uri.IsHexDigit(ch)) || id.Any(char.IsUpper)
            || !AllowedExtensions.Contains(ext) || last is not ("0" or "1"))
        {
            throw new ArgumentException("The brokered upload request is outside the bounded upload contract.", nameof(request));
        }

        var body = request.Body;
        if (body is null || body.Length is 0 || body.Length > MaxChunkBytes)
        {
            throw new ArgumentException("A brokered upload chunk must contain between 1 byte and 64 KiB.", nameof(request));
        }

        var filename = id + "." + ext;
        UploadState state;
        var completedHash = false;
        lock (_sync)
        {
            ExpireNoLock(DateTimeOffset.UtcNow);
            if (!_uploads.TryGetValue(filename, out state!))
            {
                if (_uploads.Values.Count(static item => !item.Completed) >= MaxActiveUploads)
                {
                    throw new ArgumentException("Too many concurrent brokered uploads.", nameof(request));
                }

                state = new UploadState();
                _uploads.Add(filename, state);
            }

            if (state.Completed)
            {
                _uploads.Remove(filename);
                state.Dispose();
                throw new ArgumentException("A completed brokered upload cannot be extended.", nameof(request));
            }

            state.Size += body.Length;
            state.TouchedUtc = DateTimeOffset.UtcNow;
            if (state.Size > MaxUploadBytes)
            {
                _uploads.Remove(filename);
                state.Dispose();
                throw new ArgumentException("The brokered upload exceeds the 8 MiB file limit.", nameof(request));
            }

            state.Hash.AppendData(body);
            if (last == "1")
            {
                state.FinalHashHex = Convert.ToHexString(state.Hash.GetHashAndReset()).ToLowerInvariant();
                state.Completed = true;
                if (_remainingCompletedUploadBytes < state.Size)
                {
                    _uploads.Remove(filename);
                    state.Dispose();
                    throw new ArgumentException("The brokered upload quota is exhausted.", nameof(request));
                }

                _remainingCompletedUploadBytes -= state.Size;
                completedHash = true;
            }
        }

        _ = completedHash;
    }

    public void ValidatePromptFiles(string? sessionId, byte[]? body, string isolatedWorkingDirectory)
    {
        if (string.IsNullOrEmpty(sessionId) || body is null || body.Length == 0)
        {
            throw new ArgumentException("The prompt file provenance requires a session-bound prompt body.");
        }

        using var document = JsonDocument.Parse(body);
        if (!document.RootElement.TryGetProperty("files", out var files) || files.ValueKind != JsonValueKind.Array || files.GetArrayLength() == 0)
        {
            return;
        }

        foreach (var file in files.EnumerateArray())
        {
            var uriText = file.GetProperty("uri").GetString() ?? string.Empty;
            var uri = new Uri(uriText, UriKind.Absolute);
            var localPath = uri.LocalPath;
            var fileName = Path.GetFileName(localPath);
            var fullPath = Path.GetFullPath(localPath);
            var inputRoot = Path.GetFullPath(Path.Combine(isolatedWorkingDirectory, "input"));
            var parent = Path.GetDirectoryName(fullPath);
            if (!string.Equals(parent, inputRoot, StringComparison.OrdinalIgnoreCase)
                || !IsPlainFilePath(inputRoot, fullPath))
            {
                throw new ArgumentException("Prompt file references must resolve inside the isolated workspace input folder without reparse points.", nameof(body));
            }

            UploadState state;
            lock (_sync)
            {
                if (!_uploads.TryGetValue(fileName, out state!) || !state.Completed || state.FinalHashHex is null)
                {
                    throw new ArgumentException("Prompt file content was not completed through this broker's upload channel.", nameof(body));
                }

                if (state.SessionId is null)
                {
                    state.SessionId = sessionId;
                }
                else if (!string.Equals(state.SessionId, sessionId, StringComparison.Ordinal))
                {
                    throw new ArgumentException("Prompt file content is bound to a different OpenCode session.", nameof(body));
                }
            }

            byte[] actualHash;
            long actualLength;
            using (var stream = new FileStream(fullPath, FileMode.Open, FileAccess.Read, FileShare.Read))
            {
                actualLength = stream.Length;
                if (!GetFileInformationByHandle(stream.SafeFileHandle, out var fileInformation) || fileInformation.NumberOfLinks != 1)
                {
                    throw new ArgumentException("Prompt file content must not be a hard-linked shared file.", nameof(body));
                }

                if (actualLength != state.Size)
                {
                    throw new ArgumentException("Prompt file size no longer matches the brokered upload.", nameof(body));
                }

                using var hasher = SHA256.Create();
                var buffer = new byte[128 * 1024];
                int read;
                while ((read = stream.Read(buffer, 0, buffer.Length)) != 0)
                {
                    hasher.TransformBlock(buffer, 0, read, null, 0);
                }

                hasher.TransformFinalBlock([], 0, 0);
                actualHash = hasher.Hash!;
            }

            if (!string.Equals(Convert.ToHexString(actualHash).ToLowerInvariant(), state.FinalHashHex, StringComparison.Ordinal))
            {
                throw new ArgumentException("Prompt file content no longer matches the brokered upload.", nameof(body));
            }
        }
    }

    private void ExpireNoLock(DateTimeOffset now)
    {
        foreach (var pair in _uploads.ToArray())
        {
            if (!pair.Value.Completed && now - pair.Value.TouchedUtc >= Expiry)
            {
                _uploads.Remove(pair.Key);
                pair.Value.Dispose();
            }
        }
    }

    private static bool IsPlainFilePath(string inputRoot, string fullPath)
    {
        try
        {
            var inputAttributes = File.GetAttributes(inputRoot);
            if ((inputAttributes & FileAttributes.ReparsePoint) != 0)
            {
                return false;
            }

            var fileAttributes = File.GetAttributes(fullPath);
            return (fileAttributes & FileAttributes.ReparsePoint) == 0
                && (fileAttributes & FileAttributes.Directory) == 0;
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or ArgumentException)
        {
            return false;
        }
    }

    private static IReadOnlyDictionary<string, string> ParseQuery(string query)
    {
        var result = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var pair in query.Split('&', StringSplitOptions.RemoveEmptyEntries))
        {
            var parts = pair.Split('=', 2);
            if (parts.Length == 2)
            {
                result[Uri.UnescapeDataString(parts[0])] = Uri.UnescapeDataString(parts[1]);
            }
        }

        return result;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandle(SafeHandle file, out ByHandleFileInformation fileInformation);

    [StructLayout(LayoutKind.Sequential)]
    private struct ByHandleFileInformation
    {
        public uint FileAttributes;
        public FILETIME CreationTime;
        public FILETIME LastAccessTime;
        public FILETIME LastWriteTime;
        public uint VolumeSerialNumber;
        public uint FileSizeHigh;
        public uint FileSizeLow;
        public uint NumberOfLinks;
        public uint FileIndexHigh;
        public uint FileIndexLow;
    }

    private sealed class UploadState : IDisposable
    {
        public IncrementalHash Hash { get; } = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        public long Size { get; set; }
        public bool Completed { get; set; }
        public string? FinalHashHex { get; set; }
        public string? SessionId { get; set; }
        public DateTimeOffset TouchedUtc { get; set; } = DateTimeOffset.UtcNow;
        public void Dispose() => Hash.Dispose();
    }
}
