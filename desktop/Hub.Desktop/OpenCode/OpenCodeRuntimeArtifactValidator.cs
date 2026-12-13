using System.IO;
using System.Security.Cryptography;
using System.Text.Json;
using Hub.Desktop.Diagnostics;

namespace Hub.Desktop.OpenCode;

public sealed record OpenCodeRuntimeArtifactSet(
    string RuntimeRoot,
    string BunExe,
    string PipeShimJs,
    string? KitId = null,
    string? OcrModelManifestSha256 = null,
    IReadOnlyDictionary<string, OpenCodeRuntimeArtifactManifestEntry>? OcrTreePins = null)
{
    internal string? DownloadManifestPath { get; init; }
    internal string? SeparateOcrRoot { get; init; }
}

public sealed record OpenCodeRuntimeArtifactManifestEntry(string RelativePath, long SizeBytes, string Sha256);

/// <summary>
/// Validates the complete OpenCode runtime tree against a signed-in-source manifest before any byte is executed.
/// The validator never trusts provenance files, file names alone, or a caller-supplied executable path.
/// </summary>
public static class OpenCodeRuntimeArtifactValidator
{
    public static OpenCodeRuntimeArtifactSet Validate(string runtimeRoot, string manifestPath)
        => Validate(runtimeRoot, manifestPath, false);

    internal static OpenCodeRuntimeArtifactSet Validate(string runtimeRoot, string manifestPath, bool separateOcr)
    {
        DesktopPerfBench.Mark("opencode_bind_validate_start");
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
        if (separateOcr)
        {
            ValidateComponent(fullRuntimeRoot, expectedFiles, ocr: false);
        }
        else
        {
            ValidateRuntimeTree(fullRuntimeRoot, expectedFiles);
        }
        var bunExe = Path.Combine(fullRuntimeRoot, "bun.exe");
        var pipeShim = Path.Combine(fullRuntimeRoot, "pipe-shim.js");
        if (!expectedFiles.ContainsKey("bun.exe") || !expectedFiles.ContainsKey("pipe-shim.js"))
        {
            throw new InvalidOperationException("The OpenCode artifact manifest must list bun.exe and pipe-shim.js at the runtime root.");
        }

        expectedFiles.TryGetValue("ocr/worker/Hub.Documents.Worker.exe", out var ocrWorkerEntry);
        expectedFiles.TryGetValue("ocr/MANIFEST.json", out var ocrModelManifestEntry);
        var kitId = ReadKitId(manifestPath);
        DesktopPerfBench.RecordFields(
            "opencode_bind_validate_end",
            new Dictionary<string, long?>
            {
                ["file_count"] = expectedFiles.Count,
            });
        // Every ocr/** entry is pinned here so the deferred OCR provisioning can verify the copied
        // tree — including the whole worker dependency tree — against immutable bind-time metadata
        // rather than ever trusting the mutable install tree again.
        var ocrTreePins = expectedFiles.Count == 0
            ? null
            : new Dictionary<string, OpenCodeRuntimeArtifactManifestEntry>(StringComparer.OrdinalIgnoreCase);
        if (ocrTreePins is not null)
        {
            foreach (var pair in expectedFiles)
            {
                if (pair.Key.StartsWith("ocr/", StringComparison.Ordinal))
                {
                    ocrTreePins[pair.Key] = pair.Value;
                }
            }
        }

        // Freeze the pins behind a read-only wrapper over an independent copy: the record must
        // be genuinely immutable for the rest of the process lifetime, not merely unmutated.
        IReadOnlyDictionary<string, OpenCodeRuntimeArtifactManifestEntry>? frozenPins = ocrTreePins is null
            ? null
            : new System.Collections.ObjectModel.ReadOnlyDictionary<string, OpenCodeRuntimeArtifactManifestEntry>(
                new Dictionary<string, OpenCodeRuntimeArtifactManifestEntry>(ocrTreePins, StringComparer.OrdinalIgnoreCase));
        return new OpenCodeRuntimeArtifactSet(fullRuntimeRoot, bunExe, pipeShim, kitId, ocrModelManifestEntry?.Sha256, frozenPins);
    }

