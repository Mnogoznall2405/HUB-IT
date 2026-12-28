using System.Text.Json;
using ClosedXML.Excel;
using DocumentFormat.OpenXml;
using DocumentFormat.OpenXml.Packaging;
using ModelContextProtocol.Client;
using Xunit;
using X = DocumentFormat.OpenXml.Spreadsheet;
using W = DocumentFormat.OpenXml.Wordprocessing;

namespace Hub.AgentTools.Tests.Mcp;

public sealed partial class HubDocumentToolsMcpTests
{
    [Fact]
    public async Task ExcelSearch_FindsAQuotedValueBeyondThePreviewAndReadsItsRowOnTheRightSheet()
    {
        using var fixture = new TestWorkspace();
        const string input = "input/orders.xlsx";
        var file = fixture.WriteFile(input, []);
        using (var book = new XLWorkbook())
        {
            book.AddWorksheet("Архив").Cell("B2").Value = "Заявка 00177";
            var sheet = book.AddWorksheet("Заказы");
            sheet.Cell("B2").Value = "Предыдущая заявка";
            sheet.Cell("A3").FormulaA1 = "2+2";
            sheet.Cell("CA40000").Value = "Заявка 00177";
            sheet.Cell("CB40000").Value = 1750;
            sheet.Cell("CA40001").Value = "Заявка 00178";
            book.SaveAs(file);
        }

        var original = File.ReadAllBytes(file);
        await WithClientAsync(fixture, async (client, token) =>
        {
            var args = new Dictionary<string, object?> { ["path"] = input, ["findText"] = "зАяВкА 00177" };
            Assert.True((await client.CallToolAsync("read_document", args, cancellationToken: token)).IsError);
            args["sheet"] = "заказы";
            var search = await ReadSelection(client, args, token);
            Assert.Equal("CA40000\tvalue\t\"Заявка 00177\"", search.GetProperty("text").GetString());
            Assert.Contains("formula_missing_cache", search.GetProperty("warnings").ToString());
            Assert.False(search.GetProperty("truncated").GetBoolean());

            args["cellRange"] = "CA40001:CB40001";
            var elsewhere = await ReadSelection(client, args, token);
            Assert.Empty(elsewhere.GetProperty("text").GetString()!);
            Assert.Empty(elsewhere.GetProperty("warnings").EnumerateArray());
            args["cellRange"] = "CA40000:CB40000";
            args.Remove("findText");
            var row = await ReadSelection(client, args, token);
            Assert.Contains("CB40000\tvalue\t\"1750\"", row.GetProperty("text").GetString());

            args.Remove("cellRange");
            args["findText"] = "00177";
            args["sheet"] = "Архив";
            var archive = await ReadSelection(client, args, token);
            Assert.Equal("B2\tvalue\t\"Заявка 00177\"", archive.GetProperty("text").GetString());
            args.Remove("sheet");
            Assert.True((await client.CallToolAsync("read_document", args, cancellationToken: token)).IsError);
            args["sheet"] = "Ошибочный";
            Assert.True((await client.CallToolAsync("read_document", args, cancellationToken: token)).IsError);
            Assert.Equal(original, File.ReadAllBytes(file));
        });
    }

    [Fact]
    public async Task ExcelSearch_LimitsMatchesWithoutSplittingAValueAndDoesNotSearchFormulaSource()
    {
        using var fixture = new TestWorkspace();
        const string input = "input/requests.xlsx";
        using (var book = new XLWorkbook())
        {
            var sheet = book.AddWorksheet("Реестр");
            sheet.Cell("A1").FormulaA1 = "SUM(B2:B20)";
            for (var n = 2; n < 204; n++)
                sheet.Cell(n, 2).Value = "Заявка " + n;
            book.SaveAs(fixture.WriteFile(input, []));
        }

        await WithClientAsync(fixture, async (client, token) =>
        {
            var args = new Dictionary<string, object?> { ["path"] = input, ["findText"] = "SUM" };
            var formula = await ReadSelection(client, args, token);
            Assert.Empty(formula.GetProperty("text").GetString()!);
            Assert.Contains("formula_missing_cache", formula.GetProperty("warnings").ToString());

            args["findText"] = "Заявка";
            var many = await ReadSelection(client, args, token);
            Assert.True(many.GetProperty("truncated").GetBoolean());
            Assert.Equal(200, many.GetProperty("text").GetString()!.Split('\n').Length);
            Assert.Contains("B202", many.GetProperty("warnings").ToString());
            args["maxChars"] = 100;
            var shortPage = await ReadSelection(client, args, token);
            Assert.True(shortPage.GetProperty("truncated").GetBoolean());
            var lines = shortPage.GetProperty("text").GetString()!;
            Assert.InRange(lines.Length, 1, 100);
            foreach (var line in lines.Split('\n'))
                Assert.StartsWith("Заявка ", JsonSerializer.Deserialize<string>(line.Split('\t')[2]));
            foreach (var query in new[] { " ", new string('я', 201) })
            {
                args["findText"] = query;
                Assert.True((await client.CallToolAsync("read_document", args, cancellationToken: token)).IsError);
            }
        });
    }

