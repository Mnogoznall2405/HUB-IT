using System.IO;
using System.Security.Cryptography;
using System.Text.Json;

namespace Hub.Desktop.OpenCode;

public sealed record OpenCodeRuntimeArtifactSet(
    string RuntimeRoot,
    string BunExe,
    string PipeShimJs);

public sealed record OpenCodeRuntimeArtifactManifestEntry(string RelativePath, long SizeBytes, string Sha256);

/// <summary>
/// Validates the complete OpenCode runtime tree against a signed-in-source manifest before any byte is executed.
/// The validator never trusts provenance files, file names alone, or a caller-supplied executable path.
/// </summary>
public static class OpenCodeRuntimeArtifactValidator
{
    public static OpenCodeRuntimeArtifactSet Validate(string runtimeRoot, string manifestPath)
    {
        if (string.IsNullOrWhiteSpace(runtimeRoot) || !Path.IsPathFullyQualified(runtimeRoot))
        {
            throw new ArgumentException("A fully qualified OpenCode runtime root is required.", nameof(runtimeRoot));
        }

        if (string.IsNullOrWhiteSpace(manifestPath) || !Path.IsPathFullyQualified(manifestPath))
        {
            throw new ArgumentException("A fully qualified OpenCode artifact manifest path is required.", nameof(manifestPath));
        }

        var fullRuntimeRoot = Path.GetFullPath(runtimeRoot).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        if (!Directory.Exists(fullRuntimeRoot))
        {
            throw MissingArtifact(fullRuntimeRoot);
        }

        AssertRegularDirectory(fullRuntimeRoot);
        if (!File.Exists(manifestPath) || (File.GetAttributes(manifestPath) & FileAttributes.ReparsePoint) != 0)
        {
            throw MissingArtifact(manifestPath);
        }

        var expectedFiles = ReadManifest(manifestPath);
        ValidateRuntimeTree(fullRuntimeRoot, expectedFiles);
        var bunExe = Path.Combine(fullRuntimeRoot, "bun.exe");
        var pipeShim = Path.Combine(fullRuntimeRoot, "pipe-shim.js");
        if (!expectedFiles.ContainsKey("bun.exe") || !expectedFiles.ContainsKey("pipe-shim.js"))
        {
            throw new InvalidOperationException("The OpenCode artifact manifest must list bun.exe and pipe-shim.js at the runtime root.");
        }

        return new OpenCodeRuntimeArtifactSet(fullRuntimeRoot, bunExe, pipeShim);
    }

    public static IReadOnlyDictionary<string, OpenCodeRuntimeArtifactManifestEntry> ReadManifest(string manifestPath)
    {
        using var manifest = JsonDocument.Parse(File.ReadAllBytes(manifestPath), new JsonDocumentOptions { MaxDepth = 16 });
        var result = new Dictionary<string, OpenCodeRuntimeArtifactManifestEntry>(StringComparer.OrdinalIgnoreCase);
        foreach (var file in manifest.RootElement.GetProperty("runtimeFiles").EnumerateArray())
        {
            var relativePath = NormalizeManifestRelativePath(file.GetProperty("path").GetString()!);
            var expectedSize = file.GetProperty("sizeBytes").GetInt64();
            var expectedHash = file.GetProperty("sha256").GetString() ?? string.Empty;
            if (expectedSize < 0 || expectedHash.Length != 64 || !expectedHash.All(Uri.IsHexDigit))
            {
                throw new InvalidOperationException("OpenCode artifact manifest contains an invalid size or SHA256 entry for " + relativePath);
            }

            if (!result.TryAdd(relativePath, new OpenCodeRuntimeArtifactManifestEntry(relativePath, expectedSize, expectedHash)))
            {
                throw new InvalidOperationException("OpenCode artifact manifest contains a duplicate runtime path: " + relativePath);
            }
        }

        if (result.Count == 0)
        {
            throw new InvalidOperationException("OpenCode artifact manifest does not list any runtime files.");
        }

        return result;
    }

    private static string NormalizeManifestRelativePath(string value)
    {
        if (string.IsNullOrWhiteSpace(value)
            || value.IndexOf('\0') >= 0
            || value.Contains(':', StringComparison.Ordinal)
            || value.StartsWith('/')
            || value.StartsWith('\\'))
        {
            throw new InvalidOperationException("OpenCode artifact manifest path is not a valid relative path: " + value);
        }

        var segments = value.Split(['/', '\\'], StringSplitOptions.None);
        if (segments.Any(segment => segment.Length == 0 || segment is "." or ".."))
        {
            throw new InvalidOperationException("OpenCode artifact manifest path contains an empty, current, or parent traversal segment: " + value);
        }

        return string.Join('/', segments);
    }

    private static void ValidateRuntimeTree(string runtimeRoot, IReadOnlyDictionary<string, OpenCodeRuntimeArtifactManifestEntry> expectedFiles)
    {
        var requiredDirectories = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var relativePath in expectedFiles.Keys)
        {
            var segments = relativePath.Split('/');
            var current = string.Empty;
            for (var index = 0; index < segments.Length - 1; index++)
            {
                current = current.Length == 0 ? segments[index] : current + "/" + segments[index];
                requiredDirectories.Add(current);
            }
        }

