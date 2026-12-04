using System.Security.Cryptography;
using System.Text.Json;

namespace Hub.Documents.Ocr;

/// <summary>
/// Security boundary failure: a backend was asked to load a model/dictionary without a
/// valid manifest verification. This exception is intentionally distinct from per-document
/// processing failures — it must abort the worker, never degrade to a partial page result.
/// </summary>
public sealed class ModelIntegrityException : Exception
{
    public ModelIntegrityException(string message) : base(message) { }
}

// verifies SHA256 of model and dictionary files against a manifest BEFORE they are
// loaded into inference sessions or wordlists. A tampered/corrupt model is a supply
// chain vector — verification failure must prevent loading entirely.
public static class ModelIntegrity
{
    public const string KindLiteOnnx = "model";
    public const string KindDictionary = "dictionary";
    public const string KindStructure = "structure";
    public const string KindTessdataFast = "tessdata";
    public const string KindTessdataBest = "tessdatabest";

    private static readonly HashSet<string> KnownKinds = new(StringComparer.Ordinal)
    {
        KindLiteOnnx, KindDictionary, KindStructure, KindTessdataFast, KindTessdataBest
    };

    // The minimum load-bearing set of the production worker for each backend. A manifest
    // may carry extra files (they are hash-checked too), but absence of any of these entries
    // means the backend is not complete and must never start.
    public const string DefaultRecognizerFile = "PP-OCRv6_tiny_rec_cyrillic.onnx";

    // The lite required set depends on the recognizer actually being loaded: verifying a
    // v5 file when the engine will load v6tiny (or vice versa) leaves the real load-bearing
    // model unverified. The worker passes the resolved recognizer file explicitly.
    private static string[] LiteRequiredFiles(string? liteRecognizerFile) => new[]
    {
        "PP-OCRv5_mobile_det.onnx",
        string.IsNullOrEmpty(liteRecognizerFile) ? DefaultRecognizerFile : liteRecognizerFile,
        "cyrillic_keys.txt"
    };

    private static readonly IReadOnlyDictionary<string, string[]> RequiredFiles =
        new Dictionary<string, string[]>(StringComparer.Ordinal)
        {
            [KindLiteOnnx] = new[]
            {
                "PP-OCRv5_mobile_det.onnx",
                DefaultRecognizerFile,
                "cyrillic_keys.txt"
            },
            [KindDictionary] = new[] { "ru.txt", "en.txt" },
            // DocumentStructureAnalyzer fixed configuration: ru+en recognition, SLANet_plus
            // tables, no formulas/seals/unwarp. Text-line orientation is part of the OCR path.
            [KindStructure] = new[]
            {
                "PP-DocLayoutV3.onnx",
                "PP-DocLayoutV3_labels.txt",
                "PP-OCRv5_mobile_det.onnx",
                "PP-LCNet_x1_0_textline_ori.onnx",
                "PP-OCRv5_mobile_rec.onnx",
                "ppocrv5_dict.txt",
                "eslav_PP-OCRv5_mobile_rec.onnx",
                "ppocrv5_eslav_dict.txt",
                "SLANet_plus.onnx"
            },
            [KindTessdataFast] = new[] { "rus.traineddata", "eng.traineddata" },
            [KindTessdataBest] = new[] { "rus.traineddata", "eng.traineddata" }
        };

    // File families that can be consumed by the corresponding backend. Recursive scanning
    // closes the nested-cache hole: an unverified .onnx two levels down is as unacceptable
    // as one at the root. Metadata such as MANIFEST.json itself is not a load-bearing file.
    private static readonly IReadOnlyDictionary<string, string[]> LoadBearingExtensions =
        new Dictionary<string, string[]>(StringComparer.Ordinal)
        {
            [KindLiteOnnx] = new[] { ".onnx", ".txt" },
            [KindDictionary] = new[] { ".txt", ".bin" },
            [KindStructure] = new[] { ".onnx", ".txt", ".json" },
            [KindTessdataFast] = new[] { ".traineddata" },
            [KindTessdataBest] = new[] { ".traineddata" }
        };

    private sealed class ManifestFile
    {
        public string? kind { get; set; }
        public string? file { get; set; }
        public string? sha256 { get; set; }
    }

    private sealed class Manifest
    {
        public List<ManifestFile>? files { get; set; }
    }

    private sealed record ManifestEntry(string Kind, string File, string Sha256);