    [Theory]
    [InlineData("docx")]
    [InlineData("xlsx")]
    public async Task FollowUp_RequiresTheCurrentReadableFileEvenWhenNameAndTimestampAreUnchanged(string extension)
    {
        using var fixture = new TestWorkspace();
        string path = "input/record." + extension;
        byte[] Record(string text)
        {
            using var stream = new MemoryStream();
            if (extension == "docx")
            {
                using var doc = WordprocessingDocument.Create(stream, WordprocessingDocumentType.Document);
                doc.AddMainDocumentPart().Document = new W.Document(new W.Body(new W.Paragraph(new W.Run(new W.Text(text)))));
            }
            else
            {
                using var book = new XLWorkbook();
                book.AddWorksheet("Data").Cell("A1").Value = text;
                book.SaveAs(stream);
            }
            return stream.ToArray();
        }
        var file = fixture.WriteFile(path, Record("Запись A"));
        var time = File.GetLastWriteTimeUtc(file);
        await WithClientAsync(fixture, async (client, token) =>
        {
            var args = new Dictionary<string, object?> { ["path"] = path, ["findText"] = "Запись" };
            var first = await ReadSelection(client, args, token);
            Assert.Contains("Запись A", first.GetProperty("text").GetString());
            args.Remove("findText");
            args[extension == "docx" ? "paragraphRange" : "cellRange"] = extension == "docx" ? "1" : "A1";
            var context = await ReadSelection(client, args, token);
            Assert.Contains("Запись A", context.GetProperty("text").GetString());
            using (new FileStream(file, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
                Assert.True((await client.CallToolAsync("read_document", args, cancellationToken: token)).IsError);

            fixture.WriteFile(path, Record("Запись B"));
            File.SetLastWriteTimeUtc(file, time);
            var revised = await ReadSelection(client, args, token);
            Assert.NotEqual(first.GetProperty("sha256").GetString(), revised.GetProperty("sha256").GetString());
            Assert.Contains("Запись B", revised.GetProperty("text").GetString());
            Assert.DoesNotContain("Запись A", revised.GetProperty("text").GetString());
            fixture.WriteFile(path, [1, 2, 3]);
            Assert.True((await client.CallToolAsync("read_document", args, cancellationToken: token)).IsError);
            File.Move(file, file + ".moved");
            Assert.True((await client.CallToolAsync("read_document", args, cancellationToken: token)).IsError);
        });
    }

    [Fact]
    public async Task SearchReturnsAnExplicitExcerptAndDistinguishesLiteralTextFromExcelErrors()
    {
        using var fixture = new TestWorkspace();
        const string input = "input/cells.xlsx";
        using var bytes = new MemoryStream();
        using (var doc = SpreadsheetDocument.Create(bytes, SpreadsheetDocumentType.Workbook))
        {
            var part = doc.AddWorkbookPart();
            var sheet = part.AddNewPart<WorksheetPart>();
            part.Workbook = new X.Workbook(new X.Sheets(new X.Sheet { Name = "Orders", SheetId = 1U, Id = part.GetIdOfPart(sheet) }));
            var text = string.Concat(Enumerable.Repeat("💼", 160)) + "Оплата \"на счёт\"";
            sheet.Worksheet = new X.Worksheet(new X.SheetData(
                new X.Row(new X.Cell(new X.CellValue("#N/A")) { DataType = X.CellValues.String },
                    new X.Cell(new X.CellValue("#N/A")) { DataType = X.CellValues.Error },
                    new X.Cell(new X.CellFormula("NA()"), new X.CellValue("#N/A")) { DataType = X.CellValues.Error }),
                new X.Row(new X.Cell(new X.InlineString(new X.Text(text))) { DataType = X.CellValues.InlineString })));
        }

        fixture.WriteFile(input, bytes.ToArray());
        await WithClientAsync(fixture, async (client, token) =>
        {
            var args = new Dictionary<string, object?> { ["path"] = input, ["findText"] = "оплата", ["maxChars"] = 100 };
            var hit = await ReadSelection(client, args, token);
            var line = hit.GetProperty("text").GetString()!;
            Assert.StartsWith("A2\tvalue_excerpt\t", line);
            Assert.InRange(line.Length, 1, 100);
            Assert.Contains("Оплата", JsonSerializer.Deserialize<string>(line.Split('\t')[2]));
            Assert.True(hit.GetProperty("truncated").GetBoolean());
            Assert.Equal(1, hit.GetProperty("tablesCount").GetInt32());
            args["findText"] = string.Concat(Enumerable.Repeat("💼", 20));
            var position = await ReadSelection(client, args, token);
            Assert.Equal("A2\tvalue_match_only", position.GetProperty("text").GetString());
            Assert.Equal(1, position.GetProperty("tablesCount").GetInt32());
            Assert.True(position.GetProperty("truncated").GetBoolean());
            args["findText"] = "#n/a";
            args["maxChars"] = 1000;
            var statuses = await ReadSelection(client, args, token);
            var values = statuses.GetProperty("text").GetString();
            Assert.Contains("A1\tvalue\t\"#N/A\"", values);
            Assert.Contains("B1\tcell_error\t\"#N/A\"", values);
            Assert.Contains("C1\tformula_error\t\"#N/A\"", values);
            Assert.DoesNotContain("NA()", values);
            Assert.Contains("cell_errors", statuses.GetProperty("warnings").ToString());
        });
    }

    [Theory]
    [InlineData(80)]
    [InlineData(1000)]
    public async Task WordPages_ReadingTheBeginningNeverHidesTheTailOfAnOversizedDocument(int characters)
    {
        using var fixture = new TestWorkspace();
        using var bytes = new MemoryStream();
        using (var doc = WordprocessingDocument.Create(bytes, WordprocessingDocumentType.Document))
        {
            var body = new W.Body();
            for (var i = 1; i < 1500; i++)
                body.Append(new W.Paragraph(new W.Run(new W.Text(new string('я', characters)))));
            body.Append(new W.Table(new W.TableRow(new W.TableCell(new W.Paragraph(new W.Run(new W.Text("Срок оплаты")))))));
            doc.AddMainDocumentPart().Document = new W.Document(body);
        }

        fixture.WriteFile("input/act.docx", bytes.ToArray());
        await WithClientAsync(fixture, async (client, token) =>
        {
            var args = new Dictionary<string, object?> { ["path"] = "input/act.docx", ["paragraphRange"] = "1-5" };
            var first = await ReadSelection(client, args, token);
            Assert.DoesNotContain("оплаты", first.GetProperty("text").GetString());
            args["paragraphRange"] = "1500";
            var last = await ReadSelection(client, args, token);
            Assert.Equal("1500\tСрок оплаты", last.GetProperty("text").GetString());
            Assert.Equal(1, last.GetProperty("tablesCount").GetInt32());
            args.Remove("paragraphRange");
            args["findText"] = "срок";
            var found = await ReadSelection(client, args, token);
            Assert.Equal(last.GetProperty("text").GetString(), found.GetProperty("text").GetString());
        });
    }

    private static async Task<JsonElement> ReadSelection(McpClient client, Dictionary<string, object?> args, CancellationToken token)
    {
        var result = await client.CallToolAsync("read_document", args, cancellationToken: token);
        Assert.False(result.IsError == true);
        return result.StructuredContent!.Value;
    }
}
