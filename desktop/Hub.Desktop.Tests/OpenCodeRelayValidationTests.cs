using System.Text;
using System.Text.Json;
using System.Threading.Channels;
using Hub.AgentIsolation;
using Hub.Desktop.Interop;
using Hub.Desktop.OpenCode;
using Xunit;

namespace Hub.Desktop.Tests;

public sealed class OpenCodeRelayValidationTests
{
    private const string WorkingDirectory = @"C:\Users\Test\AppData\Local\Packages\HubIT.OC1.test\workspace\project";
    private const string SessionId = "ses_0123456789abcdefghijklmnop";
    private const string SessionPath = "/api/session/" + SessionId;
    private const string InstanceId = "0123456789abcdef0123456789abcdef";

    [Theory]
    [InlineData("POST", "/form/frm_0123456789abcdefghijklmnop/reply", """{"answer":{"q0":"First","q1":["Second"]}}""", true)]
    [InlineData("DELETE", "/form/frm_0123456789abcdefghijklmnop", null, true)]
    [InlineData("DELETE", "/form/frm_0123456789abcdefghijklmnop?message=feedback", null, false)]
    [InlineData("DELETE", "/form/frm_0123456789abcdefghijklmnop", "{}", false)]
    [InlineData("DELETE", "", null, false)]
    [InlineData("POST", "/form", "{}", false)]
    [InlineData("POST", "/permission/per_0123456789abcdefghijklmnop/reply", """{"decision":"always"}""", false)]
    [InlineData("POST", "/form/frm_0123456789abcdefghijklmnop/reply", """{"answer":{"secret":"value"}}""", false)]
    [InlineData("POST", "/form/frm_0123456789abcdefghijklmnop/reply", """{"answer":{"q0":"one","q0":"two"}}""", false)]
    public void QuestionRoutesOnlyAdmitBoundedSessionActions(string method, string suffix, string? json, bool allowed)
    {
        var body = json is null ? null : Encoding.UTF8.GetBytes(json);
        var options = new OpenCodeApiPolicyOptions();
        Assert.False(OpenCodeApiPolicy.TryValidate(method, SessionPath + suffix, [], body, WorkingDirectory,
            options, out _, out _));
        Assert.Equal(allowed, OpenCodeApiPolicy.TryValidate(method, SessionPath + suffix, [], body, WorkingDirectory,
            options with { EnableQuestionReplies = true }, out var validated, out _));
        if (allowed)
        {
            Assert.Equal(SessionId, validated!.SessionId);
            Assert.Equal(OpenCodeValidatedEndpointKind.SessionBound, validated.Kind);
        }
    }

    [Theory]
    [InlineData("open", true)]
    [InlineData("reveal", true)]
    [InlineData("save", true)]
    [InlineData("download", false)]
    [InlineData("delete", false)]
    public void DocumentActionsAdmitOnlyTrustedLocalVerbs(string verb, bool allowed)
    {
        var body = JsonSerializer.SerializeToUtf8Bytes(new
        {
            messageId = "msg_0123456789abcdefghijklmnop",
            toolId = "toolu_0123456789abcdefghijklmnop",
            action = verb,
        });
        Assert.Equal(allowed, OpenCodeApiPolicy.TryValidate(
            "POST", SessionPath + "/hub-document", [], body,
            WorkingDirectory, new OpenCodeApiPolicyOptions(), out _, out _));
    }

    [Fact]
    public void DocumentDownloadIsNotCallableThroughFrameApiPolicy()
    {
        var options = new OpenCodeApiPolicyOptions();
        Assert.False(OpenCodeApiPolicy.TryValidate(
            "GET", "/api/hub-documents/download?name=report.docx", [], null,
            WorkingDirectory, options, out _, out var rejection));
        Assert.Equal("endpoint-denied", rejection?.Code);
    }

