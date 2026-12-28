using System.IO.Compression;
using System.Text;
using ClosedXML.Excel;
using DocumentFormat.OpenXml.Packaging;
using DocumentFormat.OpenXml.Wordprocessing;
using Hub.AgentTools.Documents;
using Hub.AgentTools.Workspace;
using Xunit;

namespace Hub.AgentTools.Tests.Documents;

public sealed class AdversarialArtifactValidationTests
{
    [Fact]
    public async Task ValidateArtifact_RejectsDocxExternalRelationshipEvenWhenStructurallyValid()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteFile("input/external.docx", CreateDocxWithExternalRelationship());
        var service = CreateService(fixture);

        var result = await service.ValidateArtifactAsync("input/external.docx");

        Assert.False(result.Valid);
        Assert.Contains(result.Errors, error => error.Code == "passive_content_rejected");
    }

    [Fact]
    public async Task ValidateArtifact_AllowsMedianOfLocalCells()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteFile("input/median.xlsx", CreateXlsxWithFormula("MEDIAN(B1:B3)"));
        var service = CreateService(fixture);

        var result = await service.ValidateArtifactAsync("input/median.xlsx");

        Assert.True(result.Valid, string.Join(", ", result.Errors.Select(e => e.Description)));
        Assert.True(result.ReopenedOk);
    }

    [Theory]
    [InlineData("WEBSERVICE(\"https://example.test\")")]
    [InlineData("MEDIAN('[external.xlsx]Sheet1'!B1:B3)")]
    [InlineData("MEDIAN(B1,WEBSERVICE(\"https://example.test\"))")]
    [InlineData("RTD(\"x\",\"y\")")]
    [InlineData("DDE(\"cmd\",\"/c\",\"calc.exe\")")]
    [InlineData("'[external.xlsx]Sheet1'!A1")]
    public async Task ValidateArtifact_RejectsDangerousFormulaInExistingXlsx(string formula)
    {
        using var fixture = new TestWorkspace();
        fixture.WriteFile("input/formula.xlsx", CreateXlsxWithFormula(formula));
        var service = CreateService(fixture);

        var result = await service.ValidateArtifactAsync("input/formula.xlsx");

        Assert.False(result.Valid);
        Assert.Contains(result.Errors, error => error.Code == "passive_content_rejected");
    }

    [Fact]
    public async Task FillTemplate_WithExternalLinkDoesNotOfferRejectedWorkbookForDownload()
    {
        using var fixture = new TestWorkspace();
        using var bytes = new MemoryStream();
        using (var workbook = new XLWorkbook())
        {
            var sheet = workbook.AddWorksheet("Report");
            sheet.Cell("A1").Value = "Source";
            sheet.Cell("A1").SetHyperlink(new XLHyperlink("https://example.test/report"));
            workbook.DefinedNames.Add("Title", sheet.Range("B1"));
            workbook.SaveAs(bytes);
        }
        fixture.WriteFile("input/report.xlsx", bytes.ToArray());
        var service = CreateService(fixture);

        var result = await service.FillTemplateAsync(
            "input/report.xlsx", "output/filled.xlsx", [new("Title", "Report")], null);

        Assert.False(result.Valid);
        Assert.NotNull(result.Artifact);
        Assert.Contains(result.Artifact.Errors, error => error.Code == "passive_content_rejected");
        Assert.Null(result.Artifact.Download);
        Assert.NotEqual(CreateArtifactResult.ReadyValidatedCompletion, result.Completion);
    }

    [Fact]
    public async Task ValidateArtifact_RejectsExternalRelationshipInExistingXlsx()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteFile("input/external.xlsx", CreateXlsxWithFormula("1+1"));
        InjectExternalRelationship(Path.Combine(fixture.RootPath, "input", "external.xlsx"), "xl/_rels/workbook.xml.rels");
        var service = CreateService(fixture);

        var result = await service.ValidateArtifactAsync("input/external.xlsx");

        Assert.False(result.Valid);
        Assert.Contains(result.Errors, error => error.Code == "passive_content_rejected");
    }

    [Fact]
    public async Task ValidateArtifact_RejectsExternalRelationshipInjectedIntoGeneratedPptx()
    {
        using var fixture = new TestWorkspace();
        var service = CreateService(fixture);
        const string plan = """[{"op":"insertSlide","slide":{"layout":"titleAndContent","title":"Отчёт","body":["Пункт"]}}]""";
        var created = await service.CreateOfficeDocumentAsync("output/report.pptx", plan, ".pptx");
        Assert.True(created.Committed, created.Report.GetRawText());
        var fullPath = Path.Combine(fixture.RootPath, "output", "report.pptx");
        fixture.WriteFile("input/mutated.pptx", await File.ReadAllBytesAsync(fullPath));
        InjectExternalRelationship(Path.Combine(fixture.RootPath, "input", "mutated.pptx"), "ppt/_rels/presentation.xml.rels");

        var result = await service.ValidateArtifactAsync("input/mutated.pptx");

        Assert.False(result.Valid);
        Assert.Contains(result.Errors, error => error.Code == "passive_content_rejected");
    }

    [Theory]
    [InlineData("word/vbaProject.bin")]
    [InlineData("word/embeddings/oleObject1.bin")]
    [InlineData("word/activeX/oleControl1.bin")]
    public async Task ValidateArtifact_RejectsMacroOleAndActiveXPartsInDocx(string partName)
    {
        using var fixture = new TestWorkspace();
        fixture.WriteFile("input/active-part.docx", AddPackagePart(CreateDocxWithExternalRelationship(includeExternalRelationship: false), partName));
        var service = CreateService(fixture);

        var result = await service.ValidateArtifactAsync("input/active-part.docx");

        Assert.False(result.Valid);
        Assert.Contains(result.Errors, error => error.Code == "passive_content_rejected");
    }

    [Fact]
    public async Task ValidateArtifact_AcceptsUppercasePassiveTextAttachmentExtensionInEml()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteFile("input/uppercase-attachment.eml", Encoding.UTF8.GetBytes(CreateEmlWithUppercaseTextAttachment()));
        var service = CreateService(fixture);

        var result = await service.ValidateArtifactAsync("input/uppercase-attachment.eml");

        Assert.True(result.Valid, string.Join(" | ", result.Errors.Select(error => error.Code + ":" + error.Description)));
    }

    [Fact]
    public async Task ValidateArtifact_RejectsCsvFormulaInjectionAtWorkerBoundary()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteText("input/injected.csv", "Name,Value\nSafe,1\nAttack,=HYPERLINK(\"https://example.test\")\n");
        var service = CreateService(fixture);

        var result = await service.ValidateArtifactAsync("input/injected.csv");

        Assert.False(result.Valid);
        Assert.Contains(result.Errors, error => error.Code == "passive_content_rejected");
    }

    [Theory]
    [InlineData("input/bom-equals.csv", "\uFEFF=WEBSERVICE(B1),safe\r\n")]
    [InlineData("input/bom-at.csv", "\uFEFF@WEBSERVICE(B1),safe\r\n")]
    [InlineData("input/bom-after-delimiter.csv", "safe,\uFEFF=WEBSERVICE(B1)\r\n")]
    [InlineData("input/bom-after-newline.csv", "safe,ok\r\n\uFEFF-WEBSERVICE(B1),x\r\n")]
    [InlineData("input/quoted-bom.csv", "\"\uFEFF=WEBSERVICE(B1)\",safe\r\n")]
    [InlineData("input/bom-before-quoted-trigger.csv", "\uFEFF\"=WEBSERVICE(B1)\",safe\r\n")]
    [InlineData("input/zero-width-space.csv", "\u200B+WEBSERVICE(B1),safe\r\n")]
    [InlineData("input/zero-width-joiner.csv", "safe,\u200D=WEBSERVICE(B1)\r\n")]
    [InlineData("input/word-joiner.csv", "safe,ok\r\n\u2060@WEBSERVICE(B1),x\r\n")]
    [InlineData("input/tag-character.csv", "\U000E0020=WEBSERVICE(B1),safe\r\n")]
    [InlineData("input/full-width-equals.csv", "\uFF1DWEBSERVICE(B1),safe\r\n")]
    [InlineData("input/bom-equals.tsv", "\uFEFF=WEBSERVICE(B1)\tsafe\r\n")]
    [InlineData("input/zero-width-after-delimiter.tsv", "safe\t\u200B=WEBSERVICE(B1)\r\n")]
    public async Task ValidateArtifact_RejectsInvisibleOrFullWidthCsvFormulaTriggerAtWorkerBoundary(string path, string content)
    {
        using var fixture = new TestWorkspace();
        fixture.WriteText(path, content);
        var service = CreateService(fixture);

        var result = await service.ValidateArtifactAsync(path);

        Assert.False(result.Valid);
        Assert.Contains(result.Errors, error => error.Code == "passive_content_rejected");
    }

    [Fact]
    public async Task ValidateArtifact_AcceptsUtf8BomBeforeBenignCsvText()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteText("input/benign-bom.csv", "\uFEFFName,Value\r\n\u0410\u043B\u044C\u0444\u0430,1\r\n");
        var service = CreateService(fixture);

        var result = await service.ValidateArtifactAsync("input/benign-bom.csv");

        Assert.True(result.Valid, string.Join(" | ", result.Errors.Select(error => error.Code + ":" + error.Description)));
    }

    private static DocumentToolService CreateService(TestWorkspace fixture) =>
        new(new AgentWorkspace(fixture.RootPath));

    private static byte[] CreateDocxWithExternalRelationship(bool includeExternalRelationship = true)
    {
        using var memory = new MemoryStream();
        using (var document = WordprocessingDocument.Create(memory, DocumentFormat.OpenXml.WordprocessingDocumentType.Document))
        {
            var main = document.AddMainDocumentPart();
            main.Document = new Document(new Body(new Paragraph(new Run(new Text("Passive body")))));
            if (includeExternalRelationship)
            {
                main.AddHyperlinkRelationship(new Uri("https://example.test/external"), isExternal: true);
            }
            main.Document.Save();
        }

        return memory.ToArray();
    }

    private static byte[] AddPackagePart(byte[] packageBytes, string partName)
    {
        using var memory = new MemoryStream();
        memory.Write(packageBytes);
        memory.Position = 0;
        using (var archive = new ZipArchive(memory, ZipArchiveMode.Update, leaveOpen: true))
        {
            var entry = archive.CreateEntry(partName);
            using var stream = entry.Open();
            stream.Write([1, 2, 3, 4]);
        }

        return memory.ToArray();
    }

    private static byte[] CreateXlsxWithFormula(string formula)
    {
        using var memory = new MemoryStream();
        using (var workbook = new XLWorkbook())
        {
            var sheet = workbook.AddWorksheet("Data");
            sheet.Cell("A1").Value = "safe";
            sheet.Cell("A2").FormulaA1 = "1+1";
            workbook.SaveAs(memory);
        }

        memory.Position = 0;
        using (var archive = new ZipArchive(memory, ZipArchiveMode.Update, leaveOpen: true))
        {
            var entry = archive.GetEntry("xl/worksheets/sheet1.xml");
            Assert.NotNull(entry);
            string xml;
            using (var reader = new StreamReader(entry!.Open(), Encoding.UTF8, detectEncodingFromByteOrderMarks: true))
            {
                xml = reader.ReadToEnd();
            }

            var escapedFormula = formula.Replace("&", "&amp;").Replace("<", "&lt;").Replace(">", "&gt;");
            const string placeholder = "<x:f>1+1</x:f>";
            Assert.Contains(placeholder, xml, StringComparison.Ordinal);
            xml = xml.Replace(placeholder, "<x:f>" + escapedFormula + "</x:f>", StringComparison.Ordinal);
            using (var stream = entry.Open())
            {
                stream.SetLength(0);
                var bytes = Encoding.UTF8.GetBytes(xml);
                stream.Write(bytes);
            }
        }

        return memory.ToArray();
    }

    private static void InjectExternalRelationship(string packagePath, string relationshipsPart)
    {
        using var archive = System.IO.Compression.ZipFile.Open(packagePath, ZipArchiveMode.Update);
        var entry = archive.GetEntry(relationshipsPart);
        Assert.NotNull(entry);
        string xml;
        using (var reader = new StreamReader(entry!.Open(), Encoding.UTF8, detectEncodingFromByteOrderMarks: true))
        {
            xml = reader.ReadToEnd();
        }

        var relationship = "<Relationship Id=\"rIdExternalAttack\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink\" Target=\"https://example.test/external\" TargetMode=\"External\"/>";
        xml = xml.Replace("</Relationships>", relationship + "</Relationships>", StringComparison.Ordinal);
        using (var stream = entry.Open())
        {
            stream.SetLength(0);
            var bytes = Encoding.UTF8.GetBytes(xml);
            stream.Write(bytes);
        }
    }

    private static string CreateEmlWithUppercaseTextAttachment() =>
        "From: sender@example.test\r\n" +
        "To: recipient@example.test\r\n" +
        "Subject: Passive attachment\r\n" +
        "MIME-Version: 1.0\r\n" +
        "Content-Type: multipart/mixed; boundary=\"hub-boundary\"\r\n\r\n" +
        "--hub-boundary\r\n" +
        "Content-Type: text/plain; charset=utf-8\r\n\r\n" +
        "Passive body\r\n" +
        "--hub-boundary\r\n" +
        "Content-Type: text/plain; name=\"note.TXT\"\r\n" +
        "Content-Disposition: attachment; filename=\"note.TXT\"\r\n" +
        "Content-Transfer-Encoding: 7bit\r\n\r\n" +
        "passive attachment\r\n" +
        "--hub-boundary--\r\n";
}
