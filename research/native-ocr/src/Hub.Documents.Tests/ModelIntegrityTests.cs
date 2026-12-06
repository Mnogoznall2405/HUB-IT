using System.Security.Cryptography;
using System.Text.Json;
using Hub.Documents.Ocr;
using Xunit;

namespace Hub.Documents.Tests;

public class ModelIntegrityTests : IDisposable
{
    private static readonly string[] LiteRequired =
    {
        "PP-OCRv5_mobile_det.onnx", ModelIntegrity.DefaultRecognizerFile, "cyrillic_keys.txt"
    };
    private static readonly string[] StructureRequired =
    {
        "PP-DocLayoutV3.onnx", "PP-DocLayoutV3_labels.txt", "PP-OCRv5_mobile_det.onnx",
        "PP-LCNet_x1_0_textline_ori.onnx", "PP-OCRv5_mobile_rec.onnx", "ppocrv5_dict.txt",
        "eslav_PP-OCRv5_mobile_rec.onnx", "ppocrv5_eslav_dict.txt", "SLANet_plus.onnx"
    };

    private readonly string _dir;

    public ModelIntegrityTests()
    {
        _dir = Path.Combine(Path.GetTempPath(), "integrity-test-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_dir);
    }

    public void Dispose()
    {
        try { Directory.Delete(_dir, true); } catch { }
    }

    private string WriteFile(string subdir, string name, byte[] content)
    {
        var dir = Path.Combine(_dir, subdir);
        Directory.CreateDirectory(dir);
        var path = Path.Combine(dir, name);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllBytes(path, content);
        return path;
    }

    private static byte[] Bytes(string seed) => System.Text.Encoding.UTF8.GetBytes(seed);

    private List<(string kind, string file, string sha256)> WriteBackend(string kind, string subdir, IEnumerable<string> names)
    {
        var entries = new List<(string kind, string file, string sha256)>();
        foreach (var name in names)
        {
            var bytes = Bytes(kind + ":" + name);
            WriteFile(subdir, name, bytes);
            entries.Add((kind, name, Sha256Of(bytes)));
        }
        return entries;
    }

    private List<(string kind, string file, string sha256)> WriteLite(string subdir = "models") =>
        WriteBackend(ModelIntegrity.KindLiteOnnx, subdir, LiteRequired);

    private string WriteManifest(IEnumerable<(string kind, string file, string sha256)> entries)
    {
        var manifest = new
        {
            files = entries.Select(e => new { kind = e.kind, file = e.file, sha256 = e.sha256 }).ToArray()
        };
        var path = Path.Combine(_dir, "MANIFEST.json");
        File.WriteAllText(path, JsonSerializer.Serialize(manifest));
        return path;
    }

    private bool VerifyLite(string manifest, out string error, string subdir = "models") =>
        ModelIntegrity.Verify(manifest, Path.Combine(_dir, subdir), "", out error,
            requiredKinds: new[] { ModelIntegrity.KindLiteOnnx });

    private static string Sha256Of(byte[] content) =>
        Convert.ToHexString(SHA256.HashData(content)).ToLowerInvariant();

    [Fact]
    public void MatchingHashes_VerificationPasses()
    {
        var entries = WriteLite();
        var manifest = WriteManifest(entries);
        var ok = VerifyLite(manifest, out var error);
        Assert.True(ok, error);
    }

    [Fact]
    public void TamperedModel_VerificationFails()
    {
        var entries = WriteLite();
        var manifest = WriteManifest(entries);
        WriteFile("models", LiteRequired[0], Bytes("tampered"));
        var ok = VerifyLite(manifest, out var error);
        Assert.False(ok);
        Assert.Contains("hash mismatch", error);
    }

    [Fact]
    public void MissingModel_VerificationFails()
    {
        var entries = WriteLite();
        File.Delete(Path.Combine(_dir, "models", LiteRequired[1]));
        var manifest = WriteManifest(entries);
        var ok = VerifyLite(manifest, out var error);
        Assert.False(ok);
        Assert.Contains("missing file", error);
    }

    [Fact]
    public void UnverifiedExtraModel_VerificationFails()
    {
        var entries = WriteLite();
        WriteFile("models", "unexpected.onnx", Bytes("extra"));
        var manifest = WriteManifest(entries);
        var ok = VerifyLite(manifest, out var error);
        Assert.False(ok);
        Assert.Contains("unverified file", error);
    }

    [Fact]
    public void PathTraversalInManifest_Rejected()
    {
        var entries = WriteLite();
        entries.Add((ModelIntegrity.KindLiteOnnx, "../det.onnx", Sha256Of(Bytes("x"))));
        var manifest = WriteManifest(entries);
        var ok = VerifyLite(manifest, out var error);
        Assert.False(ok);
        Assert.Contains("bare filename", error);
    }

    [Fact]
    public void UnknownEntryKind_RejectedEvenWhenNotRequired()
    {
        var entries = WriteLite();
        entries.Add(("mystery", "evil.onnx", Sha256Of(Bytes("x"))));
        var manifest = WriteManifest(entries);
        var ok = VerifyLite(manifest, out var error);
        Assert.False(ok);
        Assert.Contains("unknown manifest kind", error);
    }

    [Fact]
    public void IncompleteManifestEntry_RejectedInsteadOfSkipped()
    {
        var entries = WriteLite();
        entries.Add((ModelIntegrity.KindLiteOnnx, "unsigned-extra.onnx", ""));
        var manifest = WriteManifest(entries);
        var ok = VerifyLite(manifest, out var error);
        Assert.False(ok);
        Assert.Contains("misses kind/file/sha256", error);
    }

    [Fact]
    public void NestedManifestEntry_VerifiesInsideBackendDirectory()
    {
        var entries = WriteLite();
        var nestedBytes = Bytes("nested model payload");
        WriteFile("models", "nested/det-extra.onnx", nestedBytes);
        entries.Add((ModelIntegrity.KindLiteOnnx, "nested/det-extra.onnx", Sha256Of(nestedBytes)));
        var manifest = WriteManifest(entries);
        var ok = VerifyLite(manifest, out var error);
        Assert.True(ok, error);
    }

    [Fact]
    public void NestedUnverifiedModel_RejectedRecursively()
    {
        var entries = WriteLite();
        WriteFile("models", "nested/evil.onnx", Bytes("evil"));
        var manifest = WriteManifest(entries);
        var ok = VerifyLite(manifest, out var error);
        Assert.False(ok);
        Assert.Contains("unverified file", error);
        Assert.Contains("nested", error);
    }

    [Fact]
    public void IncompleteLiteOnnxSet_RejectedBeforeBackendUse()
    {
        var entries = WriteBackend(ModelIntegrity.KindLiteOnnx, "models", LiteRequired.Take(2));
        var manifest = WriteManifest(entries);
        var ok = VerifyLite(manifest, out var error);
        Assert.False(ok);
        Assert.Contains("required file missing from manifest", error);
        Assert.Contains("cyrillic_keys.txt", error);
    }

    [Fact]
    public void TessdataFastSet_RequiresBothLanguagesAndRejectsExtras()
    {
        var entries = WriteBackend(ModelIntegrity.KindTessdataFast, "tessfast", new[] { "rus.traineddata", "eng.traineddata" });
        var manifest = WriteManifest(entries);
        var dir = Path.Combine(_dir, "tessfast");
        var ok = ModelIntegrity.Verify(manifest, "", "", out var error, tessdataDir: dir,
            requiredKinds: new[] { ModelIntegrity.KindTessdataFast });
        Assert.True(ok, error);

        WriteFile("tessfast", "extra.traineddata", Bytes("extra"));
        ok = ModelIntegrity.Verify(manifest, "", "", out error, tessdataDir: dir,
            requiredKinds: new[] { ModelIntegrity.KindTessdataFast });
        Assert.False(ok);
        Assert.Contains("unverified file", error);
    }

    [Fact]
    public void TessdataBestSet_IncompleteManifestRejected()
    {
        var entries = WriteBackend(ModelIntegrity.KindTessdataBest, "tessbest", new[] { "eng.traineddata" });
        var manifest = WriteManifest(entries);
        var ok = ModelIntegrity.Verify(manifest, "", "", out var error, tessdataBestDir: Path.Combine(_dir, "tessbest"),
            requiredKinds: new[] { ModelIntegrity.KindTessdataBest });
        Assert.False(ok);
        Assert.Contains("rus.traineddata", error);
    }

    [Fact]
    public void DictionarySet_RequiresRuAndEn()
    {
        var entries = WriteBackend(ModelIntegrity.KindDictionary, "wordlists", new[] { "ru.txt" });
        var manifest = WriteManifest(entries);
        var ok = ModelIntegrity.Verify(manifest, "", Path.Combine(_dir, "wordlists"), out var error,
            requiredKinds: new[] { ModelIntegrity.KindDictionary });
        Assert.False(ok);
        Assert.Contains("en.txt", error);
    }

    [Fact]
    public void StructureSet_CompleteManifestPasses()
    {
        var entries = WriteBackend(ModelIntegrity.KindStructure, "structure", StructureRequired);
        var manifest = WriteManifest(entries);
        var ok = ModelIntegrity.Verify(manifest, "", "", out var error,
            structureDir: Path.Combine(_dir, "structure"),
            requiredKinds: new[] { ModelIntegrity.KindStructure });
        Assert.True(ok, error);
    }

    [Fact]
    public void EntriesForUnusedBackend_DoNotForceItsDirectory()
    {
        var entries = WriteLite();
        entries.Add((ModelIntegrity.KindTessdataFast, "eng.traineddata", Sha256Of(Bytes("absent"))));
        var manifest = WriteManifest(entries);
        var ok = VerifyLite(manifest, out var error);
        Assert.True(ok, error);
    }
    [Fact]
    public void TamperedWordlistBin_VerificationFails()
    {
        var entries = WriteBackend(ModelIntegrity.KindDictionary, "wordlists", new[] { "ru.txt", "en.txt", "wordlist.bin" });
        var manifest = WriteManifest(entries);
        WriteFile("wordlists", "wordlist.bin", Bytes("tampered-binary"));
        var ok = ModelIntegrity.Verify(manifest, "", Path.Combine(_dir, "wordlists"), out var error,
            requiredKinds: new[] { ModelIntegrity.KindDictionary });
        Assert.False(ok);
        Assert.Contains("hash mismatch", error);
    }

    [Fact]
    public void UnknownBinaryDictionary_VerificationFails()
    {
        var entries = WriteBackend(ModelIntegrity.KindDictionary, "wordlists", new[] { "ru.txt", "en.txt", "wordlist.bin" });
        var manifest = WriteManifest(entries);
        // an attacker-controlled binary dictionary dropped next to verified ones must be caught:
        // .bin is load-bearing, so any unmanifested one is a violation
        WriteFile("wordlists", "evil.bin", Bytes("evil"));
        var ok = ModelIntegrity.Verify(manifest, "", Path.Combine(_dir, "wordlists"), out var error,
            requiredKinds: new[] { ModelIntegrity.KindDictionary });
        Assert.False(ok);
        Assert.Contains("unverified file", error);
    }

    [Fact]
    public void SwappedFastBestTessdata_VerificationFails()
    {
        var fast = WriteBackend(ModelIntegrity.KindTessdataFast, "tessdata-fast", new[] { "rus.traineddata", "eng.traineddata" });
        var best = WriteBackend(ModelIntegrity.KindTessdataBest, "tessdata-best", new[] { "rus.traineddata", "eng.traineddata" });
        var manifest = WriteManifest(fast.Concat(best));
        // swap fast/best rus models — same filenames, wrong bytes per directory
        var fastRus = Path.Combine(_dir, "tessdata-fast", "rus.traineddata");
        var bestRus = Path.Combine(_dir, "tessdata-best", "rus.traineddata");
        var fastBytes = File.ReadAllBytes(fastRus);
        File.WriteAllBytes(fastRus, File.ReadAllBytes(bestRus));
        File.WriteAllBytes(bestRus, fastBytes);
        var ok = ModelIntegrity.Verify(manifest, "", "", out var error,
            tessdataDir: Path.Combine(_dir, "tessdata-fast"),
            tessdataBestDir: Path.Combine(_dir, "tessdata-best"),
            requiredKinds: new[] { ModelIntegrity.KindTessdataFast, ModelIntegrity.KindTessdataBest });
        Assert.False(ok);
        Assert.Contains("hash mismatch", error);
    }

    [Fact]
    public void TruncatedModel_VerificationFails()
    {
        var entries = WriteLite();
        var manifest = WriteManifest(entries);
        // size mismatch via truncation — even a partial prefix of valid bytes must fail
        var target = Path.Combine(_dir, "models", LiteRequired[0]);
        var content = File.ReadAllBytes(target);
        File.WriteAllBytes(target, content.Take(content.Length - 2).ToArray());
        var ok = VerifyLite(manifest, out var error);
        Assert.False(ok);
        Assert.Contains("hash mismatch", error);
    }

    [Fact]
    public void SubstitutedManifest_MissingRequiredEntries_Fails()
    {
        WriteLite();
        // attacker substitutes a manifest that simply omits required files
        var weak = WriteManifest(new[]
        {
            (ModelIntegrity.KindLiteOnnx, LiteRequired[0], Sha256Of(Bytes(ModelIntegrity.KindLiteOnnx + ":" + LiteRequired[0])))
        });
        var ok = VerifyLite(weak, out var error);
        Assert.False(ok);
        Assert.Contains("required file missing", error);
    }

    [Fact]
    public void RecognizerOverride_RequiresTheSelectedRecognizerFile()
    {
        // v5 explicitly selected: manifest listing only the v6 default must fail,
        // and vice versa — the verified set must match what actually loads
        var entries = WriteLite(); // v6tiny set
        var manifest = WriteManifest(entries);
        var okV5 = ModelIntegrity.Verify(manifest, Path.Combine(_dir, "models"), "", out var errV5,
            requiredKinds: new[] { ModelIntegrity.KindLiteOnnx },
            liteRecognizerFile: "cyrillic_PP-OCRv5_mobile_rec.onnx");
        Assert.False(okV5);
        Assert.Contains("cyrillic_PP-OCRv5_mobile_rec.onnx", errV5);

        var okV6 = ModelIntegrity.Verify(manifest, Path.Combine(_dir, "models"), "", out var errV6,
            requiredKinds: new[] { ModelIntegrity.KindLiteOnnx },
            liteRecognizerFile: ModelIntegrity.DefaultRecognizerFile);
        Assert.True(okV6, errV6);
    }

    [Fact]
    public void StructureDetector_SubstitutedByOtherOnnx_Fails()
    {
        var entries = WriteBackend(ModelIntegrity.KindStructure, "structure", StructureRequired);
        var manifest = WriteManifest(entries);
        // structure detector replaced by a foreign onnx byte stream (e.g. the wrong detector)
        WriteFile("structure", "PP-DocLayoutV3.onnx", Bytes("foreign-detector-bytes"));
        var ok = ModelIntegrity.Verify(manifest, "", "", out var error,
            structureDir: Path.Combine(_dir, "structure"),
            requiredKinds: new[] { ModelIntegrity.KindStructure });
        Assert.False(ok);
        Assert.Contains("hash mismatch", error);
    }

}