    [Theory]
    [InlineData("""{"decision":"once"}""", true)]
    [InlineData("""{"decision":"reject"}""", true)]
    [InlineData("""{"decision":"always"}""", false)]
    [InlineData("""{"decision":"once","message":"extra"}""", false)]
    [InlineData("""{"decision":"reject","decision":"once"}""", false)]
    [InlineData("""{"decision":""", false)]
    public void PermissionMutationUsesOnlyTrustedNarrowPath(string json, bool trustedAllowed)
    {
        var path = SessionPath + "/permission/per_0123456789abcdefghijklmnop";
        var bytes = Encoding.UTF8.GetBytes(json);
        Assert.True(OpenCodeApiPolicy.TryValidate("GET", path, [], null, WorkingDirectory, new(), out var read, out _));
        Assert.Equal(SessionId, read!.SessionId);
        Assert.False(OpenCodeApiPolicy.TryValidate("GET", path + "?extra=1", [], null, WorkingDirectory, new(), out _, out _));
        Assert.False(OpenCodeApiPolicy.TryValidate("POST", path + "/reply", [], bytes, WorkingDirectory, new(), out _, out _));
        Assert.Equal(trustedAllowed,
            OpenCodeApiPolicy.TryValidateTrustedWebReply(new("POST", path + "/reply", [], bytes), WorkingDirectory, out _, out _));
        Assert.False(OpenCodeApiPolicy.TryValidateTrustedWebReply(new("POST", path + "/reply", [],
            Encoding.UTF8.GetBytes(json.PadRight(65))), WorkingDirectory, out _, out _));
    }

    [Fact]
    public void UploadChunksUse64KiBTransportBudgetWhileOtherPostBodiesRemain48KiB()
    {
        const string uploadPath = "/api/hub-documents/upload?id=0123456789abcdef0123456789abcdef&ext=png&last=0";
        var options = new OpenCodeApiPolicyOptions();
        Assert.True(OpenCodeApiPolicy.TryValidate(
            "POST", uploadPath, [], new byte[64 * 1024], WorkingDirectory, options, out _, out var uploadRejection), uploadRejection?.Message);
        Assert.False(OpenCodeApiPolicy.TryValidate(
            "POST", uploadPath, [], new byte[64 * 1024 + 1], WorkingDirectory, options, out _, out var oversizedUploadRejection));
        Assert.Equal("body-too-large", oversizedUploadRejection!.Code);

        Assert.False(OpenCodeApiPolicy.TryValidate(
            "POST", "/api/session", [], new byte[48 * 1024 + 1], WorkingDirectory, options, out _, out var sessionRejection));
        Assert.Equal("body-too-large", sessionRejection!.Code);
    }

    [Fact]
    public void PromptValidationRejectsNonEmptyArraysUnknownFieldsBadDeliveryAndResumeFalse()
    {
        foreach (var json in new[]
        {
            """{"text":"hello","files":[{"uri":"file:///c%23/other"}]}""",
            """{"text":"hello","agents":[{"name":"build"}]}""",
            """{"text":"hello","skills":[{"id":"x"}]}""",
            """{"text":"hello","metadata":{"permissions":[]}}""",
            """{"text":"hello","metadata":{"agent":"unapproved"}}""",
            """{"text":"hello","metadata":{"model":{"providerID":"mock","modelID":"other"}}}""",
            """{"text":"hello","metadata":{"model":{"providerID":"mock","id":"chat"}}}""",
            """{"text":"hello","metadata":{"comments":[{"x":1}]}}""",
            """{"text":"hello","delivery":"interrupt"}""",
            """{"text":"hello","unknown":true}""",
            """{"text":"hello","resume":false}""",
        })
        {
            Assert.False(TryValidatePrompt(json, out _, out var rejection), json);
            Assert.NotNull(rejection);
        }
    }

