using System.ComponentModel;
using System.IO;
using System.IO.Compression;
using System.Runtime.InteropServices;
using System.Security.Cryptography;

namespace Hub.Desktop.OpenCode;

internal static class OpenCodeAgentPackage
{
    // The caller verifies the archive digest and owns the stream and staging cleanup.
    internal static async Task ExtractAsync(
        Stream archiveStream,
        string manifestPath,
        string stagingRuntimeDirectory,
        CancellationToken cancellationToken,
        bool ocrOnly = false)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var expected = ReadPinnedManifest(Path.GetFullPath(manifestPath))
            .Where(pair => pair.Key.StartsWith("ocr/", StringComparison.OrdinalIgnoreCase) == ocrOnly)
            .ToDictionary(pair => pair.Key, pair => pair.Value, StringComparer.Ordinal);
        if (expected.Count == 0)
            throw new InvalidDataException("Missing component in OpenCode manifest.");
        archiveStream.Position = 0;
        using var archive = new ZipArchive(archiveStream, ZipArchiveMode.Read, leaveOpen: true);
        ValidateEntries(archive, expected, cancellationToken);

        var root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(stagingRuntimeDirectory));
        using var parent = new OpenCodeExportDirectory(
            Path.GetDirectoryName(root) ?? throw new IOException("Missing staging parent."), createMissing: true);
        cancellationToken.ThrowIfCancellationRequested();
        // Directory.CreateDirectory would silently accept an existing directory.
        if (!CreateDirectoryW(root, IntPtr.Zero))
            throw new IOException("Cannot create a new OpenCode staging directory.", new Win32Exception(Marshal.GetLastWin32Error()));

        using var staging = new OpenCodeExportDirectory(root);
        var buffer = new byte[64 * 1024];
        foreach (var entry in archive.Entries)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var pin = expected[entry.FullName];
            var path = Path.GetFullPath(pin.RelativePath, staging.FullPath);
            if (!path.StartsWith(staging.FullPath + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("OpenCode package path escapes staging.");

            // Pin each ancestor against replacement and open only a new, regular file.
            using var directory = new OpenCodeExportDirectory(Path.GetDirectoryName(path)!, createMissing: true);
            using var source = entry.Open();
            await using var destination = directory.CreateTemporary(Path.GetFileName(path));
            await CopyVerifiedAsync(source, destination, pin, buffer, cancellationToken).ConfigureAwait(false);
        }
    }

    private static IReadOnlyDictionary<string, OpenCodeRuntimeArtifactManifestEntry> ReadPinnedManifest(string path)
    {
        using var directory = new OpenCodeExportDirectory(Path.GetDirectoryName(path)!);
        using var manifest = directory.OpenRead(Path.GetFileName(path));
        return OpenCodeRuntimeArtifactValidator.ReadManifest(path);
    }

    private static void ValidateEntries(
        ZipArchive archive,
        IReadOnlyDictionary<string, OpenCodeRuntimeArtifactManifestEntry> expected,
        CancellationToken cancellationToken)
    {
        if (archive.Entries.Count != expected.Count)
            throw new InvalidDataException("OpenCode package file count differs from the manifest.");

        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var entry in archive.Entries)
        {
            cancellationToken.ThrowIfCancellationRequested();
            // ReadManifest uses Windows case-insensitive lookup. ZIP names must match verbatim.
            if (!expected.TryGetValue(entry.FullName, out var pin) || entry.FullName != pin.RelativePath
                || !seen.Add(entry.FullName))
                throw new InvalidDataException("Unexpected or duplicate OpenCode package entry.");

            var unixType = (entry.ExternalAttributes >> 16) & 0xF000;
            const FileAttributes unsafeAttributes = FileAttributes.ReparsePoint | FileAttributes.Directory | FileAttributes.Device;
            if (unixType is not (0 or 0x8000) || ((FileAttributes)entry.ExternalAttributes & unsafeAttributes) != 0)
                throw new InvalidDataException("OpenCode package entry is not a regular file: " + pin.RelativePath);

            if (entry.Length != pin.SizeBytes)
                throw new InvalidDataException("OpenCode package size mismatch: " + pin.RelativePath);
        }
    }

    private static async Task CopyVerifiedAsync(
        Stream source,
        Stream destination,
        OpenCodeRuntimeArtifactManifestEntry pin,
        byte[] buffer,
        CancellationToken cancellationToken)
    {
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        var remaining = pin.SizeBytes;
        int read;
        while ((read = await source.ReadAsync(buffer, cancellationToken).ConfigureAwait(false)) != 0)
        {
            if (read > remaining)
                throw new InvalidDataException("OpenCode package size exceeds manifest: " + pin.RelativePath);
            remaining -= read;
            hash.AppendData(buffer, 0, read);
            await destination.WriteAsync(buffer.AsMemory(0, read), cancellationToken).ConfigureAwait(false);
        }

        if (remaining != 0)
            throw new InvalidDataException("OpenCode package size mismatch: " + pin.RelativePath);
        if (!string.Equals(Convert.ToHexString(hash.GetHashAndReset()), pin.Sha256, StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("OpenCode package SHA256 mismatch: " + pin.RelativePath);
    }

    [DllImport("kernel32.dll", ExactSpelling = true, CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CreateDirectoryW(string path, IntPtr securityAttributes);
}
