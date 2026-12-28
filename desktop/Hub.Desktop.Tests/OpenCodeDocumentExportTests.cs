using System.Diagnostics;
using System.IO.Compression;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Threading.Channels;
using Hub.AgentIsolation;
using Hub.Desktop.Downloads;
using Hub.Desktop.Interop;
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
    public async Task CopyVerifiedAcceptsUppercaseArtifactExtensionUsingSamePassivePolicy()
    {
        var bytes = CreateDocx(externalRelationship: false);
        var fixture = Directory.CreateTempSubdirectory("hub-export-case-");
        try
        {
            var path = Path.Combine(fixture.FullName, "copy.docx");
            await using var destination = new FileStream(path, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None);
            var result = ResultFor(bytes, "REPORT.DOCX");
            Assert.True(await OpenCodeDocumentExport.CopyVerifiedAsync(Response(bytes), result, destination, default));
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

    [Theory]
    [InlineData(null)]
    [InlineData("MEDIAN(B1:B3)")]
    public async Task CopyVerifiedAcceptsPinnedShapeXlsxWithCalculationMetadata(string? formula)
    {
        var bytes = CreateXlsx(formula: formula);
        var fixture = Directory.CreateTempSubdirectory("hub-export-xlsx-");
        try
        {
            var path = Path.Combine(fixture.FullName, "copy.xlsx");
            await using var destination = new FileStream(path, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None);
            var result = ResultFor(bytes, "report.xlsx");
            Assert.True(await OpenCodeDocumentExport.CopyVerifiedAsync(Response(bytes), result, destination, default));
            Assert.Equal(bytes.Length, destination.Length);
        }
        finally
        {
            fixture.Delete(recursive: true);
        }
    }

    [Theory]
    [InlineData("<x:conditionalFormatting><x:cfRule type=\"expression\"><x:formula>WEBSERVICE(\"https://invalid.example/\")</x:formula></x:cfRule></x:conditionalFormatting>")]
    [InlineData("<x:dataValidation><x:formula1>WEBSERVICE(\"https://invalid.example/\")</x:formula1></x:dataValidation>")]
    public async Task CopyVerifiedRejectsFormulaConstructsInXlsx(string attackXml)
    {
        var bytes = CreateXlsx(attackXml: attackXml);
        var fixture = Directory.CreateTempSubdirectory("hub-export-formula-");
        try
        {
            var path = Path.Combine(fixture.FullName, "copy.xlsx");
            await using var destination = new FileStream(path, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None);
            var result = ResultFor(bytes, "report.xlsx");
            Assert.False(await OpenCodeDocumentExport.CopyVerifiedAsync(Response(bytes), result, destination, default));
        }
        finally
        {
            fixture.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task CopyVerifiedRejectsDangerousFormulaAboveLongFormulaThreshold()
    {
        var attackXml = "<x:conditionalFormatting><x:cfRule type=\"expression\"><x:formula>WEBSERVICE(\"https://invalid.example/\")"
            + new string(' ', 4_100) + "</x:formula></x:cfRule></x:conditionalFormatting>";
        var bytes = CreateXlsx(attackXml: attackXml);
        var fixture = Directory.CreateTempSubdirectory("hub-export-long-formula-");
        try
        {
            var path = Path.Combine(fixture.FullName, "copy.xlsx");
            await using var destination = new FileStream(path, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None);
            var result = ResultFor(bytes, "report.xlsx");
            Assert.False(await OpenCodeDocumentExport.CopyVerifiedAsync(Response(bytes), result, destination, default));
        }
        finally
        {
            fixture.Delete(recursive: true);
        }
    }

    [Theory]
    [InlineData("<styleSheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\"><extLst/></styleSheet>")]
    [InlineData("<?xml version=\"1.0\"?><!DOCTYPE styleSheet [<!ENTITY attack \"x\">]><styleSheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\"/>")]
    public async Task CopyVerifiedRejectsUnsafeXmlInPassiveXlsxParts(string stylesXml)
    {
        var bytes = CreateXlsx(stylesXml: stylesXml);
        var fixture = Directory.CreateTempSubdirectory("hub-export-passive-");
        try
        {
            var path = Path.Combine(fixture.FullName, "copy.xlsx");
            await using var destination = new FileStream(path, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None);
            var result = ResultFor(bytes, "report.xlsx");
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

    [Fact]
    public async Task CopyVerifiedAcceptsPassivePdfAndRejectsUriAction()
    {
        var passive = CreatePdf();
        var active = CreatePdf("/A << /S /URI /URI (https://example.test) >>");
        var fixture = Directory.CreateTempSubdirectory("hub-export-pdf-");
        try
        {
            var passivePath = Path.Combine(fixture.FullName, "passive.pdf");
            await using (var destination = new FileStream(passivePath, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None))
            {
                Assert.True(await OpenCodeDocumentExport.CopyVerifiedAsync(Response(passive), ResultFor(passive, "passive.pdf"), destination, default));
            }

            var activePath = Path.Combine(fixture.FullName, "active.pdf");
            await using (var destination = new FileStream(activePath, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None))
            {
                Assert.False(await OpenCodeDocumentExport.CopyVerifiedAsync(Response(active), ResultFor(active, "active.pdf"), destination, default));
            }
        }
        finally
        {
            fixture.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task CopyVerifiedRejectsPdfAboveBoundedPageScanLimit()
    {
        var bytes = CreatePdfWithPages(501);
        var fixture = Directory.CreateTempSubdirectory("hub-export-pdf-limit-");
        try
        {
            var path = Path.Combine(fixture.FullName, "large.pdf");
            await using var destination = new FileStream(path, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None);
            Assert.False(await OpenCodeDocumentExport.CopyVerifiedAsync(Response(bytes), ResultFor(bytes, "large.pdf"), destination, default));
        }
        finally
        {
            fixture.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task CopyVerifiedRejectsPdfWithLegacy3dContent()
    {
        var active = CreatePdf("/3D true");
        var fixture = Directory.CreateTempSubdirectory("hub-export-pdf3d-");
        try
        {
            var path = Path.Combine(fixture.FullName, "active.pdf");
            await using var destination = new FileStream(path, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None);
            Assert.False(await OpenCodeDocumentExport.CopyVerifiedAsync(Response(active), ResultFor(active, "active.pdf"), destination, default));
        }
        finally
        {
            fixture.Delete(recursive: true);
        }
    }

    [Theory]
    [InlineData("<html><body><p>Passive formatting</p></body></html>", true)]
    [InlineData("<html><body><img src=\"https://example.test/pixel.png\"></body></html>", false)]
    [InlineData("<html><body><p onclick=\"alert(1)\">text</p></body></html>", false)]
    [InlineData("<html><body><a href=\"javascript:alert(1)\">link</a></body></html>", false)]
    [InlineData("<html><body><a href=\"java\tscript:alert(1)\">link</a></body></html>", false)]
    [InlineData("<html><body background=\"https://example.test/pixel.png\"><p>text</p></body></html>", false)]
    [InlineData("<html><body/background=\"https://example.test/pixel.png\"><p>text</p></body></html>", false)]
    [InlineData("<html><body><p title=\"x\"onclick=\"alert(1)\">text</p></body></html>", false)]
    [InlineData("<html><body><input type=\"image\"src=\"https://example.test/pixel.png\"><p>text</p></body></html>", false)]
    [InlineData("<html><body><v:image src=\"https://example.test/pixel.png\"></v:image><p>text</p></body></html>", false)]
    [InlineData("<html><body><input type=\"image\" src=\"https://example.test/pixel.png\"><p>text</p></body></html>", false)]
    [InlineData("<html><body><a href=\"javascript&colon;alert(1)\">link</a></body></html>", false)]
    [InlineData("<html><body><p style=\"background-image:url(https://example.test/pixel.png)\">text</p></body></html>", false)]
    public async Task CopyVerifiedAppliesPassiveHtmlRulesToEml(string html, bool expected)
    {
        var bytes = CreateEml(html);
        var fixture = Directory.CreateTempSubdirectory("hub-export-eml-");
        try
        {
            var path = Path.Combine(fixture.FullName, "copy.eml");
            await using var destination = new FileStream(path, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None);
            Assert.Equal(expected, await OpenCodeDocumentExport.CopyVerifiedAsync(Response(bytes), ResultFor(bytes, "letter.eml"), destination, default));
        }
        finally
        {
            fixture.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task CopyVerifiedAcceptsPassiveDocxContainingPngLogo()
    {
        var bytes = CreateDocxWithPng();
        var fixture = Directory.CreateTempSubdirectory("hub-export-png-");
        try
        {
            var path = Path.Combine(fixture.FullName, "copy.docx");
            await using var destination = new FileStream(path, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None);
            Assert.True(await OpenCodeDocumentExport.CopyVerifiedAsync(Response(bytes), ResultFor(bytes, "logo.docx"), destination, default));
        }
        finally
        {
            fixture.Delete(recursive: true);
        }
    }

    [Theory]
    [InlineData("word/vbaProject.bin")]
    [InlineData("word/embeddings/oleObject1.bin")]
    [InlineData("word/activeX/oleControl1.bin")]
    public async Task CopyVerifiedRejectsMacroOleAndActiveXPartsInDocx(string partName)
    {
        var bytes = AddPackagePart(CreateDocx(externalRelationship: false), partName);
        var fixture = Directory.CreateTempSubdirectory("hub-export-active-part-");
        try
        {
            var path = Path.Combine(fixture.FullName, "copy.docx");
            await using var destination = new FileStream(path, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None);
            Assert.False(await OpenCodeDocumentExport.CopyVerifiedAsync(Response(bytes), ResultFor(bytes, "report.docx"), destination, default));
        }
        finally
        {
            fixture.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task CopyVerifiedAppliesPassiveOfficeRulesToPptx()
    {
        var passive = CreatePptx(externalRelationship: false);
        var active = CreatePptx(externalRelationship: true);
        var fixture = Directory.CreateTempSubdirectory("hub-export-pptx-");
        try
        {
            var passivePath = Path.Combine(fixture.FullName, "passive.pptx");
            await using (var destination = new FileStream(passivePath, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None))
            {
                Assert.True(await OpenCodeDocumentExport.CopyVerifiedAsync(Response(passive), ResultFor(passive, "deck.pptx"), destination, default));
            }

            var activePath = Path.Combine(fixture.FullName, "active.pptx");
            await using (var destination = new FileStream(activePath, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None))
            {
                Assert.False(await OpenCodeDocumentExport.CopyVerifiedAsync(Response(active), ResultFor(active, "deck.pptx"), destination, default));
            }
        }
        finally
        {
            fixture.Delete(recursive: true);
        }
    }

    [Theory]
    [InlineData("notes.txt", "plain text", true)]
    [InlineData("report.csv", "Name,Value\r\nAlpha,1\r\n", true)]
    [InlineData("report.csv", "\uFEFFName,Value\r\nAlpha,1\r\n", true)]
    [InlineData("report.csv", "Name,Value\r\nAttack,=HYPERLINK(\"https://example.test\")\r\n", false)]
    [InlineData("report.tsv", "Name\tValue\r\nAttack\t=1+1\r\n", false)]
    [InlineData("report.csv", "\uFEFF=WEBSERVICE(B1),safe\r\n", false)]
    [InlineData("report.csv", "safe,\uFEFF@WEBSERVICE(B1)\r\n", false)]
    [InlineData("report.csv", "safe,ok\r\n\u200B-WEBSERVICE(B1),x\r\n", false)]
    [InlineData("report.tsv", "\u2060=WEBSERVICE(B1)\tsafe\r\n", false)]
    [InlineData("report.csv", "\uFF1DWEBSERVICE(B1),safe\r\n", false)]
    public async Task CopyVerifiedAppliesPassiveTextRules(string name, string content, bool expected)
    {
        var bytes = Encoding.UTF8.GetBytes(content);
        var fixture = Directory.CreateTempSubdirectory("hub-export-text-");
        try
        {
            var path = Path.Combine(fixture.FullName, "copy" + Path.GetExtension(name));
            await using var destination = new FileStream(path, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None);
            Assert.Equal(expected, await OpenCodeDocumentExport.CopyVerifiedAsync(Response(bytes), ResultFor(bytes, name), destination, default));
        }
        finally
        {
            fixture.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task CopyVerifiedAcceptsUppercasePassiveTextAttachmentExtensionInEml()
    {
        var bytes = CreateEmlWithUppercaseTextAttachment();
        var fixture = Directory.CreateTempSubdirectory("hub-export-eml-case-");
        try
        {
            var path = Path.Combine(fixture.FullName, "copy.eml");
            await using var destination = new FileStream(path, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None);
            Assert.True(await OpenCodeDocumentExport.CopyVerifiedAsync(Response(bytes), ResultFor(bytes, "letter.eml"), destination, default));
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
                "<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"xml\" ContentType=\"application/xml\"/><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/></Types>");
            var targetMode = externalRelationship ? " TargetMode=\"External\"" : "";
            Write(archive, "_rels/.rels",
                "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"word/document.xml\"" + targetMode + "/></Relationships>");
            Write(archive, "word/document.xml",
                "<w:document xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\"><w:body><w:p><w:r><w:t>test</w:t></w:r></w:p></w:body></w:document>");
        }
        return output.ToArray();
    }

    private static byte[] AddPackagePart(byte[] packageBytes, string partName)
    {
        using var output = new MemoryStream();
        output.Write(packageBytes);
        output.Position = 0;
        using (var archive = new ZipArchive(output, ZipArchiveMode.Update, leaveOpen: true))
        {
            var entry = archive.CreateEntry(partName);
            using var stream = entry.Open();
            stream.Write([1, 2, 3, 4]);
        }

        return output.ToArray();
    }

    private static byte[] CreatePptx(bool externalRelationship)
    {
        using var output = new MemoryStream();
        using (var archive = new ZipArchive(output, ZipArchiveMode.Create, leaveOpen: true))
        {
            Write(archive, "[Content_Types].xml",
                "<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"xml\" ContentType=\"application/xml\"/><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/></Types>");
            var targetMode = externalRelationship ? " TargetMode=\"External\"" : "";
            Write(archive, "_rels/.rels",
                "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"ppt/presentation.xml\"" + targetMode + "/></Relationships>");
            Write(archive, "ppt/presentation.xml",
                "<p:presentation xmlns:p=\"http://schemas.openxmlformats.org/presentationml/2006/main\"/>");
        }
        return output.ToArray();
    }

    private static byte[] CreateXlsx(string attackXml = "", string? stylesXml = null, string? formula = null)
    {
        using var output = new MemoryStream();
        using (var archive = new ZipArchive(output, ZipArchiveMode.Create, leaveOpen: true))
        {
            Write(archive, "[Content_Types].xml",
                "<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"xml\" ContentType=\"application/xml\"/><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/></Types>");
            Write(archive, "_rels/.rels",
                "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"xl/workbook.xml\"/></Relationships>");
            Write(archive, "xl/workbook.xml",
                "<x:workbook xmlns:x=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" xmlns:r=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships\"><x:sheets><x:sheet name=\"Sheet1\" sheetId=\"1\" r:id=\"rId1\"/></x:sheets><x:definedNames /><x:calcPr calcId=\"125725\" /></x:workbook>");
            Write(archive, "xl/_rels/workbook.xml.rels",
                "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet\" Target=\"worksheets/sheet1.xml\"/><Relationship Id=\"rId2\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles\" Target=\"styles.xml\"/><Relationship Id=\"rId3\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings\" Target=\"sharedStrings.xml\"/><Relationship Id=\"rId4\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme\" Target=\"theme/theme1.xml\"/></Relationships>");
            var data = formula is null ? "<x:sheetData/>"
                : $"<x:sheetData><x:row r=\"4\"><x:c r=\"B4\"><x:f>{formula}</x:f></x:c></x:row></x:sheetData>";
            Write(archive, "xl/worksheets/sheet1.xml",
                "<x:worksheet xmlns:x=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\">" + data + attackXml + "</x:worksheet>");
            Write(archive, "xl/styles.xml", stylesXml ?? "<x:styleSheet xmlns:x=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\"/>");
            Write(archive, "xl/sharedStrings.xml",
                "<x:sst xmlns:x=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\"/>");
            Write(archive, "xl/theme/theme1.xml",
                "<x:theme xmlns:x=\"http://schemas.openxmlformats.org/drawingml/2006/main\"/>");
        }
        return output.ToArray();
    }

    private static byte[] CreatePdfWithPages(int pageCount)
    {
        var objects = new List<string>
        {
            "<< /Type /Catalog /Pages 2 0 R >>",
            "<< /Type /Pages /Kids [" + string.Join(' ', Enumerable.Range(3, pageCount).Select(id => id + " 0 R")) + "] /Count " + pageCount + " >>",
        };
        objects.AddRange(Enumerable.Range(3, pageCount).Select(id => "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>"));

        var builder = new StringBuilder("%PDF-1.4\n");
        var offsets = new List<int> { 0 };
        for (var index = 0; index < objects.Count; index++)
        {
            offsets.Add(builder.Length);
            builder.Append(index + 1).Append(" 0 obj\n").Append(objects[index]).Append("\nendobj\n");
        }

        var xrefOffset = builder.Length;
        builder.Append("xref\n0 ").Append(objects.Count + 1).Append('\n');
        builder.Append("0000000000 65535 f \n");
        foreach (var offset in offsets.Skip(1))
        {
            builder.Append(offset.ToString("D10")).Append(" 00000 n \n");
        }

        builder.Append("trailer\n<< /Size ").Append(objects.Count + 1).Append(" /Root 1 0 R >>\nstartxref\n")
            .Append(xrefOffset).Append("\n%%EOF\n");
        return Encoding.ASCII.GetBytes(builder.ToString());
    }

    private static byte[] CreatePdf(string catalogExtra = "")
    {
        var objects = new[]
        {
            "<< /Type /Catalog /Pages 2 0 R" + (catalogExtra.Length == 0 ? "" : " " + catalogExtra) + " >>",
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>",
        };

        var builder = new StringBuilder("%PDF-1.4\n");
        var offsets = new List<int> { 0 };
        for (var index = 0; index < objects.Length; index++)
        {
            offsets.Add(Encoding.ASCII.GetByteCount(builder.ToString()));
            builder.Append(index + 1).Append(" 0 obj\n").Append(objects[index]).Append("\nendobj\n");
        }

        var xrefOffset = Encoding.ASCII.GetByteCount(builder.ToString());
        builder.Append("xref\n0 ").Append(objects.Length + 1).Append('\n');
        builder.Append("0000000000 65535 f \n");
        foreach (var offset in offsets.Skip(1))
        {
            builder.Append(offset.ToString("D10")).Append(" 00000 n \n");
        }

        builder.Append("trailer\n<< /Size ").Append(objects.Length + 1).Append(" /Root 1 0 R >>\nstartxref\n")
            .Append(xrefOffset).Append("\n%%EOF\n");
        return Encoding.ASCII.GetBytes(builder.ToString());
    }

    private static byte[] CreateDocxWithPng()
    {
        using var output = new MemoryStream();
        using (var archive = new ZipArchive(output, ZipArchiveMode.Create, leaveOpen: true))
        {
            Write(archive, "[Content_Types].xml",
                "<Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"xml\" ContentType=\"application/xml\"/><Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/><Default Extension=\"png\" ContentType=\"image/png\"/></Types>");
            Write(archive, "_rels/.rels",
                "<Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\"><Relationship Id=\"rId1\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"word/document.xml\"/></Relationships>");
            Write(archive, "word/document.xml",
                "<w:document xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\"><w:body><w:p><w:r><w:t>logo document</w:t></w:r></w:p></w:body></w:document>");
            var entry = archive.CreateEntry("word/media/image1.png");
            using var stream = entry.Open();
            var png = Convert.FromBase64String("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==");
            stream.Write(png);
        }

        return output.ToArray();
    }

    private static byte[] CreateEmlWithUppercaseTextAttachment() => Encoding.UTF8.GetBytes(
        "From: sender@example.test\r\n"
        + "To: recipient@example.test\r\n"
        + "Subject: Passive attachment\r\n"
        + "MIME-Version: 1.0\r\n"
        + "Content-Type: multipart/mixed; boundary=\"hub-boundary\"\r\n\r\n"
        + "--hub-boundary\r\n"
        + "Content-Type: text/plain; charset=utf-8\r\n\r\n"
        + "Passive body\r\n"
        + "--hub-boundary\r\n"
        + "Content-Type: text/plain; name=\"note.TXT\"\r\n"
        + "Content-Disposition: attachment; filename=\"note.TXT\"\r\n"
        + "Content-Transfer-Encoding: 7bit\r\n\r\n"
        + "passive attachment\r\n"
        + "--hub-boundary--\r\n");

    private static byte[] CreateEml(string html) => Encoding.UTF8.GetBytes(
        "From: sender@example.test\r\n"
        + "To: recipient@example.test\r\n"
        + "Subject: Test\r\n"
        + "Content-Type: text/html; charset=utf-8\r\n"
        + "Content-Transfer-Encoding: 8bit\r\n"
        + "\r\n"
        + html + "\r\n");

    private static void Write(ZipArchive archive, string name, string content)
    {
        var entry = archive.CreateEntry(name);
        using var writer = new StreamWriter(entry.Open(), new UTF8Encoding(false));
        writer.Write(content);
    }


    // ---------- Trusted save receipt: verified-copy metadata and portal-event shape ----------

    private static (OpenCodeDocumentExport Export, string DocumentsRoot, string DataRoot) CreateExportFixture(string root)
    {
        var documents = Path.Combine(root, "Documents");
        var data = Path.Combine(root, "data");
        Directory.CreateDirectory(Path.Combine(documents, "HUB Assistant"));
        Directory.CreateDirectory(data);
        var export = new OpenCodeDocumentExport(
            7,
            data,
            () => documents,
            static () => false,
            static () => false,
            new DesktopFileLauncher());
        return (export, documents, data);
    }

    private static string ReceiptKey(string sessionId, string messageId, string toolId) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes($"{sessionId}\n{messageId}\n{toolId}")));

    private static void WriteReceiptCopy(string documents, string data, string fileName, byte[] bytes)
    {
        File.WriteAllBytes(Path.Combine(documents, "HUB Assistant", fileName), bytes);
        var receipts = Path.Combine(data, "opencode-receipts-u7");
        Directory.CreateDirectory(receipts);
        var sha = Convert.ToHexString(SHA256.HashData(bytes));
        File.WriteAllText(
            Path.Combine(receipts, ReceiptKey("ses-1", "msg-1", "tool-1")),
            $"{bytes.Length}\n{sha}\n{fileName}",
            Encoding.ASCII);
    }

    [Fact]
    public void VerifyExportedCopyReturnsExactReceiptMetadataForUntouchedSave()
    {
        var fixture = Directory.CreateTempSubdirectory("hub-verify-meta-");
        try
        {
            var (export, documents, data) = CreateExportFixture(fixture.FullName);
            var bytes = Encoding.ASCII.GetBytes("verified content");
            WriteReceiptCopy(documents, data, "report (2).docx", bytes);

            var state = export.TryVerifyExportedCopy("ses-1", "msg-1", "tool-1",
                out var path, out var size, out var sha256, out var fileName);

            Assert.Equal(OpenCodeDocumentExport.ExportedCopyState.Valid, state);
            Assert.Equal(bytes.Length, size);
            Assert.Equal(Convert.ToHexString(SHA256.HashData(bytes)), sha256);
            Assert.Equal("report (2).docx", fileName);
            Assert.Equal(Path.Combine(documents, "HUB Assistant", "report (2).docx"), path);
        }
        finally
        {
            fixture.Delete(recursive: true);
        }
    }

    [Fact]
    public void VerifyExportedCopyRejectsTamperedSaveSoNoTrustedMetadataIsProduced()
    {
        var fixture = Directory.CreateTempSubdirectory("hub-verify-tamper-");
        try
        {
            var (export, documents, data) = CreateExportFixture(fixture.FullName);
            var bytes = Encoding.ASCII.GetBytes("verified content");
            WriteReceiptCopy(documents, data, "report.docx", bytes);
            File.WriteAllBytes(Path.Combine(documents, "HUB Assistant", "report.docx"), Encoding.ASCII.GetBytes("tampered!"));

            var state = export.TryVerifyExportedCopy("ses-1", "msg-1", "tool-1",
                out var path, out _, out _, out _);

            Assert.Equal(OpenCodeDocumentExport.ExportedCopyState.Invalid, state);
            Assert.Null(path);
        }
        finally
        {
            fixture.Delete(recursive: true);
        }
    }

    private static async Task<byte[]> ReadBodyAsync(OpenCodeApiStream stream)
    {
        using var body = new MemoryStream();
        await foreach (var chunk in stream.Body.ReadAllAsync())
            body.Write(chunk);
        await stream.Completion;
        return body.ToArray();
    }

    [Fact]
    public async Task DocumentActionResponseCarriesReceiptMetadataForSuccessfulSave()
    {
        var document = new OpenCodeSavedDocument(@"C:\Users\o\Documents\HUB Assistant\report.docx", 123, new string('a', 64));
        await using var stream = OpenCodePipeBroker.CreateDocumentActionResponse(
            Task.FromResult((200, (OpenCodeSavedDocument?)document)), static () => { });

        var metadata = await stream.ResponseStart;
        Assert.Equal(200, metadata.Status);
        var body = await ReadBodyAsync(stream);
        using var json = JsonDocument.Parse(body);
        var root = json.RootElement;
        Assert.Equal(document.Path, root.GetProperty("path").GetString());
        Assert.Equal(123, root.GetProperty("size").GetInt64());
        Assert.Equal(new string('a', 64), root.GetProperty("sha256").GetString());
        // Metadata only: the frame receives the display path, never host-supplied document bytes.
        Assert.Equal(3, root.EnumerateObject().Count());
    }

    [Fact]
    public async Task DocumentActionResponseOmitsMetadataWhenSaveDidNotCommit()
    {
        await using var stream = OpenCodePipeBroker.CreateDocumentActionResponse(
            Task.FromResult((409, (OpenCodeSavedDocument?)null)), static () => { });

        var metadata = await stream.ResponseStart;
        Assert.Equal(409, metadata.Status);
        Assert.Empty(await ReadBodyAsync(stream));
    }

    private static byte[] SaveBody(string path, long size, string sha256, string? extra = null)
    {
        var json = $"{{\"path\":{JsonSerializer.Serialize(path)},\"size\":{size},\"sha256\":\"{sha256}\"{extra ?? ""}}}";
        return Encoding.UTF8.GetBytes(json);
    }

    private static readonly string ValidSha = new string('a', 64);
    private static readonly string ValidPath = @"C:\Users\o\Documents\HUB Assistant\report (2).docx";

    [Fact]
    public void SavedCopyReadUsesOnlyNativeReceiptAndRejectsChangedBytes()
    {
        var fixture = Directory.CreateTempSubdirectory("hub-read-saved-");
        try
        {
            var path = Path.Combine(fixture.FullName, "report.txt");
            var bytes = "saved"u8.ToArray();
            File.WriteAllBytes(path, bytes);
            var instance = Guid.NewGuid().ToString("N");
            OpenCodeSavedCopy? registered = null;
            Assert.True(OpenCodeDocumentSavedEvent.TryCreate(
                SaveBody(path, bytes.Length, Convert.ToHexString(SHA256.HashData(bytes))),
                instance, "ses-1", "msg-1", "tool-1", out var json, copy => registered = copy));
            Assert.NotNull(registered);
            using var doc = JsonDocument.Parse(json!);
            Assert.False(doc.RootElement.TryGetProperty("path", out _));
            var id = doc.RootElement.GetProperty("receiptId").GetString();
            var request = JsonSerializer.Serialize(new
            {
                version = 1, type = "opencode.readSaved", requestId = "req_1", instanceId = instance, receiptId = id,
            });
            Assert.True(DesktopBridgeProtocol.TryParseInbound(request, out var parsed));
            Assert.Equal(registered.Id, parsed.OpenCodeReadSaved!.ReceiptId);
            Assert.False(DesktopBridgeProtocol.TryParseInbound(request[..^1] + ",\"path\":\"other.txt\"}", out _));
            Assert.Equal(bytes, registered.ReadVerified());
            File.WriteAllBytes(path, "other"u8.ToArray());
            Assert.Null(registered.ReadVerified());
        }
        finally
        {
            fixture.Delete(recursive: true);
        }
    }

    [Fact]
    public void OpenCodeSavedDocumentEventAcceptsExactReceiptMetadata()
    {
        var body = SaveBody(ValidPath, 4096, ValidSha);

        Assert.True(OpenCodeDocumentSavedEvent.TryCreate(body, "inst-1", "ses-1", "msg-1", "tool-1", out var json));

        using var parsed = JsonDocument.Parse(json!);
        var root = parsed.RootElement;
        Assert.Equal(1, root.GetProperty("version").GetInt32());
        Assert.Equal("opencode.documentSaved", root.GetProperty("type").GetString());
        Assert.Equal("inst-1", root.GetProperty("instanceId").GetString());
        Assert.Equal("ses-1", root.GetProperty("sessionId").GetString());
        Assert.Equal("msg-1", root.GetProperty("messageId").GetString());
        Assert.Equal("tool-1", root.GetProperty("toolId").GetString());
        Assert.Equal("report (2).docx", root.GetProperty("fileName").GetString());
        Assert.Equal(4096, root.GetProperty("size").GetInt64());
        Assert.Equal(ValidSha, root.GetProperty("sha256").GetString());
        // Never the raw path and never any extra field.
        Assert.False(root.TryGetProperty("path", out _));
        Assert.Equal(9, root.EnumerateObject().Count());
    }

    [Theory]
    [InlineData("report.docx", 1, ValidShaConst, true)]   // plain receipt basename
    [InlineData("report (12).docx", 1, ValidShaConst, true)] // optional dedupe suffix
    [InlineData("report (0).docx", 1, ValidShaConst, false)] // suffix numbering starts at 1
    [InlineData("report (2).docx.bak", 1, ValidShaConst, false)]
    [InlineData("report.exe", 1, ValidShaConst, false)]
    [InlineData("report.docx", 0, ValidShaConst, false)]  // empty file cannot be a committed receipt
    [InlineData("report.docx", 8388609, ValidShaConst, false)] // over the 8 MiB cap
    [InlineData("report.docx", 8388608, ValidShaConst, true)]  // exactly at the cap
    public void OpenCodeSavedDocumentEventValidatesFileNameAndSize(string fileName, long size, string sha256, bool expected)
    {
        var body = SaveBody("C:\\Users\\o\\Documents\\HUB Assistant\\" + fileName, size, sha256);
        Assert.Equal(expected, OpenCodeDocumentSavedEvent.TryCreate(body, "inst-1", "ses-1", "msg-1", "tool-1", out _));
    }

    [Fact]
    public void OpenCodeSavedDocumentEventRejectsMalformedMetadataMatrix()
    {
        // Relative and rootless paths are never absolute Windows targets.
        Assert.False(OpenCodeDocumentSavedEvent.TryCreate(SaveBody("report.docx", 1, ValidSha), "i", "s", "m", "t", out _));
        Assert.False(OpenCodeDocumentSavedEvent.TryCreate(SaveBody("Documents\\report.docx", 1, ValidSha), "i", "s", "m", "t", out _));
        // Non-hex or truncated digests are not receipt hashes.
        Assert.False(OpenCodeDocumentSavedEvent.TryCreate(SaveBody(ValidPath, 1, new string('a', 63)), "i", "s", "m", "t", out _));
        Assert.False(OpenCodeDocumentSavedEvent.TryCreate(SaveBody(ValidPath, 1, new string('z', 64)), "i", "s", "m", "t", out _));
        // Extra fields, missing fields and non-object bodies are not the trusted broker shape.
        Assert.False(OpenCodeDocumentSavedEvent.TryCreate(SaveBody(ValidPath, 1, ValidSha, ",\"bytes\":\"aaaa\""), "i", "s", "m", "t", out _));
        Assert.False(OpenCodeDocumentSavedEvent.TryCreate(Encoding.UTF8.GetBytes("{\"path\":\"x\"}"), "i", "s", "m", "t", out _));
        Assert.False(OpenCodeDocumentSavedEvent.TryCreate(Encoding.UTF8.GetBytes("[1,2,3]"), "i", "s", "m", "t", out _));
        Assert.False(OpenCodeDocumentSavedEvent.TryCreate(Encoding.UTF8.GetBytes("not json"), "i", "s", "m", "t", out _));
        // Oversized frames are dropped before parsing.
        Assert.False(OpenCodeDocumentSavedEvent.TryCreate(new byte[4097], "i", "s", "m", "t", out _));
        Assert.False(OpenCodeDocumentSavedEvent.TryCreate(Array.Empty<byte>(), "i", "s", "m", "t", out _));
    }

    [Fact]
    public async Task CopyVerifiedToMemoryStreamPassesPassiveTextDocument()
    {
        // The headless shared export never touches disk: the verified copy lands in memory only,
        // so the destination contract is Stream, not FileStream.
        var bytes = "simple memo text"u8.ToArray();
        using var destination = new MemoryStream(bytes.Length);
        Assert.True(await OpenCodeDocumentExport.CopyVerifiedAsync(Response(bytes), ResultFor(bytes, "memo.txt"), destination, default));
        Assert.Equal(bytes, destination.ToArray());
    }

    [Fact]
    public async Task CopyVerifiedToMemoryStreamRejectsMismatchedDigest()
    {
        var bytes = "simple memo text"u8.ToArray();
        var wrongDigest = new string('b', 64);
        var result = new OpenCodeDocumentResult("msg_test", "tool_test", "memo.txt", bytes.Length, wrongDigest);
        using var destination = new MemoryStream(bytes.Length);
        // A failed verification returns false: the caller contract is that no byte of the payload
        // may ever surface externally unless the exact digest, size and passive checks all pass.
        Assert.False(await OpenCodeDocumentExport.CopyVerifiedAsync(Response(bytes), result, destination, default));
    }

    [Fact]
    public async Task CopyVerifiedToMemoryStreamRejectsActiveContent()
    {
        var active = CreatePdf("/A << /S /URI /URI (https://example.test) >>");
        using var destination = new MemoryStream(active.Length);
        Assert.False(await OpenCodeDocumentExport.CopyVerifiedAsync(Response(active), ResultFor(active, "active.pdf"), destination, default));
    }

    private const string ValidShaConst = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CreateHardLinkW(string lpFileName, string lpExistingFileName, IntPtr lpSecurityAttributes);
}
