using System.IO.Pipelines;
using System.Text;
using System.Text.Json;
using ClosedXML.Excel;
using Hub.AgentTools.Documents;
using Hub.AgentTools.Workspace;
using Microsoft.Extensions.DependencyInjection;
using ModelContextProtocol.Client;
using ModelContextProtocol.Protocol;
using ModelContextProtocol.Server;
using Xunit;

namespace Hub.AgentTools.Tests.Mcp;

public sealed partial class HubDocumentToolsMcpTests
{
    [Fact]
    public async Task ColumnCounts_DoesNotMisstateAnImplicitCommaOrAmbiguousCsv()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteFile("input/parts.csv", Encoding.UTF8.GetBytes("Код;Отдел\n01;А\n01;Б"));
        fixture.WriteFile("input/mixed.csv", Encoding.UTF8.GetBytes("Код;Цена,Курс\n01;20,55"));
        await WithClientAsync(fixture, async (client, token) =>
        {
            var args = new Dictionary<string, object?> { ["path"] = "input/parts.csv" };
            var standard = await client.CallToolAsync("extract_tables", args, cancellationToken: token);
            var plain = standard.StructuredContent!.Value.GetProperty("tables")[0];
            Assert.Equal("01;А", plain.GetProperty("rows")[1][0].GetString());
            Assert.False(plain.TryGetProperty("columnCounts", out _));

            args["csvDelimiter"] = "auto";
            var parsed = await client.CallToolAsync("extract_tables", args, cancellationToken: token);
            var counts = parsed.StructuredContent!.Value.GetProperty("tables")[0].GetProperty("columnCounts");
            Assert.Equal(1, counts[0].GetProperty("ifFirstRowIsHeader").GetProperty("distinct").GetInt32());
            Assert.Equal(2, counts[1].GetProperty("ifFirstRowIsHeader").GetProperty("distinct").GetInt32());

            args.Remove("csvDelimiter");
            args["path"] = "input/mixed.csv";
            var mixed = await client.CallToolAsync("extract_tables", args, cancellationToken: token);
            Assert.False(mixed.StructuredContent!.Value.GetProperty("tables")[0].TryGetProperty("columnCounts", out _));
            args["csvDelimiter"] = ";";
            var explicitChoice = await client.CallToolAsync("extract_tables", args, cancellationToken: token);
            Assert.Equal(2, explicitChoice.StructuredContent!.Value.GetProperty("tables")[0].GetProperty("columnCounts").GetArrayLength());
        });
    }

    [Fact]
    public async Task ColumnCounts_PreservesTextAndDistinguishesDifferentFromSeenOnce()
    {
        using var fixture = new TestWorkspace();
        const string literal = "Номер\r\n007\r\n7\r\n007\r\nAB\r\nAB\r\nab\r\n\"\"\r\n";
        fixture.WriteFile("input/badges.csv", Encoding.UTF8.GetBytes(literal));
        fixture.WriteFile("input/noheader.tsv", Encoding.UTF8.GetBytes("Z\t001\nZ\t001\nx\t002"));
        await WithClientAsync(fixture, async (client, token) =>
        {
            var args = new Dictionary<string, object?> { ["path"] = "input/badges.csv" };
            var read = await client.CallToolAsync("read_document", args, cancellationToken: token);
            var doc = read.StructuredContent!.Value;
            Assert.Equal(literal, doc.GetProperty("text").GetString());
            var stats = doc.GetProperty("columnCounts")[0];
            var coded = stats.GetProperty("ifFirstRowIsHeader");
            Assert.Equal(6, coded.GetProperty("nonEmpty").GetInt32());
            Assert.Equal(4, coded.GetProperty("distinct").GetInt32());
            Assert.Equal(2, coded.GetProperty("seenOnce").GetInt32());
            Assert.Equal(5, stats.GetProperty("allRows").GetProperty("distinct").GetInt32());

            args["path"] = "input/noheader.tsv";
            var tsv = await client.CallToolAsync("extract_tables", args, cancellationToken: token);
            var codes = tsv.StructuredContent!.Value.GetProperty("tables")[0].GetProperty("columnCounts")[1];
            Assert.Equal(2, codes.GetProperty("allRows").GetProperty("distinct").GetInt32());
            Assert.Equal(1, codes.GetProperty("allRows").GetProperty("seenOnce").GetInt32());
            Assert.Equal(2, codes.GetProperty("ifFirstRowIsHeader").GetProperty("seenOnce").GetInt32());
        });
    }

    [Fact]
    public async Task ColumnCounts_HonoursQuotesAndOmitsUncertainOrIncompleteTotals()
    {
        using var fixture = new TestWorkspace();
        const string data = "id;note;value\r\n01;\"a;\r\nb\";1,20\r\n02;\"a;\r\nb\";2,40\r\n03;\"a\";1,20";
        fixture.WriteFile("input/notes.csv", Encoding.UTF8.GetBytes(data));
        fixture.WriteFile("input/corrupt.csv", Encoding.UTF8.GetBytes("id;note\r\n01;\"broken"));
        fixture.WriteFile("input/wide.csv", Encoding.UTF8.GetBytes("code\n" + new string('A', 2001)));
        fixture.WriteFile("input/ambiguous.csv", Encoding.UTF8.GetBytes("a,b;c\r\n1,2;3"));
        await WithClientAsync(fixture, async (client, token) =>
        {
            var args = new Dictionary<string, object?> { ["path"] = "input/notes.csv" };
            var read = await client.CallToolAsync("read_document", args, cancellationToken: token);
            var counts = read.StructuredContent!.Value.GetProperty("columnCounts");
            Assert.Equal(3, counts.GetArrayLength());
            Assert.Equal(2, counts[1].GetProperty("ifFirstRowIsHeader").GetProperty("distinct").GetInt32());
            Assert.Equal(1, counts[2].GetProperty("ifFirstRowIsHeader").GetProperty("seenOnce").GetInt32());

            fixture.WriteFile("input/long.csv", Encoding.UTF8.GetBytes("a;b\n" + new string('1', 140) + ";b"));
            args["path"] = "input/long.csv";
            args["maxChars"] = 100;
            var partial = await client.CallToolAsync("read_document", args, cancellationToken: token);
            Assert.True(partial.StructuredContent!.Value.GetProperty("truncated").GetBoolean());
            Assert.False(partial.StructuredContent!.Value.TryGetProperty("columnCounts", out _));
            args.Remove("maxChars");
            args["path"] = "input/notes.csv";
            args["csvDelimiter"] = "auto";
            args["maxRows"] = 2;
            var first = await client.CallToolAsync("extract_tables", args, cancellationToken: token);
            var table = first.StructuredContent!.Value.GetProperty("tables")[0];
            Assert.True(table.GetProperty("truncated").GetBoolean());
            Assert.False(table.TryGetProperty("columnCounts", out _));

            foreach (var filename in new[] { "corrupt", "wide", "ambiguous" })
            {
                var literal = await client.CallToolAsync("read_document",
                    new Dictionary<string, object?> { ["path"] = "input/" + filename + ".csv" }, cancellationToken: token);
                Assert.False(literal.IsError == true);
                Assert.NotEmpty(literal.StructuredContent!.Value.GetProperty("text").GetString()!);
                Assert.False(literal.StructuredContent!.Value.TryGetProperty("columnCounts", out _));
            }
        });
    }

    [Fact]
    public async Task ColumnCounts_UsesExactExcelCodesAndDoesNotCountMissingFormulaCaches()
    {
        using var fixture = new TestWorkspace();
        var path = fixture.WriteFile("input/register.xlsx", []);
        using (var workbook = new XLWorkbook())
        {
            var sheet = workbook.AddWorksheet("Реестр");
            sheet.Cell("B2").Value = "Здание";
            sheet.Cell("C2").Value = "Код";
            sheet.Cell("B3").Value = "A";
            sheet.Cell("C3").Value = "010";
            sheet.Cell("B4").Value = "Б";
            sheet.Cell("B5").Value = "В";
            sheet.Cell("C5").Value = "10";
            sheet.Cell("C6").Value = "010";
            var other = workbook.AddWorksheet("Формулы");
            other.Cell("A1").Value = "Сумма";
            other.Cell("A2").FormulaA1 = "2+3";
            workbook.SaveAs(path);
        }
        await WithClientAsync(fixture, async (client, token) =>
        {
            var args = new Dictionary<string, object?> { ["path"] = "input/register.xlsx" };
            var response = await client.CallToolAsync("extract_tables", args, cancellationToken: token);
            var result = response.StructuredContent!.Value;
            var tables = result.GetProperty("tables");
            Assert.Equal("010", tables[0].GetProperty("rows")[1][1].GetString());
            var counts = tables[0].GetProperty("columnCounts")[1].GetProperty("ifFirstRowIsHeader");
            Assert.Equal(3, counts.GetProperty("nonEmpty").GetInt32());
            Assert.Equal(2, counts.GetProperty("distinct").GetInt32());
            Assert.Equal(1, counts.GetProperty("seenOnce").GetInt32());
            Assert.False(tables[1].TryGetProperty("columnCounts", out _));
            Assert.True(result.GetProperty("warnings").GetArrayLength() > 0);
        });
    }


    [Fact]
    public async Task ExtractTables_CsvDelimiterPreservesFieldsAndExistingDefaults()
    {
        using var fixture = new TestWorkspace();
        const string input = "\uFEFFКод;Сумма;Заметка;Остаток\r\n007;-12,50;\"срочно; \"\"завтра\"\"\r\nстрока\";\r\n008;2,10;=1+2;0";
        fixture.WriteFile("input/values.csv", Encoding.UTF8.GetBytes(input));
        fixture.WriteFile("input/notes.csv", Encoding.UTF8.GetBytes("message\r\nliteral;semicolon"));
        fixture.WriteFile("input/stock.tsv", Encoding.UTF8.GetBytes("a\tb\r\n1\t2"));
        fixture.WriteFile("input/wide.csv", Encoding.UTF8.GetBytes(string.Join(";", Enumerable.Range(1, 101))));
        await WithClientAsync(fixture, async (client, token) =>
        {
            var args = new Dictionary<string, object?> { ["path"] = "input/values.csv", ["csvDelimiter"] = ";" };
            var result = await client.CallToolAsync("extract_tables", args, cancellationToken: token);
            Assert.False(result.IsError == true);
            var first = result.StructuredContent!.Value.GetProperty("tables")[0];
            var rows = first.GetProperty("rows");
            Assert.False(first.GetProperty("truncated").GetBoolean());
            Assert.Equal(3, rows.GetArrayLength());
            Assert.Equal("Код", rows[0][0].GetString());
            Assert.Equal("007", rows[1][0].GetString());
            Assert.Equal("-12,50", rows[1][1].GetString());
            Assert.Equal("срочно; \"завтра\"\r\nстрока", rows[1][2].GetString());
            Assert.Equal("", rows[1][3].GetString());
            Assert.Equal("=1+2", rows[2][2].GetString());

            args["maxRows"] = 2;
            var limited = await client.CallToolAsync("extract_tables", args, cancellationToken: token);
            var page = limited.StructuredContent!.Value.GetProperty("tables")[0];
            Assert.True(page.GetProperty("truncated").GetBoolean());
            Assert.Equal(2, page.GetProperty("rows").GetArrayLength());
            args["path"] = "input/wide.csv";
            var wide = await client.CallToolAsync("extract_tables", args, cancellationToken: token);
            var table = wide.StructuredContent!.Value.GetProperty("tables")[0];
            Assert.True(table.GetProperty("truncated").GetBoolean());
            Assert.Equal(100, table.GetProperty("rows")[0].GetArrayLength());

            args["path"] = "input/notes.csv";
            foreach (var delimiter in new string?[] { null, "," })
            {
                args["csvDelimiter"] = delimiter;
                var original = await client.CallToolAsync("extract_tables", args, cancellationToken: token);
                var row = original.StructuredContent!.Value.GetProperty("tables")[0].GetProperty("rows")[1];
                Assert.Equal(1, row.GetArrayLength());
                Assert.Equal("literal;semicolon", row[0].GetString());
            }
            var tsv = await client.CallToolAsync("extract_tables",
                new Dictionary<string, object?> { ["path"] = "input/stock.tsv" }, cancellationToken: token);
            Assert.Equal("2", tsv.StructuredContent!.Value.GetProperty("tables")[0].GetProperty("rows")[1][1].GetString());
        });
    }

    [Fact]
    public async Task ExtractTables_CsvDelimiterRejectsUnknownOptionsAndBrokenQuotes()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteFile("input/list.csv", Encoding.UTF8.GetBytes("a;b\r\nx;y"));
        fixture.WriteFile("input/list.tsv", Encoding.UTF8.GetBytes("a\tb\r\nx\ty"));
        fixture.WriteFile("input/bad.csv", Encoding.UTF8.GetBytes("a;b\r\n1;\"unterminated"));
        CreateXlsx(fixture.WriteFile("input/report.xlsx", []));
        await WithClientAsync(fixture, async (client, token) =>
        {
            foreach (var (file, delimiter) in new[]
            {
                ("list.csv", ""), ("list.csv", "|"), ("list.csv", ";;"), ("list.csv", "\t"),
                ("list.csv", " ;"), ("list.tsv", ";"), ("report.xlsx", ","), ("bad.csv", ";"),
            })
            {
                var response = await client.CallToolAsync("extract_tables",
                    new Dictionary<string, object?> { ["path"] = "input/" + file, ["csvDelimiter"] = delimiter },
                    cancellationToken: token);
                Assert.True(response.IsError, file);
            }
        });
    }

    [Theory]
    [InlineData("csv", ",")]
    [InlineData("tsv", "\t")]
    public async Task ExtractTables_DroppedFinalColumnWarnsEvenWithoutFinalNewline(string extension, string delimiter)
    {
        using var fixture = new TestWorkspace();
        var wide = string.Join(delimiter, Enumerable.Range(1, 101));
        fixture.WriteFile("input/complete." + extension, Encoding.UTF8.GetBytes(string.Join(delimiter, Enumerable.Range(1, 100))));
        fixture.WriteFile("input/wide." + extension, Encoding.UTF8.GetBytes(wide));
        fixture.WriteFile("input/terminated." + extension, Encoding.UTF8.GetBytes(wide + "\r\n"));
        await WithClientAsync(fixture, async (client, token) =>
        {
            foreach (var name in new[] { "complete", "terminated", "wide" })
            {
                var response = await client.CallToolAsync("extract_tables",
                    new Dictionary<string, object?> { ["path"] = $"input/{name}.{extension}" }, cancellationToken: token);
                var table = response.StructuredContent!.Value.GetProperty("tables")[0];
                Assert.Equal(100, table.GetProperty("rows")[0].GetArrayLength());
                Assert.Equal(name != "complete", table.GetProperty("truncated").GetBoolean());
            }

            var converted = await client.CallToolAsync("convert_document", new Dictionary<string, object?>
            {
                ["path"] = "input/wide." + extension,
                ["outputPath"] = "output/export.xlsx",
                ["conversion"] = extension + "-to-xlsx",
            }, cancellationToken: token);
            Assert.False(converted.IsError == true);
            var result = converted.StructuredContent!.Value;
            Assert.True(result.GetProperty("valid").GetBoolean());
            Assert.Contains(result.GetProperty("warnings").EnumerateArray(),
                warning => warning.GetString()!.Contains("conversion_input_truncated", StringComparison.Ordinal));
        });
    }

    [Fact]
    public async Task ReadDocument_ShowsRussianCodesInModelTextAndPreservesEscaping()
    {
        using var fixture = new TestWorkspace();
        const string contents = "Корпус Ж34, Б12 <script> \"\\u0416\"";
        fixture.WriteFile("input/room.txt", Encoding.UTF8.GetBytes(contents));
        await WithClientAsync(fixture, async (client, token) =>
        {
            var result = await client.CallToolAsync("read_document",
                new Dictionary<string, object?> { ["path"] = "input/room.txt" }, cancellationToken: token);
            var wire = Assert.IsType<TextContentBlock>(Assert.Single(result.Content)).Text;
            Assert.Contains("Корпус Ж34, Б12", wire);
            Assert.DoesNotContain("<script>", wire);
            using var parsed = JsonDocument.Parse(wire);
            Assert.Equal(contents, parsed.RootElement.GetProperty("text").GetString());
            Assert.Equal(contents, result.StructuredContent!.Value.GetProperty("text").GetString());
        });
    }

    [Fact]
    public async Task McpServer_ListsAndInvokesTypedDocumentTools()
    {
        using var fixture = new TestWorkspace();
        CreateXlsx(fixture.WriteFile("input/report.xlsx", []));
        fixture.WriteFile("input/table.csv", Encoding.UTF8.GetBytes("Name,Note\r\nAlpha,\"line one\r\nline two, \"\"quoted\"\"\"\r\n"));

        await WithClientAsync(fixture, async (client, token) =>
        {
            var tools = await client.ListToolsAsync(cancellationToken: token);
            Assert.Contains(tools, tool => tool.Name == "read_document");
            Assert.Contains(tools, tool => tool.Name == "read_pages");
            Assert.Contains(tools, tool => tool.Name == "extract_tables");
            Assert.Contains(tools, tool => tool.Name == "validate_artifact");
            Assert.Contains(tools, tool => tool.Name == "create_docx");
            Assert.Contains(tools, tool => tool.Name == "create_xlsx");
            var createDocx = Assert.Single(tools, tool => tool.Name == "create_docx");
            var createXlsx = Assert.Single(tools, tool => tool.Name == "create_xlsx");
            Assert.Contains("artifact_ready_validated", createDocx.Description);
            Assert.Contains("exactly once", createDocx.Description);
            Assert.Contains("never create scratch/probe documents", createDocx.Description);
            Assert.Contains("artifact_ready_validated", createXlsx.Description);
            Assert.Contains("complete rows array in that single create call", createXlsx.Description);
            Assert.Contains("1..100 cells", createXlsx.Description);

            var result = await client.CallToolAsync(
                "read_document",
                new Dictionary<string, object?> { ["path"] = "input/report.xlsx" },
                cancellationToken: token);

            Assert.NotEmpty(result.Content);
            Assert.NotNull(result.StructuredContent);
            Assert.True(result.StructuredContent.Value.TryGetProperty("sha256", out var sha256));
            Assert.Equal(64, sha256.GetString()!.Length);
            var text = Assert.IsType<TextContentBlock>(result.Content[0]).Text;
            Assert.Contains("Alpha", text);
            Assert.Contains("sha256", text, StringComparison.OrdinalIgnoreCase);

            var selected = await client.CallToolAsync(
                "read_document",
                new Dictionary<string, object?> { ["path"] = "input/report.xlsx", ["sheet"] = "ИТОГИ" },
                cancellationToken: token);
            var sheetText = selected.StructuredContent!.Value.GetProperty("text").GetString();
            Assert.Contains("Beta", sheetText);
            Assert.DoesNotContain("Alpha", sheetText);
            Assert.False(selected.StructuredContent.Value.GetProperty("truncated").GetBoolean());

            var edits = new Dictionary<string, object?>
            {
                ["path"] = "input/report.xlsx",
                ["outputPath"] = "output/cost.xlsx",
                ["planJson"] = """[{"op":"setCell","target":{"sheetId":1,"address":"C2"},"formula":"B2*2"}]""",
                ["preview"] = true,
            };
            var preview = await client.CallToolAsync("edit_xlsx", edits, cancellationToken: token);
            Assert.False(preview.IsError == true);
            Assert.False(preview.StructuredContent!.Value.TryGetProperty("completion", out _));
            Assert.False(File.Exists(Path.Combine(fixture.RootPath, "output/cost.xlsx")));
            edits["preview"] = false;
            var edit = await client.CallToolAsync("edit_xlsx", edits, cancellationToken: token);
            Assert.Equal("artifact_ready_validated", edit.StructuredContent!.Value.GetProperty("completion").GetString());
            var calculation = edit.StructuredContent.Value.GetProperty("artifact").GetProperty("calculation");
            Assert.Equal(1, calculation.GetProperty("calculated").GetInt32());
            Assert.Equal(0, calculation.GetProperty("uncached").GetInt32());
            Assert.DoesNotContain("recalculat", edit.StructuredContent.Value.GetRawText(), StringComparison.OrdinalIgnoreCase);
            using (var output = new XLWorkbook(Path.Combine(fixture.RootPath, "output/cost.xlsx")))
            {
                Assert.Equal("B2*2", output.Worksheet("Data").Cell("C2").FormulaA1);
                Assert.Equal("Beta", output.Worksheet("Итоги").Cell("A1").GetString());
            }
            using (var original = new XLWorkbook(Path.Combine(fixture.RootPath, "input/report.xlsx")))
                Assert.True(original.Worksheet("Data").Cell("C2").IsEmpty());

            const string plan = """
                [
                  {"op":"insertSlide","slide":{"layout":"titleAndContent","title":"First","body":["Opening"]}},
                  {"op":"insertSlide","slide":{"layout":"titleAndContent","title":"Last","body":["Closing"]}}
                ]
                """;
            var deck = await client.CallToolAsync(
                "create_pptx",
                new Dictionary<string, object?> { ["path"] = "output/deck.pptx", ["planJson"] = plan },
                cancellationToken: token);
            Assert.False(deck.IsError == true);
            var slide = await client.CallToolAsync(
                "read_document",
                new Dictionary<string, object?> { ["path"] = "output/deck.pptx", ["slides"] = "2" },
                cancellationToken: token);
            var slideText = slide.StructuredContent!.Value.GetProperty("text").GetString();
            Assert.Contains("# Slide 2", slideText);
            Assert.Contains("Closing", slideText);
            Assert.DoesNotContain("Opening", slideText);
            Assert.False(slide.StructuredContent.Value.GetProperty("truncated").GetBoolean());

            var ordered = await client.CallToolAsync(
                "read_document",
                new Dictionary<string, object?> { ["path"] = "output/deck.pptx", ["slides"] = "2,1-2" },
                cancellationToken: token);
            var orderedText = ordered.StructuredContent!.Value.GetProperty("text").GetString()!;
            Assert.True(orderedText.IndexOf("Opening", StringComparison.Ordinal) < orderedText.IndexOf("Closing", StringComparison.Ordinal));
            Assert.Equal(2, orderedText.Split("# Slide ").Length - 1);

            foreach (var (path, parameter, value) in new[]
            {
                ("input/report.xlsx", "sheet", "missing"),
                ("input/report.xlsx", "slides", "1"),
                ("output/deck.pptx", "slides", "2-3"),
                ("output/deck.pptx", "slides", string.Join(",", Enumerable.Repeat("1", 21))),
                ("output/deck.pptx", "slides", ""),
                ("output/deck.pptx", "sheet", "Data"),
            })
            {
                var invalid = await client.CallToolAsync(
                    "read_document",
                    new Dictionary<string, object?> { ["path"] = path, [parameter] = value },
                    cancellationToken: token);
                Assert.True(invalid.IsError);
            }

            var extracted = await client.CallToolAsync(
                "extract_tables",
                new Dictionary<string, object?> { ["path"] = "input/table.csv" },
                cancellationToken: token);
            Assert.False(extracted.IsError == true);
            Assert.Equal("line one\r\nline two, \"quoted\"",
                extracted.StructuredContent!.Value.GetProperty("tables")[0].GetProperty("rows")[1][1].GetString());

            var createResult = await client.CallToolAsync(
                "create_xlsx",
                new Dictionary<string, object?>
                {
                    ["path"] = "output/mcp-report.xlsx",
                    ["sheetName"] = "Data",
                    ["rows"] = new[]
                    {
                        new[] { "Name", "Amount" },
                        new[] { "Beta", "7.5" },
                    },
                    ["numericColumns"] = new[] { 2 },
                },
                cancellationToken: token);

            var createText = Assert.IsType<TextContentBlock>(createResult.Content[0]).Text;
            Assert.Contains("output/mcp-report.xlsx", createText);
            Assert.True(File.Exists(Path.Combine(fixture.RootPath, "output", "mcp-report.xlsx")));

            // The OpenCode GUI derives its download card from this durable text representation.
            using var serialized = JsonDocument.Parse(createText);
            Assert.Equal("success", serialized.RootElement.GetProperty("status").GetString());
            Assert.Equal("artifact_ready_validated", serialized.RootElement.GetProperty("completion").GetString());
            Assert.Equal("file", serialized.RootElement.GetProperty("download").GetProperty("type").GetString());

            Assert.Equal("success", createResult.StructuredContent!.Value.GetProperty("status").GetString());
            Assert.Equal("artifact_ready_validated", createResult.StructuredContent!.Value.GetProperty("completion").GetString());
            var download = createResult.StructuredContent!.Value.GetProperty("download");
            Assert.Equal("file", download.GetProperty("type").GetString());
            Assert.Equal("mcp-report.xlsx", download.GetProperty("name").GetString());
            Assert.Equal("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", download.GetProperty("mime").GetString());
            Assert.Equal("https://hub-opencode.local/api/hub-documents/download?name=mcp-report.xlsx", download.GetProperty("uri").GetString());
            Assert.True(download.GetProperty("sizeBytes").GetInt64() > 0);
        });
    }

    private static async Task WithClientAsync(TestWorkspace fixture, Func<McpClient, CancellationToken, Task> action)
    {
        var clientToServer = new Pipe();
        var serverToClient = new Pipe();
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddSingleton(new AgentWorkspace(fixture.RootPath));
        services.AddSingleton<DocumentToolService>();
        services.AddMcpServer()
            .WithStreamServerTransport(clientToServer.Reader.AsStream(), serverToClient.Writer.AsStream())
            .WithTools<HubDocumentTools>(HubDocumentTools.CreateToolJsonOptions());

        await using var provider = services.BuildServiceProvider(validateScopes: true);
        var server = provider.GetRequiredService<McpServer>();
        using var cancellation = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var serverTask = server.RunAsync(cancellation.Token);

        try
        {
            await using var client = await McpClient.CreateAsync(
                new StreamClientTransport(clientToServer.Writer.AsStream(), serverToClient.Reader.AsStream()),
                cancellationToken: cancellation.Token);

            await action(client, cancellation.Token);
        }
        finally
        {
            await cancellation.CancelAsync();
            clientToServer.Writer.Complete();
            serverToClient.Writer.Complete();
            try
            {
                await serverTask;
            }
            catch (OperationCanceledException)
            {
            }
        }
    }

    private static void CreateXlsx(string path)
    {
        using var workbook = new XLWorkbook();
        var sheet = workbook.AddWorksheet("Data");
        sheet.Cell(1, 1).Value = "Name";
        sheet.Cell(1, 2).Value = "Amount";
        sheet.Cell(2, 1).Value = "Alpha";
        sheet.Cell(2, 2).Value = 42;
        workbook.AddWorksheet("Итоги").Cell(1, 1).Value = "Beta";
        workbook.SaveAs(path);
    }
}
