using System.IO.Pipelines;
using System.Text;
using ClosedXML.Excel;
using Hub.AgentTools.Documents;
using Hub.AgentTools.Workspace;
using Microsoft.Extensions.DependencyInjection;
using ModelContextProtocol.Client;
using ModelContextProtocol.Protocol;
using ModelContextProtocol.Server;
using Xunit;

namespace Hub.AgentTools.Tests.Mcp;

public sealed class HubDocumentToolsMcpTests
{
    [Fact]
    public async Task McpServer_ListsAndInvokesTypedDocumentTools()
    {
        using var fixture = new TestWorkspace();
        CreateXlsx(fixture.WriteFile("input/report.xlsx", []));
        fixture.WriteFile("input/table.csv", Encoding.UTF8.GetBytes("Name,Note\r\nAlpha,\"line one\r\nline two, \"\"quoted\"\"\"\r\n"));

        var clientToServer = new Pipe();
        var serverToClient = new Pipe();
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddSingleton(new AgentWorkspace(fixture.RootPath));
        services.AddSingleton<DocumentToolService>();
        services.AddMcpServer()
            .WithStreamServerTransport(clientToServer.Reader.AsStream(), serverToClient.Writer.AsStream())
            .WithTools<HubDocumentTools>();

        await using var provider = services.BuildServiceProvider(validateScopes: true);
        var server = provider.GetRequiredService<McpServer>();
        using var cancellation = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var serverTask = server.RunAsync(cancellation.Token);

        try
        {
            await using var client = await McpClient.CreateAsync(
                new StreamClientTransport(clientToServer.Writer.AsStream(), serverToClient.Reader.AsStream()),
                cancellationToken: cancellation.Token);

            var tools = await client.ListToolsAsync(cancellationToken: cancellation.Token);
            Assert.Contains(tools, tool => tool.Name == "read_document");
            Assert.Contains(tools, tool => tool.Name == "read_pages");
            Assert.Contains(tools, tool => tool.Name == "extract_tables");
            Assert.Contains(tools, tool => tool.Name == "validate_artifact");
            Assert.Contains(tools, tool => tool.Name == "create_docx");
            Assert.Contains(tools, tool => tool.Name == "create_xlsx");

            var result = await client.CallToolAsync(
                "read_document",
                new Dictionary<string, object?> { ["path"] = "input/report.xlsx" },
                cancellationToken: cancellation.Token);

            Assert.NotEmpty(result.Content);
            Assert.NotNull(result.StructuredContent);
            Assert.True(result.StructuredContent.Value.TryGetProperty("sha256", out var sha256));
            Assert.Equal(64, sha256.GetString()!.Length);
            var text = Assert.IsType<TextContentBlock>(result.Content[0]).Text;
            Assert.Contains("Alpha", text);
            Assert.Contains("sha256", text, StringComparison.OrdinalIgnoreCase);

            var extracted = await client.CallToolAsync(
                "extract_tables",
                new Dictionary<string, object?> { ["path"] = "input/table.csv" },
                cancellationToken: cancellation.Token);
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
                cancellationToken: cancellation.Token);

            var createText = Assert.IsType<TextContentBlock>(createResult.Content[0]).Text;
            Assert.Contains("output/mcp-report.xlsx", createText);
            Assert.True(File.Exists(Path.Combine(fixture.RootPath, "output", "mcp-report.xlsx")));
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
        workbook.SaveAs(path);
    }
}
