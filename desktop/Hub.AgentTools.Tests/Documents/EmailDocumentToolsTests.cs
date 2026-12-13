using System.Text;
using Hub.AgentTools.Documents;
using Hub.AgentTools.Workspace;
using Xunit;

namespace Hub.AgentTools.Tests.Documents;

public sealed class EmailDocumentToolsTests
{
    [Theory]
    [InlineData("<table style=\"border-collapse: collapse; width: 100%\"><tr><td style='padding: 4px; border: 1px solid #ddd'>Монитор</td></tr></table>", "<table><tr><td>Монитор</td></tr></table>")]
    [InlineData("<p>Номер&nbsp;123</p>", "<p>Номер\u00a0123</p>")]
    [InlineData("<p style=\"font-family: Arial, sans-serif; font-size: 12pt; color: #333\">Отчёт</p>", "<p>Отчёт</p>")]
    public async Task CreateEml_SimplifiesPresentationOnlyBeforeWritingPassiveMime(string html, string expected)
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var tools = new HubDocumentTools(new DocumentToolService(workspace));
        var result = await tools.CreateEmail("output/report.eml", "Отчёт", "from@example.test",
            ["to@example.test"], textBody: "Отчёт по технике", htmlBody: html);

        Assert.True(result.Valid);
        var read = await tools.ReadEmail("output/report.eml");
        Assert.Equal(expected, read.HtmlBody.Trim());
        Assert.Equal("Отчёт по технике", read.TextBody.Trim());
        Assert.NotEmpty(result.Warnings);
    }

    [Fact]
    public async Task CreateAndReadEmail_PreservesCyrillicMimeAndAttachmentMetadata()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        Assert.True((await service.CreatePdfAsync("output/attachment.pdf", "Приложение", ["Данные"], null)).Valid);

        var created = await service.CreateEmailAsync(
            "output/letter.eml",
            "Отчёт за декабрь",
            "Иван Иванов <ivan@example.test>",
            ["recipient@example.test"],
            textBody: "Добрый день!\nНаправляю отчёт.",
            htmlBody: "<p>Добрый день!</p><p>Направляю <b>отчёт</b>.</p>",
            attachmentPaths: ["output/attachment.pdf"]);

        Assert.True(created.Valid, string.Join(";", created.Errors.Select(e => e.Description)));
        var read = await service.ReadEmailAsync("output/letter.eml");
        Assert.Equal("Отчёт за декабрь", read.Subject);
        Assert.Equal("ivan@example.test", read.From);
        Assert.Equal("recipient@example.test", Assert.Single(read.To));
        Assert.Contains("Направляю отчёт", read.TextBody);
        Assert.Contains("<b>отчёт</b>", read.HtmlBody);
        var attachment = Assert.Single(read.Attachments);
        Assert.Equal("attachment.pdf", attachment.FileName);
        Assert.Equal("application/pdf", attachment.MimeType);
    }

    [Fact]
    public async Task CreateEmail_FromTemplate_ReplacesOnlyTypedPlaceholders()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        Assert.True((await service.CreateEmailAsync(
            "output/template.eml",
            "Письмо для {{RecipientName}}",
            "sender@example.test",
            ["recipient@example.test"],
            textBody: "Уважаемый {{RecipientName}}, срок: {{СрокЁ}}.")).Valid);
        fixture.WriteFile("input/template.eml", await File.ReadAllBytesAsync(Path.Combine(fixture.RootPath, "output", "template.eml")));

        var created = await service.CreateEmailAsync(
            "output/filled.eml",
            "Письмо для {{RecipientName}}",
            "sender@example.test",
            ["recipient@example.test"],
            templatePath: "input/template.eml",
            placeholders: [new EmailTemplateValueInput("RecipientName", "Пётр Петров"), new EmailTemplateValueInput("СрокЁ", "10.12.2026")]);

        Assert.True(created.Valid, string.Join(";", created.Errors.Select(e => e.Description)));
        var read = await service.ReadEmailAsync("output/filled.eml");
        Assert.Equal("Письмо для Пётр Петров", read.Subject);
        Assert.Contains("Уважаемый Пётр Петров, срок: 10.12.2026.", read.TextBody);
        var template = await service.ReadEmailAsync("input/template.eml");
        Assert.Contains("{{RecipientName}}", template.Subject);
    }

    [Fact]
    public async Task CreateEmail_FromTemplateRejectsHtmlActivePlaceholderValuesInsteadOfCorruptingHtml()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        Assert.True((await service.CreateEmailAsync(
            "output/template.eml",
            "Письмо",
            "sender@example.test",
            ["recipient@example.test"],
            textBody: "Уважаемый {{RecipientName}}.",
            htmlBody: "<p>Уважаемый {{RecipientName}}.</p>")).Valid);
        fixture.WriteFile("input/template.eml", await File.ReadAllBytesAsync(Path.Combine(fixture.RootPath, "output", "template.eml")));

        var exception = await Assert.ThrowsAsync<DocumentToolException>(() => service.CreateEmailAsync(
            "output/filled.eml",
            "Письмо",
            "sender@example.test",
            ["recipient@example.test"],
            templatePath: "input/template.eml",
            placeholders: [new EmailTemplateValueInput("RecipientName", "Пётр <b>Разметка</b> & Co")]));

        Assert.Contains("HTML representation", exception.Message, StringComparison.OrdinalIgnoreCase);
        Assert.False(File.Exists(Path.Combine(fixture.RootPath, "output", "filled.eml")));
    }

    [Fact]
    public async Task CreateEmail_FromTemplate_RejectsUnresolvedPlaceholdersWithoutWritingOutput()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        Assert.True((await service.CreateEmailAsync(
            "output/template.eml",
            "Письмо",
            "sender@example.test",
            ["recipient@example.test"],
            textBody: "Уважаемый {{RecipientName}}, срок: {{DueDate}}.")).Valid);
        fixture.WriteFile("input/template.eml", await File.ReadAllBytesAsync(Path.Combine(fixture.RootPath, "output", "template.eml")));

        var exception = await Assert.ThrowsAsync<DocumentToolException>(() => service.CreateEmailAsync(
            "output/filled.eml",
            "Письмо",
            "sender@example.test",
            ["recipient@example.test"],
            templatePath: "input/template.eml",
            placeholders: [new EmailTemplateValueInput("RecipientName", "Пётр Петров")]));

        Assert.Contains("unresolved", exception.Message, StringComparison.OrdinalIgnoreCase);
        Assert.False(File.Exists(Path.Combine(fixture.RootPath, "output", "filled.eml")));
    }

    [Fact]
    public async Task CreateEmail_RejectsDisallowedAttachmentType()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        fixture.WriteFile("input/script.json", "{}"u8.ToArray());

        var exception = await Assert.ThrowsAsync<DocumentToolException>(() => service.CreateEmailAsync(
            "output/bad.eml",
            "Тест",
            "sender@example.test",
            ["recipient@example.test"],
            textBody: "Текст",
            attachmentPaths: ["input/script.json"]));

        Assert.Contains("not allowed", exception.Message, StringComparison.OrdinalIgnoreCase);
        Assert.False(File.Exists(Path.Combine(fixture.RootPath, "output", "bad.eml")));
    }

    [Theory]
    [InlineData("<p onclick=\"alert(1)\">Текст</p>")]
    [InlineData("<script>alert(1)</script><p>Текст</p>")]
    [InlineData("<p><img src=\"https://example.test/pixel.png\" alt=\"\"></p>")]
    [InlineData("<p><a href=\"javascript:alert(1)\">Ссылка</a></p>")]
    [InlineData("<p><a href=\"java\tscript:alert(1)\">Ссылка</a></p>")]
    [InlineData("<body background=\"https://example.test/pixel.png\"><p>Текст</p></body>")]
    [InlineData("<body/background=\"https://example.test/pixel.png\"><p>Текст</p></body>")]
    [InlineData("<p title=\"x\"onclick=\"alert(1)\">Текст</p>")]
    [InlineData("<input type=\"image\"src=\"https://example.test/pixel.png\"><p>Текст</p>")]
    [InlineData("<v:image src=\"https://example.test/pixel.png\"></v:image><p>Текст</p>")]
    [InlineData("<input type=\"image\" src=\"https://example.test/pixel.png\"><p>Текст</p>")]
    [InlineData("<p><a href=\"javascript&colon;alert(1)\">Ссылка</a></p>")]
    [InlineData("<p style=\"background-image:url(https://example.test/pixel.png)\">Текст</p>")]
    [InlineData("<p style=\"color: red\" onclick=\"alert(1)\">Текст</p>")]
    [InlineData("<p style=\"color: red\">Текст&nbsp;</p><img src=\"https://example.test/pixel.png\">")]
    [InlineData("<p style=\"display:none\">Скрытый текст</p>")]
    [InlineData("<p style=\"color: red; background: url(https://example.test/a)\">Текст</p>")]
    [InlineData("<style>body{background:red}</style><p>Текст</p>")]
    public async Task CreateEmail_RejectsActiveOrExternalHtml(string html)
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);

        var exception = await Assert.ThrowsAsync<DocumentToolException>(() => service.CreateEmailAsync(
            "output/active-html.eml",
            "Тест",
            "sender@example.test",
            ["recipient@example.test"],
            textBody: "Текст",
            htmlBody: html));

        Assert.Contains("passive formatting", exception.Message, StringComparison.OrdinalIgnoreCase);
        Assert.False(File.Exists(Path.Combine(fixture.RootPath, "output", "active-html.eml")));
    }

    [Fact]
    public async Task ValidateArtifact_RejectsNestedMessageInEml()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        const string eml = "From: sender@example.test\r\nTo: recipient@example.test\r\nSubject: nested\r\nContent-Type: message/rfc822\r\n\r\nFrom: attacker@example.test\r\nSubject: nested\r\n\r\nbody\r\n";
        fixture.WriteFile("input/nested.eml", Encoding.ASCII.GetBytes(eml));

        var validation = await service.ValidateArtifactAsync("input/nested.eml");

        Assert.False(validation.Valid);
        Assert.Contains(validation.Errors, error => error.Code == "document_rejected" && error.Description.Contains("Nested message/rfc822", StringComparison.Ordinal));
        await Assert.ThrowsAsync<DocumentToolException>(() => service.ReadEmailAsync("input/nested.eml"));
    }

    [Fact]
    public async Task ValidateArtifact_RejectsActivePdfAttachmentInEml()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        var pdf = Convert.ToBase64String(CreateMinimalPdfWithJavaScript(), Base64FormattingOptions.InsertLineBreaks).Replace("\n", "\r\n");
        var eml = "From: sender@example.test\r\nTo: recipient@example.test\r\nSubject: attachment\r\nContent-Type: multipart/mixed; boundary=hub-boundary\r\n\r\n"
            + "--hub-boundary\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nbody\r\n"
            + "--hub-boundary\r\nContent-Type: application/pdf; name=active.pdf\r\nContent-Disposition: attachment; filename=active.pdf\r\nContent-Transfer-Encoding: base64\r\n\r\n"
            + pdf + "\r\n--hub-boundary--\r\n";
        fixture.WriteFile("input/active-attachment.eml", Encoding.ASCII.GetBytes(eml));

        var validation = await service.ValidateArtifactAsync("input/active-attachment.eml");

        Assert.False(validation.Valid);
        Assert.Contains(validation.Errors, error => error.Code == "document_rejected" && error.Description.Contains("active or embedded content", StringComparison.OrdinalIgnoreCase));
    }

    [Fact]
    public async Task ValidateArtifact_RejectsBomMaskedCsvFormulaAttachmentInEml()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        var csvBytes = Encoding.UTF8.GetBytes("\uFEFF=WEBSERVICE(B1),safe\r\n");
        var csv = Convert.ToBase64String(csvBytes, Base64FormattingOptions.InsertLineBreaks).Replace("\n", "\r\n");
        var eml = "From: sender@example.test\r\nTo: recipient@example.test\r\nSubject: attachment\r\nContent-Type: multipart/mixed; boundary=hub-boundary\r\n\r\n"
            + "--hub-boundary\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nbody\r\n"
            + "--hub-boundary\r\nContent-Type: text/csv; name=attack.csv\r\nContent-Disposition: attachment; filename=attack.csv\r\nContent-Transfer-Encoding: base64\r\n\r\n"
            + csv + "\r\n--hub-boundary--\r\n";
        fixture.WriteFile("input/bom-csv-attachment.eml", Encoding.ASCII.GetBytes(eml));

        var validation = await service.ValidateArtifactAsync("input/bom-csv-attachment.eml");

        Assert.False(validation.Valid);
        Assert.Contains(validation.Errors, error => error.Code == "document_rejected" && error.Description.Contains("spreadsheet formula trigger", StringComparison.OrdinalIgnoreCase));
    }

    private static byte[] CreateMinimalPdfWithJavaScript()
    {
        var objects = new[]
        {
            "<< /Type /Catalog /Pages 2 0 R /OpenAction << /S /JavaScript /JS (app.alert('x')) >> >>",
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
}
