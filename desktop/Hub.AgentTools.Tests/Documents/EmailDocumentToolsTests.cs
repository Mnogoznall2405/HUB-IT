using Hub.AgentTools.Documents;
using Hub.AgentTools.Workspace;
using Xunit;

namespace Hub.AgentTools.Tests.Documents;

public sealed class EmailDocumentToolsTests
{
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
            textBody: "Уважаемый {{RecipientName}}, срок: {{DueDate}}.")).Valid);
        fixture.WriteFile("input/template.eml", await File.ReadAllBytesAsync(Path.Combine(fixture.RootPath, "output", "template.eml")));

        var created = await service.CreateEmailAsync(
            "output/filled.eml",
            "Письмо для {{RecipientName}}",
            "sender@example.test",
            ["recipient@example.test"],
            templatePath: "input/template.eml",
            placeholders: [new EmailTemplateValueInput("RecipientName", "Пётр Петров"), new EmailTemplateValueInput("DueDate", "10.12.2026")]);

        Assert.True(created.Valid, string.Join(";", created.Errors.Select(e => e.Description)));
        var read = await service.ReadEmailAsync("output/filled.eml");
        Assert.Equal("Письмо для Пётр Петров", read.Subject);
        Assert.Contains("Уважаемый Пётр Петров, срок: 10.12.2026.", read.TextBody);
        var template = await service.ReadEmailAsync("input/template.eml");
        Assert.Contains("{{RecipientName}}", template.Subject);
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
}
