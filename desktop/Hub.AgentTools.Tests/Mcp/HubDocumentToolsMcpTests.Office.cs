using System.Text.Json;
using ClosedXML.Excel;
using DocumentFormat.OpenXml;
using DocumentFormat.OpenXml.Packaging;
using Xunit;
using X = DocumentFormat.OpenXml.Spreadsheet;
using W = DocumentFormat.OpenXml.Wordprocessing;

namespace Hub.AgentTools.Tests.Mcp;

public sealed partial class HubDocumentToolsMcpTests
{
    [Fact]
    public async Task ReadRange_DistinguishesUncalculatedFormulasAndSparseCellsOnTheRequestedSheet()
    {
        using var fixture = new TestWorkspace();
        var path = fixture.WriteFile("input/book.xlsx", []);
        using (var book = new XLWorkbook())
        {
            book.AddWorksheet("Other").Cell("CZ5002").Value = "Wrong";
            var sheet = book.AddWorksheet("Счёт");
            for (var i = 1; i <= 5001; i++)
                sheet.Cell(i, 1).Value = "Earlier";
            sheet.Cell("CY5002").Value = "Outside";
            sheet.Cell("CZ5002").Value = 1750;
            sheet.Cell("DA5002").FormulaA1 = "CZ5002*2";
            sheet.Cell("DC5002").Value = "=literal";
            sheet.Cell("CZ5004").Value = "Below";
            book.SaveAs(path);
        }

        await WithClientAsync(fixture, async (client, token) =>
        {
            var args = new Dictionary<string, object?>
            {
                ["path"] = "input/book.xlsx", ["sheet"] = "СЧЁТ", ["cellRange"] = "$cz$5002:dc5003",
            };
            var read = await client.CallToolAsync("read_document", args, cancellationToken: token);
            Assert.False(read.IsError == true);
            var result = read.StructuredContent!.Value;
            var text = result.GetProperty("text").GetString();
            Assert.Contains("CZ5002\tvalue\t\"1750\"", text);
            Assert.Contains("DA5002\tformula_no_cache", text);
            Assert.Contains("DC5002\tvalue\t\"=literal\"", text);
            Assert.DoesNotContain("DB5002", text);
            Assert.DoesNotContain("*2", text);
            foreach (var other in new[] { "Earlier", "Wrong", "Outside", "Below" })
                Assert.DoesNotContain(other, text);
            Assert.False(result.GetProperty("truncated").GetBoolean());
            Assert.Contains("formula_missing_cache", result.GetProperty("warnings").ToString());
            args["cellRange"] = "DB5002";
            var empty = await client.CallToolAsync("read_document", args, cancellationToken: token);
            Assert.Empty(empty.StructuredContent!.Value.GetProperty("text").GetString()!);
            foreach (var invalid in new[] { "A0", "XFE1", "A1048577", "C4:A1", "A1:Z5000", "Other!A1", "A1:B2,D4" })
            {
                args["cellRange"] = invalid;
                Assert.True((await client.CallToolAsync("read_document", args, cancellationToken: token)).IsError);
            }

            args.Remove("sheet");
            args["cellRange"] = "CZ5002";
            Assert.True((await client.CallToolAsync("read_document", args, cancellationToken: token)).IsError);
        });
    }

