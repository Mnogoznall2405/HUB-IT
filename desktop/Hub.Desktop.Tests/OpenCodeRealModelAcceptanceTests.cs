using System.IO.Compression;
using System.Net;
using System.Text;
using System.Text.Json;
using Hub.AgentIsolation;
using Hub.Desktop.Interop;
using Hub.Desktop.OpenCode;
using Xunit;

namespace Hub.Desktop.Tests;

/// <summary>
/// Opt-in real-model acceptance: production broker host composition (real pinned shim inside the
/// AppContainer, exact egress, grant injection) against a dev backend running the real assistant
/// gateway with HUB_ASSISTANT_MODEL_AUTO=deepseek/deepseek-v4.1-flash. Gated behind
/// HUB_RUN_OPENCODE_ACCEPTANCE=1 and never runs in the default suite.
/// </summary>
public sealed class OpenCodeRealModelAcceptanceTests
{
    private const string BridgeInstanceId = "real-model-acceptance";

    [Fact]
    public async Task RealDeepseekModelFlowsThroughDesktopBrokerPath()
    {
        if (!string.Equals(Environment.GetEnvironmentVariable("HUB_RUN_OPENCODE_ACCEPTANCE"), "1", StringComparison.Ordinal))
        {
            return;
        }

        var backend = (Environment.GetEnvironmentVariable("HUB_OPENCODE_ACCEPTANCE_BACKEND") ?? "http://127.0.0.2:18041").TrimEnd('/');
        var webResearch = string.Equals(Environment.GetEnvironmentVariable("HUB_OPENCODE_ACCEPTANCE_SCENARIO"), "web-research", StringComparison.Ordinal);
        var approvedQuery = Environment.GetEnvironmentVariable("HUB_OPENCODE_APPROVED_PUBLIC_QUERY");
        if (webResearch)
        {
            Assert.True(new Uri(backend).IsLoopback, "Paid research acceptance must use an isolated loopback Gateway.");
            Assert.False(string.IsNullOrWhiteSpace(approvedQuery), "Set the exact public search query approved for this acceptance run.");
        }
        var token = Environment.GetEnvironmentVariable("HUB_OPENCODE_ACCEPTANCE_TOKEN");
        var tokenFile = Environment.GetEnvironmentVariable("HUB_OPENCODE_ACCEPTANCE_TOKEN_FILE");
        if (string.IsNullOrWhiteSpace(token) && !string.IsNullOrWhiteSpace(tokenFile) && File.Exists(tokenFile))
        {
            token = (await File.ReadAllTextAsync(tokenFile)).Trim();
        }

        Assert.False(string.IsNullOrWhiteSpace(token), "Acceptance dev access token is missing.");
        var evidenceDir = Environment.GetEnvironmentVariable("HUB_OPENCODE_ACCEPTANCE_EVIDENCE")
            ?? Path.Combine(Path.GetTempPath(), "hub-opencode-acceptance");
        Directory.CreateDirectory(evidenceDir);

        using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(30) };
        http.DefaultRequestHeaders.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", token);
        using var bindingResponse = await http.GetAsync(backend + "/api/v1/assistant/session-binding");
        Assert.Equal(HttpStatusCode.OK, bindingResponse.StatusCode);
        using var bindingDocument = JsonDocument.Parse(await bindingResponse.Content.ReadAsByteArrayAsync());
        var bindingPayload = bindingDocument.RootElement;
        var bindingEvidence = new OpenCodeUserBindingEvidence(
            bindingPayload.GetProperty("hubUserId").GetInt64(),
            bindingPayload.GetProperty("hubUsername").GetString()!,
            bindingPayload.GetProperty("sessionGeneration").GetInt64());
        using var grantResponse = await http.PostAsync(
            backend + "/api/v1/assistant/grant",
            new StringContent(JsonSerializer.Serialize(new { binding_id = bindingPayload.GetProperty("bindingId").GetString() }),
                Encoding.UTF8, "application/json"));
        Assert.Equal(HttpStatusCode.OK, grantResponse.StatusCode);
        using var grantDocument = JsonDocument.Parse(await grantResponse.Content.ReadAsByteArrayAsync());
        var grant = grantDocument.RootElement.GetProperty("grant").GetString()!;
        var expiresAt = grantDocument.RootElement.GetProperty("expires_at").GetString()!;

        var profileResponse = await http.GetAsync(backend + "/api/v1/assistant/profile");
        var profileBody = await profileResponse.Content.ReadAsStringAsync();
        Assert.True(profileResponse.StatusCode == HttpStatusCode.OK, "Assistant profile read failed: " + profileResponse.StatusCode + " " + profileBody);
        var modelAttachments = ParseModelAttachments(profileBody);

