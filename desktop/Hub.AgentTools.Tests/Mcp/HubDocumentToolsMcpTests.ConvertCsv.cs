using System.Text;
using ClosedXML.Excel;
using ModelContextProtocol.Client;
using Xunit;

namespace Hub.AgentTools.Tests.Mcp;

public sealed partial class HubDocumentToolsMcpTests
{
    [Theory]
    [InlineData(";")]
    [InlineData("auto")]
    public async Task ConvertCsv_PreservesTextAndParsesOnlyRequestedNumbers(string delimiter)
    {
        using var fixture = new TestWorkspace();
        const string input = "\uFEFFКод;Сумма;Заметка;Остаток\r\n007;-12,50;\"срочно; \"\"завтра\"\"\nещё\";5,40\r\n008;0;=1+2;0";
        var file = fixture.WriteText("input/values.csv", input);
        await WithClientAsync(fixture, async (client, token) =>
        {
            var args = new Dictionary<string, object?>
            {
                ["path"] = "input/values.csv", ["conversion"] = "csv-to-xlsx", ["sheet"] = "Смета",
                ["outputPath"] = "output/text.xlsx", ["csvDelimiter"] = delimiter,
            };
            var first = await client.CallToolAsync("convert_document", args, cancellationToken: token);
            Assert.False(first.IsError == true);
            Assert.True(first.StructuredContent!.Value.GetProperty("reopenedOk").GetBoolean());
            using (var plain = new XLWorkbook(Path.Combine(fixture.RootPath, "output/text.xlsx")))
            {
                var sheet = plain.Worksheet("Смета");
                Assert.Equal(4, sheet.ColumnsUsed().Count());
                Assert.Equal("-12,50", sheet.Cell("B2").GetString());
                Assert.Equal(XLDataType.Text, sheet.Cell("B2").DataType);
            }

            args["outputPath"] = "output/amount.xlsx";
            args["numericColumns"] = new[] { 2 };
            args["decimalSeparator"] = ",";
            var second = await client.CallToolAsync("convert_document", args, cancellationToken: token);
            Assert.False(second.IsError == true);
            var result = second.StructuredContent!.Value;
            Assert.True(result.GetProperty("valid").GetBoolean());
            Assert.Equal("amount.xlsx", result.GetProperty("download").GetProperty("name").GetString());
            using var book = new XLWorkbook(Path.Combine(fixture.RootPath, "output/amount.xlsx"));
            var data = book.Worksheet("Смета");
            Assert.Equal("Код", data.Cell("A1").GetString());
            Assert.Equal("Сумма", data.Cell("B1").GetString());
            Assert.Equal("007", data.Cell("A2").GetString());
            Assert.Equal(XLDataType.Number, data.Cell("B2").DataType);
            Assert.Equal(-12.5, data.Cell("B2").GetDouble());
            Assert.Equal(0, data.Cell("B3").GetDouble());
            Assert.Equal("срочно; \"завтра\"\nещё", data.Cell("C2").GetString().Replace("\r\n", "\n"));
            Assert.Equal("=1+2", data.Cell("C3").GetString());
            Assert.False(data.Cell("C3").HasFormula);
            Assert.Equal("5,40", data.Cell("D2").GetString());
            Assert.Equal(Encoding.UTF8.GetBytes(input), await File.ReadAllBytesAsync(file, token));
        });
    }