    [Fact]
    public async Task ReadWord_FindsLateClausesAndPreservesBreaksAndTableParagraphs()
    {
        using var fixture = new TestWorkspace();
        using var bytes = new MemoryStream();
        using (var doc = WordprocessingDocument.Create(bytes, WordprocessingDocumentType.Document))
        {
            var body = new W.Body(
                new W.Paragraph(new W.Run(new W.Text("Срок"), new W.TabChar(), new W.Text("май"),
                    new W.Break(), new W.Text("Отдел"), new W.CarriageReturn(), new W.Text("Сбыт"))),
                new W.SdtBlock(new W.SdtContentBlock(new W.Table(new W.TableRow(new W.TableCell(
                    new W.Paragraph(new W.Run(new W.Text("Оплата"))),
                    new W.Paragraph(new W.Run(new W.Text("по счёту")))))))),
                new W.Paragraph());
            for (var i = 0; i < 200; i++)
                body.Append(new W.Paragraph(new W.Run(new W.Text(new string('я', 120)))));
            body.Append(new W.Paragraph(new W.Run(new W.Text("Неус")), new W.Run(new W.Text("тойка 5 %"))),
                new W.Paragraph(new W.Run(new W.Text("Реквизиты"))));
            doc.AddMainDocumentPart().Document = new W.Document(body);
        }

        fixture.WriteFile("input/act.docx", bytes.ToArray());
        await WithClientAsync(fixture, async (client, token) =>
        {
            var args = new Dictionary<string, object?> { ["path"] = "input/act.docx" };
            var full = await client.CallToolAsync("read_document", args, cancellationToken: token);
            var result = full.StructuredContent!.Value;
            Assert.Contains("Срок\tмай\nОтдел\nСбыт", result.GetProperty("text").GetString());
            Assert.True(result.GetProperty("truncated").GetBoolean());
            var tables = await client.CallToolAsync("extract_tables", args, cancellationToken: token);
            var table = Assert.Single(tables.StructuredContent!.Value.GetProperty("tables").EnumerateArray());
            Assert.Equal("Оплата\nпо счёту", table.GetProperty("rows")[0][0].GetString());

            args["findText"] = "неустойка";
            var match = await client.CallToolAsync("read_document", args, cancellationToken: token);
            Assert.Equal("205\tНеустойка 5 %", match.StructuredContent!.Value.GetProperty("text").GetString());
            args.Remove("findText");
            args["paragraphRange"] = "205-206";
            var last = await client.CallToolAsync("read_document", args, cancellationToken: token);
            var tail = last.StructuredContent!.Value;
            Assert.Contains("205\tНеустойка 5 %\n206\tРеквизиты", tail.GetProperty("text").GetString());
            Assert.False(tail.GetProperty("truncated").GetBoolean());
            foreach (var invalid in new[] { "0", "207", "206-205", "1-10000", "1,-1" })
            {
                args["paragraphRange"] = invalid;
                Assert.True((await client.CallToolAsync("read_document", args, cancellationToken: token)).IsError);
            }
        });
    }

    [Fact]
    public async Task EditWorkbook_InvalidExtensionLeavesDestinationFree()
    {
        using var fixture = new TestWorkspace();
        CreateXlsx(fixture.WriteFile("input/book.xlsx", []));
        await WithClientAsync(fixture, async (client, token) =>
        {
            var args = new Dictionary<string, object?>
            {
                ["path"] = "input/book.xlsx", ["outputPath"] = "output/budget.docx",
                ["planJson"] = """[{"op":"setCell","target":{"sheetId":1,"address":"C2"},"formula":"B2*2"}]""",
            };
            var result = await client.CallToolAsync("edit_xlsx", args, cancellationToken: token);
            Assert.False(File.Exists(Path.Combine(fixture.RootPath, "output/budget.docx")));
            Assert.True(result.IsError);
        });
    }

