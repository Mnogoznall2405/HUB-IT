using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.RegularExpressions;
using Hub.Desktop.Configuration;
using Hub.Desktop.Diagnostics;

namespace Hub.Desktop.OpenCode;

internal sealed class OpenCodeAgentDownload
{
    private const long MaxSize = 1024L * 1024 * 1024;
    private static readonly HttpClient Client = new(new HttpClientHandler
    {
        AllowAutoRedirect = false,
        UseCookies = false,
        UseDefaultCredentials = false,
    }) { Timeout = TimeSpan.FromMinutes(2) };

    private readonly HttpClient _client;
    private readonly string _manifestPath;
    private readonly string _cacheRoot;
    private readonly Uri _uri;
    private readonly string _sha256;
    private readonly long _size;
    private readonly bool _ocr;

    internal string RuntimeRoot { get; }
    internal long SizeBytes => _size;

    internal static OpenCodeAgentDownload? FromInstallation(string root)
    {
        if (!File.Exists(Path.Combine(root, "agent-package.json")))
        {
            return null;
        }

        return new(root, Path.Combine(DesktopPaths.Root, "AgentPackages"), OpenCodeKitIdentity.ExpectedKitId, Client);
    }

    internal static OpenCodeAgentDownload? TryGetOptionalOcr(string root, string expectedKitId)
    {
        try
        {
            return new(root, Path.Combine(DesktopPaths.Root, "AgentPackages"), expectedKitId, Client, ocr: true);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or InvalidDataException
            or InvalidOperationException or JsonException or KeyNotFoundException or FormatException)
        {
            DesktopLog.Warning($"OCR package metadata unavailable; error={ex.GetType().Name}");
            return null;
        }
    }

    internal OpenCodeAgentDownload(string root, string cacheRoot, string expectedKitId, HttpClient client, bool ocr = false)
    {
        _ocr = ocr;
        _client = client;
        _cacheRoot = cacheRoot;
        _manifestPath = Path.Combine(root, "artifact-manifest.json");
        var descriptor = Path.Combine(root, ocr ? "ocr-package.json" : "agent-package.json");
        if (new FileInfo(descriptor).Length > 4096
            || (File.GetAttributes(descriptor) & FileAttributes.ReparsePoint) != 0
            || (File.GetAttributes(_manifestPath) & FileAttributes.ReparsePoint) != 0)
        {
            throw new InvalidDataException("Invalid local agent package metadata.");
        }

        OpenCodeKitCompatibility.AssertCompatible(expectedKitId, OpenCodeRuntimeArtifactValidator.ReadKitId(_manifestPath), true);
        using var json = JsonDocument.Parse(File.ReadAllBytes(descriptor));
        var package = json.RootElement;
        var component = ocr ? "OCR" : "Agent";
        var name = $"HUB-{component}-{expectedKitId}-win-x64.zip";
        _size = package.GetProperty("sizeBytes").GetInt64();
        _sha256 = package.GetProperty("sha256").GetString() ?? "";
        if (!Regex.IsMatch(expectedKitId, @"\Akit-[0-9]{8}-[0-9]{6}-[0-9a-f]{8}\z")
            || package.GetProperty("schemaVersion").GetInt32() != 1
            || package.GetProperty("kitId").GetString() != expectedKitId
            || package.GetProperty("fileName").GetString() != name
            || _size is <= 0 or > MaxSize || _sha256.Length != 64 || !_sha256.All(Uri.IsHexDigit))
        {
            throw new InvalidDataException("Invalid agent package identity.");
        }

        // Neither the web frame nor the downloaded content supplies a URL or a trust anchor.
        _uri = new Uri("https://hubit.zsgp.ru/desktop-updates/agents/" + name);
        // A shell-only update can reuse an unchanged component without downloading it again.
        RuntimeRoot = Path.Combine(cacheRoot, component + "-" + _sha256.ToLowerInvariant());
    }

    internal bool IsInstalled()
    {
        if (!Directory.Exists(RuntimeRoot)) return false;
        var entries = OpenCodeRuntimeArtifactValidator.ReadManifest(_manifestPath);
        try
        {
            OpenCodeRuntimeArtifactValidator.ValidateComponent(RuntimeRoot, entries, _ocr);
            return true;
        }
        catch (Exception ex) when (ex is IOException or InvalidOperationException or UnauthorizedAccessException)
        {
            return false;
        }
    }

