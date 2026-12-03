using System.Security.Cryptography;
using System.Text.Json;
using Xunit;

namespace Hub.Desktop.Tests;

[CollectionDefinition("OpenCodeRealShim")]
public sealed class OpenCodeRealShimCollectionDefinition;

internal sealed record OpenCodeShimArtifactSet(
    string RuntimeRoot,
    string BunExe,
    string PipeShimJs,
    string PhotonWasm,
    string PtyPackageDirectory,
    string AgentToolsExe);

internal static class OpenCodeShimTestArtifacts
{
    private static readonly Lazy<OpenCodeShimArtifactSet> Current = new(ResolveAndValidate);

    public static OpenCodeShimArtifactSet Resolve() => Current.Value;

    private static OpenCodeShimArtifactSet ResolveAndValidate()
    {
        var repositoryRoot = FindRepositoryRoot();
        var artifactRoot = Environment.GetEnvironmentVariable("HUB_OPENCODE_ARTIFACT_ROOT");
        if (string.IsNullOrWhiteSpace(artifactRoot))
        {
            artifactRoot = Path.Combine(repositoryRoot, "artifacts", "opencode");
        }
        else if (!Path.IsPathRooted(artifactRoot))
        {
            artifactRoot = Path.GetFullPath(Path.Combine(repositoryRoot, artifactRoot));
        }

        var runtimeRoot = Path.GetFullPath(Path.Combine(artifactRoot, "runtime"));
        if (!Directory.Exists(runtimeRoot))
        {
            throw MissingArtifact(runtimeRoot);
        }

        AssertRegularDirectory(runtimeRoot);
        var manifestPath = Path.Combine(repositoryRoot, "desktop", "opencode-shim", "artifact-manifest.json");
        var expectedFiles = ReadManifest(manifestPath);
        ValidateRuntimeTree(runtimeRoot, expectedFiles);

        var result = new OpenCodeShimArtifactSet(
            runtimeRoot,
            Path.Combine(runtimeRoot, "bun.exe"),
            Path.Combine(runtimeRoot, "pipe-shim.js"),
            Path.Combine(runtimeRoot, "photon_rs_bg-bq08arze.wasm"),
            Path.Combine(runtimeRoot, "node_modules", "@opencode", "pty-win32-x64"),
            Path.Combine(runtimeRoot, "agent-tools", "Hub.AgentTools.exe"));
        AssertRegularDirectory(result.PtyPackageDirectory);
        if (!File.Exists(result.AgentToolsExe)) throw MissingArtifact(result.AgentToolsExe);
        return result;
    }

    internal static Dictionary<string, ManifestRuntimeFile> ReadManifest(string manifestPath)
    {
        using var manifest = JsonDocument.Parse(File.ReadAllBytes(manifestPath));
        var result = new Dictionary<string, ManifestRuntimeFile>(StringComparer.OrdinalIgnoreCase);
        foreach (var file in manifest.RootElement.GetProperty("runtimeFiles").EnumerateArray())
        {
            var relativePath = NormalizeManifestRelativePath(file.GetProperty("path").GetString()!);
            var expectedSize = file.GetProperty("sizeBytes").GetInt64();
            var expectedHash = file.GetProperty("sha256").GetString() ?? string.Empty;
            if (expectedSize < 0 || expectedHash.Length != 64 || !expectedHash.All(Uri.IsHexDigit))
            {
                throw new InvalidOperationException("OpenCode artifact manifest contains an invalid size or SHA256 entry for " + relativePath);
            }

            if (!result.TryAdd(relativePath, new ManifestRuntimeFile(relativePath, expectedSize, expectedHash)))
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

    internal static void ValidateRuntimeTree(string runtimeRoot, IReadOnlyDictionary<string, ManifestRuntimeFile> expectedFiles)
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

    private static void ValidateFile(string path, ManifestRuntimeFile expected)
    {
        var info = new FileInfo(path);
        if (info.Length != expected.SizeBytes)
        {
            throw new InvalidOperationException($"OpenCode artifact size mismatch for {path}: expected {expected.SizeBytes}, got {info.Length}. Rebuild with desktop/opencode-shim/build-opencode-shim.ps1.");
        }

        using var stream = File.OpenRead(path);
        var actualHash = Convert.ToHexString(SHA256.HashData(stream));
        if (!string.Equals(actualHash, expected.Sha256, StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException($"OpenCode artifact SHA256 mismatch for {path}: expected {expected.Sha256}, got {actualHash}. Rebuild with desktop/opencode-shim/build-opencode-shim.ps1.");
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
        return new InvalidOperationException("The opt-in OpenCode shim artifact is missing or incomplete: " + path + ". Build it with desktop/opencode-shim/build-opencode-shim.ps1 first.");
    }

    private static string FindRepositoryRoot()
    {
        var directory = new DirectoryInfo(AppContext.BaseDirectory);
        while (directory is not null)
        {
            if (File.Exists(Path.Combine(directory.FullName, "desktop", "Hub.Desktop.sln")))
            {
                return directory.FullName;
            }

            directory = directory.Parent;
        }

        throw new InvalidOperationException("Could not locate the repository root for OpenCode artifact discovery.");
    }

    internal sealed record ManifestRuntimeFile(string RelativePath, long SizeBytes, string Sha256);
}
