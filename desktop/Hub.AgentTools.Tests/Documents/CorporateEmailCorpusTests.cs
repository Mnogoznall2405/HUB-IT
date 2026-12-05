using Hub.AgentTools.Documents;
using Hub.AgentTools.Workspace;
using Xunit;

namespace Hub.AgentTools.Tests.Documents;

public sealed class CorporateEmailCorpusTests
{
    private static readonly (string Id, string Subject, string Opening, string Action)[] EmlCorpus =
    [
        ("eml-meeting-request", "Согласование встречи по документу {{DocumentNumber}}", "прошу согласовать время рабочей встречи", "подтвердить участие представителя подразделения"),
        ("eml-incident-notice", "Уведомление об инциденте {{DocumentNumber}}", "информирую о регистрации эксплуатационного инцидента", "передать первичную оценку влияния"),
        ("eml-document-request", "Запрос документов по обращению {{DocumentNumber}}", "прошу предоставить комплект документов", "направить сканированные копии и реестр"),
        ("eml-report-delivery", "Направление отчёта {{DocumentNumber}}", "направляю обезличенный отчёт за период", "проверить комплектность приложений"),
        ("eml-access-change", "Изменение доступа по заявке {{DocumentNumber}}", "прошу выполнить изменение доступа", "подтвердить выполнение и дату применения"),
    ];

    [Fact]
    public async Task EmlCorporateTemplates_PreserveMimeHtmlAndCyrillicWhileReplacingTypedPlaceholders()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        Assert.True((await service.CreatePdfAsync("output/appendix.pdf", "Приложение", ["Обезличенные данные"], null)).Valid);

        foreach (var spec in EmlCorpus)
        {
            var templateOutput = $"output/{spec.Id}-template.eml";
            var input = $"input/{spec.Id}.eml";
            var output = $"output/{spec.Id}-filled.eml";
            var textBody = "Уважаемая {{RecipientName}},\n"
                + spec.Opening + ".\n"
                + "Необходимо " + spec.Action + " до {{DueDate}}.\n"
                + "Подразделение: {{DepartmentName}}.";
            var htmlBody = "<p>Уважаемая <b>{{RecipientName}}</b>,</p>"
                + "<p>" + spec.Opening + ".</p>"
                + "<table><tr><td>Срок</td><td><b>{{DueDate}}</b></td></tr><tr><td>Подразделение</td><td>{{DepartmentName}}</td></tr></table>";

            var templateCreated = await service.CreateEmailAsync(
                templateOutput,
                spec.Subject,
                "Служба документооборота <records@example.test>",
                ["recipient@example.test"],
                textBody: textBody,
                htmlBody: htmlBody,
                attachmentPaths: ["output/appendix.pdf"]);
            Assert.True(templateCreated.Valid, string.Join(";", templateCreated.Errors.Select(error => error.Description)));
            var templateBytes = await File.ReadAllBytesAsync(Path.Combine(fixture.RootPath, templateOutput));
            fixture.WriteFile(input, templateBytes);

            var filled = await service.CreateEmailAsync(
                output,
                spec.Subject,
                "Служба документооборота <records@example.test>",
                ["recipient@example.test"],
                templatePath: input,
                placeholders:
                [
                    new EmailTemplateValueInput("RecipientName", "Ёлкина Анна Владимировна"),
                    new EmailTemplateValueInput("DueDate", "10.12.2026"),
                    new EmailTemplateValueInput("DocumentNumber", spec.Id.ToUpperInvariant() + "-17/2026"),
                    new EmailTemplateValueInput("DepartmentName", "Департамент корпоративной инфраструктуры и технической поддержки"),
                ],
                attachmentPaths: ["output/appendix.pdf"]);

            Assert.True(filled.Valid, spec.Id + ": " + string.Join(";", filled.Errors.Select(error => error.Description)));
            Assert.Equal(templateBytes, await File.ReadAllBytesAsync(Path.Combine(fixture.RootPath, input)));
            var read = await service.ReadEmailAsync(output);
            Assert.Contains("17/2026", read.Subject, StringComparison.Ordinal);
            Assert.Contains("Ёлкина Анна Владимировна", read.TextBody, StringComparison.Ordinal);
            Assert.Contains("Департамент корпоративной инфраструктуры и технической поддержки", read.TextBody, StringComparison.Ordinal);
            Assert.Contains("<b>Ёлкина Анна Владимировна</b>", read.HtmlBody, StringComparison.Ordinal);
            Assert.Contains("<table>", read.HtmlBody, StringComparison.Ordinal);
            Assert.DoesNotContain("{{RecipientName}}", read.TextBody, StringComparison.Ordinal);
            Assert.DoesNotContain("{{DueDate}}", read.HtmlBody, StringComparison.Ordinal);
            Assert.Equal("appendix.pdf", Assert.Single(read.Attachments).FileName);

            var template = await service.ReadEmailAsync(input);
            Assert.Contains("{{RecipientName}}", template.TextBody, StringComparison.Ordinal);
        }
    }
}