    [Theory]
    [InlineData("x")]
    [InlineData("Я")]
    [InlineData("😀")]
    [InlineData("<")]
    public void LargePromptSurvivesWebViewAndRepeatedBrokerValidationOnlyAtItsExactEndpoint(string unit)
    {
        var text = string.Concat(Enumerable.Repeat(unit, 131072 / Encoding.UTF8.GetByteCount(unit)));
        var body = JsonSerializer.SerializeToUtf8Bytes(new { text, metadata = new { displayText = text } });
        string Envelope(string path) => JsonSerializer.Serialize(new
        {
            type = "opencode.apiRequest", version = 1, requestId = "r1", instanceId = InstanceId, method = "POST",
            path, headers = new Dictionary<string, string> { ["content-type"] = "application/json" },
            bodyBase64 = Convert.ToBase64String(body),
        });

        Assert.False(DesktopBridgeProtocol.TryParseInbound(Envelope(SessionPath + "/model"), out _));
        Assert.False(DesktopBridgeProtocol.TryParseInbound(Envelope(SessionPath + "/prompt?x=1"), out _));
        Assert.True(DesktopBridgeProtocol.TryParseInbound(Envelope(SessionPath + "/prompt"), out var message, out var reason), reason);
        var api = message.OpenCodeApi!;
        Assert.True(OpenCodeApiPolicy.TryValidate(api.Method, api.Path, api.Headers, api.Body, WorkingDirectory,
            new OpenCodeApiPolicyOptions(), out var accepted, out var rejection), rejection?.Message);
        Assert.True(TryValidatePrompt(Encoding.UTF8.GetString(accepted!.Request.Body!), out var second, out var denied), denied?.Message);
        using var normalized = JsonDocument.Parse(second!.Request.Body!);
        Assert.Equal(text, normalized.RootElement.GetProperty("text").GetString());
        Assert.Equal(text, normalized.RootElement.GetProperty("metadata").GetProperty("displayText").GetString());

        Assert.False(TryValidatePrompt(JsonSerializer.Serialize(new { text = text + "x" }), out _, out var tooLong));
        Assert.Equal("invalid-prompt-text", tooLong!.Code);
        var oversizedEcho = JsonSerializer.Serialize(new { text = "ok", metadata = new { displayText = text + "x" } });
        Assert.False(TryValidatePrompt(oversizedEcho, out _, out var invalidMetadata));
        Assert.Equal("metadata-denied", invalidMetadata!.Code);
    }

    [Fact]
    public void PromptValidationAcceptsPinnedWireShapeWithEmptyArraysAndNarrowedMetadata()
    {
        var json = """
            {"id":"msg_abc123","text":"ping","files":[],"agents":[],"skills":[],"delivery":"steer",
             "metadata":{"displayText":"ping","comments":[],"attachments":[],"agent":"build","model":{"providerID":"mock","modelID":"chat"}}}
            """;
        Assert.True(TryValidatePrompt(json, out var request, out var rejection), rejection?.Message);
        using var document = JsonDocument.Parse(request!.Request.Body!);
        Assert.Equal("ping", document.RootElement.GetProperty("text").GetString());
        Assert.Equal("steer", document.RootElement.GetProperty("delivery").GetString());
        Assert.Equal(0, document.RootElement.GetProperty("files").GetArrayLength());
        Assert.Equal("build", document.RootElement.GetProperty("metadata").GetProperty("agent").GetString());
        Assert.Equal("chat", document.RootElement.GetProperty("metadata").GetProperty("model").GetProperty("modelID").GetString());
    }

    [Fact]
    public void PromptValidationNormalizesTextAndResumeTrue()
    {
        Assert.True(TryValidatePrompt("""{"id":"msg_abc123","text":"hello","resume":true}""", out var request, out _));
        using var document = JsonDocument.Parse(request!.Request.Body!);
        Assert.Equal("hello", document.RootElement.GetProperty("text").GetString());
        Assert.True(document.RootElement.GetProperty("resume").GetBoolean());
        Assert.False(document.RootElement.TryGetProperty("metadata", out _));
    }

    [Fact]
    public void SessionModelSwitchAcceptsApprovedModelAndRejectsOthers()
    {
        var options = new OpenCodeApiPolicyOptions
        {
            ApprovedAgents = new HashSet<string> { "build" },
            ApprovedModels = new HashSet<string> { "mock/chat" },
        };
        Assert.True(OpenCodeApiPolicy.TryValidate(
            "POST", SessionPath + "/model", [],
            Encoding.UTF8.GetBytes("""{"model":{"id":"chat","providerID":"mock"}}"""),
            WorkingDirectory, options, out var validated, out var rejection), rejection?.Message);
        Assert.Equal(OpenCodeValidatedEndpointKind.SessionBound, validated!.Kind);
        foreach (var json in new[]
        {
            """{"model":{"id":"chat","providerID":"mock"},"extra":1}""",
            """{"model":{"id":"other","providerID":"mock"}}""",
            """{"model":{"id":"chat","providerID":"evil"}}""",
            """{"model":"chat"}""",
            """{}""",
        })
        {
            Assert.False(OpenCodeApiPolicy.TryValidate(
                "POST", SessionPath + "/model", [], Encoding.UTF8.GetBytes(json),
                WorkingDirectory, options, out _, out _), json);
        }

        Assert.False(OpenCodeApiPolicy.TryValidate(
            "GET", SessionPath + "/model", [], null, WorkingDirectory, options, out _, out _));
    }