        var artifactProvider = CreateArtifactProvider();
        var artifacts = artifactProvider.ResolveAndValidate();
        Assert.True(File.Exists(artifacts.PipeShimJs), "The pinned pipe shim was not resolved.");

        var webProfile = webResearch
            ? await OpenCodeAssistantProfileClient.GetWebProfileAsync(new Uri(backend), grant, CancellationToken.None)
            : OpenCodeAssistantWebProfile.Disabled;
        if (webResearch)
        {
            Assert.True(webProfile.Enabled && webProfile.WebsearchEnabled && webProfile.SearchConfigured,
                "The server-side authenticated search profile is not configured.");
        }
        var runtime = OpenCodeAssistantRuntimeFactory.Create(
            new Uri(backend),
            new OpenCodeAssistantGrantEvidence(grant, expiresAt, "auto", ["auto"])
            {
                ModelAttachments = modelAttachments,
            },
            webProfile);
        await using var host = new OpenCodeBrokerHost(
            artifactProvider,
            new DefaultOpenCodeBrokerSessionFactory(new OpenCodeBrokerRuntimeOptions
            {
                AssistantRuntime = runtime,
                HandshakeTimeout = TimeSpan.FromSeconds(20),
                ShutdownTimeout = TimeSpan.FromSeconds(12),
            }),
            new StructuredOpenCodeUserBindingIssuer(),
            Environment.UserName);