    // manifestPath: MANIFEST.json with entries {kind, file, sha256}. file may be a safe
    // relative path inside the backend directory (nested model caches); absolute paths,
    // drive/UNC syntax, empty segments and traversal are rejected. When requiredKinds is
    // null every kind present in the manifest is enforced. When it is supplied, exactly
    // those backends are enforced — used by the worker to verify a backend at the moment
    // that backend is actually about to load, while still rejecting malformed/unknown
    // manifest entries globally.
    public static bool Verify(
        string manifestPath,
        string modelDir,
        string wordlistDir,
        out string error,
        string structureDir = "",
        string tessdataDir = "",
        string tessdataBestDir = "",
        IEnumerable<string>? requiredKinds = null,
        string? liteRecognizerFile = null)
    {
        error = "";
        if (!File.Exists(manifestPath))
        {
            error = $"manifest not found: {manifestPath}";
            return false;
        }

        Manifest? manifest;
        try
        {
            manifest = JsonSerializer.Deserialize<Manifest>(File.ReadAllText(manifestPath));
        }
        catch (Exception ex)
        {
            error = $"manifest parse failed: {ex.GetType().Name}";
            return false;
        }
        if (manifest?.files == null || manifest.files.Count == 0)
        {
            error = "manifest has no file entries";
            return false;
        }

        var errors = new List<string>();
        var entries = new List<ManifestEntry>();
        var seenEntries = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        for (var index = 0; index < manifest.files.Count; index++)
        {
            var entry = manifest.files[index];
            if (string.IsNullOrWhiteSpace(entry.kind) || string.IsNullOrWhiteSpace(entry.file) || string.IsNullOrWhiteSpace(entry.sha256))
            {
                errors.Add($"manifest entry #{index} misses kind/file/sha256");
                continue;
            }

            var kind = entry.kind.Trim().ToLowerInvariant();
            if (!KnownKinds.Contains(kind))
            {
                errors.Add($"unknown manifest kind: {entry.kind}");
                continue;
            }
            if (!IsHex64(entry.sha256))
            {
                errors.Add($"invalid sha256 for manifest entry: {entry.file}");
                continue;
            }
            if (!TryNormalizeRelativePath(entry.file, out var normalizedFile))
            {
                // keep the historical "bare filename" wording as a stable diagnostic substring
                errors.Add($"manifest entry is not a bare filename or safe relative path: {entry.file}");
                continue;
            }

            var key = kind + "\n" + normalizedFile;
            if (!seenEntries.Add(key))
            {
                errors.Add($"duplicate manifest entry: {kind}/{normalizedFile}");
                continue;
            }
            entries.Add(new ManifestEntry(kind, normalizedFile, entry.sha256.Trim()));
        }

        var kindsToEnforce = new List<string>();
        if (requiredKinds == null)
        {
            kindsToEnforce.AddRange(entries.Select(e => e.Kind).Distinct(StringComparer.Ordinal));
        }
        else
        {
            foreach (var requested in requiredKinds)
            {
                var kind = (requested ?? "").Trim().ToLowerInvariant();
                if (!KnownKinds.Contains(kind))
                    errors.Add($"unknown required backend kind: {requested}");
                else if (!kindsToEnforce.Contains(kind, StringComparer.Ordinal))
                    kindsToEnforce.Add(kind);
            }
        }
        if (requiredKinds != null && kindsToEnforce.Count == 0)
            errors.Add("no backend kinds selected for verification");

        if (errors.Count > 0)
        {
            error = string.Join("; ", errors);
            return false;
        }

        foreach (var kind in kindsToEnforce)
        {
            var dir = DirectoryForKind(kind, modelDir, wordlistDir, structureDir, tessdataDir, tessdataBestDir);
            if (string.IsNullOrWhiteSpace(dir))
            {
                errors.Add($"directory not provided for backend: {kind}");
                continue;
            }
            if (!Directory.Exists(dir))
            {
                errors.Add($"directory not found for backend {kind}: {dir}");
                continue;
            }

            var kindEntries = entries.Where(e => e.Kind == kind).ToList();
            if (kindEntries.Count == 0)
            {
                errors.Add($"manifest has no entries for required backend: {kind}");
                continue;
            }

            var requiredList = kind == KindLiteOnnx ? LiteRequiredFiles(liteRecognizerFile) : RequiredFiles[kind];
            foreach (var requiredFile in requiredList)
            {
                if (!kindEntries.Any(e => SameManifestPath(e.File, requiredFile)))
                    errors.Add($"required file missing from manifest: {kind}/{requiredFile}");
            }

            var coveredPaths = new HashSet<string>(PathComparer);
            foreach (var entry in kindEntries)
            {
                if (!TryResolveInside(dir, entry.File, out var path))
                {
                    errors.Add($"manifest entry escapes backend directory: {kind}/{entry.File}");
                    continue;
                }
                coveredPaths.Add(path);
                if (!File.Exists(path))
                {
                    errors.Add($"missing file: {entry.File}");
                    continue;
                }
                var hash = ComputeSha256(path);
                if (!hash.Equals(entry.Sha256, StringComparison.OrdinalIgnoreCase))
                    errors.Add($"hash mismatch: {entry.File}");
            }

            try
            {
                foreach (var file in EnumerateLoadBearingFiles(dir, kind))
                {
                    var fullPath = Path.GetFullPath(file);
                    if (!coveredPaths.Contains(fullPath))
                        errors.Add($"unverified file present: {kind}/{Path.GetRelativePath(dir, fullPath)}");
                }
            }
            catch (Exception ex)
            {
                errors.Add($"directory enumeration failed for {kind}: {ex.GetType().Name}");
            }
        }

        error = errors.Count == 0 ? "" : string.Join("; ", errors);
        return errors.Count == 0;
    }

