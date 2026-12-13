using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Xml.Linq;
using Hub.AgentIsolation;
using Hub.Desktop.OpenCode;
using Xunit;
using Server = Hub.Desktop.Tests.OpenCodePipeBrokerProcessTests.MockOpenAiServer;

namespace Hub.Desktop.Tests;

public sealed partial class OpenCodeAgentDownloadTests
{
    private const string UploadId = "0123456789abcdef0123456789abcdef";
    private const string TemplatePath = "input/" + UploadId + ".docx";
    private const string FilledName = "order.docx";
    private static readonly (string Name, string Header, string Value)[] Missing =
    [
        ("DepartmentName", "Подразделение", "Отдел снабжения"),
        ("ManagerName", "Руководитель", "Анна Климова"),
        ("EmployeePosition", "Должность", "Инженер"),
        ("CityName", "Город", "Москва"),
        ("DocumentDate", "Дата приказа", "03.12.2026"),
    ];

    private sealed class SplitRuntime(string runtimeRoot, string manifest, string ocrRoot) : IOpenCodeRuntimeArtifactProvider
    {
        public OpenCodeRuntimeArtifactSet ResolveAndValidate() =>
            OpenCodeRuntimeArtifactValidator.Validate(runtimeRoot, manifest, separateOcr: true)
                with { DownloadManifestPath = manifest, SeparateOcrRoot = ocrRoot };
    }

    private static async Task VerifyTemplateHandoffAsync(
        OpenCodeBrokerHost host, TemplateGateway gateway, string fixtures, string documents)
    {
        const string bridge = "desktop-template";
        var evidence = new OpenCodeUserBindingEvidence(9142, "opencode-package-test", 7);
        Assert.True(host.TryValidateBindingEvidence(evidence, out var binding, out var error), error);
        var first = await host.BindAsync(binding!).WaitAsync(TimeSpan.FromSeconds(45));
        Assert.True(first.IsSuccess, first.ErrorCode);
        var workspace = first.WorkingDirectory!;

        OpenCodeApiStream Start(string method, string path, CancellationToken token, byte[]? body = null, bool binary = false)
        {
            Assert.True(OpenCodeApiPolicy.TryValidate(method, path, body is null || binary ? [] : [new("content-type", "application/json")],
                body, workspace, new() { EnableQuestionReplies = true }, out var request, out var rejection), rejection?.Code);
            Assert.True(host.TryStartApiRequest(bridge, request!, token, out var response, out var code, out _), code);
            return response!;
        }

        async Task<byte[]> Request(string method, string path, int status, byte[]? body = null, bool binary = false)
        {
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(45));
            await using var stream = Start(method, path, timeout.Token, body, binary);
            Assert.Equal(status, (await stream.ResponseStart.WaitAsync(timeout.Token)).Status);
            using var result = new MemoryStream();
            await foreach (var chunk in stream.Body.ReadAllAsync(timeout.Token)) result.Write(chunk);
            await stream.Completion.WaitAsync(timeout.Token);
            return result.ToArray();
        }

        using var created = JsonDocument.Parse(await Request("POST", "/api/session", 200, "{}"u8.ToArray()));
        var sessionId = created.RootElement.GetProperty("data").GetProperty("id").GetString()!;
        host.RegisterCreatedSession(bridge, sessionId);
        var deadline = DateTime.UtcNow.AddSeconds(30);
        while (true)
        {
            using var catalog = JsonDocument.Parse(await Request("GET", "/api/mcp", 200));
            if (catalog.RootElement.GetProperty("data").EnumerateArray().Any(row =>
                row.GetProperty("name").GetString() == "docs"
                && row.GetProperty("status").GetProperty("status").GetString() == "connected")) break;
            Assert.True(DateTime.UtcNow < deadline, "The packaged document MCP did not connect.");
            await Task.Delay(250);
        }

        var source = await File.ReadAllBytesAsync(Path.Combine(fixtures, "template-order.docx"));
        var split = source.Length / 2;
        var upload = $"/api/hub-documents/upload?id={UploadId}&ext=docx&last=";
        await Request("POST", upload + "0", 204, source[..split], binary: true);
        using var uploaded = JsonDocument.Parse(await Request("POST", upload + "1", 200, source[split..], binary: true));
        Assert.Equal(TemplatePath, uploaded.RootElement.GetProperty("path").GetString());