    [Fact]
    public void CreateSessionRejectsParentPermissionsAndMismatchedLocation()
    {
        var options = new OpenCodeApiPolicyOptions
        {
            ApprovedAgents = new HashSet<string> { "build" },
            ApprovedModels = new HashSet<string> { "mock/chat" },
        };
        foreach (var json in new[]
        {
            """{"parentID":"ses_0123456789abcdefghijklmnop"}""",
            """{"permissions":[]}""",
            """{"location":{"directory":"C:\\other"}}""",
            """{"agent":"unapproved"}""",
            """{"model":{"providerID":"mock","id":"other"}}""",
        })
        {
            Assert.False(OpenCodeApiPolicy.TryValidate(
                "POST", "/api/session", [], Encoding.UTF8.GetBytes(json), WorkingDirectory, options,
                out _, out _), json);
        }
    }

    [Fact]
    public void CreateSessionAcceptsExactApprovedShapeAndWorkingDirectory()
    {
        var options = new OpenCodeApiPolicyOptions
        {
            ApprovedAgents = new HashSet<string> { "build" },
            ApprovedModels = new HashSet<string> { "mock/chat" },
        };
        var json = JsonSerializer.Serialize(new { title = "test", agent = "build", model = new { providerID = "mock", id = "chat" }, location = new { directory = WorkingDirectory } });
        Assert.True(OpenCodeApiPolicy.TryValidate(
            "POST", "/api/session", [], Encoding.UTF8.GetBytes(json), WorkingDirectory, options,
            out var validated, out var rejection));
        Assert.Null(rejection);
        Assert.Equal(OpenCodeValidatedEndpointKind.CreateSession, validated!.Kind);
    }

    [Fact]
    public void ReadOnlyBootstrapEndpointsAndStrictQueriesAreAllowed()
    {
        var locationQuery = LocationDirectoryQuery(WorkingDirectory);
        var catalogTargets = new[]
        {
            "/api/location",
            "/api/location?" + locationQuery,
            "/api/location?location[directory]=" + Uri.EscapeDataString(WorkingDirectory),
            "/api/agent",
            "/api/agent?" + locationQuery,
            "/api/model/default",
            "/api/model/default?" + locationQuery,
            "/api/provider",
            "/api/provider?" + locationQuery,
            "/api/config",
            "/api/config?" + locationQuery,
            "/api/vcs?" + locationQuery,
            "/api/command?" + locationQuery,
            "/api/integration?" + locationQuery,
            "/api/mcp?" + locationQuery,
            "/api/mcp/resource?" + locationQuery,
            "/api/reference?" + locationQuery,
            "/api/skill?" + locationQuery,
            "/api/shell?" + locationQuery,
            "/api/form?" + locationQuery,
            "/api/project",
            "/api/project?archived=true",
            "/api/project?archived=false",
            "/api/session/active",
            "/api/session",
            "/api/session?limit=500&order=desc&search=alpha%20beta&parentID=null&archived=false&directory="
                + Uri.EscapeDataString(WorkingDirectory) + "&project=global&subpath=src%2Fapp&cursor=eyJhbmNob3J9",
            "/api/model?" + locationQuery,
            "/api/model?types=chat&" + locationQuery,
        };

        foreach (var target in catalogTargets)
        {
            Assert.True(TryValidateGet(target, out var validated, out var rejection), target + ": " + rejection?.Message);
            Assert.Equal(OpenCodeValidatedEndpointKind.Other, validated!.Kind);
            Assert.Null(validated.SessionId);
        }

        foreach (var target in new[]
        {
            SessionPath,
            SessionPath + "/message",
            SessionPath + "/message?limit=200&order=asc&type=user",
        })
        {
            Assert.True(TryValidateGet(target, out var validated, out var rejection), target + ": " + rejection?.Message);
            Assert.Equal(OpenCodeValidatedEndpointKind.SessionBound, validated!.Kind);
            Assert.Equal(SessionId, validated.SessionId);
        }
    }