        var evidence = new StringBuilder();
        evidence.AppendLine("{\"event\":\"acceptance-start\",\"utc\":\"" + DateTime.UtcNow.ToString("o") + "\",\"backend\":\"" + backend + "\"}");
        try
        {
            Assert.True(
                host.TryValidateBindingEvidence(bindingEvidence, out var binding, out var evidenceError),
                "Binding evidence was rejected: " + evidenceError);
            using var bindTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(60));
            Assert.True(await OpenCodeGrantBindingVerifier.VerifyAsync(new Uri(backend), binding!, grant, bindTimeout.Token));
            var bindResult = await host.BindAsync(binding!, bindTimeout.Token);
            Assert.True(bindResult.IsSuccess, $"Bind failed: {bindResult.ErrorCode} {bindResult.ErrorMessage}");
            var workingDirectory = bindResult.WorkingDirectory!;
            evidence.AppendLine("{\"event\":\"bound\",\"workingDirectoryHash\":\"" + Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(Encoding.UTF8.GetBytes(workingDirectory)))[..16] + "\"}");

            var validationOptions = new OpenCodeApiPolicyOptions
            {
                ApprovedAgents = new HashSet<string>(StringComparer.Ordinal) { "build", "plan" },
                ApprovedModels = new HashSet<string>(StringComparer.Ordinal) { "hub/auto" },
            };

            await using var infoStream = StartValidatedRequest(host, validationOptions, workingDirectory, "GET", "/api/info");
            Assert.Equal(200, (await infoStream.ResponseStart.WaitAsync(TimeSpan.FromSeconds(10))).Status);
            var infoBody = Encoding.UTF8.GetString(await ReadResponseBody(infoStream));
            Assert.Contains("2.4.3", infoBody, StringComparison.Ordinal);

            var createBody = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new
            {
                title = "real-model-acceptance",
                model = new { providerID = "hub", id = "auto" },
            }));
            await using var createStream = StartValidatedRequest(host, validationOptions, workingDirectory, "POST", "/api/session", createBody);
            var createdBody = await ReadResponseBody(createStream);
            Assert.True((await createStream.ResponseStart).Status is 200 or 201, "Unexpected create status: " + Encoding.UTF8.GetString(createdBody));
            using var createdDocument = JsonDocument.Parse(createdBody);
            var sessionId = createdDocument.RootElement.GetProperty("data").GetProperty("id").GetString()!;
            host.RegisterCreatedSession(BridgeInstanceId, sessionId);

            var acceptanceScenario = Environment.GetEnvironmentVariable("HUB_OPENCODE_ACCEPTANCE_SCENARIO") ?? string.Empty;
            var overdueXlsxScenario = string.Equals(acceptanceScenario, "overdue-xlsx", StringComparison.Ordinal);
            var visionScenario = string.Equals(acceptanceScenario, "vision", StringComparison.Ordinal);
            var prompts = webResearch ? new[]
                {
                    $"Call websearch exactly once with this exact public query (without quotes or rewriting): {approvedQuery}\n" +
                    "Wait for approval. Then summarize the current technical documentation in two sentences and cite two links from the search results. Do not use other tools.",
                }
                : overdueXlsxScenario
                ? new[]
                {
                    "Найди мои просроченные задачи, сгруппируй их по проектам и создай Excel-отчёт. Сохрани его строго как output/overdue_tasks_report.xlsx. Обязательно используй корпоративный поиск задач, затем docs create_xlsx и validate_artifact. Не включай будущие или чужие задачи.",
                }
                : visionScenario
                    ? Array.Empty<string>()
                    : new[]
                    {
                        "Reply with the single word: alpha",
                        "Reply with the single word: beta",
                        "What is 2+2? Answer with only the number.",
                        "Name the capital of France in one word.",
                    };
            var promptResults = new List<string>();
            var seenMessageIds = new HashSet<string>(StringComparer.Ordinal);
            var finishValues = new List<string>();
            var lastMessagesJson = string.Empty;
            foreach (var prompt in prompts)
            {
                var promptBody = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new { text = prompt }));
                await using var promptStream = StartValidatedRequest(host, validationOptions, workingDirectory, "POST", $"/api/session/{sessionId}/prompt", promptBody);
                Assert.Equal(200, (await promptStream.ResponseStart.WaitAsync(TimeSpan.FromSeconds(15))).Status);
                _ = await ReadResponseBody(promptStream);

                if (webResearch)
                {
                    await ApproveExactResearchQueryAsync(host, validationOptions, workingDirectory, sessionId, approvedQuery!);
                    evidence.AppendLine("{\"event\":\"exact-approved-query-forwarded\"}");
                }

                await using var waitStream = StartValidatedRequest(host, validationOptions, workingDirectory, "POST", $"/api/experimental/session/{sessionId}/wait");
                _ = await ReadResponseBody(waitStream);
                Assert.Equal(204, (await waitStream.ResponseStart.WaitAsync(TimeSpan.FromSeconds(120))).Status);

                await using var messagesStream = StartValidatedRequest(host, validationOptions, workingDirectory, "GET", $"/api/session/{sessionId}/message");
                Assert.Equal(200, (await messagesStream.ResponseStart.WaitAsync(TimeSpan.FromSeconds(10))).Status);
                var messagesJson = Encoding.UTF8.GetString(await ReadResponseBody(messagesStream));
                lastMessagesJson = messagesJson;
                var assistantText = ExtractLatestAssistantText(messagesJson, out var finish, out var messageId);
                Assert.False(string.IsNullOrWhiteSpace(assistantText), "Empty assistant text for prompt: " + prompt + " messages=" + messagesJson[..Math.Min(2000, messagesJson.Length)]);
                if (webResearch)
                {
                    Assert.Contains("https://", assistantText, StringComparison.Ordinal);
                    Assert.True(HasSuccessfulSearch(messagesJson), "Stock websearch did not produce a successful result with sources.");
                }
                Assert.True(seenMessageIds.Add(messageId), "Duplicate assistant message id observed: " + messageId);
                finishValues.Add(finish);
                promptResults.Add(prompt + " => " + assistantText.Trim()[..Math.Min(80, assistantText.Trim().Length)]);
                evidence.AppendLine(JsonSerializer.Serialize(new
                {
                    @event = "prompt-complete",
                    prompt,
                    finish,
                    assistantPreview = assistantText.Trim()[..Math.Min(200, assistantText.Trim().Length)],
                }));
            }

            Assert.All(finishValues, value => Assert.Equal("stop", value));
            if (overdueXlsxScenario)
            {
                await File.WriteAllTextAsync(Path.Combine(evidenceDir, "opencode-messages.json"), lastMessagesJson);
                Assert.Contains("hub_office_tasks_search", lastMessagesJson, StringComparison.Ordinal);
                Assert.Contains("create_xlsx", lastMessagesJson, StringComparison.Ordinal);
                Assert.Contains("validate_artifact", lastMessagesJson, StringComparison.Ordinal);
                Assert.True(HasSuccessfulDeepXlsxValidation(lastMessagesJson), "docs_validate_artifact did not complete a successful deep XLSX validation. messages=" + lastMessagesJson);
                var xlsxEvidence = ValidateOverdueXlsxScenario(workingDirectory, evidenceDir);
                evidence.AppendLine(JsonSerializer.Serialize(new { @event = "overdue-xlsx-validated", file = xlsxEvidence }));
            }

            if (visionScenario)
            {
                Assert.True(
                    modelAttachments.TryGetValue("auto", out var autoAttachment) && autoAttachment,
                    "The live vision acceptance backend did not approve image attachments for hub/auto.");
                await RunVisionScenarioAsync(host, validationOptions, workingDirectory, evidenceDir, sessionId, evidence);
            }

            evidence.AppendLine("{\"event\":\"acceptance-pass\",\"prompts\":" + prompts.Length + ",\"finishes\":\"" + string.Join(",", finishValues) + "\",\"scenario\":\"" + (visionScenario ? "vision" : overdueXlsxScenario ? "overdue-xlsx" : "text") + "\"}");
            await host.CloseAsync();
            Assert.Equal(OpenCodeBrokerHostState.Unbound, host.State);
        }
        finally
        {
            await File.WriteAllTextAsync(Path.Combine(evidenceDir, "acceptance-evidence.jsonl"), evidence.ToString());
        }
    }

    private static async Task ApproveExactResearchQueryAsync(
        IOpenCodeBrokerHost host, OpenCodeApiPolicyOptions validation, string directory, string sessionId, string query)
    {
        var path = $"/api/session/{sessionId}/permission";
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(100));
        while (!timeout.IsCancellationRequested)
        {
            await using var list = StartValidatedRequest(host, validation, directory, "GET", path);
            Assert.Equal(200, (await list.ResponseStart.WaitAsync(timeout.Token)).Status);
            using var result = JsonDocument.Parse(await ReadResponseBody(list));
            var pending = result.RootElement.GetProperty("data").EnumerateArray()
                .Select(OpenCodeWebPermission.Read).FirstOrDefault(item => item is not null);
            if (pending is not null)
            {
                Assert.True(pending.SessionId == sessionId && pending.Action == "websearch" && pending.Target == query,
                    "DeepSeek did not request the exact approved public query; no egress approved.");
                IReadOnlyList<KeyValuePair<string, string>> headers = [new("content-type", "application/json")];
                Assert.True(OpenCodeApiPolicy.TryValidateTrustedWebReply(
                    new("POST", $"{path}/{pending.RequestId}/reply", headers, """{"decision":"once"}"""u8.ToArray()),
                    directory, out var reply, out _));
                Assert.True(host.TryStartApiRequest(BridgeInstanceId, reply! with { DisplayedWebPermission = pending },
                    timeout.Token, out var stream, out _, out _));
                await using var approved = stream!;
                Assert.Equal(204, (await approved.ResponseStart.WaitAsync(timeout.Token)).Status);
                return;
            }
            await Task.Delay(300, timeout.Token);
        }
        throw new TimeoutException("DeepSeek did not request stock websearch.");
    }

    private static bool HasSuccessfulSearch(string messagesJson)
    {
        using var document = JsonDocument.Parse(messagesJson);
        return document.RootElement.GetProperty("data").EnumerateArray()
            .Where(message => message.TryGetProperty("content", out var parts) && parts.ValueKind == JsonValueKind.Array)
            .SelectMany(message => message.GetProperty("content").EnumerateArray())
            .Any(part => part.TryGetProperty("name", out var name) && name.GetString() == "websearch"
                && part.TryGetProperty("state", out var state)
                && state.TryGetProperty("status", out var status) && status.GetString() == "completed"
                && state.GetRawText().Contains("https://", StringComparison.Ordinal));
    }

    private static IReadOnlyDictionary<string, bool> ParseModelAttachments(string profileBody)
    {
        using var document = JsonDocument.Parse(profileBody);
        var result = new Dictionary<string, bool>(StringComparer.Ordinal);
        foreach (var model in document.RootElement.GetProperty("models").EnumerateArray())
        {
            if (!model.TryGetProperty("id", out var idElement) || idElement.ValueKind != JsonValueKind.String)
            {
                continue;
            }

            var attachment = model.TryGetProperty("attachment", out var attachmentElement)
                && attachmentElement.ValueKind == JsonValueKind.True;
            result[idElement.GetString()!] = attachment;
        }

        return result;
    }

    private static async Task RunVisionScenarioAsync(
        IOpenCodeBrokerHost host,
        OpenCodeApiPolicyOptions validationOptions,
        string workingDirectory,
        string evidenceDir,
        string sessionId,
        StringBuilder evidence)
    {
        var fixture = CreateVisionFixture();
        await File.WriteAllBytesAsync(Path.Combine(evidenceDir, "vision-fixture.png"), fixture.Png);
        var imageId = Guid.NewGuid().ToString("N");
        while (imageId.Contains(fixture.Code, StringComparison.Ordinal))
        {
            imageId = Guid.NewGuid().ToString("N");
        }

        for (var offset = 0; offset < fixture.Png.Length; offset += 64 * 1024)
        {
            var length = Math.Min(64 * 1024, fixture.Png.Length - offset);
            var last = offset + length == fixture.Png.Length;
            await using var chunk = StartValidatedRequest(
                host,
                validationOptions,
                workingDirectory,
                "POST",
                $"/api/hub-documents/upload?id={imageId}&ext=png&last={(last ? 1 : 0)}",
                fixture.Png[offset..(offset + length)]);
            var expectedStatus = last ? 200 : 204;
            Assert.Equal(expectedStatus, (await chunk.ResponseStart.WaitAsync(TimeSpan.FromSeconds(15))).Status);
            var body = await ReadResponseBody(chunk);
            if (last)
            {
                using var uploadResult = JsonDocument.Parse(body);
                Assert.Equal($"input/{imageId}.png", uploadResult.RootElement.GetProperty("path").GetString());
            }
        }

        var isolatedImage = Path.Combine(workingDirectory, "input", imageId + ".png");
        Assert.Equal(fixture.Png, await File.ReadAllBytesAsync(isolatedImage));
        var imageUri = new Uri(isolatedImage).AbsoluteUri;
        var promptBody = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new
        {
            id = "msg_livevisionproof",
            text = "Inspect the attached image. Answer in English, in exactly three comma-separated fields: the six-digit code, the background color, and the large corner shape.",
            files = new[] { new { uri = imageUri, mime = "image/png", name = imageId + ".png" } },
        }));
        Assert.DoesNotContain(fixture.Code, Encoding.UTF8.GetString(promptBody), StringComparison.Ordinal);

        await using var promptStream = StartValidatedRequest(host, validationOptions, workingDirectory, "POST", "/api/session/{sessionId}/prompt".Replace("{sessionId}", sessionId), promptBody);
        Assert.Equal(200, (await promptStream.ResponseStart.WaitAsync(TimeSpan.FromSeconds(20))).Status);
        _ = await ReadResponseBody(promptStream);

        await using var waitStream = StartValidatedRequest(host, validationOptions, workingDirectory, "POST", "/api/experimental/session/{sessionId}/wait".Replace("{sessionId}", sessionId));
        _ = await ReadResponseBody(waitStream);
        Assert.Equal(204, (await waitStream.ResponseStart.WaitAsync(TimeSpan.FromSeconds(180))).Status);

        await using var messagesStream = StartValidatedRequest(host, validationOptions, workingDirectory, "GET", "/api/session/{sessionId}/message".Replace("{sessionId}", sessionId));
        Assert.Equal(200, (await messagesStream.ResponseStart.WaitAsync(TimeSpan.FromSeconds(10))).Status);
        var messagesJson = Encoding.UTF8.GetString(await ReadResponseBody(messagesStream));
        var assistantText = ExtractLatestAssistantText(messagesJson, out var finish, out _);
        Assert.Equal("stop", finish);
        Assert.False(string.IsNullOrWhiteSpace(assistantText), "The vision proof returned empty assistant text. messages=" + messagesJson[..Math.Min(3000, messagesJson.Length)]);
        Assert.Contains(fixture.Code, assistantText, StringComparison.Ordinal);
        Assert.Contains(fixture.ColorWord, assistantText, StringComparison.OrdinalIgnoreCase);
        Assert.Contains(fixture.ShapeWord, assistantText, StringComparison.OrdinalIgnoreCase);

        evidence.AppendLine(JsonSerializer.Serialize(new
        {
            @event = "vision-proof-complete",
            imageSha256 = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(fixture.Png)).ToLowerInvariant(),
            expectedCode = fixture.Code,
            expectedBackground = fixture.ColorWord,
            expectedShape = fixture.ShapeWord,
            assistantPreview = assistantText.Trim()[..Math.Min(300, assistantText.Trim().Length)],
        }));
    }

    private sealed record VisionFixture(byte[] Png, string Code, string ColorWord, string ShapeWord);

    private static VisionFixture CreateVisionFixture()
    {
        const int width = 840;
        const int height = 320;
        var random = System.Security.Cryptography.RandomNumberGenerator.GetBytes(10);
        var codeChars = new char[6];
        for (var index = 0; index < codeChars.Length; index++)
        {
            codeChars[index] = (char)('0' + random[index] % 10);
        }

        var code = new string(codeChars);
        (byte red, byte green, byte blue, string word) = (random[6] % 3) switch
        {
            0 => ((byte)18, (byte)54, (byte)128, "blue"),
            1 => ((byte)18, (byte)96, (byte)52, "green"),
            _ => ((byte)118, (byte)28, (byte)34, "red"),
        };
        var shape = (random[7] % 3) switch
        {
            0 => "circle",
            1 => "square",
            _ => "triangle",
        };
        var pixels = new byte[width * height * 3];
        FillRect(pixels, width, height, 0, 0, width, height, red, green, blue);
        DrawShape(pixels, width, height, shape, 82, 88, 118, 248, 210, 56);

        const int scale = 16;
        const int digitWidth = 5 * scale;
        const int digitHeight = 9 * scale;
        var x = 205;
        const int y = (height - digitHeight) / 2;
        foreach (var digit in code)
        {
            DrawDigit(pixels, width, height, digit, x, y, scale, 255, 255, 255);
            x += digitWidth + 24;
        }

        return new VisionFixture(EncodeRgbPng(width, height, pixels), code, word, shape);
    }

    private static void DrawDigit(byte[] pixels, int width, int height, char digit, int x, int y, int scale, byte red, byte green, byte blue)
    {
        var segments = digit switch
        {
            '0' => new[] { true, true, true, true, true, true, false },
            '1' => new[] { false, true, true, false, false, false, false },
            '2' => new[] { true, true, false, true, true, false, true },
            '3' => new[] { true, true, true, true, false, false, true },
            '4' => new[] { false, true, true, false, false, true, true },
            '5' => new[] { true, false, true, true, false, true, true },
            '6' => new[] { true, false, true, true, true, true, true },
            '7' => new[] { true, true, true, false, false, false, false },
            '8' => new[] { true, true, true, true, true, true, true },
            _ => new[] { true, true, true, true, false, true, true },
        };
        if (segments[0]) FillRect(pixels, width, height, x, y, 5 * scale, scale, red, green, blue);
        if (segments[1]) FillRect(pixels, width, height, x + 4 * scale, y, scale, 5 * scale, red, green, blue);
        if (segments[2]) FillRect(pixels, width, height, x + 4 * scale, y + 4 * scale, scale, 5 * scale, red, green, blue);
        if (segments[3]) FillRect(pixels, width, height, x, y + 8 * scale, 5 * scale, scale, red, green, blue);
        if (segments[4]) FillRect(pixels, width, height, x, y + 4 * scale, scale, 5 * scale, red, green, blue);
        if (segments[5]) FillRect(pixels, width, height, x, y, scale, 5 * scale, red, green, blue);
        if (segments[6]) FillRect(pixels, width, height, x, y + 4 * scale, 5 * scale, scale, red, green, blue);
    }

    private static void DrawShape(byte[] pixels, int width, int height, string shape, int centerX, int centerY, int size, byte red, byte green, byte blue)
    {
        var half = size / 2;
        for (var y = centerY - half; y <= centerY + half; y++)
        {
            for (var x = centerX - half; x <= centerX + half; x++)
            {
                var dx = x - centerX;
                var dy = y - centerY;
                var inside = shape switch
                {
                    "circle" => dx * dx + dy * dy <= half * half,
                    "square" => Math.Abs(dx) <= half && Math.Abs(dy) <= half,
                    _ => dy >= -half && Math.Abs(dx) <= (dy + half) * half / Math.Max(1, size),
                };
                if (inside)
                {
                    SetPixel(pixels, width, height, x, y, red, green, blue);
                }
            }
        }
    }

    private static void FillRect(byte[] pixels, int width, int height, int x, int y, int rectWidth, int rectHeight, byte red, byte green, byte blue)
    {
        for (var row = y; row < y + rectHeight; row++)
        {
            for (var column = x; column < x + rectWidth; column++)
            {
                SetPixel(pixels, width, height, column, row, red, green, blue);
            }
        }
    }

    private static void SetPixel(byte[] pixels, int width, int height, int x, int y, byte red, byte green, byte blue)
    {
        if (x < 0 || y < 0 || x >= width || y >= height)
        {
            return;
        }

        var offset = (y * width + x) * 3;
        pixels[offset] = red;
        pixels[offset + 1] = green;
        pixels[offset + 2] = blue;
    }

    private static byte[] EncodeRgbPng(int width, int height, byte[] pixels)
    {
        using var raw = new MemoryStream();
        var stride = width * 3;
        for (var y = 0; y < height; y++)
        {
            raw.WriteByte(0);
            raw.Write(pixels, y * stride, stride);
        }

        using var compressed = new MemoryStream();
        using (var zlib = new ZLibStream(compressed, CompressionLevel.SmallestSize, leaveOpen: true))
        {
            raw.Position = 0;
            raw.CopyTo(zlib);
        }

        using var png = new MemoryStream();
        png.Write([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        var ihdr = new byte[13];
        WriteBigEndian(ihdr, 0, width);
        WriteBigEndian(ihdr, 4, height);
        ihdr[8] = 8;
        ihdr[9] = 2;
        WritePngChunk(png, "IHDR"u8.ToArray(), ihdr);
        WritePngChunk(png, "IDAT"u8.ToArray(), compressed.ToArray());
        WritePngChunk(png, "IEND"u8.ToArray(), []);
        return png.ToArray();
    }

    private static void WriteBigEndian(byte[] target, int offset, int value)
    {
        target[offset] = (byte)(value >> 24);
        target[offset + 1] = (byte)(value >> 16);
        target[offset + 2] = (byte)(value >> 8);
        target[offset + 3] = (byte)value;
    }

    private static void WritePngChunk(Stream output, byte[] type, byte[] payload)
    {
        var length = new byte[4];
        WriteBigEndian(length, 0, payload.Length);
        output.Write(length);
        output.Write(type);
        output.Write(payload);
        var crcInput = new byte[type.Length + payload.Length];
        Array.Copy(type, crcInput, type.Length);
        Array.Copy(payload, 0, crcInput, type.Length, payload.Length);
        var crc = new byte[4];
        WriteBigEndian(crc, 0, unchecked((int)Crc32(crcInput)));
        output.Write(crc);
    }

    private static uint Crc32(byte[] bytes)
    {
        var crc = 0xffffffffu;
        foreach (var value in bytes)
        {
            crc ^= value;
            for (var bit = 0; bit < 8; bit++)
            {
                crc = (crc & 1) != 0 ? (crc >> 1) ^ 0xedb88320u : crc >> 1;
            }
        }

        return crc ^ 0xffffffffu;
    }

    private static string ExtractLatestAssistantText(string messagesJson, out string finish, out string messageId)
    {
        finish = string.Empty;
        messageId = string.Empty;
        using var document = JsonDocument.Parse(messagesJson);
        var root = document.RootElement;
        var data = root.ValueKind == JsonValueKind.Object && root.TryGetProperty("data", out var wrapped) ? wrapped : root;
        if (data.ValueKind != JsonValueKind.Array)
        {
            return string.Empty;
        }

        var latestText = string.Empty;
        var latestCreated = -1L;
        foreach (var message in data.EnumerateArray())
        {
            if (!message.TryGetProperty("type", out var typeElement) || typeElement.GetString() != "assistant")
            {
                continue;
            }

            var created = 0L;
            if (message.TryGetProperty("time", out var timeElement) && timeElement.TryGetProperty("created", out var createdElement))
            {
                createdElement.TryGetInt64(out created);
            }

            var text = new StringBuilder();
            if (message.TryGetProperty("content", out var content) && content.ValueKind == JsonValueKind.Array)
            {
                foreach (var part in content.EnumerateArray())
                {
                    if (part.TryGetProperty("type", out var type) && type.GetString() == "text"
                        && part.TryGetProperty("text", out var textElement))
                    {
                        text.Append(textElement.GetString());
                    }
                }
            }

            if (created < latestCreated)
            {
                continue;
            }

            latestCreated = created;
            latestText = text.ToString();
            messageId = message.TryGetProperty("id", out var idElement) ? idElement.GetString() ?? string.Empty : string.Empty;
            if (message.TryGetProperty("finish", out var finishElement) && finishElement.ValueKind == JsonValueKind.String)
            {
                finish = finishElement.GetString() ?? string.Empty;
            }
        }

        return latestText;
    }

    private static bool HasSuccessfulDeepXlsxValidation(string messagesJson)
    {
        using var document = JsonDocument.Parse(messagesJson);
        foreach (var message in document.RootElement.GetProperty("data").EnumerateArray())
        {
            if (!message.TryGetProperty("content", out var content) || content.ValueKind != JsonValueKind.Array) continue;
            foreach (var part in content.EnumerateArray())
            {
                if (!part.TryGetProperty("name", out var name) || name.GetString() != "docs_validate_artifact") continue;
                var state = part.GetProperty("state");
                if (!state.TryGetProperty("input", out var input)
                    || !input.TryGetProperty("path", out var path)
                    || path.GetString() != "output/overdue_tasks_report.xlsx") continue;
                var deepRequested = !input.TryGetProperty("deep", out var deep) || deep.ValueKind == JsonValueKind.True;
                if (!deepRequested) continue;
                foreach (var output in state.GetProperty("content").EnumerateArray())
                {
                    if (!output.TryGetProperty("text", out var text)) continue;
                    using var result = JsonDocument.Parse(text.GetString()!);
                    if (result.RootElement.GetProperty("valid").GetBoolean() && result.RootElement.GetProperty("reopenedOk").GetBoolean()) return true;
                }
            }
        }

        return false;
    }

    private static string ValidateOverdueXlsxScenario(string workingDirectory, string evidenceDir)
    {
        var projectDirectory = Path.GetFullPath(workingDirectory);
        var workspaceRoot = Directory.GetParent(projectDirectory)?.FullName
            ?? throw new InvalidOperationException("Could not derive the isolated workspace root from " + workingDirectory);
        var access = new IsolatedWorkspaceOutputAccess(workspaceRoot);
        var files = access.EnumerateFiles();
        var relative = files.FirstOrDefault(path =>
            path.Replace('\\', '/').Equals("project/output/overdue_tasks_report.xlsx", StringComparison.OrdinalIgnoreCase))
            ?? files.FirstOrDefault(path => path.EndsWith(".xlsx", StringComparison.OrdinalIgnoreCase));
        Assert.True(relative is not null, "No XLSX artifact appeared in the isolated workspace. files=" + string.Join(",", files));

        var bytes = access.ReadAllBytes(relative!, 8 * 1024 * 1024);
        Assert.True(bytes.Length > 1000, "The produced XLSX is implausibly small.");
        string xmlText;
        using (var zip = new ZipArchive(new MemoryStream(bytes), ZipArchiveMode.Read))
        {
            Assert.NotNull(zip.GetEntry("xl/workbook.xml"));
            Assert.Contains(zip.Entries, entry => entry.FullName.StartsWith("xl/worksheets/", StringComparison.Ordinal) && entry.FullName.EndsWith(".xml", StringComparison.Ordinal));
            var builder = new StringBuilder();
            foreach (var entry in zip.Entries.Where(entry => entry.FullName.EndsWith(".xml", StringComparison.OrdinalIgnoreCase)))
            {
                using var reader = new StreamReader(entry.Open(), Encoding.UTF8);
                builder.Append(reader.ReadToEnd());
                builder.Append('\n');
            }

            xmlText = builder.ToString();
        }

        foreach (var expected in new[]
        {
            "MCP-ACC Alpha project",
            "MCP-ACC Beta project",
            "Просрочено ACC-A: обновить антивирусные базы",
            "Просрочено ACC-B: подготовить отчёт по инвентаризации",
        })
        {
            Assert.Contains(expected, xmlText, StringComparison.Ordinal);
        }

        Assert.DoesNotContain("Будущая задача ACC", xmlText, StringComparison.Ordinal);
        Assert.DoesNotContain("Чужая просроченная задача ACC", xmlText, StringComparison.Ordinal);
        var evidencePath = Path.Combine(evidenceDir, "overdue_tasks_report.xlsx");
        File.WriteAllBytes(evidencePath, bytes);
        return relative!;
    }

    private static OpenCodeApiStream StartValidatedRequest(
        IOpenCodeBrokerHost host,
        OpenCodeApiPolicyOptions validationOptions,
        string workingDirectory,
        string method,
        string path,
        byte[]? body = null)
    {
        IReadOnlyList<KeyValuePair<string, string>> headers = body is null
            ? Array.Empty<KeyValuePair<string, string>>()
            : [new KeyValuePair<string, string>("content-type", "application/json")];
        Assert.True(
            OpenCodeApiPolicy.TryValidate(method, path, headers, body, workingDirectory, validationOptions, out var validated, out var rejection),
            $"Relay validation failed for {method} {path}: {rejection?.Code} {rejection?.Message}");
        using var startTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        Assert.True(
            host.TryStartApiRequest(BridgeInstanceId, validated!, startTimeout.Token, out var stream, out var errorCode, out var errorMessage),
            $"Host rejected {method} {path}: {errorCode} {errorMessage}");
        return stream!;
    }

    private static async Task<byte[]> ReadResponseBody(OpenCodeApiStream stream)
    {
        var body = new MemoryStream();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(120));
        await foreach (var chunk in stream.Body.ReadAllAsync(timeout.Token))
        {
            body.Write(chunk);
        }

        await stream.Completion.WaitAsync(TimeSpan.FromSeconds(30));
        return body.ToArray();
    }

    private static IOpenCodeRuntimeArtifactProvider CreateArtifactProvider()
    {
        var repositoryRoot = FindRepositoryRoot();
        var artifactRoot = Environment.GetEnvironmentVariable("HUB_OPENCODE_ARTIFACT_ROOT");
        if (string.IsNullOrWhiteSpace(artifactRoot))
        {
            artifactRoot = Path.Combine(repositoryRoot, "artifacts", "opencode");
        }
        else if (!Path.IsPathRooted(artifactRoot))
        {
            artifactRoot = Path.GetFullPath(Path.Combine(repositoryRoot, artifactRoot));
        }

        return OpenCodeRuntimeArtifactProvider.ForDevelopmentOrTest(
            artifactRoot,
            Path.Combine(repositoryRoot, "desktop", "opencode-shim", "artifact-manifest.json"));
    }

    private static string FindRepositoryRoot()
    {
        var directory = new DirectoryInfo(AppContext.BaseDirectory);
        while (directory is not null)
        {
            if (File.Exists(Path.Combine(directory.FullName, "desktop", "Hub.Desktop.sln")))
            {
                return directory.FullName;
            }

            directory = directory.Parent;
        }

        throw new InvalidOperationException("Could not locate the repository root for OpenCode artifact discovery.");
    }
}