    private static string DirectoryForKind(
        string kind,
        string modelDir,
        string wordlistDir,
        string structureDir,
        string tessdataDir,
        string tessdataBestDir) => kind switch
        {
            KindLiteOnnx => modelDir,
            KindDictionary => wordlistDir,
            KindStructure => structureDir,
            KindTessdataFast => tessdataDir,
            KindTessdataBest => tessdataBestDir,
            _ => ""
        };

    private static IEnumerable<string> EnumerateLoadBearingFiles(string dir, string kind)
    {
        var extensions = LoadBearingExtensions[kind];
        // enumeration failure is a verification error at the call site, never a silent pass:
        // skipping here would let unverified files hide behind a permissions/io error.
        var files = Directory.EnumerateFiles(dir, "*", SearchOption.AllDirectories).ToList();
        foreach (var file in files)
        {
            // the manifest is the trust root, not input to an OCR backend; co-locating it is legitimate
            if (Path.GetFileName(file).Equals("MANIFEST.json", StringComparison.OrdinalIgnoreCase))
                continue;
            var ext = Path.GetExtension(file);
            if (extensions.Any(e => e.Equals(ext, StringComparison.OrdinalIgnoreCase)))
                yield return file;
        }
    }

    private static bool SameManifestPath(string a, string b) =>
        string.Equals(a, b, PathComparison);

    private static bool IsHex64(string value)
    {
        if (value.Length != 64) return false;
        foreach (var c in value)
            if (!(c is >= '0' and <= '9' or >= 'a' and <= 'f' or >= 'A' and <= 'F'))
                return false;
        return true;
    }

    // Normalizes nested relative paths to forward-slash form. The strict segment rules are
    // deliberate: rejecting ':' also closes Windows drive names and alternate data streams.
    private static bool TryNormalizeRelativePath(string file, out string normalized)
    {
        normalized = "";
        if (string.IsNullOrWhiteSpace(file) || file.IndexOf('\0') >= 0)
            return false;
        var unified = file.Replace('\\', '/');
        if (unified.StartsWith('/') || unified.Contains(':'))
            return false;
        var parts = unified.Split('/', StringSplitOptions.None);
        if (parts.Length == 0)
            return false;
        foreach (var part in parts)
            if (part.Length == 0 || part == "." || part == "..")
                return false;
        normalized = string.Join('/', parts);
        return true;
    }

    private static bool TryResolveInside(string baseDir, string relativeFile, out string fullPath)
    {
        fullPath = "";
        try
        {
            var baseFull = Path.GetFullPath(baseDir);
            var relativeOs = relativeFile.Replace('/', Path.DirectorySeparatorChar);
            var candidate = Path.GetFullPath(Path.Combine(baseFull, relativeOs));
            var prefix = baseFull.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)
                         + Path.DirectorySeparatorChar;
            if (!candidate.StartsWith(prefix, PathComparison))
                return false;
            fullPath = candidate;
            return true;
        }
        catch (Exception)
        {
            return false;
        }
    }

    private static StringComparer PathComparer =>
        OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal;

    private static StringComparison PathComparison =>
        OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;

    private static string ComputeSha256(string path)
    {
        using var stream = File.OpenRead(path);
        var hash = SHA256.HashData(stream);
        return Convert.ToHexString(hash).ToLowerInvariant();
    }
}