    [Fact]
    public void UnknownDuplicateAndMalformedQueryKeysAreRejected()
    {
        var locationQuery = LocationDirectoryQuery(WorkingDirectory);
        foreach (var target in new[]
        {
            "/api/session?unknown=1",
            "/api/session?limit=1&limit=2",
            "/api/session?limit=1&%6Cimit=2",
            "/api/session?limit=1&&order=asc",
            "/api/session?search=%FF",
            "/api/session?search=hello world",
            "/api/session?search=hello" + (char)10 + "world",
            "/api/project?archived=true&archived=false",
            "/api/model?" + locationQuery + "&unknown=1",
            "/api/model?location[directory]=" + Uri.EscapeDataString(WorkingDirectory) + "&location%5Bdirectory%5D=" + Uri.EscapeDataString(WorkingDirectory),
        })
        {
            Assert.False(TryValidateGet(target, out _, out _), target);
        }
    }

    [Fact]
    public void BadBooleanOrderAndPaginationEnumsAreRejected()
    {
        foreach (var target in new[]
        {
            "/api/project?archived=yes",
            "/api/project?archived=True",
            "/api/session?archived=1",
            "/api/session?order=ASC",
            "/api/session?order=ascending",
            "/api/session?limit=0",
            "/api/session?limit=501",
            SessionPath + "/message?order=ASC",
            SessionPath + "/message?limit=201",
        })
        {
            Assert.False(TryValidateGet(target, out _, out _), target);
        }
    }

    [Fact]
    public void MessageTypeRestrictionsMatchThePinnedEnumExactly()
    {
        foreach (var type in new[]
        {
            "agent-switched",
            "model-switched",
            "location-switched",
            "user",
            "synthetic",
            "system",
            "skill",
            "shell",
            "assistant",
            "compaction",
            "idle",
        })
        {
            var target = SessionPath + "/message?type=" + type;
            Assert.True(TryValidateGet(target, out _, out var rejection), type + ": " + rejection?.Message);
        }

        foreach (var target in new[]
        {
            SessionPath + "/message?type=",
            SessionPath + "/message?type=tool",
            SessionPath + "/message?type=USER",
            SessionPath + "/message?type=user&type=assistant",
            SessionPath + "/message?cursor=abc&order=asc",
        })
        {
            Assert.False(TryValidateGet(target, out _, out _), target);
        }
    }

    [Fact]
    public void CatalogLocationQueriesMustExactlyMatchTheIsolatedWorkingDirectory()
    {
        foreach (var endpoint in new[] { "/api/location", "/api/agent", "/api/model/default", "/api/provider", "/api/model", "/api/config", "/api/vcs", "/api/command", "/api/integration", "/api/mcp", "/api/mcp/resource", "/api/reference", "/api/skill", "/api/shell", "/api/form" })
        {
            var target = endpoint + "?" + LocationDirectoryQuery(@"C:\other");
            Assert.False(TryValidateGet(target, out _, out var rejection), target);
            Assert.Equal("location-mismatch", rejection!.Code);
        }

        Assert.False(TryValidateGet("/api/model", out _, out var missingLocationRejection));
        Assert.Equal("endpoint-denied", missingLocationRejection!.Code);
    }