        var actualFiles = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var pendingDirectories = new Stack<string>();
        pendingDirectories.Push(runtimeRoot);
        while (pendingDirectories.Count > 0)
        {
            var directory = pendingDirectories.Pop();
            AssertRegularDirectory(directory);
            foreach (var entry in Directory.EnumerateFileSystemEntries(directory))
            {
                var attributes = File.GetAttributes(entry);
                if ((attributes & FileAttributes.ReparsePoint) != 0)
                {
                    throw new InvalidOperationException("OpenCode artifact runtime path components must not be reparse points: " + entry);
                }

                var relativePath = GetRuntimeRelativePath(runtimeRoot, entry);
                if ((attributes & FileAttributes.Directory) != 0)
                {
                    if (!requiredDirectories.Contains(relativePath))
                    {
                        throw new InvalidOperationException("OpenCode artifact runtime contains an unlisted directory: " + entry);
                    }

                    pendingDirectories.Push(entry);
                    continue;
                }

                if ((attributes & (FileAttributes.Offline | FileAttributes.Device)) != 0 || !File.Exists(entry))
                {
                    throw new InvalidOperationException("OpenCode artifact runtime entry is not a regular file or directory: " + entry);
                }

                if (!expectedFiles.TryGetValue(relativePath, out var expected))
                {
                    throw new InvalidOperationException("OpenCode artifact runtime contains a file that is not listed in the manifest: " + entry);
                }

                actualFiles.Add(relativePath);
                ValidateFile(entry, expected);
            }
        }

        foreach (var expected in expectedFiles.Values)
        {
            if (!actualFiles.Contains(expected.RelativePath))
            {
                throw MissingArtifact(Path.Combine(runtimeRoot, expected.RelativePath.Replace('/', Path.DirectorySeparatorChar)));
            }
        }
    }

    private static void ValidateFile(string path, OpenCodeRuntimeArtifactManifestEntry expected)
    {
        var info = new FileInfo(path);
        if (info.Length != expected.SizeBytes)
        {
            throw new InvalidOperationException($"OpenCode artifact size mismatch for {path}: expected {expected.SizeBytes}, got {info.Length}.");
        }

        using var stream = File.OpenRead(path);
        var actualHash = Convert.ToHexString(SHA256.HashData(stream));
        if (!string.Equals(actualHash, expected.Sha256, StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException($"OpenCode artifact SHA256 mismatch for {path}: expected {expected.Sha256}, got {actualHash}.");
        }
    }

    private static string GetRuntimeRelativePath(string runtimeRoot, string path)
    {
        var fullRoot = Path.GetFullPath(runtimeRoot).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        var fullPath = Path.GetFullPath(path);
        var prefix = fullRoot + Path.DirectorySeparatorChar;
        if (!fullPath.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException("OpenCode artifact path escapes the runtime root: " + path);
        }

        return fullPath[prefix.Length..].Replace(Path.DirectorySeparatorChar, '/').Replace(Path.AltDirectorySeparatorChar, '/');
    }

    private static void AssertRegularDirectory(string path)
    {
        var attributes = File.GetAttributes(path);
        if ((attributes & FileAttributes.ReparsePoint) != 0)
        {
            throw new InvalidOperationException("OpenCode artifact directory must not be a reparse point: " + path);
        }

        if ((attributes & FileAttributes.Directory) == 0)
        {
            throw new InvalidOperationException("OpenCode artifact directory is not a regular directory: " + path);
        }
    }

    private static InvalidOperationException MissingArtifact(string path)
    {
        return new InvalidOperationException("The OpenCode runtime artifact is missing or incomplete: " + path);
    }
}

public interface IOpenCodeRuntimeArtifactProvider
{
    OpenCodeRuntimeArtifactSet ResolveAndValidate();
}

/// <summary>
/// Explicit artifact locator. Production layout is <c>&lt;app&gt;/opencode/runtime</c> plus a manifest beside it.
/// HUB_OPENCODE_ARTIFACT_ROOT is honored only when the caller explicitly constructs a development/test resolver.
/// </summary>
public sealed class OpenCodeRuntimeArtifactProvider : IOpenCodeRuntimeArtifactProvider
{
    private readonly string _artifactRoot;
    private readonly string _manifestPath;

    private OpenCodeRuntimeArtifactProvider(string artifactRoot, string manifestPath)
    {
        _artifactRoot = Path.GetFullPath(artifactRoot);
        _manifestPath = Path.GetFullPath(manifestPath);
    }

    public static OpenCodeRuntimeArtifactProvider ForProductionLayout(string applicationBaseDirectory)
    {
        var root = Path.Combine(applicationBaseDirectory, "opencode");
        return new OpenCodeRuntimeArtifactProvider(root, Path.Combine(root, "artifact-manifest.json"));
    }

    public static OpenCodeRuntimeArtifactProvider ForDevelopmentOrTest(string artifactRoot, string manifestPath)
    {
        return new OpenCodeRuntimeArtifactProvider(artifactRoot, manifestPath);
    }

    public static OpenCodeRuntimeArtifactProvider? TryCreateDevelopmentFromEnvironment()
    {
        var artifactRoot = Environment.GetEnvironmentVariable("HUB_OPENCODE_ARTIFACT_ROOT");
        if (string.IsNullOrWhiteSpace(artifactRoot))
        {
            return null;
        }

        var fullRoot = Path.GetFullPath(artifactRoot);
        var directory = new DirectoryInfo(fullRoot);
        while (directory is not null)
        {
            var candidate = Path.Combine(directory.FullName, "desktop", "opencode-shim", "artifact-manifest.json");
            if (File.Exists(candidate))
            {
                return new OpenCodeRuntimeArtifactProvider(fullRoot, candidate);
            }

            directory = directory.Parent;
        }

        throw new InvalidOperationException("HUB_OPENCODE_ARTIFACT_ROOT is set, but no desktop/opencode-shim/artifact-manifest.json trust anchor was found in its parent directories.");
    }

    public OpenCodeRuntimeArtifactSet ResolveAndValidate()
    {
        return OpenCodeRuntimeArtifactValidator.Validate(
            Path.Combine(_artifactRoot, "runtime"),
            _manifestPath);
    }
}
