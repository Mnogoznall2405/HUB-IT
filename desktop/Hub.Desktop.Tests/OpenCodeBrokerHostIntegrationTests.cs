using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Text.Json;
using Hub.AgentIsolation;
using Hub.Desktop.Downloads;
using Hub.Desktop.Interop;
using Hub.Desktop.OpenCode;
using Xunit;

namespace Hub.Desktop.Tests;

[Collection("OpenCodeRealShim")]
public sealed class OpenCodeBrokerHostIntegrationTests
{
    private const string BridgeInstanceId = "host-integration-test";

    [Fact]
    public async Task ProductionHostCompositionRunsPinnedRuntimeCoreFlowAndCleansUp()
    {
        if (!string.Equals(Environment.GetEnvironmentVariable("HUB_RUN_OPENCODE_SHIM_TESTS"), "1", StringComparison.Ordinal))
        {
            return;
        }

        var artifactProvider = CreateArtifactProvider();
        var artifacts = artifactProvider.ResolveAndValidate();
        Assert.True(File.Exists(artifacts.BunExe), "The pinned runtime executable was not resolved.");
        Assert.True(File.Exists(artifacts.PipeShimJs), "The pinned pipe shim was not resolved.");

        using var llm = new MockOpenAiServer();
        var runtime = OpenCodeAssistantRuntimeFactory.Create(
            new Uri($"http://127.0.0.1:{llm.Port}"),
            new OpenCodeAssistantGrantEvidence(
                "hubag1.claims.signature",
                "2099-01-01T00:00:00Z",
                "auto",
                ["auto"])
            {
                ModelAttachments = new Dictionary<string, bool> { ["auto"] = true },
            });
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

        Assert.True(
            host.TryValidateBindingEvidence(
                new OpenCodeUserBindingEvidence(9142, "opencode-host-test", 7),
                out var binding,
                out var evidenceError),
            "Binding evidence was rejected: " + evidenceError);
        using var bindTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(60));
        var bindResult = await host.BindAsync(binding!, bindTimeout.Token);
        Assert.True(bindResult.IsSuccess, $"Bind failed: {bindResult.ErrorCode} {bindResult.ErrorMessage}");
        Assert.Equal(OpenCodeBrokerHostState.Running, host.State);
        Assert.Equal(binding, host.Binding);
        var workingDirectory = bindResult.WorkingDirectory;
        Assert.False(string.IsNullOrWhiteSpace(workingDirectory));
        Assert.Equal(workingDirectory, host.WorkingDirectory);
        Assert.True(Path.IsPathFullyQualified(workingDirectory!));
        Assert.Equal("project", Path.GetFileName(workingDirectory));
        Assert.True(Directory.Exists(workingDirectory), "The isolated working directory does not exist while the host is running.");
        var profileDirectory = Path.GetFullPath(Path.Combine(workingDirectory!, "..", ".."));

        var validationOptions = new OpenCodeApiPolicyOptions
        {
            ApprovedAgents = new HashSet<string>(StringComparer.Ordinal) { "build", "plan" },
            ApprovedModels = new HashSet<string>(StringComparer.Ordinal) { "hub/auto" },
        };

        await using var infoStream = StartValidatedRequest(host, validationOptions, workingDirectory!, "GET", "/api/info");
        var infoMetadata = await infoStream.ResponseStart.WaitAsync(TimeSpan.FromSeconds(10));
        var infoBody = await ReadResponseBody(infoStream);
        Assert.Equal(200, infoMetadata.Status);
        Assert.Contains("2.4.5", Encoding.UTF8.GetString(infoBody), StringComparison.Ordinal);

        var uploadId = Guid.NewGuid().ToString("N");
        using var fixture = new MemoryStream();
        using (var zip = new System.IO.Compression.ZipArchive(fixture, System.IO.Compression.ZipArchiveMode.Create, leaveOpen: true))
        using (var item = zip.CreateEntry("word/document.xml").Open())
        {
            item.Write("<document>synthetic fixture</document>"u8);
        }
        var fixtureBytes = fixture.ToArray();
        var uploadRoute = $"/api/hub-documents/upload?id={uploadId}&ext=docx&last=";
        await using var chunk = StartValidatedRequest(host, validationOptions, workingDirectory!, "POST", uploadRoute + "0", fixtureBytes[..16]);
        Assert.Equal(204, (await chunk.ResponseStart.WaitAsync(TimeSpan.FromSeconds(10))).Status);
        await using var upload = StartValidatedRequest(host, validationOptions, workingDirectory!, "POST", uploadRoute + "1", fixtureBytes[16..]);
        using var uploadResult = JsonDocument.Parse(await ReadResponseBody(upload));
        var relativePath = uploadResult.RootElement.GetProperty("path").GetString();
        Assert.Equal($"input/{uploadId}.docx", relativePath);
        Assert.Equal(fixtureBytes, await File.ReadAllBytesAsync(Path.Combine(workingDirectory!, relativePath!)));

        foreach (var (extension, bytes) in new[]
        {
            ("pdf", "%PDF-1.4\n%QA-PDF\n%%EOF\n"u8.ToArray()),
            ("txt", "synthetic text upload"u8.ToArray()),
            ("yaml", "marker: synthetic-yaml\n"u8.ToArray()),
        })
        {
            var id = Guid.NewGuid().ToString("N");
            await using var stream = StartValidatedRequest(
                host,
                validationOptions,
                workingDirectory!,
                "POST",
                $"/api/hub-documents/upload?id={id}&ext={extension}&last=1",
                bytes);
            Assert.Equal(200, (await stream.ResponseStart.WaitAsync(TimeSpan.FromSeconds(10))).Status);
            using var result = JsonDocument.Parse(await ReadResponseBody(stream));
            Assert.Equal($"input/{id}.{extension}", result.RootElement.GetProperty("path").GetString());
            Assert.Equal(bytes, await File.ReadAllBytesAsync(Path.Combine(workingDirectory!, "input", $"{id}.{extension}")));
        }

        var invalidPdfId = Guid.NewGuid().ToString("N");
        await using var invalidPdf = StartValidatedRequest(
            host,
            validationOptions,
            workingDirectory!,
            "POST",
            $"/api/hub-documents/upload?id={invalidPdfId}&ext=pdf&last=1",
            "not a pdf"u8.ToArray());
        Assert.Equal(415, (await invalidPdf.ResponseStart.WaitAsync(TimeSpan.FromSeconds(10))).Status);

        Assert.False(OpenCodeApiPolicy.TryValidate(
            "GET", "/api/hub-documents/download?name=report.docx", [], null,
            workingDirectory!, validationOptions, out _, out var downloadRejection));
        Assert.Equal("endpoint-denied", downloadRejection?.Code);

        var imageId = Guid.NewGuid().ToString("N");
        var imageBytes = CreateDeterministicPng(width: 768, height: 768);
        Assert.True(imageBytes.Length > 1024 * 1024, "The pinned vision transport fixture must exceed the former 1 MiB egress ceiling.");
        for (var offset = 0; offset < imageBytes.Length; offset += 64 * 1024)
        {
            var length = Math.Min(64 * 1024, imageBytes.Length - offset);
            var last = offset + length == imageBytes.Length;
            await using var imageChunk = StartValidatedRequest(
                host,
                validationOptions,
                workingDirectory!,
                "POST",
                $"/api/hub-documents/upload?id={imageId}&ext=png&last={(last ? 1 : 0)}",
                imageBytes[offset..(offset + length)]);
            var expectedStatus = last ? 200 : 204;
            Assert.Equal(expectedStatus, (await imageChunk.ResponseStart.WaitAsync(TimeSpan.FromSeconds(10))).Status);
            if (!last)
            {
                _ = await ReadResponseBody(imageChunk);
            }

            if (last)
            {
                using var imageUploadResult = JsonDocument.Parse(await ReadResponseBody(imageChunk));
                Assert.Equal($"input/{imageId}.png", imageUploadResult.RootElement.GetProperty("path").GetString());
            }
        }
        Assert.Equal(imageBytes, await File.ReadAllBytesAsync(Path.Combine(workingDirectory!, "input", imageId + ".png")));