    [Fact]
    public async Task SessionDetailMessageAndInboxReadsAreOwnershipChecked()
    {
        var session = new FakeSession();
        var host = new OpenCodeBrokerHost(
            new FakeProvider(),
            new FakeFactory(session),
            new StructuredOpenCodeUserBindingIssuer(),
            "windows-user");
        var binding = new OpenCodeUserBinding(7, "hub-user", 3, "windows-user");
        Assert.True((await host.BindAsync(binding)).IsSuccess);

        foreach (var target in new[] { SessionPath, SessionPath + "/message?type=user", SessionPath + "/inbox" })
        {
            Assert.True(TryValidateGet(target, out var validated, out _));
            Assert.Equal(OpenCodeValidatedEndpointKind.SessionBound, validated!.Kind);
            Assert.False(host.TryStartApiRequest("bridge-a", validated, default, out _, out var unknownError, out _));
            Assert.Equal("session-not-owned", unknownError);
        }

        host.RegisterCreatedSession("bridge-a", SessionId);
        foreach (var target in new[] { SessionPath, SessionPath + "/message?type=user", SessionPath + "/inbox" })
        {
            Assert.True(TryValidateGet(target, out var validated, out _));
            Assert.True(host.TryStartApiRequest("bridge-a", validated!, default, out var stream, out _, out _));
            Assert.NotNull(stream);
            Assert.True(host.TryStartApiRequest("bridge-b", validated!, default, out var replacementFrameStream, out _, out _));
            Assert.NotNull(replacementFrameStream);
        }

        await host.DisposeAsync();
    }

    [Theory]
    [InlineData("POST", "/inbox")]
    [InlineData("GET", "/inbox?limit=1")]
    [InlineData("GET", "/inbox/msg_0123456789abcdefghijklmnopqrst")]
    [InlineData("PATCH", "/inbox/msg_0123456789abcdefghijklmnopqrst")]
    [InlineData("DELETE", "/inbox/msg_0123456789abcdefghijklmnopqrst")]
    public void InboxAllowsOnlyTheExactReadRoute(string method, string suffix)
    {
        Assert.False(OpenCodeApiPolicy.TryValidate(
            method, SessionPath + suffix, [], null, WorkingDirectory,
            new OpenCodeApiPolicyOptions(), out _, out _));
    }

    [Fact]
    public void MutationsAndDangerousEndpointFamiliesRemainDenied()
    {
        foreach (var (method, target) in new (string Method, string Target)[]
        {
            ("POST", "/api/project"),
            ("GET", "/api/project/project_test"),
            ("GET", "/api/location/reload"),
            ("POST", "/api/provider"),
            ("POST", SessionPath + "/shell"),
            ("POST", SessionPath + "/fork"),
            ("GET", SessionPath + "/diff"),
        })
        {
            Assert.False(OpenCodeApiPolicy.TryValidate(
                method, target, [], null, WorkingDirectory,
                new OpenCodeApiPolicyOptions(), out _, out _), method + " " + target);
        }
    }

    [Fact]
    public void TransportRejectsForbiddenAndUnlistedHeaders()
    {
        foreach (var header in new[] { "authorization", "cookie", "host", "origin", "connection", "content-length", "transfer-encoding", "upgrade", "x-api-key" })
        {
            Assert.False(OpenCodeApiPolicy.TryValidate(
                "GET", "/api/info", [new KeyValuePair<string, string>(header, "x")], null, WorkingDirectory,
                new OpenCodeApiPolicyOptions(), out _, out _), header);
        }
    }

    [Fact]
    public async Task HostRejectsForeignOrUnknownOwnedSessions()
    {
        var session = new FakeSession();
        var host = new OpenCodeBrokerHost(
            new FakeProvider(),
            new FakeFactory(session),
            new StructuredOpenCodeUserBindingIssuer(),
            "windows-user");
        var binding = new OpenCodeUserBinding(7, "hub-user", 3, "windows-user");
        Assert.True((await host.BindAsync(binding)).IsSuccess);

        var request = ValidatedSessionBound();
        Assert.False(host.TryStartApiRequest("bridge-a", request, default, out _, out var error, out _));
        Assert.Equal("session-not-owned", error);

        host.RegisterCreatedSession("bridge-a", SessionId);
        Assert.True(host.TryStartApiRequest("bridge-a", request, default, out var stream, out _, out _));
        Assert.NotNull(stream);
        Assert.True(host.TryStartApiRequest("bridge-b", request, default, out var replacementFrameStream, out _, out _));
        Assert.NotNull(replacementFrameStream);
        await host.DisposeAsync();
        Assert.True(session.Disposed);
    }