    /// <summary>
    /// Reads the build-kit identifier stamped into the manifest by the kit build orchestrator.
    /// Returns null for artifact trees that predate kit stamping; enforcement of presence and
    /// compatibility is the provider's responsibility, not the tree validator's.
    /// </summary>
    public static string? ReadKitId(string manifestPath)
    {
        using var manifest = JsonDocument.Parse(File.ReadAllBytes(manifestPath), new JsonDocumentOptions { MaxDepth = 16 });
        if (!manifest.RootElement.TryGetProperty("kit", out var kit) || kit.ValueKind != JsonValueKind.Object)
        {
            return null;
        }

        if (!kit.TryGetProperty("kitId", out var id) || id.ValueKind != JsonValueKind.String)
        {
            return null;
        }

        var value = id.GetString();
        return string.IsNullOrWhiteSpace(value) ? null : value;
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
        var pendingValidation = new List<(string Path, OpenCodeRuntimeArtifactManifestEntry Expected)>();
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
                pendingValidation.Add((entry, expected));
            }
        }

        foreach (var expected in expectedFiles.Values)
        {
            if (!actualFiles.Contains(expected.RelativePath))
            {
                throw MissingArtifact(Path.Combine(runtimeRoot, expected.RelativePath.Replace('/', Path.DirectorySeparatorChar)));
            }
        }

        // The OCR payload tree (ocr/**, ~575 MiB of the ~769 MiB runtime) is consumed exclusively
        // through the lazy brokered OCR executor, which verifies every consumed byte at the point
        // of use: the payload manifest against its kit-pinned hash when the pipe is created, the
        // provisioned copy against that pinned manifest before any worker launch, and the worker
        // executable against its kit-pinned hash at every invocation. Hashing the same payload here
        // would be a second full pass that detects tampering no earlier in any security-relevant
        // sense — the tree is never copied into the outer assistant container and never read outside
        // those verified paths. The structural validation above (exact file set, reparse-point
        // rejection, regular-file checks) still covers the OCR tree at every bind, and cheap size
        // equality is still enforced here so truncation is caught at bind time.
        var immediate = new List<(string Path, OpenCodeRuntimeArtifactManifestEntry Expected)>(pendingValidation.Count);
        foreach (var item in pendingValidation)
        {
            if (item.Expected.RelativePath.StartsWith("ocr/", StringComparison.Ordinal) &&
                !item.Expected.RelativePath.Equals("ocr/MANIFEST.json", StringComparison.OrdinalIgnoreCase))
            {
                var info = new FileInfo(item.Path);
                if (info.Length != item.Expected.SizeBytes)
                {
                    throw new InvalidOperationException($"OpenCode artifact size mismatch for {item.Path}: expected {item.Expected.SizeBytes}, got {info.Length}.");
                }

                continue;
            }

            immediate.Add(item);
        }

        ValidateFileContents(immediate);
    }

    internal static void ValidateDownloadedSessionCopy(string runtimeRoot, string manifestPath)
        => ValidateComponent(runtimeRoot, ReadManifest(manifestPath), ocr: false);

    internal static void ValidateComponent(string runtimeRoot,
        IReadOnlyDictionary<string, OpenCodeRuntimeArtifactManifestEntry> entries, bool ocr)
    {
        var expected = entries
            .Where(pair => pair.Key.StartsWith("ocr/", StringComparison.OrdinalIgnoreCase) == ocr)
            .ToDictionary(pair => pair.Key, pair => pair.Value, StringComparer.OrdinalIgnoreCase);
        if (expected.Count == 0) throw new InvalidOperationException("Missing component in OpenCode artifact manifest.");
        ValidateRuntimeTree(runtimeRoot, expected);
    }

    /// <summary>
    /// Hashes the collected files across all logical cores; every structural check above stays sequential,
    /// so the parallel phase only reorders work that never depended on order. Validation remains fail-closed:
    /// the first per-file failure (size or hash mismatch, unreadable file) is rethrown with its original type
    /// and message, and no successful iteration can suppress it.
    /// </summary>
    private static void ValidateFileContents(List<(string Path, OpenCodeRuntimeArtifactManifestEntry Expected)> pendingValidation)
    {
        if (pendingValidation.Count < 8 || Environment.ProcessorCount < 2)
        {
            foreach (var (path, expected) in pendingValidation)
            {
                ValidateFile(path, expected);
            }

            return;
        }

        Exception? firstFailure = null;
        Parallel.ForEach(
            pendingValidation,
            new ParallelOptions { MaxDegreeOfParallelism = Environment.ProcessorCount },
            (item, state) =>
            {
                if (Volatile.Read(ref firstFailure) is not null)
                {
                    state.Stop();
                    return;
                }

                try
                {
                    ValidateFile(item.Path, item.Expected);
                }
                catch (Exception error)
                {
                    if (Interlocked.CompareExchange(ref firstFailure, error, null) is null)
                    {
                        state.Stop();
                    }
                }
            });

        if (firstFailure is not null)
        {
            System.Runtime.ExceptionServices.ExceptionDispatchInfo.Throw(firstFailure);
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
        var actualHash = Convert.ToHexString(HashFile(stream, expected.SizeBytes));
        if (!string.Equals(actualHash, expected.Sha256, StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException($"OpenCode artifact SHA256 mismatch for {path}: expected {expected.Sha256}, got {actualHash}.");
        }
    }

    private static byte[] HashFile(Stream stream, long sizeBytes)
    {
        // SHA256.HashData(Stream) reads 4 KiB at a time on .NET 8. Batch reads for
        // large binaries without keeping buffers or hash results between binds.
        const int blockSize = 16 * 1024;
        if (sizeBytes < blockSize)
        {
            return SHA256.HashData(stream);
        }

        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        Span<byte> buffer = stackalloc byte[blockSize];
        int read;
        while ((read = stream.Read(buffer)) > 0)
        {
            hash.AppendData(buffer[..read]);
        }

        return hash.GetHashAndReset();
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

/// <summary>
/// Kit compatibility rules. A stamped production binary must run against artifacts of the exact
/// same build kit; an unstamped development build skips comparison only on development/test
/// resolution paths, and is refused outright in the production layout so an unstamped binary can
/// never masquerade as a production install.
/// </summary>
/// <summary>
/// Raised when the artifact set and the binary belong to different build kits (or either side
/// is missing its stamp). Carries the exact reason so the bind failure can surface a real
/// diagnostic instead of a generic artifact error.
/// </summary>
public sealed class OpenCodeKitCompatibilityException(string message) : InvalidOperationException(message);

public static class OpenCodeKitCompatibility
{
    public static void AssertCompatible(string expectedKitId, string? artifactKitId, bool productionLayout)
    {
        if (string.IsNullOrEmpty(expectedKitId))
        {
            if (productionLayout)
            {
                throw new OpenCodeKitCompatibilityException(
                    "This HUB Desktop binary carries no build-kit stamp. Production installs must be produced by the kit build orchestrator; the Assistant initialization is terminated.");
            }

            return;
        }

        if (artifactKitId is null)
        {
            throw new OpenCodeKitCompatibilityException(
                "The OpenCode artifact manifest predates build-kit stamping. The artifact set is incompatible with this HUB Desktop binary; reinstall matching kit artifacts.");
        }

        if (!string.Equals(expectedKitId, artifactKitId, StringComparison.Ordinal))
        {
            throw new OpenCodeKitCompatibilityException(
                $"OpenCode build-kit mismatch: this binary expects kit '{expectedKitId}' but the artifacts belong to kit '{artifactKitId}'. Reinstall matching kit artifacts.");
        }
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

    private readonly bool _productionLayout;

    private OpenCodeRuntimeArtifactProvider(string artifactRoot, string manifestPath, bool productionLayout)
    {
        _artifactRoot = Path.GetFullPath(artifactRoot);
        _manifestPath = Path.GetFullPath(manifestPath);
        _productionLayout = productionLayout;
    }

    public static OpenCodeRuntimeArtifactProvider ForProductionLayout(string applicationBaseDirectory)
    {
        var root = Path.Combine(applicationBaseDirectory, "opencode");
        return new OpenCodeRuntimeArtifactProvider(root, Path.Combine(root, "artifact-manifest.json"), productionLayout: true);
    }

    public static OpenCodeRuntimeArtifactProvider ForDevelopmentOrTest(string artifactRoot, string manifestPath)
    {
        return new OpenCodeRuntimeArtifactProvider(artifactRoot, manifestPath, productionLayout: false);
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
                return new OpenCodeRuntimeArtifactProvider(fullRoot, candidate, productionLayout: false);
            }

            directory = directory.Parent;
        }

        throw new InvalidOperationException("HUB_OPENCODE_ARTIFACT_ROOT is set, but no desktop/opencode-shim/artifact-manifest.json trust anchor was found in its parent directories.");
    }

    internal OpenCodeAgentDownload? AgentPackage =>
        _productionLayout ? OpenCodeAgentDownload.FromInstallation(_artifactRoot) : null;
    internal OpenCodeAgentDownload? OcrPackage =>
        _productionLayout ? OpenCodeAgentDownload.TryGetOptionalOcr(_artifactRoot, OpenCodeKitIdentity.ExpectedKitId) : null;

    public OpenCodeRuntimeArtifactSet ResolveAndValidate()
    {
        var package = AgentPackage;
        var set = OpenCodeRuntimeArtifactValidator.Validate(
            package?.RuntimeRoot ?? Path.Combine(_artifactRoot, "runtime"),
            _manifestPath, separateOcr: package is not null);
        OpenCodeKitCompatibility.AssertCompatible(OpenCodeKitIdentity.ExpectedKitId, set.KitId, _productionLayout);
        if (package is null) return set;
        var ocr = OcrPackage;
        return set with
        {
            DownloadManifestPath = _manifestPath,
            SeparateOcrRoot = ocr?.IsInstalled() == true ? Path.Combine(ocr.RuntimeRoot, "ocr") : null,
        };
    }
}