        await using var eventStream = StartValidatedRequest(host, validationOptions, workingDirectory!, "GET", "/api/event");
        var eventMetadata = await eventStream.ResponseStart.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Equal(200, eventMetadata.Status);
        Assert.Contains(
            "text/event-stream",
            eventMetadata.Headers.FirstOrDefault(header => string.Equals(header.Key, "content-type", StringComparison.OrdinalIgnoreCase)).Value,
            StringComparison.OrdinalIgnoreCase);
        using var firstEventTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var eventText = new StringBuilder();
        while (!eventText.ToString().Contains("server.connected", StringComparison.Ordinal))
        {
            eventText.Append(Encoding.UTF8.GetString(await eventStream.Body.ReadAsync(firstEventTimeout.Token)));
        }
        var eventReader = Task.Run(async () =>
        {
            try
            {
                await foreach (var chunk in eventStream.Body.ReadAllAsync(CancellationToken.None))
                {
                    eventText.Append(Encoding.UTF8.GetString(chunk));
                }
            }
            catch (OperationCanceledException)
            {
            }
        });

        var createBody = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new
        {
            title = "host-composition-test",
            model = new { providerID = "hub", id = "auto" },
        }));
        await using var createStream = StartValidatedRequest(host, validationOptions, workingDirectory!, "POST", "/api/session", createBody);
        var createMetadata = await createStream.ResponseStart.WaitAsync(TimeSpan.FromSeconds(10));
        var createdBody = await ReadResponseBody(createStream);
        Assert.True(
            createMetadata.Status is 200 or 201,
            "Unexpected session create status " + createMetadata.Status + ": " + Encoding.UTF8.GetString(createdBody));
        using var createdDocument = JsonDocument.Parse(createdBody);
        var sessionId = createdDocument.RootElement.GetProperty("data").GetProperty("id").GetString();
        Assert.True(OpenCodeApiPolicy.IsValidSessionId(sessionId), "Create-session response did not contain a valid session id.");
        host.RegisterCreatedSession(BridgeInstanceId, sessionId!);

        var providerText = string.Empty;
        var modelText = string.Empty;
        var sawMock = false;
        for (var attempt = 0; attempt < 30 && !sawMock; attempt++)
        {
            var locationQuery = "?location%5Bdirectory%5D=" + Uri.EscapeDataString(workingDirectory!);
            await using var providersStream = StartValidatedRequest(host, validationOptions, workingDirectory!, "GET", "/api/provider" + locationQuery);
            providerText = Encoding.UTF8.GetString(await ReadResponseBody(providersStream));
            await using var modelsStream = StartValidatedRequest(host, validationOptions, workingDirectory!, "GET", "/api/model" + locationQuery);
            modelText = Encoding.UTF8.GetString(await ReadResponseBody(modelsStream));
            sawMock = HasActiveMockProviderAndChatModel(providerText, modelText);
            if (!sawMock)
            {
                await Task.Delay(500);
            }
        }

        Assert.True(sawMock, "The mock provider/model did not activate. providers=" + providerText + " models=" + modelText);

        var imageUri = new Uri(Path.Combine(workingDirectory!, "input", imageId + ".png")).AbsoluteUri;
        var promptBody = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new
        {
            id = "msg_visionproof",
            text = "ping vision fixture",
            files = new[] { new { uri = imageUri, mime = "image/png", name = imageId + ".png" } },
        }));
        await using var promptStream = StartValidatedRequest(
            host,
            validationOptions,
            workingDirectory!,
            "POST",
            $"/api/session/{sessionId}/prompt",
            promptBody);
        var promptMetadata = await promptStream.ResponseStart.WaitAsync(TimeSpan.FromSeconds(10));
        _ = await ReadResponseBody(promptStream);
        Assert.Equal(200, promptMetadata.Status);

        try
        {
            await llm.FirstChatRequest.Task.WaitAsync(TimeSpan.FromSeconds(30));
        }
        catch (TimeoutException)
        {
            string messageSnapshot;
            try
            {
                await using var diagnosticMessages = StartValidatedRequest(
                    host,
                    validationOptions,
                    workingDirectory!,
                    "GET",
                    $"/api/session/{sessionId}/message");
                messageSnapshot = Encoding.UTF8.GetString(await ReadResponseBody(diagnosticMessages));
            }
            catch (Exception exception)
            {
                messageSnapshot = "message diagnostic failed: " + exception.Message;
            }

            throw new TimeoutException(
                "Timed out waiting for the multimodal chat request. diag="
                + (host as OpenCodeBrokerHost)?.SessionRuntimeDiagnosticsForTests
                + " stderr=" + (host as OpenCodeBrokerHost)?.SessionErrorOutputForDiagnostics
                + " events=" + eventText
                + " messages=" + messageSnapshot);
        }
        await using var waitStream = StartValidatedRequest(
            host,
            validationOptions,
            workingDirectory!,
            "POST",
            $"/api/experimental/session/{sessionId}/wait");
        var waitMetadata = await waitStream.ResponseStart.WaitAsync(TimeSpan.FromSeconds(20));
        _ = await ReadResponseBody(waitStream);
        Assert.Equal(204, waitMetadata.Status);

        await using var messagesStream = StartValidatedRequest(
            host,
            validationOptions,
            workingDirectory!,
            "GET",
            $"/api/session/{sessionId}/message");
        var messagesMetadata = await messagesStream.ResponseStart.WaitAsync(TimeSpan.FromSeconds(10));
        var messagesBody = await ReadResponseBody(messagesStream);
        Assert.Equal(200, messagesMetadata.Status);
        Assert.Contains("mock-ok", Encoding.UTF8.GetString(messagesBody), StringComparison.Ordinal);
        var chatRequests = llm.ChatRequestSnapshot();
        Assert.True(
            chatRequests.Any(body =>
                body.StartsWith("POST /api/v1/assistant/llm/v1/chat/completions ", StringComparison.Ordinal)
                && body.Contains("\"ping vision fixture\"", StringComparison.Ordinal)
                && body.Contains("\"image_url\"", StringComparison.Ordinal)
                && body.Contains("data:image/", StringComparison.Ordinal)
                && body.Contains("\"stream\":true", StringComparison.Ordinal)),
            "The mock LLM did not observe a streaming multimodal chat completion. requests=" + string.Join("\n---\n", chatRequests));

        eventStream.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => eventStream.Completion);
        await eventReader.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Contains("server.connected", eventText.ToString(), StringComparison.Ordinal);

        await host.CloseAsync();
        Assert.Equal(OpenCodeBrokerHostState.Unbound, host.State);
        Assert.Null(host.WorkingDirectory);
        Assert.False(Directory.Exists(workingDirectory!), "The isolated working directory still exists after CloseAsync: " + workingDirectory);
        Assert.False(Directory.Exists(profileDirectory), "The AppContainer profile directory still exists after CloseAsync: " + profileDirectory);
        await host.RevokeAsync();
        Assert.Null(host.Binding);
        await host.DisposeAsync();
        Assert.Equal(OpenCodeBrokerHostState.Disposed, host.State);
    }

    [Fact]
    public async Task ProductionHostCompositionRestoresStockSqliteSessionAcrossRestartWithoutCopying()
    {
        if (!string.Equals(Environment.GetEnvironmentVariable("HUB_RUN_OPENCODE_SHIM_TESTS"), "1", StringComparison.Ordinal))
        {
            return;
        }

        var artifactProvider = CreateArtifactProvider();
        artifactProvider.ResolveAndValidate();
        var dataRoot = Path.Combine(Path.GetTempPath(), "hub-opencode-persist-" + Guid.NewGuid().ToString("N"));
        try
        {
            using var llm = new MockOpenAiServer();
            var runtime = OpenCodeAssistantRuntimeFactory.Create(
                new Uri($"http://127.0.0.1:{llm.Port}"),
                new OpenCodeAssistantGrantEvidence(
                    "hubag1.claims.signature",
                    "2099-01-01T00:00:00Z",
                    "auto",
                    ["auto"]));
            var evidence = new OpenCodeUserBindingEvidence(9143, "opencode-persist-test", 7);
            const string canaryTitle = "Persistent host canary";
            string sessionId;
            string workingDirectory;

            await using (var first = CreatePersistentHost(artifactProvider, runtime, dataRoot))
            {
                Assert.True(first.TryValidateBindingEvidence(evidence, out var binding, out var evidenceError), "Binding rejected: " + evidenceError);
                using var bindTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(60));
                var bindResult = await first.BindAsync(binding!, bindTimeout.Token);
                Assert.True(bindResult.IsSuccess, $"Bind failed: {bindResult.ErrorCode} {bindResult.ErrorMessage}");
                workingDirectory = bindResult.WorkingDirectory!;
                Assert.StartsWith(Path.GetFullPath(dataRoot), Path.GetFullPath(workingDirectory), StringComparison.OrdinalIgnoreCase);

                var validationOptions = new OpenCodeApiPolicyOptions
                {
                    ApprovedAgents = new HashSet<string>(StringComparer.Ordinal) { "build", "plan" },
                    ApprovedModels = new HashSet<string>(StringComparer.Ordinal) { "hub/auto" },
                };
                var createBody = System.Text.Json.JsonSerializer.SerializeToUtf8Bytes(new { title = canaryTitle, model = new { providerID = "hub", id = "auto" } });
                await using var created = StartValidatedRequest(first, validationOptions, workingDirectory, "POST", "/api/session", createBody);
                var createdStatus = (await created.ResponseStart.WaitAsync(TimeSpan.FromSeconds(10))).Status;
                var createdBodyText = await ReadResponseBody(created);
                Assert.True(createdStatus is 200 or 201, "Session create failed: " + createdStatus + " " + createdBodyText);
                using var createdJson = JsonDocument.Parse(createdBodyText);
                sessionId = createdJson.RootElement.GetProperty("data").GetProperty("id").GetString()!;
                Assert.False(string.IsNullOrEmpty(sessionId));

                var userRoot = new DirectoryInfo(Path.GetDirectoryName(workingDirectory)!);
                var activeAcl = userRoot.GetAccessControl().GetSecurityDescriptorSddlForm(AccessControlSections.Access);
                await using (var contender = CreatePersistentHost(artifactProvider, runtime, dataRoot))
                {
                    Assert.True(contender.TryValidateBindingEvidence(evidence, out var competingBinding, out _));
                    Assert.False((await contender.BindAsync(competingBinding!, bindTimeout.Token)).IsSuccess);
                    Assert.Equal(activeAcl, userRoot.GetAccessControl().GetSecurityDescriptorSddlForm(AccessControlSections.Access));
                }

                await using (var otherHubUser = CreatePersistentHost(artifactProvider, runtime, dataRoot))
                {
                    Assert.True(otherHubUser.TryValidateBindingEvidence(
                        new OpenCodeUserBindingEvidence(9144, "opencode-other-hub-user", 7), out var otherBinding, out _));
                    var otherResult = await otherHubUser.BindAsync(otherBinding!, bindTimeout.Token);
                    Assert.True(otherResult.IsSuccess, $"Other HUB user bind failed: {otherResult.ErrorCode}");
                    Assert.NotEqual(workingDirectory, otherResult.WorkingDirectory, StringComparer.OrdinalIgnoreCase);
                    await using var otherList = StartValidatedRequest(
                        otherHubUser, validationOptions, otherResult.WorkingDirectory!, "GET", "/api/session");
                    Assert.Equal(200, (await otherList.ResponseStart.WaitAsync(TimeSpan.FromSeconds(10))).Status);
                    using var otherSessions = JsonDocument.Parse(await ReadResponseBody(otherList));
                    Assert.Empty(otherSessions.RootElement.GetProperty("data").EnumerateArray());
                    Assert.True(OpenCodeApiPolicy.TryValidate("GET", $"/api/session/{sessionId}", [], null,
                        otherResult.WorkingDirectory!, validationOptions, out var foreignRequest, out _));
                    Assert.False(otherHubUser.TryStartApiRequest(BridgeInstanceId, foreignRequest!, bindTimeout.Token,
                        out _, out var error, out _));
                    Assert.Equal("session-not-owned", error);
                }

                await first.CloseAsync();
                Assert.True(Directory.Exists(workingDirectory), "The persistent workspace must survive CloseAsync: " + workingDirectory);
                Assert.Equal(OpenCodeBrokerHostState.Unbound, first.State);
            }

            await using (var second = CreatePersistentHost(artifactProvider, runtime, dataRoot))
            {
                Assert.True(second.TryValidateBindingEvidence(evidence, out var binding, out var evidenceError), "Binding rejected: " + evidenceError);
                using var bindTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(60));
                var bindResult = await second.BindAsync(binding!, bindTimeout.Token);
                Assert.True(bindResult.IsSuccess, $"Rebind failed: {bindResult.ErrorCode} {bindResult.ErrorMessage}");
                Assert.Equal(
                    Path.GetFullPath(workingDirectory),
                    Path.GetFullPath(bindResult.WorkingDirectory!),
                    StringComparer.OrdinalIgnoreCase);

                var validationOptions = new OpenCodeApiPolicyOptions
                {
                    ApprovedAgents = new HashSet<string>(StringComparer.Ordinal) { "build", "plan" },
                    ApprovedModels = new HashSet<string>(StringComparer.Ordinal) { "hub/auto" },
                };
                await using var list = StartValidatedRequest(second, validationOptions, workingDirectory, "GET", "/api/session");
                Assert.Equal(200, (await list.ResponseStart.WaitAsync(TimeSpan.FromSeconds(10))).Status);
                using var sessions = JsonDocument.Parse(await ReadResponseBody(list));
                Assert.Contains(sessions.RootElement.GetProperty("data").EnumerateArray(), entry =>
                    entry.GetProperty("id").GetString() == sessionId
                    && entry.GetProperty("title").GetString() == canaryTitle);
                await using var restored = StartValidatedRequest(
                    second, validationOptions, workingDirectory, "GET", $"/api/session/{sessionId}");
                Assert.Equal(200, (await restored.ResponseStart.WaitAsync(TimeSpan.FromSeconds(10))).Status);
                using var restoredSession = JsonDocument.Parse(await ReadResponseBody(restored));
                Assert.Equal(canaryTitle, restoredSession.RootElement.GetProperty("data").GetProperty("title").GetString());
                using var eventTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
                await using var events = StartValidatedRequest(second, validationOptions, workingDirectory, "GET", "/api/event");
                Assert.Equal(200, (await events.ResponseStart.WaitAsync(eventTimeout.Token)).Status);
                var eventText = new StringBuilder();
                while (!eventText.ToString().Contains("server.connected", StringComparison.Ordinal))
                {
                    eventText.Append(Encoding.UTF8.GetString(await events.Body.ReadAsync(eventTimeout.Token)));
                }

                var continuation = JsonSerializer.SerializeToUtf8Bytes(new { text = "Continue the restored test session." });
                await using var prompt = StartValidatedRequest(second, validationOptions, workingDirectory, "POST", $"/api/session/{sessionId}/prompt", continuation);
                Assert.Equal(200, (await prompt.ResponseStart.WaitAsync(eventTimeout.Token)).Status);
                _ = await ReadResponseBody(prompt);
                await llm.FirstChatRequest.Task.WaitAsync(eventTimeout.Token);
                await using var wait = StartValidatedRequest(second, validationOptions, workingDirectory, "POST", $"/api/experimental/session/{sessionId}/wait");
                Assert.Equal(204, (await wait.ResponseStart.WaitAsync(eventTimeout.Token)).Status);
                _ = await ReadResponseBody(wait);
                await using var messages = StartValidatedRequest(second, validationOptions, workingDirectory, "GET", $"/api/session/{sessionId}/message");
                Assert.Equal(200, (await messages.ResponseStart.WaitAsync(eventTimeout.Token)).Status);
                Assert.Contains("mock-ok", Encoding.UTF8.GetString(await ReadResponseBody(messages)), StringComparison.Ordinal);
                try
                {
                    while (!eventText.ToString().Contains("session.text.delta", StringComparison.Ordinal))
                    {
                        eventText.Append(Encoding.UTF8.GetString(await events.Body.ReadAsync(eventTimeout.Token)));
                    }
                }
                catch (OperationCanceledException) when (eventTimeout.IsCancellationRequested)
                {
                    Assert.Fail("The restored prompt persisted its reply but the broker did not stream session.text.delta.");
                }
                await second.CloseAsync();
            }
        }
        finally
        {
            try { Directory.Delete(dataRoot, true); } catch { }
        }
    }

    [Theory]
    [InlineData("data")]
    [InlineData("project")]
    public void PersistentStorageRejectsRedirectedWorkspaceComponents(string component)
    {
        var fixture = Directory.CreateTempSubdirectory("hub-opencode-path-");
        try
        {
            var binding = new StructuredOpenCodeUserBindingIssuer().Issue(
                new OpenCodeUserBindingEvidence(9143, "opencode-persist-test", 7), Environment.UserName);
            var userRoot = OpenCodePersistentStorage.PrepareUserRoot(fixture.FullName, binding);
            var directory = Path.Combine(userRoot, component);
            var target = Path.Combine(fixture.FullName, "target");
            Directory.Move(directory, target);
            var startInfo = new ProcessStartInfo("cmd.exe", $"/c mklink /J \"{directory}\" \"{target}\"")
            {
                CreateNoWindow = true,
                UseShellExecute = false,
            };
            using var process = Process.Start(startInfo)!;
            Assert.True(process.WaitForExit(5000));
            Assert.Equal(0, process.ExitCode);

            try
            {
                var exception = Assert.Throws<InvalidOperationException>(
                    () => OpenCodePersistentStorage.PrepareUserRoot(fixture.FullName, binding));
                Assert.Contains("reparse points", exception.Message, StringComparison.Ordinal);
            }
            finally
            {
                Directory.Delete(directory);
            }
        }
        finally
        {
            fixture.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task ConfirmedTurnExportsDocumentsThroughPinnedTransferAndKeepsHistory()
    {
        if (Environment.GetEnvironmentVariable("HUB_RUN_OPENCODE_SHIM_TESTS") != "1")
            return;

        var fixture = Directory.CreateTempSubdirectory("hub-opencode-export-");
        var documents = fixture.CreateSubdirectory("Документы");
        var output = documents.CreateSubdirectory("HUB Assistant");
        var occupied = Path.Combine(output.FullName, "export-report.docx");
        await File.WriteAllTextAsync(occupied, "existing copy");
        using var llm = new MockOpenAiServer();
        var artifactProvider = CreateArtifactProvider();
        var runtime = OpenCodeAssistantRuntimeFactory.Create(new Uri($"http://127.0.0.1:{llm.Port}"),
            new OpenCodeAssistantGrantEvidence("hubag1.claims.signature", "2099-01-01T00:00:00Z", "auto", ["auto"]));
        var launches = new List<ProcessStartInfo>();
        var receiptDataRoot = fixture.CreateSubdirectory("desktop").FullName;
        var automaticExportEnabled = 1;
        var documentOwnerExportEnabled = 1;
        var options = new OpenCodeBrokerRuntimeOptions
        {
            AssistantRuntime = runtime,
            PersistentDataRoot = fixture.CreateSubdirectory("storage").FullName,
            DocumentReceiptRoot = receiptDataRoot,
            ResolveDocuments = () => documents.FullName,
            AllowDocumentExport = id => id == 9145 && Interlocked.CompareExchange(ref documentOwnerExportEnabled, 0, 0) == 1,
            AllowAutomaticDocumentExport = id => id == 9145 && Interlocked.CompareExchange(ref automaticExportEnabled, 0, 0) == 1,
            CreateDocumentLauncher = () => new DesktopFileLauncher(File.Exists, startInfo =>
            {
                lock (launches)
                    launches.Add(startInfo);
                return null;
            }, Directory.Exists),
            HandshakeTimeout = TimeSpan.FromSeconds(20),
        };
        OpenCodeBrokerHost Host() => new(artifactProvider, new DefaultOpenCodeBrokerSessionFactory(options),
            new StructuredOpenCodeUserBindingIssuer(), Environment.UserName);
        var validation = new OpenCodeApiPolicyOptions { ApprovedModels = new HashSet<string> { "hub/auto" } };
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(90));
        var token = timeout.Token;
        (string MessageId, string ToolId)? manualOnlyResult = null;
        try
        {
            var sessionId = "";
            var saved = Path.Combine(output.FullName, "export-report (1).docx");
            var savedSheet = Path.Combine(output.FullName, "export-table.xlsx");
            string working;
            await using (var host = Host())
            {
                Assert.True(host.TryValidateBindingEvidence(new(9145, "export-test", 1), out var binding, out _));
                var bound = await host.BindAsync(binding!, token);
                Assert.True(bound.IsSuccess, bound.ErrorCode);
                working = bound.WorkingDirectory!;
                await using var events = StartValidatedRequest(host, validation, working, "GET", "/api/event");
                Assert.Equal(200, (await events.ResponseStart.WaitAsync(token)).Status);
                var eventText = new StringBuilder();
                async Task WaitForEventAsync(string name)
                {
                    while (!eventText.ToString().Contains(name, StringComparison.Ordinal))
                        eventText.Append(Encoding.UTF8.GetString(await events.Body.ReadAsync(token)));
                }
                await WaitForEventAsync("server.connected");
                await using (var created = StartValidatedRequest(host, validation, working, "POST", "/api/session",
                    JsonSerializer.SerializeToUtf8Bytes(new { title = "export integration", model = new { providerID = "hub", id = "auto" } })))
                {
                    using var json = JsonDocument.Parse(await ReadResponseBody(created));
                    sessionId = json.RootElement.GetProperty("data").GetProperty("id").GetString()!;
                }

                async Task PromptAsync(string text)
                {
                    await using var stream = StartValidatedRequest(host, validation, working, "POST", $"/api/session/{sessionId}/prompt",
                        JsonSerializer.SerializeToUtf8Bytes(new { text }));
                    Assert.Equal(200, (await stream.ResponseStart.WaitAsync(token)).Status);
                    await ReadResponseBody(stream);
                }

                (string MessageId, string ToolId)? FindDocumentResult(string history, string name)
                {
                    using var json = JsonDocument.Parse(history);
                    foreach (var message in json.RootElement.GetProperty("data").EnumerateArray())
                    {
                        if (!message.TryGetProperty("content", out var content))
                            continue;
                        foreach (var part in content.EnumerateArray())
                        {
                            if (part.TryGetProperty("state", out var state)
                                && state.TryGetProperty("input", out var input)
                                && input.TryGetProperty("path", out var path)
                                && path.GetString() == "output/" + name)
                                return (message.GetProperty("id").GetString()!, part.GetProperty("id").GetString()!);
                        }
                    }
                    return null;
                }

                var locationQuery = "?location%5Bdirectory%5D=" + Uri.EscapeDataString(working);
                var catalogDeadline = Stopwatch.StartNew();
                var catalog = "";
                do
                {
                    await using var mcp = StartValidatedRequest(host, validation, working, "GET", "/api/mcp" + locationQuery);
                    catalog = Encoding.UTF8.GetString(await ReadResponseBody(mcp));
                    if (catalog.Contains("\"name\":\"docs\",\"status\":{\"status\":\"connected\"", StringComparison.Ordinal))
                        break;
                    await Task.Delay(100, token);
                }
                while (catalogDeadline.Elapsed < TimeSpan.FromSeconds(20));
                Assert.Contains("\"name\":\"docs\",\"status\":{\"status\":\"connected\"", catalog, StringComparison.Ordinal);

                await PromptAsync("test export managed pair");
                await WaitForEventAsync("session.execution.succeeded");
                var outputDeadline = Stopwatch.StartNew();
                while ((!File.Exists(saved) || !File.Exists(savedSheet)) && outputDeadline.Elapsed < TimeSpan.FromSeconds(8))
                    await Task.Delay(30, token);
                if (!File.Exists(saved) || !File.Exists(savedSheet))
                {
                    await using var history = StartValidatedRequest(host, validation, working, "GET", $"/api/session/{sessionId}/message?limit=16&order=desc");
                    var workspaceOutput = Path.Combine(working, "output");
                    Assert.Fail($"Document export missing. Worker files: {(Directory.Exists(workspaceOutput) ? string.Join(", ", Directory.EnumerateFiles(workspaceOutput).Select(Path.GetFileName)) : "(none)") }."
                        + $" Export files: {string.Join(", ", output.GetFiles().Select(f => f.Name))}."
                        + $" History: {Encoding.UTF8.GetString(await ReadResponseBody(history))}");
                }
                Assert.Equal("existing copy", await File.ReadAllTextAsync(occupied, token));

                foreach (var pair in new[] { (Path: saved, Source: "export-report.docx"), (Path: savedSheet, Source: "export-table.xlsx") })
                {
                    var sandboxBytes = await File.ReadAllBytesAsync(Path.Combine(working, "output", pair.Source), token);
                    Assert.Equal(sandboxBytes, await File.ReadAllBytesAsync(pair.Path, token));
                    using var archive = System.IO.Compression.ZipFile.OpenRead(pair.Path);
                    Assert.NotNull(archive.GetEntry(pair.Source.EndsWith(".docx", StringComparison.Ordinal) ? "word/document.xml" : "xl/workbook.xml"));
                }

                await using (var actionHistory = StartValidatedRequest(host, validation, working, "GET", $"/api/session/{sessionId}/message?limit=16&order=desc"))
                {
                    var target = FindDocumentResult(Encoding.UTF8.GetString(await ReadResponseBody(actionHistory)), "export-report.docx");
                    Assert.NotNull(target);
                    foreach (var verb in new[] { "open", "reveal" })
                    {
                        await using var action = StartValidatedRequest(host, validation, working, "POST", $"/api/session/{sessionId}/hub-document",
                            JsonSerializer.SerializeToUtf8Bytes(new { messageId = target.Value.MessageId, toolId = target.Value.ToolId, action = verb }));
                        Assert.Equal(204, (await action.ResponseStart.WaitAsync(token)).Status);
                        await ReadResponseBody(action);
                    }

                    File.Delete(saved);
                    await using var manualSave = StartValidatedRequest(host, validation, working, "POST", $"/api/session/{sessionId}/hub-document",
                        JsonSerializer.SerializeToUtf8Bytes(new { messageId = target.Value.MessageId, toolId = target.Value.ToolId, action = "save" }));
                    Assert.Equal(200, (await manualSave.ResponseStart.WaitAsync(token)).Status);
                    using (JsonDocument feedback = JsonDocument.Parse(await ReadResponseBody(manualSave)))
                        Assert.Equal(saved, feedback.RootElement.GetProperty("path").GetString());
                    Assert.True(File.Exists(saved));
                    Assert.Equal(await File.ReadAllBytesAsync(Path.Combine(working, "output", "export-report.docx"), token), await File.ReadAllBytesAsync(saved, token));

                    File.Delete(saved);
                    await using var recoveredOpen = StartValidatedRequest(host, validation, working, "POST", $"/api/session/{sessionId}/hub-document",
                        JsonSerializer.SerializeToUtf8Bytes(new { messageId = target.Value.MessageId, toolId = target.Value.ToolId, action = "open" }));
                    Assert.Equal(204, (await recoveredOpen.ResponseStart.WaitAsync(token)).Status);
                    await ReadResponseBody(recoveredOpen);
                    Assert.True(File.Exists(saved));

                    var receiptRoot = Path.Combine(receiptDataRoot, "opencode-receipts-u9145");
                    var receipt = Assert.Single(Directory.GetFiles(receiptRoot), path =>
                        File.ReadAllText(path).Contains("export-report (1).docx", StringComparison.Ordinal));
                    File.Delete(receipt);
                    File.Delete(saved);
                    await using var unpublishedSave = StartValidatedRequest(host, validation, working, "POST", $"/api/session/{sessionId}/hub-document",
                        JsonSerializer.SerializeToUtf8Bytes(new { messageId = target.Value.MessageId, toolId = target.Value.ToolId, action = "save" }));
                    Assert.Equal(200, (await unpublishedSave.ResponseStart.WaitAsync(token)).Status);
                    using (JsonDocument feedback = JsonDocument.Parse(await ReadResponseBody(unpublishedSave)))
                        Assert.Equal(saved, feedback.RootElement.GetProperty("path").GetString());
                    Assert.True(File.Exists(saved));
                }

                ProcessStartInfo[] capturedLaunches;
                lock (launches)
                    capturedLaunches = launches.ToArray();
                Assert.Equal(3, capturedLaunches.Length);
                Assert.Equal(saved, capturedLaunches[0].FileName);
                Assert.EndsWith("explorer.exe", capturedLaunches[1].FileName, StringComparison.OrdinalIgnoreCase);
                Assert.Equal("/select,", capturedLaunches[1].ArgumentList[0]);
                Assert.Equal(saved, capturedLaunches[1].ArgumentList[1]);

                Interlocked.Exchange(ref automaticExportEnabled, 0);
                Interlocked.Exchange(ref documentOwnerExportEnabled, 0);
                eventText.Clear();
                await PromptAsync("test export manual only");
                await WaitForEventAsync("session.execution.succeeded");
                await Task.Delay(500, token);
                var manualSaved = Path.Combine(output.FullName, "manual-report.docx");
                Assert.False(File.Exists(manualSaved));
                string manualHistory;
                await using (var history = StartValidatedRequest(host, validation, working, "GET", $"/api/session/{sessionId}/message?limit=16&order=desc"))
                    manualHistory = Encoding.UTF8.GetString(await ReadResponseBody(history));
                var manualTarget = FindDocumentResult(manualHistory, "manual-report.docx");
                Assert.NotNull(manualTarget);
                manualOnlyResult = manualTarget;
                await using var manualOnlySave = StartValidatedRequest(host, validation, working, "POST", $"/api/session/{sessionId}/hub-document",
                    JsonSerializer.SerializeToUtf8Bytes(new { messageId = manualTarget.Value.MessageId, toolId = manualTarget.Value.ToolId, action = "save" }));
                Assert.Equal(200, (await manualOnlySave.ResponseStart.WaitAsync(token)).Status);
                using (JsonDocument feedback = JsonDocument.Parse(await ReadResponseBody(manualOnlySave)))
                    Assert.Equal(manualSaved, feedback.RootElement.GetProperty("path").GetString());
                Assert.Equal(await File.ReadAllBytesAsync(Path.Combine(working, "output", "manual-report.docx"), token), await File.ReadAllBytesAsync(manualSaved, token));

                eventText.Clear();
                await PromptAsync("test export interrupted");
                await WaitForEventAsync("session.tool.success");
                await using var interrupt = StartValidatedRequest(host, validation, working, "POST", $"/api/session/{sessionId}/interrupt");
                Assert.True((await interrupt.ResponseStart.WaitAsync(token)).Status is 200 or 204);
                await ReadResponseBody(interrupt);
                await WaitForEventAsync("session.execution.interrupted");
                Assert.True(File.Exists(Path.Combine(working, "output", "cancelled-report.docx")));
                Assert.False(File.Exists(Path.Combine(output.FullName, "cancelled-report.docx")));
                Assert.Equal(4, output.GetFiles().Length);
            }

            await using (var host = Host())
            {
                Assert.True(host.TryValidateBindingEvidence(new(9145, "export-test", 2), out var binding, out _));
                var bound = await host.BindAsync(binding!, token);
                Assert.True(bound.IsSuccess, bound.ErrorCode);
                Assert.Equal(working, bound.WorkingDirectory);
                await using var messages = StartValidatedRequest(host, validation, working, "GET", $"/api/session/{sessionId}/message");
                Assert.Equal(200, (await messages.ResponseStart.WaitAsync(token)).Status);
                var text = Encoding.UTF8.GetString(await ReadResponseBody(messages));
                Assert.Contains("export-report.docx", text, StringComparison.Ordinal);
                Assert.Contains("\"outcome\":\"interrupted\"", text, StringComparison.Ordinal);
                Assert.Equal(4, output.GetFiles().Length);

                // The managed owner policy may deny unattended automatic export on a shared or
                // unprovisioned Windows profile. An explicit save action must remain available
                // after a full host restart because it is the manual-download-only path.
                Assert.NotNull(manualOnlyResult);
                var manualSaved = Path.Combine(output.FullName, "manual-report.docx");
                File.Delete(manualSaved);
                await using var ownerlessManualSave = StartValidatedRequest(host, validation, working, "POST", $"/api/session/{sessionId}/hub-document",
                    JsonSerializer.SerializeToUtf8Bytes(new { messageId = manualOnlyResult.Value.MessageId, toolId = manualOnlyResult.Value.ToolId, action = "save" }));
                Assert.Equal(200, (await ownerlessManualSave.ResponseStart.WaitAsync(token)).Status);
                using (JsonDocument feedback = JsonDocument.Parse(await ReadResponseBody(ownerlessManualSave)))
                    Assert.Equal(manualSaved, feedback.RootElement.GetProperty("path").GetString());
                Assert.Equal(
                    await File.ReadAllBytesAsync(Path.Combine(working, "output", "manual-report.docx"), token),
                    await File.ReadAllBytesAsync(manualSaved, token));
            }
        }
        finally
        {
            fixture.Delete(recursive: true);
        }
    }

    [Fact]
    public void StorageBindingRejectsUnboundExistingDataAndAnotherHubUser()
    {
        var fixture = Directory.CreateTempSubdirectory("hub-opencode-binding-");
        try
        {
            var binding = new StructuredOpenCodeUserBindingIssuer().Issue(
                new OpenCodeUserBindingEvidence(9143, "opencode-persist-test", 7), Environment.UserName);
            var cleanRoot = OpenCodePersistentStorage.PrepareUserRoot(fixture.FullName, binding);
            var other = binding with { HubUserId = 9144 };
            var otherRoot = OpenCodePersistentStorage.PrepareUserRoot(fixture.FullName, other);
            OpenCodePersistentStorage.VerifyOrInitializeBinding(cleanRoot, binding);
            OpenCodePersistentStorage.VerifyOrInitializeBinding(cleanRoot, binding);
            Assert.Throws<InvalidOperationException>(() => OpenCodePersistentStorage.VerifyOrInitializeBinding(cleanRoot, other));

            var database = Directory.CreateDirectory(Path.Combine(otherRoot, "data", "opencode"));
            File.WriteAllText(Path.Combine(database.FullName, "opencode.sqlite"), "unbound fixture");
            Assert.Throws<OpenCodeUnboundStorageException>(() => OpenCodePersistentStorage.VerifyOrInitializeBinding(otherRoot, other));
        }
        finally
        {
            fixture.Delete(recursive: true);
        }
    }


    [Fact]
    public async Task TwoWindowsShareOnePersistentRuntimeAndSession()
    {
        if (!string.Equals(Environment.GetEnvironmentVariable("HUB_RUN_OPENCODE_SHIM_TESTS"), "1", StringComparison.Ordinal))
        {
            return;
        }

        var artifactProvider = CreateArtifactProvider();
        artifactProvider.ResolveAndValidate();
        var dataRoot = Path.Combine(Path.GetTempPath(), "hub-opencode-dualwin-" + Guid.NewGuid().ToString("N"));
        try
        {
            using var llm = new MockOpenAiServer();
            var runtime = OpenCodeAssistantRuntimeFactory.Create(
                new Uri($"http://127.0.0.1:{llm.Port}"),
                new OpenCodeAssistantGrantEvidence("hubag1.claims.signature", "2099-01-01T00:00:00Z", "auto", ["auto"]));
            var physical = CreatePersistentHost(artifactProvider, runtime, dataRoot);
            await using var broker = new SharedOpenCodeBroker(physical);
            var first = broker.CreateWindow();
            var second = broker.CreateWindow();
            var evidence = new OpenCodeUserBindingEvidence(9146, "opencode-dual-window", 7);
            Assert.True(first.TryValidateBindingEvidence(evidence, out var binding, out var evidenceError), "Binding rejected: " + evidenceError);
            using var bindTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(90));
            var results = await Task.WhenAll(
                first.BindAsync(binding!, runtime, bindTimeout.Token),
                second.BindAsync(binding!, runtime, bindTimeout.Token));
            Assert.All(results, result => Assert.True(result.IsSuccess, result.ErrorCode + " " + result.ErrorMessage));
            var workingDirectory = results[0].WorkingDirectory!;
            Assert.Equal(workingDirectory, results[1].WorkingDirectory);
            Assert.Same(first.Runtime, second.Runtime);

            var validationOptions = new OpenCodeApiPolicyOptions
            {
                ApprovedAgents = new HashSet<string>(StringComparer.Ordinal) { "build", "plan" },
                ApprovedModels = new HashSet<string>(StringComparer.Ordinal) { "hub/auto" },
            };

            static async Task ReadEventsUntil(OpenCodeApiStream stream, StringBuilder text, string marker, TimeSpan timeout)
            {
                using var markerTimeout = new CancellationTokenSource(timeout);
                while (!text.ToString().Contains(marker, StringComparison.Ordinal))
                {
                    text.Append(Encoding.UTF8.GetString(await stream.Body.ReadAsync(markerTimeout.Token)));
                }
            }

            await using var firstEvents = StartValidatedRequest(first, validationOptions, workingDirectory, "GET", "/api/event");
            Assert.Equal(200, (await firstEvents.ResponseStart.WaitAsync(TimeSpan.FromSeconds(10))).Status);
            var firstEventText = new StringBuilder();
            await ReadEventsUntil(firstEvents, firstEventText, "server.connected", TimeSpan.FromSeconds(15));

            await using var secondEvents = StartValidatedRequest(second, validationOptions, workingDirectory, "GET", "/api/event");
            Assert.Equal(200, (await secondEvents.ResponseStart.WaitAsync(TimeSpan.FromSeconds(10))).Status);
            var secondEventText = new StringBuilder();
            await ReadEventsUntil(secondEvents, secondEventText, "server.connected", TimeSpan.FromSeconds(15));

            var createBody = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new
            {
                title = "dual-window-canary",
                model = new { providerID = "hub", id = "auto" },
            }));
            await using var createStream = StartValidatedRequest(first, validationOptions, workingDirectory, "POST", "/api/session", createBody);
            var createStatus = (await createStream.ResponseStart.WaitAsync(TimeSpan.FromSeconds(10))).Status;
            var createdBody = await ReadResponseBody(createStream);
            Assert.True(createStatus is 200 or 201, "Session create failed: " + createStatus + " " + Encoding.UTF8.GetString(createdBody));
            using var createdDocument = JsonDocument.Parse(createdBody);
            var sessionId = createdDocument.RootElement.GetProperty("data").GetProperty("id").GetString();
            Assert.True(OpenCodeApiPolicy.IsValidSessionId(sessionId), "Create-session response did not contain a valid session id.");
            first.RegisterCreatedSession(BridgeInstanceId, sessionId!);

            // The bounded archive reader shape: top-level history listing through an independent bridge id.
            await using var history = StartValidatedRequest(second, validationOptions, workingDirectory, "GET", "/api/session?limit=32&order=desc&parentID=null", bridgeId: "history-window-b");
            Assert.Equal(200, (await history.ResponseStart.WaitAsync(TimeSpan.FromSeconds(10))).Status);
            using var listing = JsonDocument.Parse(await ReadResponseBody(history));
            Assert.Contains(listing.RootElement.GetProperty("data").EnumerateArray(), row => row.GetProperty("id").GetString() == sessionId);

            // The second window reads the session the first one created through the same runtime.
            await using var secondLookup = StartValidatedRequest(second, validationOptions, workingDirectory, "GET", "/api/session/" + sessionId, bridgeId: "history-window-b");
            Assert.Equal(200, (await secondLookup.ResponseStart.WaitAsync(TimeSpan.FromSeconds(10))).Status);
            using var secondSession = JsonDocument.Parse(await ReadResponseBody(secondLookup));
            Assert.Equal(sessionId, secondSession.RootElement.GetProperty("data").GetProperty("id").GetString());

            // Both independent event streams observe the same session through one shared process.
            await ReadEventsUntil(firstEvents, firstEventText, sessionId!, TimeSpan.FromSeconds(15));
            await ReadEventsUntil(secondEvents, secondEventText, sessionId!, TimeSpan.FromSeconds(15));

            // Disposing the second lease must not take the shared runtime down for the first.
            await second.DisposeAsync();
            Assert.Equal(OpenCodeBrokerHostState.Running, first.State);
            await using var firstLookup = StartValidatedRequest(first, validationOptions, workingDirectory, "GET", "/api/session/" + sessionId);
            Assert.Equal(200, (await firstLookup.ResponseStart.WaitAsync(TimeSpan.FromSeconds(10))).Status);
            using var firstSession = JsonDocument.Parse(await ReadResponseBody(firstLookup));
            Assert.Equal(sessionId, firstSession.RootElement.GetProperty("data").GetProperty("id").GetString());
        }
        finally
        {
            try { Directory.Delete(dataRoot, true); } catch { }
        }
    }

    private static OpenCodeBrokerHost CreatePersistentHost(
        IOpenCodeRuntimeArtifactProvider artifactProvider,
        OpenCodeAssistantRuntime runtime,
        string dataRoot)
    {
        return new OpenCodeBrokerHost(
            artifactProvider,
            new DefaultOpenCodeBrokerSessionFactory(new OpenCodeBrokerRuntimeOptions
            {
                AssistantRuntime = runtime,
                PersistentDataRoot = dataRoot,
                HandshakeTimeout = TimeSpan.FromSeconds(20),
                ShutdownTimeout = TimeSpan.FromSeconds(12),
            }),
            new StructuredOpenCodeUserBindingIssuer(),
            Environment.UserName);
    }

    [Theory]
    [InlineData("pipe-shim.js")]
    [InlineData("skills/hub-document-review.md")]
    public void SubstitutedRuntimeFileIsRejectedBeforeAnySessionStarts(string relativePath)
    {
        if (!string.Equals(Environment.GetEnvironmentVariable("HUB_RUN_OPENCODE_SHIM_TESTS"), "1", StringComparison.Ordinal))
        {
            return;
        }

        if (!OperatingSystem.IsWindows())
        {
            return;
        }

        var realArtifacts = CreateArtifactProvider().ResolveAndValidate();
        var mirrorRoot = Path.Combine(Path.GetTempPath(), "opencode-substituted-shim-" + Guid.NewGuid().ToString("N"));
        try
        {
            var mirrorRuntime = Path.Combine(mirrorRoot, "runtime");
            foreach (var source in Directory.EnumerateFiles(realArtifacts.RuntimeRoot, "*", SearchOption.AllDirectories))
            {
                var relative = Path.GetRelativePath(realArtifacts.RuntimeRoot, source);
                var target = Path.Combine(mirrorRuntime, relative);
                Directory.CreateDirectory(Path.GetDirectoryName(target)!);
                if (!CreateHardLinkW(target, source, IntPtr.Zero))
                {
                    throw new InvalidOperationException("CreateHardLink failed for " + target + " (win32=" + Marshal.GetLastWin32Error() + ")");
                }
            }

            // The hardlink is deleted before writing so the original artifact bytes stay untouched.
            // The substitute matches the pinned size exactly, so only the SHA256 comparison can catch it.
            var mirrorFile = Path.Combine(mirrorRuntime, relativePath);
            var pinnedSize = new FileInfo(mirrorFile).Length;
            File.Delete(mirrorFile);
            var substitute = new byte[pinnedSize];
            Array.Fill(substitute, (byte)'x');
            File.WriteAllBytes(mirrorFile, substitute);

            var corruptedProvider = OpenCodeRuntimeArtifactProvider.ForDevelopmentOrTest(
                mirrorRoot,
                Path.Combine(FindRepositoryRoot(), "desktop", "opencode-shim", "artifact-manifest.json"));
            var exception = Assert.Throws<InvalidOperationException>(() => corruptedProvider.ResolveAndValidate());
            Assert.Contains("SHA256", exception.Message, StringComparison.Ordinal);
            Assert.Contains(Path.GetFileName(relativePath), exception.Message, StringComparison.Ordinal);
        }
        finally
        {
            try
            {
                if (Directory.Exists(mirrorRoot))
                {
                    Directory.Delete(mirrorRoot, recursive: true);
                }
            }
            catch
            {
            }
        }
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CreateHardLinkW(string lpFileName, string lpExistingFileName, IntPtr lpSecurityAttributes);

    private static OpenCodeApiStream StartValidatedRequest(
        IOpenCodeBrokerHost host,
        OpenCodeApiPolicyOptions validationOptions,
        string workingDirectory,
        string method,
        string path,
        byte[]? body = null,
        string bridgeId = BridgeInstanceId)
    {
        IReadOnlyList<KeyValuePair<string, string>> headers = body is null
            ? Array.Empty<KeyValuePair<string, string>>()
            : [new KeyValuePair<string, string>("content-type", "application/json")];
        Assert.True(
            OpenCodeApiPolicy.TryValidate(
                method,
                path,
                headers,
                body,
                workingDirectory,
                validationOptions,
                out var validated,
                out var rejection),
            $"Relay validation failed for {method} {path}: {rejection?.Code} {rejection?.Message}");
        using var startTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        Assert.True(
            host.TryStartApiRequest(
                bridgeId,
                validated!,
                startTimeout.Token,
                out var stream,
                out var errorCode,
                out var errorMessage),
            $"Host rejected {method} {path}: {errorCode} {errorMessage}. diag={(host as OpenCodeBrokerHost)?.SessionRuntimeDiagnosticsForTests} stderr={(host as OpenCodeBrokerHost)?.SessionErrorOutputForDiagnostics}");
        Assert.NotNull(stream);
        return stream!;
    }

    private static async Task<byte[]> ReadResponseBody(OpenCodeApiStream stream)
    {
        var body = new MemoryStream();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        await foreach (var chunk in stream.Body.ReadAllAsync(timeout.Token))
        {
            body.Write(chunk);
        }

        await stream.Completion.WaitAsync(TimeSpan.FromSeconds(10));
        return body.ToArray();
    }

    private static bool HasActiveMockProviderAndChatModel(string providerJson, string modelJson)
    {
        using var providers = JsonDocument.Parse(providerJson);
        using var models = JsonDocument.Parse(modelJson);
        // The broker intentionally projects provider catalogs down to non-secret GUI fields;
        // activation overlays are not exposed through this boundary. Presence of the pinned hub
        // provider plus an enabled hub/auto model is the broker-visible activation contract.
        var hasProvider = providers.RootElement.GetProperty("data").EnumerateArray().Any(provider =>
            provider.GetProperty("id").GetString() == "hub");
        var hasModel = models.RootElement.GetProperty("data").EnumerateArray().Any(model =>
            model.GetProperty("providerID").GetString() == "hub"
            && model.GetProperty("modelID").GetString() == "auto"
            && model.GetProperty("enabled").GetBoolean());
        return hasProvider && hasModel;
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

    private static byte[] CreateDeterministicPng(int width, int height)
    {
        using var raw = new MemoryStream();
        var state = 0x9e3779b9u;
        var row = new byte[width * 3];
        for (var y = 0; y < height; y++)
        {
            raw.WriteByte(0);
            for (var index = 0; index < row.Length; index++)
            {
                state ^= state << 13;
                state ^= state >> 17;
                state ^= state << 5;
                row[index] = (byte)(state + y * 31 + index);
            }

            raw.Write(row, 0, row.Length);
        }

        using var compressed = new MemoryStream();
        using (var zlib = new System.IO.Compression.ZLibStream(compressed, System.IO.Compression.CompressionLevel.SmallestSize, leaveOpen: true))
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

    private sealed class MockOpenAiServer : IDisposable
    {
        private readonly TcpListener _listener;
        private readonly Task _acceptLoop;
        private readonly CancellationTokenSource _stop = new();
        private readonly List<TcpClient> _clients = [];
        private readonly object _clientSync = new();

        public MockOpenAiServer()
        {
            _listener = new TcpListener(IPAddress.Loopback, 0);
            _listener.Start();
            Port = ((IPEndPoint)_listener.LocalEndpoint).Port;
            _acceptLoop = Task.Run(AcceptLoopAsync);
        }

        public int Port { get; }
        public TaskCompletionSource FirstChatRequest { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private List<string> ChatRequests { get; } = [];

        public string[] ChatRequestSnapshot()
        {
            lock (_clientSync)
            {
                return ChatRequests.ToArray();
            }
        }

        private async Task AcceptLoopAsync()
        {
            try
            {
                while (!_stop.IsCancellationRequested)
                {
                    var client = await _listener.AcceptTcpClientAsync(_stop.Token).ConfigureAwait(false);
                    lock (_clientSync)
                    {
                        _clients.Add(client);
                    }

                    _ = Task.Run(() => HandleClientAsync(client));
                }
            }
            catch (OperationCanceledException)
            {
            }
            catch (ObjectDisposedException)
            {
            }
            catch (SocketException)
            {
            }
        }

        private async Task HandleClientAsync(TcpClient client)
        {
            try
            {
                using (client)
                {
                    var stream = client.GetStream();
                    var headerBytes = new MemoryStream();
                    var one = new byte[1];
                    var matched = 0;
                    while (matched < 4 && headerBytes.Length < 64 * 1024)
                    {
                        var read = await stream.ReadAsync(one.AsMemory(0, 1)).ConfigureAwait(false);
                        if (read == 0)
                        {
                            return;
                        }

                        headerBytes.WriteByte(one[0]);
                        var expected = "\r\n\r\n"[matched];
                        matched = one[0] == expected ? matched + 1 : one[0] == '\r' ? 1 : 0;
                    }

                    var headers = Encoding.ASCII.GetString(headerBytes.ToArray());
                    var contentLength = 0;
                    foreach (var line in headers.Split("\r\n", StringSplitOptions.RemoveEmptyEntries))
                    {
                        if (line.StartsWith("content-length:", StringComparison.OrdinalIgnoreCase))
                        {
                            contentLength = int.Parse(line[(line.IndexOf(':') + 1)..].Trim(), System.Globalization.CultureInfo.InvariantCulture);
                        }
                    }

                    var body = new byte[contentLength];
                    var offset = 0;
                    while (offset < body.Length)
                    {
                        var read = await stream.ReadAsync(body.AsMemory(offset, body.Length - offset)).ConfigureAwait(false);
                        if (read == 0)
                        {
                            return;
                        }

                        offset += read;
                    }

                    var bodyText = Encoding.UTF8.GetString(body);
                    var requestLine = headers.Split("\r\n", StringSplitOptions.RemoveEmptyEntries).FirstOrDefault() ?? string.Empty;
                    lock (_clientSync)
                    {
                        ChatRequests.Add(requestLine + "\n" + bodyText);
                    }

                    FirstChatRequest.TrySetResult();
                    await WriteIncrementalSseResponse(stream, bodyText, _stop.Token).ConfigureAwait(false);
                }
            }
            catch (IOException)
            {
            }
            catch (SocketException)
            {
            }
            catch (ObjectDisposedException)
            {
            }
        }

        private static async Task WriteIncrementalSseResponse(NetworkStream stream, string request, CancellationToken cancellationToken)
        {
            using var json = JsonDocument.Parse(request);
            if (!json.RootElement.TryGetProperty("messages", out var messages))
            {
                await stream.WriteAsync("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"u8.ToArray())
                    .ConfigureAwait(false);
                return;
            }
            var lastExportPrompt = -1;
            var lastTool = -1;
            var interrupted = false;
            var manualOnly = false;
            for (var i = 0; i < messages.GetArrayLength(); i++)
            {
                var message = messages[i];
                if (message.GetProperty("role").GetString() == "tool")
                    lastTool = i;
                if (message.GetProperty("role").GetString() == "user" && message.GetRawText().Contains("test export ", StringComparison.Ordinal))
                {
                    lastExportPrompt = i;
                    interrupted = message.GetRawText().Contains("test export interrupted", StringComparison.Ordinal);
                    manualOnly = message.GetRawText().Contains("test export manual only", StringComparison.Ordinal);
                }
            }
            if (interrupted && lastTool > lastExportPrompt)
            {
                // Hold the final response so the test can cancel after MCP completed but before idle.
                try { await Task.Delay(Timeout.InfiniteTimeSpan, cancellationToken).ConfigureAwait(false); }
                catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { }
                return;
            }

            var headers = Encoding.ASCII.GetBytes("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n");
            await stream.WriteAsync(headers).ConfigureAwait(false);
            await stream.FlushAsync().ConfigureAwait(false);
            if (lastExportPrompt >= 0 && lastTool < lastExportPrompt)
            {
                var calls = new List<object>
                {
                    new { index = 0, id = "call_export_word", type = "function", function = new { name = "docs_create_docx",
                        arguments = JsonSerializer.Serialize(new { path = interrupted ? "output/cancelled-report.docx" : manualOnly ? "output/manual-report.docx" : "output/export-report.docx",
                            title = "Report", paragraphs = new[] { "Synthetic fixture" } }) } },
                };
                if (!interrupted)
                    calls.Add(new { index = 1, id = "call_export_sheet", type = "function", function = new
                    {
                        name = "docs_create_xlsx", arguments = JsonSerializer.Serialize(new
                        {
                            path = manualOnly ? "output/manual-table.xlsx" : "output/export-table.xlsx", sheetName = "Sheet1",
                            rows = new[] { new[] { "Name", "Count" }, new[] { "Test", "1" } },
                        }),
                    } });
                var choice = JsonSerializer.Serialize(new
                {
                    id = "chatcmpl-export", @object = "chat.completion.chunk", created = 1, model = "chat",
                    choices = new[] { new { index = 0, delta = new { role = "assistant", tool_calls = calls }, finish_reason = "tool_calls" } },
                });
                await stream.WriteAsync(Encoding.UTF8.GetBytes($"data: {choice}\n\ndata: [DONE]\n\n")).ConfigureAwait(false);
                return;
            }

            var chunks = new[]
            {
                "data: {\"id\":\"chatcmpl-mock\",\"object\":\"chat.completion.chunk\",\"created\":1,\"model\":\"chat\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"mock-\"}}]}\n\n",
                "data: {\"id\":\"chatcmpl-mock\",\"object\":\"chat.completion.chunk\",\"created\":1,\"model\":\"chat\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"ok\"}}]}\n\n",
                "data: {\"id\":\"chatcmpl-mock\",\"object\":\"chat.completion.chunk\",\"created\":1,\"model\":\"chat\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":2,\"total_tokens\":3}}\n\n",
                "data: [DONE]\n\n",
            };
            for (var index = 0; index < chunks.Length; index++)
            {
                await stream.WriteAsync(Encoding.UTF8.GetBytes(chunks[index])).ConfigureAwait(false);
                await stream.FlushAsync().ConfigureAwait(false);
                if (index + 1 < chunks.Length)
                {
                    await Task.Delay(25).ConfigureAwait(false);
                }
            }
        }

        public void Dispose()
        {
            _stop.Cancel();
            try { _listener.Stop(); } catch { }
            lock (_clientSync)
            {
                foreach (var client in _clients)
                {
                    try { client.Dispose(); } catch { }
                }
            }

            try { _acceptLoop.Wait(TimeSpan.FromSeconds(1)); } catch { }
            _stop.Dispose();
        }
    }
}
