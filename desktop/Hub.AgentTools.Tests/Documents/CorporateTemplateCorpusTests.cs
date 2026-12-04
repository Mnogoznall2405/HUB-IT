using System.IO.Compression;
using System.Text;
using System.Xml.Linq;
using DocumentFormat.OpenXml;
using DocumentFormat.OpenXml.Packaging;
using DocumentFormat.OpenXml.Wordprocessing;
using Hub.AgentTools.Documents;
using Hub.AgentTools.Workspace;
using Xunit;

namespace Hub.AgentTools.Tests.Documents;

public sealed class CorporateTemplateCorpusTests
{
    private static readonly (string Id, string Kind, string Title, string Purpose)[] DocxCorpus =
    [
        ("order-equipment-issue", "приказ", "Приказ о выдаче оборудования", "выдаче ноутбуков инженерам"),
        ("order-access-change", "приказ", "Приказ об изменении доступа", "изменении доступа к системе инвентаризации"),
        ("order-remote-work", "приказ", "Приказ о временном режиме работы", "переводе подразделения на смешанный режим"),
        ("order-inventory-audit", "приказ", "Приказ о проведении инвентаризации", "плановой инвентаризации оборудования"),
        ("order-security-update", "приказ", "Приказ об обновлении средств защиты", "обновлении агентов безопасности"),
        ("order-vacation-cover", "приказ", "Приказ о замещении на период отпуска", "временном исполнении обязанностей"),
        ("memo-equipment-request", "служебная записка", "Служебная записка о закупке оборудования", "закупке оборудования для новых рабочих мест"),
        ("memo-network-incident", "служебная записка", "Служебная записка о сетевом инциденте", "устранении последствий сетевого инцидента"),
        ("memo-license-renewal", "служебная записка", "Служебная записка о продлении лицензий", "продлении лицензий на программное обеспечение"),
        ("memo-office-move", "служебная записка", "Служебная записка о переезде подразделения", "организации переезда подразделения"),
        ("memo-storage-capacity", "служебная записка", "Служебная записка о расширении хранилища", "расширении дискового массива"),
        ("letter-contractor-request", "официальное письмо", "Письмо контрагенту о предоставлении документов", "предоставлении комплекта закрывающих документов"),
        ("letter-support-escalation", "официальное письмо", "Письмо в службу поддержки поставщика", "эскалации инцидента эксплуатации"),
        ("letter-audit-response", "официальное письмо", "Письмо с ответами на запрос аудитора", "предоставлении пояснений аудитору"),
        ("letter-delivery-schedule", "официальное письмо", "Письмо о согласовании графика поставки", "согласовании графика поставки оборудования"),
        ("letter-confidentiality", "официальное письмо", "Письмо о соблюдении конфиденциальности", "соблюдении требований конфиденциальности"),
        ("contract-maintenance", "договор", "Договор на техническое обслуживание", "техническом обслуживании оборудования"),
        ("contract-development", "договор", "Договор на доработку программного обеспечения", "доработке внутренней платформы"),
        ("contract-equipment-supply", "договор", "Договор поставки оборудования", "поставке серверного оборудования"),
        ("contract-support-services", "договор", "Договор сопровождения инфраструктуры", "сопровождении инфраструктуры"),
        ("contract-consulting", "договор", "Договор консультационных услуг", "консультационном сопровождении проекта"),
        ("act-acceptance", "акт", "Акт приёма-передачи оборудования", "приёме-передаче оборудования"),
        ("act-completed-work", "акт", "Акт выполненных работ", "приёмке выполненных работ"),
        ("act-inventory-result", "акт", "Акт инвентаризационной описи", "результатах инвентаризации"),
        ("act-decommissioning", "акт", "Акт списания оборудования", "списании неисправного оборудования"),
        ("protocol-disagreement-supply", "протокол разногласий", "Протокол разногласий к договору поставки", "согласовании спорных условий поставки"),
        ("protocol-disagreement-service", "протокол разногласий", "Протокол разногласий к договору услуг", "согласовании спорных условий услуг"),
        ("terms-monitoring-system", "техническое задание", "Техническое задание на внедрение мониторинга", "внедрении системы мониторинга"),
        ("terms-portal-integration", "техническое задание", "Техническое задание на интеграцию портала", "интеграции корпоративного портала"),
        ("terms-backup-upgrade", "техническое задание", "Техническое задание на модернизацию резервного копирования", "модернизации резервного копирования"),
    ];