    [Fact]
    public async Task IdentityGenerationChangeDisposesPreviousRuntime()
    {
        var sessions = new List<FakeSession>();
        var host = new OpenCodeBrokerHost(
            new FakeProvider(),
            new FakeFactory(sessions),
            new StructuredOpenCodeUserBindingIssuer(),
            "windows-user");
        Assert.True((await host.BindAsync(new OpenCodeUserBinding(7, "hub-user", 1, "windows-user"))).IsSuccess);
        Assert.True((await host.BindAsync(new OpenCodeUserBinding(7, "hub-user", 2, "windows-user"))).IsSuccess);
        Assert.Equal(2, sessions.Count);
        Assert.True(sessions[0].Disposed);
        Assert.False(sessions[1].Disposed);
        await host.DisposeAsync();
    }

    [Fact]
    public void ProtocolParsesBindAndRejectsOversizedLegacyMessagesButNotBoundedOpenCodeRequest()
    {
        var bind = "{\"type\":\"opencode.bind\",\"version\":1,\"requestId\":\"r1\",\"instanceId\":\"" + InstanceId + "\",\"user\":{\"hubUserId\":7,\"hubUsername\":\"user\",\"sessionGeneration\":3}}";
        Assert.True(DesktopBridgeProtocol.TryParseInbound(bind, out var message));
        Assert.Equal(DesktopInboundMessageType.OpenCodeBind, message.Type);
        Assert.Equal(7, message.OpenCodeBind!.HubUserId);
        Assert.Equal(InstanceId, message.OpenCodeBind.InstanceId);

        var body = Convert.ToBase64String(Encoding.UTF8.GetBytes("""{"text":"hello"}"""));
        var api = "{\"type\":\"opencode.apiRequest\",\"version\":1,\"requestId\":\"r2\",\"instanceId\":\"" + InstanceId + "\",\"method\":\"POST\",\"path\":\"/api/session/" + SessionId + "/prompt\",\"headers\":{\"content-type\":\"application/json\"},\"bodyBase64\":\"" + body + "\"}";
        Assert.True(DesktopBridgeProtocol.TryParseInbound(api, out var apiMessage));
        Assert.Equal(DesktopInboundMessageType.OpenCodeApiRequest, apiMessage.Type);
        Assert.Equal(InstanceId, apiMessage.OpenCodeApi!.InstanceId);

        foreach (var invalid in new[]
        {
            "{\"type\":\"opencode.open\",\"version\":1,\"requestId\":\"r3\",\"user\":{\"hubUserId\":7,\"hubUsername\":\"user\"}}",
            "{\"type\":\"opencode.close\",\"version\":1,\"requestId\":\"r4\",\"instanceId\":\"" + InstanceId.ToUpperInvariant() + "\"}",
            "{\"type\":\"opencode.revoke\",\"version\":1,\"requestId\":\"r5\",\"instanceId\":\"0123456789abcdef\"}",
            "{\"type\":\"opencode.apiRequest\",\"version\":1,\"requestId\":\"r7\",\"method\":\"GET\",\"path\":\"/api/info\"}",
            "{\"type\":\"opencode.apiRequest\",\"version\":1,\"requestId\":\"r8\",\"instanceId\":\"0123456789abcdef0123456789abcdeg\",\"method\":\"GET\",\"path\":\"/api/info\"}",
        })
        {
            Assert.False(DesktopBridgeProtocol.TryParseInbound(invalid, out _), invalid);
        }

        // Неизвестные ключи — не ошибка: аддитивная толерантность протокола игнорирует их.
        foreach (var tolerated in new[]
        {
            "{\"type\":\"opencode.open\",\"version\":1,\"requestId\":\"r3\",\"instanceId\":\"" + InstanceId + "\",\"user\":{\"hubUserId\":7,\"hubUsername\":\"user\"},\"extra\":1}",
            "{\"type\":\"opencode.cancel\",\"version\":1,\"requestId\":\"r6\",\"instanceId\":\"" + InstanceId + "\",\"targetRequestId\":\"r1\",\"extra\":1}",
            "{\"type\":\"opencode.apiRequest\",\"version\":1,\"requestId\":\"r9\",\"instanceId\":\"" + InstanceId + "\",\"method\":\"GET\",\"path\":\"/api/info\",\"unexpected\":true}",
        })
        {
            Assert.True(DesktopBridgeProtocol.TryParseInbound(tolerated, out _), tolerated);
        }

        var legacyOversize = "{\"type\":\"desktop.ready\",\"version\":1,\"" + new string('x', 5000) + "\":\"x\"}";
        Assert.False(DesktopBridgeProtocol.TryParseInbound(legacyOversize, out _));
    }

