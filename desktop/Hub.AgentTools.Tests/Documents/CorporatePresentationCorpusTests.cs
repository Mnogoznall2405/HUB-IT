using System.IO.Compression;
using DocumentFormat.OpenXml.Packaging;
using DocumentFormat.OpenXml.Presentation;
using Hub.AgentTools.Documents;
using Hub.AgentTools.Workspace;
using Xunit;
using Drawing = DocumentFormat.OpenXml.Drawing;

namespace Hub.AgentTools.Tests.Documents;

public sealed class CorporatePresentationCorpusTests
{
    private static readonly (string Id, string Title, string Audience)[] PptxCorpus =
    [
        ("pptx-quarterly-infrastructure", "Квартальный отчёт инфраструктуры", "руководителей подразделений"),
        ("pptx-project-status", "Статус проекта модернизации", "проектного комитета"),
        ("pptx-incident-review", "Разбор эксплуатационного инцидента", "технической комиссии"),
        ("pptx-security-briefing", "Инструктаж по информационной безопасности", "сотрудников департамента"),
    ];

    [Fact]
    public async Task PptxCorporateTemplates_FillNamedShapesWithoutChangingTemplateOrSlideStructure()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);

        foreach (var spec in PptxCorpus)
        {
            var bootstrap = $"output/{spec.Id}-bootstrap.pptx";
            var input = $"input/{spec.Id}.pptx";
            var output = $"output/{spec.Id}-filled.pptx";
            var plan = "[{\"op\":\"insertSlide\",\"slide\":{\"layout\":\"titleAndContent\",\"title\":\"" + spec.Title + "\",\"body\":[\"Аудитория: " + spec.Audience + "\",\"Первый раздел\",\"Второй раздел\"]}},{\"op\":\"insertSlide\",\"slide\":{\"layout\":\"titleAndContent\",\"title\":\"Детали\",\"body\":[\"Показатели\",\"Риски\",\"Следующие шаги\"]}}]";
            var created = await service.CreateOfficeDocumentAsync(bootstrap, plan, ".pptx");
            Assert.True(created.Committed, created.Report.GetRawText());

            var templateBytes = await PrepareTemplateAsync(Path.Combine(fixture.RootPath, bootstrap));
            fixture.WriteFile(input, templateBytes);

            var inspected = await service.InspectTemplateAsync(input);
            var discovery = inspected.Discovery.GetRawText();
            Assert.Contains("PresentationTitle", discovery, StringComparison.Ordinal);
            Assert.Contains("ExecutiveSummary", discovery, StringComparison.Ordinal);
            Assert.Contains("DetailsBody", discovery, StringComparison.Ordinal);

            var result = await service.FillTemplateAsync(
                input,
                output,
                scalarValues:
                [
                    new TemplateScalarValueInput("PresentationTitle", spec.Title),
                    new TemplateScalarValueInput("ExecutiveSummary", "Материалы подготовлены для " + spec.Audience + " за декабрь 2026 года."),
                    new TemplateScalarValueInput("DetailsTitle", "Ключевые результаты и решения"),
                    new TemplateScalarValueInput("DetailsBody", "Ёлкина Анна Владимировна подтвердила готовность инфраструктуры; открытые риски отсутствуют."),
                ],
                repeatingTables: null);

            Assert.True(result.Committed, spec.Id + ": " + result.Report.GetRawText());
            Assert.NotNull(result.Artifact);
            Assert.True(result.Artifact!.Valid, string.Join(";", result.Artifact.Errors.Select(error => error.Description)));
            Assert.Equal(templateBytes, await File.ReadAllBytesAsync(Path.Combine(fixture.RootPath, input)));

            var text = (await service.ReadDocumentAsync(output)).Text;
            Assert.Contains(spec.Title, text, StringComparison.Ordinal);
            Assert.Contains("декабрь 2026 года", text, StringComparison.Ordinal);
            Assert.Contains("Ёлкина Анна Владимировна", text, StringComparison.Ordinal);
            Assert.DoesNotContain("{{PresentationTitle}}", text, StringComparison.Ordinal);
            Assert.DoesNotContain("{{ExecutiveSummary}}", text, StringComparison.Ordinal);

            AssertPresentationStructurePreserved(
                Path.Combine(fixture.RootPath, input),
                Path.Combine(fixture.RootPath, output));
        }
    }

    private static async Task<byte[]> PrepareTemplateAsync(string bootstrapPath)
    {
        var bytes = await File.ReadAllBytesAsync(bootstrapPath);
        using var memory = new MemoryStream();
        await memory.WriteAsync(bytes);
        memory.Position = 0;
        using (var document = PresentationDocument.Open(memory, true))
        {
            var presentationPart = document.PresentationPart!;
            var blankSlide = presentationPart.SlideParts.FirstOrDefault(part => !part.Slide!.Descendants<Shape>().Any(shape => shape.TextBody?.Descendants<Drawing.Text>().Any(text => !string.IsNullOrWhiteSpace(text.Text)) == true));
            if (blankSlide is not null)
            {
                var relationshipId = presentationPart.GetIdOfPart(blankSlide);
                var slideId = presentationPart.Presentation!.SlideIdList!.Elements<SlideId>().FirstOrDefault(id => id.RelationshipId == relationshipId);
                slideId?.Remove();
                presentationPart.DeletePart(blankSlide);
            }

            var slideParts = presentationPart.SlideParts
                .Where(part => part.Slide!.Descendants<Shape>().Any(shape => shape.TextBody?.Descendants<Drawing.Text>().Any(text => !string.IsNullOrWhiteSpace(text.Text)) == true))
                .Take(2)
                .ToArray();
            Assert.Equal(2, slideParts.Length);
            RenameAndReplace(slideParts[0], "PresentationTitle", "{{PresentationTitle}}", "ExecutiveSummary", "{{ExecutiveSummary}}");
            RenameAndReplace(slideParts[1], "DetailsTitle", "{{DetailsTitle}}", "DetailsBody", "{{DetailsBody}}");
            document.Save();
        }

        return memory.ToArray();
    }

    private static void RenameAndReplace(SlidePart slidePart, string firstName, string firstText, string secondName, string secondText)
    {
        var shapes = slidePart.Slide!.Descendants<Shape>()
            .Where(shape => shape.TextBody?.Descendants<Drawing.Text>().Any(text => !string.IsNullOrWhiteSpace(text.Text)) == true)
            .Take(2)
            .ToArray();
        Assert.Equal(2, shapes.Length);
        SetShape(shapes[0], firstName, firstText);
        SetShape(shapes[1], secondName, secondText);
        slidePart.Slide.Save();
    }

    private static void SetShape(Shape shape, string name, string placeholder)
    {
        shape.NonVisualShapeProperties!.NonVisualDrawingProperties!.Name = name;
        var firstParagraph = shape.TextBody!.Elements<Drawing.Paragraph>().First();
        foreach (var paragraph in shape.TextBody.Elements<Drawing.Paragraph>().Skip(1).ToArray())
        {
            paragraph.Remove();
        }

        var firstRun = firstParagraph.Elements<Drawing.Run>().FirstOrDefault();
        if (firstRun is null)
        {
            firstRun = new Drawing.Run(new Drawing.Text(placeholder));
            firstParagraph.Append(firstRun);
        }
        else
        {
            foreach (var run in firstParagraph.Elements<Drawing.Run>().Skip(1).ToArray())
            {
                run.Remove();
            }

            firstRun.Text!.Text = placeholder;
        }
    }

    private static void AssertPresentationStructurePreserved(string templatePath, string outputPath)
    {
        using var template = ZipFile.OpenRead(templatePath);
        using var output = ZipFile.OpenRead(outputPath);
        var templateSlides = template.Entries.Count(entry => entry.FullName.StartsWith("ppt/slides/slide", StringComparison.Ordinal) && entry.FullName.EndsWith(".xml", StringComparison.Ordinal));
        var outputSlides = output.Entries.Count(entry => entry.FullName.StartsWith("ppt/slides/slide", StringComparison.Ordinal) && entry.FullName.EndsWith(".xml", StringComparison.Ordinal));
        Assert.Equal(templateSlides, outputSlides);
        Assert.Equal(
            template.Entries.Count(entry => entry.FullName.StartsWith("ppt/slideLayouts/", StringComparison.Ordinal)),
            output.Entries.Count(entry => entry.FullName.StartsWith("ppt/slideLayouts/", StringComparison.Ordinal)));
        Assert.Equal(
            template.Entries.Count(entry => entry.FullName.StartsWith("ppt/slideMasters/", StringComparison.Ordinal)),
            output.Entries.Count(entry => entry.FullName.StartsWith("ppt/slideMasters/", StringComparison.Ordinal)));

        using var templateDocument = PresentationDocument.Open(templatePath, false);
        using var outputDocument = PresentationDocument.Open(outputPath, false);
        foreach (var shapeName in new[] { "PresentationTitle", "ExecutiveSummary", "DetailsTitle", "DetailsBody" })
        {
            var templateShape = FindShape(templateDocument, shapeName);
            var outputShape = FindShape(outputDocument, shapeName);
            Assert.Equal(templateShape.ShapeProperties?.OuterXml, outputShape.ShapeProperties?.OuterXml);
            Assert.Equal(templateShape.TextBody?.BodyProperties?.OuterXml, outputShape.TextBody?.BodyProperties?.OuterXml);
            Assert.Equal(templateShape.TextBody?.ListStyle?.OuterXml, outputShape.TextBody?.ListStyle?.OuterXml);
        }
    }

    private static Shape FindShape(PresentationDocument document, string name) =>
        document.PresentationPart!.SlideParts
            .SelectMany(part => part.Slide!.Descendants<Shape>())
            .Single(shape => shape.NonVisualShapeProperties?.NonVisualDrawingProperties?.Name == name);
}
