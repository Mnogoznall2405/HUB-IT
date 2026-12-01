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
        var grantResponse = await http.PostAsync(
            backend + "/api/v1/assistant/grant",
            new StringContent("{\"binding_id\":\"u7:g4\"}", Encoding.UTF8, "application/json"));
        var grantBody = await grantResponse.Content.ReadAsStringAsync();
        Assert.True(grantResponse.StatusCode == HttpStatusCode.OK, "Grant issue failed: " + grantResponse.StatusCode + " " + grantBody);
        using var grantDocument = JsonDocument.Parse(grantBody);
        var grant = grantDocument.RootElement.GetProperty("grant").GetString()!;
        var expiresAt = grantDocument.RootElement.GetProperty("expires_at").GetString()!;

        var artifactProvider = CreateArtifactProvider();
        var artifacts = artifactProvider.ResolveAndValidate();
        Assert.True(File.Exists(artifacts.PipeShimJs), "The pinned pipe shim was not resolved.");

        var runtime = OpenCodeAssistantRuntimeFactory.Create(
            new Uri(backend),
            new OpenCodeAssistantGrantEvidence(grant, expiresAt, "auto", ["auto"]));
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
                host.TryValidateBindingEvidence(new OpenCodeUserBindingEvidence(9142, "opencode-acceptance", 7), out var binding, out var evidenceError),
                "Binding evidence was rejected: " + evidenceError);
            using var bindTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(60));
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
            Assert.Contains("2.4.2", infoBody, StringComparison.Ordinal);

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

            var prompts = new[]
            {
                "Reply with the single word: alpha",
                "Reply with the single word: beta",
                "What is 2+2? Answer with only the number.",
                "Name the capital of France in one word.",
            };
            var promptResults = new List<string>();
            var seenMessageIds = new HashSet<string>(StringComparer.Ordinal);
            var finishValues = new List<string>();
            foreach (var prompt in prompts)
            {
                var promptBody = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new { text = prompt }));
                await using var promptStream = StartValidatedRequest(host, validationOptions, workingDirectory, "POST", $"/api/session/{sessionId}/prompt", promptBody);
                Assert.Equal(200, (await promptStream.ResponseStart.WaitAsync(TimeSpan.FromSeconds(15))).Status);
                _ = await ReadResponseBody(promptStream);

                await using var waitStream = StartValidatedRequest(host, validationOptions, workingDirectory, "POST", $"/api/experimental/session/{sessionId}/wait");
                _ = await ReadResponseBody(waitStream);
                Assert.Equal(204, (await waitStream.ResponseStart.WaitAsync(TimeSpan.FromSeconds(120))).Status);

                await using var messagesStream = StartValidatedRequest(host, validationOptions, workingDirectory, "GET", $"/api/session/{sessionId}/message");
                Assert.Equal(200, (await messagesStream.ResponseStart.WaitAsync(TimeSpan.FromSeconds(10))).Status);
                var messagesJson = Encoding.UTF8.GetString(await ReadResponseBody(messagesStream));
                var assistantText = ExtractLatestAssistantText(messagesJson, out var finish, out var messageId);
                Assert.False(string.IsNullOrWhiteSpace(assistantText), "Empty assistant text for prompt: " + prompt + " messages=" + messagesJson[..Math.Min(2000, messagesJson.Length)]);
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
            evidence.AppendLine("{\"event\":\"acceptance-pass\",\"prompts\":" + prompts.Length + ",\"finishes\":\"" + string.Join(",", finishValues) + "\"}");
            await host.CloseAsync();
            Assert.Equal(OpenCodeBrokerHostState.Unbound, host.State);
        }
        finally
        {
            await File.WriteAllTextAsync(Path.Combine(evidenceDir, "acceptance-evidence.jsonl"), evidence.ToString());
        }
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

        foreach (var message in data.EnumerateArray())
        {
            if (!message.TryGetProperty("type", out var typeElement) || typeElement.GetString() != "assistant")
            {
                continue;
            }

            messageId = message.TryGetProperty("id", out var idElement) ? idElement.GetString() ?? string.Empty : string.Empty;
            if (message.TryGetProperty("finish", out var finishElement) && finishElement.ValueKind == JsonValueKind.String)
            {
                finish = finishElement.GetString() ?? string.Empty;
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

            return text.ToString();
        }

        return string.Empty;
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