    [Fact]
    public async Task LongNotes_ExposePreviewTruncationAndKeepTailSearchable()
    {
        using var fixture = new TestWorkspace();
        var note = new string('я', 2025) + " особое условие";
        using (var book = new XLWorkbook())
        {
            var sheet = book.AddWorksheet("Data");
            sheet.Cell("B1").Value = note;
            sheet.Cell("B2").FormulaA1 = "2+2";
            book.SaveAs(fixture.WriteFile("input/notes.xlsx", []));
        }
        using var bytes = new MemoryStream();
        using (var doc = WordprocessingDocument.Create(bytes, WordprocessingDocumentType.Document))
            doc.AddMainDocumentPart().Document = new W.Document(new W.Body(new W.Table(new W.TableRow(
                new W.TableCell(new W.Paragraph(new W.Run(new W.Text(note))))))));

        fixture.WriteFile("input/notes.docx", bytes.ToArray());
        await WithClientAsync(fixture, async (client, token) =>
        {
            foreach (var ext in new[] { "xlsx", "docx" })
            {
                var args = new Dictionary<string, object?> { ["path"] = "input/notes." + ext };
                var preview = await client.CallToolAsync("read_document", args, cancellationToken: token);
                var tables = await client.CallToolAsync("extract_tables", args, cancellationToken: token);
                Assert.True(preview.StructuredContent!.Value.GetProperty("truncated").GetBoolean());
                Assert.True(tables.StructuredContent!.Value.GetProperty("tables")[0].GetProperty("truncated").GetBoolean());
                if (ext == "xlsx")
                {
                    Assert.Contains("formula_missing_cache", tables.StructuredContent.Value.GetProperty("warnings").ToString());
                    args["cellRange"] = "B1";
                }
                else
                    args["findText"] = "условие";

                var detail = await client.CallToolAsync("read_document", args, cancellationToken: token);
                Assert.Contains("особое условие", detail.StructuredContent!.Value.GetProperty("text").GetString());
                Assert.False(detail.StructuredContent.Value.GetProperty("truncated").GetBoolean());
            }
        });
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task FillInvoice_FromExcelKeepsBoldAmountFooterAndOriginals(bool complexNumbering)
    {
        using var fixture = new TestWorkspace();
        var xlsx = fixture.WriteFile("input/book.xlsx", []);
        CreateXlsx(xlsx);
        var originalBook = File.ReadAllBytes(xlsx);
        using var bytes = new MemoryStream();
        using (var doc = WordprocessingDocument.Create(bytes, WordprocessingDocumentType.Document))
        {
            var main = doc.AddMainDocumentPart();
            var footer = main.AddNewPart<FooterPart>();
            var page = new W.Paragraph(new W.Run(new W.Text("Стр. ")));
            if (complexNumbering)
                page.Append(new W.Run(new W.FieldChar { FieldCharType = W.FieldCharValues.Begin }),
                    new W.Run(new W.FieldCode(@" PAGE \* MERGEFORMAT ")),
                    new W.Run(new W.FieldChar { FieldCharType = W.FieldCharValues.Separate }),
                    new W.Run(new W.Text("1")), new W.Run(new W.FieldChar { FieldCharType = W.FieldCharValues.End }));
            else
                page.Append(new W.SimpleField(new W.Run(new W.Text("1"))) { Instruction = " PAGE " });
            page.Append(new W.SimpleField(new W.Run(new W.Text("1"))) { Instruction = " NUMPAGES " });
            footer.Footer = new W.Footer(page);
            main.Document = new W.Document(new W.Body(new W.Paragraph(new W.Run(new W.Text("Итого ")),
                new W.BookmarkStart { Name = "Amount", Id = "1" },
                new W.Run(new W.RunProperties(new W.Bold()), new W.Text("OLD")), new W.BookmarkEnd { Id = "1" },
                new W.BookmarkStart { Name = "_GoBack", Id = "2" }, new W.BookmarkEnd { Id = "2" }),
                new W.SectionProperties(new W.FooterReference
                    { Id = main.GetIdOfPart(footer), Type = W.HeaderFooterValues.Default })));
        }

        var template = fixture.WriteFile("input/invoice.docx", bytes.ToArray());
        await WithClientAsync(fixture, async (client, token) =>
        {
            var source = await client.CallToolAsync("read_document", new Dictionary<string, object?>
                { ["path"] = "input/book.xlsx", ["sheet"] = "Data", ["cellRange"] = "B2" }, cancellationToken: token);
            var amount = JsonSerializer.Deserialize<string>(source.StructuredContent!.Value.GetProperty("text").GetString()!.Split('\t')[2]);
            var args = new Dictionary<string, object?> { ["path"] = "input/invoice.docx" };
            var slots = await client.CallToolAsync("inspect_template", args, cancellationToken: token);
            var names = slots.StructuredContent!.Value.GetProperty("discovery").GetProperty("TextBookmarks");
            Assert.Equal("Amount", Assert.Single(names.EnumerateArray()).GetString());
            args["outputPath"] = "output/invoice.docx";
            args["scalarValues"] = new[] { new { name = "Amount", value = amount } };
            var result = await client.CallToolAsync("fill_template", args, cancellationToken: token);
            Assert.Equal("artifact_ready_validated", result.StructuredContent!.Value.GetProperty("completion").GetString());
            using var output = WordprocessingDocument.Open(Path.Combine(fixture.RootPath, "output/invoice.docx"), false);
            var main = output.MainDocumentPart!;
            Assert.Equal("Итого 42", main.Document!.Body!.InnerText);
            Assert.NotNull(main.Document.Body.Descendants<W.Run>().Single(r => r.InnerText == "42").RunProperties!.Bold);
            Assert.Contains(main.Document.Body.Descendants<W.BookmarkStart>(), b => b.Name?.Value == "_GoBack");
            Assert.Contains(" PAGE ", main.FooterParts.Single().Footer!.OuterXml);
            Assert.Contains(" NUMPAGES ", main.FooterParts.Single().Footer!.OuterXml);
            Assert.Equal(bytes.ToArray(), File.ReadAllBytes(template));
            Assert.Equal(originalBook, File.ReadAllBytes(xlsx));
        });
    }

    [Fact]
    public async Task WordSearch_ReturnsTheActualMatchWithinTheBudgetAndCountsTextBoxesOnce()
    {
        using var fixture = new TestWorkspace();
        using var bytes = new MemoryStream();
        using (var doc = WordprocessingDocument.Create(bytes, WordprocessingDocumentType.Document))
        {
            var box = new DocumentFormat.OpenXml.Vml.TextBox(
                new W.TextBoxContent(new W.Paragraph(new W.Run(new W.Text("Надпись")))));
            var shape = new DocumentFormat.OpenXml.Vml.Shape(box);
            doc.AddMainDocumentPart().Document = new W.Document(new W.Body(
                new W.Paragraph(new W.Run(new W.Text("Срок"), new W.Picture(shape))),
                new W.Paragraph(new W.Run(new W.Text(new string('я', 451) + " Согласно договору, 5 дней.")))));
        }

        fixture.WriteFile("input/act.docx", bytes.ToArray());
        await WithClientAsync(fixture, async (client, token) =>
        {
            var args = new Dictionary<string, object?> { ["path"] = "input/act.docx", ["findText"] = "договору", ["maxChars"] = 100 };
            var read = await client.CallToolAsync("read_document", args, cancellationToken: token);
            var result = read.StructuredContent!.Value;
            var text = result.GetProperty("text").GetString()!;
            Assert.Contains("Согласно договору, 5 дней.", text);
            Assert.True(result.GetProperty("truncated").GetBoolean());
            Assert.InRange(text.Length, 1, 100);

            args["findText"] = "Надпись";
            var box = await client.CallToolAsync("read_document", args, cancellationToken: token);
            Assert.Equal("2\tНадпись", box.StructuredContent!.Value.GetProperty("text").GetString());
            args.Remove("findText");
            args["paragraphRange"] = "1";
            var body = await client.CallToolAsync("read_document", args, cancellationToken: token);
            Assert.Equal("1\tСрок", body.StructuredContent!.Value.GetProperty("text").GetString());
        });
    }

    [Theory]
    [InlineData("array")]
    [InlineData("dataTable")]
    [InlineData("mismatch")]
    public async Task ExcelRange_DoesNotMistakeComputedOrMisplacedValuesForUserInput(string kind)
    {
        using var fixture = new TestWorkspace();
        using var bytes = new MemoryStream();
        using (var doc = SpreadsheetDocument.Create(bytes, SpreadsheetDocumentType.Workbook))
        {
            var part = doc.AddWorkbookPart();
            var sheet = part.AddNewPart<WorksheetPart>();
            part.Workbook = new X.Workbook(new X.Sheets(new X.Sheet { Name = "Data", SheetId = 1U, Id = part.GetIdOfPart(sheet) }));
            var data = new X.SheetData();
            if (kind != "mismatch")
            {
                var formula = new X.CellFormula("B1:B3*2") { Reference = "A1:A3",
                    FormulaType = kind == "array" ? X.CellFormulaValues.Array : X.CellFormulaValues.DataTable };
                data.Append(new X.Row(new X.Cell(formula, new X.CellValue("12")) { CellReference = "A1" }) { RowIndex = 1U });
            }

            data.Append(new X.Row(new X.Cell(new X.CellValue("42")) { CellReference = "A2" })
                { RowIndex = kind == "mismatch" ? 3U : 2U });
            data.Append(new X.Row(
                new X.Cell(new X.CellValue("7")) { CellReference = "XFC1048576" },
                new X.Cell(new X.CellValue("9"))) { RowIndex = 1_048_576U });
            sheet.Worksheet = new X.Worksheet(data);
        }

        fixture.WriteFile("input/book.xlsx", bytes.ToArray());
        await WithClientAsync(fixture, async (client, token) =>
        {
            var args = new Dictionary<string, object?> { ["path"] = "input/book.xlsx", ["cellRange"] = "A2" };
            var read = await client.CallToolAsync("read_document", args, cancellationToken: token);
            if (kind == "mismatch")
            {
                Assert.True(read.IsError);
                return;
            }

            var result = read.StructuredContent!.Value;
            Assert.Equal("A2\tformula_cached\t\"42\"", result.GetProperty("text").GetString());
            Assert.Contains("formula_cached_values", result.GetProperty("warnings").ToString());
            args["cellRange"] = "A3";
            var missing = await client.CallToolAsync("read_document", args, cancellationToken: token);
            Assert.Contains("formula_missing_cache", missing.StructuredContent!.Value.GetProperty("warnings").ToString());

            args["cellRange"] = "$XFD$1048576";
            var edge = await client.CallToolAsync("read_document", args, cancellationToken: token);
            Assert.Equal("XFD1048576\tvalue\t\"9\"", edge.StructuredContent!.Value.GetProperty("text").GetString());
            foreach (var bad in new[] { "A", "A01", "AAAA1", "А1", "A+1", "A1:", "A$1$", "A1\n", "$$A$1", "XFD10485760" })
            {
                args["cellRange"] = bad;
                Assert.True((await client.CallToolAsync("read_document", args, cancellationToken: token)).IsError);
            }
        });
    }
}