    [Fact]
    public async Task ConvertCsv_AutoAndExtractAgreeOrRequireAnExplicitDelimiter()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteText("input/both.csv", "Код;Описание,тип\n007;ввод,а\n008;склад,б");
        fixture.WriteText("input/cost.csv", "Код;Цена\n007;1,20\n008;3,05");
        fixture.WriteText("input/copy.csv", "Код,Цена\n007,\"3;50\"\n008,0");
        fixture.WriteText("input/one.csv", "Код\n007\n008");
        fixture.WriteText("input/broken.csv", "Код;Имя\n007;\"текст");
        fixture.WriteText("input/mixed.csv", "Код;Имя\n007;А\n008;Б;В");
        await WithClientAsync(fixture, async (client, token) =>
        {
            foreach (var (name, width, second) in new[]
            {
                ("both", 0, ""), ("broken", 0, ""), ("mixed", 0, ""),
                ("cost", 2, "1,20"), ("copy", 2, "3;50"), ("one", 1, "007"),
            })
            {
                var args = new Dictionary<string, object?> { ["path"] = $"input/{name}.csv", ["csvDelimiter"] = "auto", ["maxRows"] = 1 };
                var preview = await client.CallToolAsync("extract_tables", args, cancellationToken: token);
                args.Remove("maxRows");
                args["conversion"] = "csv_to_xlsx";
                var output = $"output/{name}.xlsx";
                args["outputPath"] = output;
                var converted = await client.CallToolAsync("convert_document", args, cancellationToken: token);
                var actual = Path.Combine(fixture.RootPath, output);
                if (width == 0)
                {
                    Assert.True(preview.IsError, name);
                    Assert.True(converted.IsError, name);
                    Assert.False(File.Exists(actual));
                    continue;
                }

                Assert.False(preview.IsError == true);
                var table = preview.StructuredContent!.Value.GetProperty("tables")[0];
                Assert.True(table.GetProperty("truncated").GetBoolean());
                Assert.Equal(width, table.GetProperty("rows")[0].GetArrayLength());
                Assert.False(converted.IsError == true);
                using var book = new XLWorkbook(actual);
                var sheet = book.Worksheet(1);
                Assert.Equal(width, sheet.ColumnsUsed().Count());
                Assert.Equal(second, sheet.Cell(2, width).GetString());
            }
        });
    }

    [Fact]
    public async Task ConvertCsv_OmittedDelimiterAndTsvKeepExistingSemantics()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteText("input/values.csv", "Код;Тип,Сумма\n007;А,2.50");
        fixture.WriteText("input/values.tsv", "Код;Тип\tСумма\n007;А\t2.50");
        await WithClientAsync(fixture, async (client, token) =>
        {
            foreach (var kind in new[] { "default", "explicit", "tsv", "semi" })
            {
                var file = kind == "tsv" ? "tsv" : "csv";
                var output = $"output/{kind}.xlsx";
                var args = new Dictionary<string, object?>
                {
                    ["path"] = $"input/values.{file}", ["outputPath"] = output, ["conversion"] = file + "-to-xlsx",
                };
                if (kind == "explicit") args["csvDelimiter"] = ",";
                if (kind == "semi") args["csvDelimiter"] = ";";
                else args["numericColumns"] = new[] { 2 };
                var call = await client.CallToolAsync("convert_document", args, cancellationToken: token);
                Assert.False(call.IsError == true);
                using var book = new XLWorkbook(Path.Combine(fixture.RootPath, output));
                var sheet = book.Worksheet(1);
                Assert.Equal(kind == "semi" ? "007" : "007;А", sheet.Cell("A2").GetString());
                if (kind == "semi") Assert.Equal("А,2.50", sheet.Cell("B2").GetString());
                else Assert.Equal(2.5, sheet.Cell("B2").GetDouble());
            }
        });
    }

    [Fact]
    public async Task ConvertCsv_InvalidOptionsNeverCreateAFile()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteText("input/v.csv", "Код;Сумма\n007;2.50");
        fixture.WriteText("input/comma.csv", "Код;Сумма\n007;2,50");
        fixture.WriteText("input/v.tsv", "Код\tСумма\n007\t2.50");
        fixture.WriteText("input/v.txt", "Текст");
        await WithClientAsync(fixture, async (client, token) =>
        {
            var i = 0;
            foreach (var (path, option, value, numeric) in new[]
            {
                ("v.csv", "csvDelimiter", "", false), ("v.csv", "csvDelimiter", ";;", false),
                ("v.csv", "csvDelimiter", "|", false), ("v.csv", "csvDelimiter", "\t", false),
                ("v.tsv", "csvDelimiter", "auto", false), ("v.txt", "csvDelimiter", ",", false),
                ("v.csv", "decimalSeparator", ",", false), ("v.csv", "decimalSeparator", ";", true),
                ("v.csv", "decimalSeparator", ",", true), ("comma.csv", "decimalSeparator", ".", true),
                ("v.txt", "decimalSeparator", ".", true),
            })
            {
                var txt = path.EndsWith(".txt", StringComparison.Ordinal);
                var target = "output/bad" + ++i + (txt ? ".docx" : ".xlsx");
                var args = new Dictionary<string, object?>
                {
                    ["path"] = "input/" + path, ["outputPath"] = target, [option] = value,
                    ["conversion"] = txt ? "txt-to-docx" : path.EndsWith(".tsv", StringComparison.Ordinal) ? "tsv-to-xlsx" : "csv-to-xlsx",
                };
                if (numeric) args["numericColumns"] = new[] { 2 };
                if (!txt && option == "decimalSeparator") args["csvDelimiter"] = ";";
                var call = await client.CallToolAsync("convert_document", args, cancellationToken: token);
                Assert.True(call.IsError, target);
                Assert.False(File.Exists(Path.Combine(fixture.RootPath, target)));
            }
        });
    }

    [Fact]
    public async Task ConvertCsv_ExplicitSeparatorKeepsTruncationWarning()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteText("input/wide.csv", string.Join(";", Enumerable.Range(1, 101)));
        await WithClientAsync(fixture, async (client, token) =>
        {
            var converted = await client.CallToolAsync("convert_document", new Dictionary<string, object?>
            {
                ["path"] = "input/wide.csv", ["outputPath"] = "output/wide.xlsx",
                ["conversion"] = "csv-to-xlsx", ["csvDelimiter"] = ";",
            }, cancellationToken: token);
            Assert.False(converted.IsError == true);
            var result = converted.StructuredContent!.Value;
            Assert.Contains(result.GetProperty("warnings").EnumerateArray(),
                warning => warning.GetString()!.Contains("conversion_input_truncated", StringComparison.Ordinal));
            using var book = new XLWorkbook(Path.Combine(fixture.RootPath, "output/wide.xlsx"));
            Assert.Equal("100", book.Worksheet(1).Cell(1, 100).GetString());
        });
    }

    [Fact]
    public async Task ConvertCsv_QuotedDecimalsUseOnlyTheSelectedColumn()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteText("input/quoted.csv", "Код,Сумма\r\n0009,\"12,50\"\r\n0010,\"-0,05\"");
        fixture.WriteText("input/tabs.tsv", "Код\tСумма\n0009\t12,50\n0010\t-0,05");
        await WithClientAsync(fixture, async (client, token) =>
        {
            foreach (var tsv in new[] { false, true })
            {
                var target = tsv ? "output/tabs.xlsx" : "output/quoted.xlsx";
                var args = new Dictionary<string, object?>
                {
                    ["path"] = tsv ? "input/tabs.tsv" : "input/quoted.csv",
                    ["outputPath"] = target, ["conversion"] = tsv ? "tsv-to-xlsx" : "csv-to-xlsx",
                    ["decimalSeparator"] = ",", ["numericColumns"] = new[] { 2 },
                };
                if (!tsv) args["csvDelimiter"] = ",";
                var result = await client.CallToolAsync("convert_document", args, cancellationToken: token);
                Assert.False(result.IsError == true);
                using var book = new XLWorkbook(Path.Combine(fixture.RootPath, target));
                var sheet = book.Worksheet(1);
                Assert.Equal("0009", sheet.Cell("A2").GetString());
                Assert.Equal(12.5, sheet.Cell("B2").GetDouble());
                Assert.Equal(-0.05, sheet.Cell("B3").GetDouble());
            }
        });
    }

    [Theory]
    [InlineData("Код,Сумма\n007,12,50", ",", ",", 2)]
    [InlineData("Код;Сумма\n007;125", ";", ",", 3)]
    [InlineData("Код;Сумма\n007;125", ";", ",", 0)]
    [InlineData("Код;Сумма\n007;125\n008", ";", ",", 2)]
    [InlineData("Код;Сумма\n007;1234567890123456", ";", ".", 2)]
    [InlineData("Код;Сумма\n007;0,00000000000000000000000000001", ";", ",", 2)]
    [InlineData("Код;Сумма\n007;1,234,50", ";", ",", 2)]
    [InlineData("Код;Сумма\n007;=1+2", ";", ",", 2)]
    public async Task ConvertCsv_RejectsAmbiguousOrLossyNumbers(string csv, string delimiter, string decimals, int column)
    {
        using var fixture = new TestWorkspace();
        fixture.WriteText("input/test.csv", csv);
        await WithClientAsync(fixture, async (client, token) =>
        {
            var result = await client.CallToolAsync("convert_document", new Dictionary<string, object?>
            {
                ["path"] = "input/test.csv", ["outputPath"] = "output/test.xlsx", ["conversion"] = "csv-to-xlsx",
                ["numericColumns"] = column == 0 ? Array.Empty<int>() : new[] { column },
                ["csvDelimiter"] = delimiter, ["decimalSeparator"] = decimals,
            }, cancellationToken: token);
            Assert.True(result.IsError);
            Assert.False(File.Exists(Path.Combine(fixture.RootPath, "output/test.xlsx")));
        });
    }

    [Fact]
    public async Task ConvertCsv_NeverInfersFromTruncatedRowsOrCastsTruncatedAmounts()
    {
        using var fixture = new TestWorkspace();
        var wide = string.Join(";", Enumerable.Range(1, 100));
        fixture.WriteText("input/wide.csv", wide + "\n" + wide + ";101");
        fixture.WriteText("input/amount.csv", "Код;Сумма\n007;1." + new string('0', 1998) + "x");
        await WithClientAsync(fixture, async (client, token) =>
        {
            foreach (var item in new[] { "wide", "amount" })
            {
                var target = $"output/{item}.xlsx";
                var args = new Dictionary<string, object?>
                {
                    ["path"] = $"input/{item}.csv", ["outputPath"] = target, ["conversion"] = "csv-to-xlsx",
                    ["csvDelimiter"] = item == "wide" ? "auto" : ";",
                };
                if (item == "amount") args["numericColumns"] = new[] { 2 };
                var result = await client.CallToolAsync("convert_document", args, cancellationToken: token);
                Assert.True(result.IsError);
                Assert.False(File.Exists(Path.Combine(fixture.RootPath, target)));
            }
        });
    }

    [Theory]
    [InlineData("Код;Сумма, руб.\n007;12,50\n13,25")]
    [InlineData("Код,Сумма; руб.\n007,12;50\n13;25")]
    public async Task ConvertCsv_AutoRejectsCompetingHeaderWithIncompleteRecords(string data)
    {
        using var fixture = new TestWorkspace();
        fixture.WriteText("input/incomplete.csv", data);
        await WithClientAsync(fixture, async (client, token) =>
        {
            var args = new Dictionary<string, object?> { ["path"] = "input/incomplete.csv", ["csvDelimiter"] = "auto" };
            var read = await client.CallToolAsync("extract_tables", args, cancellationToken: token);
            args["conversion"] = "csv-to-xlsx";
            args["outputPath"] = "output/incomplete.xlsx";
            args["decimalSeparator"] = ",";
            args["numericColumns"] = new[] { 2 };
            var converted = await client.CallToolAsync("convert_document", args, cancellationToken: token);
            Assert.False(File.Exists(Path.Combine(fixture.RootPath, "output/incomplete.xlsx")));
            Assert.True(read.IsError);
            Assert.True(converted.IsError);
        });
    }

    [Fact]
    public async Task ConvertCsv_PreservesLiteralLeadingCharacters()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteText("input/values.csv", "Код;Примечание\n'007;=2+2\n+0123;@текст\n-001;  две границы  ");
        await WithClientAsync(fixture, async (client, token) =>
        {
            var result = await client.CallToolAsync("convert_document", new Dictionary<string, object?>
            {
                ["path"] = "input/values.csv", ["outputPath"] = "output/values.xlsx",
                ["conversion"] = "csv-to-xlsx", ["csvDelimiter"] = "auto",
            }, cancellationToken: token);
            Assert.False(result.IsError == true);
            using var book = new XLWorkbook(Path.Combine(fixture.RootPath, "output/values.xlsx"));
            var data = book.Worksheet(1);
            Assert.Equal("'007", data.Cell("A2").GetString());
            Assert.Equal("=2+2", data.Cell("B2").GetString());
            Assert.Equal("+0123", data.Cell("A3").GetString());
            Assert.Equal("@текст", data.Cell("B3").GetString());
            Assert.Equal("-001", data.Cell("A4").GetString());
            Assert.Equal("  две границы  ", data.Cell("B4").GetString());
            Assert.DoesNotContain(data.CellsUsed(), cell => cell.HasFormula);
        });
    }

    [Fact]
    public async Task ConvertCsv_PreservesSupportedNumericBoundaries()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteText("input/amount.csv", "Код;Сумма\nA;123456789012345\nB;0," + new string('0', 27) + "1");
        await WithClientAsync(fixture, async (client, token) =>
        {
            var result = await client.CallToolAsync("convert_document", new Dictionary<string, object?>
            {
                ["path"] = "input/amount.csv", ["outputPath"] = "output/amount.xlsx",
                ["conversion"] = "csv-to-xlsx", ["csvDelimiter"] = "auto",
                ["decimalSeparator"] = ",", ["numericColumns"] = new[] { 2 },
            }, cancellationToken: token);
            Assert.False(result.IsError == true);
            using var book = new XLWorkbook(Path.Combine(fixture.RootPath, "output/amount.xlsx"));
            var data = book.Worksheet(1);
            Assert.Equal(123456789012345d, data.Cell("B2").GetDouble());
            Assert.Equal(1e-28, data.Cell("B3").GetDouble());
        });
    }

    [Fact]
    public async Task CreateXlsx_LiteralRowsKeepApostrophes()
    {
        using var fixture = new TestWorkspace();
        await WithClientAsync(fixture, async (client, token) =>
        {
            var result = await client.CallToolAsync("create_xlsx", new Dictionary<string, object?>
            {
                ["path"] = "output/ids.xlsx", ["rows"] = new[] { new[] { "Код" }, new[] { "'007" }, new[] { "''008" } },
            }, cancellationToken: token);
            Assert.False(result.IsError == true);
            using var book = new XLWorkbook(Path.Combine(fixture.RootPath, "output/ids.xlsx"));
            Assert.Equal("'007", book.Worksheet(1).Cell("A2").GetString());
            Assert.Equal("''008", book.Worksheet(1).Cell("A3").GetString());
        });
    }
}