    [Fact]
    public async Task DocxCorporateCorpus_FillsThirtyRepresentativeTemplatesWithoutChangingInvariantMarkup()
    {
        Assert.True(DocxCorpus.Length >= 30);
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);

        foreach (var spec in DocxCorpus)
        {
            var input = $"input/{spec.Id}.docx";
            var output = $"output/{spec.Id}-filled.docx";
            var templateBytes = CreateCorporateDocx(spec.Kind, spec.Title, spec.Purpose);
            fixture.WriteFile(input, templateBytes);

            var inspected = await service.InspectTemplateAsync(input);
            var discovery = inspected.Discovery.GetRawText();
            Assert.Contains("EmployeeName", discovery, StringComparison.Ordinal);
            Assert.Contains("DepartmentName", discovery, StringComparison.Ordinal);
            Assert.Contains("repeatingRows", discovery, StringComparison.OrdinalIgnoreCase);

            var scalarValues = ScalarValues(spec);
            var result = await service.FillTemplateAsync(
                input,
                output,
                scalarValues: scalarValues,
                repeatingTables: [new TemplateRepeatingTableInput("table#0", 1,
                [
                    new TemplateRepeatingRowInput([
                        new TemplateScalarValueInput("Item", "Ноутбук «Сатурн-14»"),
                        new TemplateScalarValueInput("Quantity", "2"),
                        new TemplateScalarValueInput("Amount", "184 000,00"),
                    ]),
                    new TemplateRepeatingRowInput([
                        new TemplateScalarValueInput("Item", "Монитор «Орбита-27»"),
                        new TemplateScalarValueInput("Quantity", "3"),
                        new TemplateScalarValueInput("Amount", "96 500,00"),
                    ]),
                    new TemplateRepeatingRowInput([
                        new TemplateScalarValueInput("Item", "Кабельный комплект КЩ-Ёлка-12"),
                        new TemplateScalarValueInput("Quantity", "5"),
                        new TemplateScalarValueInput("Amount", "17 250,00"),
                    ]),
                ])]);

            Assert.True(result.Committed, spec.Id + ": " + result.Report.GetRawText());
            Assert.NotNull(result.Artifact);
            Assert.True(result.Artifact!.Valid, spec.Id + ": " + string.Join(";", result.Artifact.Errors.Select(error => error.Description)));
            Assert.Equal(templateBytes, await File.ReadAllBytesAsync(Path.Combine(fixture.RootPath, input)));

            var text = (await service.ReadDocumentAsync(output)).Text;
            Assert.Contains(scalarValues.Single(value => value.Name == "EmployeeName").Value, text, StringComparison.Ordinal);
            Assert.Contains(scalarValues.Single(value => value.Name == "ManagerName").Value, text, StringComparison.Ordinal);
            Assert.Contains("Департамент корпоративной инфраструктуры и технической поддержки", text, StringComparison.Ordinal);
            Assert.Contains("Ноутбук «Сатурн-14»", text, StringComparison.Ordinal);
            Assert.Contains("Кабельный комплект КЩ-Ёлка-12", text, StringComparison.Ordinal);
            Assert.DoesNotContain("{{EmployeeName}}", text, StringComparison.Ordinal);
            Assert.DoesNotContain("{{Item}}", text, StringComparison.Ordinal);
            Assert.DoesNotContain("{{Quantity}}", text, StringComparison.Ordinal);

            var templatePath = Path.Combine(fixture.RootPath, input);
            var outputPath = Path.Combine(fixture.RootPath, output);
            AssertInvariantPartsByteIdentical(templatePath, outputPath);
            AssertTableShape(templatePath, outputPath);
        }
    }

    private static IReadOnlyList<TemplateScalarValueInput> ScalarValues((string Id, string Kind, string Title, string Purpose) spec)
    {
        string[] employeeCases =
        [
            "Ёлкин Петр Аркадьевич",
            "Ёлкина Петра Аркадьевича",
            "Ёлкину Петру Аркадьевичу",
            "Ёлкиным Петром Аркадьевичем",
            "о Ёлкине Петре Аркадьевиче",
        ];
        string[] managerCases =
        [
            "Скворцова Анна Владимировна",
            "Скворцовой Анны Владимировны",
            "Скворцовой Анне Владимировне",
            "Скворцову Анну Владимировну",
            "Скворцовой Анной Владимировной",
            "о Скворцовой Анне Владимировне",
        ];
        var index = Array.FindIndex(DocxCorpus, item => item.Id == spec.Id);
        return
        [
            new TemplateScalarValueInput("EmployeeName", employeeCases[index % employeeCases.Length]),
            new TemplateScalarValueInput("EmployeePosition", "ведущему инженеру по эксплуатации"),
            new TemplateScalarValueInput("DepartmentName", "Департамент корпоративной инфраструктуры и технической поддержки"),
            new TemplateScalarValueInput("DocumentNumber", spec.Id.ToUpperInvariant() + "-42/2026"),
            new TemplateScalarValueInput("DocumentDate", "03.12.2026"),
            new TemplateScalarValueInput("CityName", "г. Екатеринбург"),
            new TemplateScalarValueInput("ManagerName", managerCases[index % managerCases.Length]),
            new TemplateScalarValueInput("SubjectMatter", spec.Purpose),
        ];
    }

    private static void AssertInvariantPartsByteIdentical(string templatePath, string outputPath)
    {
        using var template = ZipFile.OpenRead(templatePath);
        using var output = ZipFile.OpenRead(outputPath);
        foreach (var name in new[]
        {
            "word/styles.xml",
            "word/numbering.xml",
            "word/header1.xml",
            "word/footer1.xml",
            "word/settings.xml",
        })
        {
            var expectedXml = CanonicalXml(ReadEntry(template, name));
            var actualXml = CanonicalXml(ReadEntry(output, name));
            if (expectedXml != actualXml)
            {
                var position = Enumerable.Range(0, Math.Min(expectedXml.Length, actualXml.Length)).FirstOrDefault(index => expectedXml[index] != actualXml[index], Math.Min(expectedXml.Length, actualXml.Length));
                Assert.Fail(name + " differs at " + position + " | expected: " + Excerpt(expectedXml, position) + " | actual: " + Excerpt(actualXml, position));
            }
        }

        var templateImages = template.Entries.Where(entry => entry.FullName.StartsWith("media/", StringComparison.Ordinal) || entry.FullName.StartsWith("word/media/", StringComparison.Ordinal)).Select(entry => ReadEntry(template, entry.FullName)).ToArray();
        var outputImages = output.Entries.Where(entry => entry.FullName.StartsWith("media/", StringComparison.Ordinal) || entry.FullName.StartsWith("word/media/", StringComparison.Ordinal)).Select(entry => ReadEntry(output, entry.FullName)).ToArray();
        Assert.NotEmpty(templateImages);
        Assert.Contains(outputImages, image => image.SequenceEqual(templateImages[0]));
    }

    private static string Excerpt(string value, int position)
    {
        var start = Math.Max(0, position - 80);
        return value[start..Math.Min(value.Length, position + 180)];
    }

    private static string CanonicalXml(byte[] bytes)
    {
        return Canonical(XElement.Parse(Encoding.UTF8.GetString(bytes), LoadOptions.PreserveWhitespace));
    }

    private static string Canonical(XElement element)
    {
        var attributes = element.Attributes()
            .Where(attribute => !attribute.IsNamespaceDeclaration && attribute.Name.LocalName is not "paraId" and not "textId" && !attribute.Name.LocalName.StartsWith("rsid", StringComparison.Ordinal))
            .OrderBy(attribute => attribute.Name.NamespaceName + "|" + attribute.Name.LocalName, StringComparer.Ordinal)
            .Select(attribute => $" {attribute.Name.NamespaceName}|{attribute.Name.LocalName}=\"{attribute.Value}\"");
        var children = element.Nodes().Select(node => node switch
        {
            XElement child => Canonical(child),
            XText text when !string.IsNullOrWhiteSpace(text.Value) => text.Value.Trim(),
            _ => "",
        });
        return $"<{element.Name.NamespaceName}|{element.Name.LocalName}{string.Concat(attributes)}>{string.Concat(children)}</>";
    }

    private static byte[] ReadEntry(ZipArchive archive, string name)
    {
        var entry = archive.GetEntry(name);
        Assert.NotNull(entry);
        using var stream = entry!.Open();
        using var memory = new MemoryStream();
        stream.CopyTo(memory);
        return memory.ToArray();
    }

    private static void AssertTableShape(string templatePath, string outputPath)
    {
        using var templateDocument = WordprocessingDocument.Open(templatePath, false);
        using var outputDocument = WordprocessingDocument.Open(outputPath, false);
        var templateTable = templateDocument.MainDocumentPart!.Document!.Body!.Descendants<Table>().First();
        var outputTable = outputDocument.MainDocumentPart!.Document!.Body!.Descendants<Table>().First();
        Assert.Equal(2, templateTable.Elements<TableRow>().Count());
        Assert.Equal(4, outputTable.Elements<TableRow>().Count());
        Assert.Equal(
            templateTable.Elements<TableGrid>().First().OuterXml,
            outputTable.Elements<TableGrid>().First().OuterXml);
        Assert.Equal(
            templateTable.Elements<TableProperties>().First().OuterXml,
            outputTable.Elements<TableProperties>().First().OuterXml);
    }

    private static byte[] CreateCorporateDocx(string kind, string title, string purpose)
    {
        using var memory = new MemoryStream();
        using (var document = WordprocessingDocument.Create(memory, WordprocessingDocumentType.Document))
        {
            var main = document.AddMainDocumentPart();
            main.Document = new Document(new Body());
            var body = main.Document.Body!;
            AddStyles(main);
            AddNumbering(main);
            AddSettings(main);
            var (headerPart, footerPart) = AddHeaderAndFooter(main);
            AddLogo(headerPart);

            body.Append(new Paragraph(
                new ParagraphProperties(new Justification { Val = JustificationValues.Center }),
                new Run(new RunProperties(new Bold(), new FontSize { Val = "28" }), new Text(title))));
            body.Append(ContentControl("DocumentNumber", "Номер документа", "{{DocumentNumber}}"));
            body.Append(ContentControl("DocumentDate", "Дата документа", "{{DocumentDate}}"));
            body.Append(ContentControl("CityName", "Город", "{{CityName}}"));
            body.Append(new Paragraph(new Run(new Text($"Вид документа: {kind}. Настоящий документ подготовлен в рамках {purpose}."))));
            body.Append(new Paragraph(new Run(new Text("Адресат: ") { Space = SpaceProcessingModeValues.Preserve }), ContentControlInline("EmployeeName", "{{EmployeeName}}"), new Run(new Text(", ") { Space = SpaceProcessingModeValues.Preserve }), ContentControlInline("EmployeePosition", "{{EmployeePosition}}")));
            body.Append(ContentControl("DepartmentName", "Подразделение", "{{DepartmentName}}"));
            body.Append(ContentControl("SubjectMatter", "Предмет", "{{SubjectMatter}}"));
            body.Append(new Paragraph(new Run(new Text("Согласованные позиции и материальные значения указаны в таблице. Неизменяемая часть документа содержит юридически значимые формулировки, реквизиты и фирменный блок."))));

            var table = new Table(
                new TableProperties(
                    new TableWidth { Type = TableWidthUnitValues.Pct, Width = "5000" },
                    new TableBorders(
                        new TopBorder { Val = BorderValues.Single, Size = 8 },
                        new LeftBorder { Val = BorderValues.Single, Size = 8 },
                        new BottomBorder { Val = BorderValues.Single, Size = 8 },
                        new RightBorder { Val = BorderValues.Single, Size = 8 },
                        new InsideHorizontalBorder { Val = BorderValues.Single, Size = 4 },
                        new InsideVerticalBorder { Val = BorderValues.Single, Size = 4 })),
                new TableGrid(new GridColumn { Width = "4200" }, new GridColumn { Width = "1400" }, new GridColumn { Width = "2200" }));
            table.Append(new TableRow(
                HeaderCell("Наименование"), HeaderCell("Количество"), HeaderCell("Сумма, руб.")));
            table.Append(new TableRow(
                Cell(new Run(new Text("{{It")), new Run(new Text("em}}"))),
                Cell(new Run(new Text("{{Quan")), new Run(new Text("tity}}"))),
                Cell(new Run(new Text("{{Amo")), new Run(new Text("unt}}")))));
            body.Append(table);

            body.Append(NumberedParagraph("Сохранить утверждённую структуру документа и приложения."));
            body.Append(NumberedParagraph("Использовать актуальные персональные данные только в рамках служебной необходимости."));
            body.Append(NumberedParagraph("Контроль исполнения возложить на руководителя подразделения."));
            body.Append(new Paragraph(new Run(new Text("Подпись ответственного лица: ") { Space = SpaceProcessingModeValues.Preserve }), ContentControlInline("ManagerName", "{{ManagerName}}")));

            var section = new SectionProperties(
                new HeaderReference { Type = HeaderFooterValues.Default, Id = main.GetIdOfPart(headerPart) },
                new FooterReference { Type = HeaderFooterValues.Default, Id = main.GetIdOfPart(footerPart) },
                new PageSize { Width = 11906, Height = 16838 },
                new PageMargin { Top = 1134, Bottom = 1134, Left = 1701, Right = 1134 });
            body.Append(section);
            main.Document.Save();
        }

        return memory.ToArray();
    }

    private static Paragraph ContentControl(string tag, string alias, string text) =>
        new(new SdtRun(
            new SdtProperties(new SdtAlias { Val = alias }, new Tag { Val = tag }),
            new SdtContentRun(new Run(new Text(text)))));

    private static SdtRun ContentControlInline(string tag, string text) =>
        new(new SdtProperties(new SdtAlias { Val = tag }, new Tag { Val = tag }),
            new SdtContentRun(new Run(new Text(text))));

    private static TableCell Cell(params Run[] runs)
    {
        var paragraph = new Paragraph(new ParagraphProperties(new SpacingBetweenLines { After = "60" }));
        paragraph.Append(runs);
        return new TableCell(paragraph);
    }

    private static TableCell HeaderCell(string text) =>
        new(new TableCellProperties(new Shading { Val = ShadingPatternValues.Clear, Fill = "D9EAF7" }),
            new Paragraph(new Run(new RunProperties(new Bold()), new Text(text))));

    private static Paragraph NumberedParagraph(string text) =>
        new(new ParagraphProperties(new NumberingProperties(new NumberingLevelReference { Val = 0 }, new NumberingId { Val = 1 })),
            new Run(new Text(text)));

    private static void AddStyles(MainDocumentPart main)
    {
        var styles = main.AddNewPart<StyleDefinitionsPart>();
        styles.Styles = new Styles(
            new Style(
                new StyleName { Val = "Normal" },
                new StyleRunProperties(new RunFonts { Ascii = "Arial", HighAnsi = "Arial", EastAsia = "Arial", ComplexScript = "Arial" }, new FontSize { Val = "22" }))
            { Type = StyleValues.Paragraph, StyleId = "Normal", Default = true });
        styles.Styles.Save();
    }

    private static void AddNumbering(MainDocumentPart main)
    {
        var numberingPart = main.AddNewPart<NumberingDefinitionsPart>();
        numberingPart.Numbering = new Numbering(
            new AbstractNum(
                new Level(
                    new StartNumberingValue { Val = 1 },
                    new NumberingFormat { Val = NumberFormatValues.Decimal },
                    new LevelText { Val = "%1." },
                    new LevelJustification { Val = LevelJustificationValues.Left },
                    new ParagraphProperties(new Indentation { Left = "720", Hanging = "360" }))
                { LevelIndex = 0 })
            { AbstractNumberId = 1 },
            new NumberingInstance(new AbstractNumId { Val = 1 }) { NumberID = 1 });
        numberingPart.Numbering.Save();
    }

    private static void AddSettings(MainDocumentPart main)
    {
        var settings = main.AddNewPart<DocumentSettingsPart>();
        settings.Settings = new Settings(new Zoom { Percent = "100" }, new DefaultTabStop { Val = 708 });
        settings.Settings.Save();
    }

    private static (HeaderPart Header, FooterPart Footer) AddHeaderAndFooter(MainDocumentPart main)
    {
        var header = main.AddNewPart<HeaderPart>();
        header.Header = new Header(new Paragraph(new Run(new Text("ООО «Северная логистика» · обезличенный корпоративный шаблон"))));
        header.Header.Save();
        var footer = main.AddNewPart<FooterPart>();
        footer.Footer = new Footer(new Paragraph(new ParagraphProperties(new Justification { Val = JustificationValues.Center }), new Run(new Text("Конфиденциально · синтетический корпус HUB Assistant"))));
        footer.Footer.Save();
        return (header, footer);
    }

    private static void AddLogo(HeaderPart headerPart)
    {
        var image = headerPart.AddImagePart(ImagePartType.Png);
        using (var stream = image.GetStream())
        {
            stream.Write(Convert.FromBase64String("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="));
        }

        var id = headerPart.GetIdOfPart(image);
        var xml = $"""
            <w:drawing xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
            <wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
              <wp:extent cx="914400" cy="914400" />
              <wp:docPr id="10" name="CorporateLogo" />
              <wp:cNvGraphicFramePr />
              <a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="1" name="logo.png" /><pic:cNvPicPr /></pic:nvPicPr><pic:blipFill><a:blip r:embed="{id}" /><a:stretch><a:fillRect /></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0" /><a:ext cx="914400" cy="914400" /></a:xfrm><a:prstGeom prst="rect"><a:avLst /></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic>
            </wp:inline>
            </w:drawing>
            """;
        var drawing = new Drawing(xml);
        headerPart.Header!.PrependChild(new Paragraph(new Run(drawing)));
        headerPart.Header.Save();
    }
}