    internal async Task InstallAsync(Action<string, long, long> progress, CancellationToken cancellationToken)
    {
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        limit.CancelAfter(TimeSpan.FromMinutes(15));
        var token = limit.Token;
        progress("waiting", 0, _size);
        Directory.CreateDirectory(_cacheRoot);
        if ((File.GetAttributes(_cacheRoot) & FileAttributes.ReparsePoint) != 0)
        {
            throw new IOException("Invalid agent cache directory.");
        }

        // Different Desktop processes for the same Windows account can open the assistant together.
        using var installLock = await AcquireLockAsync(token).ConfigureAwait(false);
        if (IsInstalled())
        {
            return;
        }

        // Keep temporary paths short for Win32 extraction on long Windows profiles.
        // The permanent cache stays content-addressed; only the staging name is random.
        var stage = Path.Combine(_cacheRoot, ".install-" + Guid.NewGuid().ToString("N"));
        try
        {
            await using var archive = new FileStream(stage + ".zip", FileMode.CreateNew, FileAccess.ReadWrite,
                FileShare.None, 131072, FileOptions.Asynchronous | FileOptions.DeleteOnClose);
            await DownloadAsync(archive, progress, token).ConfigureAwait(false);
            archive.Position = 0;
            progress("extract", _size, _size);
            await OpenCodeAgentPackage.ExtractAsync(archive, _manifestPath, stage, token, _ocr).ConfigureAwait(false);
            token.ThrowIfCancellationRequested();
            await PublishVerifiedTreeAsync(stage, token).ConfigureAwait(false);
        }
        finally
        {
            if (Directory.Exists(stage))
            {
                Directory.Delete(stage, recursive: true);
            }
        }
    }

    private static async Task MoveTreeAsync(string source, string destination, CancellationToken token)
    {
        // Windows can report access denied when a short-lived reader blocks directory rename.
        // Retry only the move, under the install lock, never the download or verification.
        for (var attempt = 0; ; attempt++)
        {
            token.ThrowIfCancellationRequested();
            try
            {
                Directory.Move(source, destination);
                return;
            }
            catch (IOException ex) when (attempt < 5 && (uint)ex.HResult is 0x80070005u or 0x80070020u)
            {
                await Task.Delay(50 << attempt, token).ConfigureAwait(false);
            }
        }
    }

    private async Task PublishVerifiedTreeAsync(string stage, CancellationToken token)
    {
        if (!Directory.Exists(RuntimeRoot))
        {
            await MoveTreeAsync(stage, RuntimeRoot, token).ConfigureAwait(false);
            return;
        }

        // Keep the damaged tree intact until a verified replacement is available.
        if ((File.GetAttributes(RuntimeRoot) & FileAttributes.ReparsePoint) != 0)
            throw new IOException("Invalid component cache directory.");
        var previous = stage + ".damaged";
        await MoveTreeAsync(RuntimeRoot, previous, token).ConfigureAwait(false);
        try
        {
            await MoveTreeAsync(stage, RuntimeRoot, token).ConfigureAwait(false);
        }
        catch
        {
            // Cancellation must not prevent restoring the original directory.
            await MoveTreeAsync(previous, RuntimeRoot, CancellationToken.None).ConfigureAwait(false);
            throw;
        }
    }

    private async Task<FileStream> AcquireLockAsync(CancellationToken token)
    {
        while (true)
        {
            token.ThrowIfCancellationRequested();
            try
            {
                return new FileStream(RuntimeRoot + ".lock", FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
            }
            catch (IOException ex) when ((ex.HResult & 0xffff) == 32)
            {
                await Task.Delay(300, token).ConfigureAwait(false);
            }
        }
    }

    private async Task DownloadAsync(Stream archive, Action<string, long, long> progress, CancellationToken token)
    {
        using var response = await _client.GetAsync(_uri, HttpCompletionOption.ResponseHeadersRead, token).ConfigureAwait(false);
        if (response.StatusCode != HttpStatusCode.OK ||
            (response.Content.Headers.ContentLength is long length && length != _size))
        {
            throw new InvalidDataException("Unexpected agent download response.");
        }

        await using var input = await response.Content.ReadAsStreamAsync(token).ConfigureAwait(false);
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        var clock = Stopwatch.StartNew();
        var buffer = new byte[131072];
        long received = 0;
        progress("download", 0, _size);
        int count;
        while ((count = await input.ReadAsync(buffer, token).ConfigureAwait(false)) > 0)
        {
            received += count;
            if (received > _size)
            {
                throw new InvalidDataException("Agent download exceeds expected size.");
            }

            hash.AppendData(buffer, 0, count);
            await archive.WriteAsync(buffer.AsMemory(0, count), token).ConfigureAwait(false);
            if (clock.ElapsedMilliseconds >= 250 || received == _size)
            {
                progress("download", received, _size);
                clock.Restart();
            }
        }

        if (received != _size || !Convert.ToHexString(hash.GetHashAndReset()).Equals(_sha256, StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidDataException("Incomplete or incorrect agent package.");
        }
    }
}
