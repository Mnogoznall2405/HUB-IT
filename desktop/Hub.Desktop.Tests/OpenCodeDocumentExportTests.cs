using System.Diagnostics;
using System.IO.Compression;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading.Channels;
using Hub.AgentIsolation;
using Hub.Desktop.OpenCode;
using Xunit;

namespace Hub.Desktop.Tests;

public sealed class OpenCodeDocumentExportTests
{
    [Fact]
    public void ExportDirectoryCommitsCyrillicDocumentNameAndRejectsHardLink()
    {
        var fixture = Directory.CreateTempSubdirectory("hub-export-dir-");
        try
        {
            var root = Path.Combine(fixture.FullName, "Документы", "HUB Assistant");
            using var directory = new OpenCodeExportDirectory(root, createMissing: true);
            using (var temporary = directory.CreateTemporary(".hub-test.tmp"))
            {
                temporary.Write("document"u8);
                Assert.True(directory.TryRenameNew(temporary, "report.docx"));
            }
            Assert.Equal("document"u8.ToArray(), File.ReadAllBytes(Path.Combine(root, "report.docx")));

            var outside = Path.Combine(fixture.FullName, "outside.docx");
            File.WriteAllText(outside, "outside");
            var link = Path.Combine(root, "linked.docx");
            if (!CreateHardLinkW(link, outside, IntPtr.Zero))
                throw new InvalidOperationException("CreateHardLink failed: " + Marshal.GetLastWin32Error());
            Assert.Throws<IOException>(() => directory.OpenRead("linked.docx").Dispose());
        }
        finally
        {
            fixture.Delete(recursive: true);
        }
    }

    [Fact]
    public void ExportDirectoryRenameNeverOverwritesExistingCopy()
    {
        var fixture = Directory.CreateTempSubdirectory("hub-export-race-");
        try
        {
            var root = Path.Combine(fixture.FullName, "Документы", "HUB Assistant");
            using var directory = new OpenCodeExportDirectory(root, createMissing: true);
            using var first = directory.CreateTemporary(".hub-first.tmp");
            using var second = directory.CreateTemporary(".hub-second.tmp");
            first.Write("first"u8);
            second.Write("second"u8);
            Assert.True(directory.TryRenameNew(first, "report.docx"));
            Assert.False(directory.TryRenameNew(second, "report.docx"));
            OpenCodeExportDirectory.DeleteOnClose(second);
            first.Dispose();
            Assert.Equal("first"u8.ToArray(), File.ReadAllBytes(Path.Combine(root, "report.docx")));
        }
        finally
        {
            fixture.Delete(recursive: true);
        }
    }

    [Fact]
    public void ExportDirectoryRejectsJunctionLeaf()
    {
        var fixture = Directory.CreateTempSubdirectory("hub-export-junction-");
        var junction = Path.Combine(fixture.FullName, "junction");
        try
        {
            var target = Directory.CreateDirectory(Path.Combine(fixture.FullName, "target"));
            var mklink = Process.Start(new ProcessStartInfo("cmd.exe", "/c mklink /J \"" + junction + "\" \"" + target.FullName + "\"")
            {
                CreateNoWindow = true,
                UseShellExecute = false,
            })!;
            Assert.True(mklink.WaitForExit(10_000));
            Assert.Equal(0, mklink.ExitCode);
            Assert.Throws<IOException>(() => new OpenCodeExportDirectory(junction));
        }
        finally
        {
            if (Directory.Exists(junction))
                Directory.Delete(junction);
            fixture.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task CopyVerifiedAcceptsPackageMatchingDeclaredHash()
    {
        var bytes = CreateDocx(externalRelationship: false);
        var fixture = Directory.CreateTempSubdirectory("hub-export-copy-");
        try
        {
            var path = Path.Combine(fixture.FullName, "copy.docx");
            await using var destination = new FileStream(path, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None);
            var result = ResultFor(bytes, "report.docx");
            Assert.True(await OpenCodeDocumentExport.CopyVerifiedAsync(Response(bytes), result, destination, default));
            Assert.Equal(bytes.Length, destination.Length);
        }
        finally
        {
            fixture.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task CopyVerifiedRejectsExternalRelationshipEvenWhenHashMatches()
    {
        var bytes = CreateDocx(externalRelationship: true);
        var fixture = Directory.CreateTempSubdirectory("hub-export-copy-");
        try
        {
            var path = Path.Combine(fixture.FullName, "copy.docx");
            await using var destination = new FileStream(path, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None);
            var result = ResultFor(bytes, "report.docx");
            Assert.False(await OpenCodeDocumentExport.CopyVerifiedAsync(Response(bytes), result, destination, default));
        }
        finally
        {
            fixture.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task CopyVerifiedRejectsHashMismatchAndWrongContentType()
    {
        var bytes = CreateDocx(externalRelationship: false);
        var fixture = Directory.CreateTempSubdirectory("hub-export-copy-");
        try
        {
            var path = Path.Combine(fixture.FullName, "copy.docx");
            await using var destination = new FileStream(path, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None);
            var wrongDigest = new string('0', 64);
            var result = new OpenCodeDocumentResult("msg_test", "tool_test", "report.docx", bytes.Length, wrongDigest);
            Assert.False(await OpenCodeDocumentExport.CopyVerifiedAsync(Response(bytes), result, destination, default));

            destination.SetLength(0);
            destination.Position = 0;
            result = ResultFor(bytes, "report.docx");
            Assert.False(await OpenCodeDocumentExport.CopyVerifiedAsync(Response(bytes, "application/zip"), result, destination, default));
        }
        finally
        {
            fixture.Delete(recursive: true);
        }
    }

    private static OpenCodeDocumentResult ResultFor(byte[] bytes, string name) =>
        new("msg_test", "tool_test", name, bytes.Length, Convert.ToHexString(SHA256.HashData(bytes)));

    private static OpenCodeApiStream Response(byte[] bytes, string contentType = "application/octet-stream")
    {
        var channel = Channel.CreateBounded<byte[]>(1);
        Assert.True(channel.Writer.TryWrite(bytes));
        channel.Writer.TryComplete();
        var metadata = new OpenCodeApiResponseMetadata(200, "OK", [new KeyValuePair<string, string>("content-type", contentType)]);
        return new OpenCodeApiStream(0, Task.FromResult(metadata), channel.Reader, Task.CompletedTask, static () => { });
    }

    private static byte[] CreateDocx(bool externalRelationship)
    {
        using var output = new MemoryStream();
        using (var archive = new ZipArchive(output, ZipArchiveMode.Create, leaveOpen: true))
        {
            Write(archive, "[Content_Types].xml",
                "<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"xml\" ContentType=\"application/xml\"/></Types>");
            var targetMode = externalRelationship ? " TargetMode=\"External\"" : "";
            Write(archive, "_rels/.rels",
                "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"word/document.xml\"" + targetMode + "/></Relationships>");
            Write(archive, "word/document.xml",
                "<w:document xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\"><w:body><w:p><w:r><w:t>test</w:t></w:r></w:p></w:body></w:document>");
        }
        return output.ToArray();
    }

    private static void Write(ZipArchive archive, string name, string content)
    {
        var entry = archive.CreateEntry(name);
        using var writer = new StreamWriter(entry.Open(), new UTF8Encoding(false));
        writer.Write(content);
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CreateHardLinkW(string lpFileName, string lpExistingFileName, IntPtr lpSecurityAttributes);
}
