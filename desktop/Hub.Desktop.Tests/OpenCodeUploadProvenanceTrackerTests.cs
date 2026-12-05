using System.Linq;
using System.Text.Json;
using Hub.AgentIsolation;
using Xunit;

namespace Hub.Desktop.Tests;

public sealed class OpenCodeUploadProvenanceTrackerTests
{
    private const string SessionId = "ses_0123456789abcdefghijklmnop";

    [Fact]
    public void ChunkedBrokeredUploadIsAcceptedOnlyWhenBytesStillMatch()
    {
        using var workspace = new TemporaryWorkspace();
        var tracker = new OpenCodeUploadProvenanceTracker();
        var id = "0123456789abcdef0123456789abcdef";
        var first = Enumerable.Range(0, 128).Select(static value => (byte)value).ToArray();
        var second = Enumerable.Range(128, 96).Select(static value => (byte)(value % 256)).ToArray();
        var complete = new byte[first.Length + second.Length];
        Array.Copy(first, complete, first.Length);
        Array.Copy(second, 0, complete, first.Length, second.Length);

        Track(tracker, id, first, last: false);
        Track(tracker, id, second, last: true);
        var file = workspace.WriteInput(id + ".png", complete);

        tracker.ValidatePromptFiles(SessionId, PromptBody(file), workspace.Path);

        var tampered = new byte[complete.Length + 1];
        Array.Copy(complete, tampered, complete.Length);
        File.WriteAllBytes(file, tampered);
        Assert.Throws<ArgumentException>(() => tracker.ValidatePromptFiles(SessionId, PromptBody(file), workspace.Path));
    }

    [Fact]
    public void BrokeredUploadChunksUseThe64KiBBoundedTransportBudget()
    {
        var tracker = new OpenCodeUploadProvenanceTracker();
        Track(tracker, "0123456789abcdef0123456789abcdef", new byte[64 * 1024], last: false);
        Assert.Throws<ArgumentException>(() => Track(
            tracker,
            "fedcba9876543210fedcba9876543210",
            new byte[64 * 1024 + 1],
            last: false));
    }

    [Fact]
    public void PromptFileWithoutCompletedBrokeredUploadIsRejected()
    {
        using var workspace = new TemporaryWorkspace();
        var tracker = new OpenCodeUploadProvenanceTracker();
        var file = workspace.WriteInput("0123456789abcdef0123456789abcdef.png", [1, 2, 3]);

        Assert.Throws<ArgumentException>(() => tracker.ValidatePromptFiles(SessionId, PromptBody(file), workspace.Path));
    }

    [Fact]
    public void PromptFileIsBoundToTheFirstOpenCodeSessionThatUsesIt()
    {
        using var workspace = new TemporaryWorkspace();
        var tracker = new OpenCodeUploadProvenanceTracker();
        var id = "0123456789abcdef0123456789abcdef";
        var bytes = Enumerable.Range(0, 64).Select(static value => (byte)value).ToArray();
        Track(tracker, id, bytes, last: true);
        var file = workspace.WriteInput(id + ".png", bytes);
        var body = PromptBody(file);

        tracker.ValidatePromptFiles(SessionId, body, workspace.Path);
        tracker.ValidatePromptFiles(SessionId, body, workspace.Path);
        Assert.Throws<ArgumentException>(() => tracker.ValidatePromptFiles("ses_abcdef0123456789abcdefgh", body, workspace.Path));
    }

    [Fact]
    public void PromptFileHardLinkIsRejected()
    {
        if (!OperatingSystem.IsWindows())
        {
            return;
        }

        using var workspace = new TemporaryWorkspace();
        var tracker = new OpenCodeUploadProvenanceTracker();
        var id = "0123456789abcdef0123456789abcdef";
        var bytes = Enumerable.Range(0, 64).Select(static value => (byte)value).ToArray();
        Track(tracker, id, bytes, last: true);
        var outside = Path.Combine(workspace.Path, "outside.bin");
        File.WriteAllBytes(outside, bytes);
        var linked = Path.Combine(workspace.Path, "input", id + ".png");
        var result = System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo
        {
            FileName = "cmd.exe",
            Arguments = "/c mklink /H \"" + linked + "\" \"" + outside + "\"",
            CreateNoWindow = true,
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        })!;
        result.WaitForExit(5000);
        if (result.ExitCode != 0)
        {
            return;
        }

        Assert.Throws<ArgumentException>(() => tracker.ValidatePromptFiles(SessionId, PromptBody(linked), workspace.Path));
    }

    private static void Track(OpenCodeUploadProvenanceTracker tracker, string id, byte[] bytes, bool last)
    {
        tracker.TrackBrokeredUpload(new OpenCodeApiRequestMetadata(
            "POST",
            $"/api/hub-documents/upload?id={id}&ext=png&last={(last ? 1 : 0)}",
            [],
            bytes));
    }

    private static byte[] PromptBody(string file)
    {
        var uri = new Uri(file).AbsoluteUri;
        return JsonSerializer.SerializeToUtf8Bytes(new
        {
            id = "msg_test",
            text = "inspect",
            files = new[]
            {
                new { type = "file", uri, mime = "image/png", filename = Path.GetFileName(file) },
            },
        });
    }

    private sealed class TemporaryWorkspace : IDisposable
    {
        public TemporaryWorkspace()
        {
            Path = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "hub-upload-provenance-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(System.IO.Path.Combine(Path, "input"));
        }

        public string Path { get; }

        public string WriteInput(string name, byte[] bytes)
        {
            var path = System.IO.Path.Combine(Path, "input", name);
            File.WriteAllBytes(path, bytes);
            return path;
        }

        public void Dispose()
        {
            try
            {
                Directory.Delete(Path, recursive: true);
            }
            catch (IOException)
            {
            }
        }
    }
}
