using System.Security.Cryptography;
using System.Text.Json;
using Hub.Documents.Ocr;
using Xunit;

namespace Hub.Documents.Tests;

public class ModelIntegrityTests : IDisposable
{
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
        File.WriteAllBytes(path, content);
        return path;
    }

    private string WriteManifest(params (string kind, string file, string sha256)[] entries)
    {
        var manifest = new
        {
            files = entries.Select(e => new { kind = e.kind, file = e.file, sha256 = e.sha256 }).ToArray()
        };
        var path = Path.Combine(_dir, "MANIFEST.json");
        File.WriteAllText(path, JsonSerializer.Serialize(manifest));
        return path;
    }

    private static string Sha256Of(byte[] content) =>
        Convert.ToHexString(SHA256.HashData(content)).ToLowerInvariant();

    [Fact]
    public void MatchingHashes_VerificationPasses()
    {
        var modelBytes = new byte[] { 1, 2, 3, 4 };
        WriteFile("models", "det.onnx", modelBytes);
        var manifest = WriteManifest(("model", "det.onnx", Sha256Of(modelBytes)));
        var ok = ModelIntegrity.Verify(manifest, Path.Combine(_dir, "models"), "", out var error);
        Assert.True(ok, error);
    }

    [Fact]
    public void TamperedModel_VerificationFails()
    {
        WriteFile("models", "det.onnx", new byte[] { 1, 2, 3, 4 });
        var manifest = WriteManifest(("model", "det.onnx", Sha256Of(new byte[] { 9, 9, 9 })));
        var ok = ModelIntegrity.Verify(manifest, Path.Combine(_dir, "models"), "", out var error);
        Assert.False(ok);
        Assert.Contains("hash mismatch", error);
    }

    [Fact]
    public void MissingModel_VerificationFails()
    {
        Directory.CreateDirectory(Path.Combine(_dir, "models"));
        var manifest = WriteManifest(("model", "det.onnx", Sha256Of(new byte[] { 1 })));
        var ok = ModelIntegrity.Verify(manifest, Path.Combine(_dir, "models"), "", out var error);
        Assert.False(ok);
        Assert.Contains("missing file", error);
    }

    [Fact]
    public void UnverifiedExtraModel_VerificationFails()
    {
        var modelBytes = new byte[] { 1, 2, 3 };
        WriteFile("models", "det.onnx", modelBytes);
        WriteFile("models", "unexpected.onnx", new byte[] { 7, 7 });
        var manifest = WriteManifest(("model", "det.onnx", Sha256Of(modelBytes)));
        var ok = ModelIntegrity.Verify(manifest, Path.Combine(_dir, "models"), "", out var error);
        Assert.False(ok);
        Assert.Contains("unverified file", error);
    }

    [Fact]
    public void PathTraversalInManifest_Rejected()
    {
        var modelBytes = new byte[] { 1 };
        WriteFile("models", "det.onnx", modelBytes);
        var manifest = WriteManifest(("model", "../det.onnx", Sha256Of(modelBytes)), ("model", "det.onnx", Sha256Of(modelBytes)));
        var ok = ModelIntegrity.Verify(manifest, Path.Combine(_dir, "models"), "", out var error);
        Assert.False(ok);
        Assert.Contains("bare filename", error);
    }
}
