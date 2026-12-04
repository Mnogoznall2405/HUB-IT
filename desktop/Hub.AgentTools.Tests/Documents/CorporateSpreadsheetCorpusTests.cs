using System.Text.Json;
using ClosedXML.Excel;
using Hub.AgentTools.Documents;
using Hub.AgentTools.Workspace;
using Xunit;

namespace Hub.AgentTools.Tests.Documents;

public sealed class CorporateSpreadsheetCorpusTests
{
    private static readonly (string Id, string Title, string Department)[] XlsxCorpus =
    [
        ("xlsx-asset-report", "Отчёт по основным средствам", "Департамент корпоративной инфраструктуры и технической поддержки"),
        ("xlsx-license-report", "Отчёт по лицензиям", "Служба информационной безопасности"),
        ("xlsx-inventory-report", "Отчёт по инвентаризации", "Сектор материального учёта"),
        ("xlsx-maintenance-report", "Отчёт по обслуживанию", "Группа эксплуатации вычислительной техники"),
    ];

    [Fact]
    public async Task XlsxCorporateReports_FillNamedValuesAndRepeatingRowsWhilePreservingFormulasAndFormatting()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);

        foreach (var spec in XlsxCorpus)
        {
            var input = $"input/{spec.Id}.xlsx";
            var output = $"output/{spec.Id}-filled.xlsx";
            var templateBytes = CreateCorporateXlsx(spec.Title);
            fixture.WriteFile(input, templateBytes);

            var inspected = await service.InspectTemplateAsync(input);
            using var discovery = JsonDocument.Parse(inspected.Discovery.GetRawText());
            var repeatingRows = Property(discovery.RootElement, "repeatingRows");
            Assert.True(repeatingRows.GetArrayLength() > 0, inspected.Discovery.GetRawText());
            var candidate = repeatingRows[0];
            var tablePath = Property(candidate, "tablePath").GetString()!;
            var rowIndex = Property(candidate, "templateRowIndex").GetInt32();

            var result = await service.FillTemplateAsync(
                input,
                output,
                scalarValues:
                [
                    new TemplateScalarValueInput("ReportPeriod", "декабрь 2026 года"),
                    new TemplateScalarValueInput("PreparedBy", "Ёлкина Анна Владимировна"),
                ],
                repeatingTables: [new TemplateRepeatingTableInput(tablePath, rowIndex,
                [
                    new TemplateRepeatingRowInput([
                        new TemplateScalarValueInput("Item", "Ноутбук «Сатурн-14»"),
                        new TemplateScalarValueInput("Quantity", "2"),
                        new TemplateScalarValueInput("Amount", "184000"),
                    ]),
                    new TemplateRepeatingRowInput([
                        new TemplateScalarValueInput("Item", "Монитор «Орбита-27»"),
                        new TemplateScalarValueInput("Quantity", "3"),
                        new TemplateScalarValueInput("Amount", "96500"),
                    ]),
                ])]);

            Assert.True(result.Committed, spec.Id + ": " + result.Report.GetRawText());
            Assert.NotNull(result.Artifact);
            Assert.True(result.Artifact!.Valid, string.Join(";", result.Artifact.Errors.Select(error => error.Description)));
            Assert.Equal(templateBytes, await File.ReadAllBytesAsync(Path.Combine(fixture.RootPath, input)));

            using var workbook = new XLWorkbook(Path.Combine(fixture.RootPath, output));
            var sheet = workbook.Worksheets.Single();
            Assert.Contains(sheet.CellsUsed().Select(cell => cell.GetString()), value => value.Contains("декабрь 2026 года", StringComparison.Ordinal));
            Assert.Contains(sheet.CellsUsed().Select(cell => cell.GetString()), value => value.Contains("Ноутбук «Сатурн-14»", StringComparison.Ordinal));
            Assert.Contains(sheet.CellsUsed().Select(cell => cell.GetString()), value => value.Contains("Монитор «Орбита-27»", StringComparison.Ordinal));
            Assert.Equal(1, sheet.CellsUsed().Count(cell => cell.GetString().Contains("Ноутбук «Сатурн-14»", StringComparison.Ordinal)));
            Assert.DoesNotContain(sheet.CellsUsed().Select(cell => cell.GetString()), value => value.Contains("{{", StringComparison.Ordinal));
            Assert.Contains(sheet.CellsUsed().Where(cell => cell.HasFormula), cell => cell.FormulaA1.Contains("SUM(C7:C8)", StringComparison.OrdinalIgnoreCase));
            Assert.True(workbook.DefinedNames.Contains("ReportPeriod"));
            Assert.True(sheet.Cell(1, 1).Style.Font.Bold);
            Assert.Equal(XLColor.FromHtml("D9EAF7"), sheet.Cell(1, 1).Style.Fill.BackgroundColor);
        }
    }

    [Fact]
    public async Task XlsxTemplateFill_RejectsMissingAndUnknownValuesWithoutWritingOutput()
    {
        using var fixture = new TestWorkspace();
        using var workspace = new AgentWorkspace(fixture.RootPath);
        var service = new DocumentToolService(workspace);
        fixture.WriteFile("input/report.xlsx", CreateCorporateXlsx("Отчёт"));

        await Assert.ThrowsAsync<DocumentToolException>(() => service.FillTemplateAsync(
            "input/report.xlsx",
            "output/missing.xlsx",
            scalarValues: [new TemplateScalarValueInput("ReportPeriod", "декабрь 2026 года")],
            repeatingTables: null));

        var inspected = await service.InspectTemplateAsync("input/report.xlsx");
        using var discovery = JsonDocument.Parse(inspected.Discovery.GetRawText());
        var candidate = Property(discovery.RootElement, "repeatingRows")[0];
        await Assert.ThrowsAsync<DocumentToolException>(() => service.FillTemplateAsync(
            "input/report.xlsx",
            "output/unknown.xlsx",
            scalarValues:
            [
                new TemplateScalarValueInput("ReportPeriod", "декабрь 2026 года"),
                new TemplateScalarValueInput("PreparedBy", "Ёлкина Анна Владимировна"),
            ],
            repeatingTables: [new TemplateRepeatingTableInput(
                Property(candidate, "tablePath").GetString()!,
                Property(candidate, "templateRowIndex").GetInt32(),
                [new TemplateRepeatingRowInput([
                    new TemplateScalarValueInput("Item", "Ноутбук"),
                    new TemplateScalarValueInput("Quantity", "1"),
                    new TemplateScalarValueInput("Amount", "10"),
                    new TemplateScalarValueInput("Unexpected", "1"),
                ])])]));

        Assert.False(File.Exists(Path.Combine(fixture.RootPath, "output", "missing.xlsx")));
        Assert.False(File.Exists(Path.Combine(fixture.RootPath, "output", "unknown.xlsx")));
    }

    private static JsonElement Property(JsonElement element, string name)
    {
        foreach (var property in element.EnumerateObject())
        {
            if (property.NameEquals(name) || property.Name.Equals(name, StringComparison.OrdinalIgnoreCase))
            {
                return property.Value;
            }
        }

        throw new InvalidOperationException("Missing JSON property " + name + " in " + element.GetRawText());
    }

    private static byte[] CreateCorporateXlsx(string title)
    {
        using var workbook = new XLWorkbook();
        var sheet = workbook.AddWorksheet("Отчёт");
        sheet.Cell(1, 1).Value = title;
        sheet.Range(1, 1, 1, 3).Merge();
        sheet.Cell(1, 1).Style.Font.Bold = true;
        sheet.Cell(1, 1).Style.Fill.BackgroundColor = XLColor.FromHtml("D9EAF7");
        sheet.Cell(1, 1).Style.Alignment.Horizontal = XLAlignmentHorizontalValues.Center;

        sheet.Cell(3, 1).Value = "Отчётный период";
        sheet.Cell(3, 2).Value = "{{ReportPeriod}}";
        workbook.DefinedNames.Add("ReportPeriod", sheet.Range("B3"));
        sheet.Cell(4, 1).Value = "Подготовил";
        sheet.Cell(4, 2).Value = "{{PreparedBy}}";
        workbook.DefinedNames.Add("PreparedBy", sheet.Range("B4"));

        sheet.Cell(6, 1).Value = "Наименование";
        sheet.Cell(6, 2).Value = "Количество";
        sheet.Cell(6, 3).Value = "Сумма";
        foreach (var cell in sheet.Range(6, 1, 6, 3).Cells())
        {
            cell.Style.Font.Bold = true;
            cell.Style.Fill.BackgroundColor = XLColor.LightGray;
            cell.Style.Border.OutsideBorder = XLBorderStyleValues.Thin;
        }

        sheet.Cell(7, 1).Value = "{{Item}}";
        sheet.Cell(7, 2).Value = "{{Quantity}}";
        sheet.Cell(7, 3).Value = "{{Amount}}";
        sheet.Cell(8, 3).FormulaA1 = "SUM(C7:C7)";
        sheet.Cell(8, 3).Style.Font.Bold = true;
        sheet.Cell(8, 3).Style.NumberFormat.Format = "#,##0.00";
        sheet.Columns(1, 3).AdjustToContents();

        using var memory = new MemoryStream();
        workbook.SaveAs(memory);
        return memory.ToArray();
    }
}