        var text = "Заполни бланк приказа: " + string.Join("; ", TemplateGateway.Values.Select(p => $"{p.Key}: {p.Value}"))
            + ". Монитор, 2, 45000.";
        var prompt = JsonSerializer.SerializeToUtf8Bytes(new
        {
            id = "msg_0123456789abcdef0123456789",
            text = $"{text}\nAttached file: `{TemplatePath}`",
            metadata = new
            {
                displayText = text,
                attachments = new[] { new { name = "Приказ.docx", path = TemplatePath,
                    mime = "application/vnd.openxmlformats-officedocument.wordprocessingml.document" } },
            },
        });
        var forms = $"/api/session/{sessionId}/form";
        using (var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(45)))
        {
            JsonElement firstQuestion;
            await using (var events = Start("GET", "/api/event", timeout.Token))
            {
                Assert.Equal(200, (await events.ResponseStart.WaitAsync(timeout.Token)).Status);
                await Request("POST", $"/api/session/{sessionId}/prompt", 200, prompt);
                firstQuestion = await ReadQuestionAsync(events, timeout.Token);
            }
            // Reconnect through the stock session-scoped list, without replaying the prompt.
            foreach (var batch in Missing.Chunk(4))
            {
                JsonElement form;
                while (true)
                {
                    using var pending = JsonDocument.Parse(await Request("GET", forms, 200));
                    var list = pending.RootElement.GetProperty("data");
                    if (list.GetArrayLength() != 0)
                    {
                        form = Assert.Single(list.EnumerateArray()).Clone();
                        break;
                    }
                    await Task.Delay(150, timeout.Token);
                }
                var id = form.GetProperty("id").GetString();
                if (batch.Length == 4) Assert.Equal(firstQuestion.GetProperty("id").GetString(), id);
                Assert.Equal(sessionId, form.GetProperty("sessionID").GetString());
                var fields = form.GetProperty("fields").EnumerateArray().ToArray();
                Assert.Equal(batch.Select(f => f.Header), fields.Select(f => f.GetProperty("title").GetString()));
                Assert.False(File.Exists(Path.Combine(workspace, "output", FilledName)));
                var answer = fields.Select((f, i) => (Key: f.GetProperty("key").GetString()!, batch[i].Value))
                    .ToDictionary(pair => pair.Key, pair => pair.Value);
                await Request("POST", $"{forms}/{id}/reply", 204, JsonSerializer.SerializeToUtf8Bytes(new { answer }));
            }
            await Request("POST", $"/api/experimental/session/{sessionId}/wait", 204);
        }
        Assert.Equal(5, gateway.Turns);
        Assert.True(gateway.SawInspection);
        Assert.True(gateway.HasTemplateWorkflow, "Missing instructions or tools on the first request.");
        Assert.Equal(source, await File.ReadAllBytesAsync(Path.Combine(workspace, TemplatePath)));

        using var history = JsonDocument.Parse(await Request("GET", $"/api/session/{sessionId}/message", 200));
        var results = history.RootElement.GetProperty("data").EnumerateArray()
            .Where(row => row.GetProperty("type").GetString() == "assistant")
            .SelectMany(row => row.GetProperty("content").EnumerateArray().Select(part =>
                OpenCodeDocumentResults.ParseCompletedTool(row.GetProperty("id").GetString()!, part)))
            .OfType<OpenCodeDocumentResult>();
        var result = Assert.Single(results);
        Assert.Equal(FilledName, result.Name);
        Assert.False(Directory.Exists(Path.Combine(documents, "HUB Assistant")));
        var save = JsonSerializer.SerializeToUtf8Bytes(new { action = "save", messageId = result.MessageId, toolId = result.ToolId });
        var route = $"/api/session/{sessionId}/hub-document";
        var generated = Path.Combine(workspace, "output", FilledName);
        var original = await File.ReadAllBytesAsync(generated);
        var changed = original.ToArray();
        changed[^1] ^= 1;
        await File.WriteAllBytesAsync(generated, changed);
        await Request("POST", route, 409, save);
        Assert.Empty(Directory.GetFiles(Path.Combine(documents, "HUB Assistant")));
        await File.WriteAllBytesAsync(generated, original);
        var receipt = await Request("POST", route, 200, save);

        // A new AppContainer must restore ownership from its own SQLite, not the previous bridge.
        await host.CloseAsync();
        var reopened = await host.BindAsync(binding!).WaitAsync(TimeSpan.FromSeconds(45));
        Assert.True(reopened.IsSuccess, reopened.ErrorCode);
        Assert.Equal(workspace, reopened.WorkingDirectory);
        Assert.Equal(receipt, await Request("POST", route, 200, save));
        var copy = Assert.Single(Directory.GetFiles(Path.Combine(documents, "HUB Assistant")));
        Assert.Equal(result.Sha256, Convert.ToHexString(SHA256.HashData(await File.ReadAllBytesAsync(copy))));
        using (var archive = ZipFile.OpenRead(copy))
        using (var xml = archive.GetEntry("word/document.xml")!.Open())
        {
            var content = XDocument.Load(xml).Root!.Value;
            Assert.Contains("Мария Орлова", content, StringComparison.Ordinal);
            Assert.All(Missing, field => Assert.Contains(field.Value, content, StringComparison.Ordinal));
            Assert.Contains("Монитор", content, StringComparison.Ordinal);
            Assert.DoesNotContain("{{", content, StringComparison.Ordinal);
        }
        await File.WriteAllBytesAsync(copy, changed);
        await Request("POST", route, 409, save);
        Assert.Equal(changed, await File.ReadAllBytesAsync(copy));
        Assert.Single(Directory.GetFiles(Path.Combine(documents, "HUB Assistant")));
        Assert.Equal(5, gateway.Turns);
    }

    private static async Task<JsonElement> ReadQuestionAsync(OpenCodeApiStream events, CancellationToken token)
    {
        using var pending = new MemoryStream();
        await foreach (var chunk in events.Body.ReadAllAsync(token))
        {
            foreach (var value in chunk)
            {
                if (value != '\n')
                {
                    pending.WriteByte(value);
                    continue;
                }
                var line = Encoding.UTF8.GetString(pending.GetBuffer(), 0, (int)pending.Length);
                pending.SetLength(0);
                if (!line.StartsWith("data:", StringComparison.Ordinal)) continue;
                using var json = JsonDocument.Parse(line[5..]);
                if (json.RootElement.GetProperty("type").GetString() == "form.created")
                    return json.RootElement.GetProperty("data").GetProperty("form").Clone();
            }
        }
        throw new InvalidOperationException("The event stream closed before the question arrived.");
    }

    // No network fallback: only the model is scripted. Office work and the export
    // path must run through the same broker that the WebView2 host uses.
    private sealed class TemplateGateway
    {
        internal static readonly Dictionary<string, string> Values = new()
        {
            ["EmployeeName"] = "Мария Орлова", ["DocumentNumber"] = "QA-38", ["SubjectMatter"] = "Передача оборудования",
        };

        internal int Turns;
        internal bool SawInspection;
        internal bool HasTemplateWorkflow;

        internal Server.MockHttpResponse Respond(Server.MockHttpRequest request)
        {
            if (request.Path != "/api/v1/assistant/llm/v1/chat/completions")
                return new("application/json", "{}");
            using var json = JsonDocument.Parse(request.Body);
            var payload = json.RootElement;
            var messages = payload.GetProperty("messages").EnumerateArray().ToArray();
            var isTurn = payload.TryGetProperty("tools", out var tools) && tools.GetArrayLength() > 0
                && messages.Any(m => m.GetProperty("role").GetString() == "user"
                    && m.GetProperty("content").ToString().Contains(TemplatePath, StringComparison.Ordinal));
            var turn = isTurn ? Interlocked.Increment(ref Turns) : 0;
            if (turn == 1)
            {
                var names = tools.EnumerateArray().Select(t => t.GetProperty("function").GetProperty("name").GetString()).ToArray();
                HasTemplateWorkflow = names.Contains("question") && names.Contains("docs_inspect_template")
                    && names.Contains("docs_fill_template") && request.Body.Contains("at most four fields per call", StringComparison.Ordinal);
            }
            var lastTool = messages.LastOrDefault(m => m.GetProperty("role").GetString() == "tool");
            var output = lastTool.ValueKind == JsonValueKind.Object ? lastTool.GetProperty("content").ToString() : "";
            if (turn == 2) SawInspection = Missing.All(field => output.Contains(field.Name, StringComparison.Ordinal));

            object Tool(string name, object args) => new
            {
                tool_calls = new[] { new { index = 0, id = $"call_{turn}", type = "function",
                    function = new { name, arguments = JsonSerializer.Serialize(args) } } },
            };
            object Ask(int offset) => Tool("question", new
            {
                questions = Missing.Skip(offset).Take(4).Select(field => new
                {
                    header = field.Header, question = $"Уточните поле «{field.Header}» для приказа.",
                    options = Array.Empty<object>(), multiple = false,
                }),
            });
            object delta = turn switch
            {
                1 => Tool("docs_inspect_template", new { path = TemplatePath }),
                2 when SawInspection => Ask(0),
                3 when Missing.Take(4).All(field => output.Contains(field.Value, StringComparison.Ordinal)) => Ask(4),
                4 when output.Contains(Missing[4].Value, StringComparison.Ordinal) => Tool("docs_fill_template", new
                {
                    path = TemplatePath, outputPath = "output/" + FilledName,
                    scalarValues = Values.Select(pair => new { name = pair.Key, value = pair.Value })
                        .Concat(Missing.Select(field => new { name = field.Name, value = field.Value })),
                    repeatingTables = new[] { new { tablePath = "table#0", templateRowIndex = 1,
                        records = new[] { new { fields = new[] {
                            new { name = "Item", value = "Монитор" }, new { name = "Quantity", value = "2" },
                            new { name = "Amount", value = "45000" },
                        } } } } },
                    missingValueBehavior = "Fail", rejectUnknownValues = true,
                }),
                _ => new { content = FilledName },
            };
            string Event(object part, string? reason) => "data: " + JsonSerializer.Serialize(new
            {
                id = $"chatcmpl-template-{turn}", choices = new[] { new { index = 0, delta = part, finish_reason = reason } },
            }) + "\n\n";
            var sse = Event(delta, null) + Event(new { }, turn is >= 1 and <= 4 ? "tool_calls" : "stop") + "data: [DONE]\n\n";
            return new("text/event-stream", sse);
        }
    }
}