    private static string LocationDirectoryQuery(string directory)
    {
        return "location%5Bdirectory%5D=" + Uri.EscapeDataString(directory);
    }

    private static bool TryValidateGet(string path, out OpenCodeValidatedApiRequest? request, out OpenCodeApiPolicyRejection? rejection)
    {
        return OpenCodeApiPolicy.TryValidate(
            "GET", path, [], null, WorkingDirectory,
            new OpenCodeApiPolicyOptions(), out request, out rejection);
    }

    private static bool TryValidatePrompt(string json, out OpenCodeValidatedApiRequest? request, out OpenCodeApiPolicyRejection? rejection)
    {
        return OpenCodeApiPolicy.TryValidate(
            "POST", "/api/session/" + SessionId + "/prompt", [], Encoding.UTF8.GetBytes(json), WorkingDirectory,
            new OpenCodeApiPolicyOptions
            {
                ApprovedAgents = new HashSet<string> { "build" },
                ApprovedModels = new HashSet<string> { "mock/chat" },
            }, out request, out rejection);
    }

    private static OpenCodeValidatedApiRequest ValidatedSessionBound()
    {
        return new OpenCodeValidatedApiRequest(
            new OpenCodeApiRequestMetadata("POST", "/api/session/" + SessionId + "/interrupt", [], null),
            OpenCodeValidatedEndpointKind.SessionBound,
            SessionId);
    }

    private sealed class FakeProvider : IOpenCodeRuntimeArtifactProvider
    {
        public OpenCodeRuntimeArtifactSet ResolveAndValidate() => new("C:\\runtime", "C:\\runtime\\bun.exe", "C:\\runtime\\pipe-shim.js");
    }

    private sealed class FakeFactory : IOpenCodeBrokerSessionFactory
    {
        private readonly FakeSession? _single;
        private readonly List<FakeSession>? _list;
        public FakeFactory(FakeSession single) => _single = single;
        public FakeFactory(List<FakeSession> list) => _list = list;
        public IOpenCodeBrokerSession Create(OpenCodeUserBinding binding, OpenCodeRuntimeArtifactSet artifacts)
        {
            if (_single is not null) return _single;
            var session = new FakeSession();
            _list!.Add(session);
            return session;
        }
    }

    private sealed class FakeSession : IOpenCodeBrokerSession
    {
        public OpenCodeBrokerSessionState State { get; private set; } = OpenCodeBrokerSessionState.Created;
        public string WorkingDirectory => OpenCodeRelayValidationTests.WorkingDirectory;
        public string? FaultCode => null;
        public bool Disposed { get; private set; }
        public Task StartAsync(CancellationToken cancellationToken = default)
        {
            State = OpenCodeBrokerSessionState.Running;
            return Task.CompletedTask;
        }

        public ValueTask<OpenCodeApiStream> StartApiRequestAsync(OpenCodeApiRequestMetadata request, CancellationToken cancellationToken = default)
        {
            var channel = Channel.CreateBounded<byte[]>(new BoundedChannelOptions(1) { FullMode = BoundedChannelFullMode.Wait });
            channel.Writer.TryComplete();
            return ValueTask.FromResult(new OpenCodeApiStream(
                1,
                Task.FromResult(new OpenCodeApiResponseMetadata(200, "OK", [])),
                channel.Reader,
                Task.CompletedTask,
                () => { }));
        }

        public ValueTask DisposeAsync()
        {
            Disposed = true;
            State = OpenCodeBrokerSessionState.Disposed;
            return ValueTask.CompletedTask;
        }
    }
}
