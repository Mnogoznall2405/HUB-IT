using System.Security.Cryptography;
using System.Text.Json;

namespace Hub.Documents.Ocr;

// verifies SHA256 of model and dictionary files against a manifest BEFORE they are
// loaded into inference sessions or wordlists. A tampered/corrupt model is a supply
// chain vector — verification failure must prevent loading entirely.
public static class ModelIntegrity
{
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

    // manifestPath: MANIFEST.json with entries {kind: model|dictionary, file, sha256}.
    // modelDir/wordlistDir: directories the files must resolve in. Every manifest entry
    // of a present kind must exist on disk and match its hash; extra files on disk are
    // reported as errors too — an unexpected .onnx next to verified ones is suspicious.
    public static bool Verify(string manifestPath, string modelDir, string wordlistDir, out string error, string structureDir = "", string tessdataDir = "", string tessdataBestDir = "")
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
        var verifiedPaths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var entry in manifest.files)
        {
            if (entry.file == null || entry.sha256 == null || entry.kind == null) continue;
            var dir = entry.kind == "model" ? modelDir
                : entry.kind == "dictionary" ? wordlistDir
                : entry.kind == "structure" ? structureDir
                : entry.kind == "tessdata" ? tessdataDir
                : entry.kind == "tessdatabest" ? tessdataBestDir
                : null;
            if (dir == null || dir.Length == 0) continue;
            // path traversal guard: manifest entries must be bare filenames
            if (entry.file != Path.GetFileName(entry.file))
            {
                errors.Add($"manifest entry is not a bare filename: {entry.file}");
                continue;
            }
            var path = Path.Combine(dir, entry.file);
            if (!File.Exists(path))
            {
                errors.Add($"missing file: {entry.file}");
                continue;
            }
            var hash = ComputeSha256(path);
            if (!hash.Equals(entry.sha256, StringComparison.OrdinalIgnoreCase))
                errors.Add($"hash mismatch: {entry.file}");
            else
                verifiedPaths.Add(Path.GetFullPath(path));
        }

        // unexpected model files on disk: only enforce within directories that exist
        foreach (var (dir, ext) in new[] { (modelDir, ".onnx"), (wordlistDir, ".txt") })
        {
            if (dir.Length == 0 || !Directory.Exists(dir)) continue;
            foreach (var f in Directory.GetFiles(dir, "*" + ext))
            {
                if (!verifiedPaths.Contains(Path.GetFullPath(f)) && entryCovers(manifest, f) == false)
                    errors.Add($"unverified file present: {Path.GetFileName(f)}");
            }
        }

        error = errors.Count == 0 ? "" : string.Join("; ", errors);
        return errors.Count == 0;
    }

    private static bool entryCovers(Manifest manifest, string path)
    {
        // a file that IS in the manifest but failed its hash must produce the hash-mismatch
        // error, not the unverified-file error (avoid duplicate noise)
        var name = Path.GetFileName(path);
        return manifest.files?.Any(e => e.file == name) == true;
    }

    private static string ComputeSha256(string path)
    {
        using var stream = File.OpenRead(path);
        var hash = SHA256.HashData(stream);
        return Convert.ToHexString(hash).ToLowerInvariant();
    }
}
