using System.Security.Cryptography;
using System.Text.Json;

namespace Hub.Desktop.Tests;

internal sealed record OpenCodeShimArtifactSet(
    string RuntimeRoot,
    string BunExe,
    string PipeShimJs,
    string PhotonWasm,
    string PtyPackageDirectory);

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

        var runtimeRoot = Path.Combine(artifactRoot, "runtime");
        var manifestPath = Path.Combine(repositoryRoot, "desktop", "opencode-shim", "artifact-manifest.json");
        using var manifest = JsonDocument.Parse(File.ReadAllBytes(manifestPath));
        var files = manifest.RootElement.GetProperty("runtimeFiles").EnumerateArray().ToArray();
        foreach (var file in files)
        {
            var relativePath = file.GetProperty("path").GetString()!;
            var path = Path.GetFullPath(Path.Combine(runtimeRoot, relativePath.Replace('/', Path.DirectorySeparatorChar)));
            if (!path.StartsWith(Path.GetFullPath(runtimeRoot) + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidOperationException("OpenCode artifact manifest path escapes the runtime root: " + relativePath);
            }

            if (!File.Exists(path))
            {
                throw MissingArtifact(path);
            }

            if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
            {
                throw new InvalidOperationException("OpenCode artifact must be a regular file, not a reparse point: " + path);
            }

            var info = new FileInfo(path);
            var expectedSize = file.GetProperty("sizeBytes").GetInt64();
            var expectedHash = file.GetProperty("sha256").GetString();
            if (info.Length != expectedSize)
            {
                throw new InvalidOperationException($"OpenCode artifact size mismatch for {path}: expected {expectedSize}, got {info.Length}. Rebuild with scripts/desktop/install-opencode-shim-artifacts.ps1 or desktop/opencode-shim/build-opencode-shim.ps1.");
            }

            using var stream = File.OpenRead(path);
            var actualHash = Convert.ToHexString(SHA256.HashData(stream));
            if (!string.Equals(actualHash, expectedHash, StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidOperationException($"OpenCode artifact SHA256 mismatch for {path}: expected {expectedHash}, got {actualHash}. Rebuild with scripts/desktop/install-opencode-shim-artifacts.ps1 or desktop/opencode-shim/build-opencode-shim.ps1.");
            }
        }

        var result = new OpenCodeShimArtifactSet(
            runtimeRoot,
            Path.Combine(runtimeRoot, "bun.exe"),
            Path.Combine(runtimeRoot, "pipe-shim.js"),
            Path.Combine(runtimeRoot, "photon_rs_bg-bq08arze.wasm"),
            Path.Combine(runtimeRoot, "node_modules", "@opencode", "pty-win32-x64"));
        if (!Directory.Exists(result.PtyPackageDirectory))
        {
            throw MissingArtifact(result.PtyPackageDirectory);
        }

        return result;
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
}
